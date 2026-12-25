//! In-game HUD and crosshair: two small click-through layered windows drawn with Direct2D.
//! They sit on top of the desktop and never touch the game.
use serde::Deserialize;
use std::sync::mpsc::{Receiver, Sender, channel};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
use windows::Win32::Graphics::Direct2D::Common::{
    D2D_RECT_F, D2D1_ALPHA_MODE_PREMULTIPLIED, D2D1_COLOR_F, D2D1_PIXEL_FORMAT,
};
use windows::Win32::Graphics::Direct2D::{
    D2D1_CAP_STYLE_SQUARE, D2D1_DRAW_TEXT_OPTIONS_NONE, D2D1_ELLIPSE, D2D1_FACTORY_TYPE_SINGLE_THREADED,
    D2D1_RENDER_TARGET_PROPERTIES, D2D1_ROUNDED_RECT, D2D1_STROKE_STYLE_PROPERTIES,
    D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE, D2D1CreateFactory, ID2D1DCRenderTarget, ID2D1Factory, ID2D1StrokeStyle,
};
use windows::Win32::Graphics::DirectWrite::{
    DWRITE_FACTORY_TYPE_SHARED, DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_WEIGHT,
    DWRITE_MEASURING_MODE_NATURAL, DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_TEXT_ALIGNMENT_TRAILING, DWriteCreateFactory,
    IDWriteFactory,
};
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;
use windows::Win32::Graphics::Gdi::{
    AC_SRC_ALPHA, AC_SRC_OVER, BITMAPINFO, BITMAPINFOHEADER, BLENDFUNCTION, CreateCompatibleDC, CreateDIBSection,
    DIB_RGB_COLORS, DeleteDC, DeleteObject, HBITMAP, HDC, SelectObject,
};
use windows::Win32::UI::HiDpi::GetDpiForSystem;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DispatchMessageW, GetSystemMetrics, HWND_TOPMOST, MSG,
    PM_REMOVE, PeekMessageW, RegisterClassW, SM_CXSCREEN, SM_CYSCREEN, SW_HIDE, SW_SHOWNOACTIVATE,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SetWindowPos, ShowWindow, ULW_ALPHA, UpdateLayeredWindow, WNDCLASSW,
    WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
};
use windows::core::{Result, w};
use windows_numerics::Vector2;

#[derive(Deserialize, Clone, PartialEq)]
pub struct Crosshair {
    enabled: bool,
    style: String,
    color: String,
    size: f32,
    thickness: f32,
    gap: f32,
    opacity: f32,
    outline: bool,
}

#[derive(Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    visible: bool,
    show_hud: bool,
    show_fps: bool,
    show_graph: bool,
    hud_position: String,
    hud_opacity: f32,
    accent: String,
    crosshair: Crosshair,
}

/// One label/value line; the app decides which ones to send.
#[derive(Deserialize, Clone, PartialEq)]
pub struct Row {
    label: String,
    value: String,
    /// "ok" | "warn" | "bad", anything else is neutral.
    #[serde(default)]
    tone: String,
}

pub enum Msg {
    Config(Config),
    Rows(Vec<Row>),
    Fps { fps: f64, low1: Option<f64>, graph: Vec<f32> },
    NoFps,
}

pub fn color(hex: &str, alpha: f32) -> D2D1_COLOR_F {
    let v = u32::from_str_radix(hex.trim_start_matches('#'), 16).unwrap_or(0xFFFFFF);
    let c = |shift: u32| (v >> shift & 0xFF) as f32 / 255.0;
    D2D1_COLOR_F { r: c(16), g: c(8), b: c(0), a: alpha.clamp(0.0, 1.0) }
}

struct Painter {
    text: IDWriteFactory,
    target: ID2D1DCRenderTarget,
    square: ID2D1StrokeStyle,
}

/// 32-bit bitmap with alpha that Windows can blend onto the screen.
struct Canvas {
    dc: HDC,
    bitmap: HBITMAP,
    #[cfg_attr(not(test), allow(dead_code))]
    bits: *mut u8,
    size: SIZE,
}

impl Canvas {
    fn new(width: i32, height: i32) -> Result<Self> {
        unsafe {
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: -height,
                    biPlanes: 1,
                    biBitCount: 32,
                    ..Default::default()
                },
                ..Default::default()
            };
            let dc = CreateCompatibleDC(None);
            let mut bits = std::ptr::null_mut();
            let bitmap = CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0)?;
            SelectObject(dc, bitmap.into());
            Ok(Canvas { dc, bitmap, bits: bits.cast(), size: SIZE { cx: width, cy: height } })
        }
    }

    #[cfg(test)]
    fn pixels(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.bits, (self.size.cx * self.size.cy * 4) as usize) }
    }
}

impl Drop for Canvas {
    fn drop(&mut self) {
        unsafe {
            let _ = DeleteDC(self.dc);
            let _ = DeleteObject(self.bitmap.into());
        }
    }
}

impl Painter {
    fn new() -> Result<Self> {
        unsafe {
            let d2d: ID2D1Factory = D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None)?;
            let props = D2D1_RENDER_TARGET_PROPERTIES {
                pixelFormat: D2D1_PIXEL_FORMAT { format: DXGI_FORMAT_B8G8R8A8_UNORM, alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED },
                dpiX: 96.0,
                dpiY: 96.0,
                ..Default::default()
            };
            let target = d2d.CreateDCRenderTarget(&props)?;
            target.SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
            let cap = D2D1_CAP_STYLE_SQUARE;
            let style = D2D1_STROKE_STYLE_PROPERTIES { startCap: cap, endCap: cap, miterLimit: 10.0, ..Default::default() };
            let square = d2d.CreateStrokeStyle(&style, None)?;
            Ok(Painter { text: DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED)?, target, square })
        }
    }

    fn paint(&self, canvas: &Canvas, draw: impl FnOnce(&Self) -> Result<()>) -> Result<()> {
        unsafe {
            self.target.BindDC(canvas.dc, &RECT { left: 0, top: 0, right: canvas.size.cx, bottom: canvas.size.cy })?;
            self.target.BeginDraw();
            self.target.Clear(None);
            let drawn = draw(self);
            self.target.EndDraw(None, None)?;
            drawn
        }
    }

    fn write(&self, s: &str, at: D2D_RECT_F, size: f32, weight: i32, right: bool, c: D2D1_COLOR_F) -> Result<()> {
        unsafe {
            let f = self.text.CreateTextFormat(
                w!("Segoe UI"),
                None,
                DWRITE_FONT_WEIGHT(weight),
                DWRITE_FONT_STYLE_NORMAL,
                DWRITE_FONT_STRETCH_NORMAL,
                size,
                w!("pl-PL"),
            )?;
            f.SetTextAlignment(if right { DWRITE_TEXT_ALIGNMENT_TRAILING } else { DWRITE_TEXT_ALIGNMENT_LEADING })?;
            let brush = self.target.CreateSolidColorBrush(&c, None)?;
            let utf16: Vec<u16> = s.encode_utf16().collect();
            self.target.DrawText(&utf16, &f, &at, &brush, D2D1_DRAW_TEXT_OPTIONS_NONE, DWRITE_MEASURING_MODE_NATURAL);
            Ok(())
        }
    }

    fn line(&self, a: (f32, f32), b: (f32, f32), width: f32, c: D2D1_COLOR_F) -> Result<()> {
        unsafe {
            let brush = self.target.CreateSolidColorBrush(&c, None)?;
            let v = |p: (f32, f32)| Vector2 { x: p.0, y: p.1 };
            self.target.DrawLine(v(a), v(b), &brush, width, &self.square);
            Ok(())
        }
    }
}

const GRAPH_POINTS: usize = 120; // ~6 s

#[derive(Default)]
struct State {
    config: Option<Config>,
    rows: Vec<Row>,
    fps: Option<(f64, Option<f64>)>,
    graph: Vec<f32>,
}

impl State {
    fn apply(&mut self, m: Msg) {
        match m {
            Msg::Config(c) => self.config = Some(c),
            Msg::Rows(r) => self.rows = r,
            Msg::Fps { fps, low1, graph } => {
                self.fps = Some((fps, low1));
                self.graph.extend(graph);
                let extra = self.graph.len().saturating_sub(GRAPH_POINTS);
                self.graph.drain(..extra);
            }
            Msg::NoFps => {
                self.fps = None;
                self.graph.clear();
            }
        }
    }
}

const W: f32 = 184.0;
const PAD: f32 = 12.0;

fn draw_hud(p: &Painter, cfg: &Config, st: &State, k: f32) -> Result<Option<Canvas>> {
    let fps_h = if cfg.show_fps { 38.0 } else { 0.0 };
    let graph_h = if cfg.show_graph && !st.graph.is_empty() { 34.0 } else { 0.0 };
    let rows_h = st.rows.len() as f32 * 19.0;
    if fps_h + graph_h + rows_h == 0.0 {
        return Ok(None);
    }
    let h = PAD * 2.0 + fps_h + graph_h + rows_h;
    let canvas = Canvas::new((W * k).ceil() as i32, (h * k).ceil() as i32)?;
    let rect = |l: f32, t: f32, r: f32, b: f32| D2D_RECT_F { left: l * k, top: t * k, right: r * k, bottom: b * k };
    let (white, muted) = (color("#ECEFF5", 1.0), color("#9AA2B4", 1.0));
    p.paint(&canvas, |p| unsafe {
        let panel = p.target.CreateSolidColorBrush(&color("#0A0C12", cfg.hud_opacity), None)?;
        p.target.FillRoundedRectangle(&D2D1_ROUNDED_RECT { rect: rect(0.0, 0.0, W, h), radiusX: 10.0 * k, radiusY: 10.0 * k }, &panel);
        let mut y = PAD;
        if cfg.show_fps {
            let (now, low) = match st.fps {
                Some((f, l)) => (format!("{f:.0}"), l.map_or("–".into(), |v| format!("{v:.0}"))),
                None => ("–".into(), "–".into()),
            };
            p.write(&now, rect(PAD, y - 8.0, 100.0, y + 34.0), 31.0 * k, 700, false, color(&cfg.accent, 1.0))?;
            p.write("FPS", rect(100.0, y - 1.0, W - PAD, y + 14.0), 11.0 * k, 600, true, muted)?;
            p.write(&format!("1% low  {low}"), rect(84.0, y + 14.0, W - PAD, y + 30.0), 11.5 * k, 600, true, white)?;
            y += fps_h;
        }
        if graph_h > 0.0 {
            // Scaled to at least 33 ms so a steady game reads as a flat, low line
            let top = st.graph.iter().fold(33.3f32, |a, &b| a.max(b)).min(100.0);
            let step = (W - PAD * 2.0) / (GRAPH_POINTS - 1) as f32;
            let start = GRAPH_POINTS - st.graph.len();
            let at = |i: usize, ms: f32| ((PAD + (start + i) as f32 * step) * k, (y + 26.0 - ms.min(top) / top * 25.0) * k);
            let accent = color(&cfg.accent, 1.0);
            for (i, pair) in st.graph.windows(2).enumerate() {
                p.line(at(i, pair[0]), at(i + 1, pair[1]), 1.4 * k, accent)?;
            }
            y += graph_h;
        }
        for r in &st.rows {
            let tone = match r.tone.as_str() {
                "ok" => color("#34D399", 1.0),
                "warn" => color("#FCD34D", 1.0),
                "bad" => color("#FB7185", 1.0),
                _ => white,
            };
            p.write(&r.label, rect(PAD, y, 74.0, y + 18.0), 12.0 * k, 400, false, muted)?;
            p.write(&r.value, rect(60.0, y, W - PAD, y + 18.0), 12.0 * k, 600, true, tone)?;
            y += 19.0;
        }
        Ok(())
    })?;
    Ok(Some(canvas))
}

fn draw_crosshair(p: &Painter, c: &Crosshair, k: f32) -> Result<Canvas> {
    let (s, t, g) = (c.size.max(2.0), c.thickness.max(1.0), c.gap.max(0.0));
    let half = (s + g + t + 4.0).ceil();
    // Odd pixel count: the crosshair has a true centre pixel
    let px = ((half * 2.0 * k) as i32) | 1;
    let canvas = Canvas::new(px, px)?;
    let m = px as f32 / 2.0;
    let at = |x: f32, y: f32| (m + x * k, m + y * k);
    let mut passes = vec![(color(&c.color, c.opacity), 0.0)];
    if c.outline {
        passes.insert(0, (color("#000000", 0.9 * c.opacity), 2.0));
    }
    p.paint(&canvas, |p| unsafe {
        for (ink, extra) in passes {
            let brush = p.target.CreateSolidColorBrush(&ink, None)?;
            let ring = |r: f32| D2D1_ELLIPSE { point: Vector2 { x: m, y: m }, radiusX: r * k, radiusY: r * k };
            let w = (t + extra) * k;
            match c.style.as_str() {
                "dot" => p.target.FillEllipse(&ring(t.max(1.5) + extra / 2.0), &brush),
                "circle" => {
                    p.target.DrawEllipse(&ring(g + s * 0.6), &brush, w, None);
                    p.target.FillEllipse(&ring((t * 0.7).max(1.2) + extra / 2.0), &brush);
                }
                "chevron" => {
                    p.line(at(-s, s * 0.65), at(0.0, -s * 0.35), w, ink)?;
                    p.line(at(0.0, -s * 0.35), at(s, s * 0.65), w, ink)?;
                }
                style => {
                    if style != "t-shape" {
                        p.line(at(0.0, -g - s), at(0.0, -g), w, ink)?;
                    }
                    p.line(at(0.0, g), at(0.0, g + s), w, ink)?;
                    p.line(at(-g - s, 0.0), at(-g, 0.0), w, ink)?;
                    p.line(at(g, 0.0), at(g + s, 0.0), w, ink)?;
                }
            }
        }
        Ok(())
    })?;
    Ok(canvas)
}

unsafe extern "system" fn proc(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    unsafe { DefWindowProcW(h, m, w, l) }
}

fn window() -> Result<HWND> {
    unsafe {
        CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            w!("FpsmaxOverlay"),
            w!("FPSMAX"),
            WS_POPUP,
            0, 0, 1, 1,
            None, None, None, None,
        )
    }
}

fn show(hwnd: HWND, canvas: Option<(Canvas, POINT)>) {
    unsafe {
        let Some((c, at)) = canvas else {
            let _ = ShowWindow(hwnd, SW_HIDE);
            return;
        };
        let blend = BLENDFUNCTION {
            BlendOp: AC_SRC_OVER as u8,
            SourceConstantAlpha: 255,
            AlphaFormat: AC_SRC_ALPHA as u8,
            ..Default::default()
        };
        let _ = UpdateLayeredWindow(hwnd, None, Some(&at), Some(&c.size), Some(c.dc), Some(&POINT::default()), COLORREF(0), Some(&blend), ULW_ALPHA);
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        // Games that go fullscreen put themselves on top; take the place back
        let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
}

fn run(rx: Receiver<Msg>) -> Result<()> {
    unsafe {
        RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(proc), lpszClassName: w!("FpsmaxOverlay"), ..Default::default() });
        let (hud, cross, painter) = (window()?, window()?, Painter::new()?);
        let mut st = State::default();
        loop {
            // Sleeps until a message arrives; the pump below keeps Windows from calling us unresponsive
            let first = match rx.recv_timeout(std::time::Duration::from_millis(1000)) {
                Ok(m) => Some(m),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => None,
                Err(_) => return Ok(()),
            };
            let changed = first.is_some();
            for m in first.into_iter().chain(rx.try_iter()) {
                st.apply(m);
            }
            let mut msg = MSG::default();
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                DispatchMessageW(&msg);
            }
            let Some(cfg) = st.config.clone().filter(|_| changed) else { continue };
            let (sw, sh) = (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
            let k = GetDpiForSystem() as f32 / 96.0;
            let panel = if cfg.visible && cfg.show_hud { draw_hud(&painter, &cfg, &st, k)? } else { None };
            show(hud, panel.map(|c| {
                let m = (16.0 * k) as i32;
                let x = if cfg.hud_position.ends_with("right") { sw - c.size.cx - m } else { m };
                let y = if cfg.hud_position.starts_with("bottom") { sh - c.size.cy - m } else { m };
                (c, POINT { x, y })
            }));
            let aim = if cfg.visible && cfg.crosshair.enabled { Some(draw_crosshair(&painter, &cfg.crosshair, k)?) } else { None };
            show(cross, aim.map(|c| {
                let at = POINT { x: (sw - c.size.cx) / 2, y: (sh - c.size.cy) / 2 };
                (c, at)
            }));
        }
    }
}

pub fn spawn() -> Sender<Msg> {
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        if let Err(e) = run(rx) {
            crate::event(serde_json::json!({ "event": "overlay_error", "message": e.message().to_string() }));
        }
    });
    tx
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(style: &str) -> Config {
        serde_json::from_value(serde_json::json!({
            "visible": true, "showHud": true, "showFps": true, "showGraph": true,
            "hudPosition": "top-left", "hudOpacity": 0.85, "accent": "#5B8CFF",
            "crosshair": { "enabled": true, "style": style, "color": "#10B981", "size": 12, "thickness": 2, "gap": 4, "opacity": 1, "outline": true }
        }))
        .unwrap()
    }

    /// FPSMAX_DUMP=dir writes the raw BGRA images for a human to look at.
    fn dump(c: &Canvas, name: &str) {
        if let Ok(dir) = std::env::var("FPSMAX_DUMP") {
            std::fs::write(format!("{dir}/{name}_{}x{}.bgra", c.size.cx, c.size.cy), c.pixels()).unwrap();
        }
    }

    #[test]
    fn hud_and_every_crosshair_draw_something() {
        let p = Painter::new().unwrap();
        let mut st = State::default();
        assert!(draw_hud(&p, &Config { show_fps: false, ..config("cross") }, &st, 1.0).unwrap().is_none());
        st.apply(Msg::Fps { fps: 143.6, low1: Some(98.2), graph: (0..200).map(|i| if i % 40 == 0 { 24.0 } else { 7.0 + (i % 5) as f32 * 0.3 }).collect() });
        assert_eq!(st.graph.len(), GRAPH_POINTS);
        let row = |l: &str, v: &str, t: &str| Row { label: l.into(), value: v.into(), tone: t.into() };
        st.apply(Msg::Rows(vec![row("GPU", "97%  63°C", ""), row("CPU", "41%", ""), row("RAM", "58%", ""), row("Ping", "14 ms", "ok")]));
        let hud = draw_hud(&p, &config("cross"), &st, 2.0).unwrap().unwrap();
        dump(&hud, "hud");
        assert!(hud.pixels().chunks(4).any(|px| px[3] > 200));
        for style in ["cross", "dot", "circle", "t-shape", "chevron"] {
            let c = draw_crosshair(&p, &config(style).crosshair, 2.0).unwrap();
            dump(&c, style);
            assert!(c.pixels().chunks(4).any(|px| px[3] > 200), "{style}");
        }
    }
}
