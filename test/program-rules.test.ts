import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { sandbox } from './stub-electron';
import { engine } from '../electron/services/engine';
import {
  deleteProgramRule,
  disposeProgramRules,
  getProgramRules,
  hasActiveRule,
  parseRule,
  saveProgramRule,
} from '../electron/services/program-rules';
import { cpuPresets } from '../src/shared/cpu-presets';
import type { LogicalCpu } from '../src/shared/types';

const RULE = { exe: 'Gra.exe', enabled: true, priority: 'high', io: null, gpu: 'high', cpus: [2, 0] };
const sent: Record<string, unknown>[] = [];
let failures: unknown = [];
engine.call = (async (cmd: string, args: Record<string, unknown>) => {
  if (cmd === 'processes') return [{ name: 'GRA.exe', pid: 100 }, { name: 'inne.exe', pid: 101 }];
  sent.push(args);
  return failures;
}) as typeof engine.call;
after(disposeProgramRules);

test('a rule is cleaned up before it is trusted', () => {
  assert.deepEqual(parseRule({ exe: ' Gra ', priority: 'realtime', io: 'low', cpus: [3, 1, 3, -1, 'x'] }), {
    exe: 'gra.exe', enabled: true, priority: null, io: 'low', gpu: null, cpus: [1, 3],
  });
  for (const exe of ['', '.exe', 'C:\\gra.exe', '..\\a.exe', 5]) assert.equal(parseRule({ exe }), null);
});

test('anti-cheat, Windows and empty rules are refused', async () => {
  for (const exe of ['vgc.exe', 'EasyAntiCheat_x.exe', 'lsass']) {
    assert.equal((await saveProgramRule({ ...RULE, exe })).success, false);
  }
  assert.equal((await saveProgramRule({ exe: 'gra.exe' })).success, false);
  assert.equal(sent.length, 0);
});

test('a rule reaches only its program, and removing it restores only what it changed', async () => {
  assert.equal((await saveProgramRule(RULE)).success, true);
  assert.deepEqual(sent, [
    { target: { name: 'GRA.exe', pid: 100 }, rule: { priority: 'high', io: null, gpu: 'high' }, cpus: [0, 2] },
  ]);
  assert.equal(hasActiveRule('GRA.EXE'), true);
  assert.equal(getProgramRules()[0].running, 1);

  sent.length = 0;
  await deleteProgramRule('gra.exe');
  assert.deepEqual(sent, [
    { target: { pid: 100, name: 'gra.exe' }, rule: { priority: 'normal', io: null, gpu: 'normal' }, cpus: [] },
  ]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(sandbox, 'APPDATA', 'FPSMAX', 'program-rules.json'), 'utf-8')), []);
});

test('GPU priority refused at startup is retried on its own', async () => {
  sent.length = 0;
  failures = [['gpu', 'za wcześnie']];
  await saveProgramRule(RULE);
  assert.match(getProgramRules()[0].error ?? '', /priorytet GPU: za wcześnie/);
  failures = [];
  await new Promise((r) => setTimeout(r, 2300));
  assert.deepEqual(sent.at(-1), { target: { name: 'GRA.exe', pid: 100 }, rule: { gpu: 'high' }, cpus: null });
  assert.equal(getProgramRules()[0].error, null);
  const count = sent.length;
  await new Promise((r) => setTimeout(r, 2300));
  assert.equal(sent.length, count);
});

test('presets fit the processor', () => {
  const cpu = (logical: number, core: number, cache = 0, efficiency = 0): LogicalCpu => ({ logical, core, cache, efficiency });
  const show = (all: LogicalCpu[]) => Object.fromEntries(cpuPresets(all).map((p) => [p.label, p.cpus]));
  assert.deepEqual(show([cpu(0, 0, 0), cpu(1, 0, 0), cpu(2, 2, 8), cpu(3, 2, 8)]), {
    Wszystkie: null, 'Tylko CCD/CCX 0': [0, 1], 'Tylko CCD/CCX 1': [2, 3], 'Bez SMT/HT': [0, 2], 'Bez rdzenia 0': [2, 3],
  });
  assert.deepEqual(show([cpu(0, 0, 0, 1), cpu(1, 0, 0, 1), cpu(2, 2)]), {
    Wszystkie: null, 'Tylko rdzenie P': [0, 1], 'Tylko rdzenie E': [2], 'Bez SMT/HT': [0, 2], 'Bez rdzenia 0': [2],
  });
  assert.deepEqual(show([]), { Wszystkie: null });
});
