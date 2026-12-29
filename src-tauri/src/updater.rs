//! Updates of the installed app: looks at the newest GitHub release, downloads its installer into the
//! install folder, which only administrators can write to, and runs it once the user agrees.

use crate::util::{Lock, base64};
use crate::{app, booster, hash, os};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::Duration;

const RELEASE: &str = "https://github.com/Prochuj/FPSMAX/releases/latest/download/";
const INSTALLER: &str = "FPSMAX-Setup.exe";

#[derive(Serialize, Clone, PartialEq)]
pub struct State {
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    percent: Option<u64>,
}

static STATE: Mutex<State> = Mutex::new(State { status: "idle", version: None, percent: None });

/// None for builds that were not installed: they have nothing to replace.
fn folder() -> Option<PathBuf> {
    let dir = std::env::current_exe().ok()?.parent()?.to_owned();
    (!cfg!(debug_assertions) && dir.join("uninstall.exe").exists()).then_some(dir)
}

pub fn installed() -> bool {
    folder().is_some()
}

pub fn state() -> State {
    if installed() { STATE.l().clone() } else { State { status: "unsupported", version: None, percent: None } }
}

fn set(status: &'static str, version: Option<&str>, percent: Option<u64>) {
    let next = State { status, version: version.map(String::from), percent };
    if std::mem::replace(&mut *STATE.l(), next.clone()) != next {
        app::emit("updates:changed", &next);
    }
}

/// Sorts versions; a pre-release comes before its release.
fn rank(version: &str) -> Option<(Vec<u64>, bool, String, u64)> {
    let (numbers, pre) = version.trim().split_once('-').map_or((version.trim(), ""), |(n, p)| (n, p));
    let numbers = numbers.split('.').map(|n| n.parse().ok()).collect::<Option<Vec<u64>>>()?;
    let (label, n) = pre.split_once('.').unwrap_or((pre, "0"));
    Some((numbers, pre.is_empty(), label.into(), n.parse().unwrap_or(0)))
}

#[derive(Debug, PartialEq)]
struct Release {
    version: String,
    sha512: String,
    size: u64,
}

/// latest.yml, the format older versions of FPSMAX read too.
fn parse(yml: &str) -> Option<Release> {
    let field = |name: &str| {
        let line = yml.lines().map(|l| l.trim_start_matches([' ', '-'])).find_map(|l| l.strip_prefix(name)?.strip_prefix(':'))?;
        Some(line.trim().trim_matches(['\'', '"']).to_string())
    };
    Some(Release { version: field("version")?, sha512: field("sha512")?, size: field("size")?.parse().ok()? })
}

fn curl(args: &[&str]) -> Command {
    use std::os::windows::process::CommandExt;
    let mut c = Command::new(os::tool("curl.exe"));
    // -q: a .curlrc of the user must not steer a program with administrator rights
    c.args(["-q", "--silent", "--fail", "--location", "--proto", "=https", "--connect-timeout", "20"]).args(args);
    c.creation_flags(0x0800_0000);
    c
}

fn download(release: &Release, to: &Path) -> Option<()> {
    std::fs::create_dir_all(to.parent()?).ok()?;
    let _ = std::fs::remove_file(to);
    let (path, url) = (to.to_string_lossy(), format!("{RELEASE}{INSTALLER}"));
    // Gives up when nothing arrives for a minute, however large the file is
    let mut child = curl(&["--speed-limit", "1", "--speed-time", "60", "--output", &path, &url]).spawn().ok()?;
    let status = loop {
        if let Some(status) = child.try_wait().ok()? {
            break status;
        }
        let done = std::fs::metadata(to).map_or(0, |m| m.len());
        set("downloading", Some(&release.version), Some((done * 100 / release.size.max(1)).min(100)));
        std::thread::sleep(Duration::from_millis(500));
    };
    let hash = hash::Sha::sha512().file(to, None)?;
    (status.success() && base64(&hash) == release.sha512).then_some(())
}

fn update(dir: &Path) -> Option<()> {
    let answer = curl(&["--max-time", "60", &format!("{RELEASE}latest.yml")]).output().ok()?;
    let release = parse(&String::from_utf8_lossy(&answer.stdout)).filter(|_| answer.status.success())?;
    if rank(&release.version)? <= rank(&app::version())? {
        set("latest", None, None);
        return Some(());
    }
    let file = dir.join("update").join(INSTALLER);
    if download(&release, &file).is_none() {
        let _ = std::fs::remove_file(&file);
        return None;
    }
    set("ready", Some(&release.version), None);
    Some(())
}

pub fn check() -> State {
    if let Some(dir) = folder() {
        {
            let mut state = STATE.l();
            if ["checking", "downloading", "ready"].contains(&state.status) {
                return state.clone();
            }
            *state = State { status: "checking", version: None, percent: None };
        }
        app::emit("updates:changed", &state());
        if update(&dir).is_none() {
            set("error", None, None);
        }
    }
    state()
}

/// The installer closes FPSMAX, replaces it and starts the new version.
pub fn install() {
    if let Some(dir) = folder().filter(|_| STATE.l().status == "ready") {
        // Only once everything is put back, because the installer ends FPSMAX by force
        app::quit_and(move || drop(Command::new(dir.join("update").join(INSTALLER)).args(["/S", "/UPDATE", "--force-run"]).spawn()));
    }
}

pub fn init() {
    let Some(dir) = folder() else { return };
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(10));
        // The installer that has just started this version
        let _ = std::fs::remove_dir_all(dir.join("update"));
        loop {
            // Never spend the player's bandwidth mid-game
            if !booster::game_active() {
                check();
            }
            std::thread::sleep(Duration::from_secs(6 * 60 * 60));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_are_ordered() {
        let sorted = ["2.1.0", "2.2.0-beta.2", "2.2.0-beta.10", "2.2.0", "2.10.0"].map(|v| rank(v).unwrap());
        assert!(sorted.is_sorted_by(|a, b| a < b));
        assert_eq!(rank("latest"), None);
    }

    #[test]
    fn reads_the_release_file() {
        let yml = "version: 2.1.0\nfiles:\n  - url: FPSMAX-Setup.exe\n    sha512: abc+/==\n    size: 112734\npath: FPSMAX-Setup.exe\nsha512: abc+/==\nreleaseDate: '2026-12-01T10:00:00.000Z'\n";
        assert_eq!(parse(yml), Some(Release { version: "2.1.0".into(), sha512: "abc+/==".into(), size: 112_734 }));
        assert_eq!(parse("<html>Not Found</html>"), None);
    }
}
