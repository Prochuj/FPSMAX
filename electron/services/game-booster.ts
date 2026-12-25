import { app } from 'electron';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { GAME_PRESETS } from '../../src/shared/tweaks-catalog';
import type {
  ActionResult,
  AutoBoostConfig,
  AutoBoostStatus,
  CpuAffinityProfile,
  ProcessPriorityLevel,
} from '../../src/shared/types';
import { addActionLog } from './backup-manager';
import { getCachedGameExes } from './games-library';

const execFileAsync = promisify(execFile);

const POLL_IDLE_INTERVAL_MS = 5000;
const POLL_PENDING_INTERVAL_MS = 2000;
const POLL_ACTIVE_GAME_INTERVAL_MS = 3000;

// Immutable safety whitelist — NEVER suspend, kill, or tamper with Anti-Cheat or critical Windows processes
const PROTECTED_PROCESS_BASES = new Set([
  // Anti-cheat drivers & services
  'vgc',
  'vgk',
  'vgtray',
  'easyanticheat',
  'easyanticheat_eos',
  'beservice',
  'bedaisy',
  'faceit',
  'faceitclient',
  'faceitservice',
  'ricochet',
  'punkbuster',
  'pnkbstra',
  'pnkbstrb',
  'xhunter1',
  'mhyprot2',
  'equ8',
  'gameguard',
  'wellbia',
  'nprotect',
  // Critical Windows & shell processes
  'system',
  'idle',
  'registry',
  'smss',
  'csrss',
  'wininit',
  'services',
  'lsass',
  'lsaiso',
  'svchost',
  'fontdrvhost',
  'winlogon',
  'dwm',
  'explorer',
  'sihost',
  'taskhostw',
  'ctfmon',
  'runtimebroker',
  'searchhost',
  'startmenuexperiencehost',
  'shellexperiencehost',
  'audiodg',
  'spoolsv',
  'conhost',
  'wudfhost',
  'dashost',
  'dllhost',
  'msmpeng',
  'securityhealthservice',
  'securityhealthsystray',
  'ntoskrnl',
  'memcompression',
  'powershell',
  'pwsh',
  'cmd',
  // FPSMAX itself
  'fpsmax',
  'electron',
]);

const PROTECTED_PREFIXES = [
  'vgc',
  'vgk',
  'easyanticheat',
  'beservice',
  'bedaisy',
  'faceit',
  'fpsmax',
];

const DEFAULT_CONFIG: AutoBoostConfig = {
  enabled: false,
  delaySeconds: 3,
  gamePriority: 'high',
  cpuAffinityProfile: 'no-cpu0',
  enableKernelTimer: true,
  trimBackgroundRam: true,
  suspendBackgroundProcesses: false,
  suspendList: ['chrome.exe', 'msedge.exe', 'opera.exe', 'Spotify.exe'],
  excludeGames: [],
  borderlessGames: [],
  aggressiveUiSleep: false,
};

interface RunningProcessEntry {
  name: string;
  pid: number;
}

interface PendingGameDetection {
  exeName: string;
  displayName: string;
  pid: number;
  firstSeenAt: number;
}

let config: AutoBoostConfig = { ...DEFAULT_CONFIG };
let configLoaded = false;

let pollTimer: NodeJS.Timeout | null = null;
let isPolling = false;
let activeGameName: string | null = null;
let activeGameExe: string | null = null;
let activeGamePid: number | null = null;
let pendingGame: PendingGameDetection | null = null;
let suspendedPids: number[] = [];
let lastEvent: string | null = null;

let timerChild: ChildProcess | null = null;
let timerResolutionMs: number | null = null;
let timerStartedByAutoBoost = false;
let cleanupRegistered = false;

let cachedWatchedMap: Map<string, string> | null = null;
let watchedMapSignature = '';

function getDataDir(): string {
  let base: string;
  try {
    base = path.join(app.getPath('appData'), 'FPSMAX');
  } catch {
    base = path.join(process.env.APPDATA || os.homedir(), 'FPSMAX');
  }
  if (!fs.existsSync(base)) {
    fs.mkdirSync(base, { recursive: true });
  }
  return base;
}

function getConfigPath(): string {
  return path.join(getDataDir(), 'autoboost-config.json');
}

function getSuspendedPidsPath(): string {
  return path.join(getDataDir(), 'suspended-pids.json');
}

function ensureConfigLoaded(): void {
  if (configLoaded) return;
  configLoaded = true;
  try {
    const cfgPath = getConfigPath();
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(
        fs.readFileSync(cfgPath, 'utf-8')
      ) as Partial<AutoBoostConfig>;
      config = {
        ...DEFAULT_CONFIG,
        ...parsed,
        suspendList: Array.isArray(parsed.suspendList)
          ? parsed.suspendList
          : DEFAULT_CONFIG.suspendList,
        excludeGames: Array.isArray(parsed.excludeGames)
          ? parsed.excludeGames
          : DEFAULT_CONFIG.excludeGames,
        borderlessGames: Array.isArray(parsed.borderlessGames)
          ? parsed.borderlessGames
          : DEFAULT_CONFIG.borderlessGames,
      };
    }
  } catch {
    config = { ...DEFAULT_CONFIG };
  }

  registerExitCleanup();
  if (config.enabled) {
    startWatchdogLoop();
  }
}

function saveConfig(): void {
  try {
    fs.writeFileSync(getConfigPath(), JSON.stringify(config, null, 2), 'utf-8');
  } catch {
    // Non-fatal
  }
}

function persistSuspended(entries: RunningProcessEntry[]): void {
  try {
    const file = getSuspendedPidsPath();
    if (entries.length === 0) {
      fs.rmSync(file, { force: true });
    } else {
      fs.writeFileSync(file, JSON.stringify(entries), 'utf-8');
    }
  } catch {
    // Non-fatal
  }
}

function readPersistedSuspended(): RunningProcessEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(getSuspendedPidsPath(), 'utf-8')) as unknown;
    if (!Array.isArray(parsed)) return [];
    // Older versions stored bare PIDs; without a name they cannot be matched safely
    return parsed.filter(
      (v): v is RunningProcessEntry => Number.isInteger(v?.pid) && typeof v?.name === 'string'
    );
  } catch {
    return [];
  }
}

/** Resumes everything we suspended. The record is kept if that fails, so the next start can retry. */
async function resumeSuspended(): Promise<number> {
  const resumed = await resumePidsViaNt([
    ...suspendedPids,
    ...readPersistedSuspended().map((e) => e.pid),
  ]);
  if (resumed === null) return 0;
  suspendedPids = [];
  persistSuspended([]);
  return resumed;
}

/** Runs at app start: frees processes a crash left frozen, then arms the watchdog if it is enabled. */
export async function initGameBooster(): Promise<void> {
  const leftovers = readPersistedSuspended();
  if (leftovers.length > 0) {
    // Windows reuses PIDs, so only touch one that still belongs to the same program
    const running = await listRunningProcesses();
    const alive = leftovers.filter((e) =>
      running.some((p) => p.pid === e.pid && p.name.toLowerCase() === e.name.toLowerCase())
    );
    const resumed = await resumePidsViaNt(alive.map((e) => e.pid));
    if (running.length > 0 && resumed !== null) persistSuspended([]);
  }
  ensureConfigLoaded();
}

function isProtectedProcess(exeName: string): boolean {
  const base = exeName.trim().toLowerCase().replace(/\.exe$/i, '');
  if (!base) return true;
  if (PROTECTED_PROCESS_BASES.has(base)) return true;
  for (const prefix of PROTECTED_PREFIXES) {
    if (base.startsWith(prefix)) return true;
  }
  return false;
}

function formatTimeShort(): string {
  const now = new Date();
  return now.toTimeString().slice(0, 8);
}

function setLastEvent(msg: string): void {
  lastEvent = `[${formatTimeShort()}] ${msg}`;
}

async function listRunningProcesses(): Promise<RunningProcessEntry[]> {
  try {
    const { stdout } = await execFileAsync(
      'tasklist.exe',
      ['/FO', 'CSV', '/NH'],
      {
        timeout: 3500,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      }
    );

    const list: RunningProcessEntry[] = [];
    const lines = stdout.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('"')) continue;
      // Format: "cs2.exe","12345","Console","1","1,234,567 K"
      const match = trimmed.match(/^"([^"]+)","(\d+)"/);
      if (!match) continue;
      const name = match[1];
      const pid = parseInt(match[2], 10);
      if (Number.isFinite(pid) && pid > 0) {
        list.push({ name, pid });
      }
    }
    return list;
  } catch {
    return [];
  }
}

function isPidAliveNative(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code)
        : '';
    // EPERM means process exists but belongs to an elevated/protected token
    return code === 'EPERM';
  }
}

function buildWatchedGameMap(): Map<string, string> {
  const cachedExes = getCachedGameExes();
  const sig = `${config.excludeGames.join('|')}#${cachedExes.length}:${cachedExes[0]?.exeName ?? ''}:${cachedExes[cachedExes.length - 1]?.exeName ?? ''}`;
  if (cachedWatchedMap && watchedMapSignature === sig) {
    return cachedWatchedMap;
  }

  const map = new Map<string, string>();
  const excluded = new Set(
    config.excludeGames.map((e) => e.trim().toLowerCase()).filter(Boolean)
  );

  const register = (exeName: string, displayName: string): void => {
    const lowerExe = exeName.trim().toLowerCase();
    const base = lowerExe.replace(/\.exe$/i, '');
    if (!lowerExe || isProtectedProcess(lowerExe)) return;
    if (
      excluded.has(lowerExe) ||
      excluded.has(base) ||
      excluded.has(displayName.trim().toLowerCase())
    ) {
      return;
    }
    if (!map.has(lowerExe)) {
      map.set(lowerExe, displayName);
    }
  };

  for (const preset of GAME_PRESETS) {
    for (const exe of preset.exeNames) {
      register(exe, preset.name);
    }
  }
  for (const detected of cachedExes) {
    register(detected.exeName, detected.name);
  }

  cachedWatchedMap = map;
  watchedMapSignature = sig;
  return map;
}

async function runPowerShell(script: string, timeoutMs = 6000): Promise<string> {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    }
  );
  return stdout.trim();
}

function computeAffinityMask(profile: CpuAffinityProfile): bigint | null {
  const logicalCores = Math.min(os.cpus().length || 1, 63);
  if (logicalCores <= 1 || profile === 'default') return null;

  const allCoresMask = (1n << BigInt(logicalCores)) - 1n;

  if (profile === 'no-cpu0') {
    return allCoresMask & ~1n;
  }

  if (profile === 'performance-cores') {
    // Exclude CPU 0; on large hybrid CPUs (>=12 threads) favor first 75% threads excluding thread 0
    if (logicalCores >= 12) {
      const pThreads = Math.max(4, Math.floor(logicalCores * 0.75));
      const pMask = (1n << BigInt(pThreads)) - 1n;
      return pMask & ~1n;
    }
    return allCoresMask & ~1n;
  }

  return null;
}

async function applyPriorityAndAffinity(
  pid: number,
  priority: ProcessPriorityLevel,
  affinityProfile: CpuAffinityProfile
): Promise<{ priorityApplied: boolean; affinityApplied: boolean }> {
  const safePid = Math.trunc(pid);
  if (!Number.isFinite(safePid) || safePid <= 4) {
    return { priorityApplied: false, affinityApplied: false };
  }

  const psPriority =
    priority === 'high'
      ? 'High'
      : priority === 'above_normal'
        ? 'AboveNormal'
        : 'Normal';
  const mask = computeAffinityMask(affinityProfile);
  const maskStr = mask !== null ? mask.toString() : '0';

  const script = `
$p = Get-Process -Id ${safePid} -ErrorAction SilentlyContinue
if (-not $p) { Write-Output '0,0'; exit 0 }
$pOk = 0
$aOk = 0
try {
  $p.PriorityClass = [System.Diagnostics.ProcessPriorityClass]::${psPriority}
  $pOk = 1
} catch {}
if (${maskStr} -gt 0) {
  try {
    $p.ProcessorAffinity = [IntPtr]::new([Int64]${maskStr})
    $aOk = 1
  } catch {}
}
Write-Output "$pOk,$aOk"
`;

  try {
    const out = await runPowerShell(script, 5000);
    const [pOk, aOk] = out.split(',');
    return {
      priorityApplied: pOk === '1',
      affinityApplied: aOk === '1',
    };
  } catch {
    return { priorityApplied: false, affinityApplied: false };
  }
}

function buildResumeScript(pids: number[]): string {
  const safePids = Array.from(
    new Set(pids.filter((id) => Number.isInteger(id) && id > 4))
  );
  if (safePids.length === 0) return '';

  return `
$sig = @'
using System;
using System.Runtime.InteropServices;
public static class FpsmaxNtResume {
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool CloseHandle(IntPtr h);
  [DllImport("ntdll.dll")]
  public static extern int NtResumeProcess(IntPtr h);
}
'@
Add-Type -TypeDefinition $sig -ErrorAction SilentlyContinue | Out-Null
$count = 0
foreach ($id in @(${safePids.join(',')})) {
  $h = [FpsmaxNtResume]::OpenProcess(0x0800, $false, [int]$id)
  if ($h -ne [IntPtr]::Zero) {
    try {
      $st = [FpsmaxNtResume]::NtResumeProcess($h)
      if ($st -eq 0) { $count++ }
    } finally {
      [FpsmaxNtResume]::CloseHandle($h) | Out-Null
    }
  }
}
Write-Output $count
`;
}

/** Number of resumed processes, or null if the script itself failed. */
async function resumePidsViaNt(pids: number[]): Promise<number | null> {
  const script = buildResumeScript(pids);
  if (!script) return 0;
  try {
    const parsed = parseInt(await runPowerShell(script, 15000), 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function applyBatchedGameBoostPs(params: {
  pid: number;
  priority: ProcessPriorityLevel;
  affinityProfile: CpuAffinityProfile;
  trimRam: boolean;
  suspendCandidatePids: number[];
}): Promise<{
  priorityApplied: boolean;
  affinityApplied: boolean;
  trimmedCount: number;
  suspendedPids: number[];
}> {
  const safePid = Math.trunc(params.pid);
  if (!Number.isFinite(safePid) || safePid <= 4) {
    return {
      priorityApplied: false,
      affinityApplied: false,
      trimmedCount: 0,
      suspendedPids: [],
    };
  }

  const psPriority =
    params.priority === 'high'
      ? 'High'
      : params.priority === 'above_normal'
        ? 'AboveNormal'
        : 'Normal';
  const mask = computeAffinityMask(params.affinityProfile);
  const maskStr = mask !== null ? mask.toString() : '0';

  const safeSuspendPids = Array.from(
    new Set(
      params.suspendCandidatePids.filter(
        (id) =>
          Number.isInteger(id) &&
          id > 4 &&
          id !== process.pid &&
          id !== safePid
      )
    )
  );

  const needsNativeInterop = params.trimRam || safeSuspendPids.length > 0;
  const protectedList = Array.from(PROTECTED_PROCESS_BASES)
    .map((p) => `'${p}'`)
    .join(',');

  const interopBlock = needsNativeInterop
    ? `
$sig = @'
using System;
using System.Runtime.InteropServices;
public static class FpsmaxBoostNative {
  [DllImport("psapi.dll")]
  public static extern bool EmptyWorkingSet(IntPtr hProcess);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool CloseHandle(IntPtr h);
  [DllImport("ntdll.dll")]
  public static extern int NtSuspendProcess(IntPtr h);
}
'@
Add-Type -TypeDefinition $sig -ErrorAction SilentlyContinue | Out-Null
`
    : '';

  const trimBlock = params.trimRam
    ? `
$prot = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($pn in @(${protectedList})) { [void]$prot.Add($pn) }
foreach ($proc in @(Get-Process -ErrorAction SilentlyContinue)) {
  if ($proc.Id -le 4 -or $proc.Id -eq ${safePid} -or $proc.Id -eq ${process.pid}) { continue }
  if ($proc.WorkingSet64 -le 40MB) { continue }
  if ($prot.Contains($proc.ProcessName)) { continue }
  try {
    if ([FpsmaxBoostNative]::EmptyWorkingSet($proc.Handle)) { $trimmed++ }
  } catch {}
}
`
    : '';

  const suspendBlock =
    safeSuspendPids.length > 0
      ? `
foreach ($id in @(${safeSuspendPids.join(',')})) {
  $h = [FpsmaxBoostNative]::OpenProcess(0x0800, $false, [int]$id)
  if ($h -ne [IntPtr]::Zero) {
    try {
      $st = [FpsmaxBoostNative]::NtSuspendProcess($h)
      if ($st -eq 0) { $suspOk.Add($id) }
    } finally {
      [FpsmaxBoostNative]::CloseHandle($h) | Out-Null
    }
  }
}
`
      : '';

  const script = `
$pOk = 0
$aOk = 0
$trimmed = 0
$suspOk = New-Object System.Collections.Generic.List[int]
$p = Get-Process -Id ${safePid} -ErrorAction SilentlyContinue
if ($p) {
  try {
    $p.PriorityClass = [System.Diagnostics.ProcessPriorityClass]::${psPriority}
    $pOk = 1
  } catch {}
  if (${maskStr} -gt 0) {
    try {
      $p.ProcessorAffinity = [IntPtr]::new([Int64]${maskStr})
      $aOk = 1
    } catch {}
  }
}
${interopBlock}
${trimBlock}
${suspendBlock}
[PSCustomObject]@{ pOk = $pOk; aOk = $aOk; trimmed = $trimmed; suspended = @($suspOk) } | ConvertTo-Json -Compress
`;

  try {
    const out = await runPowerShell(script, 8000);
    if (!out) {
      return {
        priorityApplied: false,
        affinityApplied: false,
        trimmedCount: 0,
        suspendedPids: [],
      };
    }
    const parsed = JSON.parse(out) as {
      pOk?: number;
      aOk?: number;
      trimmed?: number;
      suspended?: number[] | number;
    };
    const rawSusp = Array.isArray(parsed.suspended)
      ? parsed.suspended
      : typeof parsed.suspended === 'number'
        ? [parsed.suspended]
        : [];
    return {
      priorityApplied: parsed.pOk === 1,
      affinityApplied: parsed.aOk === 1,
      trimmedCount: Math.max(0, Number(parsed.trimmed) || 0),
      suspendedPids: rawSusp.filter((n) => Number.isInteger(n) && n > 0),
    };
  } catch {
    return {
      priorityApplied: false,
      affinityApplied: false,
      trimmedCount: 0,
      suspendedPids: [],
    };
  }
}

async function activateBoostForGame(
  gameName: string,
  exeName: string,
  pid: number,
  runningProcesses: RunningProcessEntry[]
): Promise<void> {
  activeGameName = gameName;
  activeGameExe = exeName;
  activeGamePid = pid;
  pendingGame = null;

  const actions: string[] = [];

  // Precompute suspension candidates (strictly guarded by protected whitelist)
  const candidates: RunningProcessEntry[] = [];
  if (config.suspendBackgroundProcesses && config.suspendList.length > 0) {
    const targets = new Set(
      config.suspendList
        .map((n) => n.trim().toLowerCase())
        .filter((n) => n && !isProtectedProcess(n))
    );

    for (const proc of runningProcesses) {
      const lower = proc.name.toLowerCase();
      const base = lower.replace(/\.exe$/i, '');
      if (proc.pid === pid || proc.pid === process.pid) continue;
      if (isProtectedProcess(lower)) continue;
      if (targets.has(lower) || targets.has(base) || targets.has(`${base}.exe`)) {
        candidates.push(proc);
      }
    }
  }

  // Recorded before suspending: if the script dies halfway we still know what may be frozen
  if (candidates.length > 0) {
    suspendedPids = candidates.map((c) => c.pid);
    persistSuspended(candidates);
  }

  // 1. Batched Priority + CPU Affinity + Optional RAM Trim + Optional Suspend in ONE PowerShell process
  const batched = await applyBatchedGameBoostPs({
    pid,
    priority: config.gamePriority,
    affinityProfile: config.cpuAffinityProfile,
    trimRam: config.trimBackgroundRam,
    suspendCandidatePids: candidates.map((c) => c.pid),
  });

  if (batched.priorityApplied) actions.push(`priorytet=${config.gamePriority}`);
  if (batched.affinityApplied) actions.push(`affinity=${config.cpuAffinityProfile}`);
  if (batched.trimmedCount > 0) actions.push(`RAM trim (${batched.trimmedCount} proc.)`);
  if (batched.suspendedPids.length > 0) {
    suspendedPids = batched.suspendedPids;
    persistSuspended(candidates.filter((c) => suspendedPids.includes(c.pid)));
    actions.push(`wstrzymano ${batched.suspendedPids.length} proc. w tle`);
  }

  // 2. Kernel Timer Resolution
  if (config.enableKernelTimer && timerResolutionMs === null) {
    const timerRes = await setKernelTimerResolution(true);
    if (timerRes.success) {
      timerStartedByAutoBoost = true;
      actions.push(`timer=${timerResolutionMs ?? 1}ms`);
    }
  }

  const summary = `Aktywowano Auto-Boost dla ${gameName} (PID ${pid})${
    actions.length > 0 ? `: ${actions.join(', ')}` : ''
  }.`;
  setLastEvent(summary);

  await addActionLog({
    module: 'games',
    action: `Auto-Boost: ${gameName}`,
    status: 'success',
    details: summary,
  }).catch(() => {});
}

async function deactivateBoostAfterGameExit(reason: string): Promise<void> {
  const prevName = activeGameName;
  const resumedCount = await resumeSuspended();

  if (timerStartedByAutoBoost) {
    await setKernelTimerResolution(false);
    timerStartedByAutoBoost = false;
  }

  activeGameName = null;
  activeGameExe = null;
  activeGamePid = null;
  pendingGame = null;

  const msg = `${reason}${prevName ? ` (${prevName})` : ''}${
    resumedCount > 0 ? ` — wznowiono ${resumedCount} wstrzymanych procesów` : ''
  }.`;
  setLastEvent(msg);

  await addActionLog({
    module: 'games',
    action: 'Auto-Boost zakończony',
    status: 'info',
    details: msg,
  }).catch(() => {});
}

async function watchdogTick(): Promise<void> {
  if (!config.enabled || isPolling) return;
  isPolling = true;

  try {
    // Fast zero-spawn check while a game is actively boosted: native process.kill(pid, 0)
    if (activeGamePid !== null) {
      if (isPidAliveNative(activeGamePid)) {
        return;
      }
      // PID exited — double check tasklist in case game handed off to a child process with the same exe
      const running = await listRunningProcesses();
      if (running.length === 0) return;
      const replacement = activeGameExe
        ? running.find(
            (p) => p.name.toLowerCase() === activeGameExe!.toLowerCase()
          )
        : undefined;
      if (replacement) {
        activeGamePid = replacement.pid;
        return;
      }
      await deactivateBoostAfterGameExit('Gra została zamknięta');
      return;
    }

    const running = await listRunningProcesses();
    if (running.length === 0) return;

    // Otherwise scan for a watched game executable
    const watchedMap = buildWatchedGameMap();
    let matched: { exeName: string; displayName: string; pid: number } | null = null;

    for (const proc of running) {
      const lower = proc.name.toLowerCase();
      const displayName = watchedMap.get(lower);
      if (displayName && !isProtectedProcess(lower)) {
        matched = { exeName: proc.name, displayName, pid: proc.pid };
        break;
      }
    }

    if (!matched) {
      pendingGame = null;
      return;
    }

    const delayMs = Math.max(0, Math.min(config.delaySeconds, 60)) * 1000;
    if (!pendingGame || pendingGame.pid !== matched.pid) {
      pendingGame = {
        ...matched,
        firstSeenAt: Date.now(),
      };
      if (delayMs > 0) {
        setLastEvent(
          `Wykryto ${matched.displayName} (PID ${matched.pid}) — oczekiwanie ${config.delaySeconds}s...`
        );
        return;
      }
    }

    if (Date.now() - pendingGame.firstSeenAt >= delayMs) {
      await activateBoostForGame(
        matched.displayName,
        matched.exeName,
        matched.pid,
        running
      );
    }
  } catch {
    // Watchdog must never throw unhandled exceptions
  } finally {
    isPolling = false;
  }
}

function getNextPollDelayMs(): number {
  if (activeGamePid !== null) return POLL_ACTIVE_GAME_INTERVAL_MS;
  if (pendingGame !== null) return POLL_PENDING_INTERVAL_MS;
  return POLL_IDLE_INTERVAL_MS;
}

function scheduleNextPoll(): void {
  if (!config.enabled) return;
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => {
    void watchdogTick().finally(() => {
      if (config.enabled) {
        scheduleNextPoll();
      }
    });
  }, getNextPollDelayMs());
}

function startWatchdogLoop(): void {
  if (pollTimer) clearTimeout(pollTimer);
  setLastEvent('Auto-Game-Boost Watchdog aktywny (interwał adaptacyjny 3–5s).');
  scheduleNextPoll();
}

export function disposeGameBooster(): void {
  stopWatchdogLoop();
  stopTimerHelperSync();
}

function stopWatchdogLoop(): void {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  pendingGame = null;
}

function stopTimerHelperSync(): void {
  if (timerChild) {
    try {
      timerChild.stdin?.end();
    } catch {
      // Ignore
    }
    try {
      if (!timerChild.killed) {
        timerChild.kill();
      }
    } catch {
      // Ignore
    }
    timerChild = null;
  }
  timerResolutionMs = null;
}

function registerExitCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;

  const cleanup = (): void => {
    stopWatchdogLoop();
    stopTimerHelperSync();
  };

  try {
    app.on('will-quit', () => {
      cleanup();
      const script = buildResumeScript([
        ...suspendedPids,
        ...readPersistedSuspended().map((e) => e.pid),
      ]);
      if (!script) return;
      try {
        // Synchronous on purpose: Windows kills async children together with the app
        execFileSync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
          { timeout: 10000, windowsHide: true, stdio: 'ignore' }
        );
        persistSuspended([]);
      } catch {
        // Record stays on disk; initGameBooster retries on next start
      }
    });
  } catch {
    // Non-electron execution environment
  }

  process.on('exit', cleanup);
}

export async function getAutoBoostStatus(): Promise<AutoBoostStatus> {
  ensureConfigLoaded();
  return {
    watching: config.enabled,
    activeGameName,
    activeGamePid,
    suspendedPids: [...suspendedPids],
    timerResolutionMs,
    lastEvent,
    config: {
      ...config,
      suspendList: [...config.suspendList],
      excludeGames: [...config.excludeGames],
      borderlessGames: [...config.borderlessGames],
    },
  };
}

export async function updateAutoBoostConfig(
  patch: Partial<AutoBoostConfig>
): Promise<AutoBoostStatus> {
  ensureConfigLoaded();
  const wasEnabled = config.enabled;

  config = {
    ...config,
    ...patch,
    delaySeconds:
      typeof patch.delaySeconds === 'number'
        ? Math.max(0, Math.min(60, Math.round(patch.delaySeconds)))
        : config.delaySeconds,
    suspendList: Array.isArray(patch.suspendList)
      ? patch.suspendList.filter((name) => !isProtectedProcess(name))
      : config.suspendList,
    excludeGames: Array.isArray(patch.excludeGames)
      ? patch.excludeGames
      : config.excludeGames,
    borderlessGames: Array.isArray(patch.borderlessGames)
      ? patch.borderlessGames
      : config.borderlessGames,
  };
  saveConfig();

  if (config.enabled && !wasEnabled) {
    startWatchdogLoop();
  } else if (!config.enabled && wasEnabled) {
    stopWatchdogLoop();
    if (activeGamePid !== null || suspendedPids.length > 0) {
      await deactivateBoostAfterGameExit('Wyłączono Auto-Game-Boost');
    } else {
      setLastEvent('Auto-Game-Boost Watchdog zatrzymany.');
    }
  }

  return getAutoBoostStatus();
}

export async function setKernelTimerResolution(
  enabled: boolean
): Promise<ActionResult> {
  ensureConfigLoaded();

  if (!enabled) {
    stopTimerHelperSync();
    timerStartedByAutoBoost = false;
    setLastEvent('Przywrócono domyślną rozdzielczość zegara systemowego Windows.');
    return {
      success: true,
      message: 'Przywrócono domyślną rozdzielczość zegara jądra Windows.',
    };
  }

  if (timerChild && !timerChild.killed && timerResolutionMs !== null) {
    return {
      success: true,
      message: `Zegar jądra jest już aktywny (${timerResolutionMs} ms).`,
    };
  }

  stopTimerHelperSync();

  const psScript = `
$sig = @'
using System;
using System.Runtime.InteropServices;
public static class FpsmaxTimer {
  [DllImport("winmm.dll")]
  public static extern uint timeBeginPeriod(uint uMilliseconds);
  [DllImport("winmm.dll")]
  public static extern uint timeEndPeriod(uint uMilliseconds);
  [DllImport("ntdll.dll")]
  public static extern int NtSetTimerResolution(uint DesiredResolution, bool SetResolution, out uint CurrentResolution);
}
'@
Add-Type -TypeDefinition $sig -ErrorAction Stop
[FpsmaxTimer]::timeBeginPeriod(1) | Out-Null
[uint32]$cur = 10000
$ntOk = $false
try {
  $st = [FpsmaxTimer]::NtSetTimerResolution(5000, $true, [ref]$cur)
  if ($st -eq 0) { $ntOk = $true }
} catch {}
$ms = if ($ntOk) { [Math]::Round($cur / 10000.0, 2) } else { 1.0 }
[Console]::Out.WriteLine("READY:$ms")
[Console]::Out.Flush()
try {
  [void][Console]::In.ReadLine()
} finally {
  if ($ntOk) {
    [uint32]$tmp = 0
    [void][FpsmaxTimer]::NtSetTimerResolution(5000, $false, [ref]$tmp)
  }
  [void][FpsmaxTimer]::timeEndPeriod(1)
}
`;

  return new Promise<ActionResult>((resolve) => {
    let settled = false;
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-Command',
        psScript,
      ],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );

    timerChild = child;

    const finish = (res: ActionResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      resolve(res);
    };

    const timeoutHandle = setTimeout(() => {
      stopTimerHelperSync();
      finish({
        success: false,
        message: 'Przekroczono limit czasu uruchamiania zegara jądra (4s).',
      });
    }, 4500);

    let buffer = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (buffer.length > 4096) {
        buffer = buffer.slice(-1024);
      }
      buffer += chunk.toString('utf-8');
      const match = buffer.match(/READY:([0-9.]+)/);
      if (match) {
        const parsedMs = parseFloat(match[1]);
        timerResolutionMs = Number.isFinite(parsedMs) ? parsedMs : 1.0;
        setLastEvent(`Aktywowano precyzyjny zegar jądra (${timerResolutionMs} ms).`);
        finish({
          success: true,
          message: `Aktywowano zegar jądra Windows (${timerResolutionMs} ms).`,
        });
      }
    });

    child.on('exit', () => {
      if (timerChild === child) {
        timerChild = null;
        timerResolutionMs = null;
      }
      if (!settled) {
        finish({
          success: false,
          message: 'Nie udało się aktywować precyzyjnego zegara jądra Windows.',
        });
      }
    });

    child.on('error', (err) => {
      if (timerChild === child) {
        timerChild = null;
        timerResolutionMs = null;
      }
      finish({
        success: false,
        message: 'Błąd uruchamiania pomocnika zegara jądra.',
        details: err.message,
      });
    });
  });
}

export async function testAutoBoost(gameExe?: string): Promise<ActionResult> {
  ensureConfigLoaded();

  const running = await listRunningProcesses();
  if (running.length === 0) {
    return {
      success: false,
      message: 'Nie udało się pobrać listy uruchomionych procesów (tasklist).',
    };
  }

  // If caller passed a specific executable and it is currently running, test live priority/affinity on it
  if (gameExe && gameExe.trim()) {
    const cleanTarget = gameExe.trim().toLowerCase();
    if (isProtectedProcess(cleanTarget)) {
      return {
        success: false,
        message: `Proces „${gameExe}” znajduje się na chronionej liście Anti-Cheat / System i nie może zostać zmodyfikowany.`,
      };
    }

    const match = running.find(
      (p) =>
        p.name.toLowerCase() === cleanTarget ||
        p.name.toLowerCase() === `${cleanTarget}.exe`
    );

    if (match) {
      await activateBoostForGame(match.name, match.name, match.pid, running);
      return {
        success: true,
        message: `Przetestowano Auto-Boost na uruchomionym procesie ${match.name} (PID ${match.pid}).`,
      };
    }
  }

  // Safe self-test when no target game is running
  const watchedMap = buildWatchedGameMap();
  const suspendTargets = new Set(
    config.suspendList
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s && !isProtectedProcess(s))
  );

  const eligibleToSuspend = running.filter((p) => {
    const lower = p.name.toLowerCase();
    const base = lower.replace(/\.exe$/i, '');
    return (
      !isProtectedProcess(lower) &&
      (suspendTargets.has(lower) || suspendTargets.has(base))
    );
  });

  const summary =
    `Test Auto-Boost OK: wykryto ${running.length} aktywnych procesów, ` +
    `monitorowanych gier: ${watchedMap.size}, ` +
    `procesy tła gotowe do wstrzymania: ${eligibleToSuspend.length}, ` +
    `ochrona Anti-Cheat aktywna (${PROTECTED_PROCESS_BASES.size} wpisów).`;
  setLastEvent(summary);

  return {
    success: true,
    message: summary,
  };
}

export async function emergencyRevertAutoBoost(): Promise<ActionResult> {
  ensureConfigLoaded();

  const resumedCount = await resumeSuspended();

  if (activeGamePid !== null) {
    await applyPriorityAndAffinity(activeGamePid, 'normal', 'default').catch(
      () => {}
    );
  }

  stopTimerHelperSync();
  timerStartedByAutoBoost = false;

  config.enabled = false;
  saveConfig();
  stopWatchdogLoop();

  activeGameName = null;
  activeGameExe = null;
  activeGamePid = null;
  pendingGame = null;

  const message =
    resumedCount > 0
      ? `Awaryjne cofnięcie zakończone: wznowiono ${resumedCount} procesów, przywrócono domyślny zegar i zatrzymano Watchdog.`
      : 'Awaryjne cofnięcie zakończone: przywrócono zegar systemowy, zresetowano stan i zatrzymano Watchdog.';
  setLastEvent(message);

  await addActionLog({
    module: 'games',
    action: 'Awaryjne cofnięcie Auto-Boost',
    status: 'warning',
    details: message,
  }).catch(() => {});

  return {
    success: true,
    message,
  };
}
