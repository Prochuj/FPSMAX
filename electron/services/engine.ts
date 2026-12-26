import { app } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';

export interface ProcRef {
  name: string;
  pid: number;
}

type Listener = (payload: Record<string, unknown>) => void;
interface Pending {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
}

const pending = new Map<number, Pending>();
const listeners = new Map<string, Set<Listener>>();
let child: ChildProcess | null = null;
let nextId = 0;
let closing = false;

function start(): ChildProcess {
  const root = path.join(__dirname, '..');
  const exe = app.isPackaged
    ? path.join(process.resourcesPath, 'engine', 'fpsmax-engine.exe')
    : path.join(root, 'engine', 'target', 'release', 'fpsmax-engine.exe');
  const presentMon = app.isPackaged
    ? path.join(process.resourcesPath, 'engine', 'PresentMon.exe')
    : path.join(root, 'vendor', 'presentmon', 'PresentMon.exe');

  // detached: Node would otherwise kill the engine together with a crashed app,
  // before it can resume frozen processes. It exits by itself once stdin closes.
  const proc = spawn(exe, [], {
    detached: true,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, FPSMAX_PRESENTMON: presentMon },
  });
  const gone = (reason: string): void => {
    if (child !== proc) return;
    child = null;
    for (const p of pending.values()) p.reject(new Error(reason));
    pending.clear();
    emit('exit', {});
  };
  proc.on('error', (err) => gone(`Silnik FPSMAX nie wystartował: ${err.message}`));
  proc.on('exit', () => gone('Silnik FPSMAX zakończył pracę.'));
  proc.stdin!.on('error', () => undefined); // reported through 'exit'

  createInterface({ input: proc.stdout! }).on('line', (line) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof msg.event === 'string') {
      emit(msg.event, msg);
      return;
    }
    const p = pending.get(msg.id as number);
    if (!p) return;
    pending.delete(msg.id as number);
    if (msg.ok) p.resolve(msg.data ?? null);
    else p.reject(new Error(String(msg.error)));
  });
  return proc;
}

function emit(event: string, payload: Record<string, unknown>): void {
  listeners.get(event)?.forEach((cb) => cb(payload));
}

/** Native helper process. Starts on first use and again after a crash. */
export const engine = {
  call<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    if (closing) return Promise.reject(new Error('FPSMAX się zamyka.'));
    try {
      child ??= start();
    } catch (err) {
      return Promise.reject(err as Error); // callers only handle rejections
    }
    const id = ++nextId;
    const proc = child;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (data: unknown) => void, reject });
      proc.stdin!.write(`${JSON.stringify({ ...args, id, cmd })}\n`);
    });
  },
  on(event: string, cb: Listener): void {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event)!.add(cb);
  },
  /** Closing stdin makes the engine undo everything it did: resume processes, timer, trace session. */
  close(): boolean {
    closing = true;
    const running = child !== null;
    child?.stdin?.end();
    child?.unref();
    return running;
  },
};
