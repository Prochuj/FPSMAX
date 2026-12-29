//! What starts with Windows, services, telemetry tasks and Store apps that came with Windows.
use crate::catalog::{App, CATALOG, Service};
use crate::util::{Action, Cache, Lock, data_dir, env_dir, has_any, now_ms, read_json, write_json};
use crate::{admin, backup, os, system, tweaks};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

fn refused(e: &str) -> bool {
    has_any(e, &["access", "denied", "permission", "odmowa"])
}

// --- Startup programs ---

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    id: String,
    name: String,
    publisher: &'static str,
    command: String,
    source: &'static str,
    location: String,
    enabled: bool,
    impact: &'static str,
    requires_admin: bool,
    #[serde(skip)]
    place: Place,
}

#[derive(Clone)]
enum Place {
    /// Key with Task Manager's switches.
    Registry(&'static str),
    /// Full path of the task.
    Task(String),
    /// The shortcut, where it is or was.
    File(PathBuf),
}

/// A shortcut moved out of the startup folder.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Disabled {
    id: String,
    name: String,
    original_path: PathBuf,
    backup_path: PathBuf,
    requires_admin: bool,
}

fn impact(text: &str) -> &'static str {
    const HIGH: [&str; 23] = [
        "steam", "epic", "discord", "spotify", "teams", "adobe", "onedrive", "chrome", "msedge", "opera", "brave", "riot", "vanguard",
        "battle.net", "overwolf", "razer", "icue", "lghub", "wallpaper", "obs", "medal", "curseforge", "xbox",
    ];
    const MEDIUM: [&str; 11] =
        ["update", "sync", "cloud", "helper", "tray", "launcher", "manager", "agent", "nvidia", "amd", "realtek"];
    if has_any(text, &HIGH) { "high" } else if has_any(text, &MEDIUM) { "medium" } else { "low" }
}

fn publisher(text: &str) -> &'static str {
    const KNOWN: [(&[&str], &str); 14] = [
        (&["microsoft", "onedrive", "msedge"], "Microsoft"),
        (&["steam", "valve"], "Valve"),
        (&["discord"], "Discord Inc."),
        (&["spotify"], "Spotify"),
        (&["nvidia"], "NVIDIA"),
        (&["amd", "radeon"], "AMD"),
        (&["intel"], "Intel"),
        (&["epic"], "Epic Games"),
        (&["riot"], "Riot Games"),
        (&["google", "chrome"], "Google"),
        (&["razer"], "Razer"),
        (&["logitech", "lghub"], "Logitech"),
        (&["corsair", "icue"], "Corsair"),
        (&["adobe"], "Adobe"),
    ];
    KNOWN.iter().find(|(words, _)| has_any(text, words)).map_or("Aplikacja użytkownika", |(_, name)| name)
}

#[allow(clippy::too_many_arguments)]
fn item(id: String, name: String, command: String, source: &'static str, location: String, enabled: bool, requires_admin: bool, place: Place) -> Item {
    // The path of every shortcut contains "Microsoft"
    let text = if source == "folder" { name.clone() } else { format!("{name} {command}") };
    Item { publisher: publisher(&text), impact: impact(&text), id, name, command, source, location, enabled, requires_admin, place }
}

/// (id of the source, location, key with the switches). Backups refer to items by these texts, so they must not change.
fn run_key(key: &str) -> (&'static str, &'static str, &'static str) {
    match key {
        "hkcu" => ("hkcu", r"HKCU\...\Run", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"),
        "hklm" => ("hklm", r"HKLM\...\Run", r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"),
        _ => ("hklm", r"HKLM\WOW6432Node\...\Run", r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32"),
    }
}

fn folder(everyone: bool) -> (PathBuf, &'static str) {
    let (base, label) = if everyone { ("PROGRAMDATA", "Folder Autostart (Wszyscy)") } else { ("APPDATA", "Folder Autostart (Użytkownik)") };
    (env_dir(base).join(r"Microsoft\Windows\Start Menu\Programs\Startup"), label)
}

fn store() -> PathBuf {
    data_dir().join("disabled-startup.json")
}

/// Err when the file exists but cannot be read: writing a new one would lose the way back for its shortcuts.
fn disabled() -> Result<Vec<Disabled>, String> {
    if !store().exists() {
        return Ok(Vec::new());
    }
    read_json(&store()).ok_or_else(|| "Nie udało się odczytać listy wyłączonych skrótów.".into())
}

fn read_items() -> Vec<Item> {
    let mut out: Vec<Item> = Vec::new();
    let (run, tasks) = if cfg!(test) { (vec![], vec![]) } else { (system::run_entries(), system::logon_tasks().unwrap_or_default()) };
    for e in run {
        let (source, location, switches) = run_key(e.key);
        let id = format!("{source}:{location}:{}", e.name);
        out.push(item(id, e.name, e.command, source, location.into(), e.enabled, source == "hklm", Place::Registry(switches)));
    }
    for t in tasks {
        let path = format!("{}{}", t.path, t.name);
        let location = format!("Harmonogram ({})", t.path);
        out.push(item(format!("task:{path}"), t.name, t.command, "scheduled-task", location, t.enabled, true, Place::Task(path)));
    }
    for everyone in [false, true] {
        let (dir, label) = folder(everyone);
        for file in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = file.path();
            if !path.is_file() || file.file_name().eq_ignore_ascii_case("desktop.ini") {
                continue;
            }
            let plain = path.extension().is_some_and(|e| ["lnk", "url", "exe", "bat", "cmd"].iter().any(|x| e.eq_ignore_ascii_case(x)));
            let name = if plain { path.file_stem() } else { path.file_name() }.unwrap_or_default().to_string_lossy().into_owned();
            let command = path.display().to_string();
            out.push(item(format!("folder:{}", command.to_lowercase()), name, command, "folder", label.into(), true, everyone, Place::File(path)));
        }
    }
    for d in disabled().unwrap_or_default() {
        if d.backup_path.exists() && !out.iter().any(|i| i.id == d.id) {
            let command = d.original_path.display().to_string();
            out.push(item(d.id, d.name, command, "folder", folder(d.requires_admin).1.into(), false, d.requires_admin, Place::File(d.original_path)));
        }
    }
    out.sort_by_cached_key(|i| (!i.enabled, i.name.to_lowercase()));
    out
}

static ITEMS: Cache<Vec<Item>> = Cache::new(Duration::from_secs(30));

pub fn items() -> Vec<Item> {
    ITEMS.get(read_items)
}

fn move_file(from: &Path, to: &Path) -> Result<(), String> {
    if let Some(dir) = to.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    // Renaming fails between drives
    std::fs::rename(from, to)
        .or_else(|_| std::fs::copy(from, to).and_then(|_| std::fs::remove_file(from)))
        .map_err(|e| e.to_string())
}

fn switch_shortcut(i: &Item, path: &Path, on: bool) -> Result<(), String> {
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.l();
    let mut list = disabled()?;
    if on {
        let entry = list.iter().find(|d| d.id == i.id && d.backup_path.exists()).ok_or("Nie znaleziono kopii zapasowej skrótu do przywrócenia.")?;
        move_file(&entry.backup_path, &entry.original_path)?;
        list.retain(|d| d.id != i.id);
        return write_json(&store(), &list).map_err(|e| e.to_string());
    }
    if !path.exists() {
        return Err("Plik skrótu autostartu już nie istnieje.".into());
    }
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let backup_path = data_dir().join("disabled-startup-files").join(format!("{}_{name}", now_ms()));
    list.retain(|d| d.id != i.id);
    list.push(Disabled {
        id: i.id.clone(), name: i.name.clone(), original_path: path.into(), backup_path: backup_path.clone(), requires_admin: i.requires_admin,
    });
    // The list goes first: a moved shortcut that is not on it could not be found again
    write_json(&store(), &list).map_err(|e| e.to_string())?;
    move_file(path, &backup_path)
}

pub fn set_item(id: &str, on: bool) -> Action {
    let find = || items().into_iter().find(|i| i.id == id);
    let Some(i) = find().or_else(|| {
        ITEMS.clear();
        find()
    }) else {
        return Action::fail("Nie znaleziono wskazanego elementu autostartu.");
    };
    let name = &i.name;
    if i.requires_admin && !admin::is_admin() {
        return Action::admin(format!("Zmiana elementu „{name}” ({}) wymaga uprawnień administratora.", i.location));
    }
    let description = format!("Poprzedni stan: {}", if i.enabled { "Włączony" } else { "Wyłączony" });
    if let Err(e) = backup::record("startup", id, &format!("Autostart: {name}"), &description, json!({ "id": id, "enabled": i.enabled })) {
        return Action::fail(e);
    }
    let done = match &i.place {
        // The same switch as in Task Manager; the entry itself stays
        Place::Registry(key) => os::reg_set(key, name, "REG_BINARY", &format!("{}{}", if on { "02" } else { "03" }, "00".repeat(11))),
        Place::Task(path) => os::task_enable(path, on),
        Place::File(path) => switch_shortcut(&i, path, on),
    };
    ITEMS.clear();
    if let Err(e) = done {
        let message = format!("Nie udało się zmienić stanu „{name}”: {e}");
        return Action { requires_admin: refused(&e), ..Action::fail(message) };
    }
    let message = format!("Autostart „{name}” został {}.", if on { "włączony" } else { "wyłączony" });
    backup::log("startup", "Zmiana autostartu", "success", &message);
    Action::ok(message)
}

// --- Services ---

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ServiceRow {
    #[serde(flatten)]
    service: Service,
    status: &'static str,
    start_type: &'static str,
}

static SERVICES: Cache<Vec<ServiceRow>> = Cache::new(Duration::from_secs(30));

pub fn services() -> Vec<ServiceRow> {
    SERVICES.get(|| {
        let all = &CATALOG.managed_services_catalog;
        let states = os::services(&all.iter().map(|s| s.name.as_str()).collect::<Vec<_>>());
        let row = |s: &Service| {
            let (status, start_type) = states.get(&s.name).map_or(("Unknown", "Unknown"), |x| (x.status, x.start_type));
            ServiceRow { service: s.clone(), status, start_type }
        };
        all.iter().map(row).collect()
    })
}

/// Only services from the catalog may be changed.
pub fn set_service(name: &str, start: &str) -> Action {
    let Some(row) = services().into_iter().find(|s| s.service.name.eq_ignore_ascii_case(name.trim())) else {
        return Action::fail(format!("Usługa „{name}” nie znajduje się na bezpiecznej liście usług FPSMAX."));
    };
    let mode = match start {
        "Automatic" => "Automatyczny",
        "Manual" => "Ręczny",
        "Disabled" => "Wyłączony",
        _ => return Action::fail(format!("Nieznany tryb usługi: {start}.")),
    };
    let (name, shown) = (&row.service.name, &row.service.display_name);
    if !admin::is_admin() {
        return Action::admin(format!("Zmiana trybu usługi „{shown}” wymaga uprawnień administratora."));
    }
    let previous = json!({ "name": name, "startType": row.start_type, "wasRunning": row.status == "Running" });
    let description = format!("Poprzedni tryb uruchomienia: {}", row.start_type);
    if let Err(e) = backup::record("service", name, &format!("Usługa: {shown}"), &description, previous) {
        return Action::fail(e);
    }
    let done = os::service_set_start(name, start);
    SERVICES.clear();
    if let Err(e) = done {
        return Action { requires_admin: refused(&e), ..Action::fail(format!("Nie udało się zmienić usługi „{shown}”: {e}")) };
    }
    if start == "Disabled" {
        let _ = os::service_run(name, false); // may be stopped already
    }
    let message = format!("Usługa „{shown}” ({name}) ustawiona na tryb: {mode}.");
    backup::log("startup", "Zmiana usługi Windows", "success", &message);
    Action::ok(message)
}

// --- Store apps ---

const PROTECTED_APPS: [&str; 13] = [
    "microsoft.windowsstore", "microsoft.storepurchaseapp", "microsoft.desktopappinstaller", "microsoft.xboxidentityprovider",
    "microsoft.gamingservices", "microsoft.windows.shellexperiencehost", "microsoft.windows.startmenuexperiencehost",
    "microsoft.windows.sechealthui", "microsoft.sechealthui", "windows.defender", "microsoft.ui.xaml", "microsoft.vclibs", "microsoft.net",
];

static APPS: Cache<Vec<Value>> = Cache::new(Duration::from_secs(60));

pub fn debloat_apps() -> Vec<Value> {
    let list = |installed: &[String]| {
        let row = |a: &App| {
            let mut row = json!(a);
            row["installed"] = json!(installed.iter().any(|p| p.eq_ignore_ascii_case(&a.package_name)));
            row
        };
        CATALOG.debloat_apps_catalog.iter().map(row).collect::<Vec<_>>()
    };
    APPS.try_get(|| system::packages().map(|p| list(&p))).unwrap_or_else(|_| list(&[]))
}

pub fn remove_apps(names: &[String]) -> Action {
    let allowed = |n: &&str| {
        !PROTECTED_APPS.iter().any(|p| n.to_lowercase().starts_with(p))
            && CATALOG.debloat_apps_catalog.iter().any(|a| a.safe_to_remove && a.package_name.eq_ignore_ascii_case(n))
    };
    let targets: Vec<&str> = names.iter().map(|n| n.trim()).filter(allowed).collect();
    if targets.is_empty() {
        return Action::fail(
            "Żadna z wybranych aplikacji nie znajduje się na bezpiecznej liście do usunięcia (Sklep Microsoft, Xbox i Defender są chronione).",
        );
    }
    let list = targets.iter().map(|t| os::quote(t)).collect::<Vec<_>>().join(",");
    let script = format!(
        "$removed = 0; $failed = 0; foreach ($name in @({list})) {{ try {{ $pkgs = @(Get-AppxPackage -Name $name -ErrorAction SilentlyContinue); \
         if ($pkgs.Count -eq 0) {{ continue }}; foreach ($p in $pkgs) {{ Remove-AppxPackage -Package $p.PackageFullName -ErrorAction Stop }}; \
         $removed++ }} catch {{ $failed++ }} }}; \"$removed $failed\""
    );
    let out = os::powershell(&script, 90).map(|o| o.stdout).unwrap_or_default();
    let mut counts = out.split_whitespace().filter_map(|n| n.parse::<u32>().ok());
    let (removed, failed) = (counts.next().unwrap_or(0), counts.next().unwrap_or(0));
    APPS.clear();
    let message = if removed > 0 {
        let rest = if failed > 0 { format!(" (nie udało się usunąć: {failed})") } else { String::new() };
        format!("Usunięto {removed} aplikacji bloatware{rest}.")
    } else if failed > 0 {
        "Nie udało się usunąć zaznaczonych aplikacji (spróbuj uruchomić FPSMAX jako Administrator).".into()
    } else {
        "Zaznaczone aplikacje nie są zainstalowane na tym koncie.".into()
    };
    backup::log("startup", "Debloat aplikacji UWP", if removed > 0 { "success" } else { "warning" }, &message);
    Action { requires_admin: removed == 0 && failed > 0, ..Action::new(removed > 0, message) }
}

// --- Telemetry tasks ---

#[derive(Serialize, Clone)]
pub struct TaskRow {
    path: String,
    name: String,
    description: String,
    enabled: bool,
    state: &'static str,
}

static TASKS: Cache<Vec<TaskRow>> = Cache::new(Duration::from_secs(30));

pub fn invalidate_tasks() {
    TASKS.clear();
}

pub fn telemetry_tasks() -> Vec<TaskRow> {
    TASKS.get(|| {
        let all = &CATALOG.telemetry_tasks_catalog;
        let states = os::task_states(&all.iter().map(|t| t.path.as_str()).collect::<Vec<_>>());
        let row = |t: &crate::catalog::TaskInfo| {
            let state = states.get(&t.path).copied().unwrap_or("Unknown");
            let enabled = matches!(state, "Ready" | "Running");
            TaskRow { path: t.path.clone(), name: t.name.clone(), description: t.description.clone(), enabled, state }
        };
        all.iter().map(row).collect()
    })
}

/// Only tasks from the catalog may be changed.
pub fn set_telemetry_task(path: &str, on: bool) -> Action {
    let Some(task) = telemetry_tasks().into_iter().find(|t| t.path.eq_ignore_ascii_case(path.trim())) else {
        return Action::fail("Wskazane zadanie nie znajduje się na bezpiecznej liście zadań telemetrii FPSMAX.");
    };
    let name = &task.name;
    if !admin::is_admin() {
        return Action::admin(format!("Zmiana zadania harmonogramu „{name}” wymaga uprawnień administratora."));
    }
    if task.state == "NotFound" {
        return Action::fail(format!("Zadanie „{name}” nie występuje w tej wersji systemu Windows."));
    }
    let description = format!("Poprzedni stan: {}", if task.enabled { "Włączone" } else { "Wyłączone" });
    let previous = json!({ "taskPath": task.path, "enabled": task.enabled });
    let label = format!("Zadanie telemetrii: {name}");
    if let Err(e) = backup::record("startup", &format!("telemetry-task:{}", task.path), &label, &description, previous) {
        return Action::fail(e);
    }
    let done = os::task_enable(&task.path, on);
    invalidate_tasks();
    if let Err(e) = done {
        let message = format!("Nie udało się {} zadania „{name}”: {e}", if on { "włączyć" } else { "wyłączyć" });
        return Action { requires_admin: refused(&e), ..Action::fail(message) };
    }
    tweaks::invalidate();
    let message = format!("Zadanie telemetrii „{name}” zostało {}.", if on { "włączone" } else { "wyłączone" });
    backup::log("startup", if on { "Włączono zadanie telemetrii" } else { "Wyłączono zadanie telemetrii" }, "success", &message);
    Action::ok(message)
}

pub fn disable_all_telemetry_tasks() -> Action {
    if !admin::is_admin() {
        return Action::admin("Wyłączanie zadań telemetrii Harmonogramu Windows wymaga uprawnień administratora.");
    }
    let active: Vec<_> = telemetry_tasks().into_iter().filter(|t| t.enabled).collect();
    if active.is_empty() {
        return Action::ok("Wszystkie zadania telemetrii z katalogu FPSMAX są już wyłączone.");
    }
    let previous = json!({ "tasks": active.iter().map(|t| json!({ "path": t.path, "enabled": true })).collect::<Vec<_>>() });
    let description = format!("Wyłączono {} aktywnych zadań telemetrii", active.len());
    if let Err(e) = backup::record("startup", "telemetry-tasks:all", "Zadania telemetrii Windows (pakiet)", &description, previous) {
        return Action::fail(e);
    }
    let off = active.iter().filter(|t| os::task_enable(&t.path, false).is_ok()).count();
    let failed = active.len() - off;
    invalidate_tasks();
    tweaks::invalidate();
    let message = if off > 0 {
        let rest = if failed > 0 { format!(" (nie udało się wyłączyć: {failed})") } else { String::new() };
        format!("Wyłączono {off} zadań telemetrii Windows{rest}.")
    } else {
        "Nie udało się wyłączyć zadań telemetrii (sprawdź uprawnienia administratora).".into()
    };
    backup::log("startup", "Wyłączono zadania telemetrii (pakiet)", if off > 0 { "success" } else { "warning" }, &message);
    Action { requires_admin: off == 0, ..Action::new(off > 0, message) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::os::fake;

    #[test]
    fn a_startup_shortcut_moves_away_and_comes_back() {
        let _turn = fake::turn();
        ITEMS.clear();
        let _ = std::fs::remove_file(store());
        let (dir, _) = folder(false);
        std::fs::create_dir_all(&dir).unwrap();
        let link = dir.join("Discord.lnk");
        std::fs::write(&link, "x").unwrap();
        let i = items().into_iter().find(|i| i.name == "Discord").unwrap();
        assert_eq!((i.publisher, i.impact, i.enabled), ("Discord Inc.", "high", true));
        assert_eq!(i.id, format!("folder:{}", link.display().to_string().to_lowercase()));

        assert!(set_item(&i.id, false).success);
        assert!(!link.exists() && items().iter().any(|x| x.id == i.id && !x.enabled));
        assert!(set_item(&i.id, true).success);
        assert!(link.exists() && items().iter().any(|x| x.id == i.id && x.enabled));
        std::fs::remove_file(&link).unwrap();

        // A damaged list must not be replaced by a new one
        std::fs::write(store(), "[{").unwrap();
        assert!(disabled().is_err());
        std::fs::remove_file(store()).unwrap();
        ITEMS.clear();
    }

    #[test]
    fn only_catalogued_services_and_apps_may_change() {
        let _turn = fake::turn();
        assert!(!set_service("RpcSs", "Disabled").success);
        assert!(!set_telemetry_task(r"\Microsoft\Windows\Defrag\ScheduledDefrag", false).success);
        assert!(!remove_apps(&["Microsoft.WindowsStore".into(), "Microsoft.Other".into()]).success);
        assert!(fake::STATE.lock().unwrap().calls.is_empty());
    }
}
