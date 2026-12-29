//! A tiny second FPSMAX.exe that exists only while something would stay broken after a crash: frozen
//! programs or a running trace session. Its input closes when FPSMAX dies, and it then cleans up.
use crate::process::{self, Proc};
use crate::util::Lock;
use serde::{Deserialize, Serialize};
use std::io::{BufRead, Write};
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

pub const FLAG: &str = "--guard";

#[derive(Serialize, Deserialize, Default, Clone)]
struct Duty {
    suspended: Vec<Proc>,
    trace: bool,
}

impl Duty {
    fn is_empty(&self) -> bool {
        self.suspended.is_empty() && !self.trace
    }
}

static STATE: Mutex<(Duty, Option<Child>)> = Mutex::new((Duty { suspended: Vec::new(), trace: false }, None));

fn update(change: impl FnOnce(&mut Duty)) {
    let mut state = STATE.l();
    let (duty, child) = &mut *state;
    change(duty);
    if duty.is_empty() && child.is_none() {
        return;
    }
    let line = format!("{}\n", serde_json::to_string(duty).unwrap_or_default());
    let tell = |c: &mut Child| c.stdin.as_mut().is_some_and(|pipe| pipe.write_all(line.as_bytes()).is_ok());
    if !child.as_mut().is_some_and(tell) && !duty.is_empty() {
        *child = spawn().ok();
        // Without a guard the next start still finds the frozen programs in suspended-pids.json
        child.as_mut().map(tell);
    }
    if duty.is_empty() {
        // Dropping the child closes its input; with nothing left to do it just exits
        *child = None;
    }
}

fn spawn() -> std::io::Result<Child> {
    const NO_WINDOW: u32 = 0x0800_0000;
    Command::new(std::env::current_exe()?)
        .arg(FLAG)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(NO_WINDOW)
        .spawn()
}

#[cfg_attr(test, allow(dead_code))]
pub fn add(procs: &[Proc]) {
    update(|d| {
        for p in procs {
            if !d.suspended.contains(p) {
                d.suspended.push(p.clone());
            }
        }
    });
}

/// `failed` are still frozen and stay on the list.
#[cfg_attr(test, allow(dead_code))]
pub fn remove(procs: &[Proc], failed: &[Proc]) {
    update(|d| d.suspended.retain(|p| !procs.contains(p) || failed.contains(p)));
}

pub fn trace(on: bool) {
    update(|d| d.trace = on);
}

/// The second process: remembers the newest list and acts when the pipe breaks.
pub fn run() {
    let lines = std::io::stdin().lock().lines().map_while(Result::ok);
    let duty: Duty = lines.filter_map(|l| serde_json::from_str(&l).ok()).last().unwrap_or_default();
    process::resume(&duty.suspended);
    if duty.trace {
        crate::fps::end_session();
    }
}
