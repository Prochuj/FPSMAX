use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::{Duration, Instant};
use windows::Wdk::Graphics::Direct3D::{D3DKMT_SCHEDULINGPRIORITYCLASS, D3DKMTSetProcessSchedulingPriorityClass};
use windows::Wdk::System::SystemInformation::{NtQuerySystemInformation, SystemProcessInformation};
use windows::Wdk::System::Threading::ProcessIoPriority;
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, LUID, NTSTATUS, STATUS_INFO_LENGTH_MISMATCH, WAIT_OBJECT_0};
use windows::Win32::Security::{
    AdjustTokenPrivileges, LUID_AND_ATTRIBUTES, LookupPrivilegeValueW, SE_INC_BASE_PRIORITY_NAME, SE_PRIVILEGE_ENABLED,
    SE_PROF_SINGLE_PROCESS_NAME, TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows::Win32::System::ProcessStatus::{EmptyWorkingSet, GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows::Win32::System::Threading::{
    ABOVE_NORMAL_PRIORITY_CLASS, BELOW_NORMAL_PRIORITY_CLASS, GetCurrentProcess, HIGH_PRIORITY_CLASS, IDLE_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS, OpenProcess,
    OpenProcessToken, PROCESS_ACCESS_RIGHTS, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_SET_INFORMATION, PROCESS_SET_LIMITED_INFORMATION, PROCESS_SET_QUOTA, PROCESS_SUSPEND_RESUME,
    PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, QueryFullProcessImageNameW, SetPriorityClass, SetProcessDefaultCpuSets,
    TerminateProcess, WaitForSingleObject,
};
use windows::Win32::System::WindowsProgramming::{SYSTEM_PROCESS_INFORMATION, SYSTEM_THREAD_INFORMATION};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GWL_EXSTYLE, GetForegroundWindow, GetWindowLongPtrW, GetWindowTextW, GetWindowThreadProcessId,
    IsWindowVisible, WS_EX_TOOLWINDOW,
};
use windows::core::{BOOL, PCWSTR, PWSTR, s, w};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Proc {
    pub name: String,
    pub pid: u32,
}

#[derive(Serialize)]
pub struct Window {
    pub name: String,
    pub pid: u32,
    pub title: String,
    pub foreground: bool,
}

struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn open(pid: u32, access: PROCESS_ACCESS_RIGHTS) -> Result<Handle, String> {
    if pid <= 4 {
        return Err("Proces systemowy".into());
    }
    unsafe { OpenProcess(access, false, pid) }.map(Handle).map_err(|e| e.message().to_string())
}

pub fn list() -> Vec<Proc> {
    let mut out = Vec::new();
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return out };
        let snap = Handle(snap);
        let mut e = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut more = Process32FirstW(snap.0, &mut e).is_ok();
        while more {
            if e.th32ProcessID > 0 {
                let end = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
                out.push(Proc { name: String::from_utf16_lossy(&e.szExeFile[..end]), pid: e.th32ProcessID });
            }
            more = Process32NextW(snap.0, &mut e).is_ok();
        }
    }
    out
}

/// One row of the process manager.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Detail {
    pub name: String,
    pub pid: u32,
    pub title: String,
    pub cpu_percent: f64,
    pub memory_bytes: u64,
    /// Everything the process read and wrote per second, cached files included.
    pub io_bytes_per_sec: u64,
    pub priority: &'static str,
    pub suspended: bool,
    pub path: String,
}

struct Raw {
    detail: Detail,
    /// Tells a process from a later one that got the same PID.
    created: i64,
    /// Kernel + user time in 100 ns units.
    busy: i64,
    /// Bytes read and written since the process started.
    io: i64,
}

struct Seen {
    created: i64,
    busy: i64,
    io: i64,
    path: String,
}

/// CPU use is a difference between two readings, so the last one is kept.
pub struct Sample {
    at: Instant,
    seen: HashMap<u32, Seen>,
}

const MIN_SAMPLE: Duration = Duration::from_millis(200);
const MAX_SAMPLE: Duration = Duration::from_secs(10);

fn priority_name(base: i32) -> &'static str {
    match base {
        ..=4 => "Idle",
        5..=7 => "BelowNormal",
        8 => "Normal",
        9..=12 => "AboveNormal",
        13..=15 => "High",
        _ => "RealTime",
    }
}

/// Everything except path and title comes from this single call, also for processes we may not open.
fn snapshot() -> Result<Vec<Raw>, String> {
    let mut buf = vec![0u64; 64 << 10];
    let mut len = 0u32;
    loop {
        let size = (buf.len() * 8) as u32;
        let status = unsafe { NtQuerySystemInformation(SystemProcessInformation, buf.as_mut_ptr().cast(), size, &mut len) };
        if status == STATUS_INFO_LENGTH_MISMATCH {
            // Processes may start between the calls, so leave some room
            buf = vec![0u64; len.max(size) as usize / 8 + (8 << 10)];
        } else if status.is_err() {
            return Err(format!("NtQuerySystemInformation {:#x}", status.0));
        } else {
            break;
        }
    }
    let (base, mut at, mut out) = (buf.as_ptr().cast::<u8>(), 0usize, Vec::new());
    loop {
        // SAFETY: the kernel filled `buf` with a chain of 8-byte aligned entries, each followed by its threads
        let (p, threads) = unsafe {
            let p = &*base.add(at).cast::<SYSTEM_PROCESS_INFORMATION>();
            let first = base.add(at + size_of::<SYSTEM_PROCESS_INFORMATION>()).cast::<SYSTEM_THREAD_INFORMATION>();
            (p, std::slice::from_raw_parts(first, p.NumberOfThreads as usize))
        };
        let pid = p.UniqueProcessId.0 as usize as u32;
        if pid > 0 {
            // Undocumented part of the structure: create, user and kernel time
            let time = |i: usize| i64::from_ne_bytes(p.Reserved1[i..i + 8].try_into().unwrap());
            let name = if p.ImageName.Buffer.is_null() {
                String::new()
            } else {
                let chars = p.ImageName.Length as usize / 2;
                String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(p.ImageName.Buffer.0, chars) })
            };
            out.push(Raw {
                detail: Detail {
                    name,
                    pid,
                    title: String::new(),
                    cpu_percent: 0.0,
                    memory_bytes: p.WorkingSetSize as u64,
                    io_bytes_per_sec: 0,
                    priority: priority_name(p.BasePriority),
                    // State 5 is Waiting, reason 5 is Suspended
                    suspended: !threads.is_empty() && threads.iter().all(|t| t.ThreadState == 5 && t.WaitReason == 5),
                    path: String::new(),
                },
                created: time(24),
                busy: time(32) + time(40),
                // Also undocumented: three operation counts, then bytes read, written and other
                io: p.Reserved7[3].saturating_add(p.Reserved7[4]),
            });
        }
        if p.NextEntryOffset == 0 {
            return Ok(out);
        }
        at += p.NextEntryOffset as usize;
    }
}

fn image_path(pid: u32) -> String {
    let Ok(h) = open(pid, PROCESS_QUERY_LIMITED_INFORMATION) else { return String::new() };
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(h.0, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len) };
    if ok.is_ok() { String::from_utf16_lossy(&buf[..len as usize]) } else { String::new() }
}

fn sample(mut raw: Vec<Raw>, last: Option<&Sample>) -> (Vec<Detail>, Sample) {
    let at = Instant::now();
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get()) as f64;
    let mut seen = HashMap::with_capacity(raw.len());
    for r in &mut raw {
        let known = last.and_then(|l| Some((l, l.seen.get(&r.detail.pid).filter(|k| k.created == r.created)?)));
        r.detail.path = match known {
            Some((l, k)) => {
                let seconds = (at - l.at).as_secs_f64().max(0.001);
                let spent = (r.busy - k.busy) as f64 / 1e7 / seconds;
                r.detail.io_bytes_per_sec = ((r.io - k.io).max(0) as f64 / seconds) as u64;
                r.detail.cpu_percent = (spent / threads * 1000.0).round().clamp(0.0, 1000.0) / 10.0;
                k.path.clone()
            }
            None => image_path(r.detail.pid),
        };
        seen.insert(r.detail.pid, Seen { created: r.created, busy: r.busy, io: r.io, path: r.detail.path.clone() });
    }
    (raw.into_iter().map(|r| r.detail).collect(), Sample { at, seen })
}

/// Every process with its load since the previous call. Only the first call has to wait for a second reading.
pub fn details(last: &mut Option<Sample>) -> Result<Vec<Detail>, String> {
    if last.as_ref().is_none_or(|l| l.at.elapsed() > MAX_SAMPLE) {
        *last = Some(sample(snapshot()?, None).1);
    }
    if let Some(l) = last {
        std::thread::sleep(MIN_SAMPLE.saturating_sub(l.at.elapsed()));
    }
    let (mut out, now) = sample(snapshot()?, last.as_ref());
    *last = Some(now);
    let titles: HashMap<u32, String> = titled().into_iter().map(|(pid, title, _)| (pid, title)).collect();
    for p in &mut out {
        p.title = titles.get(&p.pid).cloned().unwrap_or_default();
    }
    Ok(out)
}

/// (pid, title, is in front) for each process with a visible titled window.
fn titled() -> Vec<(u32, String, bool)> {
    unsafe extern "system" fn each(hwnd: HWND, out: LPARAM) -> BOOL {
        unsafe {
            let out = &mut *(out.0 as *mut Vec<(u32, String, bool)>);
            let tool = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW.0 != 0;
            let mut text = [0u16; 256];
            let n = GetWindowTextW(hwnd, &mut text) as usize;
            if IsWindowVisible(hwnd).as_bool() && !tool && n > 0 {
                let mut pid = 0;
                GetWindowThreadProcessId(hwnd, Some(&mut pid));
                let fg = GetForegroundWindow() == hwnd;
                match out.iter_mut().find(|w| w.0 == pid) {
                    Some(w) => w.2 |= fg,
                    None => out.push((pid, String::from_utf16_lossy(&text[..n]), fg)),
                }
            }
        }
        BOOL(1)
    }
    let mut found: Vec<(u32, String, bool)> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(each), LPARAM(&mut found as *mut _ as isize));
    }
    found
}

/// Programs with a visible window: what a user could mean by "measure this".
pub fn windows() -> Vec<Window> {
    let procs = list();
    titled()
        .into_iter()
        .filter_map(|(pid, title, foreground)| {
            let name = procs.iter().find(|p| p.pid == pid)?.name.clone();
            Some(Window { name, pid, title, foreground })
        })
        .collect()
}

pub fn set_priority(pid: u32, level: &str) -> Result<(), String> {
    let class = match level {
        "high" => HIGH_PRIORITY_CLASS,
        "above_normal" => ABOVE_NORMAL_PRIORITY_CLASS,
        "below_normal" => BELOW_NORMAL_PRIORITY_CLASS,
        "idle" => IDLE_PRIORITY_CLASS,
        _ => NORMAL_PRIORITY_CLASS,
    };
    let h = open(pid, PROCESS_SET_INFORMATION)?;
    unsafe { SetPriorityClass(h.0, class) }.map_err(|e| e.message().to_string())
}

fn nt_ok(status: i32) -> Result<(), String> {
    if status >= 0 { Ok(()) } else { Err(NTSTATUS(status).to_hresult().message().to_string()) }
}

pub fn set_io_priority(pid: u32, level: &str) -> Result<(), String> {
    type Set = unsafe extern "system" fn(HANDLE, i32, *const u32, u32) -> i32;
    let hint: u32 = match level {
        "very_low" => 0,
        "low" => 1,
        _ => 2,
    };
    let h = open(pid, PROCESS_SET_INFORMATION)?;
    unsafe {
        let ntdll = GetModuleHandleW(w!("ntdll.dll")).map_err(|e| e.message().to_string())?;
        let f = GetProcAddress(ntdll, s!("NtSetInformationProcess")).ok_or("NtSetInformationProcess")?;
        let set = std::mem::transmute::<unsafe extern "system" fn() -> isize, Set>(f);
        nt_ok(set(h.0, ProcessIoPriority.0, &hint, 4))
    }
}

pub fn set_gpu_priority(pid: u32, level: &str) -> Result<(), String> {
    let class = match level {
        "below_normal" => 1,
        "above_normal" => 3,
        "high" => 4,
        _ => 2,
    };
    let h = open(pid, PROCESS_SET_INFORMATION)?;
    // Windows may refuse the raised levels without it; that refusal is what gets reported
    let _ = enable_privilege(SE_INC_BASE_PRIORITY_NAME);
    nt_ok(unsafe { D3DKMTSetProcessSchedulingPriorityClass(h.0, D3DKMT_SCHEDULINGPRIORITYCLASS(class)) }.0)
}

/// What a program rule changes. A missing field is left as the program set it.
pub struct Rule {
    pub priority: Option<String>,
    pub io: Option<String>,
    pub gpu: Option<String>,
    /// CPU Set ids, resolved by the caller. Empty clears the restriction.
    pub cpu_sets: Option<Vec<u32>>,
}

/// Returns (setting, error) for each part Windows refused, or None when the process is already gone.
pub fn apply_rule(target: &Proc, rule: &Rule) -> Option<Vec<(&'static str, String)>> {
    still_there(std::slice::from_ref(target)).first()?;
    let pid = target.pid;
    let done = [
        ("priority", rule.priority.as_ref().map(|l| set_priority(pid, l))),
        ("io", rule.io.as_ref().map(|l| set_io_priority(pid, l))),
        ("gpu", rule.gpu.as_ref().map(|l| set_gpu_priority(pid, l))),
        ("cpus", rule.cpu_sets.as_ref().map(|ids| set_cpu_sets(pid, ids))),
    ];
    Some(done.into_iter().filter_map(|(what, r)| Some((what, r?.err()?))).collect())
}

/// An empty list clears the restriction.
pub fn set_cpu_sets(pid: u32, ids: &[u32]) -> Result<(), String> {
    let h = open(pid, PROCESS_SET_LIMITED_INFORMATION)?;
    let ok = unsafe { SetProcessDefaultCpuSets(h.0, if ids.is_empty() { None } else { Some(ids) }) };
    if ok.as_bool() { Ok(()) } else { Err(windows::core::Error::from_thread().message().to_string()) }
}

type NtFn = unsafe extern "system" fn(HANDLE) -> i32;

fn nt(name: windows::core::PCSTR) -> Option<NtFn> {
    unsafe {
        let f = GetProcAddress(GetModuleHandleW(w!("ntdll.dll")).ok()?, name)?;
        Some(std::mem::transmute::<unsafe extern "system" fn() -> isize, NtFn>(f))
    }
}

fn call_nt(p: &Proc, name: windows::core::PCSTR) -> bool {
    match (open(p.pid, PROCESS_SUSPEND_RESUME), nt(name)) {
        (Ok(h), Some(f)) => unsafe { f(h.0) >= 0 },
        _ => false,
    }
}

/// PIDs get reused, so a process is only touched while it still has the recorded name.
fn still_there(wanted: &[Proc]) -> Vec<Proc> {
    let now = list();
    wanted.iter().filter(|w| now.iter().any(|p| p.pid == w.pid && p.name.eq_ignore_ascii_case(&w.name))).cloned().collect()
}

pub fn suspend(wanted: &[Proc]) -> Vec<Proc> {
    still_there(wanted).into_iter().filter(|p| p.pid != std::process::id() && call_nt(p, s!("NtSuspendProcess"))).collect()
}

/// Returns (resumed, processes that are alive but could not be resumed).
pub fn resume(wanted: &[Proc]) -> (Vec<Proc>, Vec<Proc>) {
    still_there(wanted).into_iter().partition(|p| call_nt(p, s!("NtResumeProcess")))
}

#[derive(Serialize)]
pub struct Failed {
    pub name: String,
    pub pid: u32,
    pub error: String,
}

/// Returns (ended, alive but refused). Processes that were already gone are in neither list.
pub fn kill(wanted: &[Proc]) -> (Vec<Proc>, Vec<Failed>) {
    // Open all first: ending a parent often takes its children along
    let open: Vec<_> = still_there(wanted)
        .into_iter()
        .filter(|p| p.pid != std::process::id())
        .map(|p| {
            let h = open(p.pid, PROCESS_TERMINATE | PROCESS_SYNCHRONIZE);
            (p, h)
        })
        .collect();
    let asked: Vec<_> = open
        .into_iter()
        .map(|(p, h)| {
            let r = h.and_then(|h| match unsafe { TerminateProcess(h.0, 1) } {
                Err(e) if unsafe { WaitForSingleObject(h.0, 0) } != WAIT_OBJECT_0 => Err(e.message().to_string()),
                _ => Ok(h),
            });
            (p, r)
        })
        .collect();
    let deadline = Instant::now() + Duration::from_secs(1);
    let (mut ended, mut failed) = (Vec::new(), Vec::new());
    for (p, r) in asked {
        match r {
            Ok(h) => {
                // So that the next listing no longer shows it
                let left = deadline.saturating_duration_since(Instant::now()).as_millis() as u32;
                unsafe { WaitForSingleObject(h.0, left) };
                ended.push(p);
            }
            Err(error) => failed.push(Failed { name: p.name, pid: p.pid, error }),
        }
    }
    (ended, failed)
}

fn working_set(h: &Handle) -> Option<usize> {
    let mut m = PROCESS_MEMORY_COUNTERS::default();
    unsafe { GetProcessMemoryInfo(h.0, &mut m, size_of::<PROCESS_MEMORY_COUNTERS>() as u32) }.ok()?;
    Some(m.WorkingSetSize)
}

/// Pages out idle memory of programs above `min_bytes`. `protected` holds lowercase names without ".exe".
/// Returns how many were trimmed and the bytes that left their working sets.
pub fn trim(skip_pid: u32, protected: &[&str], min_bytes: usize) -> (u32, u64) {
    let (mut n, mut freed) = (0, 0);
    for p in list() {
        let base = p.name.to_lowercase();
        let base = base.strip_suffix(".exe").unwrap_or(&base);
        if p.pid == skip_pid || protected.contains(&base) {
            continue;
        }
        let Ok(h) = open(p.pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_QUOTA) else { continue };
        let Some(before) = working_set(&h).filter(|b| *b > min_bytes) else { continue };
        if unsafe { EmptyWorkingSet(h.0) }.is_ok() {
            n += 1;
            freed += before.saturating_sub(working_set(&h).unwrap_or(before)) as u64;
        }
    }
    (n, freed)
}

pub fn is_running(pid: u32) -> bool {
    use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, WAIT_TIMEOUT};
    match unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) } {
        Ok(h) => unsafe { WaitForSingleObject(Handle(h).0, 0) == WAIT_TIMEOUT },
        // Protected games may not be opened, but they do exist
        Err(e) => e.code() == ERROR_ACCESS_DENIED.to_hresult(),
    }
}

/// Returns the resolution Windows granted, in ms.
#[cfg_attr(test, allow(dead_code))]
pub fn timer(on: bool) -> Result<f64, String> {
    use windows::Win32::System::Threading::{
        PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION, PROCESS_POWER_THROTTLING_STATE,
        ProcessPowerThrottling, SetProcessInformation,
    };
    type Set = unsafe extern "system" fn(u32, u8, *mut u32) -> i32;
    unsafe {
        // Windows 11 ignores the request of a program whose windows are hidden, unless told not to
        let keep = PROCESS_POWER_THROTTLING_STATE {
            Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            ControlMask: if on { PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION } else { 0 },
            StateMask: 0,
        };
        let _ = SetProcessInformation(GetCurrentProcess(), ProcessPowerThrottling, (&raw const keep).cast(), size_of_val(&keep) as u32);
        let ntdll = GetModuleHandleW(w!("ntdll.dll")).map_err(|e| e.message().to_string())?;
        let f = GetProcAddress(ntdll, s!("NtSetTimerResolution")).ok_or("NtSetTimerResolution")?;
        let set = std::mem::transmute::<unsafe extern "system" fn() -> isize, Set>(f);
        let mut current = 0;
        let status = set(5000, on as u8, &mut current);
        if on && status < 0 { Err(format!("NTSTATUS {status:#x}")) } else { Ok(current as f64 / 10_000.0) }
    }
}

/// (installed, free) in bytes.
pub fn memory() -> (u64, u64) {
    let mut m = MEMORYSTATUSEX { dwLength: size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
    if unsafe { GlobalMemoryStatusEx(&mut m) }.is_ok() { (m.ullTotalPhys, m.ullAvailPhys) } else { (0, 0) }
}

fn enable_privilege(name: PCWSTR) -> Option<()> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES, &mut token).ok()?;
        let token = Handle(token);
        let mut luid = LUID::default();
        LookupPrivilegeValueW(None, name, &mut luid).ok()?;
        let wanted = TOKEN_PRIVILEGES {
            PrivilegeCount: 1,
            Privileges: [LUID_AND_ATTRIBUTES { Luid: luid, Attributes: SE_PRIVILEGE_ENABLED }],
        };
        AdjustTokenPrivileges(token.0, false, Some(&wanted), 0, None, None).ok()
    }
}

/// Drops the cached file pages Windows keeps in the standby list. None without administrator rights.
pub fn purge_standby() -> Option<u64> {
    type Set = unsafe extern "system" fn(u32, *const u32, u32) -> i32;
    const MEMORY_LIST: u32 = 80;
    const PURGE_STANDBY: u32 = 4;
    unsafe {
        enable_privilege(SE_PROF_SINGLE_PROCESS_NAME)?;
        let f = GetProcAddress(GetModuleHandleW(w!("ntdll.dll")).ok()?, s!("NtSetSystemInformation"))?;
        let set = std::mem::transmute::<unsafe extern "system" fn() -> isize, Set>(f);
        let before = memory().1;
        // Without the privilege this is where it is refused
        if set(MEMORY_LIST, &PURGE_STANDBY, 4) < 0 {
            return None;
        }
        std::thread::sleep(Duration::from_millis(150)); // the counters lag behind
        Some(memory().1.saturating_sub(before))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn suspends_and_resumes_only_the_named_process() {
        let mut child = Command::new("ping.exe").args(["-n", "30", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn().unwrap();
        let me = Proc { name: "PING.EXE".into(), pid: child.id() };
        let reused = Proc { name: "other.exe".into(), pid: child.id() };
        assert!(suspend(std::slice::from_ref(&reused)).is_empty());
        assert_eq!(suspend(std::slice::from_ref(&me)).len(), 1);
        assert!(resume(std::slice::from_ref(&reused)).0.is_empty());
        assert_eq!(resume(std::slice::from_ref(&me)).0.len(), 1);
        set_priority(me.pid, "above_normal").unwrap();
        set_cpu_sets(me.pid, &[]).unwrap();
        child.kill().and_then(|_| child.wait()).unwrap();
        assert!(set_priority(4, "high").is_err());
    }

    #[test]
    fn a_rule_reaches_windows_and_can_be_cleared() {
        use windows::Wdk::System::Threading::NtQueryInformationProcess;
        use windows::Win32::System::Threading::{GetPriorityClass, GetProcessDefaultCpuSets};

        let mut child = Command::new("ping.exe").args(["-n", "30", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn().unwrap();
        let me = Proc { name: "ping.exe".into(), pid: child.id() };
        let h = open(me.pid, PROCESS_QUERY_LIMITED_INFORMATION).unwrap();
        let read = || unsafe {
            let (mut io, mut len, mut sets, mut n) = (9u32, 0u32, [0u32; 64], 0u32);
            assert!(NtQueryInformationProcess(h.0, ProcessIoPriority, (&raw mut io).cast(), 4, &mut len).is_ok());
            assert!(GetProcessDefaultCpuSets(h.0, Some(&mut sets), &mut n).as_bool());
            (GetPriorityClass(h.0), io, sets[..n as usize].to_vec())
        };
        let first = crate::cpu::topology()[0].id;
        let rule = |p: &str, io: &str, ids: Vec<u32>| Rule {
            priority: Some(p.into()), io: Some(io.into()), gpu: None, cpu_sets: Some(ids),
        };

        assert_eq!(apply_rule(&me, &rule("below_normal", "low", vec![first])), Some(vec![]));
        assert_eq!(read(), (BELOW_NORMAL_PRIORITY_CLASS.0, 1, vec![first]));
        let nothing = Rule { priority: None, io: None, gpu: None, cpu_sets: None };
        assert_eq!(apply_rule(&me, &nothing), Some(vec![]));
        assert_eq!(read(), (BELOW_NORMAL_PRIORITY_CLASS.0, 1, vec![first]));
        assert_eq!(apply_rule(&me, &rule("normal", "normal", vec![])), Some(vec![]));
        assert_eq!(read(), (NORMAL_PRIORITY_CLASS.0, 2, vec![]));

        // A console program never loads the graphics part of Windows, so there is nothing to prioritise
        let gpu_only = Rule { gpu: Some("high".into()), ..nothing };
        assert_eq!(apply_rule(&me, &gpu_only).unwrap()[0].0, "gpu");
        let reused = Proc { name: "other.exe".into(), pid: me.pid };
        assert!(apply_rule(&reused, &gpu_only).is_none());
        child.kill().and_then(|_| child.wait()).unwrap();
    }

    #[test]
    fn gpu_priority_of_a_graphics_program_changes() {
        use windows::Wdk::Graphics::Direct3D::D3DKMTGetProcessSchedulingPriorityClass;
        let read = || unsafe {
            let mut gpu = D3DKMT_SCHEDULINGPRIORITYCLASS(-1);
            assert!(D3DKMTGetProcessSchedulingPriorityClass(GetCurrentProcess(), &mut gpu).is_ok());
            gpu.0
        };
        for (level, class) in [("high", 4), ("below_normal", 1), ("normal", 2)] {
            set_gpu_priority(std::process::id(), level).unwrap();
            assert_eq!(read(), class);
        }
    }

    #[test]
    fn lists_load_state_and_path_then_kills_only_the_named_process() {
        let exe = format!("{}\\System32\\ping.exe", std::env::var("SystemRoot").unwrap());
        let mut child = Command::new(exe).args(["-n", "30", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn().unwrap();
        let me = Proc { name: "ping.exe".into(), pid: child.id() };
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = stop.clone();
        let spin = std::thread::spawn(move || while !flag.load(std::sync::atomic::Ordering::Relaxed) {});

        let mut last = None;
        set_priority(me.pid, "above_normal").unwrap();
        assert_eq!(suspend(std::slice::from_ref(&me)).len(), 1);
        let all = details(&mut last).unwrap();
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        spin.join().unwrap();

        let ping = all.iter().find(|p| p.pid == me.pid).unwrap();
        assert!(ping.suspended && ping.priority == "AboveNormal" && ping.memory_bytes > 0);
        assert!(ping.path.to_lowercase().ends_with("ping.exe"));
        let own = all.iter().find(|p| p.pid == std::process::id()).unwrap();
        assert!(own.cpu_percent > 0.0 && !own.suspended);
        assert!(all.iter().all(|p| p.pid > 0 && (0.0..=100.0).contains(&p.cpu_percent)));

        let file = std::env::temp_dir().join(format!("fpsmax-io-{}", std::process::id()));
        std::fs::write(&file, vec![1u8; 4 << 20]).unwrap();
        let again = details(&mut last).unwrap();
        std::fs::remove_file(file).unwrap();
        assert!(again.iter().find(|p| p.pid == std::process::id()).unwrap().io_bytes_per_sec > 0);

        let reused = Proc { name: "other.exe".into(), pid: me.pid };
        assert!(kill(&[reused]).0.is_empty());
        assert_eq!(kill(std::slice::from_ref(&me)).0.len(), 1);
        assert!(child.try_wait().unwrap().is_some());
    }
}
