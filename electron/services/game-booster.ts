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
import { hasActiveRule } from './program-rules';
import { isProtectedProcess, PROTECTED_PROCESS_BASES } from './protected-processes';

const POLL_IDLE_INTERVAL_MS = 5000;
const POLL_PENDING_INTERVAL_MS = 2000;
const POLL_ACTIVE_GAME_INTERVAL_MS = 3000;
const LOW_MEMORY_SHARE = 0.15;

const DEFAULT_CONFIG: AutoBoostConfig = {
  version: 2,
  enabled: false,
  delaySeconds: 3,
  gamePriority: 'high',
  cpuAffinityProfile: 'default',
  enableKernelTimer: true,
  trimBackgroundRam: true,
  suspendBackgroundProcesses: false,
  pauseSteamUi: false,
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
let steamUiPaused = false;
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

  if (isWatching()) startWatchdogLoop();
}

/** Pausing Steam during games works with or without Auto-Boost. */
const isWatching = (): boolean => config.enabled || config.pauseSteamUi;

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
async function resumeSuspended(keepSteam = false): Promise<number> {
  const all = [...suspended, ...readPersistedSuspended()];
  const unique = all.filter((e, i) => all.findIndex((o) => o.pid === e.pid) === i);
  const kept = keepSteam ? suspended.filter(isSteam) : [];
  const resumed = await resumeProcesses(unique.filter((p) => !kept.some((k) => k.pid === p.pid)));
  if (resumed === null) return 0;
  suspended = kept;
  steamUiPaused = kept.length > 0;
  persistSuspended(kept);
  return resumed;
}

const isSteam = (p: RunningProcessEntry): boolean => p.name.toLowerCase() === 'steam.exe';

/**
 * Returns false when it is paused already and throws when Windows or Steam refuses.
 * steam.exe joins the suspended list, so everything that resumes programs restores its interface too.
 */
async function pauseSteamUi(running: RunningProcessEntry[]): Promise<boolean> {
  const steam = running.find(isSteam);
  if (!steam) throw new Error('Steam nie jest uruchomiony.');
  if (suspended.some((p) => p.pid === steam.pid)) return false;
  // A Steam that was closed while paused leaves its old entry behind
  const others = suspended.filter((p) => !isSteam(p));
  persistSuspended([...others, steam]);
  try {
    await engine.call('pause_steam', { target: steam });
  } catch (err) {
    persistSuspended(suspended);
    throw err;
  }
  suspended = [...others, steam];
  steamUiPaused = true;
  return true;
}

async function restoreSteamUi(): Promise<boolean> {
  if ((await resumeProcesses(suspended.filter(isSteam))) === null) return false;
  suspended = suspended.filter((p) => !isSteam(p));
  steamUiPaused = false;
  persistSuspended(suspended);
  return true;
}

export const isSteamUiPaused = (): boolean => steamUiPaused;

/** Manual switch, for example to answer a chat during a game. */
export async function setSteamUiPaused(paused: boolean): Promise<ActionResult> {
  ensureConfigLoaded();
  if (!paused) {
    return (await restoreSteamUi())
      ? { success: true, message: 'Przywrócono interfejs Steam. Okna wrócą za kilka sekund.' }
      : { success: false, message: 'Nie udało się przywrócić interfejsu Steam. Spróbuj ponownie.' };
  }
  try {
    await pauseSteamUi(await listRunningProcesses());
    return { success: true, message: 'Wyłączono interfejs Steam.' };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { success: false, message: `Nie udało się wyłączyć interfejsu Steam: ${reason}` };
  }
}

/** Runs at app start: frees processes a crash left frozen, then arms the watchdog if it is enabled. */
export async function initGameBooster(): Promise<void> {
  const leftovers = readPersistedSuspended();
  if (leftovers.length > 0 && (await resumeProcesses(leftovers)) !== null) persistSuspended([]);
  ensureConfigLoaded();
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
      if (suspended.some((p) => p.pid === proc.pid)) continue;
      if (isProtectedProcess(lower)) continue;
      if (targets.has(lower) || targets.has(base) || targets.has(`${base}.exe`)) {
        candidates.push(proc);
      }
    }
  }

  // The user's own rule for this program wins over the general setting
  const tuned = hasActiveRule(exeName)
    ? { priority: false, cores: null }
    : await applyPriorityAndCores(pid, config.gamePriority, config.cpuAffinityProfile);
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
    persistSuspended([...suspended, ...candidates]);
    const done = await engine.call<ProcRef[]>('suspend', { targets: candidates }).catch(() => candidates);
    suspended.push(...done);
    persistSuspended(suspended);
    if (done.length > 0) actions.push(`wstrzymano ${done.length} proc. w tle`);
  }

  if (config.pauseSteamUi && (await pauseSteamUi(runningProcesses).catch(() => false))) {
    actions.push('wyłączono interfejs Steam');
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

/** The automatic Steam option on its own, with Auto-Boost off. */
async function pauseSteamForGame(game: PendingGameDetection, running: RunningProcessEntry[]): Promise<void> {
  activeGameName = game.displayName;
  activeGameExe = game.exeName;
  activeGamePid = game.pid;
  pendingGame = null;
  const paused = await pauseSteamUi(running).catch(() => false);
  if (!paused) return;
  const details = `Wyłączono interfejs Steam na czas gry ${game.displayName}.`;
  setLastEvent(details);
  await addActionLog({ module: 'games', action: 'Interfejs Steam', status: 'success', details }).catch(() => {});
}

async function deactivateBoostAfterGameExit(reason: string, keepSteam: boolean): Promise<void> {
  const prevName = activeGameName;
  const steamWasPaused = steamUiPaused;
  const resumedCount = await resumeSuspended(keepSteam);
  if (steamWasPaused && !steamUiPaused) void engine.call('hide_steam').catch(() => undefined);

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
    action: config.enabled ? 'Auto-Boost zakończony' : 'Gra zakończona',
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
  if (!isWatching() || isPolling) return;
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
      // Paused by hand means it comes back by hand
      await deactivateBoostAfterGameExit('Gra została zamknięta', !config.pauseSteamUi);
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
      if (!config.enabled) {
        await pauseSteamForGame(matched, running);
        return;
      }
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
  if (!isWatching()) return;
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => {
    void watchdogTick().finally(() => {
      if (isWatching()) scheduleNextPoll();
    });
  }, getNextPollDelayMs());
}

function startWatchdogLoop(): void {
  if (pollTimer) clearTimeout(pollTimer);
  if (config.enabled) setLastEvent('Auto-Game-Boost Watchdog aktywny (interwał adaptacyjny 3–5s).');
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
    steamUiPaused,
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
  const pausedSteamInGames = config.pauseSteamUi;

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

  if (config.enabled !== wasEnabled) {
    stopWatchdogLoop();
    if (config.enabled) {
      // A game known only to the Steam option still has to be boosted, so let it be detected again
      activeGamePid = null;
    } else if (activeGamePid !== null || suspended.some((p) => !isSteam(p))) {
      await deactivateBoostAfterGameExit('Wyłączono Auto-Game-Boost', true);
    } else {
      setLastEvent('Auto-Game-Boost Watchdog zatrzymany.');
    }
  } else if (config.pauseSteamUi !== pausedSteamInGames && activeGamePid !== null) {
    if (config.pauseSteamUi) await pauseSteamUi(await listRunningProcesses()).catch(() => false);
    else if (steamUiPaused) await restoreSteamUi();
  }

  if (!isWatching()) {
    stopWatchdogLoop();
    if (pausedSteamInGames) {
      activeGameName = null;
      activeGameExe = null;
      activeGamePid = null;
    }
  } else if (!pollTimer) {
    startWatchdogLoop();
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

  if (activeGamePid !== null && !hasActiveRule(activeGameExe ?? '')) {
    await applyPriorityAndCores(activeGamePid, 'normal', 'default');
  }

  stopKernelTimer();
  timerStartedByAutoBoost = false;

  config.enabled = false;
  config.pauseSteamUi = false;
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
