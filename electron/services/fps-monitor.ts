import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ActionResult,
  FpsLive,
  FpsSession,
  FpsStatus,
  FpsSummary,
  FpsTest,
  FpsTestSide,
  MeasurableWindow,
} from '../../src/shared/types';
import { getFpsmaxDataDir } from './backup-manager';
import { engine } from './engine';
import { findRunningGame, isPidAliveNative } from './game-booster';

const POLL_MS = 3000;
const MIN_SESSION_SECONDS = 60;
const MAX_SESSIONS = 300;

type Emit = (channel: 'fps:status' | 'fps:tests', payload: unknown) => void;

let emit: Emit = () => undefined;
let timer: NodeJS.Timeout | null = null;
let auto = true;
let busy = false;
let startedAt = '';
/** A game the user told us to stop measuring; left alone until it is restarted. */
let skippedPid: number | null = null;
let armed: { id: string; side: FpsTestSide } | null = null;
let status: FpsStatus = { state: 'idle', game: null, pid: null, message: null, live: null, focused: true, capture: null };

function set(patch: Partial<FpsStatus>): void {
  status = { ...status, ...patch };
  emit('fps:status', status);
}

function readList<T>(file: string): T[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(getFpsmaxDataDir(), file), 'utf-8')) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function writeList(file: string, list: unknown[]): void {
  const target = path.join(getFpsmaxDataDir(), file);
  // Rename is atomic: a crash mid-write cannot wipe the history
  fs.writeFileSync(`${target}.tmp`, JSON.stringify(list), 'utf-8');
  fs.renameSync(`${target}.tmp`, target);
}

export const getFpsStatus = (): FpsStatus => status;
export const getFpsSessions = (): FpsSession[] => readList<FpsSession>('fps-sessions.json');
export const clearFpsSessions = (): void => writeList('fps-sessions.json', []);
export const getFpsTests = (): FpsTest[] => readList<FpsTest>('fps-tests.json');
export const getMeasurableWindows = (): Promise<MeasurableWindow[]> =>
  engine
    .call<MeasurableWindow[]>('windows')
    .then((all) => all.filter((w) => w.pid !== process.pid))
    .catch(() => []);

function saveTests(tests: FpsTest[]): void {
  writeList('fps-tests.json', tests);
  emit('fps:tests', tests);
}

export function createFpsTest(input: Pick<FpsTest, 'game' | 'change' | 'tweakId' | 'tweakEnable' | 'seconds'>): FpsTest {
  const test: FpsTest = {
    id: randomUUID(),
    game: String(input.game).slice(0, 120),
    change: String(input.change).slice(0, 160),
    tweakId: input.tweakId ? String(input.tweakId) : null,
    tweakEnable: Boolean(input.tweakEnable),
    seconds: Math.min(300, Math.max(15, Math.round(Number(input.seconds) || 45))),
    createdAt: new Date().toISOString(),
    before: [],
    after: [],
  };
  saveTests([test, ...getFpsTests()].slice(0, 50));
  return test;
}

export function deleteFpsTest(id: string): void {
  if (armed?.id === id) armed = null;
  saveTests(getFpsTests().filter((t) => t.id !== id));
}

export function armFpsTest(next: typeof armed): void {
  armed = next;
}

export async function startFps(pid: number, name: string): Promise<ActionResult> {
  if (busy) return { success: false, message: 'Pomiar właśnie się uruchamia.' };
  busy = true;
  try {
    if (status.state === 'measuring') await finish();
    status = { ...status, focused: true }; // the engine reports the real state before it answers
    await engine.call('fps_start', { pid });
    startedAt = new Date().toISOString();
    skippedPid = null;
    set({ state: 'measuring', game: name, pid, message: null, live: null });
    return { success: true, message: `Mierzę FPS: ${name}.` };
  } catch (err: unknown) {
    const text = err instanceof Error ? err.message : String(err);
    const denied = text === 'ACCESS_DENIED';
    const message = denied
      ? 'Windows wymaga uprawnień administratora do pomiaru FPS.'
      : `Nie udało się uruchomić pomiaru FPS. ${text}`;
    skippedPid = pid; // no point retrying every few seconds
    set({ state: denied ? 'denied' : 'error', game: name, pid: null, message, live: null });
    return { success: false, requiresAdmin: denied, message };
  } finally {
    busy = false;
  }
}

/** Ends the measurement and stores the session if it was long enough to mean something. */
async function finish(): Promise<void> {
  const game = status.game;
  const summary = await engine.call<FpsSummary | null>('fps_stop').catch(() => null);
  if (game && summary && summary.seconds >= MIN_SESSION_SECONDS) {
    const session: FpsSession = { id: randomUUID(), game, startedAt, summary };
    writeList('fps-sessions.json', [session, ...getFpsSessions()].slice(0, MAX_SESSIONS));
  }
  set({ state: 'idle', game: null, pid: null, message: null, live: null });
}

export async function stopFps(): Promise<void> {
  if (status.state !== 'measuring') return;
  skippedPid = status.pid;
  await finish();
}

/** One benchmark run of the armed test, started by the in-game hotkey. */
export async function captureArmedRun(): Promise<ActionResult> {
  if (!armed || status.capture) return { success: false, message: 'Pomiar już trwa.' };
  if (status.state !== 'measuring') return { success: false, message: 'Najpierw uruchom grę.' };
  if (!status.focused) return { success: false, message: 'Gra musi być na pierwszym planie.' };
  const { id, side } = armed;
  const test = getFpsTests().find((t) => t.id === id);
  if (!test) return { success: false, message: 'Nie znaleziono testu.' };

  set({ capture: { testId: id, side, endsAt: Date.now() + test.seconds * 1000 } });
  try {
    const run = await engine.call<FpsSummary>('capture', { seconds: test.seconds });
    saveTests(getFpsTests().map((t) => (t.id === id ? { ...t, [side]: [...t[side], run] } : t)));
    return { success: true, message: 'Przebieg zapisany.' };
  } catch (err: unknown) {
    return { success: false, message: err instanceof Error ? err.message : String(err) };
  } finally {
    set({ capture: null });
  }
}

async function poll(): Promise<void> {
  if (busy) return;
  if (status.state === 'measuring') {
    if (status.pid !== null && !isPidAliveNative(status.pid)) await finish();
    return;
  }
  if (!auto) return;
  const game = await findRunningGame();
  if (game && game.pid !== skippedPid) await startFps(game.pid, game.displayName);
}

export function setAutoMeasure(enabled: boolean): void {
  auto = enabled;
}

export function initFpsMonitor(send: Emit, autoMeasure: boolean): void {
  emit = send;
  auto = autoMeasure;
  engine.on('fps', (e) => {
    if (status.state === 'measuring' && e.pid === status.pid) set({ live: e as unknown as FpsLive });
  });
  engine.on('fps_focus', (e) => set({ focused: e.focused === true }));
  engine.on('exit', () => {
    if (status.state === 'measuring') set({ state: 'idle', game: null, pid: null, live: null, capture: null });
  });
  const loop = (): void => {
    timer = setTimeout(() => void poll().catch(() => undefined).finally(loop), POLL_MS);
  };
  loop();
}

/** The app is closing: keep the session that is still running. */
export async function disposeFpsMonitor(): Promise<void> {
  if (timer) clearTimeout(timer);
  if (status.state === 'measuring') await finish();
}
