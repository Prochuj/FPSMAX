//! Installed programs, their uninstallers and what those leave behind.
use crate::util::{Action, Cache, Lock, env_dir, num, parallel, text};
use crate::{backup, icon, os, shell, user_shell};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Program {
    id: String,
    name: String,
    publisher: String,
    version: String,
    install_date: String,
    estimated_size_kb: u64,
    install_location: String,
    uninstall_string: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    quiet_uninstall_string: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    source: &'static str,
    #[serde(skip)]
    icon_ref: String,
}

static PROGRAMS: Cache<Vec<Program>> = Cache::new(Duration::from_secs(30));

const ROOTS: [(&str, &str); 3] = [
    ("registry-64", r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
    ("registry-32", r"HKLM\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"),
    ("registry-user", r"HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
];

fn date(raw: &str) -> String {
    if raw.len() == 8 && raw.bytes().all(|b| b.is_ascii_digit()) {
        format!("{}-{}-{}", &raw[..4], &raw[4..6], &raw[6..])
    } else {
        raw.into()
    }
}

/// Registry form: "C:\App\app.exe",-101
fn icon_ref(raw: &str) -> (String, i32) {
    let (file, index) = match raw.rsplit_once(',').map(|(f, i)| (f, i.trim().parse())) {
        Some((file, Ok(index))) => (file, index),
        _ => (raw, 0),
    };
    (file.replace('"', "").trim().to_string(), index)
}

/// Installers often store %variables% as plain text, which the registry does not expand.
fn expand(raw: &str) -> String {
    let mut out = String::new();
    let mut parts = raw.split('%');
    out.push_str(parts.next().unwrap_or(""));
    while let Some(name) = parts.next() {
        match (std::env::var(name), parts.next()) {
            (Ok(value), Some(rest)) => out = out + &value + rest,
            (_, Some(rest)) => out = format!("{out}%{name}%{rest}"),
            (_, None) => out = format!("{out}%{name}"),
        }
    }
    out
}

/// Windows Installer keeps the icon under the product code with its digits reordered.
fn installer_keys(product: &str) -> Vec<String> {
    let hex: Vec<char> = product.chars().filter(char::is_ascii_hexdigit).collect();
    if product.len() != 38 || !product.starts_with('{') || hex.len() != 32 {
        return Vec::new();
    }
    let mut order = vec![7, 6, 5, 4, 3, 2, 1, 0, 11, 10, 9, 8, 15, 14, 13, 12];
    order.extend((16..32).map(|i| i ^ 1));
    let packed: String = order.into_iter().map(|i| hex[i]).collect();
    [r"HKLM\SOFTWARE\Classes", r"HKCU\SOFTWARE\Microsoft"].map(|root| format!(r"{root}\Installer\Products\{packed}")).into()
}

/// For programs that register no icon: the exe in their folder named like them, or the only one there.
fn main_exe(name: &str, folder: &str) -> Option<PathBuf> {
    let plain = |s: &str| s.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect::<String>();
    let (wanted, dir) = (plain(name), PathBuf::from(folder.replace('"', "")));
    if !dir.is_absolute() {
        return None;
    }
    let exes: Vec<(PathBuf, String)> = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe")))
        .map(|p| (p.clone(), p.file_stem().unwrap_or_default().to_string_lossy().to_lowercase()))
        .filter(|(_, stem)| !["unins", "setup", "crash", "redist", "helper", "update"].iter().any(|w| stem.contains(w)))
        .map(|(p, stem)| (p, plain(&stem)))
        .collect();
    let named = exes.iter().filter(|(_, base)| base.len() > 2 && (wanted.contains(base) || base.contains(&wanted)));
    let best = named.max_by_key(|(_, base)| base.len()).or(if exes.len() == 1 { exes.first() } else { None });
    best.map(|(p, _)| p.clone())
}

fn parse(source: &'static str, subkey: &str, v: &Map<String, Value>) -> Option<Program> {
    let get = |name: &str| text(os::field(v, name)).trim().to_string();
    let quiet = Some(get("QuietUninstallString")).filter(|s| !s.is_empty());
    let p = Program {
        id: format!("{source}:{subkey}"),
        name: get("DisplayName"),
        publisher: Some(get("Publisher")).filter(|s| !s.is_empty()).unwrap_or("Nieznany wydawca".into()),
        version: get("DisplayVersion"),
        install_date: date(&get("InstallDate")),
        estimated_size_kb: num(os::field(v, "EstimatedSize")).unwrap_or(0.0).max(0.0) as u64,
        install_location: get("InstallLocation"),
        uninstall_string: get("UninstallString"),
        quiet_uninstall_string: quiet,
        icon: None,
        source,
        icon_ref: expand(&get("DisplayIcon")),
    };
    let hidden = get("SystemComponent") == "1" || !get("ParentKeyName").is_empty();
    let removable = !p.uninstall_string.is_empty() || p.quiet_uninstall_string.is_some();
    (!p.name.is_empty() && !hidden && removable).then_some(p)
}

fn read_all() -> Vec<Program> {
    let mut unique: HashMap<(String, String), Program> = HashMap::new();
    for (source, root) in ROOTS {
        for (subkey, values) in os::key_with_children(root).unwrap_or_default().children {
            let Some(mut p) = parse(source, &subkey, &values) else { continue };
            if p.icon_ref.is_empty() {
                p.icon_ref = installer_keys(&subkey).iter().map(|k| text(&os::reg_value(k, "ProductIcon"))).find(|i| !i.is_empty()).unwrap_or_default();
            }
            let key = (p.name.to_lowercase(), p.version.to_lowercase());
            let better = unique.get(&key).is_none_or(|old| p.estimated_size_kb > old.estimated_size_kb && !p.uninstall_string.is_empty());
            if better {
                unique.insert(key, p);
            }
        }
    }
    let mut all: Vec<Program> = unique.into_values().collect();
    all.sort_by_cached_key(|p| p.name.to_lowercase());
    // Files on disk: a few threads are enough
    let part = all.len().div_ceil(4).max(1);
    let icons = parallel(&all.chunks(part).collect::<Vec<_>>(), |programs| programs.iter().map(find_icon).collect::<Vec<_>>());
    for (p, icon) in all.iter_mut().zip(icons.into_iter().flatten()) {
        p.icon = icon;
    }
    all
}

fn find_icon(p: &Program) -> Option<String> {
    let (file, index) = icon_ref(&p.icon_ref);
    let own = if file.is_empty() { None } else { icon::read(&file, index) };
    own.or_else(|| icon::read(&main_exe(&p.name, &p.install_location)?.to_string_lossy(), 0)).map(|i| icon::data_url(&i))
}

pub fn programs() -> Vec<Program> {
    PROGRAMS.get(read_all)
}

/// Splits an uninstall command into the program and its arguments.
fn split_command(command: &str) -> Option<(String, String)> {
    let command = command.trim();
    let (file, args) = if let Some((file, args)) = command.strip_prefix('"').and_then(|c| c.split_once('"')) {
        (file, args)
    } else {
        // An unquoted path may have spaces, so it ends at the first known extension
        let lower = command.to_ascii_lowercase();
        let ends = [".exe", ".bat", ".cmd", ".msi"].iter().flat_map(|e| lower.match_indices(e).map(|(i, e)| i + e.len()));
        let end = ends.filter(|i| command[*i..].is_empty() || command[*i..].starts_with(char::is_whitespace)).min();
        command.split_at(end.unwrap_or(command.find(char::is_whitespace).unwrap_or(command.len())))
    };
    let mut args = args.trim().to_string();
    let name = file.to_lowercase();
    if name.ends_with("msiexec.exe") || name.ends_with("msiexec") {
        // /I would open the repair window instead of removing the program
        if let Some(i) = args.to_ascii_lowercase().find("/i").filter(|i| args[i + 2..].trim_start().starts_with('{')) {
            args.replace_range(i..i + 2, "/X");
        }
    }
    (!file.is_empty()).then(|| (file.to_string(), args))
}

pub fn uninstall(id: &str) -> Action {
    let Some(p) = programs().into_iter().find(|p| p.id == id) else {
        return Action::fail("Nie znaleziono wybranego programu na liście zainstalowanych aplikacji.");
    };
    let command = if p.uninstall_string.is_empty() { p.quiet_uninstall_string.unwrap_or_default() } else { p.uninstall_string };
    let Some((file, args)) = split_command(&command) else {
        return Action::fail(format!("Nieprawidłowa komenda deinstalacji dla „{}”.", p.name));
    };
    // Programs installed for one user expect to be removed without administrator rights, and anything
    // running as that user could have written their command
    let started = if p.source == "registry-user" { user_shell::launch_as_user(&file, &args, "") } else { shell::open(&file, &args) };
    if let Err(e) = started {
        return Action::fail(format!("Nie udało się uruchomić deinstalatora „{}”: {e}", p.name));
    }
    PROGRAMS.clear();
    backup::log("disk", "Uruchomiono deinstalator", "info", &format!("{} ({file})", p.name));
    Action::ok(format!("Uruchomiono oficjalny deinstalator programu „{}”. Po zakończeniu możesz zeskanować pozostałości.", p.name))
}

// --- Leftovers ---

/// Never suggested, whatever the program is called.
const PROTECTED: [&str; 50] = [
    "windows", "microsoft", "fpsmax", "nvidia", "nvidia corporation", "amd", "ati", "intel", "realtek", "drivers", "packages", "temp",
    "local", "locallow", "roaming", "common files", "windowsapps", "windows defender", "defender", "security", "system32", "syswow64",
    "dotnet", "directx", "vulkan", "steam", "valve", "epic", "epic games", "riot games", "program files", "program files (x86)",
    "programdata", "users", "public", "default", "all users", "start menu", "programs", "startup", "administrative tools",
    "accessibility", "accessories", "system tools", "maintenance", "google", "mozilla", "electron", "node", "npm",
];

fn compact(s: &str) -> String {
    s.to_lowercase().chars().filter(|c| !c.is_whitespace() && !"_-".contains(*c)).collect()
}

/// "Super Player 3.2 (x64)" to "superplayer"; None when too little is left to tell programs apart.
fn wanted_name(program: &str) -> Option<String> {
    const NOISE: [&str; 11] =
        ["x64", "x86", "64-bit", "32-bit", "win64", "win32", "edition", "setup", "installer", "update", "version"];
    let mut depth = 0;
    let outside: String = program
        .chars()
        .filter(|c| {
            depth += i32::from(*c == '(');
            let keep = depth == 0;
            depth -= i32::from(*c == ')' && depth > 0);
            keep
        })
        .collect();
    let number = |w: &str| {
        let w = w.strip_prefix('v').unwrap_or(w);
        !w.is_empty() && w.chars().all(|c| c.is_ascii_digit() || c == '.')
    };
    let words = outside.to_lowercase();
    let words: Vec<String> = words
        .split_whitespace()
        .filter(|w| !number(w) && !NOISE.contains(w))
        .map(|w| w.chars().filter(|c| c.is_alphanumeric() || *c == '-').collect())
        .collect();
    let name = words.join(" ").trim().to_string();
    (compact(&name).chars().count() >= 4 && !PROTECTED.contains(&name.as_str())).then(|| compact(&name))
}

/// Whole name only: partial matches ("player", "launcher") belong to other programs.
fn belongs(entry: &str, wanted: &str) -> bool {
    let name = entry.trim().to_lowercase();
    let name = name.strip_suffix(".lnk").unwrap_or(&name);
    let system = name.starts_with("microsoft") || name.starts_with("windows");
    let vendor = ["fpsmax", "driver", "nvidia", "amd", "intel"].iter().any(|w| name.contains(w));
    !PROTECTED.contains(&name) && !system && !vendor && compact(name) == wanted
}

fn size(path: &Path) -> u64 {
    // ponytail: counts the first 2000 entries, enough to tell a big leftover from a small one
    fn walk(dir: &Path, depth: u32, left: &mut u32) -> u64 {
        let mut total = 0;
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            if *left == 0 || depth > 6 {
                break;
            }
            *left -= 1;
            total += match e.metadata() {
                Ok(m) if m.is_dir() => walk(&e.path(), depth + 1, left),
                Ok(m) if m.is_file() => m.len(),
                _ => 0,
            };
        }
        total
    }
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => walk(path, 0, &mut 2000),
        Ok(m) if m.is_file() => m.len(),
        _ => 0,
    }
}

/// Only what the last scans found may be deleted, whatever the window asks for.
static FOUND: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

pub fn leftovers(program: &str, location: Option<&str>) -> Vec<Value> {
    let Some(wanted) = wanted_name(program) else { return Vec::new() };
    let menu = r"Microsoft\Windows\Start Menu\Programs";
    let (roaming, common) = (env_dir("APPDATA"), env_dir("PROGRAMDATA"));
    let menus = [roaming.join(menu), common.join(menu)];
    let folders = [roaming, env_dir("LOCALAPPDATA"), common];
    let mut found: Vec<(PathBuf, bool)> = Vec::new();
    for (root, files_too) in folders.iter().map(|f| (f, false)).chain(menus.iter().map(|m| (m, true))) {
        for e in std::fs::read_dir(root).into_iter().flatten().flatten() {
            // Junctions and symbolic links are neither
            let Ok(kind) = e.file_type() else { continue };
            if (kind.is_dir() || files_too && kind.is_file()) && belongs(&e.file_name().to_string_lossy(), &wanted) {
                found.push((e.path(), kind.is_dir()));
            }
        }
    }
    if let Some(folder) = location.map(str::trim).filter(|l| !l.is_empty()).and_then(|l| std::path::absolute(l.replace('"', "")).ok()) {
        let name = folder.file_name().unwrap_or_default().to_string_lossy().to_string();
        let deep = folder.components().count() >= 4; // drive, root, folder, program
        let windows = folder.to_string_lossy().to_lowercase().starts_with(&env_dir("SYSTEMROOT").to_string_lossy().to_lowercase());
        let real = std::fs::symlink_metadata(&folder).is_ok_and(|m| m.is_dir());
        if deep && !windows && real && belongs(&name, &wanted) {
            found.push((folder, true));
        }
    }
    found.sort();
    found.dedup();
    let mut all: Vec<(u64, PathBuf, bool)> = found.into_iter().map(|(p, dir)| (size(&p), p, dir)).collect();
    all.sort_by_key(|(size, ..)| std::cmp::Reverse(*size));
    FOUND.l().extend(all.iter().map(|(_, p, _)| p.clone()));
    let row = |(i, (size, path, dir)): (usize, &(u64, PathBuf, bool))| {
        json!({ "id": format!("leftover-{}", i + 1), "type": if *dir { "folder" } else { "shortcut" }, "path": path, "sizeBytes": size, "safe": true })
    };
    all.iter().enumerate().map(row).collect()
}

pub fn clean_leftovers(paths: &[String]) -> Action {
    if paths.is_empty() {
        return Action::fail("Nie zaznaczono żadnych pozostałości do usunięcia.");
    }
    let (mut deleted, mut blocked, mut failed) = (0, 0, 0);
    for path in paths.iter().map(PathBuf::from) {
        if !FOUND.l().contains(&path) {
            blocked += 1;
        } else if path.exists() {
            match shell::recycle(&path) {
                Ok(()) => deleted += 1,
                Err(_) => failed += 1,
            }
        }
    }
    let message = if deleted > 0 {
        let extra = |n: i32, what: &str| if n > 0 { format!(" ({what}: {n})") } else { String::new() };
        format!("Przeniesiono {deleted} pozostałości do Kosza Windows{}{}.", extra(failed, "nie udało się usunąć"), extra(blocked, "zablokowano chronione"))
    } else if blocked > 0 {
        "Zablokowano usuwanie chronionych ścieżek systemowych.".into()
    } else {
        "Nie udało się przenieść wskazanych pozostałości do Kosza (mogą być używane lub wymagać uprawnień administratora).".into()
    };
    backup::log("disk", "Czyszczenie pozostałości po programie", if deleted > 0 { "success" } else { "warning" }, &message);
    Action::new(deleted > 0, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::os::fake;

    #[test]
    fn commands_are_split_where_the_program_ends() {
        let split = |c: &str| split_command(c).unwrap();
        let pair = |a: &str, b: &str| (a.to_string(), b.to_string());
        assert_eq!(split(r#""C:\A B\unins000.exe" /SILENT"#), pair(r"C:\A B\unins000.exe", "/SILENT"));
        assert_eq!(split(r"C:\A B\un.exe /x"), pair(r"C:\A B\un.exe", "/x"));
        assert_eq!(split("MsiExec.exe /I{ABC-1}"), pair("MsiExec.exe", "/X{ABC-1}"));
        assert_eq!(split("rundll32 a.dll,Go"), pair("rundll32", "a.dll,Go"));
        assert!(split_command(" ").is_none());
    }

    #[test]
    fn icon_references() {
        assert_eq!(icon_ref(r#""C:\App\app.exe",-101"#), (r"C:\App\app.exe".into(), -101));
        assert_eq!(icon_ref(r"C:\App, Inc\app.ico"), (r"C:\App, Inc\app.ico".into(), 0));
        let keys = installer_keys("{12345678-1234-5678-9ABC-DEF012345678}");
        assert_eq!(keys[0], r"HKLM\SOFTWARE\Classes\Installer\Products\8765432143218765A9CBED0F21436587");
        assert!(installer_keys("Steam App 10").is_empty());
    }

    #[test]
    fn finds_the_main_program() {
        let _turn = fake::turn();
        let dir = os::sandbox().join("main-exe");
        std::fs::create_dir_all(&dir).unwrap();
        for f in ["unins000.exe", "SuperPlayer.exe", "tool.exe", "readme.txt"] {
            std::fs::write(dir.join(f), "").unwrap();
        }
        assert_eq!(main_exe("Super Player 3", &dir.to_string_lossy()), Some(dir.join("SuperPlayer.exe")));
        assert_eq!(main_exe("Something", &dir.to_string_lossy()), None);
        assert_eq!(main_exe("x", "relative"), None);
    }

    #[test]
    fn leftovers_match_the_whole_name_only() {
        let _turn = fake::turn();
        let root = env_dir("APPDATA");
        for d in ["Super Player", "super-player", "Player", "Super Player Pro", "Steam"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        let names: Vec<String> = leftovers("Super Player 3.2 (x64)", None)
            .iter()
            .map(|l| Path::new(l["path"].as_str().unwrap()).file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names.len(), 2, "{names:?}");
        assert!(leftovers("Steam", None).is_empty() && leftovers("7 (x64)", None).is_empty());
        let outside = root.join("Player").to_string_lossy().into_owned();
        assert!(clean_leftovers(&[outside]).message.contains("Zablokowano"));
        assert!(root.join("Player").exists());
    }
}
