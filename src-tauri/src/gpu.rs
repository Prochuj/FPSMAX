//! GPU sensors: DXGI for identity, Windows performance counters for load and VRAM on any vendor,
//! then AMD ADL or NVIDIA NVML (both ship with the driver) for temperature, clocks, power and fan.
use serde::Serialize;
use std::ffi::{CStr, c_char, c_int, c_void};
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, IDXGIDevice, IDXGIFactory1};
use windows::Win32::System::LibraryLoader::{GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW};
use windows::Win32::System::Performance::{
    PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_HCOUNTER, PDH_HQUERY, PdhAddEnglishCounterW, PdhCollectQueryData,
    PdhGetFormattedCounterArrayW, PdhOpenQueryW,
};
use windows::core::{Interface, PCSTR, PCWSTR, w};

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Gpu {
    pub name: String,
    pub vendor: &'static str,
    pub driver_version: String,
    pub vram_total_mb: u64,
    pub vram_used_mb: Option<u64>,
    pub temperature_c: Option<i64>,
    pub hotspot_c: Option<i64>,
    pub utilization_percent: Option<i64>,
    pub core_clock_mhz: Option<i64>,
    pub mem_clock_mhz: Option<i64>,
    pub power_watts: Option<i64>,
    pub power_limit_watts: Option<i64>,
    pub fan_percent: Option<i64>,
    #[serde(skip)]
    pub luid: String,
}

/// Must be `#[repr(transparent)]`-style fn pointer; the caller vouches for the signature.
unsafe fn sym<T: Copy>(lib: HMODULE, name: &CStr) -> Option<T> {
    const { assert!(size_of::<T>() == size_of::<usize>()) };
    unsafe { GetProcAddress(lib, PCSTR(name.as_ptr().cast())).map(|f| std::mem::transmute_copy(&f)) }
}

/// System32 only, so a DLL planted next to the program is never picked up.
fn load(name: PCWSTR) -> Option<HMODULE> {
    unsafe { LoadLibraryExW(name, None, LOAD_LIBRARY_SEARCH_SYSTEM32).ok() }
}

fn adapters() -> Vec<Gpu> {
    let mut out: Vec<Gpu> = Vec::new();
    unsafe {
        let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() else { return out };
        let mut i = 0;
        while let Ok(a) = factory.EnumAdapters1(i) {
            i += 1;
            let Ok(d) = a.GetDesc1() else { continue };
            if d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
                continue;
            }
            let end = d.Description.iter().position(|&c| c == 0).unwrap_or(d.Description.len());
            let v = a.CheckInterfaceSupport(&IDXGIDevice::IID).unwrap_or(0) as u64;
            let gpu = Gpu {
                name: String::from_utf16_lossy(&d.Description[..end]).trim().to_string(),
                vendor: match d.VendorId {
                    0x10DE => "NVIDIA",
                    0x1002 | 0x1022 => "AMD",
                    0x8086 => "Intel",
                    _ => "Unknown",
                },
                driver_version: format!("{}.{}.{}.{}", v >> 48, v >> 32 & 0xFFFF, v >> 16 & 0xFFFF, v & 0xFFFF),
                vram_total_mb: (d.DedicatedVideoMemory >> 20) as u64,
                luid: format!("luid_0x{:08x}_0x{:08x}", d.AdapterLuid.HighPart, d.AdapterLuid.LowPart),
                ..Default::default()
            };
            if gpu.vendor != "Unknown" && !out.iter().any(|g| g.luid == gpu.luid) {
                out.push(gpu);
            }
        }
    }
    // Discrete card first: the UI treats the first entry as the main one
    out.sort_by_key(|g| std::cmp::Reverse(g.vram_total_mb));
    out
}

struct Counters {
    query: PDH_HQUERY,
    load: PDH_HCOUNTER,
    vram: PDH_HCOUNTER,
}

impl Counters {
    fn open() -> Option<Self> {
        unsafe {
            let (mut query, mut load, mut vram) = Default::default();
            if PdhOpenQueryW(None, 0, &mut query) != 0
                || PdhAddEnglishCounterW(query, w!("\\GPU Engine(*engtype_3D)\\Utilization Percentage"), 0, &mut load) != 0
                || PdhAddEnglishCounterW(query, w!("\\GPU Adapter Memory(*)\\Dedicated Usage"), 0, &mut vram) != 0
            {
                return None;
            }
            PdhCollectQueryData(query);
            Some(Counters { query, load, vram })
        }
    }

    fn read(counter: PDH_HCOUNTER) -> Vec<(String, f64)> {
        unsafe {
            let (mut size, mut count) = (0u32, 0u32);
            PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &mut size, &mut count, None);
            let mut buf = vec![0u64; (size as usize).div_ceil(8)];
            let items = buf.as_mut_ptr().cast::<PDH_FMT_COUNTERVALUE_ITEM_W>();
            if size == 0 || PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &mut size, &mut count, Some(items)) != 0 {
                return Vec::new();
            }
            std::slice::from_raw_parts(items, count as usize)
                .iter()
                .filter(|i| i.FmtValue.CStatus == 0)
                .filter_map(|i| Some((i.szName.to_string().ok()?.to_lowercase(), i.FmtValue.Anonymous.doubleValue)))
                .collect()
        }
    }

    fn fill(&self, gpus: &mut [Gpu]) {
        unsafe { PdhCollectQueryData(self.query) };
        let (load, vram) = (Self::read(self.load), Self::read(self.vram));
        for g in gpus {
            let sum = |rows: &[(String, f64)]| {
                let mine: Vec<f64> = rows.iter().filter(|r| r.0.contains(&g.luid)).map(|r| r.1).collect();
                (!mine.is_empty()).then(|| mine.iter().sum::<f64>())
            };
            g.utilization_percent = sum(&load).map(|v| v.round().clamp(0.0, 100.0) as i64);
            g.vram_used_mb = sum(&vram).map(|v| (v / 1048576.0).round() as u64);
        }
    }
}

#[repr(C)]
struct AdlAdapter {
    size: c_int,
    index: c_int,
    udid: [c_char; 256],
    bus: c_int,
    device: c_int,
    function: c_int,
    vendor: c_int,
    name: [c_char; 256],
    display: [c_char; 256],
    present: c_int,
    exist: c_int,
    driver_path: [c_char; 256],
    driver_path_ext: [c_char; 256],
    pnp: [c_char; 256],
    os_display: c_int,
}

#[repr(C)]
struct AdlSensors {
    size: c_int,
    sensors: [[c_int; 2]; 256], // (supported, value)
}

type AdlSensorsFn = unsafe extern "C" fn(*mut c_void, c_int, *mut AdlSensors) -> c_int;

struct Adl {
    ctx: *mut c_void,
    sensors: AdlSensorsFn,
    cards: Vec<(c_int, String)>,
}

unsafe extern "C" fn adl_alloc(size: c_int) -> *mut c_void {
    // ADL frees nothing we ask for here; it only allocates for calls we do not make
    Box::leak(vec![0u64; (size.max(0) as usize).div_ceil(8)].into_boxed_slice()).as_mut_ptr().cast()
}

impl Adl {
    fn open() -> Option<Self> {
        type Create = unsafe extern "C" fn(unsafe extern "C" fn(c_int) -> *mut c_void, c_int, *mut *mut c_void) -> c_int;
        type Count = unsafe extern "C" fn(*mut c_void, *mut c_int) -> c_int;
        type Info = unsafe extern "C" fn(*mut c_void, *mut AdlAdapter, c_int) -> c_int;
        unsafe {
            let lib = load(w!("atiadlxx.dll"))?;
            let create: Create = sym(lib, c"ADL2_Main_Control_Create")?;
            let count: Count = sym(lib, c"ADL2_Adapter_NumberOfAdapters_Get")?;
            let info: Info = sym(lib, c"ADL2_Adapter_AdapterInfo_Get")?;
            let sensors: AdlSensorsFn = sym(lib, c"ADL2_New_QueryPMLogData_Get")?;
            let (mut ctx, mut n) = (std::ptr::null_mut(), 0);
            if create(adl_alloc, 1, &mut ctx) != 0 || count(ctx, &mut n) != 0 || n <= 0 {
                return None;
            }
            let mut list: Vec<AdlAdapter> = (0..n).map(|_| std::mem::zeroed()).collect();
            if info(ctx, list.as_mut_ptr(), n * size_of::<AdlAdapter>() as c_int) != 0 {
                return None;
            }
            // One card shows up once per display output
            let mut seen = Vec::new();
            let mut cards = Vec::new();
            for a in &list {
                if !seen.contains(&(a.bus, a.device)) {
                    seen.push((a.bus, a.device));
                    cards.push((a.index, CStr::from_ptr(a.name.as_ptr()).to_string_lossy().trim().to_string()));
                }
            }
            Some(Adl { ctx, sensors, cards })
        }
    }

    fn fill(&self, gpus: &mut [Gpu]) {
        // Two identical cards are matched in order
        let mut used = Vec::new();
        for g in gpus.iter_mut().filter(|g| g.vendor == "AMD") {
            let Some((index, _)) = self.cards.iter().find(|(i, n)| *n == g.name && !used.contains(i)) else { continue };
            used.push(*index);
            let mut d = AdlSensors { size: size_of::<AdlSensors>() as c_int, sensors: [[0; 2]; 256] };
            if unsafe { (self.sensors)(self.ctx, *index, &mut d) } != 0 {
                continue;
            }
            let get = |i: usize| (d.sensors[i][0] != 0).then_some(d.sensors[i][1] as i64);
            g.core_clock_mhz = get(1);
            g.mem_clock_mhz = get(2);
            g.temperature_c = get(8);
            g.fan_percent = get(15);
            g.utilization_percent = get(19).or(g.utilization_percent);
            g.power_watts = get(23);
            g.hotspot_c = get(27);
        }
    }
}

type Dev = *mut c_void;

struct Nvml {
    lib: HMODULE,
    devices: Vec<(Dev, String)>,
    driver: String,
}

impl Nvml {
    fn open() -> Option<Self> {
        unsafe {
            let lib = load(w!("nvml.dll"))?;
            let init: unsafe extern "C" fn() -> c_int = sym(lib, c"nvmlInit_v2")?;
            let count: unsafe extern "C" fn(*mut u32) -> c_int = sym(lib, c"nvmlDeviceGetCount_v2")?;
            let by_index: unsafe extern "C" fn(u32, *mut Dev) -> c_int = sym(lib, c"nvmlDeviceGetHandleByIndex_v2")?;
            let name: unsafe extern "C" fn(Dev, *mut c_char, u32) -> c_int = sym(lib, c"nvmlDeviceGetName")?;
            let version: unsafe extern "C" fn(*mut c_char, u32) -> c_int = sym(lib, c"nvmlSystemGetDriverVersion")?;
            let mut n = 0;
            if init() != 0 || count(&mut n) != 0 {
                return None;
            }
            let text = |f: &dyn Fn(*mut c_char, u32) -> c_int| {
                let mut buf = [0 as c_char; 96];
                if f(buf.as_mut_ptr(), 95) == 0 { CStr::from_ptr(buf.as_ptr()).to_string_lossy().to_string() } else { String::new() }
            };
            let mut devices = Vec::new();
            for i in 0..n {
                let mut d = std::ptr::null_mut();
                if by_index(i, &mut d) == 0 {
                    devices.push((d, text(&|p, l| name(d, p, l))));
                }
            }
            Some(Nvml { lib, devices, driver: text(&|p, l| version(p, l)) })
        }
    }

    fn fill(&self, gpus: &mut [Gpu]) {
        type One = unsafe extern "C" fn(Dev, *mut u32) -> c_int;
        type Two = unsafe extern "C" fn(Dev, c_int, *mut u32) -> c_int;
        let mut used = Vec::new();
        for g in gpus.iter_mut().filter(|g| g.vendor == "NVIDIA") {
            let same = |n: &str| n.contains(&g.name) || g.name.contains(n);
            let Some((dev, _)) = self.devices.iter().find(|(d, n)| same(n) && !used.contains(d)) else { continue };
            let dev = *dev;
            used.push(dev);
            let one = |name: &CStr| unsafe {
                let (f, mut v): (One, u32) = (sym(self.lib, name)?, 0);
                (f(dev, &mut v) == 0).then_some(v as i64)
            };
            let two = |name: &CStr, kind: c_int| unsafe {
                let (f, mut v): (Two, u32) = (sym(self.lib, name)?, 0);
                (f(dev, kind, &mut v) == 0).then_some(v as i64)
            };
            g.temperature_c = two(c"nvmlDeviceGetTemperature", 0);
            g.core_clock_mhz = two(c"nvmlDeviceGetClockInfo", 0);
            g.mem_clock_mhz = two(c"nvmlDeviceGetClockInfo", 2);
            g.fan_percent = one(c"nvmlDeviceGetFanSpeed");
            g.power_watts = one(c"nvmlDeviceGetPowerUsage").map(|mw| mw / 1000);
            g.power_limit_watts = one(c"nvmlDeviceGetEnforcedPowerLimit").map(|mw| mw / 1000);
            unsafe {
                let mut u = [0u32; 2];
                if let Some(f) = sym::<One>(self.lib, c"nvmlDeviceGetUtilizationRates")
                    && f(dev, u.as_mut_ptr()) == 0
                {
                    g.utilization_percent = Some(u[0] as i64);
                }
            }
            if !self.driver.is_empty() {
                g.driver_version = self.driver.clone();
            }
        }
    }
}

pub struct Sensors {
    counters: Option<Counters>,
    adl: Option<Adl>,
    nvml: Option<Nvml>,
    gpus: Vec<Gpu>,
}

// Driver handles are only used behind the engine's mutex
unsafe impl Send for Sensors {}

impl Sensors {
    pub fn open() -> Self {
        let gpus = adapters();
        let has = |v| gpus.iter().any(|g| g.vendor == v);
        Sensors {
            counters: Counters::open(),
            adl: if has("AMD") { Adl::open() } else { None },
            nvml: if has("NVIDIA") { Nvml::open() } else { None },
            gpus,
        }
    }

    pub fn read(&mut self) -> Vec<Gpu> {
        let mut gpus = self.gpus.clone();
        if let Some(c) = &self.counters {
            c.fill(&mut gpus);
        }
        if let Some(a) = &self.adl {
            a.fill(&mut gpus);
        }
        if let Some(n) = &self.nvml {
            n.fill(&mut gpus);
        }
        gpus
    }
}
