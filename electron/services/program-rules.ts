import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ActionResult,
  CpuTimes,
  LiveCounters,
  LogicalCpu,
  ProgramRule,
  ProgramRuleStatus,
} from '../../src/shared/types';
import { addActionLog } from './backup-manager';
import { engine, type ProcRef } from './engine';
import { isProtectedProcess } from './protected-processes';

const POLL_MS = 2000;
// GPU priority is refused until the program has loaded graphics, which a game does a moment after it starts
const GPU_ATTEMPTS = 15;

const PRIORITIES = ['idle', 'below_normal', 'normal', 'above_normal', 'high'];
const IO_PRIORITIES = ['very_low', 'low', 'normal'];
const GPU_PRIORITIES = ['below_normal', 'normal', 'above_normal', 'high'];

const PART_LABELS: Record<string, string> = {
  priority: 'priorytet CPU',
  io: 'priorytet dysku',
  gpu: 'priorytet GPU',
  cpus: 'rdzenie',
};

type Failure = [part: string, error: string];

interface Applied {
  exe: string;
  failures: Failure[];
  gpuAttempts: number;
}

let rules: ProgramRule[] = [];
let loaded = false;
let timer: NodeJS.Timeout | null = null;
let stopped = false;
const applied = new Map<number, Applied>();
// Saving and the watcher touch the same processes, so they take turns
let queue: Promise<unknown> = Promise.resolve();

const rulesPath = (): string => path.join(app.getPath('appData'), 'FPSMAX', 'program-rules.json');

/** Input comes from the window or an editable file, so nothing in it is trusted. */
export function parseRule(raw: unknown): ProgramRule | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.exe !== 'string') return null;
  let exe = r.exe.trim().toLowerCase();
  if (exe && !exe.endsWith('.exe')) exe += '.exe';
  if (exe.length < 5 || exe.length > 255 || /[\\/:*?"<>|]/.test(exe)) return null;

  const pick = (value: unknown, allowed: string[]): string | null =>
    typeof value === 'string' && allowed.includes(value) ? value : null;
  const cpus = Array.isArray(r.cpus)
    ? [...new Set(r.cpus.filter((c): c is number => Number.isInteger(c) && c >= 0))].sort((a, b) => a - b)
    : [];
  return {
    exe,
    enabled: r.enabled !== false,
    priority: pick(r.priority, PRIORITIES) as ProgramRule['priority'],
    io: pick(r.io, IO_PRIORITIES) as ProgramRule['io'],
    gpu: pick(r.gpu, GPU_PRIORITIES) as ProgramRule['gpu'],
    cpus: cpus.length > 0 ? cpus : null,
  };
}

function load(): void {
  if (loaded) return;
  loaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(rulesPath(), 'utf-8')) as unknown;
    if (Array.isArray(raw)) {
      rules = raw.map(parseRule).filter((r): r is ProgramRule => r !== null && !isProtectedProcess(r.exe));
    }
  } catch {
    // No rules yet
  }
}

function store(next: ProgramRule[]): void {
  const file = rulesPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf-8');
  rules = next;
}

const activeRule = (exe: string): ProgramRule | undefined =>
  rules.find((r) => r.enabled && r.exe === exe.toLowerCase());

export function hasActiveRule(exe: string): boolean {
  load();
  return activeRule(exe) !== undefined;
}

/** null: the process is gone. */
const send = (target: ProcRef, rule: Partial<Omit<ProgramRule, 'cpus'>>, cpus: number[] | null): Promise<Failure[] | null> =>
  engine.call<Failure[] | null>('apply_rule', { target, rule, cpus });

async function applyTo(proc: ProcRef, rule: ProgramRule): Promise<void> {
  const before = applied.get(proc.pid);
  if (before) {
    const retry = before.failures.some(([part]) => part === 'gpu') && before.gpuAttempts < GPU_ATTEMPTS;
    if (!retry) return;
    const failures = await send(proc, { gpu: rule.gpu }, null);
    before.gpuAttempts += 1;
    before.failures = [...before.failures.filter(([part]) => part !== 'gpu'), ...(failures ?? [])];
    return;
  }
  const { priority, io, gpu, cpus } = rule;
  const failures = await send(proc, { priority, io, gpu }, cpus);
  if (failures) applied.set(proc.pid, { exe: rule.exe, failures, gpuAttempts: 1 });
}

async function applyAll(): Promise<void> {
  const running = await engine.call<ProcRef[]>('processes');
  const names = new Map(running.map((p) => [p.pid, p.name.toLowerCase()]));
  for (const [pid, a] of applied) {
    if (names.get(pid) !== a.exe) applied.delete(pid);
  }
  for (const proc of running) {
    const rule = activeRule(proc.name);
    if (rule) await applyTo(proc, rule);
  }
}

/** Windows does not remember earlier values, so what the rule changed goes back to the system default. */
async function undo(rule: ProgramRule): Promise<void> {
  for (const [pid, a] of [...applied]) {
    if (a.exe !== rule.exe) continue;
    applied.delete(pid);
    await send(
      { pid, name: a.exe },
      { priority: rule.priority && 'normal', io: rule.io && 'normal', gpu: rule.gpu && 'normal' },
      rule.cpus && []
    ).catch(() => null);
  }
}

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work);
  queue = result.catch(() => undefined);
  return result;
}

function schedule(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (stopped || !rules.some((r) => r.enabled)) return;
  timer = setTimeout(() => {
    void enqueue(applyAll).catch(() => undefined).finally(schedule);
  }, POLL_MS);
}

export function initProgramRules(): void {
  load();
  if (rules.some((r) => r.enabled)) void enqueue(applyAll).catch(() => undefined).finally(schedule);
}

export function disposeProgramRules(): void {
  stopped = true;
  if (timer) clearTimeout(timer);
}

export function getProgramRules(): ProgramRuleStatus[] {
  load();
  return rules.map((rule) => {
    const hits = [...applied.values()].filter((a) => a.exe === rule.exe);
    const failures = new Map(hits.flatMap((a) => a.failures));
    return {
      ...rule,
      running: hits.length,
      error: failures.size
        ? [...failures].map(([part, error]) => `${PART_LABELS[part] ?? part}: ${error}`).join(' ')
        : null,
    };
  });
}

/** Swaps the rule for `exe` and carries the change over to instances already running. */
function replace(exe: string, next: ProgramRule | null): Promise<void> {
  return enqueue(async () => {
    const old = rules.find((r) => r.exe === exe);
    const others = rules.filter((r) => r.exe !== exe);
    store(next ? [...others, next].sort((a, b) => a.exe.localeCompare(b.exe)) : others);
    if (old) await undo(old);
    // The rule is saved either way; the watcher tries again
    if (next?.enabled) await applyAll().catch(() => undefined);
    schedule();
  });
}

export async function saveProgramRule(raw: unknown): Promise<ActionResult> {
  load();
  const rule = parseRule(raw);
  if (!rule) return { success: false, message: 'Podaj nazwę pliku programu, np. gra.exe.' };
  if (isProtectedProcess(rule.exe)) {
    return { success: false, message: `„${rule.exe}” to część Windows, anti-cheata lub FPSMAX. Nie można dodać dla niego reguły.` };
  }
  if (!rule.priority && !rule.io && !rule.gpu && !rule.cpus) {
    return { success: false, message: 'Reguła niczego nie zmienia. Wybierz priorytet lub rdzenie.' };
  }
  try {
    await replace(rule.exe, rule);
  } catch (err) {
    return { success: false, message: 'Nie udało się zapisać reguły.', details: (err as Error).message };
  }
  const status = getProgramRules().find((r) => r.exe === rule.exe);
  const message = !rule.enabled
    ? `Wyłączono regułę dla ${rule.exe}.`
    : status?.running
      ? `Zapisano i zastosowano regułę dla ${rule.exe}.`
      : `Zapisano regułę dla ${rule.exe}. Zadziała po uruchomieniu programu.`;
  await addActionLog({ module: 'games', action: 'Reguła programu', status: 'success', details: message }).catch(() => {});
  return { success: true, message };
}

export async function deleteProgramRule(exe: string): Promise<ActionResult> {
  load();
  try {
    await replace(String(exe).toLowerCase(), null);
  } catch (err) {
    return { success: false, message: 'Nie udało się usunąć reguły.', details: (err as Error).message };
  }
  const message = `Usunięto regułę dla ${exe}.`;
  await addActionLog({ module: 'games', action: 'Reguła programu', status: 'info', details: message }).catch(() => {});
  return { success: true, message };
}

export const getCpuTopology = (): Promise<LogicalCpu[]> => engine.call<LogicalCpu[]>('cpus');

// ponytail: covers the first 64 threads only; more needs a per-group query in the engine
export const getCpuTimes = (): CpuTimes[] =>
  os.cpus().map(({ times }) => ({
    idle: times.idle,
    total: times.user + times.nice + times.sys + times.idle + times.irq,
  }));

export const getLiveCounters = async (): Promise<LiveCounters> => ({
  ...(await engine.call<Pick<LiveCounters, 'net' | 'disks'>>('counters')),
  cpus: getCpuTimes(),
  at: Date.now(),
});
