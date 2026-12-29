//! Administrator rights and facts about this Windows.
use crate::util::Action;
use crate::{os, shell};
use serde_json::{Value, json};
use std::sync::OnceLock;

pub fn is_admin() -> bool {
    static ADMIN: OnceLock<bool> = OnceLock::new();
    cfg!(test) || *ADMIN.get_or_init(shell::is_admin)
}

/// (name with version, full build number)
fn version(values: &os::Key) -> (String, String) {
    let first = |names: [&str; 2]| names.iter().map(|n| values.str(n)).find(|s| !s.is_empty()).unwrap_or_default();
    let build = first(["CurrentBuildNumber", "CurrentBuild"]);
    let mut name = values.str("ProductName");
    if name.is_empty() {
        name = "Windows".into();
    }
    // Windows 11 still calls itself "Windows 10" here
    if build.parse::<u32>().is_ok_and(|b| b >= 22000) {
        name = name.replace("Windows 10", "Windows 11");
    }
    let release = first(["DisplayVersion", "ReleaseId"]);
    let build = values.num("UBR").map_or(build.clone(), |ubr| format!("{build}.{ubr}"));
    (format!("{name} {release}").trim().to_string(), build)
}

pub fn status() -> &'static Value {
    static STATUS: OnceLock<Value> = OnceLock::new();
    STATUS.get_or_init(|| {
        let values = os::key(r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion").unwrap_or_default();
        let (os_version, os_build) = version(&values);
        let var = |name: &str, other: &str| std::env::var(name).unwrap_or(other.into());
        json!({
            "isAdmin": is_admin(),
            "osVersion": os_version,
            "osBuild": os_build,
            "computerName": var("COMPUTERNAME", ""),
            "username": var("USERNAME", "Użytkownik"),
            "arch": if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" },
        })
    })
}

/// 22000 and up is Windows 11.
pub fn build() -> u32 {
    status()["osBuild"].as_str().and_then(|b| b.split('.').next()?.parse().ok()).unwrap_or(0)
}

pub fn relaunch() -> Action {
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    use windows::core::{HSTRING, PCWSTR, w};
    if is_admin() {
        return Action::ok("FPSMAX działa już z uprawnieniami administratora.");
    }
    let Ok(exe) = std::env::current_exe() else {
        return Action::admin("Nie udało się uruchomić aplikacji jako Administrator.");
    };
    // --relaunch waits for this instance to go, or the single-instance check would send it back here
    let started = unsafe { ShellExecuteW(None, w!("runas"), &HSTRING::from(exe.as_path()), w!("--relaunch"), PCWSTR::null(), SW_SHOWNORMAL) };
    if started.0 as usize <= 32 {
        return Action::admin("Anulowano monit kontroli konta użytkownika (UAC). Zatwierdź uprawnienia, aby odblokować wszystkie optymalizacje.");
    }
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_millis(350));
        crate::app::quit();
    });
    Action::ok("Uruchamianie FPSMAX ponownie z uprawnieniami administratora...")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_11_is_recognised() {
        let values = json!({ "productname": "Windows 10 Pro", "currentbuildnumber": "26100", "displayversion": "24H2", "ubr": 42 });
        let key = os::Key { values: values.as_object().unwrap().clone(), children: vec![] };
        assert_eq!(version(&key), ("Windows 11 Pro 24H2".into(), "26100.42".into()));
    }
}
