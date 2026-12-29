//! Installs and updates programs from the catalog through WinGet.
use crate::catalog::{CATALOG, WingetApp};
use crate::util::{Action, Cache, has_any, now_iso, tail};
use crate::{backup, os};
use serde_json::{Value, json};
use std::time::Duration;

static STATUS: Cache<Value> = Cache::new(Duration::from_secs(45));
static AVAILABLE: Cache<bool> = Cache::new(Duration::from_secs(60));
const MISSING: &str = "Menedżer pakietów WinGet nie jest dostępny. Użyj narzędzia „Napraw WinGet” w zakładce Bezpieczeństwo → Ratunek.";

pub fn invalidate() {
    STATUS.clear();
    AVAILABLE.clear();
}

/// Text without colour codes, spinners and progress bars.
fn clean(raw: &str) -> String {
    let mut plain = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            plain.push(c);
        } else if chars.next() == Some('[') {
            // The code ends with its first letter
            chars.by_ref().find(|c| ('@'..='~').contains(c));
        }
    }
    let useful = |line: &&str| {
        let t = line.trim();
        let bar = t.contains(['█', '▒', '░', '▓']) && t.chars().all(|c| "█▒░▓ .%/KMGBkmgb".contains(c) || c.is_ascii_digit());
        !t.is_empty() && !bar && !(t.len() < 10 && t.chars().all(|c| r"-\|/".contains(c)))
    };
    // A program that redraws its line leaves only the last version of it
    plain.lines().map(|l| l.rsplit('\r').next().unwrap_or(l)).filter(useful).collect::<Vec<_>>().join("\n")
}

/// (succeeded, everything it wrote)
fn run(args: &[&str], seconds: u64) -> (bool, String) {
    match os::run_any("winget.exe", args, seconds) {
        Ok(out) => (out.ok(), clean(&format!("{}\n{}", out.stdout, out.stderr))),
        Err(e) => (false, e),
    }
}

fn available() -> bool {
    AVAILABLE.get(|| {
        let (ok, text) = run(&["--version"], 6);
        ok && !text.is_empty()
    })
}

#[derive(Debug, PartialEq)]
struct Row {
    name: String,
    id: String,
    version: Option<String>,
    newer: Option<String>,
    line: String,
}

/// Columns are separated by two or more spaces.
/// The longest name is followed by a single space, so columns are cut where the header starts them.
fn columns(line: &str, starts: &[usize]) -> Vec<String> {
    let chars: Vec<char> = line.chars().collect();
    let fits = starts.len() > 2 && starts.iter().all(|&s| s == 0 || chars.get(s - 1).is_none_or(|c| *c == ' '));
    let cells: Vec<String> = if fits {
        let ends = starts.iter().skip(1).copied().chain([usize::MAX]);
        starts.iter().zip(ends).map(|(&from, to)| chars.iter().take(to).skip(from).collect()).collect()
    } else {
        line.split("  ").map(String::from).collect()
    };
    cells.iter().map(|c| c.trim().to_string()).filter(|c| !c.is_empty()).collect()
}

fn table(output: &str) -> Vec<Row> {
    let lines: Vec<&str> = output.lines().collect();
    let Some(rule) = lines.iter().position(|l| l.trim().len() >= 10 && l.trim().bytes().all(|b| b == b'-')) else { return vec![] };
    let header: Vec<char> = lines[rule.saturating_sub(1)].chars().collect();
    let starts: Vec<usize> = (0..header.len()).filter(|&i| header[i] != ' ' && (i == 0 || header[i - 1] == ' ')).collect();
    let footer = |l: &str| {
        let mut words = l.split_whitespace();
        let count = words.next().is_some_and(|w| w.parse::<u32>().is_ok());
        count && words.next().is_some_and(|w| has_any(w, &["upgrade", "uaktualnie", "aktualizacj", "package", "pakiet"]))
            || has_any(l, &["explicitly targeting", "wymagają jawnego", "nie można określić", "cannot be determined"])
    };
    let is_id = |c: &str| c.contains('.') || has_any(c, &["ARP\\", "MSIX\\"]);
    let is_source = |c: &str| has_any(c, &["winget", "msstore"]);
    let parse = |line: &str| {
        let cols = columns(line, &starts);
        let line = line.trim();
        if cols.len() < 2 || footer(line) {
            return None;
        }
        let at = if !is_id(&cols[1]) && cols.get(2).is_some_and(|c| is_id(c)) { 2 } else { 1 };
        let cell = |i: usize| cols.get(i).filter(|c| !is_source(c)).map(|c| c.to_string());
        Some(Row { name: cols[..at].join(" "), id: cols[at].clone(), version: cell(at + 1), newer: cell(at + 2), line: line.into() })
    };
    lines[rule + 1..].iter().filter_map(|l| parse(l)).collect()
}

/// Names of programs installed outside WinGet, which then have other IDs. "=" asks for the whole name.
fn known_name(id: &str) -> &'static [&'static str] {
    match id {
        "Valve.Steam" => &["=steam"],
        "Discord.Discord" => &["=discord"],
        "EpicGames.EpicGamesLauncher" => &["epic games launcher"],
        "OBSProject.OBSStudio" => &["obs studio"],
        "Spotify.Spotify" => &["spotify"],
        "Guru3D.Afterburner" => &["msi afterburner"],
        "REALiX.HWiNFO" => &["hwinfo"],
        "TechPowerUp.GPU-Z" => &["techpowerup gpu-z", "gpu-z"],
        "CPUID.CPU-Z" => &["cpuid cpu-z", "cpu-z"],
        "7zip.7zip" => &["7-zip"],
        "VideoLAN.VLC" => &["vlc media player"],
        "ShareX.ShareX" => &["sharex"],
        "Notepad++.Notepad++" => &["notepad++"],
        "Microsoft.PowerToys" => &["microsoft powertoys", "powertoys"],
        "Brave.Brave" => &["=brave", "=brave browser"],
        "Mozilla.Firefox" => &["mozilla firefox"],
        "Google.Chrome" => &["google chrome"],
        "Microsoft.VCRedist.2015+.x64" => &["microsoft visual c++ 2015-2022 redistributable (x64)"],
        "Microsoft.DotNet.DesktopRuntime.8" => &["microsoft windows desktop runtime - 8."],
        _ => &[],
    }
}

fn matches(row: &Row, app: &WingetApp) -> bool {
    let (id, wanted, name) = (row.id.to_lowercase(), app.id.to_lowercase(), row.name.to_lowercase());
    // WinGet cuts long IDs
    let cut = id.strip_suffix('…').or(id.strip_suffix("...")).is_some_and(|start| start.len() >= 8 && wanted.starts_with(start));
    id == wanted
        || cut
        || row.line.to_lowercase().split_whitespace().any(|w| w == wanted)
        || known_name(&app.id).iter().any(|k| k.strip_prefix('=').map_or(name.starts_with(k), |k| name == k))
        || name == app.name.to_lowercase()
}

pub fn status() -> Value {
    if !available() {
        let apps: Vec<Value> = CATALOG.winget_apps_catalog.iter().map(|a| describe(a, None, None)).collect();
        return json!({ "wingetAvailable": false, "apps": apps, "outdatedCount": 0, "checkedAt": now_iso(), "error": MISSING });
    }
    STATUS.get(|| {
        // One after the other: WinGet locks its database
        let ask = |what| table(&run(&[what, "--accept-source-agreements", "--disable-interactivity"], 30).1);
        let (installed, upgrades) = (ask("list"), ask("upgrade"));
        let find = |rows: &'_ [Row], a: &WingetApp| rows.iter().position(|r| matches(r, a));
        let apps: Vec<Value> = CATALOG
            .winget_apps_catalog
            .iter()
            .map(|a| describe(a, find(&installed, a).map(|i| &installed[i]), find(&upgrades, a).map(|i| &upgrades[i])))
            .collect();
        let outdated = apps.iter().filter(|a| a["hasUpdate"] == true).count().max(upgrades.len());
        json!({ "wingetAvailable": true, "apps": apps, "outdatedCount": outdated, "checkedAt": now_iso() })
    })
}

fn describe(app: &WingetApp, installed: Option<&Row>, upgrade: Option<&Row>) -> Value {
    let mut out = json!(app);
    let version = installed.and_then(|r| r.version.clone()).or(upgrade.and_then(|r| r.version.clone()));
    let newer = upgrade.and_then(|r| r.newer.clone()).or(installed.and_then(|r| r.newer.clone()));
    let differs = newer.is_some() && version.is_some() && newer != version && newer.as_deref() != Some("Unknown");
    out["installed"] = json!(installed.or(upgrade).is_some());
    out["hasUpdate"] = json!(upgrade.is_some() || differs);
    if let Some(v) = version {
        out["installedVersion"] = json!(v);
    }
    if let Some(v) = newer.filter(|_| upgrade.is_some() || differs) {
        out["availableVersion"] = json!(v);
    }
    out
}

fn answer(success: bool, message: &str, output: &str) -> Value {
    json!({ "success": success, "message": message, "output": output })
}

pub fn install(ids: &[String]) -> Value {
    if ids.is_empty() {
        return answer(false, "Nie wybrano żadnych aplikacji do instalacji.", "");
    }
    // Only programs from the catalog
    let apps: Vec<&WingetApp> = CATALOG.winget_apps_catalog.iter().filter(|a| ids.contains(&a.id)).collect();
    if apps.is_empty() {
        return answer(false, "Wybrane identyfikatory aplikacji nie znajdują się w katalogu FPSMAX.", "");
    }
    if !available() {
        return answer(false, MISSING, "");
    }
    let (mut installed, mut lines) = (0, Vec::new());
    for app in &apps {
        let args = [
            "install", "--id", &app.id, "--exact", "--silent", "--accept-package-agreements", "--accept-source-agreements",
            "--disable-interactivity",
        ];
        let (ok, text) = run(&args, 600);
        let already = has_any(&text, &["already installed", "już zainstalowan", "no applicable upgrade", "brak dostępnych uaktualnień"]);
        if ok || already {
            installed += 1;
            lines.push(format!("[OK] {} ({}){}", app.name, app.id, if ok { "" } else { " — już zainstalowano" }));
        } else {
            lines.push(format!("[BŁĄD] {} ({}): {}", app.name, app.id, text.lines().last().unwrap_or("nieznany błąd")));
        }
    }
    STATUS.clear();
    let failed = apps.len() - installed;
    let message = match (installed, failed) {
        (0, _) => format!("Nie udało się zainstalować wybranych aplikacji ({failed} błędów)."),
        (_, 0) => format!("Zainstalowano {installed} z {} aplikacji przez WinGet.", apps.len()),
        _ => format!("Zainstalowano {installed} z {} aplikacji przez WinGet (błędy: {failed}).", apps.len()),
    };
    let status = if installed == 0 { "error" } else if failed > 0 { "warning" } else { "success" };
    let names = apps.iter().map(|a| a.id.as_str()).collect::<Vec<_>>().join(", ");
    backup::log("disk", "Instalacja aplikacji (WinGet)", status, &format!("{message} [{names}]"));
    let mut out = answer(installed > 0, &message, &lines.join("\n"));
    out["installedCount"] = json!(installed);
    out
}

pub fn upgrade_all() -> Value {
    if !available() {
        return answer(false, MISSING, "");
    }
    let args =
        ["upgrade", "--all", "--silent", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity"];
    let (ok, text) = run(&args, 1800);
    let nothing = has_any(&text, &[
        "no applicable update", "no installed package found", "nie znaleziono dostępnych uaktualnień", "wszystkie pakiety są aktualne",
    ]);
    let lower = text.to_lowercase();
    let updated = lower.matches("successfully installed").count() + lower.matches("pomyślnie zainstalowano").count();
    let success = ok || updated > 0 || nothing;
    let message = if nothing {
        "Wszystkie programy obsługiwane przez WinGet są już aktualne.".into()
    } else if updated > 0 {
        format!("Zaktualizowano {updated} programów za pomocą WinGet.")
    } else if ok {
        "Zakończono zbiorczą aktualizację aplikacji WinGet.".into()
    } else {
        "Część aktualizacji WinGet nie mogła zostać ukończona automatycznie (niektóre programy wymagają zamknięcia lub uprawnień administratora).".to_string()
    };
    STATUS.clear();
    backup::log("disk", "Zbiorcza aktualizacja aplikacji (WinGet)", if success { "success" } else { "warning" }, &message);
    let mut out = answer(success, &message, &tail(&text, 4000));
    out["updatedCount"] = json!(updated);
    out
}

pub fn repair() -> Action {
    let mut log = Vec::new();
    let register = |log: &mut Vec<String>| {
        let script = "$ErrorActionPreference = 'Stop'; Add-AppxPackage -RegisterByFamilyName -MainPackage Microsoft.DesktopAppInstaller_8wekyb3d8bbwe";
        log.push(match os::powershell(script, 35) {
            Ok(_) => "Zarejestrowano ponownie pakiet Microsoft.DesktopAppInstaller (WinGet).".into(),
            Err(e) => format!("Rejestracja AppInstaller zwróciła ostrzeżenie: {e}"),
        });
    };
    let reset = || run(&["source", "reset", "--force"], 45);
    let (works, version) = run(&["--version"], 10);
    if works {
        log.push(format!("Wykryto WinGet: {}", version.lines().next().unwrap_or("")));
    } else {
        log.push("WinGet nie odpowiada — próba ponownej rejestracji Microsoft.DesktopAppInstaller...".into());
        register(&mut log);
    }
    let mut done = reset();
    if !done.0 && works {
        log.push("Reset źródeł WinGet nie powiódł się — ponowna rejestracja AppInstaller i ponowienie...".into());
        register(&mut log);
        done = reset();
    }
    log.push(format!("source reset: {}", tail(&done.1, 400)));
    let update = run(&["source", "update"], 60);
    log.push(format!("source update: {}", tail(&update.1, 400)));
    invalidate();
    let success = done.0 && update.0;
    let message = if success {
        "Naprawiono i odświeżono źródła pakietów WinGet (AppInstaller)."
    } else {
        "Nie udało się w pełni naprawić WinGet. Sprawdź połączenie z internetem albo zaktualizuj „Instalator aplikacji” ze sklepu Microsoft Store."
    };
    backup::log("rescue", "Naprawa WinGet", if success { "success" } else { "warning" }, message);
    Action::new(success, message).details(tail(&log.join("\n"), 1500))
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIST: &str = "\u{1b}[2K\r  -\r  \\\rNazwa                 Identyfikator              Wersja    Dostępne  Źródło
-------------------------------------------------------------------------------
Steam                 ARP\\Machine\\X86\\Steam      2.10.91
Mozilla Firefox (x64) Mozilla.Firefox            140.0     141.0     winget
Epic Games Launcher   EpicGames.EpicGamesLaun…   1.3.0               winget
2 uaktualnienia są dostępne.";

    #[test]
    fn reads_the_polish_table() {
        let rows = table(&clean(LIST));
        assert_eq!(rows.len(), 3);
        assert_eq!((rows[1].version.as_deref(), rows[1].newer.as_deref()), (Some("140.0"), Some("141.0")));
        assert_eq!(rows[2].newer, None);
        let app = |id: &str| CATALOG.winget_apps_catalog.iter().find(|a| a.id == id).unwrap();
        for (row, id) in rows.iter().zip(["Valve.Steam", "Mozilla.Firefox", "EpicGames.EpicGamesLauncher"]) {
            assert!(matches(row, app(id)), "{id}");
            assert_eq!(CATALOG.winget_apps_catalog.iter().filter(|a| matches(row, a)).count(), 1);
        }
    }

    #[test]
    fn progress_bars_are_dropped() {
        assert_eq!(clean("  ██████▒▒▒▒  12.0 MB / 24.0 MB\r\nGotowe\r\n - \r\n"), "Gotowe");
    }

    #[test]
    fn only_catalog_programs_are_installed() {
        assert_eq!(install(&["Evil.App & calc".into()])["success"], false);
    }
}
