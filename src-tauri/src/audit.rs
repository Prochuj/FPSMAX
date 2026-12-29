//! The health audit: what holds this computer back in games, with advice for each finding.
use crate::util::{Lock, env_dir, now_iso, num, reg_num};
use crate::{bios, gpu, os, process, telemetry, tweaks};
use serde_json::{Value, json};
use std::sync::Mutex;

const GB: f64 = (1u64 << 30) as f64;
const NOTHING: &str = "Brak wymaganych działań.";

struct Snapshot {
    /// Virtualization-based security runs.
    vbs: bool,
    game_mode: Option<f64>,
    dvr: bool,
    hags: bool,
    ram_speed: Option<f64>,
    ram_configured: Option<f64>,
    sticks: usize,
    plan: String,
    startup: usize,
    laptop: bool,
    hiberfil: u64,
    msi: Option<bool>,
    copilot_off: bool,
    recall_off: bool,
}

fn count_startup() -> usize {
    let keys = os::keys(&[r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Run"]);
    let files = |base: &str| {
        let dir = env_dir(base).join(r"Microsoft\Windows\Start Menu\Programs\Startup");
        let counts = |e: &std::fs::DirEntry| e.path().is_file() && !e.file_name().eq_ignore_ascii_case("desktop.ini");
        std::fs::read_dir(dir).into_iter().flatten().flatten().filter(counts).count()
    };
    keys.iter().flatten().map(|k| k.values.len()).sum::<usize>() + files("APPDATA") + files("PROGRAMDATA")
}

fn snapshot() -> Snapshot {
    // Each source fails on its own: one broken WMI provider must not blank the whole audit
    std::thread::scope(|s| {
        let guard = s.spawn(bios::device_guard);
        let sticks = s.spawn(|| os::wmi(os::CIMV2, "SELECT Speed, ConfiguredClockSpeed FROM Win32_PhysicalMemory").unwrap_or_default());
        let laptop = s.spawn(bios::is_laptop);
        let gpus = s.spawn(|| tweaks::pci_gpus().unwrap_or_default());
        let sticks = sticks.join().unwrap_or_default();
        let gpus = gpus.join().unwrap_or_default();
        let guard = guard.join().unwrap_or_default();
        let fastest = |name: &str| sticks.iter().filter_map(|s| num(&s[name])).reduce(f64::max).filter(|v| *v > 0.0);
        let copilot = |hive: &str| reg_num(&format!(r"{hive}\SOFTWARE\Policies\Microsoft\Windows\WindowsCopilot"), "TurnOffWindowsCopilot") == Some(1.0);
        Snapshot {
            vbs: guard.status == Some(2) || guard.hvci == Some(true),
            game_mode: reg_num(r"HKCU\Software\Microsoft\GameBar", "AutoGameModeEnabled"),
            dvr: reg_num(r"HKCU\System\GameConfigStore", "GameDVR_Enabled") != Some(0.0)
                && reg_num(r"HKCU\Software\Microsoft\Windows\CurrentVersion\GameDVR", "AppCaptureEnabled") != Some(0.0),
            hags: reg_num(r"HKLM\SYSTEM\CurrentControlSet\Control\GraphicsDrivers", "HwSchMode") == Some(2.0),
            ram_speed: fastest("Speed"),
            ram_configured: fastest("ConfiguredClockSpeed"),
            sticks: sticks.len(),
            plan: {
                let active = os::power_active().unwrap_or_default().to_lowercase();
                let name = os::power_list().into_iter().find(|(id, _)| id.eq_ignore_ascii_case(&active)).map(|(_, name)| name);
                format!("{active} {}", name.unwrap_or_default().to_lowercase())
            },
            startup: count_startup(),
            laptop: laptop.join().unwrap_or(false),
            hiberfil: std::fs::metadata(r"C:\hiberfil.sys").map_or(0, |m| m.len()),
            msi: (!gpus.is_empty()).then(|| gpus.iter().any(|g| g.msi == Some(true))),
            copilot_off: copilot("HKLM") || copilot("HKCU"),
            recall_off: reg_num(r"HKLM\SOFTWARE\Policies\Microsoft\Windows\WindowsAI", "AllowRecallEnablement") == Some(0.0),
        }
    })
}

fn tier(ram_gb: u64, cores: usize, gpus: &[gpu::Gpu]) -> &'static str {
    let vram = gpus.iter().map(|g| g.vram_total_mb).max().unwrap_or(0) / 1024;
    let name = telemetry::primary_gpu(gpus).replace(' ', "").to_uppercase();
    let has = |models: &[&str]| models.iter().any(|m| name.contains(m));
    if has(&["4090", "4080", "5090", "5080", "7900XT", "3090"]) || (ram_gb >= 32 && cores >= 16 && vram >= 12) {
        "enthusiast"
    } else if has(&["4070", "5070", "3080", "3070", "7800", "7700", "6800", "6900"]) || (ram_gb >= 16 && cores >= 12 && vram >= 8) {
        "high-end"
    } else if ram_gb >= 16 && cores >= 6 {
        "midrange"
    } else {
        "budget"
    }
}

fn plural(n: usize, one: &str, few: &str, many: &str) -> String {
    let form = match (n, n % 10, n % 100) {
        (1, ..) => one,
        (_, 2..=4, r) if !(12..=14).contains(&r) => few,
        _ => many,
    };
    format!("{n} {form}")
}

fn summary(critical: usize, warnings: usize) -> String {
    if critical > 0 {
        let rest = if warnings > 0 { format!(" oraz {}", plural(warnings, "ostrzeżenie", "ostrzeżenia", "ostrzeżeń")) } else { String::new() };
        let first = plural(critical, "krytyczne wąskie gardło", "krytyczne wąskie gardła", "krytycznych wąskich gardeł");
        format!("Wykryto {first}{rest} — od nich warto zacząć.")
    } else if warnings > 0 {
        let areas = plural(warnings, "obszar", "obszary", "obszarów");
        format!("Znaleziono {areas} do optymalizacji. Największą różnicę dają pozycje oznaczone ostrzeżeniem.")
    } else {
        "Twój komputer jest bardzo dobrze skonfigurowany pod kątem gier.".into()
    }
}

#[derive(Default)]
struct Report {
    findings: Vec<Value>,
    tweaks: Vec<&'static str>,
    network: Vec<&'static str>,
}

impl Report {
    /// `head` is (id, severity, category); `action` is (label, target).
    fn add(&mut self, head: (&str, &str, &str), title: impl Into<String>, description: impl Into<String>, advice: &str, action: Option<(&str, &str)>) {
        let mut f = json!({
            "id": head.0, "severity": head.1, "category": head.2,
            "title": title.into(), "description": description.into(), "recommendation": advice,
        });
        if let Some((label, target)) = action {
            f["actionLabel"] = json!(label);
            f["actionTarget"] = json!(target);
        }
        self.findings.push(f);
    }
    fn count(&self, severity: &str) -> usize {
        self.findings.iter().filter(|f| f["severity"] == severity).count()
    }
}

pub fn run() -> Value {
    static BUSY: Mutex<()> = Mutex::new(());
    let _busy = BUSY.l();
    let ((displays, drives, gpus, ping), snap) = std::thread::scope(|s| {
        let snap = s.spawn(snapshot);
        (telemetry::fresh(), snap.join().unwrap_or_else(|p| std::panic::resume_unwind(p)))
    });
    let mut r = Report::default();

    if let Some(d) = displays.iter().find(|d| d.is_refresh_rate_trap) {
        let (now, max) = (d.current_hz, d.max_supported_hz);
        r.add(
            ("display-refresh-trap", "critical", "display"),
            format!("Pułapka {now} Hz na monitorze {max} Hz!"),
            format!("Twój ekran ({}) działa obecnie w {now} Hz, mimo że obsługuje {max} Hz. Tracisz płynność mimo wysokiego FPS.", d.name),
            "Otwórz ustawienia ekranu Windows → Zaawansowane ustawienia wyświetlacza i wybierz maksymalną częstotliwość odświeżania.",
            Some(("Otwórz ustawienia ekranu", "display-settings")),
        );
    } else if let Some(d) = displays.iter().find(|d| d.is_primary).or(displays.first()) {
        let hz = d.current_hz;
        r.add(
            ("display-refresh-ok", "ok", "display"),
            format!("Odświeżanie monitora optymalne ({hz} Hz)"),
            format!("Ekran {} ({}×{}) pracuje z pełnym odświeżaniem {hz} Hz.", d.name, d.width, d.height),
            NOTHING,
            None,
        );
    }

    if snap.vbs {
        r.add(
            ("vbs-hvci-active", "warning", "security"),
            "Aktywna izolacja rdzenia VBS / HVCI",
            "Zabezpieczenie oparte na wirtualizacji (VBS/Memory Integrity) jest uruchomione. W grach zależnych od procesora może kosztować kilka procent FPS.",
            "Jeśli grasz kompetytywnie i nie wymagasz izolacji rdzenia, rozważ sprawdzenie ustawień „Izolacja rdzenia” w Zabezpieczeniach Windows (uwaga: niektóre systemy korporacyjne wymagają VBS).",
            Some(("Sprawdź BIOS / Zabezpieczenia", "system:bios")),
        );
    } else {
        r.add(
            ("vbs-hvci-off", "ok", "security"),
            "Brak narzutu wirtualizacji VBS/HVCI",
            "VBS/HVCI nie obciąża dodatkowo procesora podczas rozgrywki.",
            "Optymalne ustawienie dla maksymalnych FPS.",
            None,
        );
    }

    if snap.game_mode == Some(0.0) {
        r.tweaks.push("game-mode");
        r.add(
            ("game-mode-off", "warning", "system"),
            "Tryb gry Windows (Game Mode) jest wyłączony",
            "Windows może w trakcie gry instalować aktualizacje i uruchamiać zadania w tle.",
            "Włącz Tryb gry Windows w zakładce Optymalizacje.",
            Some(("Włącz Tryb gry", "tweak:game-mode")),
        );
    }
    if snap.dvr {
        r.tweaks.push("disable-game-dvr");
        r.add(
            ("game-dvr-on", "warning", "gpu"),
            "Nagrywanie w tle Game DVR jest aktywne",
            "Jeśli Xbox Game Bar nagrywa rozgrywkę w tle, zajmuje enkoder i część mocy karty graficznej.",
            "Wyłącz Game DVR, jeśli nie korzystasz z nagrywania w tle.",
            Some(("Wyłącz Game DVR", "tweak:disable-game-dvr")),
        );
    }
    if !snap.hags {
        r.tweaks.push("hardware-gpu-scheduling");
        r.add(
            ("hags-off", "info", "gpu"),
            "Planowanie GPU (HAGS) nie jest włączone",
            "Hardware-Accelerated GPU Scheduling przenosi kolejkowanie klatek z CPU na GPU i jest wymagane m.in. przez DLSS Frame Generation.",
            "Włącz HAGS (wymaga ponownego uruchomienia komputera).",
            Some(("Włącz HAGS", "tweak:hardware-gpu-scheduling")),
        );
    }

    if let Some(d) = telemetry::system_drive(&drives).filter(|d| d.total_bytes > 0) {
        let free = (d.free_bytes as f64 / d.total_bytes as f64 * 100.0).round() as u32;
        let (gb, letter) = (format!("{:.1}", d.free_bytes as f64 / GB), &d.letter);
        match free {
            0..10 => r.add(
                ("disk-c-critical", "critical", "disk"),
                format!("Krytycznie mało miejsca na dysku {letter} ({free}% — {gb} GB)"),
                "Dyski SSD/NVMe tracą prędkość zapisu i powodują zacięcia w grach, gdy mają poniżej 10–15% wolnej przestrzeni.",
                "Uruchom czyszczenie plików tymczasowych i cache shaderów w zakładce Dysk.",
                Some(("Wyczyść dysk", "nav:disk")),
            ),
            10..15 => r.add(
                ("disk-c-warning", "warning", "disk"),
                format!("Niski poziom wolnego miejsca na {letter} ({free}% — {gb} GB)"),
                "Zaleca się utrzymywanie minimum 15% wolnej przestrzeni na dysku systemowym dla pliku stronicowania i bufora SSD.",
                "Oczyść zbędne pliki oraz stare shadery w module Dysk.",
                Some(("Przejdź do Dysku", "nav:disk")),
            ),
            _ => r.add(
                ("disk-c-ok", "ok", "disk"),
                format!("Dysk systemowy {letter} w dobrej kondycji ({gb} GB wolne)"),
                format!("Dostępne {free}% wolnej przestrzeni ({}).", d.drive_type),
                NOTHING,
                None,
            ),
        }
    }

    let ram_gb = (process::memory().0 as f64 / GB).round() as u64;
    let configured = snap.ram_configured.or(snap.ram_speed);
    let slow = |c: &f64| snap.ram_speed.is_some_and(|s| *c < s - 200.0) || [2133.0, 2400.0].contains(c);
    if ram_gb < 12 {
        r.tweaks.push("disable-background-apps");
        r.add(
            ("ram-low", "warning", "ram"),
            format!("Mała pojemność pamięci RAM ({ram_gb} GB)"),
            "Nowoczesne gry (Warzone, Rust, Fortnite, FiveM) często przekraczają 10–14 GB użycia pamięci.",
            "Ogranicz aplikacje w tle, wyłącz zbędny autostart i używaj 1-Klik Czyszczenia RAM przed grą.",
            Some(("Zarządzaj RAM", "nav:system")),
        );
    } else if let Some(c) = configured.filter(slow) {
        r.add(
            ("ram-xmp-warning", "warning", "ram"),
            format!("Pamięć RAM działa z bazowym taktowaniem ({c} MT/s)"),
            "Prawdopodobnie profil XMP / EXPO / DOCP w BIOS nie jest włączony, co mocno ogranicza FPS w grach procesorowych (CS2, Valorant).",
            "Wejdź do BIOS/UEFI i aktywuj profil XMP lub AMD EXPO dla pamięci RAM.",
            Some(("Zobacz szczegóły BIOS", "system:bios")),
        );
    } else {
        let single = snap.sticks == 1;
        let sticks = if snap.sticks == 0 { "wykryte".to_string() } else { snap.sticks.to_string() };
        r.add(
            ("ram-ok", "ok", "ram"),
            format!("Pamięć RAM: {ram_gb} GB{}", configured.map_or(String::new(), |c| format!(" @ {c} MT/s"))),
            if single {
                "Wykryto pojedynczą kość RAM (Single Channel) — druga kość zwiększyłaby przepustowość.".to_string()
            } else {
                format!("Pojemność i konfiguracja ({sticks} moduły) są odpowiednie dla gier.")
            },
            if single { "Rozważ rozbudowę do Dual Channel." } else { NOTHING },
            None,
        );
    }

    let plan = |parts: &[&str]| parts.iter().any(|p| snap.plan.contains(p));
    let ultimate = Some(("Włącz Najwyższą wydajność", "tweak:ultimate-power-plan"));
    if plan(&["a1841308-3541-4fab-bc81-f71556f20b4a"]) {
        r.tweaks.push("ultimate-power-plan");
        r.add(
            ("power-saver-active", "critical", "cpu"),
            "Aktywny plan „Oszczędzanie energii” ogranicza procesor!",
            "System agresywnie obniża taktowanie CPU i parkuje rdzenie, powodując dotkliwe spadki FPS i zacięcia.",
            "Przełącz plan zasilania na „Najwyższa wydajność” w FPSMAX.",
            ultimate,
        );
    } else if plan(&[
        "e9a42b02-d5df-448d-aa00-03f14749eb61", "8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c", "ultimate", "najwyższa", "high performance",
        "wysoka wydajność",
    ]) {
        r.add(
            ("power-optimal", "ok", "cpu"),
            "Wydajny plan zasilania aktywny",
            "Procesor ma pełny dostęp do wysokich stanów zegara podczas gry.",
            "Optymalne ustawienie.",
            None,
        );
    } else {
        r.add(
            ("power-balanced", "ok", "cpu"),
            "Plan zasilania: Zrównoważony",
            "To dobry wybór dla większości nowych procesorów, a dla Ryzenów X3D wręcz zalecany. Na starszych plan Najwyższa wydajność może wyrównać klatki.",
            "Możesz porównać oba plany testem w zakładce Płynność.",
            ultimate,
        );
    }

    match snap.startup {
        n @ 13.. => r.add(
            ("startup-clutter-high", "warning", "system"),
            format!("Dużo aplikacji w autostarcie ({n} wpisów)"),
            "Nadmierna liczba programów uruchamianych z Windows wydłuża start systemu i zabiera RAM w tle.",
            "Wyłącz niepotrzebne launchery i komunikatory w zakładce System → Autostart.",
            Some(("Zarządzaj autostartem", "nav:system")),
        ),
        n @ 8.. => r.add(
            ("startup-clutter-medium", "info", "system"),
            format!("Umiarkowana liczba programów w autostarcie ({n})"),
            "Warto okresowo przejrzeć listę programów startowych i wyłączyć rzadko używane.",
            "Sprawdź zakładkę Autostart w module System.",
            None,
        ),
        _ => {}
    }

    match ping {
        Some(ms @ 71..) => {
            r.network.push("disable-nic-power-saving");
            r.add(
                ("network-high-ping", "warning", "network"),
                format!("Podwyższone opóźnienie sieci ({ms} ms do 1.1.1.1)"),
                "Wysoki bazowy ping może wskazywać na połączenie Wi-Fi, oszczędzanie energii karty sieciowej lub niekorzystną trasę u operatora.",
                "Podłącz komputer kablem i sprawdź, czy inne urządzenia nie zajmują łącza. DNS nie zmienia pingu w grze.",
                Some(("Optymalizuj sieć", "nav:network")),
            );
        }
        Some(ms) => r.add(
            ("network-ok", "ok", "network"),
            format!("Niskie opóźnienie bazowe ({ms} ms)"),
            "Łącze ma stabilny czas odpowiedzi do serwerów Cloudflare (1.1.1.1).",
            NOTHING,
            None,
        ),
        None => {}
    }

    let hiber = snap.hiberfil as f64 / GB;
    if !snap.laptop && hiber >= 3.0 {
        r.tweaks.push("disable-hibernation");
        r.add(
            ("hibernation-desktop-space", "warning", "disk"),
            format!("Hibernacja zajmuje {hiber:.1} GB na dysku"),
            format!("Na komputerze stacjonarnym ukryty plik C:\\hiberfil.sys niepotrzebnie rezerwuje {hiber:.1} GB przestrzeni dyskowej i zwiększa zapisy na SSD."),
            "Wyłącz hibernację jednym kliknięciem w zakładce Dysk lub Optymalizacje (w pełni odwracalne).",
            Some(("Zwolnij miejsce (Dysk)", "storage:disable-hibernation")),
        );
    }

    if snap.msi == Some(false) {
        r.add(
            ("gpu-msi-mode-off", "info", "gpu"),
            "Tryb MSI karty graficznej wyłączony",
            "Karta graficzna nie ma włączonego nowoczesnego trybu przerwań MSI (MSISupported=1), co na starszych sterownikach może zwiększać opóźnienia.",
            "Włącz „Tryb MSI dla GPU” w zakładce Gry i FPS → Optymalizacje (wymaga restartu).",
            Some(("Włącz Tryb MSI", "gaming:gpu-msi-mode")),
        );
    }

    if !snap.copilot_off || !snap.recall_off {
        r.tweaks.extend([(snap.copilot_off, "disable-windows-copilot"), (snap.recall_off, "disable-windows-recall")].iter().filter(|t| !t.0).map(|t| t.1));
        r.add(
            ("windows-ai-bloat-active", "info", "cpu"),
            "Aktywne funkcje AI Windows (Copilot / Recall)",
            "Polityki wyłączające Windows Copilot i Recall nie są jeszcze aktywne — funkcje AI mogą działać w tle i zajmować pamięć RAM oraz dysk.",
            "Wyłącz funkcje Windows AI w kategorii „Windows AI” w zakładce Gry i FPS (100% odwracalne).",
            Some(("Wyłącz AI w tle", "gaming:disable-windows-copilot")),
        );
    }
    r.tweaks.push("disable-delivery-optimization");

    let (critical, warnings, infos) = (r.count("critical"), r.count("warning"), r.count("info"));
    json!({
        "score": (100 - 18 * critical as i32 - 8 * warnings as i32 - 2 * infos as i32).clamp(15, 100),
        "hardwareTier": tier(ram_gb, telemetry::cores(), &gpus),
        "summary": summary(critical, warnings),
        "findings": r.findings, "recommendedTweakIds": r.tweaks, "recommendedNetworkTweakIds": r.network,
        "auditedAt": now_iso(),
    })
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn polish_numbers() {
        let areas = |n| plural(n, "obszar", "obszary", "obszarów");
        assert_eq!([1, 2, 5, 12, 22, 25].map(areas), ["1 obszar", "2 obszary", "5 obszarów", "12 obszarów", "22 obszary", "25 obszarów"]);
        assert!(summary(1, 2).contains("1 krytyczne wąskie gardło oraz 2 ostrzeżenia"));
    }

    #[test]
    fn hardware_tiers() {
        let card = |name: &str, gb: u64| [gpu::Gpu { name: name.into(), vendor: "NVIDIA", vram_total_mb: gb * 1024, ..Default::default() }];
        assert_eq!(tier(16, 8, &card("GeForce RTX 4090", 24)), "enthusiast");
        assert_eq!(tier(16, 8, &card("GeForce RTX 3070", 8)), "high-end");
        assert_eq!(tier(16, 8, &card("GeForce GTX 1060", 6)), "midrange");
        assert_eq!(tier(8, 4, &[]), "budget");
    }
}
