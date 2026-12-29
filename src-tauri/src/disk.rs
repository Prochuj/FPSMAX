//! Junk, large files, duplicates, drive health and hibernation.
use crate::hash::{Sha, hex};
use crate::os::{self, CIMV2, STORAGE};
use crate::util::{Action, Cache, env_dir, file_time_iso, has_any, home, now_iso, num, parallel, reg_num, size_text, text};
use crate::{admin, backup, bios, shell, tweaks};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::Metadata;
use std::io::{Read, Seek, SeekFrom};
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const MB: u64 = 1 << 20;

// --- Walking folders ---

/// Keeps a walk over an endless disk within bounds.
struct Limits {
    depth: u32,
    entries: u32,
    deadline: Instant,
}

impl Limits {
    fn new(depth: u32, entries: u32, seconds: u64) -> Self {
        Limits { depth, entries, deadline: Instant::now() + Duration::from_secs(seconds) }
    }
    fn spent(&self) -> bool {
        self.entries == 0 || Instant::now() > self.deadline
    }
}

/// Calls `file` for every file. Links and junctions are never followed.
fn walk(dir: &Path, depth: u32, limits: &mut Limits, enter: &dyn Fn(&Path) -> bool, file: &mut dyn FnMut(PathBuf, &Metadata)) {
    if depth > limits.depth || limits.spent() {
        return;
    }
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        if limits.spent() {
            return;
        }
        limits.entries -= 1;
        // Comes with the folder listing, so no file has to be opened
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            let path = entry.path();
            if enter(&path) {
                walk(&path, depth + 1, limits, enter, file);
            }
        } else if meta.is_file() {
            file(entry.path(), &meta);
        }
    }
}

fn lower(path: &Path) -> String {
    path.to_string_lossy().trim_end_matches('\\').to_lowercase()
}

fn inside(path: &str, folder: &str) -> bool {
    path.strip_prefix(folder).is_some_and(|rest| rest.is_empty() || rest.starts_with('\\'))
}

/// Existing folders without repeats and without those inside another one on the list.
fn distinct(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = paths.into_iter().filter(|p| !p.as_os_str().is_empty() && p.is_dir()).collect();
    // Compared part by part: as text, "a2" would come between "a" and "a\\b"
    found.sort_by_cached_key(|p| PathBuf::from(lower(p)));
    found.dedup_by(|b, a| inside(&lower(b), &lower(a)));
    found
}

fn worth_entering(dir: &Path) -> bool {
    let path = lower(dir);
    let name = dir.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
    let skipped = ["node_modules", ".git", "$recycle.bin", "system volume information", "winsxs", "windowsapps"];
    let system = [r"c:\windows", r"c:\program files", r"c:\program files (x86)", r"c:\programdata", r"c:\recovery"];
    !skipped.contains(&name.as_str()) && !system.iter().any(|s| inside(&path, s))
}

/// The user's folders, or the one chosen in the window.
fn roots(folder: &str, defaults: &[&str]) -> (Vec<PathBuf>, String) {
    let folder = folder.trim();
    let drive = folder.trim_end_matches(':');
    let chosen = if drive.len() == 1 && drive.as_bytes()[0].is_ascii_alphabetic() {
        PathBuf::from(format!("{}:\\", drive.to_uppercase()))
    } else {
        std::path::absolute(folder).unwrap_or_default()
    };
    if !folder.is_empty() && chosen.is_dir() {
        let shown = chosen.display().to_string();
        return (vec![chosen], shown);
    }
    (distinct(defaults.iter().map(|d| home().join(d)).collect()), home().display().to_string())
}

// --- Junk ---

const DAY: Duration = Duration::from_secs(24 * 3600);

/// Unpacked files keep old modification dates, so the creation date counts as well.
fn recent(meta: &Metadata) -> bool {
    let fresh = |t: std::io::Result<std::time::SystemTime>| t.is_ok_and(|t| t.elapsed().map_or(true, |age| age < DAY));
    fresh(meta.modified()) || fresh(meta.created())
}

/// A copy running from inside TEMP. Compared by name, because TEMP may be a short 8.3 path.
fn is_own_folder(dir: &Path) -> bool {
    let exe = std::env::current_exe().unwrap_or_default();
    exe.parent().and_then(Path::file_name).zip(dir.file_name()).is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
}

struct Junk {
    id: &'static str,
    name: &'static str,
    description: &'static str,
    group: &'static str,
    hint: &'static str,
    admin: bool,
    safe: bool,
    paths: fn() -> Vec<PathBuf>,
}

fn local(path: &str) -> PathBuf {
    env_dir("LOCALAPPDATA").join(path)
}
fn roaming(path: &str) -> PathBuf {
    env_dir("APPDATA").join(path)
}
fn windows(path: &str) -> PathBuf {
    env_dir("SYSTEMROOT").join(path)
}

fn browser_caches() -> Vec<PathBuf> {
    // Only cache folders: never cookies, passwords, bookmarks or history
    const CACHES: [&str; 3] = ["Cache", "Code Cache", "GPUCache"];
    let mut out = Vec::new();
    for data in [r"Google\Chrome\User Data", r"Microsoft\Edge\User Data", r"BraveSoftware\Brave-Browser\User Data"] {
        for profile in std::fs::read_dir(local(data)).into_iter().flatten().flatten() {
            let name = profile.file_name().to_string_lossy().into_owned();
            let real = profile.file_type().is_ok_and(|t| t.is_dir());
            if real && (name == "Default" || name == "Guest Profile" || name.starts_with("Profile ")) {
                out.extend(CACHES.map(|c| profile.path().join(c)));
            }
        }
    }
    for profile in std::fs::read_dir(local(r"Mozilla\Firefox\Profiles")).into_iter().flatten().flatten() {
        if profile.file_type().is_ok_and(|t| t.is_dir()) {
            out.push(profile.path().join("cache2"));
        }
    }
    let opera = r"Opera Software\Opera GX Stable";
    out.extend(CACHES.map(|c| local(opera).join(c)));
    out.extend(["Code Cache", "GPUCache"].map(|c| roaming(opera).join(c)));
    out
}

const JUNK: &[Junk] = &[
    Junk {
        id: "user-temp",
        name: "Pliki tymczasowe użytkownika",
        description: "Tymczasowe pliki aplikacji i instalatorów w katalogu %TEMP%.",
        group: "system",
        hint: "%TEMP%",
        admin: false,
        safe: true,
        paths: || vec![env_dir("TEMP"), env_dir("TMP")],
    },
    Junk {
        id: "windows-temp",
        name: "Pliki tymczasowe Windows",
        description: "Systemowe pliki robocze i logi tymczasowe z C:\\Windows\\Temp.",
        group: "system",
        hint: "C:\\Windows\\Temp",
        admin: true,
        safe: true,
        paths: || vec![windows("Temp")],
    },
    Junk {
        id: "shader-cache",
        name: "Cache Shaderów GPU",
        description: "Pamięć podręczna skompilowanych shaderów DirectX, NVIDIA, AMD i Intel. Czyszczenie usuwa stuttering po aktualizacjach sterowników.",
        group: "shaders",
        hint: "DirectX / NVIDIA / AMD / Intel Shader Cache",
        admin: false,
        safe: true,
        paths: || {
            let mut out: Vec<_> =
                ["D3DSCache", r"NVIDIA\DXCache", r"NVIDIA\GLCache", r"AMD\DxCache", r"AMD\GLCache", r"Intel\ShaderCache"].map(local).into();
            out.push(env_dir("TEMP").join(r"NVIDIA Corporation\NV_Cache"));
            out
        },
    },
    Junk {
        id: "browser-cache",
        name: "Cache przeglądarek",
        description: "Wyłącznie pliki cache (Chrome, Edge, Brave, Opera GX, Firefox). Hasła, ciasteczka i zakładki pozostają nienaruszone.",
        group: "browsers",
        hint: "Chrome, Edge, Brave, Opera GX, Firefox (tylko Cache)",
        admin: false,
        safe: true,
        paths: browser_caches,
    },
    Junk {
        id: "launcher-cache",
        name: "Cache launcherów i aplikacji",
        description: "Tymczasowe dane webowe Discorda, Steama oraz Spotify (bez wylogowywania).",
        group: "launchers",
        hint: "Discord, Steam, Spotify (tylko Cache)",
        admin: false,
        safe: true,
        paths: || {
            let mut out: Vec<_> = [
                r"discord\Cache", r"discord\Code Cache", r"discord\GPUCache", r"discordptb\Cache", r"discordptb\Code Cache",
                r"discordcanary\Cache", r"discordcanary\Code Cache",
            ]
            .map(roaming)
            .into();
            out.extend([r"Steam\htmlcache", r"Spotify\Storage"].map(local));
            out.push(env_dir("ProgramFiles(x86)").join(r"Steam\appcache\httpcache"));
            out
        },
    },
    Junk {
        id: "windows-update",
        name: "Pamięć podręczna Windows Update",
        description: "Pobrane pakiety instalacyjne aktualizacji systemu Windows.",
        group: "system",
        hint: "C:\\Windows\\SoftwareDistribution\\Download",
        admin: true,
        safe: false,
        paths: || vec![windows(r"SoftwareDistribution\Download")],
    },
    Junk {
        id: "delivery-opt-cache",
        name: "Cache Delivery Optimization",
        description: "Tymczasowe fragmenty aktualizacji P2P systemu Windows (Delivery Optimization).",
        group: "system",
        hint: "C:\\Windows\\ServiceProfiles\\NetworkService\\...\\DeliveryOptimization\\Cache",
        admin: true,
        safe: true,
        paths: || vec![windows(r"ServiceProfiles\NetworkService\AppData\Local\Microsoft\Windows\DeliveryOptimization\Cache")],
    },
    Junk {
        id: "thumbnails-cache",
        name: "Cache miniatur Eksploratora",
        description: "Pliki bazy podglądu miniatur (thumbcache_*.db) — Windows odbudowuje je automatycznie.",
        group: "system",
        hint: "%LOCALAPPDATA%\\Microsoft\\Windows\\Explorer\\thumbcache_*.db",
        admin: false,
        safe: true,
        paths: || vec![local(r"Microsoft\Windows\Explorer")],
    },
    Junk {
        id: "crash-reports",
        name: "Raporty błędów i zrzuty pamięci",
        description: "Archiwalne raporty awarii Windows Error Reporting oraz pliki CrashDumps.",
        group: "system",
        hint: "WER ReportQueue & %LOCALAPPDATA%\\CrashDumps",
        admin: false,
        safe: true,
        paths: || vec![env_dir("PROGRAMDATA").join(r"Microsoft\Windows\WER\ReportQueue"), local("CrashDumps")],
    },
    Junk {
        id: RECYCLE_BIN,
        name: "Kosz systemowy",
        description: "Trwale opróżnia zawartość Kosza Windows na wszystkich dyskach.",
        group: "recycle",
        hint: "Kosz Windows ($Recycle.Bin)",
        admin: false,
        safe: false,
        paths: Vec::new,
    },
];
const RECYCLE_BIN: &str = "recycle-bin";

impl Junk {
    /// Temporary folders: fresh files may still be in use.
    fn keeps_recent(&self) -> bool {
        self.id.ends_with("-temp")
    }
    /// The thumbnail cache shares its folder with other files, so only its own go.
    fn wants(&self, path: &Path) -> bool {
        let name = path.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
        self.id != "thumbnails-cache" || (name.starts_with("thumbcache_") && name.ends_with(".db"))
    }
    fn enters(&self, dir: &Path) -> bool {
        self.id != "thumbnails-cache" && !is_own_folder(dir)
    }
}

fn bin_size() -> (u64, u64) {
    if cfg!(test) {
        return (0, 0);
    }
    shell::bin().map_or((0, 0), |b| (b.size_bytes, b.file_count))
}

pub fn scan_junk() -> Value {
    let sizes = parallel(JUNK, |j| {
        if j.id == RECYCLE_BIN {
            return bin_size();
        }
        let (mut size, mut files) = (0, 0);
        let mut limits = Limits::new(10, 200_000, 5);
        for dir in distinct((j.paths)()) {
            walk(&dir, 0, &mut limits, &|d| j.enters(d), &mut |path, meta| {
                if j.wants(&path) && !(j.keeps_recent() && recent(meta)) {
                    size += meta.len();
                    files += 1;
                }
            });
        }
        (size, files)
    });
    let row = |(j, (size, files)): (&Junk, &(u64, u64))| {
        json!({ "id": j.id, "name": j.name, "description": j.description, "group": j.group, "pathHint": j.hint,
            "sizeBytes": size, "fileCount": files, "requiresAdmin": j.admin, "safeByDefault": j.safe })
    };
    json!({
        "categories": JUNK.iter().zip(&sizes).map(row).collect::<Vec<_>>(),
        "totalBytes": sizes.iter().map(|s| s.0).sum::<u64>(),
        "totalFiles": sizes.iter().map(|s| s.1).sum::<u64>(),
        "scannedAt": now_iso(),
    })
}

#[derive(Default)]
struct Tally {
    freed: u64,
    deleted: u64,
    skipped: u64,
}

fn clean_folder(dir: &Path, depth: u32, junk: &Junk, tally: &mut Tally) {
    if depth > 12 {
        return;
    }
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let (path, Ok(meta)) = (entry.path(), entry.metadata()) else { continue };
        if meta.is_dir() {
            if !junk.enters(&path) {
                continue;
            }
            // Checked first: emptying a folder changes its date
            let keep = junk.keeps_recent() && recent(&meta);
            clean_folder(&path, depth + 1, junk, tally);
            if !keep {
                let _ = std::fs::remove_dir(&path); // fails while something is left inside
            }
        } else if !meta.is_file() || (junk.keeps_recent() && recent(&meta)) {
            tally.skipped += 1; // a link, or a file that may still be in use
        } else if junk.wants(&path) {
            match std::fs::remove_file(&path) {
                Ok(()) => {
                    tally.freed += meta.len();
                    tally.deleted += 1;
                }
                Err(_) => tally.skipped += 1,
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cleaned {
    pub freed_bytes: u64,
    pub deleted_files: u64,
    pub skipped_files: u64,
    pub category_results: Vec<Value>,
    pub message: String,
}

pub fn clean(ids: &[&str]) -> Cleaned {
    let mut total = Tally::default();
    let mut results = Vec::new();
    for j in JUNK.iter().filter(|j| ids.contains(&j.id)) {
        let mut one = Tally::default();
        let mut result = json!({ "id": j.id });
        if j.id == RECYCLE_BIN {
            let before = bin_size();
            if !cfg!(test) && shell::empty_bin().is_err() {
                result["error"] = json!("Część elementów w Koszu była zablokowana.");
            }
            let after = bin_size();
            (one.freed, one.deleted) = (before.0.saturating_sub(after.0), before.1.saturating_sub(after.1));
        }
        for dir in distinct((j.paths)()) {
            clean_folder(&dir, 0, j, &mut one);
        }
        result["freedBytes"] = json!(one.freed);
        result["deletedFiles"] = json!(one.deleted);
        results.push(result);
        total = Tally { freed: total.freed + one.freed, deleted: total.deleted + one.deleted, skipped: total.skipped + one.skipped };
    }
    let Tally { freed, deleted, skipped } = total;
    let message = if results.is_empty() {
        "Nie wybrano żadnych kategorii do czyszczenia.".into()
    } else if deleted > 0 || freed > 0 {
        let rest = if skipped > 0 { format!(", pominięto {skipped} używanych") } else { String::new() };
        format!("Wyczyszczono {} ({deleted} plików{rest}).", size_text(freed))
    } else if skipped > 0 {
        format!("Pliki są aktualnie używane przez system (pominięto {skipped}).")
    } else {
        "Wybrane lokalizacje są już czyste.".into()
    };
    if !results.is_empty() {
        backup::log("disk", "Czyszczenie śmieci dyskowych", "success", &message);
    }
    Cleaned { freed_bytes: freed, deleted_files: deleted, skipped_files: skipped, category_results: results, message }
}

pub fn clean_shaders() -> Cleaned {
    let done = clean(&["shader-cache"]);
    let message = if done.freed_bytes > 0 {
        format!("Wyczyszczono cache shaderów GPU: zwolniono {} ({} plików).", size_text(done.freed_bytes), done.deleted_files)
    } else {
        "Cache shaderów GPU jest już czysty lub pliki są aktualnie w użyciu.".into()
    };
    Cleaned { message, ..done }
}

// --- Large files and disk analysis ---

fn extension(path: &Path) -> String {
    path.extension().map(|e| format!(".{}", e.to_string_lossy().to_lowercase())).unwrap_or_default()
}

/// The largest files seen so far.
struct Largest(Vec<(u64, Value)>, usize);

impl Largest {
    fn add(&mut self, path: &Path, meta: &Metadata) {
        if self.0.len() == self.1 && self.0.last().is_some_and(|l| l.0 >= meta.len()) {
            return;
        }
        let ext = extension(path);
        let entry = json!({
            "path": path, "name": path.file_name().unwrap_or_default().to_string_lossy(), "directory": path.parent(),
            "extension": if ext.is_empty() { "(brak)" } else { &ext }, "sizeBytes": meta.len(), "modifiedAt": file_time_iso(meta.modified()),
        });
        let at = self.0.partition_point(|l| l.0 >= meta.len());
        self.0.insert(at, (meta.len(), entry));
        self.0.truncate(self.1);
    }
    fn list(self) -> Vec<Value> {
        self.0.into_iter().map(|l| l.1).collect()
    }
}

pub fn large_files(min_mb: Option<f64>, folder: &str) -> Value {
    let min_mb = min_mb.filter(|m| *m > 0.0).unwrap_or(100.0).max(1.0);
    let (dirs, shown) = roots(folder, &["Downloads", "Desktop", "Documents", "Videos"]);
    let (mut found, mut total) = (Largest(Vec::new(), 100), 0);
    let mut limits = Limits::new(8, 400_000, 10);
    for dir in dirs {
        walk(&dir, 0, &mut limits, &worth_entering, &mut |path, meta| {
            total += meta.len();
            if meta.len() as f64 >= min_mb * MB as f64 {
                found.add(&path, meta);
            }
        });
    }
    json!({ "files": found.list(), "totalScannedSizeBytes": total, "rootPath": shown, "minSizeMb": min_mb, "scannedAt": now_iso() })
}

/// (id, label, colour, extensions, parts of the path); the first that matches counts.
type Kind = (&'static str, &'static str, &'static str, &'static [&'static str], &'static [&'static str]);
const KINDS: [Kind; 6] = [
    ("temp", "Pliki tymczasowe i Cache", "#EAB308", &[".tmp", ".log", ".dmp", ".cache", ".bak"], &["\\temp\\", "\\cache\\"]),
    ("media", "Wideo, Zdjęcia i Audio", "#F97316", &[
        ".mp4", ".mkv", ".avi", ".mov", ".wmv", ".webm", ".flv", ".mp3", ".wav", ".flac", ".ogg", ".png", ".jpg", ".jpeg", ".webp", ".bmp", ".psd",
    ], &[]),
    ("archives", "Instalatory i Archiwa", "#8B5CF6", &[".zip", ".rar", ".7z", ".iso", ".msi", ".exe", ".cab", ".tar", ".gz", ".img"], &[]),
    ("games", "Gry i Aplikacje", "#10B981", &[".pak", ".vpk", ".wad", ".rpf", ".ba2", ".bsa", ".forge", ".bin", ".dll"],
        &["\\steam\\", "\\epic games\\", "\\games\\"]),
    ("documents", "Dokumenty i Projekty", "#06B6D4",
        &[".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".txt", ".md", ".json", ".csv", ".xml"], &[]),
    ("other", "Pozostałe pliki", "#71717A", &[], &[]),
];

fn kind_of(path: &Path) -> usize {
    let (ext, full) = (extension(path), lower(path));
    KINDS.iter().position(|k| k.3.contains(&ext.as_str()) || k.4.iter().any(|p| full.contains(p))).unwrap_or(KINDS.len() - 1)
}

pub fn analyze(folder: &str) -> Value {
    let (mut dirs, shown) = roots(folder, &["Downloads", "Videos", "Pictures", "Documents", "Desktop", "Music"]);
    if shown == home().display().to_string() {
        dirs.push(env_dir("TEMP"));
        dirs = distinct(dirs);
    }
    let (mut largest, mut sizes) = (Largest(Vec::new(), 25), [(0u64, 0u64); KINDS.len()]);
    let mut limits = Limits::new(7, 400_000, 7);
    for dir in dirs {
        walk(&dir, 0, &mut limits, &worth_entering, &mut |path, meta| {
            let s = &mut sizes[kind_of(&path)];
            *s = (s.0 + meta.len(), s.1 + 1);
            if meta.len() >= 25 * MB {
                largest.add(&path, meta);
            }
        });
    }
    let mut kinds: Vec<_> = KINDS.iter().zip(sizes).filter(|(_, s)| s.1 > 0).collect();
    kinds.sort_by_key(|(_, s)| std::cmp::Reverse(s.0));
    let row = |((id, label, color, ..), (size, files)): &(&Kind, (u64, u64))| {
        json!({ "category": id, "label": label, "sizeBytes": size, "fileCount": files, "color": color })
    };
    json!({ "rootPath": shown, "totalAnalyzedBytes": sizes.iter().map(|s| s.0).sum::<u64>(),
        "categories": kinds.iter().map(row).collect::<Vec<_>>(), "largeFiles": largest.list(), "scannedAt": now_iso() })
}

// --- Duplicates ---

/// Digest of the first and last 64 KB: cheap, and enough to tell most files of the same size apart.
fn ends_hash(path: &Path, size: u64) -> Option<Vec<u8>> {
    let mut f = std::fs::File::open(path).ok()?;
    let mut buf = vec![0; size.min(65536) as usize];
    let mut sha = Sha::sha256();
    f.read_exact(&mut buf).ok()?;
    sha.add(&buf);
    f.seek(SeekFrom::End(-(buf.len() as i64))).ok()?;
    f.read_exact(&mut buf).ok()?;
    sha.add(&buf);
    Some(sha.finish())
}

type Files = Vec<(PathBuf, String)>;

/// Files that share a digest; unreadable ones are left out.
fn same(files: Files, digest: impl Fn(&Path) -> Option<Vec<u8>>) -> Vec<(Vec<u8>, Files)> {
    let mut groups: HashMap<Vec<u8>, Files> = HashMap::new();
    for f in files {
        if let Some(h) = digest(&f.0) {
            groups.entry(h).or_default().push(f);
        }
    }
    groups.into_iter().filter(|(_, g)| g.len() > 1).collect()
}

pub fn duplicates(folder: &str, min_mb: Option<f64>) -> Value {
    /// The file is only in the cloud: reading it would download it.
    const ONLINE_ONLY: u32 = 0x0040_0000 | 0x0004_0000 | 0x1000;
    let min = (min_mb.unwrap_or(1.0).max(1.0) * MB as f64) as u64;
    let (dirs, shown) = roots(folder, &["Downloads", "Documents", "Desktop", "Pictures", "Videos"]);
    let mut by_size: HashMap<u64, Vec<(PathBuf, String)>> = HashMap::new();
    let mut limits = Limits::new(7, 400_000, 7);
    for dir in dirs {
        walk(&dir, 0, &mut limits, &worth_entering, &mut |path, meta| {
            if meta.len() >= min && meta.file_attributes() & ONLINE_ONLY == 0 {
                by_size.entry(meta.len()).or_default().push((path, file_time_iso(meta.modified())));
            }
        });
    }
    // The most wasted space first, in case the time runs out
    let mut candidates: Vec<_> = by_size.into_iter().filter(|(_, f)| f.len() > 1).collect();
    candidates.sort_by_key(|(size, f)| std::cmp::Reverse(size * (f.len() as u64 - 1)));
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut groups: Vec<(u64, Value)> = Vec::new();
    for (size, files) in candidates {
        if Instant::now() > deadline || groups.len() >= 50 {
            break;
        }
        for (_, alike) in same(files, |p| ends_hash(p, size)) {
            for (hash, mut files) in same(alike, |p| Sha::sha256().file(p, Some(deadline))) {
                files.sort_by(|a, b| a.1.cmp(&b.1));
                let wasted = size * (files.len() as u64 - 1);
                let file = |(path, at): &(PathBuf, String)| {
                    json!({ "path": path, "name": path.file_name().unwrap_or_default().to_string_lossy(), "modifiedAt": at })
                };
                let files: Vec<_> = files.iter().map(file).collect();
                groups.push((wasted, json!({ "hash": &hex(&hash)[..16], "sizeBytes": size, "wastedBytes": wasted, "files": files })));
            }
        }
    }
    groups.sort_by_key(|g| std::cmp::Reverse(g.0));
    groups.truncate(50);
    json!({ "totalGroups": groups.len(), "totalWastedBytes": groups.iter().map(|g| g.0).sum::<u64>(),
        "groups": groups.into_iter().map(|g| g.1).collect::<Vec<_>>(), "rootPath": shown, "scannedAt": now_iso() })
}

// --- Single files ---

fn is_protected_path(path: &Path) -> bool {
    let p = lower(path);
    let drive_or_network = p.len() <= 2 || p.starts_with(r"\\");
    let user = lower(&home());
    let own = [
        "", r"\desktop", r"\documents", r"\downloads", r"\pictures", r"\videos", r"\music", r"\appdata", r"\appdata\local", r"\appdata\roaming",
    ];
    let mut system: Vec<String> = [
        r"c:\program files", r"c:\program files (x86)", r"c:\system volume information", r"c:\$recycle.bin", r"c:\recovery", r"c:\boot",
        r"c:\efi", r"c:\perflogs",
    ]
    .map(String::from)
    .into();
    let dirs = ["SYSTEMROOT", "PROGRAMDATA", "ProgramFiles", "ProgramFiles(x86)"].map(|d| lower(&env_dir(d)));
    system.extend(dirs.into_iter().filter(|d| !d.is_empty()));
    drive_or_network || own.iter().any(|o| p == format!("{user}{o}")) || system.iter().any(|s| inside(&p, s))
}

pub fn recycle(path: &str) -> Action {
    if path.trim().is_empty() {
        return Action::fail("Nie podano ścieżki pliku.");
    }
    let path = std::path::absolute(path).unwrap_or_default();
    // Also by its real location, which short names and links would hide
    let real = std::fs::canonicalize(&path).map(|p| PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\"))).unwrap_or(path.clone());
    if is_protected_path(&path) || is_protected_path(&real) {
        return Action::fail("Zablokowano usuwanie chronionej lokalizacji systemowej Windows.");
    }
    if std::fs::symlink_metadata(&path).is_err() {
        return Action::fail("Wybrany plik lub folder już nie istnieje.");
    }
    if let Err(e) = shell::recycle(&path) {
        return Action::fail(format!("Nie udało się przenieść elementu do Kosza: {e}"));
    }
    backup::log("disk", "Przeniesiono do Kosza", "success", &path.display().to_string());
    Action::ok(format!("Przeniesiono „{}” do Kosza Windows.", path.file_name().unwrap_or_default().to_string_lossy()))
}

pub fn show_in_explorer(path: &str) -> Action {
    let path = std::path::absolute(path.trim()).unwrap_or_default();
    if !path.exists() {
        return Action::fail("Wskazana ścieżka nie istnieje.");
    }
    match shell::reveal(&path) {
        Ok(()) => Action::ok("Otwarto lokalizację w Eksploratorze Windows."),
        Err(e) => Action::fail(format!("Nie udało się otworzyć Eksploratora: {e}")),
    }
}

// --- Drives ---

static DRIVES: Cache<Vec<Value>> = Cache::new(Duration::from_secs(60));

/// MSFT_PhysicalDisk.BusType, by its number
const BUSES: [&str; 20] = [
    "Unknown", "SCSI", "ATAPI", "ATA", "1394", "SSA", "Fibre Channel", "USB", "RAID", "iSCSI", "SAS", "SATA", "SD", "MMC", "Virtual",
    "File Backed Virtual", "Spaces", "NVMe", "SCM", "UFS",
];

fn drive_kind(name: &str, bus: &str, media: Option<f64>) -> &'static str {
    if bus == "NVMe" || has_any(name, &["nvme"]) {
        "NVMe"
    } else if media == Some(4.0) || has_any(name, &["ssd"]) {
        "SSD"
    } else if media == Some(3.0) {
        "HDD"
    } else {
        "Unknown"
    }
}

fn physical_disks() -> Result<Vec<Value>, String> {
    let disks = os::wmi(STORAGE, "SELECT DeviceId, FriendlyName, MediaType, BusType, HealthStatus, Size FROM MSFT_PhysicalDisk")?;
    // Only an administrator may read these
    let counters = os::wmi(STORAGE, "SELECT * FROM MSFT_StorageReliabilityCounter").unwrap_or_default();
    let row = |d: &Value| {
        let counter = |name: &str| counters.iter().find(|c| c["DeviceId"] == d["DeviceId"]).and_then(|c| num(&c[name]));
        let name = text(&d["FriendlyName"]);
        let bus = BUSES.get(num(&d["BusType"]).unwrap_or(0.0) as usize).copied().unwrap_or("Unknown");
        let health = match num(&d["HealthStatus"]) {
            Some(0.0) => "Healthy",
            Some(1.0) => "Warning",
            Some(2.0) => "Unhealthy",
            _ => "Unknown",
        };
        // Zero means the drive does not report it
        let some = |v: Option<f64>| v.filter(|v| *v > 0.0);
        json!({
            "deviceId": d["DeviceId"], "friendlyName": name, "mediaType": drive_kind(&name, bus, num(&d["MediaType"])), "busType": bus,
            "healthStatus": health, "sizeBytes": num(&d["Size"]).unwrap_or(0.0), "temperatureC": some(counter("Temperature")),
            "wearPercent": counter("Wear"), "readErrors": counter("ReadErrorsTotal"), "writeErrors": counter("WriteErrorsTotal"),
            "powerOnHours": some(counter("PowerOnHours")),
        })
    };
    Ok(disks.iter().map(row).collect())
}

/// For systems without the Storage provider.
fn disk_drives() -> Result<Vec<Value>, String> {
    let row = |d: &Value| {
        let name = text(&d["Model"]);
        json!({
            "deviceId": text(&d["Index"]), "friendlyName": name, "mediaType": drive_kind(&name, "", None), "busType": text(&d["InterfaceType"]),
            "healthStatus": if d["Status"] == "OK" { "Healthy" } else { "Unknown" }, "sizeBytes": num(&d["Size"]).unwrap_or(0.0),
            "temperatureC": null, "wearPercent": null, "readErrors": null, "writeErrors": null, "powerOnHours": null,
        })
    };
    Ok(os::wmi(CIMV2, "SELECT Index, Model, InterfaceType, Status, Size FROM Win32_DiskDrive")?.iter().map(row).collect())
}

pub fn drive_health() -> Vec<Value> {
    DRIVES.try_get(|| physical_disks().or_else(|_| disk_drives())).unwrap_or_default()
}

/// char16 properties arrive as a number or as text, depending on the provider.
fn letter(v: &Value) -> Option<char> {
    let c = v.as_str().and_then(|s| s.chars().next()).or_else(|| char::from_u32(num(v)? as u32))?;
    c.is_ascii_alphabetic().then(|| c.to_ascii_uppercase())
}

/// What kind of disk each volume lives on.
pub fn kinds() -> std::collections::HashMap<char, String> {
    let disks = drive_health();
    let partitions = os::wmi(STORAGE, "SELECT DriveLetter, DiskNumber FROM MSFT_Partition").unwrap_or_default();
    let kind = |p: &Value| {
        let disk = text(&p["DiskNumber"]);
        let kind = disks.iter().find(|d| d["deviceId"] == disk.as_str())?["mediaType"].as_str().filter(|k| *k != "Unknown")?;
        Some((letter(&p["DriveLetter"])?, kind.to_string()))
    };
    partitions.iter().filter_map(kind).collect()
}

pub fn optimize_drives() -> Value {
    let answer = |success: bool, items: Vec<Value>, message: String| json!({ "success": success, "drivesProcessed": items, "message": message });
    if !admin::is_admin() {
        return answer(false, vec![], "Optymalizacja dysków (SSD TRIM) wymaga uruchomienia FPSMAX z uprawnieniami administratora.".into());
    }
    // DriveType 3 is a fixed disk
    let volumes = os::wmi(STORAGE, "SELECT DriveLetter, FileSystem, DriveType FROM MSFT_Volume WHERE DriveType = 3").unwrap_or_default();
    let kinds = kinds();
    let mut letters: Vec<char> = volumes.iter().filter(|v| v["FileSystem"] == "NTFS").filter_map(|v| letter(&v["DriveLetter"])).collect();
    letters.sort();
    let one = |l: char| {
        let kind = kinds.get(&l).map_or("SSD", String::as_str);
        let hdd = kind == "HDD";
        let done = os::run("defrag.exe", &[&format!("{l}:"), if hdd { "/A" } else { "/L" }], 120);
        let message = match &done {
            Err(e) => format!("Błąd optymalizacji {l}: {e}"),
            Ok(_) if hdd => format!("Przeanalizowano dysk HDD {l}: (pominięto długą defragmentację)."),
            Ok(_) => format!("Wykonano komendę TRIM na dysku {kind} {l}:."),
        };
        json!({ "letter": format!("{l}:"), "driveType": kind, "action": if hdd { "Analiza HDD" } else { "SSD ReTrim (TRIM)" },
            "success": done.is_ok(), "message": message })
    };
    let items: Vec<Value> = letters.into_iter().map(one).collect();
    let good = items.iter().filter(|i| i["success"] == true).count();
    let message = if good > 0 {
        format!("Zoptymalizowano {good} z {} woluminów (SSD TRIM / analiza).", items.len())
    } else {
        "Nie udało się zoptymalizować żadnego woluminu.".into()
    };
    DRIVES.clear();
    backup::log("disk", "Optymalizacja dysków (TRIM)", if good > 0 { "success" } else { "warning" }, &message);
    answer(good > 0, items, message)
}

// --- Hibernation and WinSxS ---

/// (on, size of hiberfil.sys)
fn hibernation() -> (bool, u64) {
    let size = if cfg!(test) { 0 } else { std::fs::metadata(r"C:\hiberfil.sys").map_or(0, |m| m.len()) };
    let on = reg_num(r"HKLM\SYSTEM\CurrentControlSet\Control\Power", "HibernateEnabled").map(|v| v == 1.0);
    (on.unwrap_or(size > 0), size)
}

pub fn hibernation_info() -> Value {
    let ((on, size), laptop) = (hibernation(), bios::is_laptop());
    let shown = size_text(size);
    let recommendation = match (laptop, on) {
        (true, true) => format!("Wykryto laptopa z baterią (hiberfil.sys zajmuje {shown}). Zalecamy pozostawienie hibernacji włączonej, aby chronić stan pracy przy niskim poziomie baterii."),
        (true, false) => "Wykryto laptopa — hibernacja jest obecnie wyłączona. Możesz ją włączyć, jeśli korzystasz z usypiania hybrydowego.".into(),
        (false, true) if size > 0 => format!("Wykryto komputer stacjonarny — wyłączenie hibernacji natychmiast zwolni {shown} na dysku C: i ograniczy zapisy na SSD."),
        (false, true) => "Wykryto komputer stacjonarny — zalecamy wyłączenie hibernacji, aby zwolnić miejsce na dysku systemowym.".into(),
        (false, false) => "Hibernacja jest wyłączona — optymalne ustawienie dla komputera stacjonarnego (zero zajętego miejsca przez hiberfil.sys).".into(),
    };
    json!({ "enabled": on, "fileSizeBytes": size, "isLaptop": laptop, "recommendation": recommendation })
}

pub fn set_hibernation(on: bool) -> Action {
    if !admin::is_admin() {
        return Action::admin("Zmiana ustawień hibernacji (powercfg /hibernate) wymaga uprawnień administratora.");
    }
    let (was, before) = hibernation();
    let description = format!("Poprzedni stan: {} ({})", if was { "Włączona" } else { "Wyłączona" }, size_text(before));
    if let Err(e) = backup::record("tweak", "disable-hibernation", "Hibernacja Windows (hiberfil.sys)", &description, json!({ "enabled": was })) {
        return Action::fail(e);
    }
    if let Err(e) = os::run("powercfg.exe", &["/hibernate", if on { "on" } else { "off" }], 15) {
        return Action::admin(format!("Nie udało się {} hibernacji: {e}", if on { "włączyć" } else { "wyłączyć" }));
    }
    tweaks::invalidate();
    let (_, after) = hibernation();
    let message = if on {
        format!("Hibernacja Windows została włączona ({}).", size_text(after))
    } else if before > after {
        format!("Hibernacja Windows została wyłączona — zwolniono {} na dysku C:.", size_text(before - after))
    } else {
        "Hibernacja Windows została wyłączona (plik hiberfil.sys usunięty).".into()
    };
    backup::log("disk", if on { "Włączono hibernację Windows" } else { "Wyłączono hibernację Windows" }, "success", &message);
    Action::ok(message)
}

pub fn clean_winsxs() -> Action {
    const ACTION: &str = "Czyszczenie magazynu WinSxS (DISM)";
    if !admin::is_admin() {
        return Action::admin("Bezpieczne czyszczenie magazynu składników WinSxS (DISM) wymaga uruchomienia FPSMAX jako Administrator.");
    }
    // Never /ResetBase, so that installed updates can still be removed
    match os::run("dism.exe", &["/Online", "/Cleanup-Image", "/StartComponentCleanup"], 1800) {
        Ok(out) => {
            let message = "Zakończono bezpieczne czyszczenie magazynu składników Windows (WinSxS / StartComponentCleanup).";
            backup::log("disk", ACTION, "success", message);
            Action::ok(message).details(crate::util::tail(&out.stdout, 2000))
        }
        Err(e) => {
            backup::log("disk", ACTION, "warning", &e);
            Action::fail("Czyszczenie WinSxS (DISM) zakończyło się błędem lub przekroczyło limit czasu.").details(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::os::fake;
    use std::time::SystemTime;

    fn put(path: &Path, data: &[u8], age_days: u64) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, data).unwrap();
        use std::os::windows::fs::FileTimesExt;
        let at = SystemTime::now() - DAY * age_days as u32;
        let f = std::fs::File::options().write(true).open(path).unwrap();
        f.set_times(std::fs::FileTimes::new().set_modified(at).set_created(at)).unwrap();
    }

    #[test]
    fn temp_cleaning_keeps_fresh_files_and_the_running_app() {
        let _turn = fake::turn();
        let temp = env_dir("TEMP");
        let _ = std::fs::remove_dir_all(&temp);
        let own = std::env::current_exe().unwrap().parent().unwrap().file_name().unwrap().to_owned();
        put(&temp.join(r"old\a.tmp"), b"12345", 3);
        put(&temp.join("fresh.tmp"), b"1", 0);
        put(&temp.join(&own).join("app.dll"), b"1", 9);
        let res = clean(&["user-temp"]);
        assert_eq!((res.freed_bytes, res.deleted_files, res.skipped_files), (5, 1, 1));
        assert!(!temp.join(r"old\a.tmp").exists() && temp.join("fresh.tmp").exists() && temp.join(&own).join("app.dll").exists());
        std::fs::remove_dir_all(&temp).unwrap();
    }

    #[test]
    fn duplicates_are_found_by_content() {
        let _turn = fake::turn();
        let dir = os::sandbox().join("dups");
        let _ = std::fs::remove_dir_all(&dir);
        let mut data = vec![7u8; 2 << 20];
        put(&dir.join("a.bin"), &data, 2);
        put(&dir.join(r"b\a.bin"), &data, 1);
        // Same size and same ends, different middle
        data[1 << 20] = 8;
        put(&dir.join("c.bin"), &data, 1);
        let res = duplicates(&dir.display().to_string(), None);
        assert_eq!((&res["totalGroups"], &res["totalWastedBytes"]), (&json!(1), &json!(2 << 20)));
        assert_eq!(res["groups"][0]["files"].as_array().unwrap().len(), 2);
        let large = large_files(Some(1.0), &dir.display().to_string());
        assert_eq!(large["files"].as_array().unwrap().len(), 3);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn system_folders_cannot_be_deleted() {
        for p in [r"C:\", "C:", r"C:\Program Files\x", r"\\server\share\f", r"C:\program files (x86)"] {
            assert!(is_protected_path(Path::new(p)), "{p}");
        }
        assert!(is_protected_path(&home()) && is_protected_path(&home().join("Documents")) && is_protected_path(&windows("explorer.exe")));
        assert!(!is_protected_path(&home().join(r"Documents\film.mp4")) && !is_protected_path(Path::new(r"C:\Program Files Old\x")));
    }

    #[test]
    fn nested_folders_are_counted_once() {
        let _turn = fake::turn();
        let a = os::sandbox().join("nest");
        std::fs::create_dir_all(a.join("b")).unwrap();
        std::fs::create_dir_all(os::sandbox().join("nest2")).unwrap();
        let got = distinct(vec![a.join("b"), a.clone(), os::sandbox().join("nest2"), a.clone(), a.join("missing")]);
        assert_eq!(got, [a, os::sandbox().join("nest2")]);
    }
}
