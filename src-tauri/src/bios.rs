//! Motherboard, firmware security and memory. Reads only.
use crate::util::{Action, Cache, num, text};
use crate::{admin, backup, os, tweaks};
use serde_json::{Value, json};
use std::sync::OnceLock;
use std::time::Duration;

static INFO: Cache<Value> = Cache::new(Duration::from_secs(300));

pub fn invalidate() {
    INFO.clear();
}

/// One class that fails must not hide the rest.
fn rows(namespace: &str, query: &str) -> Vec<Value> {
    os::wmi(namespace, query).unwrap_or_default()
}
fn row(query: &str) -> Value {
    rows(os::CIMV2, query).into_iter().next().unwrap_or_default()
}

pub fn is_laptop() -> bool {
    static LAPTOP: OnceLock<bool> = OnceLock::new();
    *LAPTOP.get_or_init(|| {
        const PORTABLE: [u64; 8] = [8, 9, 10, 11, 14, 30, 31, 32];
        !rows(os::CIMV2, "SELECT DeviceID FROM Win32_Battery").is_empty()
            || rows(os::CIMV2, "SELECT ChassisTypes FROM Win32_SystemEnclosure")
                .iter()
                .flat_map(|r| r["ChassisTypes"].as_array().cloned().unwrap_or_default())
                .any(|t| t.as_u64().is_some_and(|t| PORTABLE.contains(&t)))
    })
}

#[derive(Default)]
pub struct Guard {
    /// 0 off, 1 enabled but not running, 2 running.
    pub status: Option<u64>,
    pub hvci: Option<bool>,
}

pub fn device_guard() -> Guard {
    let query = "SELECT VirtualizationBasedSecurityStatus, SecurityServicesRunning FROM Win32_DeviceGuard";
    let Some(g) = rows(r"root\Microsoft\Windows\DeviceGuard", query).into_iter().next() else { return Guard::default() };
    let hvci = g["SecurityServicesRunning"].as_array().is_some_and(|s| s.iter().any(|s| s == 2));
    Guard { status: g["VirtualizationBasedSecurityStatus"].as_u64(), hvci: Some(hvci) }
}

/// "20240131000000.000000+000" to "2024-01-31"
fn date(v: &Value) -> String {
    let s = text(v);
    match s.get(..8).filter(|d| d.bytes().all(|b| b.is_ascii_digit())) {
        Some(d) => format!("{}-{}-{}", &d[..4], &d[4..6], &d[6..]),
        None if s.trim().is_empty() => "—".into(),
        None => s.trim().to_string(),
    }
}

/// First known channel mark of a memory slot: "CHANNELA", "NODE0", "BANK2"
fn channel(stick: &Value) -> Option<String> {
    let label = format!("{} {}", text(&stick["BankLabel"]), text(&stick["DeviceLocator"])).to_uppercase().replace(' ', "");
    ["CHANNEL", "CH", "NODE", "BANK"].iter().find_map(|word| {
        let after = &label[label.find(word)? + word.len()..];
        let id: String = if word.starts_with("CH") {
            after.chars().take(1).filter(|c| ('A'..='H').contains(c)).collect()
        } else {
            after.chars().take_while(char::is_ascii_digit).collect()
        };
        (!id.is_empty()).then(|| format!("{word}{id}"))
    })
}

fn channel_mode(sticks: &[Value]) -> &'static str {
    match sticks.len() {
        0 => "Unknown",
        1 => "Single",
        4.. if sticks.iter().filter_map(channel).collect::<std::collections::HashSet<_>>().len() >= 4 => "Quad",
        _ => "Dual",
    }
}

/// Standard speed of DDR5 is 4800, of DDR4 up to 2666; more means an XMP or EXPO profile.
fn xmp(sticks: &[Value], speed: Option<f64>) -> Option<bool> {
    let speed = speed.filter(|s| *s > 0.0)?;
    let kind = sticks.iter().find_map(|s| s["SMBIOSMemoryType"].as_u64());
    if kind == Some(34) || speed >= 4400.0 {
        Some(speed > 4800.0)
    } else if kind == Some(26) || speed >= 2000.0 {
        Some(speed >= 3000.0)
    } else {
        None
    }
}

/// true when the hypervisor already runs; only otherwise is the slow Win32_Processor needed.
fn virtualization() -> Option<bool> {
    if row("SELECT HypervisorPresent FROM Win32_ComputerSystem")["HypervisorPresent"] == true {
        return Some(true);
    }
    row("SELECT VirtualizationFirmwareEnabled FROM Win32_Processor")["VirtualizationFirmwareEnabled"].as_bool()
}

fn tpm() -> (bool, bool, String) {
    // Without administrator rights Windows refuses, and only after 5 seconds
    let query = "SELECT IsEnabled_InitialValue, IsActivated_InitialValue, SpecVersion FROM Win32_Tpm";
    let chip = if admin::is_admin() { rows(r"root\cimv2\Security\MicrosoftTpm", query).into_iter().next() } else { None };
    let spec = chip.as_ref().map(|t| text(&t["SpecVersion"]).split(',').next().unwrap_or("").trim().to_string()).filter(|s| !s.is_empty());
    let registry = os::key(r"HKLM\SYSTEM\CurrentControlSet\Services\TPM\WMI").unwrap_or_default();
    let in_registry = ["WindowsAIKHash", "EndorsementKeyCertThumbprint"].iter().any(|n| !registry.str(n).is_empty());
    // The registry only counts where WMI left something unknown
    let use_registry = in_registry && spec.is_none();
    let present = chip.is_some() || use_registry;
    let ready = chip.is_some_and(|t| t["IsEnabled_InitialValue"] == true && t["IsActivated_InitialValue"] == true) || use_registry;
    (present, ready, if present { spec.unwrap_or("2.0".into()) } else { "—".into() })
}

fn drivers() -> Vec<Value> {
    let queries = [
        "SELECT Name, DriverVersion, DriverDate FROM Win32_VideoController",
        "SELECT Name, ServiceName FROM Win32_NetworkAdapter WHERE PhysicalAdapter=TRUE AND NetEnabled=TRUE",
        "SELECT Name FROM Win32_SoundDevice WHERE Status='OK'",
    ];
    let found = crate::util::parallel(&queries, |q| rows(os::CIMV2, q));
    let entry = |category: &str, d: &Value, version: String| {
        let version = if version.trim().is_empty() { "—" } else { version.trim() };
        json!({ "category": category, "name": text(&d["Name"]).trim(), "version": version, "date": date(&d["DriverDate"]) })
    };
    let gpus = found[0].iter().map(|d| entry("GPU", d, text(&d["DriverVersion"])));
    let nets = found[1].iter().take(3).map(|d| entry("Sieć", d, text(&d["ServiceName"])));
    let sounds = found[2].iter().take(2).map(|d| entry("Audio", d, "System".into()));
    gpus.chain(nets).chain(sounds).filter(|d| d["name"] != "").collect()
}

struct Facts<'a> {
    secure_boot: Option<bool>,
    tpm: &'a (bool, bool, String),
    guard: &'a Guard,
    channels: &'a str,
    xmp: Option<bool>,
    ram_speed: Option<f64>,
}

/// (ready for Vanguard and FACEIT, notes)
fn anti_cheat(f: &Facts) -> (bool, Vec<String>) {
    let (present, ready, version) = f.tpm;
    let mut notes = vec![
        match f.secure_boot {
            Some(true) => "Secure Boot jest aktywny (wymagany przez Riot Vanguard i FACEIT AC).".to_string(),
            Some(false) => "Secure Boot jest WYŁĄCZONY — włącz go w UEFI/BIOS dla Valorant (Vanguard) i FACEIT.".into(),
            None => "Nie udało się odczytać stanu Secure Boot (uruchom jako Administrator dla pełnego odczytu).".into(),
        },
        match (present, ready) {
            (true, true) => format!("Moduł TPM {version} obecny i gotowy."),
            (true, false) => format!("Wykryto TPM ({version}), ale moduł nie jest w pełni gotowy."),
            _ => "Nie wykryto aktywnego modułu TPM 2.0 (włącz fTPM / PTT w ustawieniach UEFI/BIOS).".into(),
        },
    ];
    if f.guard.hvci == Some(true) || f.guard.status == Some(2) {
        notes.push("VBS / Izolacja rdzenia (HVCI) aktywna — wysoki poziom bezpieczeństwa (może obniżyć FPS o 3–6% w wybranych grach).".into());
    } else if f.guard.status == Some(0) {
        notes.push("VBS / HVCI jest wyłączone — maksymalna wydajność CPU w grach (uwaga: część systemów Anti-Cheat może wymagać HVCI).".into());
    }
    if f.channels == "Single" {
        notes.push("Pamięć RAM działa w trybie Single Channel — dołożenie drugiej kości znacząco zwiększy 1% Low FPS.".into());
    }
    if let (Some(false), Some(speed)) = (f.xmp, f.ram_speed) {
        notes.push(format!("RAM pracuje na {speed} MHz (prawdopodobnie bez profilu XMP/EXPO) — sprawdź profil pamięci w BIOS."));
    }
    (f.secure_boot == Some(true) && *present && *ready && !version.starts_with("1."), notes)
}

pub fn info() -> Value {
    INFO.get(read)
}

fn read() -> Value {
    std::thread::scope(|s| {
        let board = s.spawn(|| row("SELECT Manufacturer, Product FROM Win32_BaseBoard"));
        let bios = s.spawn(|| row("SELECT Manufacturer, SMBIOSBIOSVersion, ReleaseDate FROM Win32_BIOS"));
        let (tpm, guard, virtualization) = (s.spawn(tpm), s.spawn(device_guard), s.spawn(virtualization));
        let sticks = s.spawn(|| {
            rows(os::CIMV2, "SELECT Speed, ConfiguredClockSpeed, BankLabel, DeviceLocator, SMBIOSMemoryType FROM Win32_PhysicalMemory")
        });
        let (drivers, laptop) = (s.spawn(drivers), s.spawn(is_laptop));
        let gpus = tweaks::pci_gpus().unwrap_or_default();
        let (board, bios) = (board.join().unwrap_or_default(), bios.join().unwrap_or_default());
        let tpm = tpm.join().unwrap_or((false, false, "—".into()));
        let guard = guard.join().unwrap_or_default();
        let sticks = sticks.join().unwrap_or_default();

        let fastest = |name: &str| sticks.iter().filter_map(|s| num(&s[name])).filter(|v| *v > 0.0).reduce(f64::max);
        let speed = fastest("Speed");
        let configured = fastest("ConfiguredClockSpeed").or(speed);
        let (channels, xmp) = (channel_mode(&sticks), xmp(&sticks, configured));
        let secure_boot = crate::util::reg_num(r"HKLM\SYSTEM\CurrentControlSet\Control\SecureBoot\State", "UEFISecureBootEnabled").map(|v| v == 1.0);
        let (ready, notes) = anti_cheat(&Facts { secure_boot, tpm: &tpm, guard: &guard, channels, xmp, ram_speed: configured });
        let known = |v: &Value, other: &str| Some(text(v).trim().to_string()).filter(|s| !s.is_empty()).unwrap_or(other.into());
        let main_gpu = |g: &&tweaks::PciGpu| crate::util::has_any(&g.name, &["NVIDIA", "GeForce", "RTX", "GTX", "Radeon", "AMD", "Arc"]);
        json!({
            "motherboardVendor": known(&board["Manufacturer"], "Nieznany"), "motherboardModel": known(&board["Product"], "Nieznany"),
            "biosVendor": known(&bios["Manufacturer"], "Nieznany"), "biosVersion": known(&bios["SMBIOSBIOSVersion"], "—"),
            "biosReleaseDate": date(&bios["ReleaseDate"]),
            "secureBootEnabled": secure_boot, "tpmPresent": tpm.0, "tpmReady": tpm.1, "tpmVersion": tpm.2,
            "virtualizationEnabled": virtualization.join().ok().flatten(),
            "vbsStatus": match guard.status { Some(0) => "Off", Some(1) => "EnabledNotRunning", Some(2) => "Running", _ => "Unknown" },
            "hvciEnabled": guard.hvci,
            "ramSpeedMhz": speed, "ramConfiguredSpeedMhz": configured, "ramModulesCount": sticks.len(),
            "ramChannelMode": channels, "ramXmpLikelyEnabled": xmp,
            "antiCheatReady": ready, "antiCheatNotes": notes,
            "drivers": drivers.join().unwrap_or_default(),
            "gpuMsiSupported": gpus.iter().find(main_gpu).or(gpus.first()).and_then(|g| g.msi),
            "isLaptop": laptop.join().unwrap_or(false),
        })
    })
}

pub fn restart_to_uefi() -> Action {
    if !admin::is_admin() {
        return Action::admin("Restart do ustawień BIOS/UEFI wymaga uprawnień administratora. Uruchom FPSMAX jako Administrator.");
    }
    if let Err(e) = os::run("shutdown.exe", &["/r", "/fw", "/t", "5", "/c", "FPSMAX: Ponowne uruchamianie do UEFI/BIOS"], 5) {
        return Action::fail("Nie udało się zainicjować restartu do UEFI/BIOS (system może pracować w trybie Legacy BIOS lub brak uprawnień firmware).").details(e);
    }
    backup::log("system", "Restart do BIOS/UEFI", "info", "Zaplanowano ponowne uruchomienie komputera do firmware UEFI za 5 sekund.");
    Action::ok("Komputer uruchomi się ponownie do ustawień UEFI/BIOS za 5 sekund. Zapisz otwartą pracę.").reboot()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_layout_and_profile() {
        let stick = |bank: &str, kind: u32| json!({ "BankLabel": bank, "DeviceLocator": "DIMM 0", "SMBIOSMemoryType": kind });
        let four = ["P0 CHANNEL A", "P0 CHANNEL B", "P0 CHANNEL C", "P0 CHANNEL D"].map(|b| stick(b, 26));
        assert_eq!([channel_mode(&four), channel_mode(&four[..2]), channel_mode(&four[..1])], ["Quad", "Dual", "Single"]);
        assert_eq!(channel_mode(&["P0 CHANNEL A", "P0 CHANNEL B", "P0 CHANNEL A", "P0 CHANNEL B"].map(|b| stick(b, 26))), "Dual");
        assert_eq!(xmp(&four, Some(3200.0)), Some(true));
        assert_eq!(xmp(&four, Some(2666.0)), Some(false));
        assert_eq!(xmp(&[stick("", 34)], Some(4800.0)), Some(false));
        assert_eq!(xmp(&[], None), None);
        assert_eq!(date(&json!("20240131000000.000000+000")), "2024-01-31");
    }
}
