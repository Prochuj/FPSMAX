//! Power plans through powrprof.dll, which is what powercfg.exe calls.
use windows::Win32::Foundation::{ERROR_SUCCESS, HLOCAL, LocalFree, WIN32_ERROR};
use windows::Win32::System::Power::{
    ACCESS_SCHEME, PowerDuplicateScheme, PowerEnumerate, PowerGetActiveScheme, PowerReadACValueIndex, PowerReadDCValueIndex,
    PowerReadFriendlyName, PowerSetActiveScheme, PowerWriteACValueIndex, PowerWriteDCValueIndex,
};
use windows::core::GUID;

fn done(r: WIN32_ERROR) -> Result<(), String> {
    if r == ERROR_SUCCESS { Ok(()) } else { Err(windows::core::Error::from(r.to_hresult()).message().to_string()) }
}

pub fn parse(s: &str) -> Option<GUID> {
    let hex: String = s.trim().trim_matches(['{', '}']).split('-').collect();
    (hex.len() == 32 && hex.is_ascii()).then(|| u128::from_str_radix(&hex, 16).ok().map(GUID::from_u128)).flatten()
}

fn guid(s: &str) -> Result<GUID, String> {
    parse(s).ok_or_else(|| format!("Nieprawidłowy identyfikator: {s}"))
}

fn show(g: &GUID) -> String {
    format!("{g:?}").to_lowercase()
}

/// SAFETY: `p` must come from a power function that hands out LocalAlloc memory.
unsafe fn take(p: *mut GUID) -> Option<GUID> {
    if p.is_null() {
        return None;
    }
    unsafe {
        let g = *p;
        LocalFree(Some(HLOCAL(p.cast())));
        Some(g)
    }
}

pub fn active() -> Option<String> {
    let mut p = std::ptr::null_mut();
    unsafe {
        done(PowerGetActiveScheme(None, &mut p)).ok()?;
        take(p).map(|g| show(&g))
    }
}

/// (GUID, name) of every plan.
pub fn list() -> Vec<(String, String)> {
    let mut out = Vec::new();
    for i in 0.. {
        let (mut g, mut size) = (GUID::zeroed(), size_of::<GUID>() as u32);
        let r = unsafe { PowerEnumerate(None, None, None, ACCESS_SCHEME, i, Some((&raw mut g).cast()), &mut size) };
        if r != ERROR_SUCCESS {
            break;
        }
        let (mut name, mut bytes) = ([0u16; 256], 512u32);
        let r = unsafe { PowerReadFriendlyName(None, Some(&g), None, None, Some(name.as_mut_ptr().cast()), &mut bytes) };
        let end = name.iter().position(|c| *c == 0).unwrap_or(0);
        out.push((show(&g), if r == ERROR_SUCCESS { String::from_utf16_lossy(&name[..end]) } else { String::new() }));
    }
    out
}

/// Value of a setting in the active plan: (plugged in, on battery).
pub fn read(subgroup: &str, setting: &str) -> (Option<u32>, Option<u32>) {
    let (Some(plan), Some(sub), Some(set)) = (active().and_then(|a| parse(&a)), parse(subgroup), parse(setting)) else {
        return (None, None);
    };
    let (mut ac, mut dc) = (0, 0);
    unsafe {
        let a = PowerReadACValueIndex(None, Some(&plan), Some(&sub), Some(&set), &mut ac);
        let d = PowerReadDCValueIndex(None, Some(&plan), Some(&sub), Some(&set), &mut dc);
        ((a == ERROR_SUCCESS).then_some(ac), (d == ERROR_SUCCESS.0).then_some(dc))
    }
}

pub fn activate(plan: &str) -> Result<(), String> {
    done(unsafe { PowerSetActiveScheme(None, Some(&guid(plan)?)) })
}

pub fn write(plan: &str, subgroup: &str, setting: &str, ac: Option<u32>, dc: Option<u32>) -> Result<(), String> {
    let (plan, sub, set) = (guid(plan)?, guid(subgroup)?, guid(setting)?);
    unsafe {
        if let Some(v) = ac {
            done(PowerWriteACValueIndex(None, &plan, Some(&sub), Some(&set), v))?;
        }
        if let Some(v) = dc {
            done(WIN32_ERROR(PowerWriteDCValueIndex(None, &plan, Some(&sub), Some(&set), v)))?;
        }
    }
    Ok(())
}

pub fn duplicate(plan: &str) -> Result<String, String> {
    let mut p = std::ptr::null_mut();
    unsafe {
        done(PowerDuplicateScheme(None, &guid(plan)?, &mut p))?;
        take(p).map(|g| show(&g)).ok_or("Windows nie utworzył planu.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_active_plan_is_on_the_list() {
        let active = active().unwrap();
        assert_eq!(show(&parse(&active).unwrap()), active);
        assert!(list().iter().any(|(g, name)| *g == active && !name.is_empty()));
        assert!(parse("nonsense").is_none() && parse("zz").is_none());
        // Processor subgroup, maximum state: every plan has it
        assert!(read("54533251-82be-4824-96c1-47b60b740d00", "bc5038f7-23e0-4960-96da-33abaf5935ec").0.is_some());
    }
}
