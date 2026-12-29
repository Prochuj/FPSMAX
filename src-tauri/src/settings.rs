//! Settings, overlay layout and shortcut groups: what the user chose, kept in %APPDATA%\FPSMAX.
use crate::util::{Action, Lock, data_dir, merged, read_json, write_json};
use crate::user_shell;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub theme: String,
    pub glass_mode: bool,
    pub minimize_to_tray: bool,
    pub start_with_windows: bool,
    pub startup_animation: bool,
    pub animations: bool,
    pub auto_start_boost: bool,
    pub sidebar_collapsed: bool,
    pub language: String,
    pub overlay_hotkey: String,
    pub measure_fps: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            theme: "emerald-obsidian".into(),
            glass_mode: false,
            minimize_to_tray: true,
            start_with_windows: false,
            startup_animation: true,
            animations: true,
            auto_start_boost: false,
            sidebar_collapsed: false,
            language: "pl".into(),
            overlay_hotkey: "Alt+I".into(),
            measure_fps: true,
        }
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Overlay {
    pub visible: bool,
    pub show_hud: bool,
    pub show_fps: bool,
    pub show_graph: bool,
    pub show_cpu: bool,
    pub show_gpu: bool,
    pub show_ram: bool,
    pub show_ping: bool,
    pub show_clock: bool,
    pub hud_position: String,
    pub hud_opacity: f64,
    pub crosshair: Crosshair,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct Crosshair {
    pub enabled: bool,
    pub style: String,
    pub color: String,
    pub size: f64,
    pub thickness: f64,
    pub gap: f64,
    pub opacity: f64,
    pub outline: bool,
}

impl Default for Crosshair {
    fn default() -> Self {
        Crosshair {
            enabled: false,
            style: "cross".into(),
            color: "#10B981".into(),
            size: 12.0,
            thickness: 2.0,
            gap: 4.0,
            opacity: 0.9,
            outline: true,
        }
    }
}

impl Default for Overlay {
    fn default() -> Self {
        Overlay {
            visible: false,
            show_hud: true,
            show_fps: true,
            show_graph: true,
            show_cpu: true,
            show_gpu: true,
            show_ram: true,
            show_ping: true,
            show_clock: true,
            hud_position: "top-left".into(),
            hud_opacity: 0.85,
            crosshair: Crosshair::default(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone)]
struct Item {
    #[serde(default)]
    path: String,
    #[serde(default)]
    args: Option<String>,
    #[serde(flatten)]
    rest: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Group {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    items: Vec<Item>,
    #[serde(flatten)]
    rest: Map<String, Value>,
}

struct State {
    settings: Settings,
    overlay: Overlay,
    groups: Vec<Group>,
    dirty: Vec<&'static str>,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);

fn load() -> State {
    let read = |name: &str| read_json::<Value>(&data_dir().join(name)).unwrap_or_default();
    let mut overlay = merged(&Overlay::default(), &read("overlay.json"));
    overlay.visible = false; // never over the desktop right after the start
    State {
        settings: merged(&Settings::default(), &read("settings.json")),
        overlay,
        groups: serde_json::from_value(read("shortcuts.json")).unwrap_or_default(),
        dirty: Vec::new(),
    }
}

fn state<R>(work: impl FnOnce(&mut State) -> R) -> R {
    work(STATE.l().get_or_insert_with(load))
}

/// Sliders send dozens of changes a second, so the file waits for a pause.
fn changed(s: &mut State, file: &'static str) {
    if s.dirty.is_empty() {
        std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(200));
            flush();
        });
    }
    if !s.dirty.contains(&file) {
        s.dirty.push(file);
    }
}

pub fn flush() {
    static FILES: Mutex<()> = Mutex::new(());
    let _files = FILES.l();
    let files: Vec<(&str, Value)> = state(|s| {
        let content = |s: &State, name: &str| match name {
            "settings.json" => json!(s.settings),
            "overlay.json" => json!(s.overlay),
            _ => json!(s.groups),
        };
        std::mem::take(&mut s.dirty).into_iter().map(|f| (f, content(s, f))).collect()
    });
    for (name, value) in files {
        let _ = write_json(&data_dir().join(name), &value);
    }
}

pub fn get() -> Settings {
    state(|s| s.settings.clone())
}

/// Returns (before, after).
pub fn update(patch: &Value) -> (Settings, Settings) {
    state(|s| {
        let after = merged(&s.settings, patch);
        let before = std::mem::replace(&mut s.settings, after.clone());
        changed(s, "settings.json");
        (before, after)
    })
}

pub fn overlay() -> Overlay {
    state(|s| s.overlay.clone())
}

pub fn update_overlay(patch: &Value) -> Overlay {
    state(|s| {
        s.overlay = merged(&s.overlay, patch);
        changed(s, "overlay.json");
        s.overlay.clone()
    })
}

pub fn groups() -> Vec<Group> {
    state(|s| s.groups.clone())
}

pub fn save_group(raw: &Value) -> Vec<Group> {
    if let Ok(group) = serde_json::from_value::<Group>(raw.clone()) {
        state(|s| {
            match s.groups.iter_mut().find(|g| g.id == group.id) {
                Some(old) => *old = group,
                None => s.groups.push(group),
            }
            changed(s, "shortcuts.json");
        });
    }
    groups()
}

pub fn delete_group(id: &str) -> Vec<Group> {
    state(|s| {
        s.groups.retain(|g| g.id != id);
        changed(s, "shortcuts.json");
    });
    groups()
}

pub fn launch_group(id: &str) -> Action {
    let Some(group) = groups().into_iter().find(|g| g.id == id) else { return Action::fail("Nie znaleziono grupy skrótów.") };
    let launch = |i: &&Item| {
        let folder = Path::new(&i.path).parent().unwrap_or(Path::new("")).to_string_lossy();
        !i.path.is_empty() && user_shell::launch_as_user(&i.path, i.args.as_deref().unwrap_or("").trim(), &folder).is_ok()
    };
    match group.items.iter().filter(launch).count() {
        0 => Action::fail(format!("Nie udało się uruchomić aplikacji z grupy „{}”.", group.name)),
        n => Action::ok(format!("Uruchomiono {n} z {} aplikacji w grupie „{}”.", group.items.len(), group.name)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::os::fake;

    #[test]
    fn files_of_the_older_version_are_read_and_kept() {
        let _turn = fake::turn();
        let write = |name: &str, v: Value| write_json(&data_dir().join(name), &v).unwrap();
        write("settings.json", json!({ "theme": "x", "minimizeToTray": false, "future": 1 }));
        write("overlay.json", json!({ "visible": true, "crosshair": { "size": 20 } }));
        write("shortcuts.json", json!([{ "id": "a", "name": "Gry", "icon": "gamepad", "items": [{ "path": "C:\\a.exe" }] }]));
        *STATE.l() = None;
        assert!(get().theme == "x" && !get().minimize_to_tray && get().measure_fps);
        let o = overlay();
        assert!(!o.visible && o.crosshair.size == 20.0 && o.crosshair.gap == 4.0);
        assert!(launch_group("a").success && fake::ran("launch C:\\a.exe"));
        update(&json!({ "theme": "y" }));
        save_group(&json!({ "id": "b", "name": "Nowa", "items": [] }));
        flush();
        let saved: Value = read_json(&data_dir().join("shortcuts.json")).unwrap();
        assert_eq!((saved[0]["icon"].as_str(), saved.as_array().unwrap().len()), (Some("gamepad"), 2));
        assert_eq!(read_json::<Value>(&data_dir().join("settings.json")).unwrap()["theme"], "y");
        *STATE.l() = None;
    }
}
