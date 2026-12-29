//! Everything the window can ask for. Names and arguments follow FpsmaxApi in src/shared/types.ts.

#![allow(clippy::unit_arg)] // commands without an answer send null

use crate::util::{Action, num, text};
use crate::{
    admin, app, audit, backup, bios, boost, booster, cpu, disk, games, hud, monitor, network, procs, rescue, rules, settings, startup,
    telemetry, tweaks, uninstaller, updater, winget,
};
use serde::Serialize;
use serde_json::Value;

struct Args(Vec<Value>);

impl Args {
    fn raw(&self, i: usize) -> &Value {
        self.0.get(i).unwrap_or(&Value::Null)
    }
    fn text(&self, i: usize) -> String {
        text(self.raw(i))
    }
    fn maybe(&self, i: usize) -> Option<String> {
        Some(self.text(i)).filter(|s| !s.is_empty())
    }
    fn on(&self, i: usize) -> bool {
        self.raw(i) == true
    }
    fn pid(&self, i: usize) -> u32 {
        self.raw(i).as_u64().and_then(|n| u32::try_from(n).ok()).unwrap_or(0)
    }
    fn maybe_list(&self, i: usize) -> Option<Vec<String>> {
        Some(self.raw(i).as_array()?.iter().map(text).collect())
    }
    fn list(&self, i: usize) -> Vec<String> {
        self.maybe_list(i).unwrap_or_default()
    }
}

/// The answer as JSON text, which goes to the window without another conversion.
fn out(value: impl Serialize) -> Result<String, String> {
    serde_json::to_string(&value).map_err(|e| e.to_string())
}

pub fn call(method: &str, args: Vec<Value>) -> Result<String, String> {
    let a = Args(args);
    match method {
        // Window
        "minimize" => out(app::minimize()),
        "maximize" => out(app::toggle_maximize()),
        "close" => out(app::close()),
        "isMaximized" => out(app::is_maximized()),

        // Updates
        "getUpdateState" => out(updater::state()),
        "checkForUpdates" => out(updater::check()),
        "installUpdate" => out(updater::install()),

        // Settings
        "getAppSettings" => out(settings::get()),
        "updateAppSettings" => out(app::update_settings(a.raw(0))?),

        // FPS measurement
        "getFpsStatus" => out(monitor::status()),
        "getMeasurableWindows" => out(monitor::windows()),
        "startFps" => out(monitor::start(a.pid(0), &a.text(1))),
        "stopFps" => out(monitor::stop()),
        "getFpsSessions" => out(monitor::sessions()),
        "clearFpsSessions" => out(monitor::clear_sessions()),
        "getFpsTests" => out(monitor::tests()),
        "createFpsTest" => out(monitor::create_test(a.raw(0))),
        "deleteFpsTest" => out(monitor::delete_test(&a.text(0))),
        "armFpsTest" => out(app::arm_test(a.raw(0))),

        // Overlay
        "getOverlayConfig" => out(settings::overlay()),
        "updateOverlayConfig" => out(hud::update(a.raw(0))),
        "toggleOverlay" => out(hud::toggle(a.raw(0).as_bool())),

        // Shortcut groups
        "getShortcutGroups" => out(settings::groups()),
        "saveShortcutGroup" => out(settings::save_group(a.raw(0))),
        "deleteShortcutGroup" => out(settings::delete_group(&a.text(0))),
        "launchShortcutGroup" => out(settings::launch_group(&a.text(0))),

        // This computer
        "getAdminStatus" => out(admin::status()),
        "relaunchAsAdmin" => out(admin::relaunch()),
        "getTelemetry" => out(telemetry::get()),
        "getLiveCounters" => out(rules::live_counters()),
        "getGpuStats" => out(telemetry::gpus()),
        "runHealthAudit" => out(audit::run()),
        "openDisplaySettings" => out(rescue::open_display_settings()),

        // Quick Boost and profiles
        "runQuickBoost" => out(boost::run()),
        "revertQuickBoost" => out(boost::revert()),
        "getQuickBoostState" => out(boost::state()),
        "getActiveProfile" => out(tweaks::active_profile()),
        "applyProfile" => out(tweaks::apply_profile(&a.text(0))),

        // Tweaks
        "getTweaks" => out(tweaks::all()),
        "setTweak" => out(tweaks::set(&a.text(0), a.on(1))),
        "applyRecommendedTweaks" => out(tweaks::apply_recommended(a.maybe_list(0))),
        "applyNvidiaGamingProfile" => out(tweaks::apply_nvidia_profile()),

        // Games
        "scanInstalledGames" => out(games::scan()),
        "optimizeGame" => out(games::optimize(&a.text(0), serde_json::from_value(a.raw(1).clone()).unwrap_or_default())),
        "restoreGameConfig" => out(games::restore_config(&a.text(0))),
        "launchGame" => out(games::launch(&a.text(0))),
        "getAutoBoostStatus" => out(booster::status()),
        "updateAutoBoostConfig" => out(booster::update_config(a.raw(0))),
        "testAutoBoost" => out(booster::test(a.maybe(0))),
        "emergencyRevertAutoBoost" => out(booster::emergency_revert()),
        "setSteamUiPaused" => out(booster::set_steam_paused(a.on(0))),
        "setKernelTimerResolution" => out(booster::set_kernel_timer(a.on(0))),
        "getProgramRules" => out(rules::all()),
        "saveProgramRule" => out(rules::save(a.raw(0))),
        "deleteProgramRule" => out(rules::delete(&a.text(0))),
        "getCpuTopology" => out(cpu::topology()),
        "getCpuTimes" => out(rules::cpu_times()),

        // Disk
        "scanJunk" => out(disk::scan_junk()),
        "cleanJunk" => out(disk::clean(&a.list(0).iter().map(String::as_str).collect::<Vec<_>>())),
        "cleanShaderCache" => out(disk::clean_shaders()),
        "scanLargeFiles" => out(disk::large_files(num(a.raw(0)), &a.text(1))),
        "analyzeDisk" => out(disk::analyze(&a.text(0))),
        "scanDuplicates" => out(disk::duplicates(&a.text(0), num(a.raw(1)))),
        "deleteToRecycleBin" => out(disk::recycle(&a.text(0))),
        "openInExplorer" => out(disk::show_in_explorer(&a.text(0))),
        "getDriveHealth" => out(disk::drive_health()),
        "optimizeDrives" => out(disk::optimize_drives()),
        "getInstalledPrograms" => out(uninstaller::programs()),
        "uninstallProgram" => out(uninstaller::uninstall(&a.text(0))),
        "scanProgramLeftovers" => out(uninstaller::leftovers(&a.text(0), a.maybe(1).as_deref())),
        "cleanProgramLeftovers" => out(uninstaller::clean_leftovers(&a.list(0))),
        "getHibernationInfo" => out(disk::hibernation_info()),
        "setHibernationEnabled" => out(disk::set_hibernation(a.on(0))),
        "runWinSxSCleanup" => out(disk::clean_winsxs()),

        // WinGet
        "getWingetStatus" => out(winget::status()),
        "installWingetApps" => out(winget::install(&a.list(0))),
        "upgradeAllWingetApps" => out(winget::upgrade_all()),

        // Network
        "getNetworkAdapters" => out(network::adapters()),
        "testLatency" => out(network::test_latency()),
        "benchmarkDns" => out(network::benchmark_dns()),
        "setDnsPreset" => out(network::set_dns_preset(&a.text(0), &a.text(1))),
        "getNetworkTweaks" => out(network::tweaks()),
        "setNetworkTweak" => out(network::set_tweak(&a.text(0), a.on(1))),
        "getHostsBlockerStatus" => out(network::hosts_status()),
        "setHostsBlocker" => out(network::set_hosts_blocker(a.on(0))),
        "pingCustomHost" => out(network::ping_host(&a.text(0))),
        "testOptimalMtu" => out(network::test_mtu(a.maybe(0))),
        "getQosRules" => out(network::qos_rules()),
        "addGameQosRule" => out(network::add_qos_rule(&a.text(0), &a.text(1))),
        "removeGameQosRule" => out(network::remove_qos_rule(&a.text(0))),
        "flushDns" => out(network::flush_dns()),
        "resetNetworkStack" => out(network::reset_stack()),
        "renewIp" => out(network::renew_ip()),

        // Startup, processes, services
        "getStartupItems" => out(startup::items()),
        "setStartupItem" => out(startup::set_item(&a.text(0), a.on(1))),
        "getProcesses" => out(procs::all()?),
        "getBackgroundCleanupTargets" => out(procs::cleanup_targets()?),
        "closeBackgroundProcesses" => out(procs::close_background(&a.list(0), a.on(1))?),
        "killProcess" => out(procs::kill(a.pid(0))),
        "suspendProcess" => out(procs::set_suspended(a.pid(0), true)),
        "resumeProcess" => out(procs::set_suspended(a.pid(0), false)),
        "setProcessPriority" => out(procs::set_priority(a.pid(0), &a.text(1))),
        "setProcessAffinity" => out(procs::set_affinity(a.pid(0), &a.text(1))),
        "boostRam" => out(procs::boost_ram()),
        "getManagedServices" => out(startup::services()),
        "setWindowsService" => out(startup::set_service(&a.text(0), &a.text(1))),
        "getTelemetryTasks" => out(startup::telemetry_tasks()),
        "setTelemetryTask" => out(startup::set_telemetry_task(&a.text(0), a.on(1))),
        "disableAllTelemetryTasks" => out(startup::disable_all_telemetry_tasks()),
        "getDebloatApps" => out(startup::debloat_apps()),
        "removeDebloatApps" => out(startup::remove_apps(&a.list(0))),
        "getBiosHardwareInfo" => out(bios::info()),
        "restartToUefi" => out(bios::restart_to_uefi()),

        // Backups and rescue tools
        "createRestorePoint" => out(backup::create_restore_point(a.maybe(0))),
        "getBackups" => out(backup::list()),
        "restoreBackup" => out(backup::restore(&a.text(0))),
        "restoreAllBackups" => out(backup::restore_all()),
        "getWatchdogStatus" => out(backup::watchdog()),
        "resetWatchdogBlocks" => out(backup::reset_watchdog()),
        "getActionLogs" => out(backup::logs()),
        "exportProfile" => with_file(app::pick_profile(true), "Anulowano eksport profilu.", backup::export_profile),
        "importProfile" => with_file(app::pick_profile(false), "Anulowano import profilu.", backup::import_profile),
        "exportDiagnosticReport" => with_file(app::pick_report(), "Anulowano zapisywanie raportu diagnostycznego.", rescue::export_report),
        "runSfcScan" => out(rescue::sfc()),
        "runDismRepair" => out(rescue::dism()),
        "restartExplorer" => out(rescue::restart_explorer()),
        "rebuildIconCache" => out(rescue::rebuild_icon_cache()),
        "resetWindowsUpdate" => out(rescue::reset_windows_update()),
        "repairWinget" => out(winget::repair()),
        "openLegacyPanel" => out(rescue::open_legacy_panel(&a.text(0))),
        _ => Err(format!("Nieznane polecenie: {method}")),
    }
}

fn with_file(path: Option<std::path::PathBuf>, cancelled: &str, work: fn(&std::path::Path) -> Value) -> Result<String, String> {
    match path {
        Some(path) => out(work(&path)),
        None => out(Action::fail(cancelled)),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn every_method_of_the_window_is_answered() {
        let types = include_str!("../../src/shared/types.ts");
        let api = types.split("export interface FpsmaxApi {").nth(1).unwrap();
        let names: Vec<&str> = api
            .lines()
            .filter_map(|l| l.strip_prefix("  ")?.split_once(": (").map(|(name, _)| name.trim_end_matches('?')))
            .filter(|name| !name.starts_with(' ') && !name.starts_with("on"))
            .collect();
        assert!(names.len() > 100, "{names:?}");
        let source = include_str!("api.rs");
        let missing: Vec<_> = names.into_iter().filter(|n| !source.contains(&format!("\"{n}\" =>"))).collect();
        assert!(missing.is_empty(), "{missing:?}");
        assert!(super::call("nonsense", vec![]).is_err());
    }
}
