//! Process manager, the closer of background programs and RAM cleanup.
use crate::os;
use crate::process::{self, Detail, Proc};
use crate::util::{Action, has_any, mb};
use crate::backup;
use serde::Serialize;
use serde_json::{Value, json};
use std::time::Duration;

/// Never ended, frozen or limited: Windows itself, anti-cheats and FPSMAX with its window.
pub const PROTECTED: &[&str] = &[
    "system", "system idle process", "secure system", "idle", "registry", "smss", "csrss", "wininit", "winlogon", "services",
    "lsass", "lsaiso", "lsm", "dwm", "explorer", "svchost", "memory compression", "memcompression", "ntoskrnl", "fontdrvhost",
    "sihost", "taskhostw", "runtimebroker", "shellexperiencehost", "startmenuexperiencehost", "searchhost", "ctfmon", "conhost",
    "audiodg", "spoolsv", "searchindexer", "securityhealthservice", "securityhealthsystray", "msmpeng", "nissrv", "smartscreen",
    "wudfhost", "dashost", "dllhost", "taskmgr", "fpsmax", "msedgewebview2", "vgc", "vgk", "vgtray", "easyanticheat",
    "easyanticheat_eos", "beservice", "bedaisy", "battleye", "faceit", "faceitclient", "faceitservice", "ricochet", "punkbuster",
    "pnkbstra", "pnkbstrb", "xhunter1", "mhyprot2", "equ8", "gameguard", "wellbia", "nprotect",
];
/// Anti-cheats come with version suffixes.
const PROTECTED_PREFIXES: [&str; 7] = ["vgc", "vgk", "easyanticheat", "beservice", "bedaisy", "faceit", "fpsmax"];

/// Name in lower case without ".exe".
pub fn base(name: &str) -> String {
    let lower = name.trim().to_lowercase();
    lower.strip_suffix(".exe").map(String::from).unwrap_or(lower)
}

pub fn is_protected(name: &str) -> bool {
    let base = base(name);
    base.is_empty() || PROTECTED.contains(&base.as_str()) || PROTECTED_PREFIXES.iter().any(|p| base.starts_with(p))
}

/// As the user wrote it, without ".exe".
fn shown(name: &str) -> &str {
    let at = name.len().saturating_sub(4);
    if name.get(at..).is_some_and(|e| e.eq_ignore_ascii_case(".exe")) { &name[..at] } else { name }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    #[serde(flatten)]
    detail: Detail,
    is_system: bool,
    can_kill: bool,
}

fn untouchable(p: &Detail) -> bool {
    p.pid <= 4 || p.pid == std::process::id() || is_protected(&p.name)
}

pub fn all() -> Result<Vec<Row>, String> {
    let row = |mut detail: Detail| {
        let is_system = untouchable(&detail);
        detail.name = shown(&detail.name).to_string();
        Row { detail, is_system, can_kill: !is_system }
    };
    Ok(os::process_details()?.into_iter().map(row).collect())
}

/// The program behind a PID, looked up afresh because PIDs get reused.
fn target(pid: u32, refused: &str, blocked: &str) -> Result<Proc, Action> {
    if pid <= 4 {
        return Err(Action::fail(refused));
    }
    let Some(p) = os::processes().into_iter().find(|p| p.pid == pid) else {
        return Err(Action::fail(format!("Proces o PID {pid} już nie działa.")));
    };
    if pid == std::process::id() || is_protected(&p.name) {
        return Err(Action::fail(format!("Proces „{}” (PID {pid}) jest chroniony przez FPSMAX — {blocked}.", shown(&p.name))));
    }
    Ok(p)
}

/// Shared frame of every action on one process: checks, the change, the log entry.
fn act(pid: u32, blocked: &str, action: &str, work: impl FnOnce(&Proc, &str) -> Result<String, Action>) -> Action {
    let p = match target(pid, "Nie można zmieniać krytycznych procesów systemu.", blocked) {
        Ok(p) => p,
        Err(a) => return a,
    };
    match work(&p, shown(&p.name)) {
        Err(a) => a,
        Ok(message) => {
            backup::log("startup", action, "info", &message);
            Action::ok(message)
        }
    }
}

pub fn kill(pid: u32) -> Action {
    act(pid, "nie może zostać zakończony", "Zakończono proces", |p, name| {
        if let Some(f) = os::kill(std::slice::from_ref(p)).1.first() {
            let message = format!("Nie udało się zakończyć procesu „{name}” (PID {pid}): {}", f.error);
            return Err(Action { requires_admin: has_any(&f.error, &["access", "denied", "odmowa"]), ..Action::fail(message) });
        }
        Ok(format!("Zakończono proces „{name}” (PID {pid})."))
    })
}

pub fn set_suspended(pid: u32, on: bool) -> Action {
    let (action, verb, done) =
        if on { ("Wstrzymano proces", "wstrzymać", "Wstrzymano") } else { ("Wznowiono proces", "wznowić", "Wznowiono") };
    act(pid, "wstrzymywanie zablokowane", action, |p, name| {
        let one = std::slice::from_ref(p);
        if (if on { os::suspend(one) } else { os::resume(one).0 }).is_empty() {
            return Err(Action::admin(format!("Nie udało się {verb} procesu „{name}”. Może wymagać uprawnień administratora.")));
        }
        Ok(format!("{done} proces „{name}” (PID {pid})."))
    })
}

pub fn set_priority(pid: u32, level: &str) -> Action {
    act(pid, "zmiana priorytetu zablokowana", "Zmiana priorytetu procesu", |_, name| {
        os::set_priority(pid, level).map_err(|e| Action::admin(format!("Nie udało się zmienić priorytetu „{name}”: {e}")))?;
        Ok(format!("Ustawiono priorytet ({level}) dla procesu „{name}” (PID {pid})."))
    })
}

pub fn set_affinity(pid: u32, profile: &str) -> Action {
    act(pid, "zmiana koligacji CPU zablokowana", "Zmiana koligacji CPU", |_, name| {
        match os::set_cores(pid, profile) {
            Err(e) => Err(Action::admin(format!("Nie udało się ustawić rdzeni CPU dla „{name}”: {e}"))),
            Ok(0) if profile != "default" => {
                Err(Action::ok(format!("Ten procesor nie wymaga ograniczania rdzeni, więc „{name}” dalej korzysta ze wszystkich.")))
            }
            Ok(_) => Ok(format!("Zastosowano profil koligacji CPU ({profile}) dla procesu „{name}” (PID {pid}).")),
        }
    })
}

// --- Background programs ---

const HEAVY: u64 = 100 << 20;

/// Left out of the closer, though the process manager may still end them.
const HELPERS: [&str; 22] = [
    "searchapp", "textinputhost", "lockapp", "applicationframehost", "systemsettings", "nvcontainer", "nvdisplay.container",
    "amdow", "amdrsserv", "radeonsoftware", "igfxem", "igfxtray", "rtkauduservice64", "vmmem", "vmmemwsl", "wslservice",
    "powershell", "pwsh", "cmd", "node", "windowsterminal", "openconsole",
];

/// (process, name, description)
const UPDATERS: &[(&str, &str, &str)] = &[
    ("googleupdate", "Google Update", "Aktualizator usług Google i Chrome działający w tle."),
    ("googlecrashhandler", "Google Crash Handler", "Proces raportowania awarii Google w tle."),
    ("googlecrashhandler64", "Google Crash Handler (64-bit)", "Proces raportowania awarii Google w tle."),
    ("microsoftedgeupdate", "Microsoft Edge Update", "Aktualizator przeglądarki Microsoft Edge w tle."),
    ("adobeupdater", "Adobe Updater", "Aktualizator pakietu Adobe działający w tle."),
    ("adobearm", "Adobe ARM Updater", "Sprawdzanie aktualizacji Adobe Reader/Acrobat."),
    ("adobearmhelper", "Adobe ARM Helper", "Proces pomocniczy aktualizacji Adobe."),
    ("adobeipcbroker", "Adobe IPC Broker", "Proces komunikacji w tle Creative Cloud."),
    ("ccxprocess", "Adobe Creative Cloud Experience", "Usługa Creative Cloud w tle zużywająca pamięć RAM."),
    ("cclibrary", "Adobe Creative Cloud Library", "Synchronizacja bibliotek Creative Cloud w tle."),
    ("adobenotificationclient", "Adobe Notification Client", "Klient powiadomień Adobe w tle."),
    ("agsservice", "Adobe Genuine Service", "Proces weryfikacji licencji Adobe w tle."),
    ("onedrive", "Microsoft OneDrive", "Synchronizacja plików w chmurze OneDrive."),
    ("onedrivestandaloneupdater", "OneDrive Updater", "Aktualizator Microsoft OneDrive w tle."),
    ("jucheck", "Java Update Checker", "Sprawdzanie aktualizacji środowiska Java."),
    ("jusched", "Java Update Scheduler", "Harmonogram aktualizacji Java w tle."),
    ("epicwebhelper", "Epic Games Web Helper", "Proces pomocniczy sklepu Epic Games."),
    ("agent", "Battle.net Update Agent", "Agent aktualizacji gier Blizzard w tle."),
    ("steamwebhelper", "Steam WebHelper", "Przeglądarka sklepu i nakładki Steam (uruchomi się ponownie przy otwarciu Steam)."),
    ("phoneexperiencehost", "Łącze z telefonem (Phone Link)", "Synchronizacja powiadomień telefonu w tle."),
    ("widgets", "Widżety Windows", "Panel widżetów i wiadomości paska zadań."),
    ("widgetservice", "Usługa Widżetów Windows", "Proces pobierający dane dla Widżetów Windows."),
    ("gamebar", "Xbox Game Bar", "Nakładka Xbox Game Bar działająca w tle."),
    ("gamebarftserver", "Xbox Game Bar FT Server", "Proces pomocniczy nakładki Xbox Game Bar."),
    ("copilot", "Windows Copilot", "Asystent AI Copilot działający w tle."),
    ("lghub_updater", "Logitech G HUB Updater", "Aktualizator oprogramowania Logitech w tle."),
    ("icueupdateservice", "Corsair iCUE Updater", "Aktualizator Corsair iCUE w tle."),
    ("asusupdatecheck", "ASUS Update Check", "Sprawdzanie aktualizacji ASUS w tle."),
    ("dropboxupdate", "Dropbox Update", "Aktualizator Dropbox działający w tle."),
    ("spotifywebhelper", "Spotify Web Helper", "Proces pomocniczy Spotify w tle."),
    ("opera_autoupdate", "Opera AutoUpdate", "Aktualizator przeglądarki Opera w tle."),
    ("braveupdate", "Brave Update", "Aktualizator przeglądarki Brave w tle."),
    ("sdxhelper", "Microsoft Office SDX Helper", "Pomocnik aktualizacji i telemetrii Microsoft Office."),
    ("msoia", "Microsoft Office Telemetry", "Agent telemetrii Microsoft Office w tle."),
];
const APPS: &[(&str, &str, &str)] = &[
    ("chrome", "Google Chrome", "Przeglądarka internetowa (wszystkie otwarte karty i procesy)."),
    ("msedge", "Microsoft Edge", "Przeglądarka internetowa Microsoft Edge."),
    ("firefox", "Mozilla Firefox", "Przeglądarka internetowa Mozilla Firefox."),
    ("opera", "Opera / Opera GX", "Przeglądarka internetowa Opera."),
    ("brave", "Brave Browser", "Przeglądarka internetowa Brave."),
    ("discord", "Discord", "Komunikator głosowy i tekstowy Discord."),
    ("spotify", "Spotify", "Odtwarzacz muzyki Spotify."),
    ("teams", "Microsoft Teams", "Komunikator Microsoft Teams."),
    ("ms-teams", "Microsoft Teams", "Komunikator Microsoft Teams."),
    ("slack", "Slack", "Komunikator zespołowy Slack."),
    ("code", "Visual Studio Code", "Edytor kodu Visual Studio Code."),
    ("obs64", "OBS Studio", "Program do nagrywania i streamowania OBS."),
    ("steam", "Steam", "Klient i launcher gier Steam."),
    ("epicgameslauncher", "Epic Games Launcher", "Klient i launcher Epic Games."),
    ("battle.net", "Battle.net", "Klient i launcher Blizzard Battle.net."),
    ("eadesktop", "EA App", "Klient i launcher gier EA."),
    ("upc", "Ubisoft Connect", "Klient i launcher gier Ubisoft."),
    ("telegram", "Telegram", "Komunikator Telegram."),
    ("whatsapp", "WhatsApp", "Komunikator WhatsApp."),
];
const UPDATER_ENDINGS: [&str; 7] =
    ["updater", "autoupdate", "updatehelper", "updateservice", "crashhandler", "crashreporter", "telemetry"];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub name: String,
    pub display_name: String,
    pub description: String,
    pub category: &'static str,
    pub pids: Vec<u32>,
    pub instance_count: usize,
    pub memory_bytes: u64,
    pub recommended: bool,
}

/// Updaters first, then programs using the most memory.
pub fn cleanup_targets() -> Result<Vec<Target>, String> {
    let mut groups: Vec<(String, Target)> = Vec::new();
    for p in os::process_details()? {
        let key = base(&p.name);
        if untouchable(&p) || HELPERS.contains(&key.as_str()) {
            continue;
        }
        let i = groups.iter().position(|(k, _)| *k == key).unwrap_or_else(|| {
            let name = shown(&p.name).to_string();
            let empty = Target {
                display_name: name.clone(), name, description: String::new(), category: "", pids: vec![], instance_count: 0,
                memory_bytes: 0, recommended: false,
            };
            groups.push((key, empty));
            groups.len() - 1
        });
        let t = &mut groups[i].1;
        t.pids.push(p.pid);
        t.instance_count += 1;
        t.memory_bytes += p.memory_bytes;
    }
    let describe = |(key, mut t): (String, Target)| {
        let known = |list: &[(&str, &str, &str)]| list.iter().find(|(p, ..)| *p == key).map(|(_, n, d)| (n.to_string(), d.to_string()));
        let updater = known(UPDATERS).or_else(|| {
            let generic = UPDATER_ENDINGS.iter().any(|e| key.ends_with(e));
            generic.then(|| (t.name.clone(), "Proces aktualizacji lub raportowania działający w tle.".into()))
        });
        t.recommended = updater.is_some();
        t.category = if t.recommended { "updater" } else { "heavy" };
        if !t.recommended && t.memory_bytes < HEAVY {
            return None;
        }
        (t.display_name, t.description) = updater.or_else(|| known(APPS)).unwrap_or_else(|| {
            let word = if t.instance_count == 1 { "proces" } else { "procesów" };
            (t.name.clone(), format!("Zasobożerna aplikacja w tle ({} {word}).", t.instance_count))
        });
        Some(t)
    };
    let mut out: Vec<Target> = groups.into_iter().filter_map(describe).collect();
    out.sort_by_key(|t| (!t.recommended, std::cmp::Reverse(t.memory_bytes)));
    Ok(out)
}

pub fn close_background(names: &[String], boost_after: bool) -> Result<Value, String> {
    let mut wanted: Vec<String> = Vec::new();
    for name in names.iter().map(|n| base(n)).filter(|n| !n.is_empty()) {
        if !wanted.contains(&name) {
            wanted.push(name);
        }
    }
    let answer = |success: bool, closed: usize, failed: usize, names: &[String], skipped: &[String], freed: u64, message: String| {
        json!({ "success": success, "closedCount": closed, "failedCount": failed, "closedNames": names,
            "skippedProtected": skipped, "estimatedFreedBytes": freed, "message": message })
    };
    if wanted.is_empty() {
        return Ok(answer(false, 0, 0, &[], &[], 0, "Nie zaznaczono żadnych procesów do zamknięcia.".into()));
    }
    let running = os::process_details()?;
    let (skipped, wanted): (Vec<_>, Vec<_>) = wanted.into_iter().partition(|n| is_protected(n) || HELPERS.contains(&n.as_str()));
    let (mut closed, mut failed, mut freed, mut names) = (0, 0, 0, Vec::new());
    for name in wanted {
        let mine: Vec<&Detail> = running.iter().filter(|p| base(&p.name) == name && !untouchable(p)).collect();
        let targets: Vec<Proc> = mine.iter().map(|p| Proc { name: p.name.clone(), pid: p.pid }).collect();
        let (killed, refused) = os::kill(&targets);
        failed += refused.len();
        if killed.is_empty() {
            continue;
        }
        closed += killed.len();
        names.push(shown(&mine[0].name).to_string());
        freed += mine.iter().filter(|p| killed.iter().any(|k| k.pid == p.pid)).map(|p| p.memory_bytes).sum::<u64>();
    }
    let boosted = (boost_after && closed > 0).then(|| boost_ram().freed_bytes);
    let mb = |b: u64| mb(b).round();
    let message = if closed > 0 {
        let freed_text = if freed > 0 { format!(" (~{} MB RAM)", mb(freed)) } else { String::new() };
        let boost = boosted.filter(|b| *b > 0).map_or(String::new(), |b| format!(" + oczyszczono {} MB z pamięci RAM", mb(b)));
        let skip = if skipped.is_empty() { String::new() } else { format!(" Pominięto chronione: {}.", skipped.join(", ")) };
        format!("Zamknięto {closed} procesów ({}){freed_text}{boost}.{skip}", names.join(", "))
    } else if !skipped.is_empty() {
        format!("Zablokowano zamykanie chronionych procesów ({}).", skipped.join(", "))
    } else {
        "Nie udało się zamknąć wybranych procesów (mogły już zostać zamknięte lub wymagają uprawnień administratora).".into()
    };
    backup::log("startup", "Zamykanie procesów w tle", if closed > 0 { "success" } else { "warning" }, &message);
    let mut out = answer(closed > 0, closed, failed, &names, &skipped, freed, message);
    if let Some(b) = boosted {
        out["ramBoostFreedBytes"] = json!(b);
    }
    Ok(out)
}

// --- RAM ---

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Boost {
    pub success: bool,
    pub before_used_bytes: u64,
    pub after_used_bytes: u64,
    pub freed_bytes: u64,
    pub processes_trimmed: u32,
    pub working_set_freed_mb: u64,
    pub standby_freed_mb: u64,
    pub message: String,
}

pub fn boost_ram() -> Boost {
    let used = || {
        let (total, free) = process::memory();
        total.saturating_sub(free)
    };
    let before = used();
    let (count, trimmed) = os::trim(std::process::id(), PROTECTED, 8 << 20);
    let standby = os::purge_standby();
    // Windows updates its memory counters with a delay
    std::thread::sleep(Duration::from_millis(if cfg!(test) { 0 } else { 200 }));
    let after = used();
    let standby_bytes = standby.unwrap_or(0);
    let freed = before.saturating_sub(after).max((trimmed + standby_bytes).min(before));
    let whole = |b: u64| mb(b).round() as u64;
    let (ws, st) = (whole(trimmed), whole(standby_bytes));
    let message = if freed > 0 {
        let parts = if standby.is_some() { format!(" (Working Set: {ws} MB, Standby List: {st} MB)") } else { String::new() };
        format!("Oczyszczono pamięć RAM: zwolniono {} MB z {count} procesów{parts}.", whole(freed))
    } else {
        let list = if standby.is_some() { " oraz listę Standby" } else { "" };
        format!("Zoptymalizowano zestawy robocze {count} procesów{list} (pamięć była już optymalna).")
    };
    let action = if standby.is_some() { "Czyszczenie RAM + Standby List" } else { "Czyszczenie pamięci RAM" };
    backup::log("startup", action, "success", &message);
    Boost {
        success: true, before_used_bytes: before, after_used_bytes: after, freed_bytes: freed, processes_trimmed: count,
        working_set_freed_mb: ws, standby_freed_mb: st, message,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::os::fake;

    fn running() {
        fake::STATE.lock().unwrap().processes = vec![
            ("chrome.exe", 100, 90 << 20), ("chrome.exe", 101, 60 << 20), ("CustomAppUpdater.exe", 102, 5 << 20),
            ("GoogleUpdate.exe", 103, 9 << 20), ("vgc.exe", 104, 500 << 20), ("explorer.exe", 105, 300 << 20),
            ("small.exe", 106, 1 << 20), ("EasyAntiCheat_Launcher.exe", 107, 400 << 20),
        ];
    }

    #[test]
    fn background_programs_are_grouped_and_protected_ones_left_out() {
        let _turn = fake::turn();
        running();
        let found = cleanup_targets().unwrap();
        let names: Vec<_> = found.iter().map(|t| base(&t.name)).collect();
        assert_eq!(names, ["googleupdate", "customappupdater", "chrome"]);
        assert_eq!((found[2].instance_count, found[2].memory_bytes), (2, 150 << 20));
    }

    #[test]
    fn closing_uses_full_names_and_refuses_protected_programs() {
        let _turn = fake::turn();
        running();
        let names = ["chrome", "vgc", "explorer.exe", "CHROME.exe"].map(String::from);
        let res = close_background(&names, false).unwrap();
        assert_eq!((&res["closedCount"], &res["skippedProtected"]), (&json!(2), &json!(["vgc", "explorer"])));
        assert!(fake::ran("kill chrome.exe 100") && fake::ran("kill chrome.exe 101") && !fake::ran("vgc"));
        assert!(!kill(104).success && !set_suspended(105, true).success && !set_priority(107, "idle").success);
        assert!(set_suspended(106, true).success && fake::ran("suspend small.exe 106"));
    }
}
