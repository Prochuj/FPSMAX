//! The one door to everything that changes Windows. In tests it leads to a fake computer: registry writes
//! land in a map, commands are only written down and folders sit in a sandbox.
use crate::process::{self, Detail, Proc};
use crate::{reg, system, wmi};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::io::Read;
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const CIMV2: &str = r"root\cimv2";
pub const NET: &str = r"root\StandardCimv2";
pub const STORAGE: &str = r"root\Microsoft\Windows\Storage";

const NO_WINDOW: u32 = 0x0800_0000;

#[derive(Default, Debug)]
pub struct Out {
    pub stdout: String,
    pub stderr: String,
    pub code: i32,
}

impl Out {
    pub fn ok(&self) -> bool {
        self.code == 0
    }
    /// What to show or search when it failed.
    pub fn error(&self) -> String {
        let text = [self.stderr.trim(), self.stdout.trim()].into_iter().find(|t| !t.is_empty()).unwrap_or("");
        if text.is_empty() { format!("Kod błędu {}", self.code) } else { text.chars().take(600).collect() }
    }
}

/// Windows' own tools by full path: FPSMAX runs elevated, so a look-alike found on PATH must never start.
pub fn tool(name: &str) -> std::path::PathBuf {
    let root = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into()));
    match name {
        "powershell.exe" => root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
        "explorer.exe" => root.join(name),
        "winget.exe" => crate::util::env_dir("LOCALAPPDATA").join(r"Microsoft\WindowsApps").join(name),
        _ => root.join("System32").join(name),
    }
}

/// Console programs write in the OEM code page unless they know better; sfc writes UTF-16.
fn decode(bytes: &[u8]) -> String {
    use windows::Win32::Globalization::{CP_OEMCP, MULTI_BYTE_TO_WIDE_CHAR_FLAGS, MultiByteToWideChar};
    let start = &bytes[..bytes.len().min(200)];
    if start.iter().filter(|b| **b == 0).count() * 4 > start.len() {
        let units: Vec<u16> = bytes.as_chunks::<2>().0.iter().map(|b| u16::from_le_bytes([b[0], b[1]])).collect();
        return String::from_utf16_lossy(&units);
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    let mut wide = vec![0u16; bytes.len()];
    let n = unsafe { MultiByteToWideChar(CP_OEMCP, MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0), bytes, Some(&mut wide)) };
    String::from_utf16_lossy(&wide[..n.max(0) as usize])
}

/// Runs a program without a window. Err only when it could not start or ran out of time.
#[cfg_attr(test, allow(dead_code))]
fn spawn_and_wait(program: &std::path::Path, args: &[&str], limit: Duration) -> Result<Out, String> {
    let mut child = Command::new(program)
        .args(args)
        .creation_flags(NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Nie udało się uruchomić {}: {e}", program.display()))?;
    let drain = |mut pipe: Box<dyn Read + Send>| {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            let _ = tx.send(buf);
        });
        rx
    };
    let (out, err) = (drain(Box::new(child.stdout.take().unwrap())), drain(Box::new(child.stderr.take().unwrap())));
    let end = Instant::now() + limit;
    let mut nap = Duration::from_millis(2);
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if Instant::now() >= end {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("Przekroczono limit czasu ({} s).", limit.as_secs()));
        }
        std::thread::sleep(nap);
        nap = (nap * 2).min(Duration::from_millis(50));
    };
    // A grandchild may keep the pipe open; do not wait for it
    let text = |rx: std::sync::mpsc::Receiver<Vec<u8>>| rx.recv_timeout(Duration::from_secs(2)).map(|b| decode(&b)).unwrap_or_default();
    Ok(Out { stdout: text(out), stderr: text(err), code: status.code().unwrap_or(-1) })
}

/// The exit code is for the caller to judge.
pub fn run_any(name: &str, args: &[&str], seconds: u64) -> Result<Out, String> {
    #[cfg(test)]
    {
        let _ = seconds;
        fake::command(&format!("{name} {}", args.join(" ")))
    }
    #[cfg(not(test))]
    spawn_and_wait(&tool(name), args, Duration::from_secs(seconds))
}

/// Like `run_any`, but a failing exit code is an error too.
pub fn run(name: &str, args: &[&str], seconds: u64) -> Result<Out, String> {
    let out = run_any(name, args, seconds)?;
    if out.ok() { Ok(out) } else { Err(out.error()) }
}

pub fn powershell(script: &str, seconds: u64) -> Result<Out, String> {
    // Without this PowerShell writes in the OEM code page and loses characters
    let script = format!("[Console]::OutputEncoding = [Text.Encoding]::UTF8; {script}");
    run("powershell.exe", &["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &script], seconds)
}

/// A PowerShell string literal.
pub fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

// --- Registry ---

/// Values of one registry key. Names are matched without case.
#[derive(Default, Clone, Debug)]
pub struct Key {
    pub values: Map<String, Value>,
    pub children: Vec<(String, Map<String, Value>)>,
}

pub fn field<'a>(values: &'a Map<String, Value>, name: &str) -> &'a Value {
    values.get(&name.to_lowercase()).unwrap_or(&Value::Null)
}

impl Key {
    pub fn get(&self, name: &str) -> &Value {
        field(&self.values, name)
    }
    pub fn num(&self, name: &str) -> Option<f64> {
        crate::util::num(self.get(name))
    }
    pub fn str(&self, name: &str) -> String {
        crate::util::text(self.get(name))
    }
}

fn read_keys(keys: &[&str], children: bool) -> Vec<Option<Key>> {
    #[cfg(test)]
    {
        let _ = (reg::read, children);
        keys.iter().map(|k| fake::key(k)).collect()
    }
    #[cfg(not(test))]
    {
        let wanted: Vec<_> = keys.iter().map(|k| reg::Wanted { key: k.to_string(), children }).collect();
        let object = |v: &mut Value| match v.take() {
            Value::Object(m) => m,
            _ => Map::new(),
        };
        reg::read(&wanted)
            .into_iter()
            .map(|mut v| {
                v.is_object().then(|| Key {
                    values: object(&mut v["values"]),
                    children: object(&mut v["children"]).into_iter().map(|(name, mut v)| (name, object(&mut v))).collect(),
                })
            })
            .collect()
    }
}

/// None for a key that is missing or unreadable.
pub fn keys(keys: &[&str]) -> Vec<Option<Key>> {
    read_keys(keys, false)
}

pub fn key(path: &str) -> Option<Key> {
    keys(&[path]).remove(0)
}

/// Also reads the values of every direct subkey.
pub fn key_with_children(path: &str) -> Option<Key> {
    read_keys(&[path], true).remove(0)
}

pub fn reg_value(path: &str, name: &str) -> Value {
    key(path).map_or(Value::Null, |k| k.get(name).clone())
}

pub fn reg_get(key: &str, name: &str) -> Option<(String, String)> {
    #[cfg(test)]
    {
        let _ = reg::get;
        fake::STATE.lock().unwrap().registry.get(&fake::id(key, name)).cloned()
    }
    #[cfg(not(test))]
    reg::get(key, name)
}

pub fn reg_set(key: &str, name: &str, kind: &str, value: &str) -> Result<(), String> {
    #[cfg(test)]
    {
        let _ = reg::set;
        fake::command(&format!("reg set {key}|{name}"))?;
        fake::STATE.lock().unwrap().registry.insert(fake::id(key, name), (kind.into(), value.into()));
        Ok(())
    }
    #[cfg(not(test))]
    reg::set(key, name, kind, value)
}

pub fn reg_delete_value(key: &str, name: &str) -> Result<(), String> {
    #[cfg(test)]
    {
        let _ = reg::delete_value;
        fake::command(&format!("reg delete {key}|{name}"))?;
        fake::STATE.lock().unwrap().registry.remove(&fake::id(key, name));
        Ok(())
    }
    #[cfg(not(test))]
    reg::delete_value(key, name)
}

pub fn reg_delete_key(key: &str) -> Result<(), String> {
    #[cfg(test)]
    {
        let _ = reg::delete_key;
        fake::command(&format!("reg delete-key {key}"))?;
        let prefix = key.to_lowercase();
        fake::STATE.lock().unwrap().registry.retain(|k, _| !k.starts_with(&prefix));
        Ok(())
    }
    #[cfg(not(test))]
    reg::delete_key(key)
}

// --- WMI ---

/// WMI providers sometimes hang for good, so the question is asked from a thread that can be left behind.
fn within<T: Send + 'static>(seconds: u64, what: &str, work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || tx.send(work()));
    rx.recv_timeout(Duration::from_secs(seconds)).unwrap_or_else(|_| Err(format!("Windows nie odpowiedział na „{what}”.")))
}

/// uint64 and datetime ("20261117000000.000000-000") properties arrive as strings.
pub fn wmi(namespace: &str, query: &str) -> Result<Vec<Value>, String> {
    if cfg!(test) {
        return Ok(Vec::new());
    }
    let (ns, wql) = (namespace.to_string(), query.to_string());
    within(15, query, move || wmi::query(&ns, &wql))
}

pub fn wmi_call(namespace: &str, class: &str, method: &str) -> Result<Value, String> {
    if cfg!(test) {
        return Err("test".into());
    }
    let (ns, c, m) = (namespace.to_string(), class.to_string(), method.to_string());
    within(15, method, move || wmi::call(&ns, &c, &m))
}

// --- Services and scheduled tasks ---

pub fn services(names: &[&str]) -> BTreeMap<String, system::ServiceState> {
    system::services(&names.iter().map(|n| n.to_string()).collect::<Vec<_>>()).unwrap_or_default()
}

/// "Automatic", "Manual" or "Disabled".
pub fn service_set_start(name: &str, start: &str) -> Result<(), String> {
    #[cfg(test)]
    {
        let _ = system::set_service_start;
        fake::command(&format!("service config {name} {start}")).map(|_| ())
    }
    #[cfg(not(test))]
    system::set_service_start(name, start)
}

pub fn service_run(name: &str, on: bool) -> Result<(), String> {
    #[cfg(test)]
    {
        let _ = system::run_service;
        fake::command(&format!("service {} {name}", if on { "start" } else { "stop" })).map(|_| ())
    }
    #[cfg(not(test))]
    system::run_service(name, on)
}

pub fn task_states(paths: &[&str]) -> BTreeMap<String, &'static str> {
    if cfg!(test) {
        return paths.iter().map(|p| (p.to_string(), "Ready")).collect();
    }
    system::task_states(&paths.iter().map(|p| p.to_string()).collect::<Vec<_>>()).unwrap_or_default()
}

pub fn task_enable(path: &str, enabled: bool) -> Result<(), String> {
    #[cfg(test)]
    {
        let _ = system::enable_task;
        fake::command(&format!("task {} {path}", if enabled { "enable" } else { "disable" })).map(|_| ())
    }
    #[cfg(not(test))]
    system::enable_task(path, enabled)
}

// --- Running programs ---

pub fn processes() -> Vec<Proc> {
    #[cfg(test)]
    return fake::STATE.lock().unwrap().processes.iter().map(|(name, pid, _)| Proc { name: name.to_string(), pid: *pid }).collect();
    #[cfg(not(test))]
    process::list()
}

/// With load since the previous call.
pub fn process_details() -> Result<Vec<Detail>, String> {
    #[cfg(test)]
    {
        let detail = |(name, pid, memory): &(&str, u32, u64)| Detail { name: name.to_string(), pid: *pid, memory_bytes: *memory, ..Default::default() };
        Ok(fake::STATE.lock().unwrap().processes.iter().map(detail).collect())
    }
    #[cfg(not(test))]
    {
        static LAST: std::sync::Mutex<Option<process::Sample>> = std::sync::Mutex::new(None);
        process::details(&mut crate::util::Lock::l(&LAST))
    }
}

#[cfg(test)]
fn fake_each(what: &str, wanted: &[Proc]) -> (Vec<Proc>, Vec<Proc>) {
    let now = processes();
    wanted.iter().filter(|w| now.contains(w)).cloned().partition(|p| fake::command(&format!("{what} {} {}", p.name, p.pid)).is_ok())
}

/// Returns those that were stopped. The guard thaws them if FPSMAX dies.
pub fn suspend(wanted: &[Proc]) -> Vec<Proc> {
    #[cfg(test)]
    return fake_each("suspend", wanted).0;
    #[cfg(not(test))]
    {
        crate::guard::add(wanted);
        let done = process::suspend(wanted);
        let refused: Vec<Proc> = wanted.iter().filter(|p| !done.contains(p)).cloned().collect();
        crate::guard::remove(&refused, &[]);
        done
    }
}

/// Returns (resumed, alive but refused).
pub fn resume(wanted: &[Proc]) -> (Vec<Proc>, Vec<Proc>) {
    #[cfg(test)]
    return fake_each("resume", wanted);
    #[cfg(not(test))]
    {
        let (resumed, failed) = process::resume(wanted);
        crate::guard::remove(wanted, &failed);
        (resumed, failed)
    }
}

/// Closes Steam's interface; `resume` on the same process brings it back.
pub fn pause_steam(steam: &Proc) -> Result<(), String> {
    #[cfg(test)]
    return fake::command(&format!("pause-steam {}", steam.pid)).map(|_| ());
    #[cfg(not(test))]
    {
        let steam = std::slice::from_ref(steam);
        crate::guard::add(steam);
        crate::steam::pause(&steam[0]).inspect_err(|_| crate::guard::remove(steam, &[]))
    }
}

/// Hides the window Steam opens when its interface comes back, which takes a few seconds.
pub fn hide_steam() {
    if !cfg!(test) {
        std::thread::spawn(crate::steam::hide_first_window);
    }
}

pub fn is_running(pid: u32) -> bool {
    if cfg!(test) { processes().iter().any(|p| p.pid == pid) } else { process::is_running(pid) }
}

/// See `process::apply_rule`.
pub fn apply_rule(target: &Proc, rule: &process::Rule) -> Option<Vec<(&'static str, String)>> {
    #[cfg(test)]
    return processes().iter().any(|p| p.pid == target.pid).then(|| {
        let _ = fake::command(&format!("rule {} {}", target.pid, rule.priority.as_deref().unwrap_or("-")));
        Vec::new()
    });
    #[cfg(not(test))]
    process::apply_rule(target, rule)
}

/// Asks Windows for its finest timer, or takes the request back. Returns the granted resolution in ms.
pub fn timer(on: bool) -> Result<f64, String> {
    #[cfg(test)]
    return fake::command(&format!("timer {on}")).map(|_| 0.5);
    #[cfg(not(test))]
    process::timer(on)
}

/// Returns (ended, (alive, why)).
pub fn kill(wanted: &[Proc]) -> (Vec<Proc>, Vec<process::Failed>) {
    #[cfg(test)]
    return (fake_each("kill", wanted).0, vec![]);
    #[cfg(not(test))]
    process::kill(wanted)
}

pub fn set_priority(pid: u32, level: &str) -> Result<(), String> {
    #[cfg(test)]
    return fake::command(&format!("priority {pid} {level}")).map(|_| ());
    #[cfg(not(test))]
    process::set_priority(pid, level)
}

/// Returns how many logical processors the program was limited to; 0 means all.
pub fn set_cores(pid: u32, profile: &str) -> Result<usize, String> {
    #[cfg(test)]
    return fake::command(&format!("cores {pid} {profile}")).map(|_| 0);
    #[cfg(not(test))]
    {
        let ids = crate::cpu::select(&crate::cpu::topology(), profile);
        process::set_cpu_sets(pid, &ids).map(|_| ids.len())
    }
}

/// Returns (programs, bytes that left their working sets).
pub fn trim(skip: u32, protected: &[&str], min_bytes: usize) -> (u32, u64) {
    if cfg!(test) {
        return (0, 0);
    }
    process::trim(skip, protected, min_bytes)
}

pub fn purge_standby() -> Option<u64> {
    if cfg!(test) { None } else { process::purge_standby() }
}

// --- Power plans ---

pub use crate::power::{active as power_active, list as power_list, read as power_read};

/// "SCHEME_CURRENT", the way backups of older versions name it, or a GUID.
fn scheme(name: &str) -> Result<String, String> {
    if name.is_empty() || name.eq_ignore_ascii_case("SCHEME_CURRENT") {
        return power_active().ok_or("Nie udało się odczytać planu zasilania.".into());
    }
    Ok(name.to_string())
}

pub fn power_activate(guid: &str) -> Result<(), String> {
    #[cfg(test)]
    {
        let _ = crate::power::activate;
        fake::command(&format!("power activate {guid}")).map(|_| ())
    }
    #[cfg(not(test))]
    crate::power::activate(&scheme(guid)?)
}

/// Writes one setting and makes Windows use it at once.
pub fn power_write(guid: &str, subgroup: &str, setting: &str, ac: Option<u32>, dc: Option<u32>) -> Result<(), String> {
    let guid = scheme(guid)?;
    #[cfg(test)]
    {
        let _ = crate::power::write;
        fake::command(&format!("power write {guid} {subgroup} {setting} {ac:?} {dc:?}")).map(|_| ())
    }
    #[cfg(not(test))]
    {
        crate::power::write(&guid, subgroup, setting, ac, dc)?;
        if power_active().as_deref() == Some(guid.to_lowercase().as_str()) {
            crate::power::activate(&guid)?;
        }
        Ok(())
    }
}

/// Returns the GUID of the copy.
pub fn power_duplicate(guid: &str) -> Result<String, String> {
    #[cfg(test)]
    {
        let _ = crate::power::duplicate;
        fake::command(&format!("power duplicate {guid}")).map(|_| guid.to_string())
    }
    #[cfg(not(test))]
    crate::power::duplicate(guid)
}

/// Makes running programs notice changed mouse, keyboard and visual settings.
pub fn refresh_user_settings() {
    let _ = run("rundll32.exe", &["user32.dll,UpdatePerUserSystemParameters", "1", "True"], 3);
}

#[cfg(test)]
pub fn sandbox() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("fpsmax-test-{}", std::process::id()))
}

#[cfg(test)]
pub mod fake {
    use super::*;
    use std::sync::{Mutex, MutexGuard};

    pub struct State {
        pub calls: Vec<String>,
        pub registry: BTreeMap<String, (String, String)>,
        /// (name, PID, bytes of memory)
        pub processes: Vec<(&'static str, u32, u64)>,
        /// Answer to a command; Err makes it fail.
        pub answer: fn(&str) -> Result<String, String>,
    }
    pub static STATE: Mutex<State> =
        Mutex::new(State { calls: Vec::new(), registry: BTreeMap::new(), processes: Vec::new(), answer: |_| Ok(String::new()) });
    static TURN: Mutex<()> = Mutex::new(());

    /// Tests of the services share one fake computer, so they take turns.
    pub fn turn() -> MutexGuard<'static, ()> {
        let turn = TURN.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        STATE.clear_poison();
        let mut s = STATE.lock().unwrap();
        s.calls.clear();
        s.registry.clear();
        s.processes.clear();
        s.answer = |_| Ok(String::new());
        std::fs::create_dir_all(crate::util::data_dir()).unwrap();
        turn
    }

    pub fn id(key: &str, name: &str) -> String {
        format!("{}|{}", key.to_lowercase(), name.to_lowercase())
    }

    pub fn command(line: &str) -> Result<Out, String> {
        let answer = {
            let mut s = STATE.lock().unwrap();
            s.calls.push(line.to_string());
            s.answer
        };
        answer(line).map(|stdout| Out { stdout, ..Default::default() })
    }

    pub fn ran(part: &str) -> bool {
        STATE.lock().unwrap().calls.iter().any(|c| c.contains(part))
    }

    pub fn key(path: &str) -> Option<Key> {
        let prefix = id(path, "");
        let values: Map<String, Value> = STATE
            .lock()
            .unwrap()
            .registry
            .iter()
            .filter_map(|(k, (kind, v))| {
                let name = k.strip_prefix(&prefix)?;
                let value = if kind == "REG_DWORD" { v.parse::<u64>().ok()?.into() } else { v.clone().into() };
                Some((name.to_string(), value))
            })
            .collect();
        (!values.is_empty()).then(|| Key { values, children: Vec::new() })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_code_and_timeout_are_reported() {
        let cmd = tool("cmd.exe");
        let out = spawn_and_wait(&cmd, &["/c", "echo hej& exit 3"], Duration::from_secs(10)).unwrap();
        assert_eq!((out.stdout.trim(), out.code), ("hej", 3));
        let started = Instant::now();
        assert!(spawn_and_wait(&tool("ping.exe"), &["-n", "20", "127.0.0.1"], Duration::from_millis(300)).is_err());
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn quoting_leaves_no_way_out_of_the_string() {
        assert_eq!(quote("Tom's $(calc)"), "'Tom''s $(calc)'");
    }
}
