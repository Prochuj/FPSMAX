//! What the user touches: the window, tray icon, shortcuts, sounds and file dialogs.

use crate::settings::{self, Settings};
use crate::util::{Action, Lock, home};
use crate::{api, backup, boost, booster, disk, hud, monitor, network, os, procs, rescue, rules, shell, updater, user_shell};
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering::SeqCst};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use windows::Win32::Foundation::{CloseHandle, ERROR_ALREADY_EXISTS, GetLastError, HANDLE};
use windows::Win32::System::Diagnostics::Debug::MessageBeep;
use windows::Win32::System::Threading::{CreateEventW, INFINITE, SetEvent, WaitForSingleObject};
use windows::Win32::UI::WindowsAndMessaging::{ASFW_ANY, AllowSetForegroundWindow, MB_OK};
use windows::core::w;

const MAIN: &str = "main";
const SPLASH: &str = "splash";
const FPS_TEST_HOTKEY: &str = "Ctrl+F10";
/// How long the hidden window keeps its memory: long enough for a quick return with everything in place.
const KEEP_HIDDEN: Duration = Duration::from_secs(60);
/// Windows that share a WebView2 profile must have identical arguments. The first three are Tauri's defaults.
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,Translate,OptimizationHints,MediaRouter,\
    SpareRendererForSitePerProcess,BackForwardCache --disable-background-networking --disable-component-update --disable-sync \
    --disable-extensions --no-pings --js-flags=--max-old-space-size=256";

static APP: OnceLock<AppHandle> = OnceLock::new();
/// Held while a window is being opened, shown or thrown away.
static WINDOW: Mutex<()> = Mutex::new(());
/// Grows every time the window is shown or hidden.
static TURN: AtomicU32 = AtomicU32::new(0);
/// Commands of the window that are still running.
static CALLS: AtomicU32 = AtomicU32::new(0);
/// What the pages last heard: (visible, maximized).
static TOLD: Mutex<(bool, bool)> = Mutex::new((false, false));
static SIGNAL: Mutex<Option<Sender<String>>> = Mutex::new(None);

pub fn emit(event: &str, payload: &impl Serialize) {
    if let Some(app) = APP.get() {
        let _ = app.emit(event, payload);
    }
}

pub fn version() -> String {
    APP.get().map_or_else(String::new, |app| app.package_info().version.to_string())
}

fn main_window() -> Option<WebviewWindow> {
    APP.get()?.get_webview_window(MAIN)
}

// --- Commands ---

/// Commands may take minutes, so each has its own thread.
#[tauri::command]
async fn call(method: String, args: Vec<Value>) -> Result<tauri::ipc::Response, String> {
    CALLS.fetch_add(1, SeqCst);
    let done = tauri::async_runtime::spawn_blocking(move || api::call(&method, args)).await;
    CALLS.fetch_sub(1, SeqCst);
    done.map_err(|_| "Wystąpił nieoczekiwany błąd.".to_string())?.map(tauri::ipc::Response::new)
}

/// Pages report what they have reached: "ready", "loaded", "finished", "left".
#[tauri::command]
fn signal(step: String) {
    if let Some(tx) = SIGNAL.l().as_ref() {
        let _ = tx.send(step);
    }
}

// --- Window ---

fn wait_for(rx: &Receiver<String>, step: &str, seconds: u64) -> bool {
    let end = Instant::now() + Duration::from_secs(seconds);
    while let Ok(got) = rx.recv_timeout(end.saturating_duration_since(Instant::now())) {
        if got == step {
            return true;
        }
    }
    false
}

fn builder<'a>(app: &'a AppHandle, label: &str, page: String) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    WebviewWindowBuilder::new(app, label, WebviewUrl::App(page.into()))
        .title("FPSMAX — Optymalizator Windows")
        .decorations(false)
        .visible(false)
        .additional_browser_args(BROWSER_ARGS)
        .devtools(cfg!(debug_assertions))
        .disable_drag_drop_handler()
        .on_new_window(|_, _| NewWindowResponse::Deny)
        // Nothing but the app itself may ever get hold of its commands
        .on_navigation(|url| matches!(url.host_str(), Some("tauri.localhost" | "localhost")))
}

/// Needs WINDOW. Runs outside the main thread, which has to stay free to create the window.
fn open(app: &AppHandle, with_splash: bool) -> tauri::Result<()> {
    let (tx, rx) = channel();
    *SIGNAL.l() = Some(tx);
    *TOLD.l() = (false, false);
    let win = builder(app, MAIN, "index.html".into())
        .inner_size(1280.0, 820.0)
        .min_inner_size(1040.0, 680.0)
        .center()
        .background_color(hud::theme().bg_hex.parse().unwrap_or(tauri::window::Color(8, 13, 28, 255)))
        .build()?;
    if with_splash {
        // The splash is decoration: whatever goes wrong with it, the app itself still opens
        let _ = play_splash(app, &win, &rx);
        if let Some(splash) = app.get_webview_window(SPLASH) {
            let _ = splash.destroy();
        }
    } else {
        wait_for(&rx, "ready", 3);
    }
    *SIGNAL.l() = None;
    reveal(&win);
    Ok(())
}

/// Plays public/splash.html over the bounds of the hidden main window, then reveals the app underneath.
fn play_splash(app: &AppHandle, win: &WebviewWindow, rx: &Receiver<String>) -> tauri::Result<()> {
    let t = hud::theme();
    let colours = [
        ("accent", &t.accent_hex),
        ("soft", &t.accent_soft_hex),
        ("bg", &t.bg_hex),
        ("a", &t.surface_hex),
        ("b", &t.glow_hex[0]),
        ("c", &t.glow_hex[1]),
    ];
    let query: Vec<String> = colours.iter().map(|(name, hex)| format!("{name}={}", hex.replace('#', "%23"))).collect();
    let splash = builder(app, SPLASH, format!("splash.html?{}", query.join("&")))
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .focused(false)
        .focusable(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .build()?;
    splash.set_ignore_cursor_events(true)?;
    // Without the invisible frame around the main window
    splash.set_position(win.inner_position()?)?;
    splash.set_size(win.inner_size()?)?;
    let mut ready = false;
    let loaded = {
        let end = Instant::now() + Duration::from_secs(4);
        loop {
            match rx.recv_timeout(end.saturating_duration_since(Instant::now())) {
                Ok(step) if step == "loaded" => break true,
                Ok(step) => ready |= step == "ready",
                Err(_) => break false,
            }
        }
    };
    if !loaded {
        return Ok(());
    }
    splash.show()?;
    // A slow start must not trap the user behind the splash
    let _ = ready || wait_for(rx, "ready", 8);
    splash.eval("finish()")?;
    if wait_for(rx, "finished", 6) {
        reveal(win);
        let _ = win.eval("window.enterApp?.()");
        splash.eval("leave()")?;
        wait_for(rx, "left", 2);
    }
    Ok(())
}

fn reveal(win: &WebviewWindow) {
    TURN.fetch_add(1, SeqCst);
    let _ = win.unminimize();
    let _ = win.show();
    let _ = win.set_focus();
    tell(win);
}

/// Shows the window, opening it again if it was thrown away in the tray.
pub fn show() {
    std::thread::spawn(|| {
        let _one = WINDOW.l();
        match (main_window(), APP.get()) {
            (Some(win), _) => reveal(&win),
            (None, Some(app)) => drop(open(app, false)),
            _ => {}
        }
    });
}

/// Hides the window in the tray. After a while without it the whole browser engine goes too.
fn hide(win: &WebviewWindow) {
    let turn = TURN.fetch_add(1, SeqCst) + 1;
    let _ = win.hide();
    tell(win);
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(KEEP_HIDDEN);
            let _one = WINDOW.l();
            if TURN.load(SeqCst) != turn {
                return;
            }
            // Someone started a scan and left: the result needs its page
            if CALLS.load(SeqCst) == 0 {
                if let Some(win) = main_window() {
                    let _ = win.destroy();
                }
                return;
            }
        }
    });
}

/// Pages stop refreshing while nobody can see them.
fn tell(win: &WebviewWindow) {
    let visible = win.is_visible().unwrap_or(false) && !win.is_minimized().unwrap_or(false);
    let now = (visible, win.is_maximized().unwrap_or(false));
    let before = std::mem::replace(&mut *TOLD.l(), now);
    if before.0 != now.0 {
        emit("window:visibility-changed", &now.0);
    }
    if before.1 != now.1 {
        emit("window:maximize-changed", &now.1);
    }
}

pub fn minimize() {
    main_window().map(|w| w.minimize());
}

pub fn is_maximized() -> bool {
    main_window().is_some_and(|w| w.is_maximized().unwrap_or(false))
}

pub fn toggle_maximize() {
    main_window().map(|w| if is_maximized() { w.unmaximize() } else { w.maximize() });
}

pub fn close() {
    match main_window() {
        Some(win) if settings::get().minimize_to_tray => hide(&win),
        _ => quit(),
    }
}

// --- Settings with an effect outside their file ---

fn set_autostart(on: bool) -> Result<(), String> {
    user_shell::set_autostart(on, if settings::get().minimize_to_tray { "--hidden" } else { "" })?;
    // Entry left by versions before 2.0.1
    let _ = os::reg_delete_value(r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run", "electron.app.FPSMAX");
    Ok(())
}

pub fn update_settings(patch: &Value) -> Result<Settings, String> {
    if let Some(on) = patch["startWithWindows"].as_bool().filter(|_| updater::installed()) {
        set_autostart(on)?;
    }
    let (before, after) = settings::update(patch);
    if after.overlay_hotkey != before.overlay_hotkey {
        register_hotkeys();
    }
    if after.measure_fps != before.measure_fps {
        monitor::set_auto(after.measure_fps);
    }
    if after.theme != before.theme && settings::overlay().visible {
        hud::sync();
    }
    Ok(after)
}

// --- Shortcuts ---

/// Returns whether the shortcut of the FPS test works, if it is needed at all.
fn register_hotkeys() -> bool {
    let Some(app) = APP.get() else { return false };
    let on = |keys: &str, work: fn()| {
        app.global_shortcut()
            .on_shortcut(keys, move |_, _, event| {
                if event.state() == ShortcutState::Pressed {
                    std::thread::spawn(work);
                }
            })
            .is_ok()
    };
    let _ = app.global_shortcut().unregister_all();
    on(&settings::get().overlay_hotkey, || drop(hud::toggle(None)));
    !monitor::is_armed() || on(FPS_TEST_HOTKEY, run_fps_test)
}

/// The user is inside a fullscreen game, so the start and the end are signalled with a sound.
fn run_fps_test() {
    let beep = || unsafe { drop(MessageBeep(MB_OK)) };
    beep();
    let done = monitor::capture();
    beep();
    if !done.success {
        std::thread::sleep(Duration::from_millis(250));
        beep();
    }
}

pub fn arm_test(arm: &Value) -> Action {
    monitor::arm(arm);
    if register_hotkeys() { Action::ok("") } else { Action::fail(format!("Skrót {FPS_TEST_HOTKEY} jest zajęty przez inny program.")) }
}

// --- File dialogs ---

fn owner() -> Option<isize> {
    main_window()?.hwnd().ok().map(|h| h.0 as isize)
}

pub fn pick_profile(save: bool) -> Option<PathBuf> {
    let title = if save { "Eksportuj profil optymalizacji FPSMAX" } else { "Importuj profil optymalizacji FPSMAX" };
    let path = backup::default_export_path();
    shell::pick_file(owner(), title, &[("Profil FPSMAX (JSON)", "json")], save.then_some(path.as_path()))
}

pub fn pick_report() -> Option<PathBuf> {
    let types = [("Raport Markdown (*.md)", "md"), ("Raport JSON (*.json)", "json")];
    let path = home().join("Desktop").join(rescue::report_name());
    shell::pick_file(owner(), "Zapisz raport diagnostyczny FPSMAX", &types, Some(&path))
}

// --- Tray ---

fn tray_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let item = |id: &str, text: &str| MenuItem::with_id(app, id, text, true, None::<&str>);
    let line = || PredefinedMenuItem::separator(app);
    Menu::with_items(
        app,
        &[
            &item("open", "Otwórz FPSMAX")?,
            &line()?,
            &item("boost", if boost::active() { "Cofnij 1-Klik Boost" } else { "Aktywuj 1-Klik Boost" })?,
            &item("ram", "Wyczyść pamięć RAM")?,
            &item("temp", "Wyczyść pliki TEMP")?,
            &item("shaders", "Wyczyść Cache Shaderów")?,
            &item("dns", "Wyczyść pamięć DNS")?,
            &item("steam", if booster::steam_paused() { "Przywróć interfejs Steam" } else { "Wyłącz interfejs Steam" })?,
            &line()?,
            &item("overlay", if settings::overlay().visible { "Ukryj nakładkę" } else { "Pokaż nakładkę" })?,
            &line()?,
            &item("quit", "Zakończ FPSMAX")?,
        ],
    )
}

fn on_tray_menu(id: &str) {
    match id {
        "open" => show(),
        "boost" if boost::active() => drop(boost::revert()),
        "boost" => drop(boost::run()),
        "ram" => drop(procs::boost_ram()),
        "temp" => drop(disk::clean(&["user-temp", "windows-temp"])),
        "shaders" => drop(disk::clean_shaders()),
        "dns" => drop(network::flush_dns()),
        "steam" => drop(booster::set_steam_paused(!booster::steam_paused())),
        "overlay" => drop(hud::toggle(None)),
        _ => quit(),
    }
}

/// Brings the names in the tray menu up to date.
pub fn refresh_tray() {
    // Its own thread: the caller may hold a lock that the main thread, which owns the menu, waits for
    std::thread::spawn(|| {
        if let Some(app) = APP.get()
            && let (Some(tray), Ok(menu)) = (app.tray_by_id(MAIN), tray_menu(app))
        {
            let _ = tray.set_menu(Some(menu));
        }
    });
}

fn create_tray(app: &AppHandle) -> tauri::Result<()> {
    TrayIconBuilder::with_id(MAIN)
        .icon(tauri::include_image!("../assets/tray.png"))
        .tooltip("FPSMAX — Optymalizator Windows")
        .menu(&tray_menu(app)?)
        .show_menu_on_left_click(false)
        .on_menu_event(|_, event| {
            std::thread::spawn(move || on_tray_menu(event.id().as_ref()));
        })
        .on_tray_icon_event(|_, event| match event {
            TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } => show(),
            TrayIconEvent::Enter { .. } => refresh_tray(),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

// --- Start and end ---

/// False when FPSMAX already runs; its window is then brought to the front. `wait` lets a previous
/// instance finish, after a restart with administrator rights.
pub fn is_first_instance(wait: bool) -> bool {
    struct Event(HANDLE);
    unsafe impl Send for Event {}

    for _ in 0..if wait { 100 } else { 1 } {
        let (event, exists) = unsafe {
            // Fails when an instance with higher rights owns the event
            let Ok(event) = CreateEventW(None, false, false, w!("Local\\FPSMAX-show")) else { return false };
            (Event(event), GetLastError() == ERROR_ALREADY_EXISTS)
        };
        if !exists {
            std::thread::spawn(move || {
                let event = event;
                while unsafe { WaitForSingleObject(event.0, INFINITE) }.0 == 0 {
                    show();
                }
            });
            return true;
        }
        unsafe {
            if !wait {
                let _ = AllowSetForegroundWindow(ASFW_ANY);
                let _ = SetEvent(event.0);
            }
            let _ = CloseHandle(event.0);
        }
        std::thread::sleep(Duration::from_millis(if wait { 150 } else { 0 }));
    }
    false
}

/// Puts everything back that must not outlive FPSMAX, then ends it.
pub fn quit() {
    quit_and(|| {});
}

pub fn quit_and(last: impl FnOnce() + Send + 'static) {
    static QUITTING: AtomicBool = AtomicBool::new(false);
    if QUITTING.swap(true, SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        let Some(app) = APP.get() else { return };
        main_window().map(|w| w.hide());
        let _ = app.global_shortcut().unregister_all();
        // Give a running FPS session a moment to be stored
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            monitor::dispose();
            let _ = tx.send(());
        });
        let _ = rx.recv_timeout(Duration::from_millis(2500));
        booster::dispose();
        backup::flush();
        settings::flush();
        last();
        app.exit(0);
    });
}

fn start(app: &AppHandle, hidden: bool) {
    let s = settings::get();
    if !hidden {
        let app = app.clone();
        std::thread::spawn(move || {
            let _one = WINDOW.l();
            if open(&app, s.startup_animation).is_err() {
                quit();
            }
        });
    }
    register_hotkeys();
    std::thread::spawn(move || {
        booster::init();
        rules::init();
        monitor::init(s.measure_fps);
        updater::init();
        if s.start_with_windows && updater::installed() && !user_shell::has_autostart() {
            let _ = set_autostart(true);
        }
        if s.auto_start_boost {
            boost::run();
        }
    });
}

pub fn run(hidden: bool) {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![call, signal])
        .setup(move |app| {
            let app = APP.get_or_init(|| app.handle().clone());
            create_tray(app)?;
            start(app, hidden);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Tauri needs only the WebView2 runtime, which the installer provides");
    app.run(|app, event| match event {
        // Only quit() ends the app, not the last window
        RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
        RunEvent::WindowEvent { label, event, .. } if label == MAIN => match event {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                close();
            }
            WindowEvent::Resized(_) => {
                if let Some(win) = app.get_webview_window(MAIN) {
                    tell(&win);
                }
            }
            _ => {}
        },
        _ => {}
    });
}
