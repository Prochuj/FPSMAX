//! WMI in-process: what Get-Cim* and most Get-Net* cmdlets do, without starting PowerShell.
use serde_json::{Map, Value, json};
use std::ffi::c_void;
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoSetProxyBlanket, CoUninitialize,
    EOAC_NONE, RPC_C_AUTHN_LEVEL_PKT_PRIVACY, RPC_C_IMP_LEVEL_IMPERSONATE,
};
use windows::Win32::System::Ole::{SafeArrayGetElement, SafeArrayGetLBound, SafeArrayGetUBound, SafeArrayGetVartype};
use windows::Win32::System::Rpc::{RPC_C_AUTHN_WINNT, RPC_C_AUTHZ_NONE};
use windows::Win32::System::Variant::{
    VARENUM, VARIANT, VT_ARRAY, VT_BOOL, VT_BSTR, VT_DISPATCH, VT_I1, VT_I2, VT_I4, VT_I8, VT_INT, VT_R4, VT_R8, VT_UI1,
    VT_UI2, VT_UI4, VT_UI8, VT_UINT, VT_UNKNOWN,
};
use windows::Win32::System::Wmi::{
    IWbemClassObject, IWbemLocator, IWbemServices, WBEM_FLAG_FORWARD_ONLY, WBEM_FLAG_NONSYSTEM_ONLY,
    WBEM_FLAG_RETURN_IMMEDIATELY, WBEM_GENERIC_FLAG_TYPE, WBEM_S_TIMEDOUT, WbemLocator,
};
use windows::core::{BSTR, IUnknown, Interface, PCWSTR, Param};

/// A stuck provider must not leave the app waiting forever.
const ROW_TIMEOUT_MS: i32 = 10_000;

fn text(e: windows::core::Error) -> String {
    format!("{} ({:#010x})", e.message(), e.code().0)
}

/// Declare before any COM object: locals drop in reverse order.
struct Com;
impl Com {
    fn new() -> Self {
        unsafe { _ = CoInitializeEx(None, COINIT_MULTITHREADED) };
        Com
    }
}
impl Drop for Com {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}

/// Needed on every proxy, and on the interface itself: its IUnknown from cast() is a separate proxy.
fn authorize<P: Param<IUnknown>>(proxy: P) -> windows::core::Result<()> {
    unsafe {
        CoSetProxyBlanket(
            proxy, RPC_C_AUTHN_WINNT, RPC_C_AUTHZ_NONE, PCWSTR::null(),
            RPC_C_AUTHN_LEVEL_PKT_PRIVACY, RPC_C_IMP_LEVEL_IMPERSONATE, None, EOAC_NONE,
        )
    }
}

fn connect(namespace: &str) -> windows::core::Result<IWbemServices> {
    unsafe {
        let locator: IWbemLocator = CoCreateInstance(&WbemLocator, None, CLSCTX_INPROC_SERVER)?;
        let none = BSTR::new();
        let services = locator.ConnectServer(&BSTR::from(namespace), &none, &none, &none, 0, &none, None)?;
        authorize(&services)?;
        Ok(services)
    }
}

/// SAFETY: `at` must point to a value of type `vt`.
unsafe fn scalar(vt: VARENUM, at: *const c_void) -> Value {
    unsafe {
        match vt {
            VT_BSTR => json!(String::from_utf16_lossy(&*at.cast::<BSTR>())),
            VT_BOOL => json!(*at.cast::<i16>() != 0),
            VT_I1 => json!(*at.cast::<i8>()),
            VT_UI1 => json!(*at.cast::<u8>()),
            VT_I2 => json!(*at.cast::<i16>()),
            VT_UI2 => json!(*at.cast::<u16>()),
            VT_I4 | VT_INT => json!(*at.cast::<i32>()),
            VT_UI4 | VT_UINT => json!(*at.cast::<u32>()),
            VT_I8 => json!(*at.cast::<i64>()),
            VT_UI8 => json!(*at.cast::<u64>()),
            VT_R4 => json!(*at.cast::<f32>()),
            VT_R8 => json!(*at.cast::<f64>()),
            VT_UNKNOWN | VT_DISPATCH => {
                let object = (*at.cast::<Option<IUnknown>>()).as_ref().and_then(|o| o.cast::<IWbemClassObject>().ok());
                object.and_then(|o| row(&o).ok()).unwrap_or(Value::Null)
            }
            _ => Value::Null,
        }
    }
}

fn value(v: &VARIANT) -> Value {
    unsafe {
        let inner = &v.Anonymous.Anonymous;
        if inner.vt.0 & VT_ARRAY.0 == 0 {
            return scalar(inner.vt, (&raw const inner.Anonymous).cast());
        }
        let array = inner.Anonymous.parray;
        let (Ok(low), Ok(high), Ok(vt)) = (SafeArrayGetLBound(array, 1), SafeArrayGetUBound(array, 1), SafeArrayGetVartype(array)) else {
            return Value::Null;
        };
        (low..=high)
            .map(|i| {
                // GetElement hands out a copy that is ours to free
                match vt {
                    VT_BSTR => {
                        let mut s = BSTR::new();
                        _ = SafeArrayGetElement(array, &i, (&raw mut s).cast());
                        json!(String::from_utf16_lossy(&s))
                    }
                    VT_UNKNOWN | VT_DISPATCH => {
                        let mut o: Option<IUnknown> = None;
                        _ = SafeArrayGetElement(array, &i, (&raw mut o).cast());
                        scalar(vt, (&raw const o).cast())
                    }
                    _ => {
                        let mut raw = 0u64;
                        _ = SafeArrayGetElement(array, &i, (&raw mut raw).cast());
                        scalar(vt, (&raw const raw).cast())
                    }
                }
            })
            .collect()
    }
}

fn row(object: &IWbemClassObject) -> windows::core::Result<Value> {
    let mut out = Map::new();
    unsafe {
        object.BeginEnumeration(WBEM_FLAG_NONSYSTEM_ONLY.0)?;
        loop {
            let (mut name, mut v) = (BSTR::new(), VARIANT::default());
            object.Next(0, &mut name, &mut v, std::ptr::null_mut(), std::ptr::null_mut())?;
            if name.is_empty() {
                break; // WBEM_S_NO_MORE_DATA is a success code
            }
            out.insert(String::from_utf16_lossy(&name), value(&v));
        }
        object.EndEnumeration()?;
    }
    Ok(Value::Object(out))
}

/// Rows of a WQL query. uint64 and datetime arrive as strings, as WMI delivers them.
pub fn query(namespace: &str, wql: &str) -> Result<Vec<Value>, String> {
    let _com = Com::new();
    let services = connect(namespace).map_err(text)?;
    let flags = WBEM_GENERIC_FLAG_TYPE(WBEM_FLAG_FORWARD_ONLY.0 | WBEM_FLAG_RETURN_IMMEDIATELY.0);
    unsafe {
        let found = services.ExecQuery(&BSTR::from("WQL"), &BSTR::from(wql), flags, None).map_err(text)?;
        authorize(&found).map_err(text)?;
        let mut out = Vec::new();
        loop {
            let (mut object, mut n) = ([None], 0);
            let status = found.Next(ROW_TIMEOUT_MS, &mut object, &mut n);
            status.ok().map_err(text)?;
            if status.0 == WBEM_S_TIMEDOUT.0 {
                return Err("WMI nie odpowiada.".into());
            }
            let [Some(object)] = object else { return Ok(out) };
            out.push(row(&object).map_err(text)?);
        }
    }
}

/// Output of a static method that takes no arguments.
pub fn call(namespace: &str, class: &str, method: &str) -> Result<Value, String> {
    let _com = Com::new();
    let services = connect(namespace).map_err(text)?;
    let mut out = None;
    unsafe {
        services
            .ExecMethod(&BSTR::from(class), &BSTR::from(method), WBEM_GENERIC_FLAG_TYPE(0), None, None, Some(&mut out), None)
            .map_err(text)?;
    }
    out.map_or(Ok(Value::Null), |o| row(&o).map_err(text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_values_arrays_and_errors() {
        let os = query(r"root\cimv2", "SELECT Caption, BuildNumber, MUILanguages, TotalVisibleMemorySize FROM Win32_OperatingSystem").unwrap();
        assert_eq!(os.len(), 1);
        assert!(os[0]["Caption"].as_str().unwrap().contains("Windows"));
        assert!(os[0]["MUILanguages"][0].is_string());
        assert!(os[0]["TotalVisibleMemorySize"].as_str().unwrap().parse::<u64>().unwrap() > 0);
        assert!(query(r"root\cimv2", "SELECT * FROM Win32_NoSuchClass").is_err());
        assert!(query(r"root\nowhere", "SELECT * FROM X").is_err());
        assert!(query(r"root\cimv2", "SELECT Name FROM Win32_Service WHERE Name='no-such-service'").unwrap().is_empty());
    }

    #[test]
    fn reads_embedded_objects() {
        let tasks = query(r"root\Microsoft\Windows\TaskScheduler", "SELECT * FROM MSFT_ScheduledTask").unwrap();
        assert!(tasks.iter().any(|t| t["Actions"][0].is_object()));
    }
}
