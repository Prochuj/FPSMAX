//! FPSMAX engine: one long-lived helper that replaces repeated PowerShell, tasklist and nvidia-smi runs.
//!
//! Protocol: JSON lines. stdin `{"id":1,"cmd":"processes",...}`, stdout `{"id":1,"ok":true,"data":...}`,
//! plus unsolicited `{"event":...}` lines. When stdin closes the app is gone, so everything is undone.
#![windows_subsystem = "windows"] // no console window when started by the app

mod counters;
mod cpu;
mod display;
mod fps;
mod gpu;
mod icon;
mod overlay;
mod process;
mod reg;
mod shell;
mod stats;
mod steam;
mod system;
mod wmi;

use process::Proc;
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex, mpsc::Sender};
use std::time::Duration;
use windows::Win32::Foundation::HMODULE;
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext};
use windows::core::{s, w};

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum Cmd {
    Info,
    Processes,
    /// Registry keys with their values.
    Reg { keys: Vec<reg::Wanted> },
    Wmi { namespace: String, query: String },
    /// Output of a static WMI method without arguments.
    WmiCall { namespace: String, class: String, method: String },
    IsAdmin,
    RecycleBin,
    EmptyRecycleBin,
    /// Processes with load, memory, priority and path.
    ProcessDetails,
    /// Network and disk totals since boot.
    Counters,
    Kill { targets: Vec<Proc> },
    /// Trims background programs and, as administrator, the standby list.
    BoostRam { skip: u32, protected: Vec<String> },
    Services { names: Vec<String> },
    Startup,
    TaskStates { paths: Vec<String> },
    Packages,
    Windows,
    Displays,
    Icons { files: Vec<(String, i32)> },
    Gpu,
    /// Priority and preferred cores for one process.
    Tune { pid: u32, priority: Option<String>, cores: Option<String> },
    /// Logical processors with their core, cache and efficiency class.
    Cpus,
    /// `cpus` holds logical processor numbers.
    ApplyRule { target: Proc, rule: process::Rule, cpus: Option<Vec<u32>> },
    Trim { skip: u32, protected: Vec<String> },
    Suspend { targets: Vec<Proc> },
    Resume { targets: Vec<Proc> },
    /// Closes Steam's interface; `Resume` on the same process brings it back.
    PauseSteam { target: Proc },
    /// Hides the window Steam opens when its interface comes back.
    HideSteam,
    Timer { on: bool },
    FpsStart { pid: u32 },
    FpsStop,
    Capture { seconds: f64 },
    Overlay { config: overlay::Config },
    OverlayRows { rows: Vec<overlay::Row> },
}

#[derive(Default)]
struct Engine {
    suspended: Mutex<Vec<Proc>>,
    sample: Mutex<Option<process::Sample>>,
    sensors: Mutex<Option<gpu::Sensors>>,
    monitor: Mutex<Option<fps::Monitor>>,
    overlay: Mutex<Option<Sender<overlay::Msg>>>,
}

pub fn event(v: Value) {
    // A closed pipe means the app is gone; the stdin loop handles that
    let _ = writeln!(std::io::stdout().lock(), "{v}");
}

/// Returns the resolution Windows granted, in ms.
fn timer(on: bool) -> Result<f64, String> {
    type Set = unsafe extern "system" fn(u32, u8, *mut u32) -> i32;
    unsafe {
        let ntdll: HMODULE = GetModuleHandleW(w!("ntdll.dll")).map_err(|e| e.message().to_string())?;
        let f = GetProcAddress(ntdll, s!("NtSetTimerResolution")).ok_or("NtSetTimerResolution")?;
        let set = std::mem::transmute::<unsafe extern "system" fn() -> isize, Set>(f);
        let mut current = 0;
        let status = set(5000, on as u8, &mut current);
        if on && status < 0 { Err(format!("NTSTATUS {status:#x}")) } else { Ok(current as f64 / 10_000.0) }
    }
}

impl Engine {
    fn show(&self, m: overlay::Msg) {
        if let Some(tx) = self.overlay.lock().unwrap().as_ref() {
            let _ = tx.send(m);
        }
    }

    fn stop_fps(&self) -> Option<stats::Summary> {
        let monitor = self.monitor.lock().unwrap().take()?;
        self.show(overlay::Msg::NoFps);
        monitor.stop()
    }

    fn resume(&self, targets: &[Proc]) -> Value {
        let (resumed, failed) = process::resume(targets);
        self.suspended.lock().unwrap().retain(|p| !targets.contains(p) || failed.contains(p));
        json!({ "resumed": resumed, "failed": failed })
    }

    fn run(self: &Arc<Self>, cmd: Cmd) -> Result<Value, String> {
        Ok(match cmd {
            Cmd::Info => {
                let cpus = cpu::topology();
                json!({
                    "threads": cpus.len(),
                    "hybrid": !cpus.is_empty() && cpu::is_hybrid(&cpus),
                    "performanceThreads": cpu::select(&cpus, "performance-cores").len(),
                })
            }
            Cmd::Processes => json!(process::list()),
            Cmd::Reg { keys } => json!(reg::read(&keys)),
            Cmd::Wmi { namespace, query } => json!(wmi::query(&namespace, &query)?),
            Cmd::WmiCall { namespace, class, method } => wmi::call(&namespace, &class, &method)?,
            Cmd::IsAdmin => json!(shell::is_admin()),
            Cmd::RecycleBin => json!(shell::bin()?),
            Cmd::EmptyRecycleBin => json!(shell::empty_bin()?),
            Cmd::ProcessDetails => json!(process::details(&mut self.sample.lock().unwrap())?),
            Cmd::Counters => json!({ "net": counters::net(), "disks": counters::disks() }),
            Cmd::Kill { targets } => {
                let (killed, failed) = process::kill(&targets);
                json!({ "killed": killed, "failed": failed })
            }
            Cmd::BoostRam { skip, protected } => {
                let (trimmed, freed) = process::trim(skip, &protected, 8 << 20);
                json!({ "trimmed": trimmed, "freedBytes": freed, "standbyFreedBytes": process::purge_standby() })
            }
            Cmd::Services { names } => json!(system::services(&names)?),
            Cmd::Startup => json!({ "run": system::run_entries(), "tasks": system::logon_tasks()? }),
            Cmd::TaskStates { paths } => json!(system::task_states(&paths)?),
            Cmd::Packages => json!(system::packages()?),
            Cmd::Windows => json!(process::windows()),
            Cmd::Displays => json!(display::list()),
            Cmd::Icons { files } => {
                let hex = |b: Vec<u8>| b.iter().map(|v| format!("{v:02x}")).collect::<String>();
                json!(files.iter().map(|(path, index)| icon::read(path, *index).map(hex)).collect::<Vec<_>>())
            }
            Cmd::Gpu => json!(self.sensors.lock().unwrap().get_or_insert_with(gpu::Sensors::open).read()),
            Cmd::Tune { pid, priority, cores } => {
                let priority = priority.map(|p| process::set_priority(pid, &p));
                let cores = cores.map(|profile| {
                    let ids = cpu::select(&cpu::topology(), &profile);
                    process::set_cpu_sets(pid, &ids).map(|_| ids.len())
                });
                json!({
                    "priority": matches!(priority, Some(Ok(_))),
                    "cores": cores.as_ref().and_then(|c| c.as_ref().ok()),
                    "error": priority.and_then(Result::err).or(cores.and_then(Result::err)),
                })
            }
            Cmd::Cpus => json!(cpu::topology()),
            Cmd::ApplyRule { target, mut rule, cpus } => {
                rule.cpu_sets = cpus.as_ref().map(|c| cpu::ids(&cpu::topology(), c));
                // An empty list would mean "all of them", the opposite of what the rule says
                let unknown = cpus.is_some_and(|c| !c.is_empty()) && rule.cpu_sets.as_ref().is_some_and(Vec::is_empty);
                if unknown {
                    rule.cpu_sets = None;
                }
                let mut failed = process::apply_rule(&target, &rule);
                if let Some(f) = failed.as_mut().filter(|_| unknown) {
                    f.push(("cpus", "Ten procesor nie ma wątków zapisanych w regule.".into()));
                }
                json!(failed)
            }
            Cmd::Trim { skip, protected } => json!(process::trim(skip, &protected, 40 << 20).0),
            Cmd::Suspend { targets } => {
                let done = process::suspend(&targets);
                self.suspended.lock().unwrap().extend(done.iter().cloned());
                json!(done)
            }
            Cmd::Resume { targets } => self.resume(&targets),
            Cmd::PauseSteam { target } => {
                let mut suspended = self.suspended.lock().unwrap();
                steam::pause(&target)?;
                if !suspended.contains(&target) {
                    suspended.push(target);
                }
                Value::Null
            }
            Cmd::HideSteam => json!(steam::hide_first_window()),
            Cmd::Timer { on } => json!(timer(on)?),
            Cmd::FpsStart { pid } => {
                self.stop_fps();
                let (me, on_focus) = (Arc::downgrade(self), Arc::downgrade(self));
                let monitor = fps::Monitor::start(pid, move |live| {
                    if let Some(me) = me.upgrade() {
                        me.show(overlay::Msg::Fps { fps: live.fps, low1: live.low1_fps, graph: live.graph.clone() });
                    }
                    let mut v = json!(live);
                    v["event"] = json!("fps");
                    event(v);
                }, move |focused| {
                    if let Some(me) = on_focus.upgrade().filter(|_| !focused) {
                        me.show(overlay::Msg::NoFps);
                    }
                    event(json!({ "event": "fps_focus", "pid": pid, "focused": focused }));
                })?;
                *self.monitor.lock().unwrap() = Some(monitor);
                Value::Null
            }
            Cmd::FpsStop => json!(self.stop_fps()),
            Cmd::Capture { seconds } => {
                let length = Duration::from_secs_f64(seconds.clamp(1.0, 600.0));
                let pid = {
                    let m = self.monitor.lock().unwrap();
                    let m = m.as_ref().ok_or("Pomiar FPS nie działa.")?;
                    m.begin_capture(length);
                    m.pid
                };
                std::thread::sleep(length + fps::DELIVERY);
                let m = self.monitor.lock().unwrap();
                let m = m.as_ref().filter(|m| m.pid == pid).ok_or("Gra została zamknięta w trakcie pomiaru.")?;
                let run = m.end_capture().filter(|r| r.seconds >= length.as_secs_f64() * 0.9);
                json!(run.ok_or("Gra nie była cały czas na pierwszym planie. Powtórz przebieg.")?)
            }
            Cmd::Overlay { config } => {
                self.overlay.lock().unwrap().get_or_insert_with(overlay::spawn);
                self.show(overlay::Msg::Config(config));
                Value::Null
            }
            Cmd::OverlayRows { rows } => {
                self.show(overlay::Msg::Rows(rows));
                Value::Null
            }
        })
    }
}

fn main() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    let engine = Arc::new(Engine::default());
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let Ok(raw) = serde_json::from_str::<Value>(&line) else { continue };
        let id = raw["id"].clone();
        let engine = engine.clone();
        let work = move || {
            let result = serde_json::from_value::<Cmd>(raw).map_err(|e| e.to_string()).and_then(|c| engine.run(c));
            event(match result {
                Ok(data) => json!({ "id": id, "ok": true, "data": data }),
                Err(error) => json!({ "id": id, "ok": false, "error": error }),
            });
        };
        // A capture lasts minutes and must not hold up the rest
        std::thread::spawn(work);
    }
    // The app closed or crashed: leave nothing frozen and no trace session behind
    let frozen = engine.suspended.lock().unwrap().clone();
    process::resume(&frozen);
    engine.stop_fps();
}
