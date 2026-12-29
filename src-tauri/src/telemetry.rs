//! Live numbers for the dashboard and the overlay. Slow readings refresh in the background, so asking
//! never waits (except for a moment at the very first time).
use crate::util::{Lock, now_ms, reg_num, text};
use crate::{boost, disk, display, gpu, network, os, process};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{LazyLock, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::FILETIME;
use windows::Win32::System::Threading::GetSystemTimes;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Drive {
    pub letter: String,
    pub label: String,
    pub file_system: String,
    pub drive_type: String,
    pub used_bytes: u64,
    pub total_bytes: u64,
    pub free_bytes: u64,
    pub used_percent: u64,
}

struct Slow<T: 'static> {
    /// (value, when it goes stale)
    kept: Mutex<(T, Option<Instant>)>,
    busy: AtomicBool,
    ttl: Duration,
    read: fn() -> T,
}

impl<T: Clone + Send> Slow<T> {
    const fn new(empty: T, ttl_ms: u64, read: fn() -> T) -> Self {
        Slow { kept: Mutex::new((empty, None)), busy: AtomicBool::new(false), ttl: Duration::from_millis(ttl_ms), read }
    }
    fn get(&self) -> T {
        self.kept.l().0.clone()
    }
    fn refresh(&self) -> T {
        let new = (self.read)();
        *self.kept.l() = (new.clone(), Some(Instant::now() + self.ttl));
        new
    }
    fn refresh_if_stale(&'static self) -> Option<JoinHandle<()>> {
        let stale = self.kept.l().1.is_none_or(|t| t <= Instant::now());
        if !stale || self.busy.swap(true, SeqCst) {
            return None;
        }
        Some(std::thread::spawn(|| {
            let _ = std::panic::catch_unwind(|| self.refresh());
            self.busy.store(false, SeqCst);
        }))
    }
}

static DRIVES: Slow<Vec<Drive>> = Slow::new(Vec::new(), 30_000, read_drives);
static KINDS: Slow<Option<HashMap<char, String>>> = Slow::new(None, 3_600_000, || Some(disk::kinds()));
static PING: Slow<Option<u32>> = Slow::new(None, 10_000, read_ping);
static GPUS: Slow<Vec<gpu::Gpu>> = Slow::new(Vec::new(), 900, read_gpus);
static DISPLAYS: Slow<Vec<display::Display>> = Slow::new(Vec::new(), 600_000, display::list);
static NETWORK: Slow<Option<String>> = Slow::new(None, 15_000, read_network);

fn read_drives() -> Vec<Drive> {
    use windows::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW};
    use windows::core::HSTRING;
    const FIXED: u32 = 3;
    KINDS.refresh_if_stale();
    let kinds = KINDS.get().unwrap_or_default();
    let mask = unsafe { GetLogicalDrives() };
    let drive = |letter: char| unsafe {
        let root = HSTRING::from(format!("{letter}:\\"));
        if GetDriveTypeW(&root) != FIXED {
            return None;
        }
        let (mut free, mut total) = (0u64, 0u64);
        let (mut label, mut system) = ([0u16; 64], [0u16; 32]);
        let _ = GetDiskFreeSpaceExW(&root, None, Some(&mut total), Some(&mut free));
        let _ = GetVolumeInformationW(&root, Some(&mut label), None, None, None, Some(&mut system));
        let name = |b: &[u16], other: &str| {
            let s = String::from_utf16_lossy(&b[..b.iter().position(|c| *c == 0).unwrap_or(b.len())]);
            if s.is_empty() { other.to_string() } else { s }
        };
        let used = total.saturating_sub(free);
        Some(Drive {
            letter: format!("{letter}:"),
            label: name(&label, "Dysk lokalny"),
            file_system: name(&system, "NTFS"),
            drive_type: kinds.get(&letter).cloned().unwrap_or("SSD".into()),
            used_bytes: used,
            total_bytes: total,
            free_bytes: free,
            used_percent: if total > 0 { (used as f64 / total as f64 * 100.0).round() as u64 } else { 0 },
        })
    };
    ('A'..='Z').filter(|l| mask & (1 << (*l as u32 - 'A' as u32)) != 0).filter_map(drive).collect()
}

fn read_ping() -> Option<u32> {
    network::quick_ping([1, 1, 1, 1].into()).map(|ms| ms.round().max(1.0) as u32)
}

fn read_gpus() -> Vec<gpu::Gpu> {
    static SENSORS: Mutex<Option<gpu::Sensors>> = Mutex::new(None);
    SENSORS.l().get_or_insert_with(gpu::Sensors::open).read()
}

fn read_network() -> Option<String> {
    network::connections().into_iter().next().map(|a| a.name)
}

/// Load of the whole processor since the previous call.
fn cpu_percent() -> u32 {
    static LAST: Mutex<(u64, u64, u32)> = Mutex::new((0, 0, 0));
    let (mut idle, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default());
    if unsafe { GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)) }.is_err() {
        return 0;
    }
    let n = |t: FILETIME| (t.dwHighDateTime as u64) << 32 | t.dwLowDateTime as u64;
    let (idle, all) = (n(idle), n(kernel) + n(user)); // kernel time includes idle time
    let mut last = LAST.l();
    let (idle_diff, diff) = (idle.saturating_sub(last.0), all.saturating_sub(last.1));
    if diff > 0 {
        let percent = (diff.saturating_sub(idle_diff) as f64 / diff as f64 * 100.0).round() as u32;
        *last = (idle, all, percent);
    }
    last.2
}

/// (name, GHz)
pub static CPU: LazyLock<(String, f64)> = LazyLock::new(|| {
    const KEY: &str = r"HKLM\HARDWARE\DESCRIPTION\System\CentralProcessor\0";
    let name = text(&os::reg_value(KEY, "ProcessorNameString")).split_whitespace().collect::<Vec<_>>().join(" ");
    let ghz = (reg_num(KEY, "~MHz").unwrap_or(0.0) / 10.0).round() / 100.0;
    (if name.is_empty() { "Procesor".into() } else { name }, ghz)
});

pub fn cores() -> usize {
    std::thread::available_parallelism().map_or(1, |n| n.get())
}

pub fn gpus() -> Vec<gpu::Gpu> {
    let kept = GPUS.get();
    if kept.is_empty() { GPUS.refresh() } else { kept }
}

pub fn drives() -> Vec<Drive> {
    let kept = DRIVES.get();
    if kept.is_empty() { DRIVES.refresh() } else { kept }
}

/// Fresh readings for the audit.
pub fn fresh() -> (Vec<display::Display>, Vec<Drive>, Vec<gpu::Gpu>, Option<u32>) {
    if KINDS.get().is_none() {
        KINDS.refresh();
    }
    std::thread::scope(|s| {
        let ping = s.spawn(|| PING.refresh());
        let gpus = s.spawn(|| GPUS.refresh());
        (DISPLAYS.refresh(), DRIVES.refresh(), gpus.join().unwrap_or_default(), ping.join().ok().flatten())
    })
}

pub fn primary_gpu(gpus: &[gpu::Gpu]) -> String {
    let card = gpus.iter().find(|g| matches!(g.vendor, "NVIDIA" | "AMD")).or(gpus.first());
    card.map_or("Wykrywanie karty graficznej...".into(), |g| g.name.clone())
}

pub fn system_drive(drives: &[Drive]) -> Option<&Drive> {
    drives.iter().find(|d| d.letter == "C:").or(drives.first())
}

struct Load<'a> {
    cpu: u32,
    ram: u32,
    drives: &'a [Drive],
    gpus: &'a [gpu::Gpu],
    ping: Option<u32>,
    trap: bool,
    boost: bool,
}

fn health(l: &Load) -> i32 {
    // The first limit that is exceeded takes its points
    let over = |v: u32, steps: &[(u32, i32)]| steps.iter().find(|(limit, _)| v > *limit).map_or(0, |(_, points)| *points);
    let mut score = 100 - over(l.ram, &[(90, 20), (80, 12), (70, 5)]) - over(l.cpu, &[(90, 15), (75, 8)]);
    if let Some(d) = system_drive(l.drives) {
        score -= over(d.used_percent as u32, &[(90, 18), (85, 10), (80, 5)]);
    }
    score -= over(l.ping.unwrap_or(0), &[(100, 10), (60, 5)]);
    score -= if l.trap { 12 } else { 0 };
    score -= if l.gpus.iter().any(|g| g.temperature_c.is_some_and(|t| t >= 85)) { 8 } else { 0 };
    score += if l.boost { 5 } else { 0 };
    score.clamp(0, 100)
}

pub fn get() -> Value {
    static WARM: AtomicBool = AtomicBool::new(false);
    let started = [
        DRIVES.refresh_if_stale(),
        PING.refresh_if_stale(),
        GPUS.refresh_if_stale(),
        DISPLAYS.refresh_if_stale(),
        NETWORK.refresh_if_stale(),
    ];
    if !WARM.swap(true, SeqCst) {
        cpu_percent();
        let end = Instant::now() + Duration::from_millis(750);
        while Instant::now() < end && started.iter().flatten().any(|j| !j.is_finished()) {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    let (total, free) = process::memory();
    let used = total.saturating_sub(free);
    let ram = if total > 0 { (used as f64 / total as f64 * 100.0).round() as u32 } else { 0 };
    let (cpu, drives, gpus, displays, ping, boost) =
        (cpu_percent(), DRIVES.get(), GPUS.get(), DISPLAYS.get(), PING.get(), boost::active());
    let trap = displays.iter().any(|d| d.is_refresh_rate_trap);
    json!({
        "cpuPercent": cpu, "cpuName": CPU.0, "cpuCores": cores(), "cpuSpeedGhz": CPU.1, "cpuTempC": null,
        "ramUsedBytes": used, "ramTotalBytes": total, "ramPercent": ram,
        "gpuName": primary_gpu(&gpus),
        "healthScore": health(&Load { cpu, ram, drives: &drives, gpus: &gpus, ping, trap, boost }),
        "gpus": gpus, "displays": displays, "refreshRateTrapDetected": trap, "drives": drives,
        "uptimeSeconds": uptime(), "pingMs": ping,
        "networkName": NETWORK.get().unwrap_or("Brak połączenia".into()),
        "isBoostActive": boost, "timestamp": now_ms(),
    })
}

pub fn uptime() -> u64 {
    unsafe { windows::Win32::System::SystemInformation::GetTickCount64() / 1000 }
}

/// What the overlay shows.
pub struct Glance {
    pub cpu: u32,
    pub ram: u32,
    pub gpu: Option<gpu::Gpu>,
    pub ping: Option<u32>,
}

pub fn glance() -> Glance {
    GPUS.refresh_if_stale();
    PING.refresh_if_stale();
    let (total, free) = process::memory();
    let gpus = GPUS.get();
    let gpu = gpus.iter().find(|g| matches!(g.vendor, "NVIDIA" | "AMD")).or(gpus.first()).cloned();
    Glance { cpu: cpu_percent(), ram: (total.saturating_sub(free) * 100 / total.max(1)) as u32, gpu, ping: PING.get() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hot_full_computer_scores_low() {
        let mut calm = Load { cpu: 5, ram: 40, drives: &[], gpus: &[], ping: Some(12), trap: false, boost: false };
        assert_eq!(health(&calm), 100);
        (calm.ram, calm.ping, calm.trap) = (85, Some(70), true);
        assert_eq!(health(&calm), 100 - 12 - 5 - 12);
        let hot = [gpu::Gpu { temperature_c: Some(90), ..Default::default() }];
        let full = [Drive { letter: "C:".into(), label: "".into(), file_system: "".into(), drive_type: "".into(), used_bytes: 0, total_bytes: 0, free_bytes: 0, used_percent: 95 }];
        assert_eq!(health(&Load { cpu: 95, ram: 95, drives: &full, gpus: &hot, ping: None, trap: false, boost: true }), 100 - 15 - 20 - 18 - 8 + 5);
    }

    #[test]
    fn reads_this_computer() {
        let t = get();
        assert!(t["ramTotalBytes"].as_u64().unwrap() > 1 << 30);
        assert!(read_drives().iter().any(|d| d.letter == "C:" && d.total_bytes > d.free_bytes && d.free_bytes > 0));
    }
}
