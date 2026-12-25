//! Which logical processors a game should prefer. Uses CPU Sets (a scheduler hint), not hard affinity:
//! the game still sees every core, and Windows may use the others under load.
use windows::Win32::System::SystemInformation::{GetSystemCpuSetInformation, SYSTEM_CPU_SET_INFORMATION};
use windows::Win32::System::Threading::GetCurrentProcess;

#[derive(Clone, Copy, Debug)]
pub struct Cpu {
    pub id: u32,
    pub logical: u8,
    pub efficiency: u8,
}

pub fn topology() -> Vec<Cpu> {
    unsafe {
        let mut len = 0u32;
        let _ = GetSystemCpuSetInformation(None, 0, &mut len, Some(GetCurrentProcess()), None);
        let mut buf = vec![0u64; (len as usize).div_ceil(8)];
        if !GetSystemCpuSetInformation(Some(buf.as_mut_ptr().cast()), len, &mut len, Some(GetCurrentProcess()), None).as_bool() {
            return Vec::new();
        }
        let (base, mut at, mut out) = (buf.as_ptr().cast::<u8>(), 0usize, Vec::new());
        while at < len as usize {
            let e = &*base.add(at).cast::<SYSTEM_CPU_SET_INFORMATION>();
            let c = &e.Anonymous.CpuSet;
            out.push(Cpu { id: c.Id, logical: c.LogicalProcessorIndex, efficiency: c.EfficiencyClass });
            at += e.Size as usize;
        }
        out
    }
}

pub fn is_hybrid(cpus: &[Cpu]) -> bool {
    cpus.iter().any(|c| c.efficiency != cpus[0].efficiency)
}

/// Empty means "no restriction", which is also the right answer for a CPU without separate P and E cores.
pub fn select(cpus: &[Cpu], profile: &str) -> Vec<u32> {
    let best = cpus.iter().map(|c| c.efficiency).max().unwrap_or(0);
    let pick: Vec<u32> = match profile {
        "performance-cores" if is_hybrid(cpus) => cpus.iter().filter(|c| c.efficiency == best).map(|c| c.id).collect(),
        "no-cpu0" => cpus.iter().filter(|c| c.logical != 0).map(|c| c.id).collect(),
        _ => Vec::new(),
    };
    // Boxing a game into under 4 threads can only hurt
    if pick.len() < 4 { Vec::new() } else { pick }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cpus(classes: &[u8]) -> Vec<Cpu> {
        classes.iter().enumerate().map(|(i, &e)| Cpu { id: 256 + i as u32, logical: i as u8, efficiency: e }).collect()
    }

    #[test]
    fn ryzen_without_e_cores_keeps_every_thread() {
        assert!(select(&cpus(&[0; 16]), "performance-cores").is_empty());
    }

    #[test]
    fn hybrid_intel_gets_exactly_its_p_cores() {
        // 12900K: 16 P threads, 8 E threads
        let c = cpus(&[[1u8; 16].as_slice(), [0u8; 8].as_slice()].concat());
        assert_eq!(select(&c, "performance-cores"), (256..272).collect::<Vec<_>>());
    }

    #[test]
    fn small_cpus_and_default_are_left_alone() {
        assert!(select(&cpus(&[0; 4]), "no-cpu0").is_empty());
        assert_eq!(select(&cpus(&[0; 8]), "no-cpu0").len(), 7);
        assert!(select(&cpus(&[0; 8]), "default").is_empty());
        assert!(select(&[], "performance-cores").is_empty());
    }

    #[test]
    fn reads_this_machine() {
        assert!(!topology().is_empty());
    }
}
