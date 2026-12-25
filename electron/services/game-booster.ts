import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GAME_PRESETS } from '../../src/shared/tweaks-catalog';
import type {
  ActionResult,
  AutoBoostConfig,
  AutoBoostStatus,
  CpuAffinityProfile,
  ProcessPriorityLevel,
} from '../../src/shared/types';
import { addActionLog } from './backup-manager';
import { engine, type ProcRef } from './engine';
import { getCachedGameExes } from './games-library';

const POLL_IDLE_INTERVAL_MS = 5000;
const POLL_PENDING_INTERVAL_MS = 2000;
const POLL_ACTIVE_GAME_INTERVAL_MS = 3000;
const LOW_MEMORY_SHARE = 0.15;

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
  version: 2,
  enabled: false,
  delaySeconds: 3,
  gamePriority: 'high',
  cpuAffinityProfile: 'default',
  enableKernelTimer: true,
  trimBackgroundRam: true,
  suspendBackgroundProcesses: false,
  suspendList: ['chrome.exe', 'msedge.exe', 'opera.exe', 'Spotify.exe'],
  excludeGames: [],
  borderlessGames: [],
  aggressiveUiSleep: false,
};

type RunningProcessEntry = ProcRef;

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
let suspended: RunningProcessEntry[] = [];
let lastEvent: string | null = null;

let timerResolutionMs: number | null = null;
let timerStartedByAutoBoost = false;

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
      // 1.x switched CPU 0 off for games by default; that was never the user's choice
      if (parsed.version !== 2 && parsed.cpuAffinityProfile === 'no-cpu0') delete parsed.cpuAffinityProfile;
      config = {
        ...DEFAULT_CONFIG,
        ...parsed,
        version: 2,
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

/** The engine skips PIDs that no longer belong to the recorded program. */
async function resumeProcesses(targets: RunningProcessEntry[]): Promise<number | null> {
  if (targets.length === 0) return 0;
  try {
    const res = await engine.call<{ resumed: ProcRef[]; failed: ProcRef[] }>('resume', { targets });
    return res.failed.length > 0 ? null : res.resumed.length;
  } catch {
    return null;
  }
}

/** Resumes everything we suspended. The record is kept if that fails, so the next start can retry. */
async function resumeSuspended(): Promise<number> {
  const all = [...suspended, ...readPersistedSuspended()];
  const unique = all.filter((e, i) => all.findIndex((o) => o.pid === e.pid) === i);
  const resumed = await resumeProcesses(unique);
  if (resumed === null) return 0;
  suspended = [];
  persistSuspended([]);
  return resumed;
}

/** Runs at app start: frees processes a crash left frozen, then arms the watchdog if it is enabled. */
export async function initGameBooster(): Promise<void> {
  const leftovers = readPersistedSuspended();
  if (leftovers.length > 0 && (await resumeProcesses(leftovers)) !== null) persistSuspended([]);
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

const listRunningProcesses = (): Promise<RunningProcessEntry[]> =>
  engine.call<RunningProcessEntry[]>('processes').catch(() => []);

export function isPidAliveNative(pid: number): boolean {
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

async function applyPriorityAndCores(
  pid: number,
  priority: ProcessPriorityLevel,
  cores: CpuAffinityProfile
): Promise<{ priority: boolean; cores: number | null }> {
  return engine
    .call<{ priority: boolean; cores: number | null }>('tune', { pid, priority, cores })
    .catch(() => ({ priority: false, cores: null }));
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

  const tuned = await applyPriorityAndCores(pid, config.gamePriority, config.cpuAffinityProfile);
  if (tuned.priority) actions.push(`priorytet=${config.gamePriority}`);
  if (tuned.cores) actions.push(`preferowane wątki CPU: ${tuned.cores}`);

  // With memory to spare, trimming only makes other programs reload from disk mid-game
  if (config.trimBackgroundRam && os.freemem() / os.totalmem() < LOW_MEMORY_SHARE) {
    const trimmed = await engine
      .call<number>('trim', { skip: pid, protected: [...PROTECTED_PROCESS_BASES] })
      .catch(() => 0);
    if (trimmed > 0) actions.push(`zwolniono RAM (${trimmed} proc.)`);
  }

  if (candidates.length > 0) {
    // Recorded before suspending: if we die halfway the next start knows what may be frozen
    persistSuspended(candidates);
    suspended = await engine.call<ProcRef[]>('suspend', { targets: candidates }).catch(() => candidates);
    persistSuspended(suspended);
    if (suspended.length > 0) actions.push(`wstrzymano ${suspended.length} proc. w tle`);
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

function matchGame(running: RunningProcessEntry[]): PendingGameDetection | null {
  const watched = buildWatchedGameMap();
  for (const proc of running) {
    const displayName = watched.get(proc.name.toLowerCase());
    if (displayName && !isProtectedProcess(proc.name)) {
      return { exeName: proc.name, displayName, pid: proc.pid, firstSeenAt: Date.now() };
    }
  }
  return null;
}

export async function findRunningGame(): Promise<PendingGameDetection | null> {
  ensureConfigLoaded();
  return matchGame(await listRunningProcesses());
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
    const matched = matchGame(running);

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

/** Called while quitting. The engine resumes everything itself once its input closes. */
export function disposeGameBooster(): void {
  stopWatchdogLoop();
  if (engine.close()) persistSuspended([]);
}

function stopWatchdogLoop(): void {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  pendingGame = null;
}

function stopKernelTimer(): void {
  if (timerResolutionMs === null) return;
  timerResolutionMs = null;
  void engine.call('timer', { on: false }).catch(() => undefined);
}

export async function getAutoBoostStatus(): Promise<AutoBoostStatus> {
  ensureConfigLoaded();
  return {
    watching: config.enabled,
    activeGameName,
    activeGamePid,
    suspendedPids: suspended.map((p) => p.pid),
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
    if (activeGamePid !== null || suspended.length > 0) {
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
    stopKernelTimer();
    timerStartedByAutoBoost = false;
    setLastEvent('Przywrócono domyślną rozdzielczość zegara systemowego Windows.');
    return {
      success: true,
      message: 'Przywrócono domyślną rozdzielczość zegara jądra Windows.',
    };
  }

  try {
    timerResolutionMs = await engine.call<number>('timer', { on: true });
  } catch (err: unknown) {
    return {
      success: false,
      message: 'Nie udało się aktywować precyzyjnego zegara Windows.',
      details: err instanceof Error ? err.message : String(err),
    };
  }
  setLastEvent(`Aktywowano precyzyjny zegar (${timerResolutionMs} ms).`);
  return { success: true, message: `Aktywowano precyzyjny zegar Windows (${timerResolutionMs} ms).` };
}

export async function testAutoBoost(gameExe?: string): Promise<ActionResult> {
  ensureConfigLoaded();

  const running = await listRunningProcesses();
  if (running.length === 0) {
    return {
      success: false,
      message: 'Nie udało się pobrać listy uruchomionych procesów.',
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
    await applyPriorityAndCores(activeGamePid, 'normal', 'default');
  }

  stopKernelTimer();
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
