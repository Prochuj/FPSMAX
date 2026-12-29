//! Closes Steam's browser-based interface (steamwebhelper.exe) while a game runs.
//!
//! steam.exe restarts those helpers as soon as they die, so the thread that does it, the one owning
//! Steam's windows, is frozen first. `process::resume` on steam.exe lets it go again and Steam then
//! rebuilds its interface. The rest of steam.exe keeps running, and the game needs only that.
use crate::process::{self, Proc};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HWND, LPARAM};
use windows::Win32::System::Threading::{OpenThread, ResumeThread, SuspendThread, THREAD_SUSPEND_RESUME};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GW_OWNER, GetClassNameW, GetWindow, GetWindowTextLengthW, GetWindowThreadProcessId, IsWindowVisible,
    SW_HIDE, ShowWindowAsync,
};
use windows::core::{BOOL, Owned};

const HELPER: &str = "steamwebhelper.exe";

fn top_windows(class: &str) -> Vec<HWND> {
    unsafe extern "system" fn each(hwnd: HWND, out: LPARAM) -> BOOL {
        unsafe { (*(out.0 as *mut Vec<HWND>)).push(hwnd) };
        BOOL(1)
    }
    let mut all: Vec<HWND> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(each), LPARAM(&mut all as *mut _ as isize));
    }
    all.retain(|h| {
        let mut name = [0u16; 64];
        let n = unsafe { GetClassNameW(*h, &mut name) } as usize;
        String::from_utf16_lossy(&name[..n]) == class
    });
    all
}

/// (thread, process) that created the window.
fn owner(hwnd: HWND) -> (u32, u32) {
    let mut pid = 0;
    let tid = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    (tid, pid)
}

/// False when it was frozen already. Freezes are counted, so a second one would outlive a single resume.
fn freeze(tid: u32) -> Result<bool, String> {
    unsafe {
        let thread = OpenThread(THREAD_SUSPEND_RESUME, false, tid).map_err(|e| e.message().to_string())?;
        let thread = Owned::new(thread);
        match SuspendThread(*thread) {
            u32::MAX => Err(windows::core::Error::from_thread().message().to_string()),
            0 => Ok(true),
            _ => {
                ResumeThread(*thread);
                Ok(false)
            }
        }
    }
}

pub fn pause(steam: &Proc) -> Result<(), String> {
    if !steam.name.eq_ignore_ascii_case("steam.exe") || !process::list().contains(steam) {
        return Err("Steam nie działa.".into());
    }
    let tid = top_windows("vguiPopupWindow")
        .into_iter()
        .filter(|h| unsafe { GetWindowTextLengthW(*h) } > 0)
        .map(owner)
        .find(|(_, pid)| *pid == steam.pid)
        .ok_or("Nie znaleziono okna Steam.")?
        .0;
    if !freeze(tid)? {
        return Ok(());
    }
    let helpers: Vec<Proc> = process::list().into_iter().filter(|p| p.name.eq_ignore_ascii_case(HELPER)).collect();
    if let Some(refused) = process::kill(&helpers).1.into_iter().next() {
        process::resume(std::slice::from_ref(steam));
        return Err(refused.error);
    }
    Ok(())
}

/// A restarted interface opens Steam's main window over whatever the user is doing. Hides that first
/// window, once. Steam's tray icon brings it back as usual.
pub fn hide_first_window() -> bool {
    let end = Instant::now() + Duration::from_secs(8);
    while Instant::now() < end {
        let shown: Vec<HWND> = top_windows("SDL_app")
            .into_iter()
            .filter(|h| unsafe { IsWindowVisible(*h).as_bool() && GetWindow(*h, GW_OWNER).is_err() })
            .collect();
        if !shown.is_empty() {
            let procs = process::list();
            let steam = shown.into_iter().find(|h| {
                let pid = owner(*h).1;
                procs.iter().any(|p| p.pid == pid && p.name.eq_ignore_ascii_case(HELPER))
            });
            if let Some(h) = steam {
                return unsafe { ShowWindowAsync(h, SW_HIDE) }.as_bool();
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU32, Ordering::SeqCst};
    use windows::Win32::System::Threading::GetCurrentThreadId;

    #[test]
    fn freezing_twice_needs_only_one_resume() {
        let (ticks, id) = (Arc::new(AtomicU32::new(0)), Arc::new(AtomicU32::new(0)));
        let (t, i) = (ticks.clone(), id.clone());
        std::thread::spawn(move || {
            i.store(unsafe { GetCurrentThreadId() }, SeqCst);
            loop {
                t.fetch_add(1, SeqCst);
                std::thread::sleep(Duration::from_millis(1));
            }
        });
        let moves = || {
            let before = ticks.load(SeqCst);
            std::thread::sleep(Duration::from_millis(100));
            ticks.load(SeqCst) != before
        };
        assert!(moves());
        let tid = id.load(SeqCst);
        assert_eq!(freeze(tid), Ok(true));
        assert_eq!(freeze(tid), Ok(false));
        assert!(!moves());
        unsafe {
            let thread = Owned::new(OpenThread(THREAD_SUSPEND_RESUME, false, tid).unwrap());
            assert_eq!(ResumeThread(*thread), 1);
        }
        assert!(moves());
    }

    #[test]
    fn resuming_the_process_releases_a_frozen_thread() {
        use windows::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
        };
        let mut child = std::process::Command::new("ping.exe")
            .args(["-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let me = Proc { name: "ping.exe".into(), pid: child.id() };
        let tid = unsafe {
            let snap = Owned::new(CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0).unwrap());
            let mut e = THREADENTRY32 { dwSize: size_of::<THREADENTRY32>() as u32, ..Default::default() };
            Thread32First(*snap, &mut e).unwrap();
            while e.th32OwnerProcessID != me.pid {
                Thread32Next(*snap, &mut e).unwrap();
            }
            e.th32ThreadID
        };
        assert_eq!(freeze(tid), Ok(true));
        assert_eq!(process::resume(&[me]).0.len(), 1);
        let running_again = freeze(tid);
        child.kill().and_then(|_| child.wait()).unwrap();
        assert_eq!(running_again, Ok(true));
    }

    #[test]
    fn only_touches_a_running_steam() {
        let me = Proc { name: "steam.exe".into(), pid: std::process::id() };
        assert!(pause(&me).is_err());
        let mine = process::list().into_iter().find(|p| p.pid == me.pid).unwrap();
        assert!(pause(&mine).is_err());
    }
}
