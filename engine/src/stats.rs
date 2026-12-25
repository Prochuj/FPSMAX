//! Frame-time statistics in constant memory, so a six-hour session costs as much as a benchmark run.
use serde::Serialize;

const BIN_MS: f64 = 0.01;
const BINS: usize = 25_000; // up to 250 ms; slower frames are kept exactly

pub struct Stats {
    bins: Vec<u32>,
    slow: Vec<f32>,
    frames: u64,
    total_ms: f64,
    gpu_ms: f64,
    stutters: u32,
    ema_ms: f64,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub frames: u64,
    pub seconds: f64,
    pub avg_fps: f64,
    pub low1_fps: f64,
    pub low01_fps: f64,
    pub p99_ms: f64,
    pub stutters: u32,
    /// Share of frame time the GPU was busy, 0-100. Near 100 means the GPU is the limit.
    pub gpu_busy_percent: f64,
}

impl Stats {
    pub fn new() -> Self {
        Stats { bins: vec![0; BINS], slow: Vec::new(), frames: 0, total_ms: 0.0, gpu_ms: 0.0, stutters: 0, ema_ms: 0.0 }
    }

    pub fn add(&mut self, ms: f64, gpu_busy_ms: f64) {
        if !ms.is_finite() || ms <= 0.0 {
            return;
        }
        // A stutter is a frame far slower than its neighbours and long enough to be seen
        if self.frames > 30 && ms > self.ema_ms * 2.5 && ms > 12.0 {
            self.stutters += 1;
        }
        self.ema_ms = if self.frames == 0 { ms } else { self.ema_ms * 0.95 + ms * 0.05 };
        match self.bins.get_mut((ms / BIN_MS) as usize) {
            Some(bin) => *bin += 1,
            None => self.slow.push(ms as f32),
        }
        self.frames += 1;
        self.total_ms += ms;
        self.gpu_ms += gpu_busy_ms.clamp(0.0, ms);
    }

    /// FPS equivalent of the mean frame time of the slowest `share` of frames.
    fn low_fps(&self, share: f64) -> f64 {
        let want = ((self.frames as f64 * share).ceil() as u64).max(1);
        let (mut left, mut sum) = (want, 0.0);
        let mut slow = self.slow.clone();
        slow.sort_by(|a, b| b.total_cmp(a));
        for ms in slow.iter().take(want as usize) {
            sum += *ms as f64;
            left -= 1;
        }
        for (i, &n) in self.bins.iter().enumerate().rev() {
            if left == 0 {
                break;
            }
            let take = left.min(n as u64);
            sum += take as f64 * (i as f64 + 0.5) * BIN_MS;
            left -= take;
        }
        1000.0 * want as f64 / sum
    }

    fn p99_ms(&self) -> f64 {
        let mut left = (self.frames as f64 * 0.01).ceil() as u64;
        if left <= self.slow.len() as u64 {
            let mut slow = self.slow.clone();
            slow.sort_by(|a, b| b.total_cmp(a));
            return slow[left as usize - 1] as f64;
        }
        left -= self.slow.len() as u64;
        for (i, &n) in self.bins.iter().enumerate().rev() {
            if left <= n as u64 {
                return (i as f64 + 0.5) * BIN_MS;
            }
            left -= n as u64;
        }
        0.0
    }

    pub fn summary(&self) -> Option<Summary> {
        if self.frames == 0 {
            return None;
        }
        Some(Summary {
            frames: self.frames,
            seconds: self.total_ms / 1000.0,
            avg_fps: 1000.0 * self.frames as f64 / self.total_ms,
            low1_fps: self.low_fps(0.01),
            low01_fps: self.low_fps(0.001),
            p99_ms: self.p99_ms(),
            stutters: self.stutters,
            gpu_busy_percent: 100.0 * self.gpu_ms / self.total_ms,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lows_come_from_the_slowest_frames() {
        let mut s = Stats::new();
        for i in 0..1000 {
            s.add(if i % 100 == 99 { 40.0 } else { 10.0 }, 5.0);
        }
        let r = s.summary().unwrap();
        assert!((r.avg_fps - 1000.0 / 10.3).abs() < 0.01);
        assert!((r.low1_fps - 25.0).abs() < 0.05, "{r:?}");
        assert!((r.p99_ms - 40.0).abs() < 0.02);
        assert_eq!(r.stutters, 10);
    }

    #[test]
    fn freezes_beyond_the_histogram_are_counted_exactly() {
        let mut s = Stats::new();
        for _ in 0..999 {
            s.add(5.0, 5.0);
        }
        s.add(1000.0, 0.0);
        s.add(f64::NAN, 0.0);
        s.add(-1.0, 0.0);
        let r = s.summary().unwrap();
        assert_eq!(r.frames, 1000);
        assert!((r.low01_fps - 1.0).abs() < 0.001);
        assert!(Stats::new().summary().is_none());
    }
}
