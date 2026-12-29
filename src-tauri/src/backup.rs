//! Undo history, the action log and the watchdog that blocks steps which once hung or crashed.
//! Backups written by the Electron versions (2.2 and older) stay readable and restorable.
use crate::catalog::CATALOG;
use crate::util::{Action, Lock, data_dir, home, new_id, now_iso, now_ms, read_json, write_atomic, write_json};
use crate::{admin, disk, games, network, os, startup, tweaks};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::cell::Cell;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const MAX_BACKUPS: usize = 500;
const MAX_LOGS: usize = 500;
const LOG_DELAY: Duration = Duration::from_millis(250);

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Watchdog {
    enabled: bool,
    active_step: Option<String>,
    disabled_steps: Vec<String>,
    last_rollback_reason: Option<String>,
}

impl Default for Watchdog {
    fn default() -> Self {
        Watchdog { enabled: true, active_step: None, disabled_steps: Vec::new(), last_rollback_reason: None }
    }
}

struct State {
    /// Newest first. Kept as plain JSON, so fields this version does not know are not lost.
    backups: Vec<Value>,
    logs: Vec<Value>,
    watchdog: Watchdog,
    logs_dirty: bool,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);
/// Taken before STATE by everyone who writes files, so an older snapshot never replaces a newer one.
static FILES: Mutex<()> = Mutex::new(());

thread_local! {
    // Restoring goes through the same setters as the window. Without this they would record
    // "backups" of the very change being undone, and restoring those re-applies it.
    static RESTORING: Cell<bool> = const { Cell::new(false) };
}

/// Damaged backups must never read as "no backups": the next write would erase them for good.
fn read_backups() -> Vec<Value> {
    for name in ["backups.json", "backups.json.bak"] {
        let path = data_dir().join(name);
        match std::fs::read(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Ok(raw) => {
                if let Ok(list) = serde_json::from_slice::<Vec<Value>>(&raw) {
                    return list;
                }
            }
            Err(_) => {}
        }
        let _ = std::fs::rename(&path, data_dir().join(format!("{name}.corrupt-{}", now_ms())));
    }
    Vec::new()
}

fn load() -> State {
    let mut watchdog: Watchdog = read_json(&data_dir().join("watchdog.json")).unwrap_or_default();
    if let Some(step) = watchdog.active_step.take() {
        watchdog.last_rollback_reason =
            Some(format!("Krok „{step}” został przerwany nieoczekiwanym zamknięciem i tymczasowo zablokowany przez Strażnika."));
        if !watchdog.disabled_steps.contains(&step) {
            watchdog.disabled_steps.push(step);
        }
        let _ = write_json(&data_dir().join("watchdog.json"), &watchdog);
    }
    let mut logs: Vec<Value> = read_json(&data_dir().join("logs.json")).unwrap_or_default();
    logs.truncate(MAX_LOGS);
    State { backups: read_backups(), logs, watchdog, logs_dirty: false }
}

fn state<R>(work: impl FnOnce(&mut State) -> R) -> R {
    work(STATE.l().get_or_insert_with(load))
}

fn save_backups() -> Result<(), String> {
    let _files = FILES.l();
    let data = state(|s| serde_json::to_vec(&s.backups)).map_err(|e| e.to_string())?;
    let path = data_dir().join("backups.json");
    let _ = std::fs::copy(&path, data_dir().join("backups.json.bak"));
    write_atomic(&path, &data).map_err(|e| format!("Nie udało się zapisać kopii zapasowej: {e}"))
}

fn save_watchdog() {
    let _files = FILES.l();
    let w = state(|s| s.watchdog.clone());
    let _ = write_json(&data_dir().join("watchdog.json"), &w);
}

/// Writes log entries still waiting in memory; also called when the app closes.
pub fn flush() {
    let _files = FILES.l();
    let data = {
        let mut slot = STATE.l();
        let Some(s) = slot.as_mut().filter(|s| s.logs_dirty) else { return };
        s.logs_dirty = false;
        serde_json::to_vec(&s.logs)
    };
    if let Ok(data) = data {
        let _ = write_atomic(&data_dir().join("logs.json"), &data);
    }
}

pub fn log(module: &str, action: &str, status: &str, details: &str) {
    let entry = json!({
        "id": new_id("log"), "timestamp": now_iso(),
        "module": module, "action": action, "status": status, "details": details,
    });
    let first = state(|s| {
        s.logs.insert(0, entry);
        s.logs.truncate(MAX_LOGS);
        !std::mem::replace(&mut s.logs_dirty, true)
    });
    if first {
        std::thread::spawn(|| {
            std::thread::sleep(LOG_DELAY);
            flush();
        });
    }
}

pub fn logs() -> Vec<Value> {
    state(|s| s.logs.clone())
}

pub fn list() -> Vec<Value> {
    state(|s| s.backups.clone())
}

pub fn is_restored(entry: &Value) -> bool {
    entry["restored"] == true
}

/// Returns the backup's id. The caller changes the system right after this, so the backup is on disk
/// by then; when it cannot be written, the change must not happen.
pub fn record(kind: &str, target: &str, label: &str, description: &str, previous: Value) -> Result<String, String> {
    let id = new_id("bkp");
    if RESTORING.get() {
        return Ok(id);
    }
    let entry = json!({
        "type": kind, "targetId": target, "label": label, "description": description,
        "previousState": previous, "id": id, "timestamp": now_iso(),
    });
    state(|s| {
        s.backups.insert(0, entry);
        if s.backups.len() > MAX_BACKUPS {
            // Drop undone entries first: the oldest live ones hold the user's original settings
            if let Some(i) = s.backups.iter().rposition(is_restored) {
                s.backups.remove(i);
            }
        }
    });
    save_backups()?;
    Ok(id)
}

/// Runs one risky step. A step that ran out of time, or during which the app died, is refused from then on.
pub fn guarded<T>(step: &str, limit: Duration, work: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let blocked = state(|s| {
        let blocked = s.watchdog.enabled && s.watchdog.disabled_steps.iter().any(|d| d == step);
        if !blocked {
            s.watchdog.active_step = Some(step.to_string());
        }
        blocked
    });
    if blocked {
        return Err(format!(
            "Krok „{step}” został zablokowany przez Strażnika Systemu po wcześniejszym błędzie. Zresetuj blokady w zakładce Bezpieczeństwo."
        ));
    }
    save_watchdog();
    let started = Instant::now();
    // Every command inside has its own time limit, so this always comes back
    let result = work();
    let late = started.elapsed() > limit;
    let reason = format!("Przekroczono limit czasu ({} ms) dla kroku „{step}”.", limit.as_millis());
    state(|s| {
        s.watchdog.active_step = None;
        if late && s.watchdog.enabled {
            if !s.watchdog.disabled_steps.iter().any(|d| d == step) {
                s.watchdog.disabled_steps.push(step.to_string());
            }
            s.watchdog.last_rollback_reason = Some(reason.clone());
        }
    });
    save_watchdog();
    if late { Err(reason) } else { result }
}

pub fn watchdog() -> Watchdog {
    state(|s| s.watchdog.clone())
}

pub fn reset_watchdog() -> Action {
    state(|s| s.watchdog = Watchdog { enabled: s.watchdog.enabled, ..Default::default() });
    save_watchdog();
    log("backup", "Reset Strażnika Systemu", "info", "Wyczyszczono listę zablokowanych kroków Strażnika Systemu.");
    Action::ok("Zresetowano blokady Strażnika Systemu.")
}

pub fn create_restore_point(description: Option<String>) -> Action {
    const ACTION: &str = "Punkt przywracania Windows";
    let label = description.map(|d| d.trim().replace(['\r', '\n'], " ")).filter(|d| !d.is_empty());
    let label: String = label.unwrap_or_else(|| "FPSMAX — Punkt przywracania".into()).chars().take(96).collect();
    if !admin::is_admin() {
        log("backup", ACTION, "warning", "Pominięto — wymagane uprawnienia administratora.");
        return Action::admin("Tworzenie punktu przywracania Windows wymaga uprawnień administratora. Kliknij „Uruchom jako Administrator”.");
    }
    let script = format!(
        "$ErrorActionPreference = 'Stop'; Checkpoint-Computer -Description {} -RestorePointType 'MODIFY_SETTINGS'",
        os::quote(&label)
    );
    match os::powershell(&script, 45) {
        Ok(_) => {
            let previous = json!({ "restorePointDescription": label });
            let _ = record("restore-point", "windows-restore-point", &label, "Punkt przywracania systemu Windows (VSS)", previous);
            log("backup", ACTION, "success", &format!("Utworzono punkt przywracania: {label}"));
            Action::ok(format!("Utworzono punkt przywracania systemu Windows: „{label}”."))
        }
        Err(raw) => {
            let has = |words: &[&str]| crate::util::has_any(&raw, words);
            let friendly = if has(&["1058", "disabled", "wyłączon", "not enabled", "protection"]) {
                "Ochrona systemu (Przywracanie systemu) jest wyłączona na dysku C:. Włącz ją w ustawieniach Windows (SystemPropertiesProtection.exe), aby tworzyć punkty przywracania."
            } else if has(&["1440", "24 hour", "already been created", "frequency", "częstotliw"]) {
                "Windows pozwala domyślnie na 1 punkt przywracania na 24 godziny — świeży punkt został już utworzony wcześniej dzisiaj."
            } else {
                "Nie udało się utworzyć punktu przywracania systemu Windows."
            };
            log("backup", ACTION, "error", friendly);
            Action::fail(friendly).details(raw.trim().chars().take(400).collect::<String>())
        }
    }
}

fn str_of<'a>(v: &'a Value, name: &str) -> &'a str {
    v[name].as_str().unwrap_or("")
}

fn restore_registry(item: &Value) -> Result<(), String> {
    let (key, name) = (str_of(item, "key"), str_of(item, "name"));
    if key.is_empty() {
        return Ok(());
    }
    if item["existed"] != true {
        // What the tweak created may be gone already; that is the wanted state
        let _ = if item["deleteKeyOnRestore"] == true { os::reg_delete_key(key) } else { os::reg_delete_value(key, name) };
        return Ok(());
    }
    let kind = item["type"].as_str().unwrap_or("REG_SZ");
    os::reg_set(key, name, kind, &crate::util::text(&item["value"]))
}

fn restore_service(name: &str, start: &str, was_running: bool) -> Result<(), String> {
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c)) {
        return Ok(());
    }
    let start = match start.to_lowercase() {
        s if s.starts_with("auto") => "Automatic",
        s if s.starts_with("dis") => "Disabled",
        _ => "Manual",
    };
    os::service_set_start(name, start)?;
    if was_running {
        let _ = os::service_run(name, true);
    }
    Ok(())
}

fn restore_dns(adapter: &Value, servers: &Value, dhcp: &Value) -> Result<(), String> {
    let servers: Vec<&str> = servers.as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    match adapter.as_str() {
        None | Some("") => Ok(()),
        Some(name) => network::write_dns(name, if *dhcp == true { &[] } else { &servers }),
    }
}

/// Entries that only store the previous on/off state are undone by the module that made the change.
fn restore_through_owner(entry: &Value) -> Option<Action> {
    let (prev, target) = (&entry["previousState"], str_of(entry, "targetId"));
    let kind = str_of(entry, "type");
    if kind == "game-config" {
        // Without a file it was already undone on the games page
        return Some(if games::has_backup(target) { games::restore_config(target) } else { Action::ok("") });
    }
    if kind == "service" {
        let start = prev["startType"].as_str().filter(|s| ["Automatic", "Manual", "Disabled"].contains(s))?;
        let res = startup::set_service(target, start);
        if res.success && prev["wasRunning"] == true {
            let _ = os::service_run(target, true);
        }
        return Some(res);
    }
    if let (true, Some(tasks)) = (target == "telemetry-tasks:all", prev["tasks"].as_array()) {
        for t in tasks {
            let res = startup::set_telemetry_task(str_of(t, "path"), t["enabled"] == true);
            if !res.success {
                return Some(res);
            }
        }
        return Some(Action::ok(""));
    }
    let enabled = prev["enabled"].as_bool()?;
    match (kind, target) {
        ("startup", _) => Some(match prev["taskPath"].as_str() {
            Some(path) => startup::set_telemetry_task(path, enabled),
            None => startup::set_item(target, enabled),
        }),
        ("network", "hosts-telemetry-blocker") => Some(network::set_hosts_blocker(enabled)),
        ("network", _) => Some(network::set_tweak(target, enabled).into()),
        ("tweak", "disable-hibernation") => Some(disk::set_hibernation(enabled)),
        _ => None,
    }
}

/// Number of settings put back, or the answer that explains why not.
fn undo(entry: &Value) -> Result<usize, Action> {
    let prev = &entry["previousState"];
    let is_admin = admin::is_admin();
    let needs_admin = |what: &str| {
        if is_admin {
            return Ok(());
        }
        Err(Action::admin(format!("Przywrócenie {what} wymaga uprawnień administratora. Kliknij „Uruchom jako Administrator”.")))
    };
    let failed = |details: String| {
        let label = str_of(entry, "label");
        log("backup", &format!("Błąd przywracania: {label}"), "error", &details);
        Action::fail(format!("Nie udało się przywrócić kopii „{label}”.")).details(details)
    };
    let machine = |item: &Value| {
        let key = str_of(item, "key").to_uppercase();
        key.starts_with("HKLM") || key.starts_with("HKEY_LOCAL_MACHINE")
    };
    let mut done = 0;

    // One flat record is how the oldest versions stored a registry value
    let flat = [prev.clone()];
    let registry: &[Value] = match prev["registryValues"].as_array() {
        Some(items) => items,
        None if prev["key"].is_string() && prev["name"].is_string() => &flat,
        None => &[],
    };
    if registry.iter().any(machine) {
        needs_admin("tej kopii")?;
    }
    for item in registry {
        restore_registry(item).map_err(failed)?;
        done += 1;
    }

    if let Some(plan) = prev["powerPlanGuid"].as_str().filter(|g| crate::power::parse(g).is_some()) {
        os::power_activate(plan).map_err(failed)?;
        done += 1;
    }
    if let Some(items) = prev["powerSettings"].as_array() {
        needs_admin("ustawień zasilania")?;
        for p in items {
            let value = |name: &str| p[name].as_u64().map(|v| v as u32);
            let (scheme, sub, set) = (str_of(p, "schemeGuid"), str_of(p, "subgroupGuid"), str_of(p, "settingGuid"));
            os::power_write(scheme, sub, set, value("acValue"), value("dcValue")).map_err(failed)?;
            done += 1;
        }
    }

    if let Some(items) = prev["services"].as_array() {
        needs_admin("usług Windows")?;
        for s in items {
            restore_service(str_of(s, "name"), str_of(s, "startType"), s["wasRunning"] == true).map_err(failed)?;
            done += 1;
        }
    } else if let (Some(name), Some(start)) = (prev["serviceName"].as_str(), prev["startType"].as_str()) {
        needs_admin("usługi Windows")?;
        restore_service(name, start, prev["wasRunning"] == true).map_err(failed)?;
        done += 1;
    }

    if let Some(on) = prev["memoryCompression"].as_bool() {
        needs_admin("kompresji pamięci RAM")?;
        tweaks::set_memory_compression(on).map_err(failed)?;
        done += 1;
    }

    let dns = &prev["dns"];
    if dns.is_object() || prev["adapterName"].is_string() {
        needs_admin("ustawień DNS")?;
        if dns.is_object() {
            restore_dns(&dns["adapterName"], &dns["servers"], &dns["isDhcp"]).map_err(failed)?;
        } else {
            restore_dns(&prev["adapterName"], &prev["dnsServers"], &prev["isDhcp"]).map_err(failed)?;
        }
        done += 1;
    }

    if done == 0 {
        let target = str_of(entry, "targetId");
        let res = match (str_of(entry, "type"), prev["wasEnabled"].as_bool()) {
            ("tweak", Some(on)) => Some(tweaks::set(target, on).into()),
            ("network", Some(on)) => Some(network::set_tweak(target, on).into()),
            _ => restore_through_owner(entry),
        };
        match res {
            Some(Action { success: true, .. }) => done = 1,
            Some(res) => return Err(Action { details: None, ..res }),
            None => return Err(Action::fail(format!("Kopii „{}” nie da się przywrócić automatycznie.", str_of(entry, "label")))),
        }
    }
    Ok(done)
}

pub fn restore(id: &str) -> Action {
    let Some(entry) = state(|s| s.backups.iter().find(|b| b["id"] == id).cloned()) else {
        return Action::fail(format!("Nie znaleziono kopii zapasowej o identyfikatorze {id}."));
    };
    if entry["type"] == "restore-point" {
        return match std::process::Command::new(os::tool("rstrui.exe")).spawn() {
            Ok(_) => Action::ok("Otwarto kreator Przywracania systemu Windows (rstrui.exe), aby przywrócić wybrany punkt."),
            Err(_) => Action::fail("Punkty przywracania systemu Windows (VSS) należy przywrócić za pomocą narzędzia systemowego „Przywracanie systemu” (rstrui.exe)."),
        };
    }
    let outer = RESTORING.replace(true);
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| undo(&entry)));
    RESTORING.set(outer);
    let done = match result {
        Ok(Ok(n)) => n,
        Ok(Err(refused)) => return refused,
        Err(panic) => std::panic::resume_unwind(panic),
    };

    state(|s| {
        if let Some(b) = s.backups.iter_mut().find(|b| b["id"] == id) {
            b["restored"] = json!(true);
        }
    });
    let _ = save_backups();
    match str_of(&entry, "type") {
        "tweak" => tweaks::invalidate(),
        "network" | "dns" => network::invalidate(),
        _ => {}
    }
    let label = str_of(&entry, "label");
    log("backup", &format!("Przywrócono: {label}"), "success", &format!("Przywrócono {done} parametr(ów) z kopii {id}."));
    Action::ok(format!("Przywrócono poprzedni stan dla: „{label}”."))
}

pub fn restore_all() -> Action {
    // Newest first, so that the oldest snapshot of a setting has the last word
    let ids: Vec<String> = list()
        .iter()
        .filter(|b| !is_restored(b) && b["type"] != "restore-point")
        .filter_map(|b| b["id"].as_str().map(String::from))
        .collect();
    if ids.is_empty() {
        return Action::ok("Brak aktywnych zmian FPSMAX do przywrócenia.");
    }
    let (mut restored, mut failed, mut needs_admin) = (0, 0, false);
    for id in ids {
        let res = restore(&id);
        if res.success {
            restored += 1;
        } else {
            failed += 1;
            needs_admin |= res.requires_admin;
        }
    }
    let status = if failed == 0 { "success" } else if restored > 0 { "warning" } else { "error" };
    log("backup", "Przywróć wszystkie zmiany", status, &format!("Przywrócono {restored} kopii, niepowodzeń: {failed}."));
    let message = if failed == 0 {
        format!("Przywrócono wszystkie zmiany FPSMAX ({restored} wpisów).")
    } else if restored > 0 {
        format!("Przywrócono {restored} zmian, pominięto {failed}{}.", if needs_admin { " (wymagane uprawnienia administratora)" } else { "" })
    } else if needs_admin {
        "Nie udało się przywrócić zmian — uruchom FPSMAX jako Administrator i spróbuj ponownie.".into()
    } else {
        "Nie udało się przywrócić zapisanych kopii zapasowych.".into()
    };
    Action { requires_admin: needs_admin, ..Action::new(failed == 0, message) }
}

/// Where the save dialog starts.
pub fn default_export_path() -> std::path::PathBuf {
    home().join("Desktop").join(format!("fpsmax-profil-{}.json", &now_iso()[..10]))
}

pub fn export_profile(path: &Path) -> Value {
    let enabled = |all: Vec<tweaks::State>| all.into_iter().filter(|t| t.enabled).map(|t| t.tweak.id).collect::<Vec<_>>();
    let on = enabled(tweaks::all());
    let count = on.len();
    let payload = json!({
        "version": "1.0.0",
        "exportedAt": now_iso(),
        "appName": "FPSMAX",
        "activeProfile": tweaks::active_profile(),
        "enabledTweaks": on,
        "enabledNetworkTweaks": enabled(network::tweaks()),
        "theme": crate::settings::get().theme,
    });
    if let Err(e) = std::fs::write(path, serde_json::to_vec_pretty(&payload).unwrap_or_default()) {
        return json!(Action::fail("Nie udało się zapisać pliku profilu.").details(e.to_string()));
    }
    log("profile", "Eksport profilu", "success", &format!("Zapisano profil ({count} optymalizacji) w {}", path.display()));
    json!({
        "success": true,
        "filePath": path,
        "message": format!("Wyeksportowano profil FPSMAX ({count} optymalizacji systemowych)."),
    })
}

pub fn import_profile(path: &Path) -> Value {
    let Some(profile) = std::fs::read(path).ok().and_then(|raw| serde_json::from_slice::<Value>(&raw).ok()) else {
        return json!(Action::fail("Nie udało się odczytać lub przetworzyć pliku profilu JSON."));
    };
    let Some(wanted) = profile["enabledTweaks"].as_array().filter(|_| profile["appName"] == "FPSMAX") else {
        return json!(Action::fail("Wybrany plik nie jest prawidłowym profilem FPSMAX."));
    };
    let mut results: Vec<Action> = wanted.iter().filter_map(Value::as_str).map(|id| tweaks::set(id, true).into()).collect();
    let net = profile["enabledNetworkTweaks"].as_array().into_iter().flatten().filter_map(Value::as_str);
    results.extend(net.map(|id| Action::from(network::set_tweak(id, true))));
    if let Some(p) = profile["activeProfile"].as_str().filter(|p| CATALOG.profiles.iter().any(|x| x.id == **p)) {
        tweaks::apply_profile(p);
    }
    let applied = results.iter().filter(|r| r.success).count();
    let failed = results.len() - applied;
    let needs_admin = results.iter().any(|r| r.requires_admin);
    let file = path.file_name().unwrap_or_default().to_string_lossy();
    let status = if failed == 0 { "success" } else { "warning" };
    log("profile", "Import profilu", status, &format!("Zaimportowano z {file}: zastosowano {applied}, pominięto {failed}."));
    let message = if failed == 0 {
        format!("Zaimportowano profil FPSMAX — zastosowano {applied} optymalizacji.")
    } else {
        format!("Zastosowano {applied} optymalizacji, pominięto {failed}{}.", if needs_admin { " (wymagane uprawnienia administratora)" } else { "" })
    };
    let mut out = json!(Action { requires_admin: needs_admin, ..Action::new(applied > 0 || failed == 0, message) });
    out["appliedCount"] = json!(applied);
    out
}

#[cfg(test)]
pub fn forget() {
    *STATE.l() = None;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::os::fake;

    /// Records, restores and returns (answer, marked as restored).
    fn round_trip(kind: &str, target: &str, previous: Value) -> (Action, bool) {
        let id = record(kind, target, target, "", previous).unwrap();
        let before = list().len();
        fake::STATE.lock().unwrap().calls.clear();
        let res = restore(&id);
        assert_eq!(list().len(), before, "restoring must not record new backups");
        let marked = list().iter().any(|b| b["id"] == id.as_str() && is_restored(b));
        (res, marked)
    }

    #[test]
    fn owners_undo_their_changes() {
        let _turn = fake::turn();
        let service = &CATALOG.managed_services_catalog[0].name;
        let (res, marked) = round_trip("service", service, json!({ "startType": "Automatic", "wasRunning": true }));
        assert!(res.success && marked, "{res:?}");
        assert!(fake::ran(&format!("service config {service} Automatic")) && fake::ran(&format!("service start {service}")));

        let task = &CATALOG.telemetry_tasks_catalog[0].path;
        let enable = format!("task enable {task}");
        let (res, marked) = round_trip("startup", "telemetry-task:x", json!({ "taskPath": task, "enabled": true }));
        assert!(res.success && marked && fake::ran(&enable), "{res:?}");
        let (res, marked) = round_trip("startup", "telemetry-tasks:all", json!({ "tasks": [{ "path": task, "enabled": true }] }));
        assert!(res.success && marked && fake::ran(&enable), "{res:?}");

        let (res, marked) = round_trip("tweak", "disable-hibernation", json!({ "enabled": true }));
        assert!(res.success && marked && fake::ran("powercfg.exe /hibernate on"), "{res:?}");
    }

    #[test]
    fn what_cannot_be_undone_is_not_marked() {
        let _turn = fake::turn();
        for (kind, target, previous) in [
            ("network", "x", json!({})),
            ("startup", "gone", json!({ "id": "gone", "enabled": true })),
        ] {
            let (res, marked) = round_trip(kind, target, previous);
            assert!(!res.success && !marked);
        }
        fake::STATE.lock().unwrap().answer = |cmd| if cmd.starts_with("netsh") { Err("boom".into()) } else { Ok(String::new()) };
        let (res, marked) = round_trip("network", "enable-rss", json!({ "enabled": false }));
        assert!(!res.success && !marked);
    }

    #[test]
    fn registry_goes_back_to_what_an_old_version_recorded() {
        let _turn = fake::turn();
        let previous = json!({ "tweakId": "t", "wasEnabled": false, "registryValues": [
            { "key": r"HKCU\A", "name": "x", "existed": true, "type": "REG_DWORD", "value": "7" },
            { "key": r"HKCU\A", "name": "y", "existed": false },
        ]});
        os::reg_set(r"HKCU\A", "x", "REG_DWORD", "1").unwrap();
        os::reg_set(r"HKCU\A", "y", "REG_DWORD", "1").unwrap();
        let (res, marked) = round_trip("tweak", "t", previous);
        assert!(res.success && marked);
        assert_eq!(os::reg_get(r"HKCU\A", "x"), Some(("REG_DWORD".into(), "7".into())));
        assert_eq!(os::reg_get(r"HKCU\A", "y"), None);
    }

    #[test]
    fn backup_is_on_disk_before_the_system_is_touched() {
        let _turn = fake::turn();
        let id = record("tweak", "t", "t", "", json!({})).unwrap();
        assert!(std::fs::read_to_string(data_dir().join("backups.json")).unwrap().contains(&id));
    }

    #[test]
    fn damaged_backups_fall_back_to_the_previous_copy_and_are_kept_aside() {
        let _turn = fake::turn();
        std::fs::write(data_dir().join("backups.json"), r#"[{"id":"bkp-1""#).unwrap();
        std::fs::write(data_dir().join("backups.json.bak"), r#"[{"id":"bkp-1","type":"tweak","extra":1}]"#).unwrap();
        forget();
        assert_eq!(list().len(), 1);
        record("tweak", "t", "t", "", json!({})).unwrap();
        let saved = std::fs::read_to_string(data_dir().join("backups.json")).unwrap();
        assert!(saved.contains("bkp-1") && saved.contains("extra"));
        let mut names = std::fs::read_dir(data_dir()).unwrap().flatten().map(|f| f.file_name().to_string_lossy().into_owned());
        assert!(names.any(|n| n.starts_with("backups.json.corrupt-")));
    }

    #[test]
    fn a_step_interrupted_by_a_crash_is_blocked_until_reset() {
        let _turn = fake::turn();
        write_json(&data_dir().join("watchdog.json"), &json!({ "enabled": true, "activeStep": "tweak:x", "disabledSteps": [] })).unwrap();
        forget();
        assert!(guarded("tweak:x", Duration::from_secs(1), || Ok(())).is_err());
        assert!(guarded("tweak:y", Duration::from_secs(1), || Ok(())).is_ok());
        reset_watchdog();
        assert!(guarded("tweak:x", Duration::from_secs(1), || Ok(())).is_ok());
    }
}
