//! Starting things as the plain user, and autostart. FPSMAX itself runs elevated.
use crate::system::{self, Com};
use windows::Win32::System::Com::{CLSCTX_LOCAL_SERVER, CoCreateInstance, IDispatch, IServiceProvider};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::UI::Shell::{
    IShellBrowser, IShellDispatch2, IShellFolderViewDual, IShellWindows, SID_STopLevelBrowser, SVGIO_BACKGROUND, SWC_DESKTOP,
    SWFO_NEEDDISPATCH, ShellWindows,
};
use windows::core::{BSTR, Interface};

const TASK: &str = "FPSMAX";

/// Each argument that has spaces gets quotes.
pub fn join_args(args: &[String]) -> String {
    let one = |a: &String| if a.contains(char::is_whitespace) { format!("\"{a}\"") } else { a.clone() };
    args.iter().map(one).collect::<Vec<_>>().join(" ")
}

/// Opens a program or link through the desktop shell. A direct start would hand FPSMAX's administrator
/// rights to the game, Steam and everything Steam starts later.
pub fn launch_as_user(target: &str, args: &str, cwd: &str) -> Result<(), String> {
    #[cfg(test)]
    {
        let _ = (through_desktop, cwd);
        crate::os::fake::command(&format!("launch {target} {args}")).map(|_| ())
    }
    #[cfg(not(test))]
    through_desktop(target, args, cwd).map_err(|e| e.message().to_string())
}

fn through_desktop(target: &str, args: &str, cwd: &str) -> windows::core::Result<()> {
    let _com = Com::new();
    unsafe {
        let windows: IShellWindows = CoCreateInstance(&ShellWindows, None, CLSCTX_LOCAL_SERVER)?;
        let (desktop, none, mut hwnd) = (VARIANT::from(0i32), VARIANT::default(), 0);
        let browser: IShellBrowser = windows
            .FindWindowSW(&desktop, &none, SWC_DESKTOP, &mut hwnd, SWFO_NEEDDISPATCH)?
            .cast::<IServiceProvider>()?
            .QueryService(&SID_STopLevelBrowser)?;
        let view: IDispatch = browser.QueryActiveShellView()?.GetItemObject(SVGIO_BACKGROUND)?;
        let shell: IShellDispatch2 = view.cast::<IShellFolderViewDual>()?.Application()?.cast()?;
        let text = |s: &str| VARIANT::from(BSTR::from(s));
        shell.ShellExecute(&BSTR::from(target), &text(args), &text(cwd), &text("open"), &VARIANT::from(1i32))
    }
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// Windows skips programs that need elevation in the usual Run key, so autostart is a scheduled task.
/// Task defaults would stop FPSMAX after 3 days, skip it on battery and run it at low priority.
fn task_xml(user: &str, exe: &str, args: &str) -> String {
    let (user, exe, args) = (escape(user), escape(exe), escape(args));
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>{user}</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>{user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>HighestAvailable</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>4</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>{exe}</Command><Arguments>{args}</Arguments></Exec></Actions>
</Task>"#
    )
}

pub fn has_autostart() -> bool {
    let path = format!("\\{TASK}");
    system::task_states(std::slice::from_ref(&path)).is_ok_and(|s| s.get(&path).is_some_and(|s| *s != "NotFound"))
}

pub fn set_autostart(enabled: bool, args: &str) -> Result<(), String> {
    if !enabled {
        return if has_autostart() { system::delete_task(&format!("\\{TASK}")) } else { Ok(()) };
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let var = |name: &str| std::env::var(name).unwrap_or_default();
    let user = format!("{}\\{}", var("USERDOMAIN"), var("USERNAME"));
    system::register_task(&format!("\\{TASK}"), &task_xml(&user, &exe.to_string_lossy(), args))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arguments_with_spaces_stay_whole() {
        assert_eq!(join_args(&["-dir".into(), "a b".into()]), "-dir \"a b\"");
    }

    #[test]
    fn autostart_is_an_elevated_task_and_names_cannot_break_the_xml() {
        let xml = task_xml("PC\\A&B", r"C:\F<1>\FPSMAX.exe", "--hidden");
        assert!(xml.contains("HighestAvailable") && xml.contains("A&amp;B") && xml.contains("F&lt;1&gt;"));
    }
}
