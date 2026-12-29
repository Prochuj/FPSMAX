//! Measures the FPS of the running game, keeps the history of sessions and runs before/after tests.
use crate::overlay::Msg;
use crate::process::{self, Window};
use crate::stats::Summary;
use crate::util::{Action, Lock, data_dir, new_id, now_iso, now_ms, num, read_json, text, write_atomic};
use crate::{app, booster, fps, guard, hud, os};
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::Mutex;
use std::time::Duration;

const POLL: Duration = Duration::from_secs(3);
const MIN_SESSION_SECONDS: f64 = 60.0;
const MAX_SESSIONS: usize = 300;
const MAX_TESTS: usize = 50;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Capture {
    test_id: String,
    side: &'static str,
    pub ends_at: u64,
}

#[derive(Serialize, Clone)]
pub struct Status {
    state: &'static str,
    game: Option<String>,
    pid: Option<u32>,
    message: Option<String>,
    live: Option<fps::Live>,
    focused: bool,
    pub capture: Option<Capture>,
}

struct State {
    status: Status,
    monitor: Option<fps::Monitor>,
    /// Which measurement the callbacks belong to; late ones of an ended one are ignored.
    run: u32,
    started_at: String,
    auto: bool,
    /// A game the user told us to stop measuring; left alone until it is restarted.
    skipped: Option<u32>,
    /// (test, "before" or "after")
    armed: Option<(String, &'static str)>,
}

static STATE: Mutex<State> = Mutex::new(State {
    status: Status { state: "idle", game: None, pid: None, message: None, live: None, focused: true, capture: None },
    monitor: None,
    run: 0,
    started_at: String::new(),
    auto: true,
    skipped: None,
    armed: None,
});
/// Held while a measurement starts or ends, which takes a second or two.
static BUSY: Mutex<()> = Mutex::new(());

fn change(work: impl FnOnce(&mut State)) {
    let status = {
        let mut s = STATE.l();
        work(&mut s);
        s.status.clone()
    };
    app::emit("fps:status", &status);
}

pub fn status() -> Status {
    STATE.l().status.clone()
}

pub fn windows() -> Vec<Window> {
    process::windows().into_iter().filter(|w| w.pid != std::process::id()).collect()
}

// --- Files ---

fn list(file: &str) -> Vec<Value> {
    read_json(&data_dir().join(file)).unwrap_or_default()
}

fn save(file: &str, all: &[Value]) {
    let _ = write_atomic(&data_dir().join(file), &serde_json::to_vec(all).unwrap_or_default());
}

pub fn sessions() -> Vec<Value> {
    list("fps-sessions.json")
}

pub fn clear_sessions() {
    save("fps-sessions.json", &[]);
}

pub fn tests() -> Vec<Value> {
    list("fps-tests.json")
}

fn change_tests(work: impl FnOnce(&mut Vec<Value>)) {
    static FILE: Mutex<()> = Mutex::new(());
    let _file = FILE.l();
    let mut all = tests();
    work(&mut all);
    save("fps-tests.json", &all);
    app::emit("fps:tests", &all);
}

pub fn create_test(input: &Value) -> Value {
    let short = |v: &Value, max: usize| text(v).chars().take(max).collect::<String>();
    let seconds = num(&input["seconds"]).filter(|s| *s >= 1.0).unwrap_or(45.0).round().clamp(15.0, 300.0) as u32;
    let test = json!({
        "id": new_id("test"), "game": short(&input["game"], 120), "change": short(&input["change"], 160),
        "tweakId": input["tweakId"].as_str().filter(|t| !t.is_empty()), "tweakEnable": input["tweakEnable"] == true,
        "seconds": seconds, "createdAt": now_iso(), "before": [], "after": [],
    });
    change_tests(|all| {
        all.insert(0, test.clone());
        all.truncate(MAX_TESTS);
    });
    test
}

pub fn delete_test(id: &str) {
    let mut s = STATE.l();
    if s.armed.as_ref().is_some_and(|(armed, _)| armed == id) {
        s.armed = None;
    }
    drop(s);
    change_tests(|all| all.retain(|t| t["id"] != id));
}

/// `arm` is {id, side} or null. Returns whether the hotkey is needed.
pub fn arm(arm: &Value) -> bool {
    let side = if arm["side"] == "after" { "after" } else { "before" };
    let armed = arm["id"].as_str().map(|id| (id.to_string(), side));
    let on = armed.is_some();
    STATE.l().armed = armed;
    on
}

pub fn is_armed() -> bool {
    STATE.l().armed.is_some()
}

// --- Measuring ---

pub fn start(pid: u32, name: &str) -> Action {
    let Ok(_busy) = BUSY.try_lock() else { return Action::fail("Pomiar właśnie się uruchamia.") };
    finish();
    let run = {
        let mut s = STATE.l();
        s.run += 1;
        s.status.focused = true; // the monitor reports the real state before it is ready
        s.run
    };
    let current = move |work: &dyn Fn(&mut State)| {
        if STATE.l().run == run {
            change(|s| work(s));
        }
    };
    guard::trace(true);
    let started = fps::Monitor::start(
        pid,
        move |live| {
            hud::send(Msg::Fps { fps: live.fps, low1: live.low1_fps, graph: live.graph.clone() });
            current(&|s| s.status.live = Some(live.clone()));
        },
        move |focused| {
            if !focused {
                hud::send(Msg::NoFps);
            }
            current(&|s| s.status.focused = focused);
        },
    );
    match started {
        Ok(monitor) => {
            change(|s| {
                s.monitor = Some(monitor);
                s.started_at = now_iso();
                s.skipped = None;
                s.status = Status { state: "measuring", game: Some(name.into()), pid: Some(pid), message: None, ..s.status.clone() };
            });
            Action::ok(format!("Mierzę FPS: {name}."))
        }
        Err(e) => {
            guard::trace(false);
            let denied = e == "ACCESS_DENIED";
            let message = if denied {
                "Windows wymaga uprawnień administratora do pomiaru FPS.".to_string()
            } else {
                format!("Nie udało się uruchomić pomiaru FPS. {e}")
            };
            change(|s| {
                s.skipped = Some(pid); // no point retrying every few seconds
                let state = if denied { "denied" } else { "error" };
                s.status = Status { state, game: Some(name.into()), pid: None, message: Some(message.clone()), live: None, ..s.status.clone() };
            });
            if denied { Action::admin(message) } else { Action::fail(message) }
        }
    }
}

/// Ends the measurement and keeps the session if it was long enough to mean something. Needs BUSY.
fn finish() {
    let (monitor, game, started_at) = {
        let mut s = STATE.l();
        let Some(monitor) = s.monitor.take() else { return };
        s.run += 1;
        (monitor, s.status.game.clone(), s.started_at.clone())
    };
    let summary = monitor.stop();
    guard::trace(false);
    hud::send(Msg::NoFps);
    if let (Some(game), Some(summary)) = (game, summary) {
        keep_session(&game, &started_at, &summary);
    }
    change(|s| s.status = Status { state: "idle", game: None, pid: None, message: None, live: None, ..s.status.clone() });
}

fn keep_session(game: &str, started_at: &str, summary: &Summary) {
    if summary.seconds >= MIN_SESSION_SECONDS {
        let mut all = sessions();
        all.insert(0, json!({ "id": new_id("session"), "game": game, "startedAt": started_at, "summary": summary }));
        all.truncate(MAX_SESSIONS);
        save("fps-sessions.json", &all);
    }
}

pub fn stop() {
    let _busy = BUSY.l();
    let mut s = STATE.l();
    if s.monitor.is_some() {
        s.skipped = s.status.pid;
    }
    drop(s);
    finish();
}

/// One run of the armed test, started by the hotkey inside the game.
pub fn capture() -> Action {
    let (id, side) = {
        let s = STATE.l();
        let Some(armed) = s.armed.clone().filter(|_| s.status.capture.is_none()) else { return Action::fail("Pomiar już trwa.") };
        if s.monitor.is_none() {
            return Action::fail("Najpierw uruchom grę.");
        }
        if !s.status.focused {
            return Action::fail("Gra musi być na pierwszym planie.");
        }
        armed
    };
    let Some(seconds) = tests().iter().find(|t| t["id"] == id.as_str()).and_then(|t| num(&t["seconds"])) else {
        return Action::fail("Nie znaleziono testu.");
    };
    let length = Duration::from_secs_f64(seconds.clamp(1.0, 600.0));
    let ends_at = now_ms() + length.as_millis() as u64;
    change(|s| s.status.capture = Some(Capture { test_id: id.clone(), side, ends_at }));
    let result = measure(length);
    change(|s| s.status.capture = None);
    match result {
        Ok(run) => {
            change_tests(|all| {
                if let Some(runs) = all.iter_mut().find(|t| t["id"] == id.as_str()).and_then(|t| t[side].as_array_mut()) {
                    runs.push(json!(run));
                }
            });
            Action::ok("Przebieg zapisany.")
        }
        Err(e) => Action::fail(e),
    }
}

fn measure(length: Duration) -> Result<Summary, &'static str> {
    let run = {
        let s = STATE.l();
        s.monitor.as_ref().ok_or("Pomiar FPS nie działa.")?.begin_capture(length);
        s.run
    };
    std::thread::sleep(length + fps::DELIVERY);
    let s = STATE.l();
    let monitor = s.monitor.as_ref().filter(|_| s.run == run).ok_or("Gra została zamknięta w trakcie pomiaru.")?;
    monitor
        .end_capture()
        .filter(|r| r.seconds >= length.as_secs_f64() * 0.9)
        .ok_or("Gra nie była cały czas na pierwszym planie. Powtórz przebieg.")
}

fn poll() {
    let (measured, auto, skipped) = {
        let s = STATE.l();
        (s.monitor.as_ref().map(|m| m.pid), s.auto, s.skipped)
    };
    if let Some(pid) = measured {
        if !os::is_running(pid) {
            let _busy = BUSY.l();
            finish();
        }
    } else if auto && let Some(game) = booster::find_running_game().filter(|g| Some(g.proc.pid) != skipped) {
        start(game.proc.pid, &game.name);
    }
}

pub fn set_auto(on: bool) {
    STATE.l().auto = on;
}

pub fn init(auto: bool) {
    set_auto(auto);
    std::thread::spawn(|| {
        loop {
            std::thread::sleep(POLL);
            let _ = std::panic::catch_unwind(poll);
        }
    });
}

/// The app is closing: keep the session that is still running.
pub fn dispose() {
    set_auto(false);
    let _busy = BUSY.l();
    finish();
}

#[cfg(test)]
mod tests_ {
    use super::*;
    use crate::os::fake;

    #[test]
    fn tests_and_sessions_are_kept_in_order() {
        let _turn = fake::turn();
        save("fps-tests.json", &[]);
        clear_sessions();
        let first = create_test(&json!({ "game": "CS2", "change": "x".repeat(500), "tweakId": "", "seconds": 5 }));
        assert_eq!((first["seconds"].as_u64(), first["change"].as_str().unwrap().len()), (Some(15), 160));
        assert!(first["tweakId"].is_null());
        let second = create_test(&json!({ "game": "CS2", "change": "y" }));
        assert_eq!(second["seconds"], 45);
        delete_test(first["id"].as_str().unwrap());
        assert_eq!(tests(), [second]);

        let mut s = crate::stats::Stats::new();
        (0..12_000).for_each(|_| s.add(4.0, 1.0));
        keep_session("CS2", "a", &s.summary().unwrap()); // 48 s
        assert!(sessions().is_empty());
        (0..12_000).for_each(|_| s.add(4.0, 1.0));
        keep_session("CS2", "b", &s.summary().unwrap());
        assert_eq!(sessions()[0]["startedAt"], "b");
    }
}
