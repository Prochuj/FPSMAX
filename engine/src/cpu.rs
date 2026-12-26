//! Which logical processors a game should prefer. Uses CPU Sets (a scheduler hint), not hard affinity:
//! the game still sees every core, and Windows may use the others under load.
use serde::Serialize;
use windows::Win32::System::SystemInformation::{GetSystemCpuSetInformation, SYSTEM_CPU_SET_INFORMATION};
use windows::Win32::System::Threading::GetCurrentProcess;

#[derive(Serialize, Clone, Copy, Debug)]
pub struct Cpu {
    #[serde(skip)]
    pub id: u32,
    /// Unlike `id` this stays the same after a restart, so rules store it. Unique across processor groups, like the two below.
    pub logical: u32,
    pub core: u32,
    pub cache: u32,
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
            // Windows numbers processors, cores and caches from 0 in every group of 64
            let unique = |i: u8| c.Group as u32 * 64 + i as u32;
            out.push(Cpu {
                id: c.Id,
                logical: unique(c.LogicalProcessorIndex),
                core: unique(c.CoreIndex),
                cache: unique(c.LastLevelCacheIndex),
                efficiency: c.EfficiencyClass,
            });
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

/// CPU Set ids of the given logical processors; ones this computer does not have are left out.
pub fn ids(cpus: &[Cpu], logical: &[u32]) -> Vec<u32> {
    cpus.iter().filter(|c| logical.contains(&c.logical)).map(|c| c.id).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cpus(classes: &[u8]) -> Vec<Cpu> {
        classes.iter().enumerate().map(|(i, &e)| Cpu { id: 256 + i as u32, logical: i as u32, core: i as u32, cache: 0, efficiency: e }).collect()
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
    fn rule_threads_map_to_ids_and_unknown_ones_are_dropped() {
        assert_eq!(ids(&cpus(&[0; 4]), &[1, 3, 40]), vec![257, 259]);
    }

    #[test]
    fn reads_this_machine() {
        assert!(!topology().is_empty());
    }
}
