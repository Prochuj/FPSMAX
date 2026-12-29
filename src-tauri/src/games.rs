//! Installed games from Steam, Epic, GOG and Riot, and their per-game Windows settings.
use crate::catalog::{CATALOG, GamePreset};
use crate::user_shell::{join_args, launch_as_user};
use crate::util::{Action, Lock, data_dir, env_dir, has_any, now_iso, read_json, text, write_json};
use crate::{admin, backup, os, procs};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const LAYERS: &str = r"HKCU\Software\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Layers";
/// Steamworks redistributables, Linux runtimes, Proton and SteamVR
const NOT_GAMES: [&str; 6] = ["228980", "1070560", "1391110", "1628350", "1493710", "250820"];

#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Game {
    pub id: String,
    pub name: String,
    pub launcher: &'static str,
    pub install_dir: PathBuf,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exe_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exe_path: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_id: Option<String>,
    has_preset: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    preset_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    recommended_launch_options: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    applied_launch_options: Option<String>,
    priority: String,
    cpu_affinity_profile: String,
    optimized: bool,
    config_backup_exists: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_optimized_at: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Options {
    apply_launch_options: Option<bool>,
    launch_options: Option<String>,
    priority: Option<String>,
    cpu_affinity_profile: Option<String>,
    #[serde(rename = "applyQoS")]
    apply_qos: bool,
}

static GAMES: Mutex<Vec<Game>> = Mutex::new(Vec::new());

fn safe_id(id: &str) -> String {
    id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).take(96).collect()
}

fn backup_path(id: &str) -> PathBuf {
    data_dir().join("game-backups").join(format!("{}.json", safe_id(id)))
}

fn state() -> Map<String, Value> {
    read_json(&data_dir().join("games-state.json")).unwrap_or_default()
}

fn save_state(all: &Map<String, Value>) {
    let _ = write_json(&data_dir().join("games-state.json"), all);
}

/// Launchers write paths with either slash.
fn dir(path: &str) -> PathBuf {
    PathBuf::from(path.trim().replace('/', "\\"))
}

fn file_name(path: &Path) -> Option<String> {
    Some(path.file_name()?.to_string_lossy().into_owned())
}

fn game(id: String, name: &str, launcher: &'static str, install_dir: PathBuf, app_id: &str, exe_path: Option<PathBuf>) -> Game {
    let exe_name = exe_path.as_deref().and_then(file_name);
    Game { id, name: name.trim().into(), launcher, install_dir, app_id: Some(app_id.into()), exe_name, exe_path, ..Default::default() }
}

// --- Steam ---

/// Every `"key"   "value"` pair of Valve's text format, in order.
fn vdf_pairs(content: &str) -> impl Iterator<Item = (&str, String)> {
    content.lines().filter_map(|line| {
        let mut parts = line.trim().split('"');
        let key = parts.nth(1)?;
        Some((key, parts.nth(1)?.replace("\\\\", "\\")))
    })
}

pub fn steam_path() -> Option<PathBuf> {
    let from = |key, name| Some(text(&os::reg_value(key, name))).filter(|p| !p.is_empty()).map(|p| dir(&p));
    [from(r"HKCU\Software\Valve\Steam", "SteamPath"), from(r"HKLM\SOFTWARE\WOW6432Node\Valve\Steam", "InstallPath")]
        .into_iter()
        .flatten()
        .find(|p| p.exists())
        .or_else(|| {
            let usual = [r"C:\Program Files (x86)\Steam", r"C:\Program Files\Steam", r"D:\Steam"];
            usual.iter().map(PathBuf::from).find(|p| p.join("steamapps").exists())
        })
}

fn is_steam_tool(app_id: &str, name: &str) -> bool {
    let name = name.to_lowercase();
    let starts = ["steamworks common redistributables", "steam linux runtime", "directx", "vcredist"];
    NOT_GAMES.contains(&app_id) || name == "proton" || name.starts_with("proton ") || starts.iter().any(|s| name.starts_with(s))
}

fn steam_games(steam: &Path) -> Vec<Game> {
    let mut libraries = vec![steam.to_path_buf()];
    for file in [r"steamapps\libraryfolders.vdf", r"config\libraryfolders.vdf"] {
        let content = std::fs::read_to_string(steam.join(file)).unwrap_or_default();
        for (key, value) in vdf_pairs(&content) {
            // Old Steam versions numbered the libraries: "1"  "D:\\SteamLibrary"
            let numbered = key.bytes().all(|b| b.is_ascii_digit()) && value.get(1..2) == Some(":");
            if key.eq_ignore_ascii_case("path") || numbered {
                libraries.push(dir(&value));
            }
        }
    }
    let (mut seen, mut found) = (HashSet::new(), Vec::new());
    for library in libraries {
        let apps = library.join("steamapps");
        for file in std::fs::read_dir(&apps).into_iter().flatten().flatten() {
            let name = file.file_name().to_string_lossy().to_lowercase();
            if !name.starts_with("appmanifest_") || !name.ends_with(".acf") {
                continue;
            }
            let content = std::fs::read(file.path()).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
            let field = |name: &str| vdf_pairs(&content).find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v);
            let (Some(id), Some(name), Some(folder)) = (field("appid"), field("name"), field("installdir")) else { continue };
            if !is_steam_tool(&id, name.trim()) && seen.insert(id.clone()) {
                found.push(game(format!("steam-{id}"), &name, "steam", apps.join("common").join(folder), &id, None));
            }
        }
    }
    found
}

// --- Epic, GOG, Riot ---

fn epic_games() -> Vec<Game> {
    let manifests = env_dir("PROGRAMDATA").join(r"Epic\EpicGamesLauncher\Data\Manifests");
    let read = |file: std::fs::DirEntry| {
        let path = file.path();
        let m: Value = path.extension().filter(|e| e.eq_ignore_ascii_case("item")).and_then(|_| read_json(&path))?;
        let is = |name: &str| m["AppCategories"].as_array().is_some_and(|c| c.iter().any(|c| c == name));
        if m["bIsIncompleteInstall"] == true || (!is("games") && (is("engines") || is("plugins"))) {
            return None;
        }
        let field = |name: &str| m[name].as_str().filter(|s| !s.is_empty());
        let folder = dir(field("InstallLocation")?);
        let stem = path.file_stem()?.to_string_lossy().into_owned();
        let id = field("AppName").or_else(|| field("CatalogItemId")).unwrap_or(&stem);
        let exe = field("LaunchExecutable").map(|e| folder.join(dir(e)));
        Some(game(format!("epic-{}", safe_id(id)), field("DisplayName")?, "epic", folder, id, exe))
    };
    std::fs::read_dir(manifests).into_iter().flatten().flatten().filter_map(read).collect()
}

fn gog_games() -> Vec<Game> {
    let games = os::key_with_children(r"HKLM\SOFTWARE\WOW6432Node\GOG.com\Games").map_or(Vec::new(), |k| k.children);
    let read = |(key, values): (String, Map<String, Value>)| {
        let field = |name: &str| Some(text(os::field(&values, name))).filter(|v| !v.is_empty());
        let (id, folder) = (field("gameID").unwrap_or(key), dir(&field("path")?));
        let exe = field("exe").map(|e| dir(&e)).or_else(|| Some(folder.join(field("exeFile")?)));
        Some(game(format!("gog-{}", safe_id(&id)), &field("gameName")?, "gog", folder, &id, exe))
    };
    games.into_iter().filter_map(read).collect()
}

const RIOT: [(&str, &str, &str); 4] = [
    ("valorant", "VALORANT", r"ShooterGame\Binaries\Win64\VALORANT-Win64-Shipping.exe"),
    ("league_of_legends", "League of Legends", r"Game\League of Legends.exe"),
    ("bacon", "Legends of Runeterra", "LoR.exe"),
    ("lion", "2XKO", ""),
];

fn riot_game(product: &str, name: Option<String>, folder: PathBuf) -> Game {
    let key = product.split('.').next().unwrap_or(product).to_lowercase();
    let known = RIOT.iter().find(|r| r.0 == key);
    let exe = known.filter(|k| !k.2.is_empty()).map(|k| folder.join(k.2)).filter(|p| p.exists());
    let name = name.or(known.map(|k| k.1.to_string())).unwrap_or_else(|| {
        let word = |w: &str| w.chars().take(1).flat_map(char::to_uppercase).chain(w.chars().skip(1)).collect::<String>();
        key.split('_').map(word).collect::<Vec<_>>().join(" ")
    });
    game(format!("riot-{}", safe_id(&key)), &name, "riot", folder, product, exe)
}

fn riot_games() -> Vec<Game> {
    let root = env_dir("PROGRAMDATA").join("Riot Games");
    let mut found: Vec<Game> = Vec::new();
    let mut add = |g: Game| {
        if !found.iter().any(|f| f.id == g.id) {
            found.push(g);
        }
    };
    for product in std::fs::read_dir(root.join("Metadata")).into_iter().flatten().flatten() {
        let name = product.file_name().to_string_lossy().into_owned();
        let mut files = std::fs::read_dir(product.path()).into_iter().flatten().flatten().map(|f| f.path());
        let Some(yaml) = files.find(|f| f.to_string_lossy().ends_with(".product_settings.yaml")) else { continue };
        let yaml = std::fs::read_to_string(yaml).unwrap_or_default();
        let folder = yaml.lines().find_map(|l| l.trim().strip_prefix("product_install_full_path:")).map(|v| dir(v.trim().trim_matches('"')));
        if let Some(folder) = folder.filter(|f| f.exists() && !name.to_lowercase().starts_with("riot_client")) {
            add(riot_game(&name, None, folder));
        }
    }
    let uninstall = os::key_with_children(r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall").map_or(Vec::new(), |k| k.children);
    for (key, values) in uninstall {
        let field = |name: &str| Some(text(os::field(&values, name))).filter(|v| !v.is_empty());
        if let (Some(product), Some(name), Some(folder)) = (key.strip_prefix("Riot Game "), field("DisplayName"), field("InstallLocation")) {
            add(riot_game(product.trim(), Some(name), dir(&folder)));
        }
    }
    if found.is_empty() {
        let installs: Value = read_json(&root.join("RiotClientInstalls.json")).unwrap_or_default();
        for folder in installs["associated_client"].as_object().into_iter().flat_map(Map::keys).map(|p| dir(p)).filter(|p| p.exists()) {
            // The path ends with a slash there; file_name skips it
            let name = file_name(&folder).unwrap_or_default().to_lowercase();
            if name.contains("valorant") {
                found.push(riot_game("valorant.live", None, folder));
            } else if name.contains("league") {
                found.push(riot_game("league_of_legends.live", None, folder));
            }
        }
    }
    found
}

// --- Matching with the catalog ---

/// Short keywords ("cs2") only count as whole words.
fn mentions(name: &str, keyword: &str) -> bool {
    let (name, keyword) = (name.to_lowercase(), keyword.to_lowercase());
    if keyword.chars().count() > 4 {
        return name.contains(&keyword);
    }
    let word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric());
    name.match_indices(&keyword).any(|(at, k)| !word(name[..at].chars().next_back()) && !word(name[at + k.len()..].chars().next()))
}

fn preset_of(g: &Game) -> Option<&'static GamePreset> {
    let all = &CATALOG.game_presets;
    let by_id = || all.iter().find(|p| g.launcher == "steam" && p.steam_app_id.is_some() && p.steam_app_id == g.app_id);
    let by_exe = || {
        let exe = g.exe_name.as_ref()?;
        all.iter().find(|p| p.exe_names.iter().any(|e| e.eq_ignore_ascii_case(exe)))
    };
    let by_name = || all.iter().find(|p| p.match_keywords.iter().any(|k| mentions(&g.name, k)));
    by_id().or_else(by_exe).or_else(by_name)
}

/// The preset's program, or else the biggest one that is not an installer, launcher or anti-cheat.
fn find_exe(folder: &Path, preset: Option<&GamePreset>) -> Option<PathBuf> {
    const USUAL: [&str; 11] = [
        "", r"Binaries\Win64", r"game\bin\win64", r"bin\x64", "bin", "x64", "Game", r"ShooterGame\Binaries\Win64",
        r"FortniteGame\Binaries\Win64", r"TslGame\Binaries\Win64", r"Marvel\Binaries\Win64",
    ];
    const SKIP: [&str; 15] = [
        "unins", "crash", "report", "redist", "setup", "install", "update", "launcher", "easyanticheat", "battleye", "vc_redist",
        "dxsetup", "ue4prereq", "helper", "overlay",
    ];
    let unreal = std::fs::read_dir(folder).into_iter().flatten().flatten().map(|e| e.path().join(r"Binaries\Win64"));
    let mut best: Option<(u64, PathBuf)> = None;
    for sub in USUAL.iter().map(|s| folder.join(s)).chain(unreal) {
        for entry in std::fs::read_dir(sub).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if !name.ends_with(".exe") {
                continue;
            }
            if preset.is_some_and(|p| p.exe_names.iter().any(|e| e.eq_ignore_ascii_case(&name))) {
                return Some(entry.path());
            }
            let size = entry.metadata().map_or(0, |m| m.len());
            if !has_any(&name, &SKIP) && best.as_ref().is_none_or(|(s, _)| size > *s) {
                best = Some((size, entry.path()));
            }
        }
    }
    best.map(|(_, path)| path)
}

fn complete(g: &mut Game, saved: &Value) {
    let field = |name: &str| saved[name].as_str().map(String::from);
    let preset = preset_of(g);
    g.exe_name = g.exe_name.take().or_else(|| field("exeName"));
    g.exe_path = g.exe_path.take().or_else(|| field("exePath").map(PathBuf::from));
    if !g.exe_path.as_ref().is_some_and(|p| p.exists()) {
        if let Some(path) = find_exe(&g.install_dir, preset) {
            (g.exe_name, g.exe_path) = (file_name(&path), Some(path));
        } else if let Some(name) = preset.and_then(|p| p.exe_names.first()) {
            g.exe_name = Some(name.clone());
        }
    }
    g.has_preset = preset.is_some();
    g.preset_summary = preset.map(|p| p.fps_tip.clone());
    g.recommended_launch_options = preset.map(|p| p.recommended_launch_options.clone()).filter(|o| !o.is_empty());
    g.applied_launch_options = field("appliedLaunchOptions");
    g.priority = field("priority").or(preset.map(|p| p.recommended_priority.clone())).unwrap_or("normal".into());
    g.cpu_affinity_profile = field("cpuAffinityProfile").or(preset.map(|p| p.recommended_affinity.clone())).unwrap_or("default".into());
    g.optimized = saved["optimized"] == true;
    g.config_backup_exists = has_backup(&g.id);
    g.last_optimized_at = field("lastOptimizedAt");
}

pub fn scan() -> Vec<Game> {
    // Held for the whole scan: whoever asks in the meantime gets the fresh list
    let mut cached = GAMES.l();
    let (steam, epic, gog, riot) = std::thread::scope(|s| {
        let steam = s.spawn(|| steam_path().map_or(Vec::new(), |p| steam_games(&p)));
        let (epic, gog, riot) = (s.spawn(epic_games), s.spawn(gog_games), s.spawn(riot_games));
        (steam.join(), epic.join(), gog.join(), riot.join())
    });
    let mut games: Vec<Game> = [steam, epic, gog, riot].into_iter().flat_map(Result::unwrap_or_default).collect();
    let mut seen = HashSet::new();
    games.retain(|g| seen.insert(format!("{}:{}", g.launcher, g.app_id.as_deref().unwrap_or(&g.name).to_lowercase())));
    let saved = state();
    for g in &mut games {
        complete(g, saved.get(&g.id).unwrap_or(&Value::Null));
    }
    games.sort_by_cached_key(|g| (!g.optimized, !g.has_preset, g.name.to_lowercase()));
    *cached = games.clone();
    games
}

/// Without scanning again, unless nothing was found yet.
fn known() -> Vec<Game> {
    let cached = GAMES.l().clone();
    if cached.is_empty() { scan() } else { cached }
}

/// (name, program) of the games found so far.
pub fn cached_exes() -> Vec<(String, String)> {
    GAMES.l().iter().filter_map(|g| Some((g.name.clone(), g.exe_name.clone()?))).collect()
}

// --- Settings of one game ---

fn perf_key(exe: &str) -> String {
    format!(r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Image File Execution Options\{exe}\PerfOptions")
}

fn boot_priority(exe: &str) -> Option<u64> {
    os::reg_get(&perf_key(exe), "CpuPriorityClass")?.1.parse().ok()
}

/// Everything already there stays; the leading "~" is what Windows itself writes.
fn with_flags(existing: &str) -> String {
    let mut flags: Vec<&str> = existing.split_whitespace().filter(|t| *t != "~").collect();
    for wanted in ["DISABLEDXMAXIMIZEDWINDOWEDMODE", "HIGHDPIAWARE"] {
        if !flags.contains(&wanted) {
            flags.push(wanted);
        }
    }
    format!("~ {}", flags.join(" "))
}

/// The first backup is kept for good, so undoing always returns to the state from before FPSMAX.
fn back_up(g: &Game, saved: &Map<String, Value>) -> Result<(), String> {
    let path = backup_path(&g.id);
    if path.exists() {
        return Ok(());
    }
    let layer = g.exe_path.as_ref().and_then(|p| os::reg_get(LAYERS, &p.to_string_lossy())).map(|v| v.1);
    let record = json!({
        "gameId": g.id, "name": g.name, "launcher": g.launcher, "exeName": g.exe_name, "exePath": g.exe_path,
        "timestamp": now_iso(),
        "previousAppCompatLayer": layer,
        "previousIfeoCpuPriority": g.exe_name.as_deref().and_then(boot_priority),
        "qosRuleName": null,
        "previousState": saved.get(&g.id),
    });
    write_json(&path, &record).map_err(|e| e.to_string())?;
    let label = format!("Konfiguracja gry: {}", g.name);
    let about = format!("Kopia flag kompatybilności, priorytetu IFEO i parametrów startowych dla {}.", g.name);
    backup::record("game-config", &g.id, &label, &about, record).map(|_| ()).inspect_err(|_| {
        let _ = std::fs::remove_file(&path);
    })
}

pub fn optimize(id: &str, options: Options) -> Action {
    let Some(g) = known().into_iter().find(|g| g.id == id) else {
        return Action::fail(format!("Nie znaleziono gry o identyfikatorze „{id}”. Odśwież bibliotekę gier."));
    };
    // The name becomes part of a registry path
    if let Some(exe) = g.exe_name.as_ref().filter(|e| procs::is_protected(e) || e.contains('\\')) {
        return Action::fail(format!("Plik {exe} znajduje się na liście chronionych procesów systemowych / Anti-Cheat."));
    }
    let priority = options.priority.unwrap_or(g.priority.clone());
    let cores = options.cpu_affinity_profile.unwrap_or(g.cpu_affinity_profile.clone());
    let launch = if options.apply_launch_options == Some(false) { None } else { options.launch_options.or(g.recommended_launch_options.clone()) };
    let launch = launch.map(|l| l.trim().to_string()).filter(|l| !l.is_empty());
    let mut saved = state();
    if let Err(e) = back_up(&g, &saved) {
        return Action::fail(format!("Nie udało się zapisać kopii zapasowej konfiguracji gry {}.", g.name)).details(e);
    }

    let is_admin = admin::is_admin();
    let (mut steps, mut warnings) = (Vec::new(), Vec::new());
    if let Some(path) = g.exe_path.as_ref().filter(|p| p.exists()) {
        let path = path.to_string_lossy();
        let existing = os::reg_get(LAYERS, &path).map_or(String::new(), |v| v.1);
        match os::reg_set(LAYERS, &path, "REG_SZ", &with_flags(&existing)) {
            Ok(()) => steps.push("Flagi FSO / High-DPI (HKCU)".to_string()),
            Err(_) => warnings.push("Nie udało się zapisać flag zgodności gry."),
        }
    }
    if let Some(exe) = g.exe_name.as_ref().filter(|_| priority != "normal") {
        let (class, label) = match priority.as_str() {
            "high" => ("3", "Wysoki"),
            "above_normal" => ("6", "Powyżej normalnego"),
            "below_normal" => ("5", "Poniżej normalnego"),
            _ => ("1", "Niski"),
        };
        if !is_admin {
            warnings.push("Priorytet IFEO w rejestrze HKLM wymaga uprawnień administratora (profil zapisany dla Auto-Boost).");
        } else if os::reg_set(&perf_key(exe), "CpuPriorityClass", "REG_DWORD", class).is_ok() {
            steps.push(format!("Priorytet IFEO ({label})"));
        } else {
            warnings.push("Nie udało się zapisać wpisu IFEO w rejestrze.");
        }
    }
    if let Some(exe) = g.exe_name.as_ref().filter(|_| options.apply_qos) {
        let rule = format!("FPSMAX_{}", safe_id(&g.id));
        let script = format!(
            "Remove-NetQosPolicy -Name {0} -Confirm:$false -ErrorAction SilentlyContinue; New-NetQosPolicy -Name {0} \
             -AppPathNameMatchCondition {1} -DSCPAction 46 -PolicyStore ActiveStore -ErrorAction Stop | Out-Null",
            os::quote(&rule),
            os::quote(exe)
        );
        if !is_admin {
            warnings.push("Reguła sieciowa QoS wymaga uprawnień administratora.");
        } else if os::powershell(&script, 15).is_ok() {
            steps.push("Reguła QoS DSCP 46".into());
            let path = backup_path(&g.id);
            if let Some(mut record) = read_json::<Value>(&path) {
                record["qosRuleName"] = json!(rule);
                let _ = write_json(&path, &record);
            }
        } else {
            warnings.push("Nie udało się dodać reguły QoS.");
        }
    }
    if launch.is_some() {
        steps.push("Parametry startowe".into());
    }
    if cores != "default" {
        steps.push(format!("Profil rdzeni CPU ({cores})"));
    }

    let mut entry = json!({
        "id": g.id, "name": g.name, "launcher": g.launcher, "installDir": g.install_dir, "appId": g.app_id,
        "exeName": g.exe_name, "exePath": g.exe_path, "priority": priority, "cpuAffinityProfile": cores,
        "appliedLaunchOptions": launch, "optimized": true, "lastOptimizedAt": now_iso(),
    });
    if let Some(e) = entry.as_object_mut() {
        e.retain(|_, v| !v.is_null());
    }
    refresh(&g.id, &entry);
    saved.insert(g.id.clone(), entry);
    save_state(&saved);

    let name = &g.name;
    let summary = if steps.is_empty() {
        format!("Zapisano profil optymalizacji dla „{name}”.")
    } else {
        format!("Zoptymalizowano „{name}”: {}. Kopia zapasowa została zapisana.", steps.join(", "))
    };
    let status = if warnings.is_empty() { "success" } else { "warning" };
    backup::log("games", &format!("Optymalizacja gry: {name}"), status, format!("{summary} {}", warnings.join(" ")).trim());
    let res = Action { requires_admin: !is_admin && !warnings.is_empty(), ..Action::ok(summary) };
    if warnings.is_empty() { res } else { res.details(warnings.join("\n")) }
}

fn refresh(id: &str, saved: &Value) {
    if let Some(g) = GAMES.l().iter_mut().find(|g| g.id == id) {
        complete(g, saved);
    }
}

pub fn has_backup(id: &str) -> bool {
    backup_path(id).exists()
}

pub fn restore_config(id: &str) -> Action {
    let path = backup_path(id);
    if !path.exists() {
        return Action::fail("Nie znaleziono zapisanej kopii zapasowej dla tej gry.");
    }
    let Some(b) = read_json::<Value>(&path).filter(Value::is_object) else {
        return Action::fail("Plik kopii zapasowej gry jest uszkodzony.");
    };
    let (name, exe, rule) = (text(&b["name"]), b["exeName"].as_str().filter(|e| !e.contains('\\')), b["qosRuleName"].as_str());
    let before = b["previousIfeoCpuPriority"].as_u64();
    let priority_differs = exe.is_some_and(|e| boot_priority(e) != before);
    if !admin::is_admin() && (rule.is_some() || priority_differs) {
        return Action::admin(format!("Przywrócenie gry „{name}” wymaga uprawnień administratora."));
    }

    let undo = || -> Result<Vec<&str>, String> {
        let mut steps = Vec::new();
        if let Some(path) = b["exePath"].as_str() {
            match b["previousAppCompatLayer"].as_str() {
                Some(old) => os::reg_set(LAYERS, path, "REG_SZ", old)?,
                None if os::reg_get(LAYERS, path).is_some() => os::reg_delete_value(LAYERS, path)?,
                None => {}
            }
            steps.push("flagi FSO/DPI");
        }
        if let Some(exe) = exe.filter(|_| priority_differs) {
            match before {
                Some(old) => os::reg_set(&perf_key(exe), "CpuPriorityClass", "REG_DWORD", &old.to_string())?,
                None => os::reg_delete_value(&perf_key(exe), "CpuPriorityClass")?,
            }
            steps.push("priorytet IFEO");
        }
        if let Some(rule) = rule {
            let script = format!("Remove-NetQosPolicy -Name {} -Confirm:$false -ErrorAction SilentlyContinue", os::quote(rule));
            // The rule lives in ActiveStore and is gone after a restart anyway
            let _ = os::powershell(&script, 15);
            steps.push("regułę QoS");
        }
        Ok(steps)
    };
    let steps = match undo() {
        Ok(steps) => steps,
        // The backup file stays for another try
        Err(e) => return Action::fail(format!("Nie udało się przywrócić konfiguracji gry „{name}”.")).details(e),
    };

    let mut saved = state();
    let previous = &b["previousState"];
    if previous.is_object() {
        saved.insert(id.into(), previous.clone());
    } else {
        saved.remove(id);
    }
    save_state(&saved);
    let _ = std::fs::remove_file(&path);
    refresh(id, previous);

    let what = if steps.is_empty() { String::new() } else { format!(" ({})", steps.join(", ")) };
    let message = format!("Przywrócono domyślną konfigurację gry „{name}”{what}.");
    backup::log("games", &format!("Przywrócenie konfiguracji: {name}"), "success", &message);
    Action::ok(message)
}

/// Splits on spaces outside quotes; quotes around a whole argument are dropped.
fn split_args(raw: &str) -> Vec<String> {
    let (mut out, mut quoted) = (vec![String::new()], false);
    for c in raw.chars() {
        match c {
            '"' => quoted = !quoted,
            c if c.is_whitespace() && !quoted => out.push(String::new()),
            c => out.last_mut().unwrap().push(c),
        }
    }
    out.retain(|a| !a.is_empty());
    out
}

pub fn launch(id: &str) -> Action {
    let Some(g) = known().into_iter().find(|g| g.id == id) else {
        return Action::fail(format!("Nie znaleziono gry o identyfikatorze „{id}”."));
    };
    let name = &g.name;
    let args = split_args(g.applied_launch_options.as_deref().unwrap_or(""));
    let start = || -> Result<String, String> {
        if let ("steam", Some(app)) = (g.launcher, &g.app_id) {
            let steam = steam_path().map(|p| p.join("steam.exe")).filter(|p| !args.is_empty() && p.exists());
            if let Some(steam) = steam {
                let all: Vec<String> = ["-applaunch".to_string(), app.clone()].into_iter().chain(args.clone()).collect();
                launch_as_user(&steam.to_string_lossy(), &join_args(&all), "")?;
                return Ok(format!("Uruchomiono „{name}” przez Steam z parametrami startowymi."));
            }
            launch_as_user(&format!("steam://rungameid/{app}"), "", "")?;
            return Ok(format!("Uruchomiono „{name}” przez klienta Steam."));
        }
        if let ("epic", Some(app)) = (g.launcher, &g.app_id) {
            let safe = |b: u8| b.is_ascii_alphanumeric() || b"-_.~".contains(&b);
            let app: String = app.bytes().map(|b| if safe(b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect();
            if launch_as_user(&format!("com.epicgames.launcher://apps/{app}?action=launch&silent=true"), "", "").is_ok() {
                return Ok(format!("Uruchomiono „{name}” przez Epic Games Launcher."));
            }
        }
        if let Some(exe) = g.exe_path.as_ref().filter(|p| p.exists()) {
            let folder = exe.parent().unwrap_or(&g.install_dir);
            launch_as_user(&exe.to_string_lossy(), &join_args(&args), &folder.to_string_lossy())?;
            return Ok(format!("Uruchomiono „{name}” ({}).", file_name(exe).unwrap_or_default()));
        }
        if g.install_dir.exists() {
            launch_as_user(&g.install_dir.to_string_lossy(), "", "")?;
            return Ok(format!("Nie wykryto pliku .exe — otwarto folder instalacji gry „{name}”."));
        }
        Err(String::new())
    };
    match start() {
        Ok(message) => Action::ok(message),
        Err(e) if e.is_empty() => Action::fail(format!("Nie można uruchomić „{name}” — brak pliku wykonywalnego w katalogu instalacji.")),
        Err(e) => Action::fail(format!("Błąd podczas uruchamiania „{name}”.")).details(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::os::fake;

    #[test]
    fn steam_libraries_are_read_and_tools_left_out() {
        let _turn = fake::turn();
        let steam = os::sandbox().join("steam");
        let other = os::sandbox().join("library");
        for d in [steam.join("steamapps"), steam.join("config"), other.join("steamapps")] {
            std::fs::create_dir_all(d).unwrap();
        }
        let escaped = other.to_string_lossy().replace('\\', "\\\\");
        std::fs::write(steam.join(r"steamapps\libraryfolders.vdf"), format!("\"libraryfolders\"\n{{\n\t\"0\"\n\t{{\n\t\t\"path\"\t\t\"{escaped}\"\n\t}}\n}}")).unwrap();
        let app = |dir: &Path, id: &str, name: &str| {
            let text = format!("\"AppState\"\n{{\n\t\"appid\"\t\t\"{id}\"\n\t\"name\"\t\t\"{name}\"\n\t\"installdir\"\t\t\"{name}\"\n}}");
            std::fs::write(dir.join(format!(r"steamapps\appmanifest_{id}.acf")), text).unwrap();
        };
        app(&steam, "730", "Counter-Strike 2");
        app(&steam, "228980", "Steamworks Common Redistributables");
        app(&other, "570", "Dota 2");
        app(&other, "9", "Proton 9.0");
        let mut names: Vec<_> = steam_games(&steam).into_iter().map(|g| g.name).collect();
        names.sort();
        assert_eq!(names, ["Counter-Strike 2", "Dota 2"]);
    }

    #[test]
    fn short_keywords_are_whole_words_and_arguments_split_like_a_shell() {
        assert!(mentions("PUBG: Battlegrounds", "pubg") && !mentions("cs2demo viewer", "cs2") && mentions("The Counter-Strike", "counter-strike"));
        assert_eq!(split_args(r#"-novid  +exec "my cfg" "#), ["-novid", "+exec", "my cfg"]);
        assert_eq!(with_flags("~ RUNASADMIN HIGHDPIAWARE"), "~ RUNASADMIN HIGHDPIAWARE DISABLEDXMAXIMIZEDWINDOWEDMODE");
    }

    #[test]
    fn undo_returns_to_the_state_before_the_first_change() {
        let _turn = fake::turn();
        let folder = os::sandbox().join("game");
        std::fs::create_dir_all(&folder).unwrap();
        let exe = folder.join("game.exe");
        std::fs::write(&exe, b"x").unwrap();
        let path = exe.to_string_lossy().into_owned();
        os::reg_set(LAYERS, &path, "REG_SZ", "~ RUNASADMIN").unwrap();
        *GAMES.l() = vec![game("gog-1".into(), "Gra", "gog", folder, "1", Some(exe))];
        let options = || Options { priority: Some("high".into()), ..Default::default() };
        assert!(optimize("gog-1", options()).success && optimize("gog-1", options()).success);
        assert_eq!(os::reg_get(LAYERS, &path).unwrap().1, "~ RUNASADMIN DISABLEDXMAXIMIZEDWINDOWEDMODE HIGHDPIAWARE");
        assert!(has_backup("gog-1") && state().contains_key("gog-1"));

        let id = backup::list().iter().find(|b| b["targetId"] == "gog-1").unwrap()["id"].as_str().unwrap().to_string();
        assert!(backup::restore(&id).success);
        assert_eq!(os::reg_get(LAYERS, &path).unwrap().1, "~ RUNASADMIN");
        assert_eq!(os::reg_get(&perf_key("game.exe"), "CpuPriorityClass"), None);
        assert!(!has_backup("gog-1") && !state().contains_key("gog-1"));
        assert!(!cached_exes().is_empty());
        GAMES.l().clear();
    }
}
