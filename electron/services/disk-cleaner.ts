import { shell } from 'electron';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ActionResult,
  DiskAnalysisResult,
  DiskCategoryBreakdown,
  DriveKind,
  DriveOptimizeItem,
  DriveOptimizeResult,
  DuplicateFileEntry,
  DuplicateFileGroup,
  DuplicateScanResult,
  HibernationInfo,
  JunkCategory,
  JunkCategoryCleanResult,
  JunkCleanResult,
  JunkGroup,
  JunkScanResult,
  LargeFileEntry,
  LargeFileScanResult,
  SmartDriveHealth,
} from '../../src/shared/types';
import { getAdminStatus } from './admin';
import { addActionLog, recordBackup } from './backup-manager';
import { getCachedIsLaptop } from './bios-hardware';

const execFileAsync = promisify(execFile);

let scanJunkInFlight: Promise<JunkScanResult> | null = null;
let scanLargeFilesInFlight: Promise<LargeFileScanResult> | null = null;
let analyzeDiskInFlight: Promise<DiskAnalysisResult> | null = null;
let scanDuplicatesInFlight: Promise<DuplicateScanResult> | null = null;

const DRIVE_HEALTH_TTL_MS = 60_000;
let driveHealthCache: { data: SmartDriveHealth[]; at: number } | null = null;
let driveHealthInFlight: Promise<SmartDriveHealth[]> | null = null;

let cachedIsLaptop: boolean | null = null;

interface PsResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

async function runPowerShell(script: string, timeoutMs = 15000): Promise<PsResult> {
  const fullScript = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    "$ProgressPreference = 'SilentlyContinue'",
    script,
  ].join('\n');

  const encoded = Buffer.from(fullScript, 'utf16le').toString('base64');
  try {
    const { stdout, stderr } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      }
    );
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: (e.stdout ?? '').trim(),
      stderr: (e.stderr ?? e.message ?? 'PowerShell error').trim(),
    };
  }
}

function formatBytesPl(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / 1024 ** i;
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[i]}`;
}

function getEnvPaths() {
  const home = os.homedir();
  const temp = os.tmpdir();
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const systemRoot = process.env.SYSTEMROOT || 'C:\\Windows';
  const programData = process.env.PROGRAMDATA || 'C:\\ProgramData';
  const programFilesX86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
  return { home, temp, localAppData, appData, systemRoot, programData, programFilesX86 };
}

function isProtectedSystemPath(targetPath: string): boolean {
  if (!targetPath || typeof targetPath !== 'string') return true;
  if (targetPath.startsWith('\\\\')) return true;

  const resolved = path.resolve(targetPath);
  const lower = resolved.toLowerCase().replace(/\\+$/, '');

  // Block drive roots like C: or D:
  if (/^[a-z]:$/.test(lower)) return true;

  const { home, systemRoot, programData } = getEnvPaths();
  const sysLower = path.resolve(systemRoot).toLowerCase();
  const pdLower = path.resolve(programData).toLowerCase();
  const homeLower = path.resolve(home).toLowerCase();

  const exactBlocked = new Set([
    homeLower,
    path.join(homeLower, 'desktop'),
    path.join(homeLower, 'documents'),
    path.join(homeLower, 'downloads'),
    path.join(homeLower, 'pictures'),
    path.join(homeLower, 'videos'),
    path.join(homeLower, 'music'),
    path.join(homeLower, 'appdata'),
    path.join(homeLower, 'appdata', 'local'),
    path.join(homeLower, 'appdata', 'roaming'),
  ]);
  if (exactBlocked.has(lower)) return true;

  const prefixBlocked = [
    sysLower,
    'c:\\program files',
    'c:\\program files (x86)',
    pdLower,
    'c:\\system volume information',
    'c:\\$recycle.bin',
    'c:\\recovery',
    'c:\\boot',
    'c:\\efi',
    'c:\\perflogs',
  ];

  for (const prefix of prefixBlocked) {
    if (lower === prefix || lower.startsWith(`${prefix}\\`)) {
      return true;
    }
  }

  return false;
}

function isExcludedWalkDir(dirPath: string): boolean {
  const lower = dirPath.toLowerCase();
  const base = path.basename(lower);
  if (
    base === 'node_modules' ||
    base === '.git' ||
    base === '$recycle.bin' ||
    base === 'system volume information' ||
    base === 'winsxs' ||
    base === 'windowsapps'
  ) {
    return true;
  }
  const blockedPrefixes = [
    'c:\\windows',
    'c:\\program files',
    'c:\\program files (x86)',
    'c:\\programdata',
    'c:\\recovery',
    'c:\\$recycle.bin',
    'c:\\system volume information',
  ];
  return blockedPrefixes.some((p) => lower === p || lower.startsWith(`${p}\\`));
}

const TEMP_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/** Unpacked files keep old mtimes, so the creation time counts as well. */
function isRecent(stat: fs.Stats): boolean {
  return Date.now() - Math.max(stat.mtimeMs, stat.birthtimeMs) < TEMP_MIN_AGE_MS;
}

/** The portable build runs from inside %TEMP%. Compared by name: %TEMP% may be an 8.3 short path. */
function isOwnAppDir(dir: string): boolean {
  return path.basename(path.dirname(process.execPath)).toLowerCase() === path.basename(dir).toLowerCase();
}

interface JunkCategorySpec {
  id: string;
  name: string;
  description: string;
  group: JunkGroup;
  pathHint: string;
  requiresAdmin: boolean;
  safeByDefault: boolean;
  isRecycleBin?: boolean;
  fileFilter?: (fileName: string) => boolean;
  /** Temp folders: leave fresh files and our own unpacked app alone */
  keepRecent?: boolean;
  getPaths: () => Promise<string[]>;
}

async function discoverChromiumCacheDirs(userDataDir: string): Promise<string[]> {
  const results: string[] = [];
  if (!fs.existsSync(userDataDir)) return results;

  try {
    const entries = await fsp.readdir(userDataDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const name = entry.name;
      if (name === 'Default' || name.startsWith('Profile ') || name === 'Guest Profile') {
        const profileRoot = path.join(userDataDir, name);
        // STRICTLY cache subdirectories only — NEVER Cookies, Login Data, Bookmarks, History
        const safeSubdirs = [
          path.join(profileRoot, 'Cache', 'Cache_Data'),
          path.join(profileRoot, 'Cache'),
          path.join(profileRoot, 'Code Cache'),
          path.join(profileRoot, 'GPUCache'),
        ];
        for (const candidate of safeSubdirs) {
          if (fs.existsSync(candidate)) {
            results.push(candidate);
          }
        }
      }
    }
  } catch {
    // Ignore inaccessible browser user data
  }
  return results;
}

async function discoverFirefoxCacheDirs(localAppData: string): Promise<string[]> {
  const results: string[] = [];
  const profilesDir = path.join(localAppData, 'Mozilla', 'Firefox', 'Profiles');
  if (!fs.existsSync(profilesDir)) return results;

  try {
    const entries = await fsp.readdir(profilesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const cache2 = path.join(profilesDir, entry.name, 'cache2');
      if (fs.existsSync(cache2)) {
        results.push(cache2);
      }
    }
  } catch {
    // Ignore
  }
  return results;
}

function deduplicatePaths(paths: string[]): string[] {
  const resolved = paths
    .filter((p) => Boolean(p) && fs.existsSync(p))
    .map((p) => path.resolve(p));
  const unique = Array.from(new Set(resolved.map((p) => p.toLowerCase()))).map(
    (lower) => resolved.find((p) => p.toLowerCase() === lower)!
  );
  // Remove child paths if parent path is already in the list
  return unique.filter(
    (candidate) =>
      !unique.some(
        (other) =>
          other.toLowerCase() !== candidate.toLowerCase() &&
          candidate.toLowerCase().startsWith(`${other.toLowerCase()}${path.sep}`)
      )
  );
}

function getJunkCategorySpecs(): JunkCategorySpec[] {
  const { temp, localAppData, appData, systemRoot, programData, programFilesX86 } = getEnvPaths();

  return [
    {
      id: 'user-temp',
      name: 'Pliki tymczasowe użytkownika',
      description: 'Tymczasowe pliki aplikacji i instalatorów w katalogu %TEMP%.',
      group: 'system',
      pathHint: '%TEMP%',
      requiresAdmin: false,
      safeByDefault: true,
      getPaths: async () =>
        deduplicatePaths([temp, process.env.TEMP || '', process.env.TMP || '']),
      keepRecent: true,
    },
    {
      id: 'windows-temp',
      name: 'Pliki tymczasowe Windows',
      description: 'Systemowe pliki robocze i logi tymczasowe z C:\\Windows\\Temp.',
      group: 'system',
      pathHint: 'C:\\Windows\\Temp',
      requiresAdmin: true,
      safeByDefault: true,
      getPaths: async () => deduplicatePaths([path.join(systemRoot, 'Temp')]),
      keepRecent: true,
    },
    {
      id: 'shader-cache',
      name: 'Cache Shaderów GPU',
      description:
        'Pamięć podręczna skompilowanych shaderów DirectX, NVIDIA, AMD i Intel. Czyszczenie usuwa stuttering po aktualizacjach sterowników.',
      group: 'shaders',
      pathHint: 'DirectX / NVIDIA / AMD / Intel Shader Cache',
      requiresAdmin: false,
      safeByDefault: true,
      getPaths: async () =>
        deduplicatePaths([
          path.join(localAppData, 'D3DSCache'),
          path.join(localAppData, 'NVIDIA', 'DXCache'),
          path.join(localAppData, 'NVIDIA', 'GLCache'),
          path.join(localAppData, 'AMD', 'DxCache'),
          path.join(localAppData, 'AMD', 'GLCache'),
          path.join(localAppData, 'Intel', 'ShaderCache'),
          path.join(temp, 'NVIDIA Corporation', 'NV_Cache'),
        ]),
    },
    {
      id: 'browser-cache',
      name: 'Cache przeglądarek',
      description:
        'Wyłącznie pliki cache (Chrome, Edge, Brave, Opera GX, Firefox). Hasła, ciasteczka i zakładki pozostają nienaruszone.',
      group: 'browsers',
      pathHint: 'Chrome, Edge, Brave, Opera GX, Firefox (tylko Cache)',
      requiresAdmin: false,
      safeByDefault: true,
      getPaths: async () => {
        const [chrome, edge, brave, firefox] = await Promise.all([
          discoverChromiumCacheDirs(path.join(localAppData, 'Google', 'Chrome', 'User Data')),
          discoverChromiumCacheDirs(path.join(localAppData, 'Microsoft', 'Edge', 'User Data')),
          discoverChromiumCacheDirs(
            path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data')
          ),
          discoverFirefoxCacheDirs(localAppData),
        ]);

        const operaCandidates = [
          path.join(localAppData, 'Opera Software', 'Opera GX Stable', 'Cache', 'Cache_Data'),
          path.join(localAppData, 'Opera Software', 'Opera GX Stable', 'Cache'),
          path.join(localAppData, 'Opera Software', 'Opera GX Stable', 'Code Cache'),
          path.join(localAppData, 'Opera Software', 'Opera GX Stable', 'GPUCache'),
          path.join(appData, 'Opera Software', 'Opera GX Stable', 'Code Cache'),
          path.join(appData, 'Opera Software', 'Opera GX Stable', 'GPUCache'),
        ];

        return deduplicatePaths([...chrome, ...edge, ...brave, ...firefox, ...operaCandidates]);
      },
    },
    {
      id: 'launcher-cache',
      name: 'Cache launcherów i aplikacji',
      description: 'Tymczasowe dane webowe Discorda, Steama oraz Spotify (bez wylogowywania).',
      group: 'launchers',
      pathHint: 'Discord, Steam, Spotify (tylko Cache)',
      requiresAdmin: false,
      safeByDefault: true,
      getPaths: async () =>
        deduplicatePaths([
          path.join(appData, 'discord', 'Cache'),
          path.join(appData, 'discord', 'Code Cache'),
          path.join(appData, 'discord', 'GPUCache'),
          path.join(appData, 'discordptb', 'Cache'),
          path.join(appData, 'discordptb', 'Code Cache'),
          path.join(appData, 'discordcanary', 'Cache'),
          path.join(appData, 'discordcanary', 'Code Cache'),
          path.join(localAppData, 'Steam', 'htmlcache'),
          path.join(programFilesX86, 'Steam', 'appcache', 'httpcache'),
          path.join(localAppData, 'Spotify', 'Storage'),
        ]),
    },
    {
      id: 'windows-update',
      name: 'Pamięć podręczna Windows Update',
      description: 'Pobrane pakiety instalacyjne aktualizacji systemu Windows.',
      group: 'system',
      pathHint: 'C:\\Windows\\SoftwareDistribution\\Download',
      requiresAdmin: true,
      safeByDefault: false,
      getPaths: async () =>
        deduplicatePaths([path.join(systemRoot, 'SoftwareDistribution', 'Download')]),
    },
    {
      id: 'delivery-opt-cache',
      name: 'Cache Delivery Optimization',
      description: 'Tymczasowe fragmenty aktualizacji P2P systemu Windows (Delivery Optimization).',
      group: 'system',
      pathHint: 'C:\\Windows\\ServiceProfiles\\NetworkService\\...\\DeliveryOptimization\\Cache',
      requiresAdmin: true,
      safeByDefault: true,
      getPaths: async () =>
        deduplicatePaths([
          path.join(
            systemRoot,
            'ServiceProfiles',
            'NetworkService',
            'AppData',
            'Local',
            'Microsoft',
            'Windows',
            'DeliveryOptimization',
            'Cache'
          ),
        ]),
    },
    {
      id: 'thumbnails-cache',
      name: 'Cache miniatur Eksploratora',
      description:
        'Pliki bazy podglądu miniatur (thumbcache_*.db) — Windows odbudowuje je automatycznie.',
      group: 'system',
      pathHint: '%LOCALAPPDATA%\\Microsoft\\Windows\\Explorer\\thumbcache_*.db',
      requiresAdmin: false,
      safeByDefault: true,
      fileFilter: (fileName: string) => /^thumbcache_.*\.db$/i.test(fileName),
      getPaths: async () =>
        deduplicatePaths([path.join(localAppData, 'Microsoft', 'Windows', 'Explorer')]),
    },
    {
      id: 'crash-reports',
      name: 'Raporty błędów i zrzuty pamięci',
      description: 'Archiwalne raporty awarii Windows Error Reporting oraz pliki CrashDumps.',
      group: 'system',
      pathHint: 'WER ReportQueue & %LOCALAPPDATA%\\CrashDumps',
      requiresAdmin: false,
      safeByDefault: true,
      getPaths: async () =>
        deduplicatePaths([
          path.join(programData, 'Microsoft', 'Windows', 'WER', 'ReportQueue'),
          path.join(localAppData, 'CrashDumps'),
        ]),
    },
    {
      id: 'recycle-bin',
      name: 'Kosz systemowy',
      description: 'Trwale opróżnia zawartość Kosza Windows na wszystkich dyskach.',
      group: 'recycle',
      pathHint: 'Kosz Windows ($Recycle.Bin)',
      requiresAdmin: false,
      safeByDefault: false,
      isRecycleBin: true,
      getPaths: async () => [],
    },
  ];
}

async function measureDirectory(
  dirPath: string,
  maxDepth = 10,
  budget = { entries: 0, maxEntries: 50000, deadline: Date.now() + 5000 },
  fileFilter?: (fileName: string) => boolean,
  keepRecent = false
): Promise<{ sizeBytes: number; fileCount: number }> {
  let sizeBytes = 0;
  let fileCount = 0;

  async function walk(current: string, depth: number): Promise<void> {
    if (depth > maxDepth || budget.entries >= budget.maxEntries || Date.now() > budget.deadline) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (budget.entries >= budget.maxEntries || Date.now() > budget.deadline) break;
      budget.entries += 1;
      if (entry.isSymbolicLink()) continue;

      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        // When filtering specific files (e.g. thumbcache_*.db), stay at root depth
        if (!fileFilter && !isOwnAppDir(full)) {
          await walk(full, depth + 1);
        }
      } else if (entry.isFile()) {
        if (fileFilter && !fileFilter(entry.name)) continue;
        try {
          const stat = await fsp.lstat(full);
          if (!stat.isSymbolicLink() && !(keepRecent && isRecent(stat))) {
            sizeBytes += stat.size;
            fileCount += 1;
          }
        } catch {
          // Skip inaccessible file
        }
      }
    }
  }

  await walk(dirPath, 0);
  return { sizeBytes, fileCount };
}

async function queryRecycleBinStats(): Promise<{ sizeBytes: number; fileCount: number }> {
  const script = `
    try {
      $shell = New-Object -ComObject Shell.Application
      $bin = $shell.NameSpace(10)
      $items = @($bin.Items())
      $totalSize = 0L
      foreach ($it in $items) {
        try { $totalSize += [int64]$it.Size } catch {}
      }
      @{ sizeBytes = $totalSize; fileCount = $items.Count } | ConvertTo-Json -Compress
    } catch {
      @{ sizeBytes = 0; fileCount = 0 } | ConvertTo-Json -Compress
    }
  `;
  const res = await runPowerShell(script, 8000);
  if (!res.ok || !res.stdout) return { sizeBytes: 0, fileCount: 0 };
  try {
    const parsed = JSON.parse(res.stdout) as { sizeBytes?: number; fileCount?: number };
    return {
      sizeBytes: Math.max(0, Number(parsed.sizeBytes) || 0),
      fileCount: Math.max(0, Number(parsed.fileCount) || 0),
    };
  } catch {
    return { sizeBytes: 0, fileCount: 0 };
  }
}

async function cleanDirectoryContentsSafely(
  rootDir: string,
  fileFilter?: (fileName: string) => boolean,
  keepRecent = false
): Promise<{ freedBytes: number; deletedFiles: number; skippedFiles: number }> {
  const resolvedRoot = path.resolve(rootDir);
  const rootPrefix = `${resolvedRoot.toLowerCase()}${path.sep}`;

  let freedBytes = 0;
  let deletedFiles = 0;
  let skippedFiles = 0;

  async function cleanWalk(current: string, depth: number): Promise<void> {
    if (depth > 12) return;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      // Never traverse or delete symlinks/junctions
      if (entry.isSymbolicLink()) {
        skippedFiles += 1;
        continue;
      }

      const full = path.resolve(current, entry.name);
      if (!full.toLowerCase().startsWith(rootPrefix)) {
        skippedFiles += 1;
        continue;
      }

      if (entry.isDirectory()) {
        if (!fileFilter && !isOwnAppDir(full)) {
          // Checked first: emptying a folder bumps its mtime
          const keepDir = keepRecent && (await fsp.lstat(full).then(isRecent, () => true));
          await cleanWalk(full, depth + 1);
          if (keepDir) continue;
          try {
            await fsp.rmdir(full);
          } catch {
            // Directory still contains locked files — skip cleanly
          }
        }
      } else if (entry.isFile()) {
        if (fileFilter && !fileFilter(entry.name)) continue;
        try {
          const stat = await fsp.lstat(full);
          if (stat.isSymbolicLink() || (keepRecent && isRecent(stat))) {
            skippedFiles += 1;
            continue;
          }
          await fsp.unlink(full);
          freedBytes += stat.size;
          deletedFiles += 1;
        } catch {
          // File in use or access denied — skip gracefully
          skippedFiles += 1;
        }
      }
    }
  }

  await cleanWalk(resolvedRoot, 0);
  return { freedBytes, deletedFiles, skippedFiles };
}

export async function scanJunk(): Promise<JunkScanResult> {
  if (scanJunkInFlight) return scanJunkInFlight;
  scanJunkInFlight = scanJunkInternal().finally(() => {
    scanJunkInFlight = null;
  });
  return scanJunkInFlight;
}

async function scanJunkInternal(): Promise<JunkScanResult> {
  const specs = getJunkCategorySpecs();

  const categories: JunkCategory[] = await Promise.all(
    specs.map(async (spec) => {
      if (spec.isRecycleBin) {
        const stats = await queryRecycleBinStats();
        return {
          id: spec.id,
          name: spec.name,
          description: spec.description,
          group: spec.group,
          pathHint: spec.pathHint,
          sizeBytes: stats.sizeBytes,
          fileCount: stats.fileCount,
          requiresAdmin: spec.requiresAdmin,
          safeByDefault: spec.safeByDefault,
        };
      }

      const dirs = await spec.getPaths();
      let sizeBytes = 0;
      let fileCount = 0;
      const budget = { entries: 0, maxEntries: 50000, deadline: Date.now() + 5000 };

      for (const dir of dirs) {
        const stats = await measureDirectory(dir, 10, budget, spec.fileFilter, spec.keepRecent);
        sizeBytes += stats.sizeBytes;
        fileCount += stats.fileCount;
      }

      return {
        id: spec.id,
        name: spec.name,
        description: spec.description,
        group: spec.group,
        pathHint: spec.pathHint,
        sizeBytes,
        fileCount,
        requiresAdmin: spec.requiresAdmin,
        safeByDefault: spec.safeByDefault,
      };
    })
  );

  const totalBytes = categories.reduce((acc, c) => acc + c.sizeBytes, 0);
  const totalFiles = categories.reduce((acc, c) => acc + c.fileCount, 0);

  return {
    categories,
    totalBytes,
    totalFiles,
    scannedAt: new Date().toISOString(),
  };
}

export async function cleanJunk(categoryIds: string[]): Promise<JunkCleanResult> {
  const specs = getJunkCategorySpecs();
  const requested = new Set(categoryIds);
  const selectedSpecs = specs.filter((s) => requested.has(s.id));

  if (selectedSpecs.length === 0) {
    return {
      freedBytes: 0,
      deletedFiles: 0,
      skippedFiles: 0,
      categoryResults: [],
      message: 'Nie wybrano żadnych kategorii do czyszczenia.',
    };
  }

  let totalFreed = 0;
  let totalDeleted = 0;
  let totalSkipped = 0;
  const categoryResults: JunkCategoryCleanResult[] = [];

  for (const spec of selectedSpecs) {
    if (spec.isRecycleBin) {
      // Single batched PowerShell call: measure before -> Clear-RecycleBin -> measure after
      const clearScript = `
        function Get-BinStats {
          try {
            $shell = New-Object -ComObject Shell.Application
            $bin = $shell.NameSpace(10)
            $items = @($bin.Items())
            $totalSize = 0L
            foreach ($it in $items) {
              try { $totalSize += [int64]$it.Size } catch {}
            }
            return @{ sizeBytes = $totalSize; fileCount = $items.Count }
          } catch {
            return @{ sizeBytes = 0L; fileCount = 0 }
          }
        }
        $before = Get-BinStats
        $ok = $true
        try { Clear-RecycleBin -Force -ErrorAction Stop } catch { $ok = $false }
        $after = Get-BinStats
        @{
          ok = $ok
          freedBytes = [Math]::Max(0L, [int64]$before.sizeBytes - [int64]$after.sizeBytes)
          deletedFiles = [Math]::Max(0, [int]$before.fileCount - [int]$after.fileCount)
        } | ConvertTo-Json -Compress
      `;
      const res = await runPowerShell(clearScript, 15000);
      let freed = 0;
      let deleted = 0;
      let clearedOk = res.ok;
      if (res.stdout) {
        try {
          const parsed = JSON.parse(res.stdout) as {
            ok?: boolean;
            freedBytes?: number;
            deletedFiles?: number;
          };
          freed = Math.max(0, Number(parsed.freedBytes) || 0);
          deleted = Math.max(0, Number(parsed.deletedFiles) || 0);
          if (typeof parsed.ok === 'boolean') clearedOk = parsed.ok;
        } catch {
          // Ignore parse error
        }
      }
      totalFreed += freed;
      totalDeleted += deleted;
      categoryResults.push({
        id: spec.id,
        freedBytes: freed,
        deletedFiles: deleted,
        error: clearedOk ? undefined : 'Część elementów w Koszu była zablokowana.',
      });
      continue;
    }

    const dirs = await spec.getPaths();
    let catFreed = 0;
    let catDeleted = 0;
    let catSkipped = 0;

    for (const dir of dirs) {
      const res = await cleanDirectoryContentsSafely(dir, spec.fileFilter, spec.keepRecent);
      catFreed += res.freedBytes;
      catDeleted += res.deletedFiles;
      catSkipped += res.skippedFiles;
    }

    totalFreed += catFreed;
    totalDeleted += catDeleted;
    totalSkipped += catSkipped;
    categoryResults.push({
      id: spec.id,
      freedBytes: catFreed,
      deletedFiles: catDeleted,
    });
  }

  const message =
    totalDeleted > 0 || totalFreed > 0
      ? `Wyczyszczono ${formatBytesPl(totalFreed)} (${totalDeleted} plików${totalSkipped > 0 ? `, pominięto ${totalSkipped} używanych` : ''}).`
      : totalSkipped > 0
        ? `Pliki są aktualnie używane przez system (pominięto ${totalSkipped}).`
        : 'Wybrane lokalizacje są już czyste.';

  await addActionLog({
    module: 'disk',
    action: 'Czyszczenie śmieci dyskowych',
    status: 'success',
    details: message,
  }).catch(() => {});

  return {
    freedBytes: totalFreed,
    deletedFiles: totalDeleted,
    skippedFiles: totalSkipped,
    categoryResults,
    message,
  };
}

export async function cleanShaderCache(): Promise<JunkCleanResult> {
  const result = await cleanJunk(['shader-cache']);
  return {
    ...result,
    message:
      result.freedBytes > 0
        ? `Wyczyszczono cache shaderów GPU: zwolniono ${formatBytesPl(result.freedBytes)} (${result.deletedFiles} plików).`
        : 'Cache shaderów GPU jest już czysty lub pliki są aktualnie w użyciu.',
  };
}

function getDefaultUserScanRoots(): string[] {
  const home = os.homedir();
  return ['Downloads', 'Desktop', 'Documents', 'Videos']
    .map((dir) => path.join(home, dir))
    .filter((p) => fs.existsSync(p));
}

export async function scanLargeFiles(
  minSizeMb = 100,
  folderPath = ''
): Promise<LargeFileScanResult> {
  if (scanLargeFilesInFlight) return scanLargeFilesInFlight;
  scanLargeFilesInFlight = scanLargeFilesInternal(minSizeMb, folderPath).finally(() => {
    scanLargeFilesInFlight = null;
  });
  return scanLargeFilesInFlight;
}

async function scanLargeFilesInternal(
  minSizeMb = 100,
  folderPath = ''
): Promise<LargeFileScanResult> {
  const safeMinMb = Math.max(1, Number(minSizeMb) || 100);
  const thresholdBytes = safeMinMb * 1024 * 1024;
  const trimmed = folderPath.trim();

  let roots: string[];
  let displayRoot: string;

  if (trimmed && fs.existsSync(trimmed)) {
    const resolved = path.resolve(trimmed);
    roots = [resolved];
    displayRoot = resolved;
  } else {
    roots = getDefaultUserScanRoots();
    displayRoot = os.homedir();
  }

  const matched: LargeFileEntry[] = [];
  let totalScannedSizeBytes = 0;
  let visited = 0;
  const maxEntries = 65000;
  const deadline = Date.now() + 10000;

  async function walk(current: string, depth: number): Promise<void> {
    if (depth > 8 || visited >= maxEntries || Date.now() > deadline) return;
    if (isExcludedWalkDir(current)) return;

    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (visited >= maxEntries || Date.now() > deadline) break;
      visited += 1;
      if (entry.isSymbolicLink()) continue;

      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          const stat = await fsp.lstat(full);
          if (stat.isSymbolicLink()) continue;
          totalScannedSizeBytes += stat.size;
          if (stat.size >= thresholdBytes) {
            matched.push({
              path: full,
              name: entry.name,
              directory: current,
              extension: path.extname(entry.name).toLowerCase() || '(brak)',
              sizeBytes: stat.size,
              modifiedAt: stat.mtime.toISOString(),
            });
            if (matched.length > 600) {
              matched.sort((a, b) => b.sizeBytes - a.sizeBytes);
              matched.length = 200;
            }
          }
        } catch {
          // Skip inaccessible file
        }
      }
    }
  }

  for (const root of roots) {
    await walk(root, 0);
  }

  matched.sort((a, b) => b.sizeBytes - a.sizeBytes);
  const top100 = matched.slice(0, 100);

  return {
    files: top100,
    totalScannedSizeBytes,
    rootPath: displayRoot,
    minSizeMb: safeMinMb,
    scannedAt: new Date().toISOString(),
  };
}

function classifyDiskFile(filePath: string, ext: string): string {
  const lowerPath = filePath.toLowerCase();
  if (
    ext === '.tmp' ||
    ext === '.log' ||
    ext === '.dmp' ||
    ext === '.cache' ||
    ext === '.bak' ||
    lowerPath.includes('\\temp\\') ||
    lowerPath.includes('\\cache\\')
  ) {
    return 'temp';
  }
  if (
    [
      '.mp4',
      '.mkv',
      '.avi',
      '.mov',
      '.wmv',
      '.webm',
      '.flv',
      '.mp3',
      '.wav',
      '.flac',
      '.ogg',
      '.png',
      '.jpg',
      '.jpeg',
      '.webp',
      '.bmp',
      '.psd',
    ].includes(ext)
  ) {
    return 'media';
  }
  if (
    ['.zip', '.rar', '.7z', '.iso', '.msi', '.exe', '.cab', '.tar', '.gz', '.img'].includes(ext)
  ) {
    return 'archives';
  }
  if (
    ['.pak', '.vpk', '.wad', '.rpf', '.ba2', '.bsa', '.forge', '.bin', '.dll'].includes(ext) ||
    lowerPath.includes('\\steam\\') ||
    lowerPath.includes('\\epic games\\') ||
    lowerPath.includes('\\games\\')
  ) {
    return 'games';
  }
  if (
    [
      '.pdf',
      '.doc',
      '.docx',
      '.xls',
      '.xlsx',
      '.ppt',
      '.pptx',
      '.txt',
      '.md',
      '.json',
      '.csv',
      '.xml',
    ].includes(ext)
  ) {
    return 'documents';
  }
  return 'other';
}

export async function analyzeDisk(folderPath = ''): Promise<DiskAnalysisResult> {
  if (analyzeDiskInFlight) return analyzeDiskInFlight;
  analyzeDiskInFlight = analyzeDiskInternal(folderPath).finally(() => {
    analyzeDiskInFlight = null;
  });
  return analyzeDiskInFlight;
}

async function analyzeDiskInternal(folderPath = ''): Promise<DiskAnalysisResult> {
  let targetRoot = folderPath.trim();
  if (/^[a-zA-Z]:?$/.test(targetRoot)) {
    targetRoot = `${targetRoot[0].toUpperCase()}:\\`;
  }

  let roots: string[];
  let displayRoot: string;
  if (targetRoot && fs.existsSync(targetRoot)) {
    const resolved = path.resolve(targetRoot);
    roots = [resolved];
    displayRoot = resolved;
  } else {
    const home = os.homedir();
    roots = ['Downloads', 'Videos', 'Pictures', 'Documents', 'Desktop', 'Music']
      .map((sub) => path.join(home, sub))
      .filter((p) => fs.existsSync(p));
    roots.push(os.tmpdir());
    displayRoot = home;
  }

  const buckets: Record<
    string,
    { category: string; label: string; sizeBytes: number; fileCount: number; color: string }
  > = {
    media: {
      category: 'media',
      label: 'Wideo, Zdjęcia i Audio',
      sizeBytes: 0,
      fileCount: 0,
      color: '#F97316',
    },
    games: {
      category: 'games',
      label: 'Gry i Aplikacje',
      sizeBytes: 0,
      fileCount: 0,
      color: '#10B981',
    },
    archives: {
      category: 'archives',
      label: 'Instalatory i Archiwa',
      sizeBytes: 0,
      fileCount: 0,
      color: '#8B5CF6',
    },
    documents: {
      category: 'documents',
      label: 'Dokumenty i Projekty',
      sizeBytes: 0,
      fileCount: 0,
      color: '#06B6D4',
    },
    temp: {
      category: 'temp',
      label: 'Pliki tymczasowe i Cache',
      sizeBytes: 0,
      fileCount: 0,
      color: '#EAB308',
    },
    other: {
      category: 'other',
      label: 'Pozostałe pliki',
      sizeBytes: 0,
      fileCount: 0,
      color: '#71717A',
    },
  };

  const largeFiles: LargeFileEntry[] = [];
  let totalAnalyzedBytes = 0;
  let visited = 0;
  const maxEntries = 75000;
  const deadline = Date.now() + 7000;

  async function walk(current: string, depth: number): Promise<void> {
    if (depth > 7 || visited >= maxEntries || Date.now() > deadline) return;
    // Allow scanning root drive C:\ while skipping deep protected system dirs
    if (depth > 0 && isExcludedWalkDir(current)) return;

    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (visited >= maxEntries || Date.now() > deadline) break;
      visited += 1;
      if (entry.isSymbolicLink()) continue;

      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!isExcludedWalkDir(full)) {
          await walk(full, depth + 1);
        }
      } else if (entry.isFile()) {
        try {
          const stat = await fsp.lstat(full);
          if (stat.isSymbolicLink()) continue;
          const ext = path.extname(entry.name).toLowerCase();
          const key = classifyDiskFile(full, ext);
          buckets[key].sizeBytes += stat.size;
          buckets[key].fileCount += 1;
          totalAnalyzedBytes += stat.size;

          if (stat.size >= 25 * 1024 * 1024) {
            largeFiles.push({
              path: full,
              name: entry.name,
              directory: current,
              extension: ext || '(brak)',
              sizeBytes: stat.size,
              modifiedAt: stat.mtime.toISOString(),
            });
            if (largeFiles.length > 200) {
              largeFiles.sort((a, b) => b.sizeBytes - a.sizeBytes);
              largeFiles.length = 50;
            }
          }
        } catch {
          // Skip
        }
      }
    }
  }

  for (const root of deduplicatePaths(roots)) {
    await walk(root, 0);
  }

  const categories: DiskCategoryBreakdown[] = Object.values(buckets)
    .filter((b) => b.sizeBytes > 0 || b.fileCount > 0)
    .sort((a, b) => b.sizeBytes - a.sizeBytes);

  largeFiles.sort((a, b) => b.sizeBytes - a.sizeBytes);

  return {
    rootPath: displayRoot,
    totalAnalyzedBytes,
    categories,
    largeFiles: largeFiles.slice(0, 25),
    scannedAt: new Date().toISOString(),
  };
}

async function computePartialHash(filePath: string, sizeBytes: number): Promise<string | null> {
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(filePath, 'r');
    const chunkSize = Math.min(65536, sizeBytes);
    const hash = crypto.createHash('sha256');
    const headBuf = Buffer.alloc(chunkSize);
    await handle.read(headBuf, 0, chunkSize, 0);
    hash.update(headBuf);

    if (sizeBytes > chunkSize) {
      const tailOffset = Math.max(chunkSize, sizeBytes - chunkSize);
      const tailLen = sizeBytes - tailOffset;
      const tailBuf = Buffer.alloc(tailLen);
      await handle.read(tailBuf, 0, tailLen, tailOffset);
      hash.update(tailBuf);
    }
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

async function computeFullSha256(filePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', () => resolve(null));
  });
}

export async function scanDuplicates(
  folderPath = '',
  minSizeMb = 1
): Promise<DuplicateScanResult> {
  if (scanDuplicatesInFlight) return scanDuplicatesInFlight;
  scanDuplicatesInFlight = scanDuplicatesInternal(folderPath, minSizeMb).finally(() => {
    scanDuplicatesInFlight = null;
  });
  return scanDuplicatesInFlight;
}

async function scanDuplicatesInternal(
  folderPath = '',
  minSizeMb = 1
): Promise<DuplicateScanResult> {
  const thresholdBytes = Math.max(1024 * 1024, Math.floor((Number(minSizeMb) || 1) * 1024 * 1024));
  const trimmed = folderPath.trim();

  let roots: string[];
  let displayRoot: string;
  if (trimmed && fs.existsSync(trimmed)) {
    const resolved = path.resolve(trimmed);
    roots = [resolved];
    displayRoot = resolved;
  } else {
    const home = os.homedir();
    roots = ['Downloads', 'Documents', 'Desktop', 'Pictures', 'Videos']
      .map((sub) => path.join(home, sub))
      .filter((p) => fs.existsSync(p));
    displayRoot = home;
  }

  // Stage 1: Group candidates by exact file size
  const bySize = new Map<number, DuplicateFileEntry[]>();
  let visited = 0;
  const maxEntries = 45000;
  const walkDeadline = Date.now() + 7000;

  async function walk(current: string, depth: number): Promise<void> {
    if (depth > 7 || visited >= maxEntries || Date.now() > walkDeadline) return;
    if (isExcludedWalkDir(current)) return;

    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (visited >= maxEntries || Date.now() > walkDeadline) break;
      visited += 1;
      if (entry.isSymbolicLink()) continue;

      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          const stat = await fsp.lstat(full);
          if (stat.isSymbolicLink() || stat.size < thresholdBytes) continue;
          const bucket = bySize.get(stat.size) ?? [];
          bucket.push({
            path: full,
            name: entry.name,
            modifiedAt: stat.mtime.toISOString(),
          });
          bySize.set(stat.size, bucket);
        } catch {
          // Skip
        }
      }
    }
  }

  for (const root of roots) {
    await walk(root, 0);
  }

  // Stage 2: Partial hash -> Full SHA-256 only for same-size candidates (largest first)
  const sizeCandidates = Array.from(bySize.entries())
    .filter(([, files]) => files.length >= 2)
    .sort((a, b) => b[0] * (b[1].length - 1) - a[0] * (a[1].length - 1));

  const groups: DuplicateFileGroup[] = [];
  const hashDeadline = Date.now() + 10000;
  let hashedFilesCount = 0;
  const maxHashedFiles = 250;

  for (const [sizeBytes, files] of sizeCandidates) {
    if (groups.length >= 50 || Date.now() > hashDeadline || hashedFilesCount >= maxHashedFiles) {
      break;
    }

    const byPartial = new Map<string, DuplicateFileEntry[]>();
    for (const file of files) {
      if (Date.now() > hashDeadline || hashedFilesCount >= maxHashedFiles) break;
      const partial = await computePartialHash(file.path, sizeBytes);
      hashedFilesCount += 1;
      if (!partial) continue;
      const list = byPartial.get(partial) ?? [];
      list.push(file);
      byPartial.set(partial, list);
    }

    for (const partialBucket of byPartial.values()) {
      if (partialBucket.length < 2) continue;
      const byFull = new Map<string, DuplicateFileEntry[]>();
      for (const file of partialBucket) {
        if (Date.now() > hashDeadline) break;
        const fullHash = await computeFullSha256(file.path);
        if (!fullHash) continue;
        const list = byFull.get(fullHash) ?? [];
        list.push(file);
        byFull.set(fullHash, list);
      }

      for (const [fullHash, dupFiles] of byFull.entries()) {
        if (dupFiles.length >= 2) {
          dupFiles.sort((a, b) => a.modifiedAt.localeCompare(b.modifiedAt));
          groups.push({
            hash: fullHash.slice(0, 16),
            sizeBytes,
            wastedBytes: sizeBytes * (dupFiles.length - 1),
            files: dupFiles,
          });
        }
      }
    }
  }

  groups.sort((a, b) => b.wastedBytes - a.wastedBytes);
  const capped = groups.slice(0, 50);
  const totalWastedBytes = capped.reduce((sum, g) => sum + g.wastedBytes, 0);

  return {
    groups: capped,
    totalGroups: capped.length,
    totalWastedBytes,
    rootPath: displayRoot,
    scannedAt: new Date().toISOString(),
  };
}

export async function deleteToRecycleBin(filePath: string): Promise<ActionResult> {
  if (!filePath || !filePath.trim()) {
    return { success: false, message: 'Nie podano ścieżki pliku.' };
  }

  const resolved = path.resolve(filePath);
  if (isProtectedSystemPath(resolved)) {
    return {
      success: false,
      message: 'Zablokowano usuwanie chronionej lokalizacji systemowej Windows.',
    };
  }

  if (!fs.existsSync(resolved)) {
    return { success: false, message: 'Wybrany plik lub folder już nie istnieje.' };
  }

  try {
    await shell.trashItem(resolved);
    await addActionLog({
      module: 'disk',
      action: 'Przeniesiono do Kosza',
      status: 'success',
      details: resolved,
    }).catch(() => {});
    return {
      success: true,
      message: `Przeniesiono „${path.basename(resolved)}” do Kosza Windows.`,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Nieznany błąd';
    return {
      success: false,
      message: `Nie udało się przenieść elementu do Kosza: ${msg}`,
    };
  }
}

export async function openInExplorer(filePath: string): Promise<ActionResult> {
  if (!filePath || !filePath.trim()) {
    return { success: false, message: 'Nie podano ścieżki.' };
  }

  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    return { success: false, message: 'Wskazana ścieżka nie istnieje.' };
  }

  try {
    shell.showItemInFolder(resolved);
    return { success: true, message: 'Otwarto lokalizację w Eksploratorze Windows.' };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Nieznany błąd';
    return { success: false, message: `Nie udało się otworzyć Eksploratora: ${msg}` };
  }
}

export async function getDriveHealth(): Promise<SmartDriveHealth[]> {
  if (driveHealthCache && Date.now() - driveHealthCache.at < DRIVE_HEALTH_TTL_MS) {
    return driveHealthCache.data.map((d) => ({ ...d }));
  }
  if (driveHealthInFlight) {
    const res = await driveHealthInFlight;
    return res.map((d) => ({ ...d }));
  }

  driveHealthInFlight = fetchDriveHealthInternal().finally(() => {
    driveHealthInFlight = null;
  });

  const list = await driveHealthInFlight;
  return list.map((d) => ({ ...d }));
}

async function fetchDriveHealthInternal(): Promise<SmartDriveHealth[]> {
  const script = `
    $results = New-Object System.Collections.Generic.List[object]
    try {
      $disks = @(Get-PhysicalDisk -ErrorAction Stop)
      foreach ($d in $disks) {
        $rel = $null
        try { $rel = Get-StorageReliabilityCounter -PhysicalDisk $d -ErrorAction SilentlyContinue } catch {}
        $results.Add([PSCustomObject]@{
          deviceId = [string]$d.DeviceId
          friendlyName = [string]$d.FriendlyName
          mediaType = [string]$d.MediaType
          busType = [string]$d.BusType
          healthStatus = [string]$d.HealthStatus
          sizeBytes = [int64]$d.Size
          temperatureC = if ($rel -and $null -ne $rel.Temperature -and $rel.Temperature -gt 0) { [int]$rel.Temperature } else { $null }
          wearPercent = if ($rel -and $null -ne $rel.Wear) { [int]$rel.Wear } else { $null }
          readErrors = if ($rel -and $null -ne $rel.ReadErrorsTotal) { [int64]$rel.ReadErrorsTotal } else { $null }
          writeErrors = if ($rel -and $null -ne $rel.WriteErrorsTotal) { [int64]$rel.WriteErrorsTotal } else { $null }
          powerOnHours = if ($rel -and $null -ne $rel.PowerOnHours -and $rel.PowerOnHours -gt 0) { [int64]$rel.PowerOnHours } else { $null }
        })
      }
    } catch {
      $wmiDisks = @(Get-CimInstance Win32_DiskDrive -ErrorAction SilentlyContinue)
      foreach ($w in $wmiDisks) {
        $results.Add([PSCustomObject]@{
          deviceId = [string]$w.Index
          friendlyName = [string]$w.Model
          mediaType = if ($w.Model -match 'NVMe') { 'NVMe' } elseif ($w.Model -match 'SSD') { 'SSD' } else { 'Unknown' }
          busType = [string]$w.InterfaceType
          healthStatus = if ($w.Status -eq 'OK') { 'Healthy' } else { 'Unknown' }
          sizeBytes = [int64]$w.Size
          temperatureC = $null
          wearPercent = $null
          readErrors = $null
          writeErrors = $null
          powerOnHours = $null
        })
      }
    }
    $results | ConvertTo-Json -Depth 3 -Compress
  `;

  const res = await runPowerShell(script, 12000);
  if (!res.ok || !res.stdout) return [];

  try {
    const raw = JSON.parse(res.stdout) as unknown;
    const list = Array.isArray(raw) ? raw : [raw];

    const mapped = list
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => {
        const busType = String(item.busType ?? 'Unknown');
        const rawMedia = String(item.mediaType ?? 'Unknown');
        const friendly = String(item.friendlyName ?? 'Dysk fizyczny');

        let mediaType: DriveKind = 'Unknown';
        if (busType.toUpperCase() === 'NVME' || /nvme/i.test(friendly)) {
          mediaType = 'NVMe';
        } else if (rawMedia.toUpperCase() === 'SSD' || /ssd/i.test(friendly)) {
          mediaType = 'SSD';
        } else if (rawMedia.toUpperCase() === 'HDD') {
          mediaType = 'HDD';
        }

        const rawHealth = String(item.healthStatus ?? 'Unknown');
        let healthStatus: SmartDriveHealth['healthStatus'] = 'Unknown';
        if (rawHealth === 'Healthy') healthStatus = 'Healthy';
        else if (rawHealth === 'Warning') healthStatus = 'Warning';
        else if (rawHealth === 'Unhealthy') healthStatus = 'Unhealthy';

        return {
          deviceId: String(item.deviceId ?? '0'),
          friendlyName: friendly,
          mediaType,
          busType,
          healthStatus,
          sizeBytes: Number(item.sizeBytes) || 0,
          temperatureC: typeof item.temperatureC === 'number' ? item.temperatureC : null,
          wearPercent: typeof item.wearPercent === 'number' ? item.wearPercent : null,
          readErrors: typeof item.readErrors === 'number' ? item.readErrors : null,
          writeErrors: typeof item.writeErrors === 'number' ? item.writeErrors : null,
          powerOnHours: typeof item.powerOnHours === 'number' ? item.powerOnHours : null,
        };
      });
    driveHealthCache = { data: mapped, at: Date.now() };
    return mapped;
  } catch {
    return [];
  }
}

export async function optimizeDrives(): Promise<DriveOptimizeResult> {
  const admin = await getAdminStatus().catch(() => ({ isAdmin: false }));
  if (!admin.isAdmin) {
    return {
      success: false,
      drivesProcessed: [],
      message:
        'Optymalizacja dysków (SSD TRIM) wymaga uruchomienia FPSMAX z uprawnieniami administratora.',
    };
  }

  const script = `
    $items = @()
    $volumes = @(Get-Volume -ErrorAction SilentlyContinue | Where-Object { $_.DriveLetter -and $_.DriveType -eq 'Fixed' -and $_.FileSystem -eq 'NTFS' })
    foreach ($v in $volumes) {
      $letter = [string]$v.DriveLetter
      $media = 'SSD'
      try {
        $part = Get-Partition -DriveLetter $letter -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($part) {
          $disk = Get-Disk -Number $part.DiskNumber -ErrorAction SilentlyContinue
          $phys = Get-PhysicalDisk -ErrorAction SilentlyContinue | Where-Object { $_.DeviceId -eq [string]$disk.Number } | Select-Object -First 1
          if ($phys) {
            if ($phys.BusType -eq 'NVMe') { $media = 'NVMe' }
            elseif ($phys.MediaType -eq 'HDD') { $media = 'HDD' }
            elseif ($phys.MediaType -eq 'SSD') { $media = 'SSD' }
          }
        }
      } catch {}

      try {
        if ($media -eq 'HDD') {
          Optimize-Volume -DriveLetter $letter -Analyze -ErrorAction Stop | Out-Null
          $items += [PSCustomObject]@{
            letter = "$($letter):"
            driveType = $media
            action = 'Analiza HDD'
            success = $true
            message = "Przeanalizowano dysk HDD $($letter): (pominięto długą defragmentację)."
          }
        } else {
          Optimize-Volume -DriveLetter $letter -ReTrim -ErrorAction Stop | Out-Null
          $items += [PSCustomObject]@{
            letter = "$($letter):"
            driveType = $media
            action = 'SSD ReTrim (TRIM)'
            success = $true
            message = "Wykonano komendę TRIM na dysku $media $($letter):."
          }
        }
      } catch {
        $items += [PSCustomObject]@{
          letter = "$($letter):"
          driveType = $media
          action = 'TRIM'
          success = $false
          message = "Błąd optymalizacji $($letter):: $($_.Exception.Message)"
        }
      }
    }
    $items | ConvertTo-Json -Depth 3 -Compress
  `;

  const res = await runPowerShell(script, 45000);
  if (!res.ok || !res.stdout) {
    return {
      success: false,
      drivesProcessed: [],
      message: 'Nie udało się wykonać optymalizacji dysków. Sprawdź uprawnienia administratora.',
    };
  }

  try {
    const raw = JSON.parse(res.stdout) as unknown;
    const list = (Array.isArray(raw) ? raw : [raw]) as DriveOptimizeItem[];
    const succeeded = list.filter((i) => i.success).length;
    const message =
      succeeded > 0
        ? `Zoptymalizowano ${succeeded} z ${list.length} woluminów (SSD TRIM / analiza).`
        : 'Nie udało się zoptymalizować żadnego woluminu.';

    driveHealthCache = null;
    await addActionLog({
      module: 'disk',
      action: 'Optymalizacja dysków (TRIM)',
      status: succeeded > 0 ? 'success' : 'warning',
      details: message,
    }).catch(() => {});

    return {
      success: succeeded > 0,
      drivesProcessed: list,
      message,
    };
  } catch {
    return {
      success: false,
      drivesProcessed: [],
      message: 'Błąd przetwarzania wyników optymalizacji dysków.',
    };
  }
}

async function detectIsLaptopCached(): Promise<boolean> {
  if (cachedIsLaptop !== null) return cachedIsLaptop;
  const fromBios = getCachedIsLaptop();
  if (fromBios !== null) {
    cachedIsLaptop = fromBios;
    return cachedIsLaptop;
  }

  const script = `
    $isLaptop = $false
    try {
      $bat = @(Get-CimInstance Win32_Battery -Property BatteryStatus -ErrorAction SilentlyContinue)
      if ($bat.Count -gt 0) { $isLaptop = $true }
      else {
        $enc = @(Get-CimInstance Win32_SystemEnclosure -Property ChassisTypes -ErrorAction SilentlyContinue)
        foreach ($e in $enc) {
          foreach ($ct in @($e.ChassisTypes)) {
            if (@(8, 9, 10, 11, 14, 30, 31, 32) -contains [int]$ct) { $isLaptop = $true }
          }
        }
      }
    } catch {}
    if ($isLaptop) { '1' } else { '0' }
  `;
  const res = await runPowerShell(script, 6000);
  cachedIsLaptop = res.ok && res.stdout.trim() === '1';
  return cachedIsLaptop;
}

export async function getHibernationInfo(): Promise<HibernationInfo> {
  // Zero-PowerShell steady-state path: native fsp.stat + reg.exe + cached static isLaptop
  const [fileSizeBytes, regEnabled, isLaptop] = await Promise.all([
    fsp
      .stat('C:\\hiberfil.sys')
      .then((st) => Math.max(0, st.size))
      .catch(() => 0),
    execFileAsync(
      'reg.exe',
      ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Power', '/v', 'HibernateEnabled'],
      { timeout: 3000, windowsHide: true, maxBuffer: 256 * 1024 }
    )
      .then(({ stdout }) => {
        const match = stdout.match(/HibernateEnabled\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/i);
        if (!match) return null;
        const val = match[1].startsWith('0x')
          ? parseInt(match[1], 16)
          : parseInt(match[1], 10);
        return Number.isNaN(val) ? null : val === 1;
      })
      .catch(() => null),
    detectIsLaptopCached(),
  ]);

  const enabled = regEnabled !== null ? regEnabled : fileSizeBytes > 0;

  let recommendation: string;
  if (isLaptop) {
    recommendation = enabled
      ? `Wykryto laptopa z baterią (hiberfil.sys zajmuje ${formatBytesPl(fileSizeBytes)}). Zalecamy pozostawienie hibernacji włączonej, aby chronić stan pracy przy niskim poziomie baterii.`
      : 'Wykryto laptopa — hibernacja jest obecnie wyłączona. Możesz ją włączyć, jeśli korzystasz z usypiania hybrydowego.';
  } else {
    recommendation = enabled
      ? fileSizeBytes > 0
        ? `Wykryto komputer stacjonarny — wyłączenie hibernacji natychmiast zwolni ${formatBytesPl(fileSizeBytes)} na dysku C: i ograniczy zapisy na SSD.`
        : 'Wykryto komputer stacjonarny — zalecamy wyłączenie hibernacji, aby zwolnić miejsce na dysku systemowym.'
      : 'Hibernacja jest wyłączona — optymalne ustawienie dla komputera stacjonarnego (zero zajętego miejsca przez hiberfil.sys).';
  }

  return {
    enabled,
    fileSizeBytes,
    isLaptop,
    recommendation,
  };
}

export async function setHibernationEnabled(
  enabled: boolean
): Promise<ActionResult> {
  const admin = await getAdminStatus().catch(() => ({ isAdmin: false }));
  if (!admin.isAdmin) {
    return {
      success: false,
      requiresAdmin: true,
      message: 'Zmiana ustawień hibernacji (powercfg /hibernate) wymaga uprawnień administratora.',
    };
  }

  const before = await getHibernationInfo();

  await recordBackup({
    type: 'tweak',
    targetId: 'disable-hibernation',
    label: 'Hibernacja Windows (hiberfil.sys)',
    description: `Poprzedni stan: ${before.enabled ? 'Włączona' : 'Wyłączona'} (${formatBytesPl(before.fileSizeBytes)})`,
    previousState: { enabled: before.enabled },
  }).catch(() => {});

  try {
    await execFileAsync('powercfg.exe', ['/hibernate', enabled ? 'on' : 'off'], {
      timeout: 15000,
      windowsHide: true,
    });
  } catch (err: unknown) {
    const e = err as { stderr?: string; message?: string };
    return {
      success: false,
      requiresAdmin: true,
      message: `Nie udało się ${enabled ? 'włączyć' : 'wyłączyć'} hibernacji: ${(e.stderr || e.message || 'odmowa dostępu').trim()}`,
    };
  }

  void import('./gaming-tweaks')
    .then((m) => m.invalidateTweaksCache?.())
    .catch(() => undefined);

  const after = await getHibernationInfo();
  const freed = Math.max(0, before.fileSizeBytes - after.fileSizeBytes);
  const message = enabled
    ? `Hibernacja Windows została włączona (${formatBytesPl(after.fileSizeBytes)}).`
    : freed > 0
      ? `Hibernacja Windows została wyłączona — zwolniono ${formatBytesPl(freed)} na dysku C:.`
      : 'Hibernacja Windows została wyłączona (plik hiberfil.sys usunięty).';

  await addActionLog({
    module: 'disk',
    action: enabled ? 'Włączono hibernację Windows' : 'Wyłączono hibernację Windows',
    status: 'success',
    details: message,
  }).catch(() => {});

  return {
    success: true,
    message,
  };
}

export async function runWinSxSCleanup(): Promise<ActionResult> {
  const admin = await getAdminStatus().catch(() => ({ isAdmin: false }));
  if (!admin.isAdmin) {
    return {
      success: false,
      requiresAdmin: true,
      message:
        'Bezpieczne czyszczenie magazynu składników WinSxS (DISM) wymaga uruchomienia FPSMAX jako Administrator.',
    };
  }

  // Strictly safe StartComponentCleanup — NEVER uses /ResetBase so Windows updates stay uninstallable
  try {
    const { stdout, stderr } = await execFileAsync(
      'DISM.exe',
      ['/Online', '/Cleanup-Image', '/StartComponentCleanup'],
      {
        timeout: 180000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      }
    );

    const output = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
    const message =
      'Zakończono bezpieczne czyszczenie magazynu składników Windows (WinSxS / StartComponentCleanup).';

    await addActionLog({
      module: 'disk',
      action: 'Czyszczenie magazynu WinSxS (DISM)',
      status: 'success',
      details: message,
    }).catch(() => {});

    return {
      success: true,
      message,
      details: output.slice(-2000),
    };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const details = `${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.message ?? ''}`.trim();
    const message =
      'Czyszczenie WinSxS (DISM) zakończyło się błędem lub przekroczyło limit czasu.';

    await addActionLog({
      module: 'disk',
      action: 'Czyszczenie magazynu WinSxS (DISM)',
      status: 'warning',
      details: details.slice(-500),
    }).catch(() => {});

    return {
      success: false,
      message,
      details: details.slice(-2000),
    };
  }
}
