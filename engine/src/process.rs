use serde::{Deserialize, Serialize};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows::Win32::System::ProcessStatus::{EmptyWorkingSet, GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
use windows::Win32::System::Threading::{
    ABOVE_NORMAL_PRIORITY_CLASS, HIGH_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS, OpenProcess, PROCESS_ACCESS_RIGHTS,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_INFORMATION, PROCESS_SET_LIMITED_INFORMATION, PROCESS_SET_QUOTA,
    PROCESS_SUSPEND_RESUME, SetPriorityClass, SetProcessDefaultCpuSets,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GWL_EXSTYLE, GetForegroundWindow, GetWindowLongPtrW, GetWindowTextW, GetWindowThreadProcessId,
    IsWindowVisible, WS_EX_TOOLWINDOW,
};
use windows::core::{BOOL, s, w};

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

/// Programs with a visible window: what a user could mean by "measure this".
pub fn windows() -> Vec<Window> {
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
    let procs = list();
    found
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
        _ => NORMAL_PRIORITY_CLASS,
    };
    let h = open(pid, PROCESS_SET_INFORMATION)?;
    unsafe { SetPriorityClass(h.0, class) }.map_err(|e| e.message().to_string())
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

/// Pages out idle memory of big background programs. `protected` holds lowercase names without ".exe".
pub fn trim(skip_pid: u32, protected: &[String]) -> u32 {
    let mut n = 0;
    for p in list() {
        let base = p.name.to_lowercase();
        let base = base.strip_suffix(".exe").unwrap_or(&base);
        if p.pid == skip_pid || protected.iter().any(|x| x == base) {
            continue;
        }
        let Ok(h) = open(p.pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_QUOTA) else { continue };
        unsafe {
            let mut m = PROCESS_MEMORY_COUNTERS::default();
            let ok = GetProcessMemoryInfo(h.0, &mut m, size_of::<PROCESS_MEMORY_COUNTERS>() as u32).is_ok();
            if ok && m.WorkingSetSize > 40 << 20 && EmptyWorkingSet(h.0).is_ok() {
                n += 1;
            }
        }
    }
    n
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
        child.kill().unwrap();
        assert!(set_priority(4, "high").is_err());
    }
}
