//! Feeds the overlay window: its layout, sensor rows once a second and the FPS.
use crate::catalog::{CATALOG, Theme};
use crate::overlay::{self, Msg, Row};
use crate::settings::{self, Overlay};
use crate::telemetry::{self, Glance};
use crate::util::{Lock, clock, now_ms};
use crate::{app, monitor};
use serde_json::json;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::mpsc::Sender;
use std::time::Duration;

static WINDOW: Mutex<Option<Sender<Msg>>> = Mutex::new(None);

pub fn send(msg: Msg) {
    if let Some(tx) = WINDOW.l().as_ref() {
        let _ = tx.send(msg);
    }
}

pub fn theme() -> &'static Theme {
    let id = settings::get().theme;
    CATALOG.themes.iter().find(|t| t.id == id).unwrap_or(&CATALOG.themes[0])
}

/// Seconds left of a running benchmark.
fn capture_left() -> Option<u64> {
    monitor::status().capture.map(|c| c.ends_at.saturating_sub(now_ms()).div_ceil(1000))
}

fn rows(cfg: &Overlay, t: &Glance, time: &str, capture: Option<u64>) -> Vec<Row> {
    let mut out = Vec::new();
    let mut add = |on: bool, label: &str, value: String, tone: &str| {
        if on {
            out.push(Row { label: label.into(), value, tone: tone.into() });
        }
    };
    if let Some(g) = &t.gpu {
        let parts = [g.utilization_percent.map(|u| format!("{u}%")), g.temperature_c.map(|c| format!("{c}°C"))];
        let hot = g.temperature_c.is_some_and(|c| c >= 85);
        add(cfg.show_gpu, "GPU", parts.into_iter().flatten().collect::<Vec<_>>().join("  "), if hot { "bad" } else { "" });
    }
    add(cfg.show_cpu, "CPU", format!("{}%", t.cpu), "");
    add(cfg.show_ram, "RAM", format!("{}%", t.ram), if t.ram >= 90 { "warn" } else { "" });
    let (ping, tone) = match t.ping {
        None => ("–".into(), ""),
        Some(ms) => (format!("{ms} ms"), if ms <= 35 { "ok" } else if ms <= 70 { "warn" } else { "bad" }),
    };
    add(cfg.show_ping, "Ping", ping, tone);
    add(cfg.show_clock, "Godzina", time.into(), "");
    add(capture.is_some(), "Test", format!("{} s", capture.unwrap_or(0)), "warn");
    out
}

/// Shows, updates or hides the overlay after a change of its layout or of the theme.
pub fn sync() {
    static FEEDING: AtomicBool = AtomicBool::new(false);
    let cfg = settings::overlay();
    {
        let mut window = WINDOW.l();
        if !cfg.visible && window.is_none() {
            return;
        }
        let tx = window.get_or_insert_with(overlay::spawn);
        let mut layout = json!(cfg);
        layout["accent"] = json!(theme().accent_hex);
        if let Ok(layout) = serde_json::from_value(layout) {
            let _ = tx.send(Msg::Config(layout));
        }
    }
    if cfg.visible && !FEEDING.swap(true, SeqCst) {
        std::thread::spawn(|| {
            loop {
                let cfg = settings::overlay();
                if !cfg.visible {
                    break;
                }
                if cfg.show_hud {
                    send(Msg::Rows(rows(&cfg, &telemetry::glance(), &clock()[..5], capture_left())));
                }
                std::thread::sleep(Duration::from_secs(1));
            }
            FEEDING.store(false, SeqCst);
            // Shown again in the moment between the check and the line above
            if settings::overlay().visible {
                sync();
            }
        });
    }
}

pub fn update(patch: &serde_json::Value) -> Overlay {
    let cfg = settings::update_overlay(patch);
    sync();
    app::emit("overlay:config-changed", &cfg);
    if patch.get("visible").is_some() {
        app::refresh_tray();
    }
    cfg
}

pub fn toggle(visible: Option<bool>) -> Overlay {
    let visible = visible.unwrap_or_else(|| !settings::overlay().visible);
    update(&json!({ "visible": visible }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rows_follow_the_layout_and_warn() {
        let gpu = crate::gpu::Gpu { utilization_percent: Some(97), temperature_c: Some(86), ..Default::default() };
        let t = Glance { cpu: 41, ram: 92, gpu: Some(gpu), ping: Some(50) };
        let cfg = Overlay { show_cpu: false, ..Default::default() };
        let all: Vec<_> = rows(&cfg, &t, "21:37", Some(9)).into_iter().map(|r| format!("{} {} {}", r.label, r.value, r.tone)).collect();
        assert_eq!(all, ["GPU 97%  86°C bad", "RAM 92% warn", "Ping 50 ms warn", "Godzina 21:37 ", "Test 9 s warn"]);
    }
}
