//! Repair tools: system files, Explorer, Windows Update and the diagnostic report.
use crate::util::{Action, Lock, env_dir, has_any, now_iso, now_ms, tail, text};
use crate::{admin, backup, bios, booster, network, os, process, telemetry, user_shell};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Repairs of the system do not run side by side.
static BUSY: Mutex<()> = Mutex::new(());

/// Output without progress lines such as "[==== 20% ]".
fn readable(out: &os::Out) -> String {
    let progress = |l: &&str| l.starts_with('[') && l.ends_with(']') && l.chars().all(|c| "[]=.% ".contains(c) || c.is_ascii_digit());
    let both = format!("{}\n{}", out.stdout, out.stderr).replace('\r', "\n");
    both.lines().map(str::trim).filter(|l| !l.is_empty() && !progress(l)).collect::<Vec<_>>().join("\n")
}

pub fn sfc() -> Action {
    if !admin::is_admin() {
        return Action::admin("Skanowanie integralności plików systemowych (sfc /scannow) wymaga uprawnień administratora.");
    }
    let _busy = BUSY.l();
    let done = os::run_any("sfc.exe", &["/scannow"], 1800);
    let (action, status) = match &done {
        Err(e) => (Action::fail(format!("Skanowanie SFC zostało przerwane. {e}")), "warning"),
        Ok(out) => {
            let output = readable(out);
            let says = |parts: &[&str]| has_any(&output, parts);
            let action = if says(&["did not find any integrity violations", "naruszeń integralności"]) {
                Action::ok("SFC: Nie znaleziono żadnych naruszeń integralności plików systemu Windows.")
            } else if says(&["found corrupt files and successfully repaired", "pomyślnie je naprawi"]) {
                Action::ok("SFC: Znaleziono uszkodzone pliki systemowe i pomyślnie je naprawiono. Zalecany restart komputera.").reboot()
            } else if says(&["unable to fix", "nie mogła naprawić", "nie można naprawić"]) {
                Action::fail("SFC: Wykryto uszkodzone pliki, których nie udało się naprawić. Uruchom najpierw naprawę obrazu DISM.")
            } else if out.ok() {
                Action::ok("Zakończono skanowanie integralności plików systemowych (SFC).")
            } else {
                Action::fail(format!("SFC zakończył działanie z kodem {}.", out.code))
            };
            let status = if action.success { "success" } else { "warning" };
            (action.details(tail(&output, 1500)), status)
        }
    };
    backup::log("rescue", "Skanowanie SFC /scannow", status, &action.message);
    action
}

pub fn dism() -> Action {
    if !admin::is_admin() {
        return Action::admin("Naprawa obrazu systemu (DISM RestoreHealth) wymaga uprawnień administratora.");
    }
    let _busy = BUSY.l();
    let action = match os::run_any("Dism.exe", &["/Online", "/Cleanup-Image", "/RestoreHealth"], 3600) {
        Err(e) => Action::fail(format!("Naprawa obrazu DISM została przerwana. {e}")),
        Ok(out) if out.ok() => {
            let message = "DISM: Naprawa obrazu systemu Windows (RestoreHealth) zakończona pomyślnie. Zalecany restart komputera.";
            Action::ok(message).reboot().details(tail(&readable(&out), 1500))
        }
        Ok(out) => Action::fail(format!("DISM zakończył działanie z błędem (kod {}). Sprawdź połączenie z internetem i Windows Update.", out.code))
            .details(tail(&readable(&out), 1500)),
    };
    backup::log("rescue", "Naprawa DISM RestoreHealth", if action.success { "success" } else { "error" }, &action.message);
    action
}

fn explorers() -> Vec<process::Proc> {
    os::processes().into_iter().filter(|p| p.name.eq_ignore_ascii_case("explorer.exe")).collect()
}

/// Windows usually restarts its shell by itself; a second one would only open a folder window.
fn ensure_explorer() -> bool {
    let wait = |ms| {
        let end = Instant::now() + Duration::from_millis(ms);
        while explorers().is_empty() && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(100));
        }
        !explorers().is_empty()
    };
    if wait(2500) {
        return true;
    }
    // Explorer started by an administrator drops those rights by itself
    let _ = std::process::Command::new(os::tool("explorer.exe")).spawn();
    wait(4000)
}

pub fn restart_explorer() -> Action {
    let _busy = BUSY.l();
    os::kill(&explorers());
    if !ensure_explorer() {
        return Action::fail("Wystąpił błąd podczas restartowania powłoki Explorer.").details("Naciśnij Ctrl+Shift+Esc i uruchom explorer.exe.");
    }
    let message = "Pomyślnie zrestartowano powłokę Windows (explorer.exe).";
    backup::log("rescue", "Restart Explorer.exe", "success", message);
    Action::ok(message)
}

pub fn rebuild_icon_cache() -> Action {
    let _busy = BUSY.l();
    let local = env_dir("LOCALAPPDATA");
    let is_cache = |p: &Path| {
        let name = p.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
        (name.starts_with("iconcache") || name.starts_with("thumbcache")) && name.ends_with(".db")
    };
    let folder = std::fs::read_dir(local.join(r"Microsoft\Windows\Explorer")).into_iter().flatten().flatten().map(|e| e.path());
    let mut files: Vec<_> = folder.filter(|p| is_cache(p)).chain([local.join("IconCache.db")]).filter(|p| p.exists()).collect();
    let total = files.len();
    // Explorer keeps the files open, and Windows starts a new one within a second or two
    os::kill(&explorers());
    for _ in 0..10 {
        files.retain(|f| std::fs::remove_file(f).is_err());
        if files.is_empty() {
            break;
        }
        std::thread::sleep(Duration::from_millis(60));
    }
    ensure_explorer();
    let (deleted, skipped) = (total - files.len(), files.len());
    let message = if deleted > 0 {
        let rest = if skipped > 0 { format!(" ({skipped} zablokowanych pominięto).") } else { String::new() };
        format!("Odbudowano pamięć podręczną ikon: usunięto {deleted} plików cache i zrestartowano Explorer.{rest}")
    } else {
        "Zrestartowano Explorer (nie znaleziono lub pliki cache ikon były aktualnie zablokowane przez system).".into()
    };
    backup::log("rescue", "Odbudowa cache ikon", "success", &message);
    Action::ok(message)
}

pub fn reset_windows_update() -> Action {
    if !admin::is_admin() {
        return Action::admin("Reset usługi Windows Update wymaga uprawnień administratora. Uruchom FPSMAX jako Administrator.");
    }
    let _busy = BUSY.l();
    let stamp: String = now_iso().chars().filter(char::is_ascii_digit).take(14).collect();
    let windows = env_dir("SYSTEMROOT");
    let mut log = Vec::new();
    for name in ["wuauserv", "cryptSvc", "bits", "msiserver"] {
        let stopped = os::run("net.exe", &["stop", name], 20).is_ok();
        log.push(if stopped { format!("Zatrzymano usługę {name}.") } else { format!("Usługa {name} była już zatrzymana lub nie wymagała zatrzymania.") });
    }
    if !cfg!(test) {
        std::thread::sleep(Duration::from_millis(900));
    }
    // Renamed, not deleted, so nothing is lost if it did not help
    let (mut moved, mut errors) = (0, 0);
    for folder in [windows.join("SoftwareDistribution"), windows.join(r"System32\catroot2")] {
        let name = folder.file_name().unwrap_or_default().to_string_lossy().into_owned();
        if !folder.exists() {
            log.push(format!("Folder {name} nie istnieje (zostanie utworzony ponownie)."));
            continue;
        }
        let backup = format!("{name}.bak.{stamp}");
        match std::fs::rename(&folder, folder.with_file_name(&backup)) {
            Ok(()) => {
                moved += 1;
                log.push(format!("Przeniesiono {name} -> {backup}."));
            }
            Err(e) => {
                errors += 1;
                log.push(format!("Nie udało się zmienić nazwy {name} (część plików w użyciu): {e}"));
            }
        }
    }
    for name in ["cryptSvc", "bits", "wuauserv", "msiserver"] {
        let started = os::run("net.exe", &["start", name], 20).is_ok();
        log.push(if started { format!("Uruchomiono usługę {name}.") } else { format!("Usługa {name} uruchomi się, gdy będzie potrzebna.") });
    }
    let message = match (moved, errors) {
        (_, 0) => "Zresetowano komponenty Windows Update (SoftwareDistribution i catroot2 przeniesiono do .bak, usługi uruchomione ponownie). Zalecany restart komputera.",
        (0, _) => "Usługi Windows Update zostały zrestartowane, ale foldery cache pozostały zablokowane. Zrestartuj komputer i spróbuj ponownie.",
        _ => "Częściowo zresetowano Windows Update (jeden z folderów był zablokowany przez system — usługi uruchomiono ponownie).",
    };
    let success = moved > 0 || errors == 0;
    backup::log("rescue", "Reset Windows Update", if !success { "error" } else if errors > 0 { "warning" } else { "success" }, message);
    let action = Action::new(success, message).details(log.join("\n"));
    if moved > 0 { action.reboot() } else { action }
}

pub fn open_legacy_panel(panel: &str) -> Action {
    let (file, label) = match panel {
        "network" => ("ncpa.cpl", "Połączenia sieciowe"),
        "power" => ("powercfg.cpl", "Opcje zasilania"),
        "sound" => ("mmsys.cpl", "Dźwięk"),
        "programs" => ("appwiz.cpl", "Programy i funkcje"),
        "system" => ("sysdm.cpl", "Właściwości systemu"),
        _ => return Action::fail(format!("Nieznany identyfikator klasycznego panelu Windows: {panel}.")),
    };
    if let Err(e) = std::process::Command::new(os::tool("control.exe")).arg(file).spawn() {
        return Action::fail(format!("Nie udało się otworzyć panelu {label} ({file}).")).details(e.to_string());
    }
    backup::log("rescue", &format!("Klasyczny panel: {label}"), "info", file);
    Action::ok(format!("Otwarto klasyczny panel: {label} ({file})."))
}

pub fn open_display_settings() -> Action {
    match user_shell::launch_as_user("ms-settings:display", "", "") {
        Ok(()) => Action::ok("Otwarto ustawienia ekranu Windows. Wejdź w „Zaawansowane ustawienia wyświetlacza”, aby zmienić częstotliwość (Hz)."),
        Err(e) => Action::fail("Nie udało się otworzyć ustawień ekranu Windows.").details(e),
    }
}

// --- Diagnostic report ---

fn gb(bytes: u64) -> f64 {
    (bytes as f64 / (1u64 << 30) as f64 * 100.0).round() / 100.0
}

fn collect() -> Value {
    let admin = admin::status();
    let (total, free) = process::memory();
    let boost = booster::status();
    let disks: Vec<Value> = telemetry::drives()
        .iter()
        .map(|d| {
            json!({ "letter": d.letter, "label": d.label, "fileSystem": d.file_system, "totalGb": gb(d.total_bytes),
                "freeGb": gb(d.free_bytes), "usedPercent": d.used_percent })
        })
        .collect();
    let networks: Vec<Value> =
        network::connections().iter().map(|c| json!({ "name": c.name, "ipv4": c.ip.to_string(), "mac": c.mac, "internal": false })).collect();
    json!({
        "app": "FPSMAX", "version": env!("CARGO_PKG_VERSION"), "generatedAt": now_iso(),
        "system": {
            "hostname": admin["computerName"], "username": admin["username"], "osVersion": admin["osVersion"], "osRelease": admin["osBuild"],
            "arch": admin["arch"], "isAdmin": admin["isAdmin"], "uptimeHours": (telemetry::uptime() as f64 / 36.0).round() / 100.0,
            "cpuModel": telemetry::CPU.0, "cpuLogicalCores": telemetry::cores(), "ramTotalGb": gb(total), "ramFreeGb": gb(free),
        },
        "biosHardware": bios::info(), "disks": disks, "networkAdapters": networks,
        "autoBoost": {
            "watching": boost["watching"], "activeGameName": boost["activeGameName"],
            "timerResolutionMs": boost["timerResolutionMs"], "lastEvent": boost["lastEvent"],
        },
        "recentLogs": backup::logs().into_iter().take(40).collect::<Vec<_>>(),
    })
}

fn markdown(r: &Value) -> String {
    let t = |v: &Value| if v.is_null() { "—".to_string() } else { text(v) };
    let yes = |v: &Value, on: &str, off: &str, unknown: &str| match v.as_bool() {
        Some(true) => on.to_string(),
        Some(false) => off.to_string(),
        None => unknown.to_string(),
    };
    let list = |v: &Value, none: &str, line: &dyn Fn(&Value) -> String| match v.as_array() {
        Some(a) if !a.is_empty() => a.iter().map(line).collect::<Vec<_>>().join("\n"),
        _ => format!("- {none}"),
    };
    let (s, b, a) = (&r["system"], &r["biosHardware"], &r["autoBoost"]);
    let tpm = if b["tpmPresent"] == true {
        format!("Obecny ({}, gotowy: {})", t(&b["tpmVersion"]), yes(&b["tpmReady"], "Tak", "Nie", "?"))
    } else {
        "Brak".into()
    };
    let timer = if a["timerResolutionMs"].is_null() { "Domyślny Windows".into() } else { format!("{} ms", t(&a["timerResolutionMs"])) };
    let sections = [
        "# FPSMAX — Raport Diagnostyczny Systemu\n".into(),
        format!("- **Wygenerowano:** {} (FPSMAX {})", t(&r["generatedAt"]), t(&r["version"])),
        format!("- **Komputer:** {} ({})", t(&s["hostname"]), t(&s["username"])),
        format!("- **System operacyjny:** {} ({}, {})", t(&s["osVersion"]), t(&s["osRelease"]), t(&s["arch"])),
        format!("- **Uprawnienia administratora:** {}", yes(&s["isAdmin"], "Tak", "Nie", "?")),
        format!("- **Czas pracy (Uptime):** {} godz.", t(&s["uptimeHours"])),
        "\n## Sprzęt i Pamięć".into(),
        format!("- **Procesor:** {} ({} wątków)", t(&s["cpuModel"]), t(&s["cpuLogicalCores"])),
        format!("- **Pamięć RAM:** {} GB łącznie (wolne: {} GB)", t(&s["ramTotalGb"]), t(&s["ramFreeGb"])),
        format!(
            "- **Konfiguracja RAM:** {} kości, {} Channel, {} MHz (XMP/EXPO: {})",
            t(&b["ramModulesCount"]), t(&b["ramChannelMode"]), t(&b["ramConfiguredSpeedMhz"]),
            yes(&b["ramXmpLikelyEnabled"], "Prawdopodobnie włączony", "Wyłączony / JEDEC", "Nieznany")
        ),
        "\n## Płyta główna, BIOS/UEFI i Anti-Cheat".into(),
        format!("- **Płyta główna:** {} {}", t(&b["motherboardVendor"]), t(&b["motherboardModel"])),
        format!("- **BIOS:** {} v{} ({})", t(&b["biosVendor"]), t(&b["biosVersion"]), t(&b["biosReleaseDate"])),
        format!("- **Secure Boot:** {}", yes(&b["secureBootEnabled"], "Włączony", "Wyłączony", "Nieznany")),
        format!("- **TPM:** {tpm}"),
        format!("- **Wirtualizacja CPU:** {}", yes(&b["virtualizationEnabled"], "Włączona", "Wyłączona", "Nieznana")),
        format!("- **VBS / HVCI:** {} / {}", t(&b["vbsStatus"]), yes(&b["hvciEnabled"], "Aktywny", "Wyłączony", "Nieznany")),
        format!("- **Gotowość Anti-Cheat:** {}", yes(&b["antiCheatReady"], "TAK", "WYMAGA UWAGI", "?")),
        format!("- **GPU MSI Mode:** {}", yes(&b["gpuMsiSupported"], "Włączony", "Wyłączony", "Nieznany")),
        format!("- **Typ urządzenia:** {}", yes(&b["isLaptop"], "Laptop / Mobilny", "Komputer stacjonarny (Desktop)", "?")),
        list(&b["antiCheatNotes"], "Brak uwag", &|n| format!("  - {}", t(n))),
        "\n## Sterowniki (GPU / Sieć / Audio)".into(),
        list(&b["drivers"], "Brak danych o sterownikach", &|d| {
            format!("- **[{}]** {} — wersja `{}` ({})", t(&d["category"]), t(&d["name"]), t(&d["version"]), t(&d["date"]))
        }),
        "\n## Dyski logiczne".into(),
        list(&r["disks"], "Brak danych o dyskach", &|d| {
            format!("- **{}** ({}, {}): wolne {} GB / {} GB ({}% zajęte)", t(&d["letter"]), t(&d["label"]), t(&d["fileSystem"]),
                t(&d["freeGb"]), t(&d["totalGb"]), t(&d["usedPercent"]))
        }),
        "\n## Interfejsy sieciowe (IPv4)".into(),
        list(&r["networkAdapters"], "Brak aktywnych interfejsów IPv4", &|n| {
            format!("- **{}**: {} (MAC: {})", t(&n["name"]), t(&n["ipv4"]), t(&n["mac"]))
        }),
        "\n## Auto-Game-Boost".into(),
        format!("- **Watchdog aktywny:** {}", yes(&a["watching"], "Tak", "Nie", "?")),
        format!("- **Aktywna gra:** {}", t(&a["activeGameName"])),
        format!("- **Zegar jądra:** {timer}"),
        format!("- **Ostatnie zdarzenie:** {}", t(&a["lastEvent"])),
        "\n## Ostatnie logi FPSMAX".into(),
        list(&r["recentLogs"], "Brak zapisanych zdarzeń w bieżącej sesji", &|l| {
            format!("- `{}` [{}/{}] **{}** — {}", t(&l["timestamp"]), t(&l["module"]), t(&l["status"]), t(&l["action"]), t(&l["details"]))
        }),
    ];
    sections.join("\n") + "\n"
}

pub fn report_name() -> String {
    format!("FPSMAX-Diagnostyka-{}.md", &crate::util::iso(now_ms())[..10])
}

pub fn export_report(path: &Path) -> Value {
    let report = collect();
    let json_file = path.extension().is_some_and(|e| e.eq_ignore_ascii_case("json"));
    let body = if json_file { serde_json::to_string_pretty(&report).unwrap_or_default() } else { markdown(&report) };
    if let Err(e) = std::fs::write(path, body) {
        return json!({ "success": false, "message": "Nie udało się zapisać pliku raportu diagnostycznego.", "details": e.to_string() });
    }
    backup::log("rescue", "Eksport raportu diagnostycznego", "success", &path.display().to_string());
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    json!({ "success": true, "filePath": path, "message": format!("Zapisano raport diagnostyczny w: {name}.") })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::os::fake;

    #[test]
    fn sfc_answers_in_both_languages() {
        let _turn = fake::turn();
        let ask = |answer: fn(&str) -> Result<String, String>| {
            fake::STATE.lock().unwrap().answer = answer;
            sfc()
        };
        assert!(ask(|_| Ok("Funkcja Ochrona zasobów systemu Windows nie znalazła naruszeń integralności.".into())).success);
        assert!(ask(|_| Ok("Windows Resource Protection found corrupt files and successfully repaired them.".into())).requires_reboot);
        assert!(!ask(|_| Ok("found corrupt files but was unable to fix some of them.".into())).success);
        assert!(!ask(|_| Err("Przekroczono limit czasu".into())).success);
    }

    #[test]
    fn windows_update_folders_are_kept_as_backups() {
        let _turn = fake::turn();
        let windows = env_dir("SYSTEMROOT");
        std::fs::create_dir_all(windows.join("SoftwareDistribution")).unwrap();
        std::fs::write(windows.join(r"SoftwareDistribution\a"), "x").unwrap();
        let done = reset_windows_update();
        assert!(done.success && done.requires_reboot, "{}", done.message);
        let kept = std::fs::read_dir(&windows).unwrap().flatten().find(|e| e.file_name().to_string_lossy().starts_with("SoftwareDistribution.bak."));
        assert!(kept.unwrap().path().join("a").exists());
        assert!(fake::ran("net.exe start wuauserv"));
    }

    #[test]
    fn the_report_survives_missing_data() {
        let text = markdown(&json!({ "system": {}, "biosHardware": {}, "autoBoost": {} }));
        assert!(text.contains("- Brak danych o dyskach") && text.contains("**Secure Boot:** Nieznany"));
    }
}
