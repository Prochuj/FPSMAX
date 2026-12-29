//! Registry access without starting reg.exe for every value.
use serde::Deserialize;
use serde_json::{Map, Value, json};
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS, WIN32_ERROR};
use windows::Win32::System::Environment::ExpandEnvironmentStringsW;
use windows::Win32::System::Registry::{
    HKEY, HKEY_CLASSES_ROOT, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, HKEY_USERS, KEY_READ, KEY_SET_VALUE, REG_BINARY,
    REG_DWORD, REG_EXPAND_SZ, REG_MULTI_SZ, REG_OPTION_NON_VOLATILE, REG_QWORD, REG_SZ, REG_VALUE_TYPE, RegCloseKey,
    RegCreateKeyExW, RegDeleteTreeW, RegDeleteValueW, RegEnumKeyExW, RegEnumValueW, RegOpenKeyExW, RegQueryValueExW,
    RegSetValueExW,
};
use windows::core::{HSTRING, PCWSTR, PWSTR};

#[derive(Deserialize)]
pub struct Wanted {
    /// Like in reg.exe: HKLM\SOFTWARE\...
    pub key: String,
    /// Also read the values of each direct subkey.
    #[serde(default)]
    pub children: bool,
}

struct Key(HKEY);
impl Drop for Key {
    fn drop(&mut self) {
        unsafe { _ = RegCloseKey(self.0) }
    }
}

fn open(root: HKEY, path: &str) -> Option<Key> {
    let mut key = HKEY::default();
    let r = unsafe { RegOpenKeyExW(root, &HSTRING::from(path), None, KEY_READ, &mut key) };
    (r == ERROR_SUCCESS).then_some(Key(key))
}

fn split(key: &str) -> Option<(HKEY, &str)> {
    let (root, path) = key.split_once('\\')?;
    let root = match root.to_ascii_uppercase().as_str() {
        "HKLM" | "HKEY_LOCAL_MACHINE" => HKEY_LOCAL_MACHINE,
        "HKCU" | "HKEY_CURRENT_USER" => HKEY_CURRENT_USER,
        "HKCR" => HKEY_CLASSES_ROOT,
        "HKU" => HKEY_USERS,
        _ => return None,
    };
    Some((root, path))
}

fn expand(wide: &[u16]) -> String {
    let source: Vec<u16> = wide.iter().copied().chain([0]).collect();
    let mut full = vec![0u16; 32 << 10];
    let n = unsafe { ExpandEnvironmentStringsW(PCWSTR(source.as_ptr()), Some(&mut full)) } as usize;
    String::from_utf16_lossy(if n > 0 && n <= full.len() { &full[..n - 1] } else { wide })
}

fn decode(kind: u32, data: &[u8]) -> Value {
    let wide = || data.as_chunks::<2>().0.iter().map(|b| u16::from_ne_bytes([b[0], b[1]])).collect::<Vec<_>>();
    let first = |w: Vec<u16>| w.into_iter().take_while(|c| *c != 0).collect::<Vec<_>>();
    match REG_VALUE_TYPE(kind) {
        REG_DWORD if data.len() == 4 => json!(u32::from_ne_bytes(data.try_into().unwrap())),
        REG_QWORD if data.len() == 8 => json!(u64::from_ne_bytes(data.try_into().unwrap())),
        REG_SZ => json!(String::from_utf16_lossy(&first(wide()))),
        REG_EXPAND_SZ => json!(expand(&first(wide()))),
        REG_MULTI_SZ => {
            let wide = wide();
            json!(wide.split(|c| *c == 0).take_while(|s| !s.is_empty()).map(String::from_utf16_lossy).collect::<Vec<_>>())
        }
        _ => json!(data),
    }
}

/// Names in lowercase: Windows ignores their case, JSON does not.
fn values(key: &Key) -> Map<String, Value> {
    let (mut out, mut data, mut i) = (Map::new(), vec![0u8; 4 << 10], 0);
    let mut name = vec![0u16; 16384]; // longest possible value name
    loop {
        let (mut chars, mut kind, mut len) = (name.len() as u32, 0u32, data.len() as u32);
        let r = unsafe {
            RegEnumValueW(key.0, i, Some(PWSTR(name.as_mut_ptr())), &mut chars, None, Some(&mut kind), Some(data.as_mut_ptr()), Some(&mut len))
        };
        if r == ERROR_MORE_DATA {
            data = vec![0; (len as usize).max(data.len() * 2)];
            continue;
        }
        if r != ERROR_SUCCESS {
            return out;
        }
        let name = String::from_utf16_lossy(&name[..chars as usize]).to_lowercase();
        out.insert(name, decode(kind, &data[..len as usize]));
        i += 1;
    }
}

fn subkeys(key: &Key) -> Vec<String> {
    let mut out = Vec::new();
    for i in 0.. {
        let mut name = [0u16; 256]; // key names have at most 255 characters
        let mut chars = name.len() as u32;
        let r = unsafe { RegEnumKeyExW(key.0, i, Some(PWSTR(name.as_mut_ptr())), &mut chars, None, None, None, None) };
        if r != ERROR_SUCCESS {
            break;
        }
        out.push(String::from_utf16_lossy(&name[..chars as usize]));
    }
    out
}

/// One entry per wanted key, null when it does not exist or may not be read.
pub fn read(wanted: &[Wanted]) -> Vec<Value> {
    let one = |w: &Wanted| {
        let (root, path) = split(&w.key)?;
        let key = open(root, path)?;
        let mut out = json!({ "values": values(&key) });
        if w.children {
            let children: Map<String, Value> = subkeys(&key)
                .into_iter()
                .filter_map(|name| Some((name.clone(), Value::Object(values(&open(key.0, &name)?)))))
                .collect();
            out["children"] = Value::Object(children);
        }
        Some(out)
    };
    wanted.iter().map(|w| one(w).unwrap_or(Value::Null)).collect()
}

fn done(r: WIN32_ERROR) -> Result<(), String> {
    if r == ERROR_SUCCESS { Ok(()) } else { Err(windows::core::Error::from(r.to_hresult()).message().to_string()) }
}

const TYPES: [(&str, REG_VALUE_TYPE); 6] = [
    ("REG_SZ", REG_SZ),
    ("REG_EXPAND_SZ", REG_EXPAND_SZ),
    ("REG_BINARY", REG_BINARY),
    ("REG_DWORD", REG_DWORD),
    ("REG_MULTI_SZ", REG_MULTI_SZ),
    ("REG_QWORD", REG_QWORD),
];

/// Type and value written the way reg.exe does, because that is what backups of older versions hold.
/// Unlike `read` it does not expand %variables%.
pub fn get(key: &str, name: &str) -> Option<(String, String)> {
    let (root, path) = split(key)?;
    let key = open(root, path)?;
    let name = HSTRING::from(name);
    let (mut kind, mut len) = (REG_VALUE_TYPE::default(), 0u32);
    let mut data = Vec::new();
    loop {
        let at = if data.is_empty() { None } else { Some(data.as_mut_ptr()) };
        match unsafe { RegQueryValueExW(key.0, &name, None, Some(&mut kind), at, Some(&mut len)) } {
            ERROR_SUCCESS if data.len() >= len as usize => break,
            ERROR_SUCCESS | ERROR_MORE_DATA => data = vec![0; len as usize],
            _ => return None,
        }
    }
    data.truncate(len as usize);
    let wide: Vec<u16> = data.as_chunks::<2>().0.iter().map(|b| u16::from_ne_bytes([b[0], b[1]])).collect();
    let value = match kind {
        REG_DWORD if data.len() == 4 => u32::from_ne_bytes(data.try_into().unwrap()).to_string(),
        REG_QWORD if data.len() == 8 => format!("{:#x}", u64::from_ne_bytes(data.try_into().unwrap())),
        REG_SZ | REG_EXPAND_SZ => String::from_utf16_lossy(wide.split(|c| *c == 0).next().unwrap_or(&[])),
        REG_MULTI_SZ => String::from_utf16_lossy(&wide).trim_end_matches('\0').replace('\0', "\\0"),
        _ => data.iter().map(|b| format!("{b:02X}")).collect(),
    };
    let kind = TYPES.iter().find(|t| t.1 == kind).map_or("REG_BINARY", |t| t.0);
    Some((kind.into(), value))
}

fn encode(kind: &str, value: &str) -> Option<(REG_VALUE_TYPE, Vec<u8>)> {
    let number = |v: &str| match v.strip_prefix("0x") {
        Some(hex) => u64::from_str_radix(hex, 16).ok(),
        None => v.parse().ok(),
    };
    let wide = |s: String| s.encode_utf16().flat_map(u16::to_ne_bytes).collect::<Vec<u8>>();
    let kind = TYPES.iter().find(|t| t.0.eq_ignore_ascii_case(kind))?.1;
    let data = match kind {
        REG_DWORD => u32::try_from(number(value)?).ok()?.to_ne_bytes().to_vec(),
        REG_QWORD => number(value)?.to_ne_bytes().to_vec(),
        REG_BINARY if !value.is_ascii() || value.len() % 2 != 0 => return None,
        REG_BINARY => (0..value.len()).step_by(2).map(|i| u8::from_str_radix(&value[i..i + 2], 16).ok()).collect::<Option<_>>()?,
        REG_MULTI_SZ => wide(value.replace("\\0", "\0") + "\0\0"),
        _ => wide(format!("{value}\0")),
    };
    Some((kind, data))
}

/// Creates the key when needed. An empty name is the default value.
pub fn set(key: &str, name: &str, kind: &str, value: &str) -> Result<(), String> {
    let (root, path) = split(key).ok_or("Nieprawidłowy klucz rejestru.")?;
    let (kind, data) = encode(kind, value).ok_or("Nieprawidłowa wartość rejestru.")?;
    let mut key = HKEY::default();
    unsafe {
        done(RegCreateKeyExW(root, &HSTRING::from(path), None, PCWSTR::null(), REG_OPTION_NON_VOLATILE, KEY_SET_VALUE, None, &mut key, None))?;
        let key = Key(key);
        done(RegSetValueExW(key.0, &HSTRING::from(name), None, kind, Some(&data)))
    }
}

/// Something that is already gone counts as deleted.
fn gone(r: WIN32_ERROR) -> Result<(), String> {
    if r == ERROR_FILE_NOT_FOUND || r == ERROR_PATH_NOT_FOUND { Ok(()) } else { done(r) }
}

pub fn delete_value(key: &str, name: &str) -> Result<(), String> {
    let (root, path) = split(key).ok_or("Nieprawidłowy klucz rejestru.")?;
    let mut key = HKEY::default();
    unsafe {
        let r = RegOpenKeyExW(root, &HSTRING::from(path), None, KEY_SET_VALUE, &mut key);
        if r != ERROR_SUCCESS {
            return gone(r);
        }
        let key = Key(key);
        gone(RegDeleteValueW(key.0, &HSTRING::from(name)))
    }
}

/// With everything below it.
pub fn delete_key(key: &str) -> Result<(), String> {
    let (root, path) = split(key).filter(|(_, p)| !p.trim_matches('\\').is_empty()).ok_or("Nieprawidłowy klucz rejestru.")?;
    gone(unsafe { RegDeleteTreeW(root, &HSTRING::from(path)) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_types() {
        let wide = |s: &str| s.encode_utf16().flat_map(u16::to_ne_bytes).collect::<Vec<_>>();
        assert_eq!(decode(REG_DWORD.0, &u32::MAX.to_ne_bytes()), json!(4294967295u32));
        assert_eq!(decode(REG_SZ.0, &wide("%windir%\0śmieci")), json!("%windir%"));
        assert_eq!(decode(REG_EXPAND_SZ.0, &wide("%SystemRoot%\\a\0")), json!(format!("{}\\a", std::env::var("SystemRoot").unwrap())));
        assert_eq!(decode(REG_MULTI_SZ.0, &wide("a\0bc\0\0")), json!(["a", "bc"]));
        assert_eq!(decode(3, &[2, 0]), json!([2, 0]));
    }

    #[test]
    fn reads_values_children_and_missing_keys() {
        let want = |key: &str, children| Wanted { key: key.into(), children };
        let got = read(&[
            want(r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion", false),
            want(r"HKLM\SYSTEM\CurrentControlSet\Services\Tcpip\Parameters", true),
            want(r"HKLM\SOFTWARE\No Such Key", false),
            want("nonsense", false),
        ]);
        assert!(got[0]["values"]["currentbuildnumber"].is_string());
        assert!(got[0].get("children").is_none());
        assert!(got[1]["children"]["Interfaces"].is_object());
        assert!(got[2].is_null() && got[3].is_null());
    }

    #[test]
    fn values_survive_a_round_trip_in_the_format_of_old_backups() {
        let key = format!(r"HKCU\Software\FPSMAX-test-{}", std::process::id());
        for (kind, value) in [
            ("REG_DWORD", "4294967295"),
            ("REG_SZ", "żółć"),
            ("REG_SZ", ""),
            ("REG_EXPAND_SZ", r"%SystemRoot%\x"),
            ("REG_BINARY", "9012038010000000"),
            ("REG_MULTI_SZ", r"a\0bc"),
            ("REG_QWORD", "0x1f"),
        ] {
            set(&key, "v", kind, value).unwrap();
            assert_eq!(get(&key, "v"), Some((kind.into(), value.into())));
        }
        set(&format!(r"{key}\deep"), "", "REG_SZ", "x").unwrap();
        delete_value(&key, "v").unwrap();
        delete_value(&key, "v").unwrap();
        assert_eq!(get(&key, "v"), None);
        delete_key(&key).unwrap();
        delete_key(&key).unwrap();
        assert!(read(&[Wanted { key: key.clone(), children: false }])[0].is_null());
        assert!(delete_key(r"HKCU\").is_err());
        assert!(set(&key, "v", "REG_DWORD", "x").is_err());
    }
}
