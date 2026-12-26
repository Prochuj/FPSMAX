import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupPrograms, liveRates } from '../src/shared/live-stats';
import type { LiveCounters, ProcessInfo } from '../src/shared/types';

const counters = (at: number, n: Partial<LiveCounters>): LiveCounters => ({ at, cpus: [], net: [], disks: [], ...n });

test('speeds compare only devices seen in both readings', () => {
  const before = counters(1000, {
    cpus: [{ idle: 0, total: 0 }],
    net: [{ id: 1, received: 1000, sent: 500 }, { id: 2, received: 9000, sent: 0 }],
    disks: [{ id: 0, read: 0, written: 0, idleTime: 0, queryTime: 0 }],
  });
  const now = counters(3000, {
    cpus: [{ idle: 25, total: 100 }],
    // 2 was reset, 3 has just been plugged in
    net: [{ id: 1, received: 5000, sent: 1500 }, { id: 2, received: 10, sent: 0 }, { id: 3, received: 1e9, sent: 1e9 }],
    disks: [{ id: 0, read: 400, written: 200, idleTime: 60, queryTime: 100 }],
  });
  assert.deepEqual(liveRates(before, now), {
    cores: [75], received: 2000, sent: 500, read: 200, written: 100, diskBusy: 40,
  });
});

test('processes of one program are added up and Windows itself cannot be closed', () => {
  const p = (name: string, extra: Partial<ProcessInfo>): ProcessInfo => ({
    pid: 1, name, title: '', cpuPercent: 1, memoryBytes: 10, ioBytesPerSec: 5, priority: 'Normal',
    isSystem: false, canKill: true, path: `C:\\Apps\\${name}.exe`, ...extra,
  });
  const all = groupPrograms([
    p('chrome', {}),
    p('Chrome', { title: 'Karta' }),
    p('updater', {}),
    p('WmiPrvSE', { path: 'C:\\Windows\\System32\\wbem\\WmiPrvSE.exe' }),
    p('service', { path: undefined }),
    p('vgtray', { isSystem: true, canKill: false }),
  ]);
  assert.deepEqual(
    all.map((g) => [g.name, g.kind, g.count, g.memoryBytes, g.canClose]),
    [
      ['chrome', 'window', 2, 20, true],
      ['updater', 'background', 1, 10, true],
      ['WmiPrvSE', 'system', 1, 10, false],
      ['service', 'system', 1, 10, false],
      ['vgtray', 'system', 1, 10, false],
    ]
  );
});
