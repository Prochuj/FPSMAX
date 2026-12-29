//! Windows and gaming tweaks: what is on, and switching it with a backup of the previous state.
use crate::catalog::{CATALOG, Tweak};
use crate::os::{self, key, reg_value};
use crate::util::{Action, Cache, Lock, data_dir, now_iso, num, read_json, text, write_json};
use crate::{admin, backup, bios, booster, network, telemetry};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

/// One tweak with its present state, also used for the network tweaks.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct State {
    #[serde(flatten)]
    pub tweak: Tweak,
    pub enabled: bool,
    pub supported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_changed: Option<String>,
}

#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    pub id: String,
    pub enabled: bool,
    pub success: bool,
    pub message: String,
    pub requires_admin: bool,
    pub requires_reboot: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_id: Option<String>,
}

impl From<Applied> for Action {
    fn from(a: Applied) -> Action {
        Action { requires_admin: a.requires_admin, requires_reboot: a.requires_reboot, ..Action::new(a.success, a.message) }
    }
}

const BALANCED: &str = "381b4222-f694-41f0-9685-ff5bb260df2e";
const HIGH: &str = "8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c";
const ULTIMATE: &str = "e9a42b02-d5df-448d-aa00-03f14749eb61";
const POWER_SAVER: &str = "a1841308-3541-4fab-bc81-f71556f20b4a";

/// (subgroup, setting)
const CPU_MIN_CORES: (&str, &str) = ("54533251-82be-4824-96c1-47b60b740d00", "0cc5b647-c1df-4637-891a-dec35c318583");
const USB_SUSPEND: (&str, &str) = ("2a737441-1930-4402-8d77-b2bebba308a3", "48e6b7a6-50f5-4782-a5d4-53bb8f07e226");
const PCIE_ASPM: (&str, &str) = ("501a4d13-42af-4429-9fd1-a8218c268e20", "ee12f906-d277-404b-b6da-e5fa1a576df5");

const XBOX_SERVICES: [&str; 4] = ["XblAuthManager", "XblGameSave", "XboxNetApiSvc", "XboxGipSvc"];
const AI_SERVICE: &str = "WSAIFabricSvc";
const SERVICES: &str = r"HKLM\SYSTEM\CurrentControlSet\Services";
const CLASSIC_MENU: &str = r"HKCU\Software\Classes\CLSID\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}";
const CLASSIC_MENU_SERVER: &str = r"HKCU\Software\Classes\CLSID\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}\InprocServer32";
const DISPLAY_CLASS: &str = r"HKLM\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}";

macro_rules! cv {
    ($p:literal) => { concat!(r"HKCU\Software\Microsoft\Windows\CurrentVersion\", $p) };
}
macro_rules! cv_all {
    ($p:literal) => { concat!(r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\", $p) };
}
macro_rules! control {
    ($p:literal) => { concat!(r"HKLM\SYSTEM\CurrentControlSet\Control\", $p) };
}
macro_rules! policy {
    ($p:literal) => { concat!(r"HKLM\SOFTWARE\Policies\Microsoft\", $p) };
}
macro_rules! user_policy {
    ($p:literal) => { concat!(r"HKCU\SOFTWARE\Policies\Microsoft\", $p) };
}
macro_rules! panel {
    ($p:literal) => { concat!(r"HKCU\Control Panel\", $p) };
}

const GAME_BAR: &str = r"HKCU\Software\Microsoft\GameBar";
const GAME_STORE: &str = r"HKCU\System\GameConfigStore";
const MM: &str = r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Multimedia\SystemProfile";
const MM_GAMES: &str = r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Multimedia\SystemProfile\Tasks\Games";
const DWM: &str = r"HKLM\SOFTWARE\Microsoft\Windows\Dwm";
const FOLDERS: &str = r"HKCU\Software\Classes\Local Settings\Software\Microsoft\Windows\Shell\Bags\AllFolders\Shell";
const NOTEPAD: &str = r"HKLM\SOFTWARE\Policies\WindowsNotepad";
const NV_TWEAK: &str = r"HKLM\SYSTEM\CurrentControlSet\Services\nvlddmkm\Global\NVTweak";
const NV_FTS: &str = r"HKLM\SOFTWARE\NVIDIA Corporation\Global\FTS";

/// Off state that means "remove the value".
const GONE: V = V::Gone;
#[derive(Clone, Copy)]
enum V {
    D(u32),
    S(&'static str),
    Gone,
}
use V::{D, S};

type Spec = (&'static str, &'static str, V, V);

/// (tweak, [(key, value name, on, off)])
const REGISTRY: &[(&str, &[Spec])] = &[
    ("game-mode", &[(GAME_BAR, "AutoGameModeEnabled", D(1), D(0)), (GAME_BAR, "AllowAutoGameMode", D(1), D(0))]),
    ("disable-game-dvr", &[(GAME_STORE, "GameDVR_Enabled", D(0), D(1)), (cv!("GameDVR"), "AppCaptureEnabled", D(0), D(1))]),
    ("hardware-gpu-scheduling", &[(control!("GraphicsDrivers"), "HwSchMode", D(2), D(1))]),
    ("mmcss-gaming-priority", &[
        (MM, "SystemResponsiveness", D(10), D(20)),
        (MM, "NetworkThrottlingIndex", D(u32::MAX), D(10)),
        (MM_GAMES, "GPU Priority", D(8), D(2)),
        (MM_GAMES, "Priority", D(6), D(2)),
        (MM_GAMES, "Scheduling Category", S("High"), S("Medium")),
        (MM_GAMES, "SFIO Priority", S("High"), S("Normal")),
    ]),
    ("disable-windows-copilot", &[
        (user_policy!(r"Windows\WindowsCopilot"), "TurnOffWindowsCopilot", D(1), D(0)),
        (policy!(r"Windows\WindowsCopilot"), "TurnOffWindowsCopilot", D(1), D(0)),
        (cv!(r"Explorer\Advanced"), "ShowCopilotButton", D(0), D(1)),
        (user_policy!(r"Windows\WindowsAI"), "DisableClickToDo", D(1), D(0)),
        (policy!(r"Windows\WindowsAI"), "DisableClickToDo", D(1), D(0)),
    ]),
    ("disable-windows-recall", &[
        (policy!(r"Windows\WindowsAI"), "AllowRecallEnablement", D(0), D(1)),
        (user_policy!(r"Windows\WindowsAI"), "DisableAIDataAnalysis", D(1), D(0)),
        (policy!(r"Windows\WindowsAI"), "DisableAIDataAnalysis", D(1), D(0)),
    ]),
    ("disable-bing-widgets", &[
        (user_policy!(r"Windows\Explorer"), "DisableSearchBoxSuggestions", D(1), D(0)),
        (cv!("Search"), "BingSearchEnabled", D(0), D(1)),
        (policy!("Dsh"), "AllowNewsAndInterests", D(0), D(1)),
        (cv!(r"Explorer\Advanced"), "TaskbarDa", D(0), D(1)),
    ]),
    ("disable-apps-ai", &[
        (policy!("Edge"), "HubsSidebarEnabled", D(0), D(1)),
        (policy!("Edge"), "CopilotPageContext", D(0), D(1)),
        (policy!("Edge"), "NewTabPageBingChatEnabled", D(0), D(1)),
        (policy!("Edge"), "GenAILocalFoundationalModelSettings", D(1), D(0)),
        (cv_all!(r"Policies\Paint"), "DisableCocreator", D(1), D(0)),
        (cv_all!(r"Policies\Paint"), "DisableGenerativeFill", D(1), D(0)),
        (cv_all!(r"Policies\Paint"), "DisableImageCreator", D(1), D(0)),
        (NOTEPAD, "DisableAIFeatures", D(1), D(0)),
    ]),
    ("disable-power-throttling", &[(control!(r"Power\PowerThrottling"), "PowerThrottlingOff", D(1), D(0))]),
    ("win32-priority-separation", &[(control!("PriorityControl"), "Win32PrioritySeparation", D(38), D(2))]),
    ("disable-mpo", &[(DWM, "OverlayTestMode", D(5), GONE)]),
    ("disable-sticky-keys", &[
        (panel!(r"Accessibility\StickyKeys"), "Flags", S("506"), S("510")),
        (panel!(r"Accessibility\Keyboard Response"), "Flags", S("122"), S("126")),
        (panel!(r"Accessibility\ToggleKeys"), "Flags", S("58"), S("62")),
    ]),
    ("optimize-keyboard-latency", &[
        (panel!("Keyboard"), "KeyboardDelay", S("0"), S("1")),
        (panel!("Keyboard"), "KeyboardSpeed", S("31"), S("31")),
    ]),
    ("wu-security-only", &[
        (policy!(r"Windows\WindowsUpdate"), "DeferFeatureUpdates", D(1), GONE),
        (policy!(r"Windows\WindowsUpdate"), "DeferFeatureUpdatesPeriodInDays", D(365), GONE),
        (policy!(r"Windows\WindowsUpdate"), "DeferQualityUpdates", D(1), GONE),
        (policy!(r"Windows\WindowsUpdate"), "DeferQualityUpdatesPeriodInDays", D(4), GONE),
        (policy!(r"Windows\WindowsUpdate\AU"), "AUOptions", D(3), GONE),
    ]),
    ("wu-exclude-drivers", &[
        (policy!(r"Windows\WindowsUpdate"), "ExcludeWUDriversInQualityUpdate", D(1), D(0)),
        (cv_all!("Device Metadata"), "PreventDeviceMetadataFromNetwork", D(1), D(0)),
    ]),
    ("show-file-extensions", &[(cv!(r"Explorer\Advanced"), "HideFileExt", D(0), D(1))]),
    ("show-hidden-files", &[(cv!(r"Explorer\Advanced"), "Hidden", D(1), D(2))]),
    ("disable-explorer-startup-delay", &[(cv!(r"Explorer\Serialize"), "StartupDelayInMSec", D(0), GONE)]),
    ("disable-explorer-folder-discovery", &[(FOLDERS, "FolderType", S("NotSpecified"), GONE)]),
    ("reduce-menu-show-delay", &[(panel!("Desktop"), "MenuShowDelay", S("20"), S("400"))]),
    ("enable-long-paths", &[(control!("FileSystem"), "LongPathsEnabled", D(1), D(0))]),
    ("disable-mouse-acceleration", &[
        (panel!("Mouse"), "MouseSpeed", S("0"), S("1")),
        (panel!("Mouse"), "MouseThreshold1", S("0"), S("6")),
        (panel!("Mouse"), "MouseThreshold2", S("0"), S("10")),
    ]),
    ("disable-fullscreen-optimizations", &[
        (GAME_STORE, "GameDVR_FSEBehaviorMode", D(2), D(0)),
        (GAME_STORE, "GameDVR_HonorUserFSEBehaviorMode", D(1), D(0)),
        (GAME_STORE, "GameDVR_DXGIHonorFSEWindowsCompatible", D(1), D(0)),
        (GAME_STORE, "GameDVR_FSEBehavior", D(2), D(0)),
    ]),
    ("disable-fast-startup", &[(control!(r"Session Manager\Power"), "HiberbootEnabled", D(0), D(1))]),
    ("kernel-timer-resolution", &[(control!(r"Session Manager\kernel"), "GlobalTimerResolutionRequests", D(1), D(0))]),
    ("disable-background-apps", &[
        (cv!("BackgroundAccessApplications"), "GlobalUserDisabled", D(1), D(0)),
        (cv!("Search"), "BackgroundAppGlobalToggle", D(0), D(1)),
    ]),
    ("win11-classic-context-menu", &[(CLASSIC_MENU_SERVER, "", S(""), GONE)]),
    ("win11-taskbar-end-task", &[(cv!(r"Explorer\Advanced\TaskbarDeveloperSettings"), "TaskbarEndTask", D(1), D(0))]),
    ("reduce-visual-effects", &[
        (cv!(r"Themes\Personalize"), "EnableTransparency", D(0), D(1)),
        (cv!(r"Explorer\VisualEffects"), "VisualFXSetting", D(3), D(0)),
        (panel!(r"Desktop\WindowMetrics"), "MinAnimate", S("0"), S("1")),
        (r"HKCU\Software\Microsoft\Windows\DWM", "EnableAeroPeek", D(0), D(1)),
    ]),
    ("disable-telemetry", &[
        (policy!(r"Windows\DataCollection"), "AllowTelemetry", D(0), D(1)),
        (cv_all!(r"Policies\DataCollection"), "AllowTelemetry", D(0), D(1)),
        (cv!(r"Diagnostics\DiagTrack"), "ShowedToastAtLevel", D(1), D(1)),
    ]),
    ("disable-advertising-id", &[
        (cv!("AdvertisingInfo"), "Enabled", D(0), D(1)),
        (cv!("ContentDeliveryManager"), "SubscribedContent-338388Enabled", D(0), D(1)),
        (cv!("ContentDeliveryManager"), "SubscribedContent-338389Enabled", D(0), D(1)),
        (cv!("ContentDeliveryManager"), "SystemPaneSuggestionsEnabled", D(0), D(1)),
        (cv!("ContentDeliveryManager"), "SoftLandingEnabled", D(0), D(1)),
    ]),
    ("disable-delivery-optimization", &[
        (policy!(r"Windows\DeliveryOptimization"), "DODownloadMode", D(0), D(1)),
        (cv_all!(r"DeliveryOptimization\Config"), "DODownloadMode", D(0), D(1)),
    ]),
    ("defer-windows-update-reboots", &[
        (policy!(r"Windows\WindowsUpdate\AU"), "NoAutoRebootWithLoggedOnUsers", D(1), D(0)),
        (r"HKLM\SOFTWARE\Microsoft\WindowsUpdate\UX\Settings", "ActiveHoursStart", D(8), D(8)),
        (r"HKLM\SOFTWARE\Microsoft\WindowsUpdate\UX\Settings", "ActiveHoursEnd", D(2), D(17)),
    ]),
];

/// Not tweaks from the list, but one button that sets these.
const NVIDIA: &[Spec] = &[
    (NV_TWEAK, "DisplayPowerSaving", D(0), GONE),
    (NV_TWEAK, "PowerMizerEnable", D(1), GONE),
    (NV_TWEAK, "PowerMizerLevel", D(1), GONE),
    (NV_TWEAK, "PowerMizerLevelAC", D(1), GONE),
    (control!("GraphicsDrivers"), "HwSchMode", D(2), GONE),
    (control!("GraphicsDrivers"), "TdrDelay", D(10), GONE),
    (NV_FTS, "EnableRID44231", D(0), GONE),
    (NV_FTS, "EnableRID64640", D(0), GONE),
    (NV_FTS, "EnableRID66610", D(0), GONE),
];

/// These settings are cached by running programs until they are told to look again.
const USER_SETTINGS: [&str; 5] = [
    "disable-mouse-acceleration",
    "reduce-visual-effects",
    "disable-sticky-keys",
    "optimize-keyboard-latency",
    "reduce-menu-show-delay",
];

// --- Hardware the tweaks depend on ---

pub struct PciGpu {
    pub name: String,
    pub pnp_id: String,
    /// None when Windows keeps no settings for this device.
    pub msi: Option<bool>,
}

fn msi_key(pnp_id: &str) -> String {
    format!(r"HKLM\SYSTEM\CurrentControlSet\Enum\{pnp_id}\Device Parameters\Interrupt Management\MessageSignaledInterruptProperties")
}

pub fn pci_gpus() -> Result<Vec<PciGpu>, String> {
    let cards = os::wmi(os::CIMV2, "SELECT Name, PNPDeviceID FROM Win32_VideoController")?;
    let pci = |c: &Value| {
        let pnp_id = c["PNPDeviceID"].as_str().filter(|p| p.to_uppercase().starts_with(r"PCI\"))?.to_string();
        let settings = key(&msi_key(&pnp_id));
        let known = settings.is_some() || key(&format!(r"HKLM\SYSTEM\CurrentControlSet\Enum\{pnp_id}\Device Parameters")).is_some();
        let msi = known.then(|| settings.is_some_and(|k| k.num("MSISupported") == Some(1.0)));
        Some(PciGpu { name: text(&c["Name"]), pnp_id, msi })
    };
    Ok(cards.iter().filter_map(pci).collect())
}

/// (key, EnableULPS) of each AMD card.
fn amd_adapters() -> Vec<(String, Option<f64>)> {
    let Some(display) = os::key_with_children(DISPLAY_CLASS) else { return Vec::new() };
    let amd = |(name, v): (String, serde_json::Map<String, Value>)| {
        let maker = format!("{} {}", text(os::field(&v, "ProviderName")), text(os::field(&v, "DriverDesc")));
        let card = name.len() == 4 && name.bytes().all(|b| b.is_ascii_digit());
        (card && crate::util::has_any(&maker, &["AMD", "ATI", "Radeon"]))
            .then(|| (format!(r"{DISPLAY_CLASS}\{name}"), num(os::field(&v, "EnableULPS"))))
    };
    display.children.into_iter().filter_map(amd).collect()
}

fn memory_compression() -> Result<bool, String> {
    let out = os::wmi_call(r"root\Microsoft\Windows\PS_MMAgent", "PS_MMAgent", "Get")?;
    out["cmdletOutput"]["MemoryCompression"].as_bool().ok_or("PS_MMAgent nie podał stanu kompresji pamięci.".into())
}

pub fn set_memory_compression(on: bool) -> Result<(), String> {
    os::powershell(if on { "Enable-MMAgent -mc" } else { "Disable-MMAgent -mc" }, 10).map(|_| ())
}

fn telemetry_task_paths() -> Vec<&'static str> {
    CATALOG.telemetry_tasks_catalog.iter().map(|t| t.path.as_str()).collect()
}

// --- Present state ---

struct Live {
    on: HashMap<&'static str, bool>,
    amd: bool,
    pcie: bool,
}

fn live() -> Live {
    let (compression_off, gpus) = std::thread::scope(|s| {
        let compression = s.spawn(|| memory_compression().is_ok_and(|on| !on));
        let gpus = pci_gpus().unwrap_or_default();
        (compression.join().unwrap_or(false), gpus)
    });
    let amd = amd_adapters();
    let n = |key: &str, name: &str| num(&reg_value(key, name));
    let is = |key: &str, name: &str, want: u32| n(key, name) == Some(want as f64);
    let s = |key: &str, name: &str| text(&reg_value(key, name));
    let at_least = |v: Option<f64>, min: f64| v.is_some_and(|v| v >= min);

    let plan = os::power_active().unwrap_or_default();
    let plan_name = os::power_list().into_iter().find(|(g, _)| *g == plan).map_or(String::new(), |(_, n)| n);
    let fast_plan = plan == ULTIMATE || plan == HIGH
        || crate::util::has_any(&plan_name, &["Ultimate", "Najwyższa wydajność", "High performance", "Wysoka wydajność"]);
    let ac = |(sub, setting): (&str, &str)| os::power_read(sub, setting).0;

    let tasks = os::task_states(&telemetry_task_paths());
    let disabled = tasks.values().filter(|s| **s == "Disabled").count();
    let existing = disabled + tasks.values().filter(|s| ["Ready", "Running"].contains(s)).count();
    let hibernation_off = match n(control!("Power"), "HibernateEnabled") {
        Some(v) => v == 0.0,
        None => std::fs::metadata(r"C:\hiberfil.sys").is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound),
    };
    let xbox_off = XBOX_SERVICES.iter().filter(|x| is(&format!(r"{SERVICES}\{x}"), "Start", 4)).count();
    let update = policy!(r"Windows\WindowsUpdate");

    let on = HashMap::from([
        ("ultimate-power-plan", fast_plan),
        ("cpu-core-unparking", ac(CPU_MIN_CORES).is_some_and(|v| v >= 100)),
        ("disable-usb-selective-suspend", ac(USB_SUSPEND) == Some(0)),
        ("disable-pcie-aspm", ac(PCIE_ASPM) == Some(0)),
        ("disable-hibernation", hibernation_off),
        ("game-mode", n(GAME_BAR, "AutoGameModeEnabled").is_none_or(|v| v == 1.0)),
        ("disable-game-dvr", is(cv!("GameDVR"), "AppCaptureEnabled", 0) || is(GAME_STORE, "GameDVR_Enabled", 0)),
        ("hardware-gpu-scheduling", is(control!("GraphicsDrivers"), "HwSchMode", 2)),
        ("mmcss-gaming-priority", n(MM, "SystemResponsiveness").is_some_and(|v| v <= 10.0) && at_least(n(MM_GAMES, "Priority"), 6.0)),
        ("disable-power-throttling", is(control!(r"Power\PowerThrottling"), "PowerThrottlingOff", 1)),
        ("win32-priority-separation", is(control!("PriorityControl"), "Win32PrioritySeparation", 38)),
        ("disable-mpo", is(DWM, "OverlayTestMode", 5)),
        ("gpu-msi-mode", gpus.iter().any(|g| g.msi == Some(true))),
        ("disable-sticky-keys", s(panel!(r"Accessibility\StickyKeys"), "Flags") == "506"),
        ("optimize-keyboard-latency", s(panel!("Keyboard"), "KeyboardDelay") == "0" && s(panel!("Keyboard"), "KeyboardSpeed") == "31"),
        ("amd-disable-ulps", amd.iter().any(|(_, ulps)| *ulps == Some(0.0))),
        ("disable-mouse-acceleration", s(panel!("Mouse"), "MouseSpeed") == "0"),
        ("disable-fullscreen-optimizations", is(GAME_STORE, "GameDVR_FSEBehaviorMode", 2) && is(GAME_STORE, "GameDVR_HonorUserFSEBehaviorMode", 1)),
        ("kernel-timer-resolution", is(control!(r"Session Manager\kernel"), "GlobalTimerResolutionRequests", 1)),
        ("disable-xbox-services", xbox_off >= 2),
        ("disable-ram-compression", compression_off),
        ("disable-fast-startup", is(control!(r"Session Manager\Power"), "HiberbootEnabled", 0)),
        ("disable-background-apps", is(cv!("BackgroundAccessApplications"), "GlobalUserDisabled", 1)),
        ("disable-explorer-startup-delay", is(cv!(r"Explorer\Serialize"), "StartupDelayInMSec", 0)),
        ("enable-long-paths", is(control!("FileSystem"), "LongPathsEnabled", 1)),
        ("win11-classic-context-menu", key(CLASSIC_MENU_SERVER).is_some()),
        ("win11-taskbar-end-task", is(cv!(r"Explorer\Advanced\TaskbarDeveloperSettings"), "TaskbarEndTask", 1)),
        ("show-file-extensions", is(cv!(r"Explorer\Advanced"), "HideFileExt", 0)),
        ("show-hidden-files", is(cv!(r"Explorer\Advanced"), "Hidden", 1)),
        ("disable-explorer-folder-discovery", s(FOLDERS, "FolderType").eq_ignore_ascii_case("NotSpecified")),
        ("reduce-visual-effects", is(cv!(r"Themes\Personalize"), "EnableTransparency", 0) && s(panel!(r"Desktop\WindowMetrics"), "MinAnimate") == "0"),
        ("reduce-menu-show-delay", s(panel!("Desktop"), "MenuShowDelay").parse::<u32>().is_ok_and(|v| v <= 50)),
        ("disable-telemetry", is(policy!(r"Windows\DataCollection"), "AllowTelemetry", 0)),
        ("disable-advertising-id", is(cv!("AdvertisingInfo"), "Enabled", 0)),
        ("disable-telemetry-tasks", existing > 0 && disabled * 10 >= existing * 6),
        ("disable-delivery-optimization", is(policy!(r"Windows\DeliveryOptimization"), "DODownloadMode", 0) || is(cv_all!(r"DeliveryOptimization\Config"), "DODownloadMode", 0)),
        ("defer-windows-update-reboots", is(policy!(r"Windows\WindowsUpdate\AU"), "NoAutoRebootWithLoggedOnUsers", 1)),
        ("wu-security-only", is(update, "DeferFeatureUpdates", 1) && at_least(n(update, "DeferFeatureUpdatesPeriodInDays"), 180.0)),
        ("wu-exclude-drivers", is(update, "ExcludeWUDriversInQualityUpdate", 1)),
        ("disable-windows-copilot", is(policy!(r"Windows\WindowsCopilot"), "TurnOffWindowsCopilot", 1) || is(user_policy!(r"Windows\WindowsCopilot"), "TurnOffWindowsCopilot", 1)),
        ("disable-windows-recall", is(policy!(r"Windows\WindowsAI"), "AllowRecallEnablement", 0)),
        ("disable-apps-ai", is(policy!("Edge"), "HubsSidebarEnabled", 0) && is(cv_all!(r"Policies\Paint"), "DisableCocreator", 1) && is(NOTEPAD, "DisableAIFeatures", 1)),
        ("disable-bing-widgets", is(user_policy!(r"Windows\Explorer"), "DisableSearchBoxSuggestions", 1) && is(policy!("Dsh"), "AllowNewsAndInterests", 0)),
    ]);
    Live { on, amd: !amd.is_empty(), pcie: !gpus.is_empty() }
}

static ALL: Cache<Vec<State>> = Cache::new(Duration::from_secs(30));
static CHANGED: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

pub fn invalidate() {
    ALL.clear();
}

pub fn all() -> Vec<State> {
    ALL.get(|| {
        let live = live();
        let changed = CHANGED.l();
        let state = |tweak: &Tweak| State {
            enabled: live.on.get(tweak.id.as_str()) == Some(&true),
            supported: match tweak.id.as_str() {
                "win11-classic-context-menu" | "win11-taskbar-end-task" => admin::build() >= 22000,
                "amd-disable-ulps" => live.amd,
                "gpu-msi-mode" => live.pcie,
                _ => true,
            },
            last_changed: changed.iter().rfind(|(id, _)| *id == tweak.id).map(|(_, at)| at.clone()),
            tweak: tweak.clone(),
        };
        CATALOG.gaming_tweaks.iter().map(state).collect()
    })
}

// --- Changing ---

/// What a registry value holds now, in the form backups store it.
fn remember(key: &str, name: &str) -> Value {
    match os::reg_get(key, name) {
        Some((kind, value)) => json!({ "key": key, "name": name, "existed": true, "type": kind, "value": value }),
        // Without the value the key alone would still switch the old menu on
        None if key == CLASSIC_MENU_SERVER => json!({ "key": key, "name": name, "existed": false, "deleteKeyOnRestore": true }),
        None => json!({ "key": key, "name": name, "existed": false }),
    }
}

fn write(key: &str, name: &str, value: V) -> Result<(), String> {
    match value {
        D(v) => os::reg_set(key, name, "REG_DWORD", &v.to_string()),
        S(v) => os::reg_set(key, name, "REG_SZ", v),
        V::Gone => {
            // Already missing is fine
            let _ = os::reg_delete_value(key, name);
            Ok(())
        }
    }
}

fn save(tweak: &Tweak, on: bool, what: &str, extra: Value) -> Result<String, String> {
    let mut previous = json!({ "tweakId": tweak.id, "wasEnabled": !on });
    if let (Some(all), Value::Object(extra)) = (previous.as_object_mut(), extra) {
        all.extend(extra);
    }
    let description = format!("{what} przed {}: {}", if on { "włączeniem" } else { "wyłączeniem" }, tweak.name);
    backup::record("tweak", &tweak.id, &tweak.name, &description, previous)
}

fn change_registry(tweak: &Tweak, on: bool, specs: &[(String, &str, V)], services: Vec<Value>) -> Result<String, String> {
    let mut previous = json!({ "registryValues": specs.iter().map(|(k, n, _)| remember(k, n)).collect::<Vec<_>>() });
    if !services.is_empty() {
        previous["services"] = json!(services);
    }
    let id = save(tweak, on, "Stan", previous)?;
    for (key, name, value) in specs {
        write(key, name, *value)?;
    }
    Ok(id)
}

fn change_power(tweak: &Tweak, on: bool, (sub, setting): (&str, &str), ac: u32, dc: u32) -> Result<String, String> {
    let plan = os::power_active().ok_or("Nie udało się odczytać planu zasilania.")?;
    let (old_ac, old_dc) = os::power_read(sub, setting);
    let id = save(tweak, on, "Stan zasilania", json!({ "powerSettings": [{
        "schemeGuid": plan, "subgroupGuid": sub, "settingGuid": setting, "acValue": old_ac, "dcValue": old_dc,
    }]}))?;
    os::power_write(&plan, sub, setting, Some(ac), Some(dc))?;
    Ok(id)
}

/// `plan` is "ultimate", "balanced" or "power_saver".
fn set_power_plan(plan: &str, label: &str, target: &str) -> Result<Option<String>, String> {
    let id = match os::power_active() {
        Some(old) => {
            let description = format!("Poprzedni plan zasilania ({old})");
            Some(backup::record("tweak", target, label, &description, json!({ "powerPlanGuid": old }))?)
        }
        None => None,
    };
    match plan {
        "balanced" => os::power_activate(BALANCED)?,
        "power_saver" => os::power_activate(POWER_SAVER).or_else(|_| os::power_activate(BALANCED))?,
        _ => {
            let ready = os::power_list().into_iter().find(|(_, name)| crate::util::has_any(name, &["ultimate", "najwyższa wydajność"]));
            match ready {
                Some((guid, _)) => os::power_activate(&guid)?,
                // Windows hides the plan until it is copied; laptops with Modern Standby have neither
                None => os::power_duplicate(ULTIMATE)
                    .and_then(|g| os::power_activate(&g))
                    .or_else(|_| os::power_activate(HIGH))
                    .or_else(|_| os::power_duplicate(HIGH).and_then(|g| os::power_activate(&g)))?,
            }
        }
    }
    Ok(id)
}

fn service_backup(name: &str) -> Option<Value> {
    let s = os::services(&[name]).remove(name)?;
    let start = if s.start_type == "Unknown" { "Manual" } else { s.start_type };
    Some(json!({ "name": name, "startType": start, "wasRunning": s.status == "Running" }))
}

fn change_xbox_services(tweak: &Tweak, on: bool) -> Result<String, String> {
    let previous: Vec<Value> = XBOX_SERVICES.iter().filter_map(|s| service_backup(s)).collect();
    let id = save(tweak, on, "Stan usług Xbox", json!({ "services": previous }))?;
    for s in &previous {
        let name = s["name"].as_str().unwrap_or_default();
        os::service_set_start(name, if on { "Disabled" } else { "Manual" })?;
        if on && s["wasRunning"] == true {
            let _ = os::service_run(name, false);
        }
    }
    Ok(id)
}

fn change(tweak: &Tweak, on: bool) -> Result<Option<String>, String> {
    let both = |on_value: u32, off_value: u32| if on { on_value } else { off_value };
    let id = match tweak.id.as_str() {
        "ultimate-power-plan" => return set_power_plan(if on { "ultimate" } else { "balanced" }, &tweak.name, &tweak.id),
        "cpu-core-unparking" => change_power(tweak, on, CPU_MIN_CORES, both(100, 5), both(100, 5))?,
        "disable-usb-selective-suspend" => change_power(tweak, on, USB_SUSPEND, both(0, 1), both(0, 1))?,
        "disable-pcie-aspm" => change_power(tweak, on, PCIE_ASPM, both(0, 1), both(0, 2))?,
        "disable-xbox-services" => change_xbox_services(tweak, on)?,
        "disable-ram-compression" => {
            let now = memory_compression().unwrap_or(true);
            let id = save(tweak, on, "Stan kompresji RAM", json!({ "memoryCompression": now }))?;
            set_memory_compression(!on)?;
            id
        }
        "gpu-msi-mode" => {
            let gpus = pci_gpus()?;
            if gpus.is_empty() {
                return Err("Nie wykryto karty graficznej PCIe obsługującej tryb MSI.".into());
            }
            let specs: Vec<_> = gpus.iter().map(|g| (msi_key(&g.pnp_id), "MSISupported", D(on.into()))).collect();
            change_registry(tweak, on, &specs, vec![])?
        }
        "amd-disable-ulps" => {
            let specs: Vec<_> = amd_adapters().into_iter().map(|(key, _)| (key, "EnableULPS", D((!on).into()))).collect();
            if specs.is_empty() {
                return Err("Nie wykryto karty graficznej AMD Radeon. Ustawienie ULPS dotyczy wyłącznie układów AMD.".into());
            }
            change_registry(tweak, on, &specs, vec![])?
        }
        "disable-hibernation" => {
            let was_off = num(&reg_value(control!("Power"), "HibernateEnabled")) == Some(0.0);
            let id = save(tweak, on, "Stan hibernacji Windows", json!({ "wasEnabled": was_off }))?;
            os::run("powercfg.exe", &["/hibernate", if on { "off" } else { "on" }], 8)?;
            id
        }
        "disable-telemetry-tasks" => {
            let states = os::task_states(&telemetry_task_paths());
            let known: HashMap<_, _> = states.iter().filter(|(_, s)| ["Ready", "Running", "Disabled"].contains(s)).collect();
            let id = save(tweak, on, "Stan zadań telemetrii", json!({ "telemetryTaskStates": known }))?;
            // Windows protects some of these tasks: only a failure of all of them is an error
            let results: Vec<_> = known.keys().map(|path| os::task_enable(path, !on)).collect();
            if !results.iter().any(Result::is_ok) {
                results.into_iter().collect::<Result<(), _>>()?;
            }
            crate::startup::invalidate_tasks();
            id
        }
        id => {
            let (_, specs) = REGISTRY.iter().find(|(t, _)| *t == id).ok_or(format!("Brak handlera dla optymalizacji {id}"))?;
            let specs: Vec<_> = specs.iter().map(|(k, n, a, b)| (k.to_string(), *n, if on { *a } else { *b })).collect();
            let service = if id == "disable-apps-ai" { service_backup(AI_SERVICE) } else { None };
            let known = service.is_some();
            let backup_id = change_registry(tweak, on, &specs, service.into_iter().collect())?;
            match id {
                // Never "Disabled": Windows features outside these apps use the service too
                "disable-apps-ai" if on && known => {
                    let _ = os::service_set_start(AI_SERVICE, "Manual");
                }
                "win11-classic-context-menu" if !on => {
                    let _ = os::reg_delete_key(CLASSIC_MENU);
                }
                "kernel-timer-resolution" => {
                    let _ = booster::set_kernel_timer(on);
                }
                id if USER_SETTINGS.contains(&id) => os::refresh_user_settings(),
                _ => {}
            }
            backup_id
        }
    };
    Ok(Some(id))
}

pub fn set(id: &str, on: bool) -> Applied {
    let answer = |enabled, success, message| Applied { id: id.into(), enabled, success, message, ..Default::default() };
    let Some(tweak) = CATALOG.gaming_tweaks.iter().find(|t| t.id == id) else {
        return answer(on, false, format!("Nieznana optymalizacja: {id}."));
    };
    let name = &tweak.name;
    if tweak.requires_admin && !admin::is_admin() {
        backup::log("gaming", name, "warning", "Wymagane uprawnienia administratora.");
        let message = format!("Zmiana „{name}” wymaga uprawnień administratora. Kliknij „Uruchom jako Administrator”.");
        return Applied { requires_admin: true, ..answer(!on, false, message) };
    }
    let result = backup::guarded(&format!("tweak:{id}"), Duration::from_secs(15), || change(tweak, on));
    invalidate();
    match result {
        Ok(backup_id) => {
            if id == "gpu-msi-mode" {
                bios::invalidate();
            }
            let mut changed = CHANGED.l();
            changed.retain(|(t, _)| t != id);
            changed.push((id.into(), now_iso()));
            drop(changed);
            let done = if on { "Włączono" } else { "Wyłączono" };
            let copy = backup_id.as_ref().map_or(String::new(), |b| format!(" (kopia: {b})"));
            backup::log("gaming", &format!("{done}: {name}"), "success", &format!("Zastosowano pomyślnie{copy}."));
            let reboot = if tweak.requires_reboot && on { " Zmiana będzie w pełni aktywna po ponownym uruchomieniu komputera." } else { "" };
            Applied { requires_reboot: tweak.requires_reboot, backup_id, ..answer(on, true, format!("{done}: „{name}”.{reboot}")) }
        }
        Err(details) => {
            backup::log("gaming", &format!("Błąd: {name}"), "error", &details);
            answer(!on, false, format!("Nie udało się zmienić „{name}”: {details}"))
        }
    }
}

/// Turns on the given tweaks, or the recommended ones.
pub fn apply_recommended(ids: Option<Vec<String>>) -> Value {
    let ids = ids.filter(|i| !i.is_empty());
    let wanted = |t: &Tweak| ids.as_ref().map_or(t.recommended, |ids| ids.contains(&t.id));
    let (mut skipped, mut results) = (0, Vec::new());
    for t in all().into_iter().filter(|t| wanted(&t.tweak)) {
        if !t.supported || t.enabled {
            skipped += 1;
        } else {
            results.push(set(&t.tweak.id, true));
        }
    }
    let applied = results.iter().filter(|r| r.success).count();
    let failed = results.len() - applied;
    let message = if failed == 0 {
        format!("Zastosowano {applied} rekomendowanych optymalizacji (pominięto już aktywne: {skipped}).")
    } else {
        let hint = if results.iter().any(|r| r.requires_admin) { " (uruchom jako Administrator dla pełnego zestawu)" } else { "" };
        format!("Zastosowano {applied} optymalizacji, pominięto {skipped}, błędy: {failed}{hint}.")
    };
    let status = if failed == 0 { "success" } else if applied > 0 { "warning" } else { "error" };
    backup::log("gaming", "Zastosuj rekomendowane optymalizacje", status, &message);
    json!({ "applied": applied, "failed": failed, "skipped": skipped, "results": results, "message": message })
}

pub fn apply_nvidia_profile() -> Action {
    if !telemetry::gpus().iter().any(|g| g.vendor == "NVIDIA") {
        return Action::fail("Nie wykryto karty graficznej NVIDIA na tym komputerze. Profil NVIDIA jest przeznaczony dla układów GeForce/RTX.");
    }
    if !admin::is_admin() {
        return Action::admin("Zastosowanie profilu gamingowego NVIDIA wymaga uprawnień administratora. Kliknij „Uruchom jako Administrator”.");
    }
    let previous = json!({ "registryValues": NVIDIA.iter().map(|(k, n, ..)| remember(k, n)).collect::<Vec<_>>() });
    let description = "Kopia ustawień sterownika NVIDIA (PowerMizer, HAGS, telemetria)";
    let result = backup::record("tweak", "nvidia-gaming-profile", "Profil NVIDIA pod maksymalne FPS", description, previous)
        .and_then(|id| NVIDIA.iter().try_for_each(|(k, n, on, _)| write(k, n, *on)).map(|_| id));
    invalidate();
    match result {
        Ok(id) => {
            backup::log("gaming", "Profil NVIDIA Gaming", "success", &format!("Zastosowano profil NVIDIA (kopia: {id})."));
            Action::ok("Zastosowano profil NVIDIA pod maksymalne FPS (Preferuj maks. wydajność, HAGS, wyłączona telemetria NV). Kopia zapasowa została zapisana.").reboot()
        }
        Err(details) => {
            backup::log("gaming", "Błąd profilu NVIDIA Gaming", "error", &details);
            Action::fail("Nie udało się zastosować profilu NVIDIA.").details(details)
        }
    }
}

// --- Profiles ---

pub fn active_profile() -> String {
    let saved = read_json::<Value>(&data_dir().join("profile-state.json")).unwrap_or_default();
    let id = saved["activeProfile"].as_str().unwrap_or("");
    if CATALOG.profiles.iter().any(|p| p.id == id) { id.into() } else { "balanced".into() }
}

pub fn apply_profile(id: &str) -> Action {
    /// Turned off again by a profile that does not name them.
    const PROFILE_ONLY: [&str; 5] =
        ["ultimate-power-plan", "cpu-core-unparking", "disable-usb-selective-suspend", "disable-pcie-aspm", "reduce-visual-effects"];
    let Some(profile) = CATALOG.profiles.iter().find(|p| p.id == id) else {
        return Action::fail(format!("Nieznany profil: {id}."));
    };
    let is_admin = admin::is_admin();
    let current = all();
    if is_admin {
        let _ = set_power_plan(&profile.power_plan, &format!("Profil: {}", profile.name), &format!("profile:{id}"));
    }
    let (mut applied, mut skipped) = (0, 0);
    for t in current.iter().filter(|t| t.supported) {
        let wanted = profile.enabled_tweaks.contains(&t.tweak.id);
        if wanted == t.enabled || (!wanted && !PROFILE_ONLY.contains(&t.tweak.id.as_str())) {
            continue;
        }
        if t.tweak.requires_admin && !is_admin {
            skipped += 1;
        } else if set(&t.tweak.id, wanted).success {
            applied += 1;
        }
    }
    if is_admin {
        for t in network::tweaks().iter().filter(|t| !t.enabled && profile.enabled_network_tweaks.contains(&t.tweak.id)) {
            network::set_tweak(&t.tweak.id, true);
        }
    }
    let _ = write_json(&data_dir().join("profile-state.json"), &json!({ "activeProfile": id }));
    invalidate();
    let more = if skipped > 0 { format!("; {skipped} wymaga uruchomienia jako Administrator") } else { String::new() };
    let message = format!("Aktywowano profil „{}” (zastosowano {applied} zmian{more}).", profile.name);
    let status = if skipped > 0 { "warning" } else { "success" };
    backup::log("profile", &format!("Profil: {}", profile.name), status, &message);
    Action { requires_admin: skipped > 0, ..Action::ok(message) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::os::fake;

    #[test]
    fn every_tweak_of_the_catalog_has_a_state_and_a_switch() {
        let _turn = fake::turn();
        let live = live();
        for t in &CATALOG.gaming_tweaks {
            assert!(live.on.contains_key(t.id.as_str()), "{} has no state", t.id);
            if let Err(e) = change(t, true) {
                assert!(!e.contains("Brak handlera"), "{e}");
            }
        }
    }

    #[test]
    fn switching_on_is_seen_and_restoring_brings_back_the_old_values() {
        let _turn = fake::turn();
        os::reg_set(r"HKCU\Control Panel\Mouse", "MouseSpeed", "REG_SZ", "1").unwrap();
        for (id, _) in REGISTRY {
            let before = fake::STATE.lock().unwrap().registry.clone();
            let on = set(id, true);
            assert!(on.success, "{}", on.message);
            assert!(live().on[id], "{id} is not seen as on");
            assert!(backup::restore(&on.backup_id.unwrap()).success);
            assert_eq!(fake::STATE.lock().unwrap().registry, before, "{id}");
        }
    }

    #[test]
    fn undoing_the_removal_of_the_classic_menu_brings_it_back() {
        let _turn = fake::turn();
        let id = "win11-classic-context-menu";
        set(id, true);
        let off = set(id, false);
        assert!(!live().on[id]);
        assert!(backup::restore(&off.backup_id.unwrap()).success);
        assert!(live().on[id]);
    }

    #[test]
    fn a_failing_change_is_reported() {
        let _turn = fake::turn();
        fake::STATE.lock().unwrap().answer = |_| Err("boom".into());
        let res = set("game-mode", true);
        assert!(!res.success && !res.enabled && res.message.contains("boom"));
    }
}
