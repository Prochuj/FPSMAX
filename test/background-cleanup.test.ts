import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { engine, type ProcRef } from '../electron/services/engine';
import {
  closeBackgroundProcesses,
  getBackgroundCleanupTargets,
  killProcess,
  suspendProcess,
} from '../electron/services/startup-processes';

const RUNNING = (
  [
    ['System', 4, 1_496],
    ['Secure System', 236, 57_156],
    ['explorer.exe', 1200, 180_000],
    ['vgc.exe', 2100, 140_000],
    ['FPSMAX.exe', 2200, 220_000],
    ['GoogleUpdate.exe', 3010, 12_500],
    ['CustomAppUpdater.exe', 3020, 8_000],
    ['chrome.exe', 4001, 150_000],
    ['chrome.exe', 4002, 210_000],
    ['notepad.exe', 5001, 15_000],
  ] as const
).map(([name, pid, kb]) => ({ name, pid, memoryBytes: kb * 1024 }));

/** Like the real engine: only touches a process whose full image name matches. */
let sent: { cmd: string; targets: ProcRef[] }[] = [];
beforeEach(() => {
  sent = [];
  engine.call = async <T>(cmd: string, args: Record<string, unknown> = {}) => {
    if (cmd === 'process_details') return RUNNING as T;
    if (cmd === 'processes') return RUNNING.map(({ name, pid }) => ({ name, pid })) as T;
    const targets = (args.targets as ProcRef[]).filter((t) =>
      RUNNING.some((p) => p.pid === t.pid && p.name === t.name)
    );
    sent.push({ cmd, targets });
    return (cmd === 'kill' ? { killed: targets, failed: [] } : targets) as T;
  };
});

test('getBackgroundCleanupTargets classifies updaters and heavy apps while excluding protected processes', async () => {
  const targets = await getBackgroundCleanupTargets();
  const names = targets.map((t) => t.name.toLowerCase());

  assert.deepEqual(names, ['googleupdate', 'customappupdater', 'chrome']);
  assert.equal(targets[0].category, 'updater');
  assert.equal(targets[0].recommended, true);
  assert.equal(targets[1].category, 'updater');
  assert.equal(targets[1].recommended, true);
  assert.equal(targets[2].category, 'heavy');
  assert.equal(targets[2].recommended, false);
  assert.equal(targets[2].instanceCount, 2);
  assert.equal(targets[2].memoryBytes, (150_000 + 210_000) * 1024);
});

test('closeBackgroundProcesses kills selected apps and refuses protected Windows or anti-cheat processes', async () => {
  const res = await closeBackgroundProcesses(['GoogleUpdate', 'chrome', 'vgc', 'explorer'], false);

  assert.equal(res.success, true);
  assert.equal(res.closedCount, 3);
  assert.deepEqual(res.closedNames, ['GoogleUpdate', 'chrome']);
  assert.deepEqual(res.skippedProtected, ['vgc', 'explorer']);

  assert.equal(res.estimatedFreedBytes, (12_500 + 150_000 + 210_000) * 1024);
  assert.deepEqual(
    sent.flatMap((c) => c.targets.map((t) => t.pid)),
    [3010, 4001, 4002]
  );
});

test('suspend and kill send the full image name, and never touch protected processes', async () => {
  assert.equal((await suspendProcess(4001)).success, true);
  assert.equal((await killProcess(4001)).success, true);
  assert.deepEqual(sent.map((c) => c.targets), [
    [{ name: 'chrome.exe', pid: 4001 }],
    [{ name: 'chrome.exe', pid: 4001 }],
  ]);
  assert.equal((await suspendProcess(2100)).success, false);
  assert.equal((await killProcess(1200)).success, false);
  assert.equal((await killProcess(9999)).success, false);
  assert.equal(sent.length, 2);
});
