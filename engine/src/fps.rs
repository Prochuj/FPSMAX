//! Runs Intel PresentMon against one process and turns its CSV stream into live numbers.
//! PresentMon listens to Windows events (ETW); nothing is injected into the game.
use crate::stats::{Stats, Summary};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectExtendedLimitInformation, SetInformationJobObject,
};

const NO_WINDOW: u32 = 0x0800_0000;
const SESSION: &str = "FPSMAX";

struct Columns {
    pid: usize,
    chain: usize,
    frame: usize,
    gpu: usize,
    mode: usize,
}

impl Columns {
    fn parse(header: &str) -> Option<Self> {
        let names: Vec<&str> = header.trim_start_matches('\u{feff}').trim().split(',').collect();
        let find = |wanted: &[&str]| names.iter().position(|n| wanted.iter().any(|w| n.eq_ignore_ascii_case(w)));
        Some(Columns {
            pid: find(&["ProcessID"])?,
            chain: find(&["SwapChainAddress"])?,
            frame: find(&["MsBetweenPresents", "FrameTime"])?,
            // Missing when display tracking is off
            gpu: find(&["MsGPUBusy", "GPUBusy"]).unwrap_or(usize::MAX),
            mode: find(&["PresentMode"]).unwrap_or(usize::MAX),
        })
    }
}

struct Frame<'a> {
    pid: u32,
    chain: &'a str,
    ms: f64,
    gpu_ms: f64,
    mode: &'a str,
}

fn parse_row<'a>(c: &Columns, line: &'a str) -> Option<Frame<'a>> {
    let v: Vec<&str> = line.trim().split(',').collect();
    Some(Frame {
        pid: v.get(c.pid)?.parse().ok()?,
        chain: v.get(c.chain)?,
        ms: v.get(c.frame)?.parse().ok()?,
        gpu_ms: v.get(c.gpu).and_then(|g| g.parse().ok()).unwrap_or(0.0),
        mode: v.get(c.mode).unwrap_or(&""),
    })
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Live {
    pub pid: u32,
    pub fps: f64,
    pub frame_ms: f64,
    pub low1_fps: Option<f64>,
    pub gpu_busy_percent: f64,
    pub present_mode: String,
    /// Slowest frame of each ~50 ms slice since the previous update.
    pub graph: Vec<f32>,
}

struct Shared {
    session: Stats,
    capture: Option<Stats>,
    tick: Stats,
    slice_ms: f64,
    slice_max: f64,
    graph: Vec<f32>,
    mode: String,
    chains: HashMap<String, u32>,
    leader: String,
}

impl Shared {
    fn new() -> Self {
        Shared {
            session: Stats::new(),
            capture: None,
            tick: Stats::new(),
            slice_ms: 0.0,
            slice_max: 0.0,
            graph: Vec::new(),
            mode: String::new(),
            chains: HashMap::new(),
            leader: String::new(),
        }
    }

    fn frame(&mut self, f: &Frame) {
        // A game can present through several swap chains (launcher window, in-game browser); follow the busiest
        *self.chains.entry(f.chain.to_string()).or_default() += 1;
        if self.leader.is_empty() {
            self.leader = f.chain.to_string();
        }
        if f.chain != self.leader {
            return;
        }
        self.session.add(f.ms, f.gpu_ms);
        self.tick.add(f.ms, f.gpu_ms);
        if let Some(c) = &mut self.capture {
            c.add(f.ms, f.gpu_ms);
        }
        if self.mode != f.mode {
            self.mode = f.mode.to_string();
        }
        self.slice_ms += f.ms;
        self.slice_max = self.slice_max.max(f.ms);
        if self.slice_ms >= 50.0 {
            self.graph.push(self.slice_max as f32);
            (self.slice_ms, self.slice_max) = (0.0, 0.0);
        }
    }

    fn tick(&mut self, pid: u32) -> Option<Live> {
        if let Some((busiest, _)) = self.chains.iter().max_by_key(|(_, n)| **n) {
            self.leader = busiest.clone();
        }
        self.chains.clear();
        let t = std::mem::replace(&mut self.tick, Stats::new()).summary()?;
        let session = self.session.summary()?;
        Some(Live {
            pid,
            fps: t.avg_fps,
            frame_ms: 1000.0 / t.avg_fps,
            low1_fps: (session.frames >= 300).then_some(session.low1_fps),
            gpu_busy_percent: t.gpu_busy_percent,
            present_mode: self.mode.clone(),
            graph: std::mem::take(&mut self.graph),
        })
    }
}

pub struct Monitor {
    pub pid: u32,
    child: Arc<Mutex<Child>>,
    shared: Arc<Mutex<Shared>>,
    _job: Job,
}

/// Takes PresentMon down with us, even if the engine is killed.
struct Job(#[allow(dead_code)] windows::core::Owned<HANDLE>);
unsafe impl Send for Job {}

impl Job {
    fn holding(child: &Child) -> windows::core::Result<Self> {
        unsafe {
            let job = windows::core::Owned::new(CreateJobObjectW(None, None)?);
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let size = size_of_val(&info) as u32;
            SetInformationJobObject(*job, JobObjectExtendedLimitInformation, (&raw const info).cast(), size)?;
            AssignProcessToJobObject(*job, HANDLE(child.as_raw_handle()))?;
            Ok(Job(job))
        }
    }
}

fn presentmon() -> Result<PathBuf, String> {
    let exe = std::env::var_os("FPSMAX_PRESENTMON").map(PathBuf::from).or_else(|| {
        std::env::current_exe().ok().map(|p| p.with_file_name("PresentMon.exe"))
    });
    exe.filter(|p| p.exists()).ok_or_else(|| "Brak pliku PresentMon.exe.".into())
}

impl Monitor {
    /// `on_live` runs about twice a second while frames arrive.
    pub fn start(pid: u32, on_live: impl Fn(Live) + Send + 'static) -> Result<Self, String> {
        // Frames of a fully covered window are only reported without display tracking; the tests need that
        let covered = std::env::var_os("FPSMAX_TRACK_COVERED").is_some();
        let mut child = Command::new(presentmon()?)
            .args(["--process_id", &pid.to_string(), "--output_stdout", "--no_console_stats", "--no_track_input"])
            .args(["--session_name", SESSION, "--stop_existing_session"])
            .args(if covered { &["--no_track_display", "--no_track_gpu"][..] } else { &[] })
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(NO_WINDOW)
            .spawn()
            .map_err(|e| e.to_string())?;
        let job = Job::holding(&child).map_err(|e| e.message().to_string())?;
        let (stdout, mut stderr) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
        let child = Arc::new(Mutex::new(child));
        let errors = std::thread::spawn(move || {
            let mut text = String::new();
            let _ = stderr.read_to_string(&mut text);
            text
        });

        // The CSV header only comes with the first frame, which a minimised game may not draw for minutes.
        // A failed start is visible sooner: PresentMon exits.
        for _ in 0..15 {
            std::thread::sleep(Duration::from_millis(100));
            if !matches!(child.lock().unwrap().try_wait(), Ok(None)) {
                let text = errors.join().unwrap_or_default();
                let denied = ["access denied", "Performance Log Users"].iter().any(|w| text.contains(w));
                return Err(if denied { "ACCESS_DENIED".into() } else { text.trim().to_string() });
            }
        }

        let shared = Arc::new(Mutex::new(Shared::new()));
        let sink = shared.clone();
        std::thread::spawn(move || {
            let mut lines = BufReader::new(stdout).lines().map_while(Result::ok);
            let Some(columns) = lines.by_ref().find_map(|l| Columns::parse(&l)) else { return };
            for line in lines {
                if let Some(f) = parse_row(&columns, &line).filter(|f| f.pid == pid) {
                    sink.lock().unwrap().frame(&f);
                }
            }
        });
        let weak = Arc::downgrade(&shared);
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(Duration::from_millis(500));
                let Some(shared) = weak.upgrade() else { break };
                let live = shared.lock().unwrap().tick(pid);
                if let Some(live) = live {
                    on_live(live);
                }
            }
        });
        Ok(Monitor { pid, child, shared, _job: job })
    }

    pub fn begin_capture(&self) {
        self.shared.lock().unwrap().capture = Some(Stats::new());
    }

    pub fn end_capture(&self) -> Option<Summary> {
        self.shared.lock().unwrap().capture.take()?.summary()
    }

    pub fn stop(self) -> Option<Summary> {
        // Asking nicely closes the trace session; a plain kill would leave it running in Windows
        if let Ok(exe) = presentmon() {
            let _ = Command::new(exe)
                .args(["--terminate_existing_session", "--session_name", SESSION])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(NO_WINDOW)
                .status();
        }
        let mut child = self.child.lock().unwrap();
        for _ in 0..20 {
            if matches!(child.try_wait(), Ok(Some(_))) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = child.kill();
        let _ = child.wait();
        self.shared.lock().unwrap().session.summary()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEADER: &str = "Application,ProcessID,SwapChainAddress,PresentRuntime,PresentMode,MsBetweenPresents,MsGPUBusy";

    #[test]
    fn parses_rows_by_column_name() {
        assert!(Columns::parse("warning: whatever").is_none());
        let c = Columns::parse(HEADER).unwrap();
        let f = parse_row(&c, "cs2.exe,42,0x1,DXGI,Hardware: Independent Flip,5.0,4.5").unwrap();
        assert_eq!((f.pid, f.ms, f.gpu_ms), (42, 5.0, 4.5));
        assert_eq!(parse_row(&c, "cs2.exe,42,0x1,DXGI,Other,5.0,NA").unwrap().gpu_ms, 0.0);
        assert!(parse_row(&c, "cs2.exe,42,0x1,DXGI,Other,NA,1").is_none());
        assert!(parse_row(&c, "cut,off").is_none());
    }

    #[test]
    fn follows_the_busiest_swap_chain() {
        let mut s = Shared::new();
        let frame = |chain, ms| Frame { pid: 1, chain, ms, gpu_ms: 0.0, mode: "x" };
        s.frame(&frame("menu", 100.0));
        for _ in 0..50 {
            s.frame(&frame("game", 5.0));
        }
        s.tick(1);
        for _ in 0..100 {
            s.frame(&frame("game", 5.0));
        }
        let live = s.tick(1).unwrap();
        assert!((live.fps - 200.0).abs() < 0.1);
        assert_eq!(live.graph.len(), 10);
        assert!(s.tick(1).is_none());
    }
}
