//! 1-Click Boost: safe tweaks plus a cleanup, and the way back.
use crate::util::{Action, Lock, data_dir, mb, now_iso, read_json, write_json};
use crate::{admin, app, backup, disk, network, procs, tweaks};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::time::Instant;

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
struct State {
    active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    activated_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_result: Option<Value>,
    backup_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    previous_profile: Option<String>,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);
/// One boost or undo at a time: the tray and the window can both ask.
static BUSY: Mutex<()> = Mutex::new(());

fn file() -> std::path::PathBuf {
    data_dir().join("quick-boost-state.json")
}

fn get() -> State {
    STATE.l().get_or_insert_with(|| read_json(&file()).unwrap_or_default()).clone()
}

fn put(state: State) {
    let _ = write_json(&file(), &state);
    *STATE.l() = Some(state);
    app::refresh_tray();
}

pub fn active() -> bool {
    get().active
}

pub fn state() -> Value {
    let s = get();
    let mut out = json!({ "active": s.active });
    if let Some(at) = s.activated_at {
        out["activatedAt"] = json!(at);
    }
    if let Some(r) = s.last_result {
        out["lastResult"] = r;
    }
    out
}

/// Safe for everyone; the second list needs administrator rights.
const USER: [&str; 5] =
    ["game-mode", "disable-game-dvr", "disable-mouse-acceleration", "disable-background-apps", "reduce-visual-effects"];
const ADMIN: [&str; 4] = ["ultimate-power-plan", "cpu-core-unparking", "mmcss-gaming-priority", "disable-delivery-optimization"];

/// One walk at a time: it can outlive the boost that started it.
fn clean_temp() -> Arc<Mutex<Option<u64>>> {
    static RUNNING: AtomicBool = AtomicBool::new(false);
    let freed = Arc::new(Mutex::new(None));
    if !RUNNING.swap(true, SeqCst) {
        let out = freed.clone();
        std::thread::spawn(move || {
            let result = std::panic::catch_unwind(|| disk::clean(&["user-temp"]).freed_bytes);
            *out.l() = Some(result.unwrap_or(0));
            RUNNING.store(false, SeqCst);
        });
    }
    freed
}

pub fn run() -> Value {
    let _busy = BUSY.l();
    let started = Instant::now();
    let is_admin = admin::is_admin();
    // TEMP can hold hundreds of thousands of files (half a minute of walking), so nothing waits for it
    let temp = clean_temp();
    let (applied, dns_flushed, freed_ram_mb) = std::thread::scope(|s| {
        let side = s.spawn(|| (network::flush_dns().success, mb(procs::boost_ram().freed_bytes).round() as u64));
        let current = tweaks::all();
        let wanted = ADMIN.iter().filter(|_| is_admin).chain(&USER);
        let mut applied = 0;
        for id in wanted {
            if !current.iter().any(|t| t.tweak.id == *id && t.supported && !t.enabled) {
                continue;
            }
            let res = tweaks::set(id, true);
            if !res.success {
                continue;
            }
            applied += 1;
            if let Some(b) = res.backup_id {
                // Saved per tweak and appended to earlier runs, so a crash or a second boost stays revertible
                let mut state = get();
                state.active = true;
                state.backup_ids.push(b);
                put(state);
            }
        }
        let (dns, ram) = side.join().unwrap_or((false, 0));
        (applied, dns, ram)
    });
    let freed_temp = *temp.l();

    let mut details = vec![if applied > 0 {
        let how = if is_admin { "w tym plan zasilania i CPU" } else { "tryb użytkownika" };
        format!("Aktywowano {applied} optymalizacji gamingowych ({how}).")
    } else {
        "Wszystkie bezpieczne optymalizacje 1-Klik Boost były już aktywne.".into()
    }];
    if dns_flushed {
        details.push("Wyczyszczono pamięć podręczną DNS (ipconfig /flushdns).".into());
    }
    match freed_temp {
        None => details.push("Pliki tymczasowe czyszczą się dalej w tle.".into()),
        Some(0) => {}
        Some(b) => details.push(format!("Usunięto {:.1} MB plików tymczasowych.", mb(b))),
    }
    if freed_ram_mb > 0 {
        details.push(format!("Zwolniono ~{freed_ram_mb} MB pamięci RAM z procesów tła."));
    }
    let took = started.elapsed();
    let temp_text = freed_temp.map_or("TEMP czyści się w tle".into(), |b| format!("{:.1} MB TEMP", mb(b)));
    let summary =
        format!("1-Klik Boost zakończony w {:.1} s — {applied} zmian, {freed_ram_mb} MB RAM, {temp_text}.", took.as_secs_f64());
    let result = json!({
        "success": true, "freedRamMb": freed_ram_mb, "cleanedJunkBytes": freed_temp.unwrap_or(0), "dnsFlushed": dns_flushed,
        "tweaksApplied": applied, "durationMs": took.as_millis() as u64, "summary": summary, "details": details,
    });
    put(State {
        active: true,
        activated_at: Some(now_iso()),
        last_result: Some(result.clone()),
        backup_ids: get().backup_ids,
        previous_profile: Some(tweaks::active_profile()),
    });
    backup::log("gaming", "1-Klik Boost", "success", &summary);
    result
}

pub fn revert() -> Action {
    let _busy = BUSY.l();
    let state = get();
    if !state.active {
        return Action::ok("1-Klik Boost nie jest obecnie aktywny.");
    }
    let all = backup::list();
    let pending: HashSet<&str> = all.iter().filter(|b| !backup::is_restored(b)).filter_map(|b| b["id"].as_str()).collect();
    let (mut restored, mut needs_admin, mut failed) = (0, false, Vec::new());
    for id in state.backup_ids.iter().rev().filter(|id| pending.contains(id.as_str())) {
        let res = backup::restore(id);
        if res.success {
            restored += 1;
        } else {
            needs_admin |= res.requires_admin;
            failed.insert(0, id.clone());
        }
    }
    let count = failed.len();
    put(if count > 0 { State { backup_ids: failed, ..state } } else { State::default() });
    tweaks::invalidate();
    let message = if count == 0 {
        format!("Cofnięto 1-Klik Boost i przywrócono stan sprzed optymalizacji ({restored} zmian).")
    } else {
        let hint = if needs_admin { " (uruchom jako Administrator)" } else { "" };
        format!("Przywrócono {restored} zmian z 1-Klik Boost, pominięto {count}{hint}.")
    };
    backup::log("gaming", "Cofnij 1-Klik Boost", if count == 0 { "success" } else { "warning" }, &message);
    Action { requires_admin: needs_admin, ..Action::new(count == 0 || restored > 0, message) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::os::{self, fake};

    #[test]
    fn boosting_twice_still_reverts_to_the_original_state() {
        let _turn = fake::turn();
        *STATE.l() = Some(State::default());
        os::reg_set(r"HKCU\Control Panel\Mouse", "MouseSpeed", "REG_SZ", "1").unwrap();
        let original = fake::STATE.lock().unwrap().registry.clone();
        tweaks::invalidate();
        run();
        assert_eq!(os::reg_get(r"HKCU\Control Panel\Mouse", "MouseSpeed").unwrap().1, "0");
        run();
        assert!(active());
        let res = revert();
        assert!(res.success, "{}", res.message);
        assert_eq!(fake::STATE.lock().unwrap().registry, original);
        assert!(!active());
    }
}
