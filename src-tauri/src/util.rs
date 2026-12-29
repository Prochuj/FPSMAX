//! Small helpers shared by every service.
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub trait Lock<T> {
    /// A panic in one command must not take the others down with it.
    fn l(&self) -> MutexGuard<'_, T>;
}
impl<T> Lock<T> for Mutex<T> {
    fn l(&self) -> MutexGuard<'_, T> {
        self.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// What the window gets back from anything that changes the system.
#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    pub success: bool,
    pub message: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub requires_admin: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub requires_reboot: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
}

impl Action {
    pub fn new(success: bool, message: impl Into<String>) -> Self {
        Action { success, message: message.into(), ..Default::default() }
    }
    pub fn ok(message: impl Into<String>) -> Self {
        Self::new(true, message)
    }
    pub fn fail(message: impl Into<String>) -> Self {
        Self::new(false, message)
    }
    /// Refused because FPSMAX does not run as administrator.
    pub fn admin(message: impl Into<String>) -> Self {
        Action { requires_admin: true, ..Self::fail(message) }
    }
    pub fn details(mut self, details: impl Into<String>) -> Self {
        self.details = Some(details.into());
        self
    }
    pub fn reboot(mut self) -> Self {
        self.requires_reboot = true;
        self
    }
}

/// Keeps a slow answer for a while. The lock is held while it is being computed, so callers
/// that arrive in the meantime wait for the same answer instead of computing their own.
pub struct Cache<T>(Mutex<Option<(Instant, T)>>, Duration);

impl<T: Clone> Cache<T> {
    pub const fn new(ttl: Duration) -> Self {
        Cache(Mutex::new(None), ttl)
    }
    pub fn get(&self, compute: impl FnOnce() -> T) -> T {
        self.try_get(|| Ok::<_, ()>(compute())).unwrap()
    }
    /// Errors are not kept.
    pub fn try_get<E>(&self, compute: impl FnOnce() -> Result<T, E>) -> Result<T, E> {
        let mut slot = self.0.l();
        if let Some((at, v)) = slot.as_ref().filter(|(at, _)| at.elapsed() < self.1) {
            let _ = at;
            return Ok(v.clone());
        }
        let v = compute()?;
        *slot = Some((Instant::now(), v.clone()));
        Ok(v)
    }
    pub fn clear(&self) {
        *self.0.l() = None;
    }
    /// Corrects a kept answer after a change instead of computing it again.
    pub fn update(&self, change: impl FnOnce(&mut T)) {
        if let Some((_, v)) = self.0.l().as_mut() {
            change(v);
        }
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// "2026-12-29T10:15:30.123Z", the format JavaScript's toISOString gives.
pub fn iso(ms: u64) -> String {
    let (days, rest) = ((ms / 86_400_000) as i64, ms % 86_400_000);
    // Days since 1970 to a date, after Howard Hinnant's civil_from_days
    let z = days + 719_468;
    let (era, doe) = (z.div_euclid(146_097), z.rem_euclid(146_097));
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let y = yoe + era * 400 + i64::from(m <= 2);
    let (h, min, s) = (rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60);
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{min:02}:{s:02}.{:03}Z", rest % 1000)
}

pub fn now_iso() -> String {
    iso(now_ms())
}

/// Local time as "HH:MM:SS".
pub fn clock() -> String {
    let t = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    format!("{:02}:{:02}:{:02}", t.wHour, t.wMinute, t.wSecond)
}

pub fn file_time_iso(t: std::io::Result<SystemTime>) -> String {
    iso(t.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64))
}

/// Unique within this computer: time, process and a counter.
pub fn new_id(prefix: &str) -> String {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("{prefix}-{}-{:x}{n:03x}", now_ms(), std::process::id())
}

/// Folder from an environment variable; tests get their own instead of the user's.
pub fn env_dir(name: &str) -> PathBuf {
    #[cfg(test)]
    {
        crate::os::sandbox().join(name.to_uppercase())
    }
    #[cfg(not(test))]
    PathBuf::from(std::env::var_os(name).unwrap_or_default())
}

pub fn home() -> PathBuf {
    env_dir("USERPROFILE")
}

/// Settings, backups and logs, the same place earlier versions used.
pub fn data_dir() -> PathBuf {
    env_dir("APPDATA").join("FPSMAX")
}

pub fn read_json<T: DeserializeOwned>(path: &Path) -> Option<T> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// Goes through a temporary file, so a crash in the middle cannot leave half a file behind.
pub fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let mut file = std::fs::File::create(&tmp)?;
    file.write_all(data)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&tmp, path).or_else(|_| {
        let _ = std::fs::remove_file(&tmp);
        std::fs::write(path, data)
    })
}

pub fn write_json(path: &Path, value: &impl Serialize) -> std::io::Result<()> {
    write_atomic(path, &serde_json::to_vec_pretty(value)?)
}

/// `base` with the fields present in `patch` replaced; unusable values leave everything as it was.
pub fn merged<T: Serialize + DeserializeOwned + Clone>(base: &T, patch: &Value) -> T {
    let mut all = serde_json::to_value(base).unwrap_or_default();
    if let (Some(all), Some(patch)) = (all.as_object_mut(), patch.as_object()) {
        for (k, v) in patch {
            match (all.get_mut(k).and_then(Value::as_object_mut), v.as_object()) {
                (Some(inner), Some(v)) => inner.extend(v.clone()),
                _ => {
                    all.insert(k.clone(), v.clone());
                }
            }
        }
    }
    serde_json::from_value(all).unwrap_or_else(|_| base.clone())
}

/// Text of a JSON value as JavaScript's String() would print simple values; empty for null.
pub fn text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        v => v.to_string(),
    }
}

/// Number from a JSON number or a numeric string (WMI sends uint64 as text).
pub fn num(v: &Value) -> Option<f64> {
    v.as_f64().or_else(|| v.as_str()?.trim().parse().ok())
}

pub fn mb(bytes: u64) -> f64 {
    bytes as f64 / 1_048_576.0
}

/// "12.3 MB"
pub fn size_text(bytes: u64) -> String {
    let (mut v, mut unit) = (bytes as f64, "B");
    for next in ["KB", "MB", "GB", "TB"] {
        if v < 1024.0 {
            break;
        }
        (v, unit) = (v / 1024.0, next);
    }
    if bytes == 0 || v >= 100.0 { format!("{v:.0} {unit}") } else { format!("{v:.1} {unit}") }
}

pub fn base64(data: &[u8]) -> String {
    const LETTERS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            out.push(if i <= c.len() { LETTERS[(n >> (18 - 6 * i)) as usize & 63] as char } else { '=' });
        }
    }
    out
}

/// The end of a long text, at most `max` characters.
pub fn tail(s: &str, max: usize) -> String {
    let s = s.trim();
    s.chars().skip(s.chars().count().saturating_sub(max)).collect()
}

/// Numeric registry value.
pub fn reg_num(key: &str, name: &str) -> Option<f64> {
    num(&crate::os::reg_value(key, name))
}

/// Case-insensitive "contains any of".
pub fn has_any(haystack: &str, needles: &[&str]) -> bool {
    let h = haystack.to_lowercase();
    needles.iter().any(|n| h.contains(&n.to_lowercase()))
}

/// Runs the jobs at the same time and returns their results in order.
pub fn parallel<I: Sync, O: Send>(items: &[I], work: impl Fn(&I) -> O + Sync) -> Vec<O> {
    std::thread::scope(|s| {
        let jobs: Vec<_> = items.iter().map(|i| s.spawn(|| work(i))).collect();
        jobs.into_iter().map(|j| j.join().unwrap_or_else(|p| std::panic::resume_unwind(p))).collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn dates_match_javascript() {
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_709_210_096_789), "2024-02-29T12:34:56.789Z");
        assert_eq!(iso(1_798_761_599_999), "2026-12-31T23:59:59.999Z");
    }

    #[test]
    fn base64_matches_the_standard() {
        assert_eq!(["", "f", "fo", "foo", "foob"].map(|s| base64(s.as_bytes())), ["", "Zg==", "Zm8=", "Zm9v", "Zm9vYg=="]);
    }

    #[test]
    fn a_patch_changes_only_what_it_names() {
        #[derive(Serialize, serde::Deserialize, Clone, PartialEq, Debug)]
        struct S {
            a: u32,
            b: Inner,
        }
        #[derive(Serialize, serde::Deserialize, Clone, PartialEq, Debug)]
        struct Inner {
            c: u32,
            d: u32,
        }
        let s = S { a: 1, b: Inner { c: 2, d: 3 } };
        assert_eq!(merged(&s, &json!({ "b": { "d": 9 } })), S { a: 1, b: Inner { c: 2, d: 9 } });
        assert_eq!(merged(&s, &json!({ "a": "nonsense" })), s);
    }
}
