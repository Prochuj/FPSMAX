//! Notices a game starting and gives it priority, memory and a quiet background until it ends.
use crate::catalog::CATALOG;
use crate::process::{self, Proc};
use crate::util::{Action, Lock, clock, data_dir, merged, read_json, write_json};
use crate::{backup, games, os, procs, rules};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const LOW_MEMORY_SHARE: f64 = 0.15;
const TRIM_ABOVE: usize = 40 << 20;

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Config {
    version: u32,
    enabled: bool,
    delay_seconds: f64,
    game_priority: String,
    cpu_affinity_profile: String,
    enable_kernel_timer: bool,
    trim_background_ram: bool,
    suspend_background_processes: bool,
    pause_steam_ui: bool,
    suspend_list: Vec<String>,
    exclude_games: Vec<String>,
    borderless_games: Vec<String>,
    aggressive_ui_sleep: bool,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            version: 2,
            enabled: false,
            delay_seconds: 3.0,
            game_priority: "high".into(),
            cpu_affinity_profile: "default".into(),
            enable_kernel_timer: true,
            trim_background_ram: true,
            suspend_background_processes: false,
            pause_steam_ui: false,
            suspend_list: ["chrome.exe", "msedge.exe", "opera.exe", "Spotify.exe"].map(String::from).to_vec(),
            exclude_games: Vec::new(),
            borderless_games: Vec::new(),
            aggressive_ui_sleep: false,
        }
    }
}

impl Config {
    fn load() -> Self {
        let mut saved: Value = read_json(&data_dir().join("autoboost-config.json")).unwrap_or_default();
        // 1.x switched CPU 0 off for games by default; that was never the user's choice
        if saved["version"] != 2 && saved["cpuAffinityProfile"] == "no-cpu0" {
            saved.as_object_mut().map(|s| s.remove("cpuAffinityProfile"));
        }
        Config { version: 2, ..merged(&Config::default(), &saved) }
    }

    /// Pausing Steam during games works with or without Auto-Boost.
    fn watching(&self) -> bool {
        self.enabled || self.pause_steam_ui
    }
}

#[derive(Clone)]
pub struct Found {
    /// What the user calls it.
    pub name: String,
    pub proc: Proc,
}

struct State {
    config: Config,
    active: Option<Found>,
    pending: Option<(Found, Instant)>,
    suspended: Vec<Proc>,
    last_event: Option<String>,
    timer_ms: Option<f64>,
    timer_is_ours: bool,
    thread: bool,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);

fn state<R>(work: impl FnOnce(&mut State) -> R) -> R {
    work(STATE.l().get_or_insert_with(State::load))
}

fn is_steam(p: &Proc) -> bool {
    p.name.eq_ignore_ascii_case("steam.exe")
}

/// Consoles are fair game for the user, but nothing here may touch them on its own.
fn untouchable(name: &str) -> bool {
    procs::is_protected(name) || ["powershell", "pwsh", "cmd"].contains(&procs::base(name).as_str())
}

/// Program in lower case -> game, from the catalog and the user's library.
fn watched(excluded: &[String]) -> HashMap<String, String> {
    let excluded: Vec<String> = excluded.iter().map(|e| procs::base(e)).filter(|e| !e.is_empty()).collect();
    let presets = CATALOG.game_presets.iter().flat_map(|p| p.exe_names.iter().map(|e| (p.name.clone(), e.clone())));
    let mut all = HashMap::new();
    for (name, exe) in presets.chain(games::cached_exes()) {
        if !untouchable(&exe) && !excluded.contains(&procs::base(&exe)) && !excluded.contains(&procs::base(&name)) {
            all.entry(exe.trim().to_lowercase()).or_insert(name);
        }
    }
    all
}

fn match_game(running: &[Proc], excluded: &[String]) -> Option<Found> {
    let watched = watched(excluded);
    running.iter().find_map(|p| Some(Found { name: watched.get(&p.name.to_lowercase())?.clone(), proc: p.clone() }))
}

pub fn find_running_game() -> Option<Found> {
    let excluded = state(|s| s.config.exclude_games.clone());
    match_game(&os::processes(), &excluded)
}

fn record_file() -> std::path::PathBuf {
    data_dir().join("suspended-pids.json")
}

/// Written before anything is frozen, so the next start can thaw it even after a power cut.
fn record(frozen: &[Proc]) {
    let _ = if frozen.is_empty() { std::fs::remove_file(record_file()) } else { write_json(&record_file(), &frozen) };
}

impl State {
    fn load() -> Self {
        // Whatever an earlier run left frozen. Entries of the oldest versions have no name and are skipped.
        let raw: Vec<Value> = read_json(&record_file()).unwrap_or_default();
        let left: Vec<Proc> = raw.into_iter().filter_map(|v| serde_json::from_value(v).ok()).collect();
        let mut s = State {
            config: Config::load(),
            active: None,
            pending: None,
            suspended: left,
            last_event: None,
            timer_ms: None,
            timer_is_ours: false,
            thread: false,
        };
        s.resume(|_| true);
        s
    }

    fn event(&mut self, message: &str) {
        self.last_event = Some(format!("[{}] {message}", clock()));
    }

    fn steam_paused(&self) -> bool {
        self.suspended.iter().any(is_steam)
    }

    /// Those that refuse stay on the list and on disk for another try.
    fn resume(&mut self, wanted: impl Fn(&Proc) -> bool) -> usize {
        let (wanted, mut kept): (Vec<Proc>, Vec<Proc>) = self.suspended.drain(..).partition(wanted);
        if wanted.is_empty() {
            self.suspended = kept;
            return 0;
        }
        let (resumed, failed) = os::resume(&wanted);
        kept.extend(failed);
        self.suspended = kept;
        record(&self.suspended);
        resumed.len()
    }

    /// Ok(false) when it is paused already. steam.exe joins the frozen list, so everything that
    /// resumes programs brings its interface back too.
    fn pause_steam(&mut self, running: &[Proc]) -> Result<bool, String> {
        let steam = running.iter().find(|p| is_steam(p)).ok_or("Steam nie jest uruchomiony.")?;
        if self.suspended.contains(steam) {
            return Ok(false);
        }
        // A Steam that was closed while paused leaves its old entry behind
        let mut next: Vec<Proc> = self.suspended.iter().filter(|p| !is_steam(p)).cloned().collect();
        next.push(steam.clone());
        record(&next);
        os::pause_steam(steam).inspect_err(|_| record(&self.suspended))?;
        self.suspended = next;
        Ok(true)
    }

    fn set_timer(&mut self, on: bool) -> Action {
        if !on {
            if self.timer_ms.take().is_some() {
                let _ = os::timer(false);
            }
            self.timer_is_ours = false;
            self.event("Przywrócono domyślną rozdzielczość zegara systemowego Windows.");
            return Action::ok("Przywrócono domyślną rozdzielczość zegara jądra Windows.");
        }
        match os::timer(true) {
            Err(e) => Action::fail("Nie udało się aktywować precyzyjnego zegara Windows.").details(e),
            Ok(ms) => {
                self.timer_ms = Some(ms);
                self.event(&format!("Aktywowano precyzyjny zegar ({ms} ms)."));
                Action::ok(format!("Aktywowano precyzyjny zegar Windows ({ms} ms)."))
            }
        }
    }

    fn to_suspend(&self, game: u32, running: &[Proc]) -> Vec<Proc> {
        let targets: Vec<String> = self.config.suspend_list.iter().map(|n| procs::base(n)).collect();
        let wanted = |p: &&Proc| {
            p.pid != game && p.pid != std::process::id() && !untouchable(&p.name)
                && !self.suspended.contains(p) && targets.contains(&procs::base(&p.name))
        };
        running.iter().filter(wanted).cloned().collect()
    }

    fn activate(&mut self, game: Found, running: &[Proc]) {
        let pid = game.proc.pid;
        self.pending = None;
        let mut done = Vec::new();
        // The user's own rule for this program wins over the general setting
        if !rules::has_active(&game.proc.name) {
            if os::set_priority(pid, &self.config.game_priority).is_ok() {
                done.push(format!("priorytet={}", self.config.game_priority));
            }
            if let Ok(n @ 1..) = os::set_cores(pid, &self.config.cpu_affinity_profile) {
                done.push(format!("preferowane wątki CPU: {n}"));
            }
        }
        // With memory to spare, trimming only makes other programs reload from disk mid-game
        let (total, free) = process::memory();
        if self.config.trim_background_ram && (free as f64) < total as f64 * LOW_MEMORY_SHARE {
            let (n, _) = os::trim(pid, procs::PROTECTED, TRIM_ABOVE);
            if n > 0 {
                done.push(format!("zwolniono RAM ({n} proc.)"));
            }
        }
        if self.config.suspend_background_processes {
            let wanted = self.to_suspend(pid, running);
            if !wanted.is_empty() {
                record(&[self.suspended.clone(), wanted.clone()].concat());
                let frozen = os::suspend(&wanted);
                if !frozen.is_empty() {
                    done.push(format!("wstrzymano {} proc. w tle", frozen.len()));
                }
                self.suspended.extend(frozen);
                record(&self.suspended);
            }
        }
        if self.config.pause_steam_ui && self.pause_steam(running) == Ok(true) {
            done.push("wyłączono interfejs Steam".into());
        }
        if self.config.enable_kernel_timer && self.timer_ms.is_none() && self.set_timer(true).success {
            self.timer_is_ours = true;
            done.push(format!("timer={}ms", self.timer_ms.unwrap_or(1.0)));
        }
        let list = if done.is_empty() { String::new() } else { format!(": {}", done.join(", ")) };
        let summary = format!("Aktywowano Auto-Boost dla {} (PID {pid}){list}.", game.name);
        self.event(&summary);
        backup::log("games", &format!("Auto-Boost: {}", game.name), "success", &summary);
        self.active = Some(game);
    }

    /// The automatic Steam option on its own, with Auto-Boost off.
    fn pause_steam_for(&mut self, game: Found, running: &[Proc]) {
        self.pending = None;
        if self.pause_steam(running) == Ok(true) {
            let details = format!("Wyłączono interfejs Steam na czas gry {}.", game.name);
            self.event(&details);
            backup::log("games", "Interfejs Steam", "success", &details);
        }
        self.active = Some(game);
    }

    fn deactivate(&mut self, reason: &str, keep_steam: bool) {
        let steam_was_paused = self.steam_paused();
        let resumed = self.resume(|p| !(keep_steam && is_steam(p)));
        if steam_was_paused && !self.steam_paused() {
            os::hide_steam();
        }
        if self.timer_is_ours {
            self.set_timer(false);
        }
        self.pending = None;
        let name = self.active.take().map_or(String::new(), |g| format!(" ({})", g.name));
        let back = if resumed > 0 { format!(" — wznowiono {resumed} wstrzymanych procesów") } else { String::new() };
        let message = format!("{reason}{name}{back}.");
        self.event(&message);
        backup::log("games", if self.config.enabled { "Auto-Boost zakończony" } else { "Gra zakończona" }, "info", &message);
    }

    fn tick(&mut self) {
        if let Some(game) = &mut self.active {
            if os::is_running(game.proc.pid) {
                return;
            }
            let running = os::processes();
            if running.is_empty() {
                return;
            }
            // Some games hand over to a second copy of the same program
            if let Some(next) = running.iter().find(|p| p.name.eq_ignore_ascii_case(&game.proc.name)) {
                game.proc = next.clone();
                return;
            }
            // Paused by hand means it comes back by hand
            return self.deactivate("Gra została zamknięta", !self.config.pause_steam_ui);
        }
        let running = os::processes();
        let Some(game) = match_game(&running, &self.config.exclude_games) else {
            self.pending = None;
            return;
        };
        let delay = Duration::from_secs_f64(self.config.delay_seconds.clamp(0.0, 60.0));
        let since = match &self.pending {
            Some((p, since)) if p.proc == game.proc => *since,
            _ => {
                let now = Instant::now();
                self.pending = Some((game.clone(), now));
                if !delay.is_zero() {
                    self.event(&format!("Wykryto {} (PID {}) — oczekiwanie {}s...", game.name, game.proc.pid, self.config.delay_seconds));
                }
                now
            }
        };
        if since.elapsed() >= delay {
            if self.config.enabled { self.activate(game, &running) } else { self.pause_steam_for(game, &running) }
        }
    }

    fn next_look(&self) -> Duration {
        Duration::from_secs(if self.active.is_some() { 3 } else if self.pending.is_some() { 2 } else { 5 })
    }

    fn watch(&mut self) {
        if cfg!(test) || !self.config.watching() || std::mem::replace(&mut self.thread, true) {
            return;
        }
        std::thread::spawn(|| {
            loop {
                std::thread::sleep(state(|s| s.next_look()));
                let more = state(|s| {
                    s.thread = s.config.watching();
                    if s.thread {
                        s.tick();
                    }
                    s.thread
                });
                if !more {
                    break;
                }
            }
        });
    }

    fn save(&self) {
        let _ = write_json(&data_dir().join("autoboost-config.json"), &self.config);
    }

    fn status(&self) -> Value {
        json!({
            "watching": self.config.enabled,
            "activeGameName": self.active.as_ref().map(|g| &g.name),
            "activeGamePid": self.active.as_ref().map(|g| g.proc.pid),
            "suspendedPids": self.suspended.iter().map(|p| p.pid).collect::<Vec<_>>(),
            "steamUiPaused": self.steam_paused(),
            "timerResolutionMs": self.timer_ms,
            "lastEvent": self.last_event,
            "config": self.config,
        })
    }

    fn update(&mut self, patch: &Value) {
        let (was_enabled, paused_steam) = (self.config.enabled, self.config.pause_steam_ui);
        let mut next = merged(&self.config, patch);
        next.version = 2;
        next.delay_seconds = next.delay_seconds.round().clamp(0.0, 60.0);
        next.suspend_list.retain(|n| !untouchable(n));
        self.config = next;
        self.save();

        if self.config.enabled != was_enabled {
            self.pending = None;
            if self.config.enabled {
                // A game known only to the Steam option still has to be boosted, so let it be detected again
                self.active = None;
                self.event("Auto-Game-Boost Watchdog aktywny (interwał adaptacyjny 3–5s).");
            } else if self.active.is_some() || self.suspended.iter().any(|p| !is_steam(p)) {
                self.deactivate("Wyłączono Auto-Game-Boost", true);
            } else {
                self.event("Auto-Game-Boost Watchdog zatrzymany.");
            }
        } else if self.config.pause_steam_ui != paused_steam && self.active.is_some() {
            if self.config.pause_steam_ui {
                let _ = self.pause_steam(&os::processes());
            } else {
                self.resume(is_steam);
            }
        }
        if !self.config.watching() {
            self.pending = None;
            self.active = None;
        }
        self.watch();
    }
}

/// Thaws what a crash left frozen and starts watching if it is switched on.
pub fn init() {
    state(State::watch);
}

/// The app is closing: nothing may stay frozen.
pub fn dispose() {
    state(|s| {
        s.config.enabled = false;
        s.config.pause_steam_ui = false;
        s.resume(|_| true);
    });
}

pub fn game_active() -> bool {
    state(|s| s.active.is_some())
}

pub fn status() -> Value {
    state(|s| s.status())
}

pub fn update_config(patch: &Value) -> Value {
    state(|s| {
        s.update(patch);
        s.status()
    })
}

pub fn set_kernel_timer(on: bool) -> Action {
    state(|s| s.set_timer(on))
}

pub fn steam_paused() -> bool {
    state(|s| s.steam_paused())
}

/// Manual switch, for example to answer a chat during a game.
pub fn set_steam_paused(paused: bool) -> Action {
    state(|s| {
        if paused {
            return match s.pause_steam(&os::processes()) {
                Ok(_) => Action::ok("Wyłączono interfejs Steam."),
                Err(e) => Action::fail(format!("Nie udało się wyłączyć interfejsu Steam: {e}")),
            };
        }
        s.resume(is_steam);
        if s.steam_paused() {
            Action::fail("Nie udało się przywrócić interfejsu Steam. Spróbuj ponownie.")
        } else {
            Action::ok("Przywrócono interfejs Steam. Okna wrócą za kilka sekund.")
        }
    })
}

pub fn test(exe: Option<String>) -> Action {
    let running = os::processes();
    if running.is_empty() {
        return Action::fail("Nie udało się pobrać listy uruchomionych procesów.");
    }
    if let Some(exe) = exe.filter(|e| !e.trim().is_empty()) {
        if untouchable(&exe) {
            return Action::fail(format!("Proces „{exe}” znajduje się na chronionej liście Anti-Cheat / System i nie może zostać zmodyfikowany."));
        }
        if let Some(p) = running.iter().find(|p| procs::base(&p.name) == procs::base(&exe)) {
            state(|s| s.activate(Found { name: p.name.clone(), proc: p.clone() }, &running));
            return Action::ok(format!("Przetestowano Auto-Boost na uruchomionym procesie {} (PID {}).", p.name, p.pid));
        }
    }
    state(|s| {
        let summary = format!(
            "Test Auto-Boost OK: wykryto {} aktywnych procesów, monitorowanych gier: {}, procesy tła gotowe do wstrzymania: {}, \
             ochrona Anti-Cheat aktywna ({} wpisów).",
            running.len(),
            watched(&s.config.exclude_games).len(),
            s.to_suspend(0, &running).len(),
            procs::PROTECTED.len()
        );
        s.event(&summary);
        Action::ok(summary)
    })
}

pub fn emergency_revert() -> Action {
    state(|s| {
        let resumed = s.resume(|_| true);
        if let Some(game) = s.active.take().filter(|g| !rules::has_active(&g.proc.name)) {
            let _ = os::set_priority(game.proc.pid, "normal");
            let _ = os::set_cores(game.proc.pid, "default");
        }
        s.set_timer(false);
        s.config.enabled = false;
        s.config.pause_steam_ui = false;
        s.save();
        s.pending = None;
        let message = if resumed > 0 {
            format!("Awaryjne cofnięcie zakończone: wznowiono {resumed} procesów, przywrócono domyślny zegar i zatrzymano Watchdog.")
        } else {
            "Awaryjne cofnięcie zakończone: przywrócono zegar systemowy, zresetowano stan i zatrzymano Watchdog.".into()
        };
        s.event(&message);
        backup::log("games", "Awaryjne cofnięcie Auto-Boost", "warning", &message);
        Action::ok(message)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::os::fake;

    fn recorded() -> Vec<Proc> {
        read_json(&record_file()).unwrap_or_default()
    }

    /// A fresh service, as after starting the app, with these programs running.
    fn start(running: &[(&'static str, u32, u64)], left: &[Proc]) {
        fake::STATE.lock().unwrap().processes = running.to_vec();
        let _ = std::fs::remove_file(data_dir().join("autoboost-config.json"));
        record(left);
        *STATE.l() = None;
        init();
    }

    fn refuse(on: bool) {
        fake::STATE.lock().unwrap().answer =
            if on { |cmd| if cmd.starts_with("resume") { Err("nie".into()) } else { Ok(String::new()) } } else { |_| Ok(String::new()) };
    }

    #[test]
    fn frozen_programs_come_back_by_name_and_pid_after_a_crash() {
        let _turn = fake::turn();
        let left = [Proc { name: "chrome.exe".into(), pid: 10 }, Proc { name: "opera.exe".into(), pid: 11 }];
        // PID 11 belongs to something else by now
        start(&[("chrome.exe", 10, 0), ("bank.exe", 11, 0)], &left);
        assert!(fake::ran("resume chrome.exe 10") && !fake::ran(" 11"));
        assert!(recorded().is_empty());

        refuse(true);
        start(&[("chrome.exe", 10, 0)], &left);
        assert_eq!(recorded(), left[..1], "a failed resume is kept for the next try");
        refuse(false);
        assert!(emergency_revert().message.contains("wznowiono 1") && recorded().is_empty());
    }

    #[test]
    fn a_game_is_boosted_after_the_delay_and_everything_returns_when_it_ends() {
        let _turn = fake::turn();
        let exe: &'static str = Box::leak(CATALOG.game_presets[0].exe_names[0].clone().into_boxed_str());
        let others = [("chrome.exe", 10, 0), ("vgc.exe", 12, 0)];
        start(&[&[(exe, 7, 0)][..], &others].concat(), &[]);
        update_config(&json!({ "enabled": true, "delaySeconds": 5, "suspendBackgroundProcesses": true, "suspendList": ["Chrome", "vgc.exe"] }));
        state(State::tick);
        assert!(!game_active() && !fake::ran("priority"));
        update_config(&json!({ "delaySeconds": 0 }));
        state(State::tick);
        assert!(game_active() && fake::ran("priority 7 high") && fake::ran("suspend chrome.exe 10") && !fake::ran("vgc"));
        assert_eq!(recorded().len(), 1);

        fake::STATE.lock().unwrap().processes = others.to_vec();
        state(State::tick);
        assert!(!game_active() && fake::ran("resume chrome.exe 10") && fake::ran("timer false") && recorded().is_empty());
    }

    #[test]
    fn steam_paused_by_hand_stays_paused_when_boost_is_switched_off() {
        let _turn = fake::turn();
        start(&[("steam.exe", 20, 0)], &[]);
        assert!(set_steam_paused(true).success && steam_paused() && recorded().len() == 1);
        update_config(&json!({ "enabled": true }));
        update_config(&json!({ "enabled": false }));
        assert!(steam_paused());
        assert!(set_steam_paused(false).success && !steam_paused() && fake::ran("resume steam.exe 20"));
        fake::STATE.lock().unwrap().processes.clear();
        assert!(!set_steam_paused(true).success);
    }

    #[test]
    fn cpu0_from_version_1_is_dropped() {
        let _turn = fake::turn();
        let file = data_dir().join("autoboost-config.json");
        write_json(&file, &json!({ "enabled": true, "cpuAffinityProfile": "no-cpu0" })).unwrap();
        let old = Config::load();
        assert!(old.enabled && old.cpu_affinity_profile == "default");
        write_json(&file, &json!({ "version": 2, "cpuAffinityProfile": "no-cpu0" })).unwrap();
        assert_eq!(Config::load().cpu_affinity_profile, "no-cpu0");
    }
}
