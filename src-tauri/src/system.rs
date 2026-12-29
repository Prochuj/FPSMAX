//! Services, startup entries, scheduled tasks and Store packages.
use serde::Serialize;
use std::collections::BTreeMap;
use windows::Management::Deployment::PackageManager;
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize};
use windows::Win32::System::Environment::ExpandEnvironmentStringsW;
use windows::Win32::System::Registry::{
    HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, REG_EXPAND_SZ, REG_SZ, RegCloseKey, RegEnumValueW, RegOpenKeyExW,
};
use windows::Win32::System::Services::{
    ChangeServiceConfigW, CloseServiceHandle, ControlService, ENUM_SERVICE_TYPE, OpenSCManagerW, OpenServiceW, QUERY_SERVICE_CONFIGW, QueryServiceConfigW, QueryServiceStatus,
    SC_HANDLE, SC_MANAGER_CONNECT, SERVICE_AUTO_START, SERVICE_CHANGE_CONFIG, SERVICE_CONTROL_STOP,
    SERVICE_DEMAND_START, SERVICE_DISABLED, SERVICE_ERROR, SERVICE_NO_CHANGE, SERVICE_PAUSED, SERVICE_START, SERVICE_STOP,
    StartServiceW,
    SERVICE_QUERY_CONFIG, SERVICE_QUERY_STATUS, SERVICE_RUNNING, SERVICE_STATUS, SERVICE_STOPPED,
};
use windows::Win32::System::TaskScheduler::{
    IExecAction, IRegisteredTask, ITaskFolder, ITaskService, TASK_CREATE_OR_UPDATE, TASK_ENUM_HIDDEN,
    TASK_LOGON_INTERACTIVE_TOKEN, TASK_STATE_DISABLED, TASK_STATE_RUNNING,
    TASK_STATE_UNKNOWN, TASK_TRIGGER_BOOT, TASK_TRIGGER_LOGON, TaskScheduler,
};
use windows::Win32::System::Variant::VARIANT;
use windows::core::{BSTR, HSTRING, Interface, PCWSTR, PWSTR};

fn text(e: windows::core::Error) -> String {
    e.message().to_string()
}

/// Declare before any COM object: locals drop in reverse order.
pub struct Com;
impl Com {
    pub fn new() -> Self {
        // Every command has its own thread, so this cannot clash with another apartment
        unsafe { _ = CoInitializeEx(None, COINIT_MULTITHREADED) };
        Com
    }
}
impl Drop for Com {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}

struct Service(SC_HANDLE);
impl Drop for Service {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseServiceHandle(self.0);
        }
    }
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ServiceState {
    pub status: &'static str,
    pub start_type: &'static str,
}

/// Services that do not exist on this Windows are left out.
pub fn services(names: &[String]) -> Result<BTreeMap<String, ServiceState>, String> {
    let manager = Service(unsafe { OpenSCManagerW(None, None, SC_MANAGER_CONNECT) }.map_err(text)?);
    let read = |name: &String| unsafe {
        let access = SERVICE_QUERY_CONFIG | SERVICE_QUERY_STATUS;
        let service = Service(OpenServiceW(manager.0, &HSTRING::from(name), access).ok()?);
        let mut status = SERVICE_STATUS::default();
        QueryServiceStatus(service.0, &mut status).ok()?;
        let mut buf = [0u64; 1024]; // 8 KB is the documented maximum
        let config = buf.as_mut_ptr().cast::<QUERY_SERVICE_CONFIGW>();
        QueryServiceConfigW(service.0, Some(config), size_of_val(&buf) as u32, &mut 0).ok()?;
        Some(ServiceState {
            status: match status.dwCurrentState {
                SERVICE_RUNNING => "Running",
                SERVICE_STOPPED => "Stopped",
                SERVICE_PAUSED => "Paused",
                _ => "Unknown",
            },
            start_type: match (*config).dwStartType {
                SERVICE_AUTO_START => "Automatic",
                SERVICE_DEMAND_START => "Manual",
                SERVICE_DISABLED => "Disabled",
                _ => "Unknown",
            },
        })
    };
    Ok(names.iter().filter_map(|n| Some((n.clone(), read(n)?))).collect())
}

fn service(name: &str, access: u32) -> Result<Service, String> {
    unsafe {
        let manager = Service(OpenSCManagerW(None, None, SC_MANAGER_CONNECT).map_err(text)?);
        OpenServiceW(manager.0, &HSTRING::from(name), access).map(Service).map_err(text)
    }
}

pub fn set_service_start(name: &str, start: &str) -> Result<(), String> {
    let start = match start {
        "Automatic" => SERVICE_AUTO_START,
        "Disabled" => SERVICE_DISABLED,
        _ => SERVICE_DEMAND_START,
    };
    let s = service(name, SERVICE_CHANGE_CONFIG)?;
    let (same, none) = (SERVICE_NO_CHANGE, PCWSTR::null());
    unsafe { ChangeServiceConfigW(s.0, ENUM_SERVICE_TYPE(same), start, SERVICE_ERROR(same), none, none, None, none, none, none, none) }.map_err(text)
}

/// Asks the service to start or stop and does not wait until it has.
pub fn run_service(name: &str, on: bool) -> Result<(), String> {
    let s = service(name, if on { SERVICE_START } else { SERVICE_STOP })?;
    unsafe {
        if on { StartServiceW(s.0, None) } else { ControlService(s.0, SERVICE_CONTROL_STOP, &mut SERVICE_STATUS::default()) }
    }
    .map_err(text)
}

#[derive(Serialize)]
pub struct RunEntry {
    /// "hkcu", "hklm" or "hklm32"
    pub key: &'static str,
    pub name: String,
    pub command: String,
    pub enabled: bool,
}

/// All (name, type, data) values of a key; empty when it does not exist.
fn values(root: HKEY, path: &str) -> Vec<(String, u32, Vec<u8>)> {
    let mut out = Vec::new();
    unsafe {
        let mut key = HKEY::default();
        if RegOpenKeyExW(root, &HSTRING::from(path), None, KEY_READ, &mut key) != ERROR_SUCCESS {
            return out;
        }
        let mut data = vec![0u8; 64 << 10];
        for i in 0.. {
            let mut name = [0u16; 16384]; // longest possible value name
            let (mut chars, mut kind, mut len) = (name.len() as u32, 0u32, data.len() as u32);
            let r = RegEnumValueW(key, i, Some(PWSTR(name.as_mut_ptr())), &mut chars, None, Some(&mut kind), Some(data.as_mut_ptr()), Some(&mut len));
            if r == windows::Win32::Foundation::ERROR_MORE_DATA {
                continue; // no command line is over 64 KB
            }
            if r != ERROR_SUCCESS {
                break;
            }
            out.push((String::from_utf16_lossy(&name[..chars as usize]), kind, data[..len as usize].to_vec()));
        }
        let _ = RegCloseKey(key);
    }
    out
}

fn string(kind: u32, data: &[u8]) -> Option<String> {
    if kind != REG_SZ.0 && kind != REG_EXPAND_SZ.0 {
        return None;
    }
    let mut wide: Vec<u16> = data.as_chunks::<2>().0.iter().map(|b| u16::from_ne_bytes([b[0], b[1]])).take_while(|c| *c != 0).collect();
    let plain = String::from_utf16_lossy(&wide);
    if kind == REG_SZ.0 {
        return Some(plain);
    }
    wide.push(0);
    let mut full = vec![0u16; 32 << 10];
    let n = unsafe { ExpandEnvironmentStringsW(PCWSTR(wide.as_ptr()), Some(&mut full)) } as usize;
    Some(if n > 0 && n <= full.len() { String::from_utf16_lossy(&full[..n - 1]) } else { plain })
}

/// Task Manager stores its switch as binary data: an even first byte means enabled.
fn approved(data: Option<&[u8]>) -> bool {
    data.and_then(|d| d.first()).is_none_or(|b| b % 2 == 0)
}

pub fn run_entries() -> Vec<RunEntry> {
    const APPROVED: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved";
    let sources = [
        ("hkcu", HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", "Run"),
        ("hklm", HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run", "Run"),
        ("hklm32", HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run", "Run32"),
    ];
    let mut out = Vec::new();
    for (key, root, path, switch) in sources {
        let switches = values(root, &format!(r"{APPROVED}\{switch}"));
        for (name, kind, data) in values(root, path) {
            if name.trim().is_empty() {
                continue;
            }
            let state = switches.iter().find(|s| s.0.eq_ignore_ascii_case(&name)).map(|s| s.2.as_slice());
            out.push(RunEntry { key, command: string(kind, &data).unwrap_or_default(), enabled: approved(state), name });
        }
    }
    out
}

fn scheduler() -> Result<ITaskService, String> {
    unsafe {
        let service: ITaskService = CoCreateInstance(&TaskScheduler, None, CLSCTX_INPROC_SERVER).map_err(text)?;
        let none = VARIANT::default();
        service.Connect(&none, &none, &none, &none).map_err(text)?;
        Ok(service)
    }
}

#[derive(Serialize)]
pub struct Task {
    /// Folder with a trailing backslash
    pub path: String,
    pub name: String,
    pub command: String,
    pub enabled: bool,
}

fn logon_task(task: &IRegisteredTask, folder: &str) -> windows::core::Result<Option<Task>> {
    unsafe {
        let state = task.State()?;
        if state == TASK_STATE_UNKNOWN {
            return Ok(None);
        }
        let definition = task.Definition()?;
        let triggers = definition.Triggers()?;
        let mut count = 0;
        triggers.Count(&mut count)?;
        let at_logon = (1..=count).any(|i| {
            let mut kind = Default::default();
            let read = triggers.get_Item(i).and_then(|t| t.Type(&mut kind));
            read.is_ok() && (kind == TASK_TRIGGER_LOGON || kind == TASK_TRIGGER_BOOT)
        });
        if !at_logon {
            return Ok(None);
        }
        let name = String::from_utf16_lossy(&task.Name()?);
        // Only "run a program" actions have a command line
        let command = definition.Actions().and_then(|a| a.get_Item(1)).and_then(|a| a.cast::<IExecAction>()).and_then(|a| {
            let (mut path, mut args) = (BSTR::new(), BSTR::new());
            a.Path(&mut path)?;
            a.Arguments(&mut args)?;
            Ok(format!("{} {}", String::from_utf16_lossy(&path), String::from_utf16_lossy(&args)).trim().to_string())
        });
        let command = command.ok().filter(|c| !c.is_empty()).unwrap_or_else(|| name.clone());
        Ok(Some(Task { path: folder.to_string(), name, command, enabled: state != TASK_STATE_DISABLED }))
    }
}

fn walk(folder: &ITaskFolder, out: &mut Vec<Task>) -> windows::core::Result<()> {
    unsafe {
        let mut path = String::from_utf16_lossy(&folder.Path()?);
        // Windows' own tasks are not startup programs, and reading them all is slow
        if path.eq_ignore_ascii_case(r"\Microsoft\Windows") {
            return Ok(());
        }
        if !path.ends_with('\\') {
            path.push('\\');
        }
        let tasks = folder.GetTasks(TASK_ENUM_HIDDEN.0)?;
        for i in 1..=tasks.Count()? {
            // One broken or unreadable task must not hide the others
            if let Ok(Some(t)) = tasks.get_Item(&VARIANT::from(i)).and_then(|t| logon_task(&t, &path)) {
                out.push(t);
            }
        }
        let folders = folder.GetFolders(0)?;
        for i in 1..=folders.Count()? {
            let _ = folders.get_Item(&VARIANT::from(i)).and_then(|f| walk(&f, out));
        }
    }
    Ok(())
}

/// Tasks outside \Microsoft\Windows that start with Windows or at logon.
pub fn logon_tasks() -> Result<Vec<Task>, String> {
    let _com = Com::new();
    let root = unsafe { scheduler()?.GetFolder(&BSTR::from("\\")) }.map_err(text)?;
    let mut out = Vec::new();
    walk(&root, &mut out).map_err(text)?;
    Ok(out)
}

pub fn task_states(paths: &[String]) -> Result<BTreeMap<String, &'static str>, String> {
    let _com = Com::new();
    let root = unsafe { scheduler()?.GetFolder(&BSTR::from("\\")) }.map_err(text)?;
    let state = |path: &str| match unsafe { root.GetTask(&BSTR::from(path)).and_then(|t| t.State()) } {
        Ok(TASK_STATE_DISABLED) => "Disabled",
        Ok(TASK_STATE_RUNNING) => "Running",
        Ok(_) => "Ready",
        Err(e) if e.code() == ERROR_FILE_NOT_FOUND.to_hresult() || e.code() == ERROR_PATH_NOT_FOUND.to_hresult() => "NotFound",
        Err(_) => "Unknown",
    };
    Ok(paths.iter().map(|p| (p.clone(), state(p))).collect())
}

pub fn enable_task(path: &str, enabled: bool) -> Result<(), String> {
    let _com = Com::new();
    unsafe {
        let root = scheduler()?.GetFolder(&BSTR::from("\\")).map_err(text)?;
        root.GetTask(&BSTR::from(path)).and_then(|t| t.SetEnabled(enabled.into())).map_err(text)
    }
}

/// Creates the task or replaces the one with this name. It runs as the current user.
pub fn register_task(path: &str, xml: &str) -> Result<(), String> {
    let _com = Com::new();
    let none = VARIANT::default();
    unsafe {
        let root = scheduler()?.GetFolder(&BSTR::from("\\")).map_err(text)?;
        root.RegisterTask(&BSTR::from(path), &BSTR::from(xml), TASK_CREATE_OR_UPDATE.0, &none, &none, TASK_LOGON_INTERACTIVE_TOKEN, &none)
            .map(|_| ())
            .map_err(text)
    }
}

pub fn delete_task(path: &str) -> Result<(), String> {
    let _com = Com::new();
    unsafe {
        let root = scheduler()?.GetFolder(&BSTR::from("\\")).map_err(text)?;
        root.DeleteTask(&BSTR::from(path), 0).map_err(text)
    }
}

/// Names of the Store packages installed for the current user.
pub fn packages() -> Result<Vec<String>, String> {
    let _com = Com::new();
    let all = PackageManager::new().and_then(|m| m.FindPackagesByUserSecurityId(&HSTRING::new())).map_err(text)?;
    Ok(all.into_iter().filter_map(|p| Some(p.Id().ok()?.Name().ok()?.to_string_lossy())).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_switch_and_command_decoding() {
        assert!(approved(None) && approved(Some(&[])) && approved(Some(&[2, 0])) && approved(Some(&[6])));
        assert!(!approved(Some(&[3, 0])) && !approved(Some(&[7])));
        let wide = |s: &str| s.encode_utf16().chain([0]).flat_map(u16::to_ne_bytes).collect::<Vec<_>>();
        assert_eq!(string(REG_SZ.0, &wide("%SystemRoot%\\a.exe")).unwrap(), "%SystemRoot%\\a.exe");
        let root = std::env::var("SystemRoot").unwrap();
        assert_eq!(string(REG_EXPAND_SZ.0, &wide("%SystemRoot%\\a.exe")).unwrap(), format!("{root}\\a.exe"));
        assert!(string(4, &[1, 0, 0, 0]).is_none());
    }

    #[test]
    fn reads_this_machine() {
        let found = services(&["RpcSs".into(), "no-such-service".into()]).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!((found["RpcSs"].status, found["RpcSs"].start_type), ("Running", "Automatic"));
        let states = task_states(&[r"\Microsoft\Windows\No Such Task".into(), r"\No Folder\x".into()]).unwrap();
        assert!(states.values().all(|s| *s == "NotFound"));
        assert!(logon_tasks().unwrap().iter().all(|t| t.path.ends_with('\\') && !t.command.is_empty()));
        assert!(!packages().unwrap().is_empty());
    }
}
