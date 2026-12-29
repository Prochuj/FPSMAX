#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod admin;
mod api;
mod app;
mod audit;
mod backup;
mod bios;
mod boost;
mod booster;
mod catalog;
mod counters;
mod cpu;
mod disk;
mod display;
mod fps;
mod games;
mod gpu;
mod guard;
mod hash;
mod hud;
mod icon;
mod monitor;
mod network;
mod os;
mod overlay;
mod power;
mod process;
mod procs;
mod reg;
mod rescue;
mod rules;
mod settings;
mod shell;
mod startup;
mod stats;
mod steam;
mod system;
mod telemetry;
mod tweaks;
mod uninstaller;
mod updater;
mod user_shell;
mod util;
mod winget;
mod wmi;

fn main() {
    let asked = |flag: &str| std::env::args().any(|a| a == flag);
    if asked(guard::FLAG) {
        return guard::run();
    }
    // A program without administrator rights could use these to load its own browser engine into FPSMAX
    #[cfg(not(debug_assertions))]
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().to_uppercase().starts_with("WEBVIEW2_") {
            unsafe { std::env::remove_var(name) }; // no other thread runs yet
        }
    }
    if app::is_first_instance(asked("--relaunch")) {
        app::run(asked("--hidden"));
    }
}
