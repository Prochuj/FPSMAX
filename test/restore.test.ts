import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, test } from 'node:test';
import { sandbox } from './stub-electron';
import { calls, control, registry } from './stub-child-process';
import * as backups from '../electron/services/backup-manager';
import { cleanJunk } from '../electron/services/disk-cleaner';
import { engine } from '../electron/services/engine';
import { initGameBooster } from '../electron/services/game-booster';
import { getQuickBoostState, invalidateTweaksCache, revertQuickBoost, runQuickBoost } from '../electron/services/gaming-tweaks';
import { getStartupItems } from '../electron/services/startup-processes';
import { findMainExe, parseIconRef, scanProgramLeftovers } from '../electron/services/uninstaller';
import { GAMING_TWEAKS, MANAGED_SERVICES_CATALOG, TELEMETRY_TASKS_CATALOG } from '../src/shared/tweaks-catalog';
import type { BackupEntry } from '../src/shared/types';

const data = path.join(sandbox, 'APPDATA', 'FPSMAX');

beforeEach(() => {
  assert.ok(os.tmpdir().startsWith(sandbox), 'tests must not see the real temp folder');
  calls.length = 0;
  control.answer = () => '';
});

async function restore(entry: Omit<BackupEntry, 'id' | 'timestamp' | 'label' | 'description'>) {
  const { id } = await backups.recordBackup({ ...entry, label: entry.targetId, description: '' });
  const before = (await backups.getBackups()).length;
  calls.length = 0;
  const res = await backups.restoreBackup(id);
  const all = await backups.getBackups();
  assert.equal(all.length, before, 'restoring must not record new backups');
  return { res, marked: Boolean(all.find((b) => b.id === id)?.restored) };
}

function fakeEngine(answer: (cmd: string) => unknown) {
  const sent: Record<string, unknown>[] = [];
  engine.call = async <T>(cmd: string, args = {}) => {
    sent.push({ cmd, ...args });
    return answer(cmd) as T;
  };
  return sent;
}

const ran = (pattern: RegExp) => calls.some((c) => pattern.test(c));
const task = TELEMETRY_TASKS_CATALOG[0].path;
const taskName = new RegExp(`Enable-ScheduledTask[^\\n]*${task.split('\\').pop()!.replace(/[^\w ]/g, '.')}`);
const service = MANAGED_SERVICES_CATALOG[0].name;

test('network tweak is undone', async () => {
  const { res, marked } = await restore({ type: 'network', targetId: 'disable-nagle', previousState: { id: 'disable-nagle', enabled: false } });
  assert.ok(res.success && marked, res.message);
  assert.ok(ran(/Remove-ItemProperty[^\n]*TCPNoDelay/));
});

test('hosts blocker is undone and own entries stay', async () => {
  const hosts = path.join(sandbox, 'SYSTEMROOT', 'System32', 'drivers', 'etc', 'hosts');
  fs.mkdirSync(path.dirname(hosts), { recursive: true });
  fs.writeFileSync(hosts, '127.0.0.1 moje\r\n');
  const { setHostsBlocker } = await import('../electron/services/network-optimizer');
  await setHostsBlocker(true);
  assert.match(fs.readFileSync(hosts, 'utf-8'), /0\.0\.0\.0 /);
  const entry = (await backups.getBackups()).find((b) => b.targetId === 'hosts-telemetry-blocker')!;
  assert.ok((await backups.restoreBackup(entry.id)).success);
  assert.equal(fs.readFileSync(hosts, 'utf-8').trim(), '127.0.0.1 moje');
});

test('unreadable hosts file is never overwritten', async () => {
  const hosts = path.join(sandbox, 'SYSTEMROOT', 'System32', 'drivers', 'etc', 'hosts');
  fs.rmSync(hosts, { force: true });
  fs.mkdirSync(hosts, { recursive: true }); // reading a directory fails with EISDIR
  const { setHostsBlocker } = await import('../electron/services/network-optimizer');
  assert.equal((await setHostsBlocker(true)).success, false);
});

test('service start type is undone', async () => {
  const { res, marked } = await restore({ type: 'service', targetId: service, previousState: { name: service, startType: 'Automatic', wasRunning: true } });
  assert.ok(res.success && marked, res.message);
  assert.ok(ran(/Set-Service[^\n]*Automatic/) && ran(/sc\.exe start/));
});

test('telemetry tasks are undone, single and batch', async () => {
  const one = await restore({ type: 'startup', targetId: `telemetry-task:${task}`, previousState: { taskPath: task, enabled: true } });
  assert.ok(one.res.success && one.marked && ran(taskName), one.res.message);
  const all = await restore({ type: 'startup', targetId: 'telemetry-tasks:all', previousState: { tasks: [{ path: task, enabled: true }] } });
  assert.ok(all.res.success && all.marked && ran(taskName), all.res.message);
});

test('startup item that no longer exists is reported, not faked', async () => {
  await getStartupItems();
  const { res, marked } = await restore({ type: 'startup', targetId: 'gone', previousState: { id: 'gone', enabled: true } });
  assert.equal(res.success, false);
  assert.equal(marked, false);
});

test('hibernation is undone', async () => {
  const { res, marked } = await restore({ type: 'tweak', targetId: 'disable-hibernation', previousState: { enabled: true } });
  assert.ok(res.success && marked && ran(/powercfg\.exe \/hibernate on/), res.message);
});

test('game config is undone', async () => {
  const exePath = 'C:\\g\\g.exe';
  fs.mkdirSync(path.join(data, 'game-backups'), { recursive: true });
  fs.writeFileSync(
    path.join(data, 'game-backups', 'g1.json'),
    JSON.stringify({ gameId: 'g1', name: 'G', exeName: 'g.exe', exePath, previousAppCompatLayer: null, previousIfeoCpuPriority: null, qosRuleName: null, previousState: null })
  );
  const layer = `HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\AppCompatFlags\\Layers|${exePath}`;
  registry.set(layer, { type: 'REG_SZ', value: '~ HIGHDPIAWARE' });
  const { res, marked } = await restore({ type: 'game-config', targetId: 'g1', previousState: {} });
  assert.ok(res.success && marked, res.message);
  assert.equal(registry.has(layer), false);
});

test('unknown entry and failing command are not marked restored', async () => {
  const unknown = await restore({ type: 'network', targetId: 'x', previousState: {} });
  assert.deepEqual([unknown.res.success, unknown.marked], [false, false]);
  control.answer = (cmd) => {
    if (cmd.startsWith('netsh')) throw new Error('boom');
    return '';
  };
  const failing = await restore({ type: 'network', targetId: 'enable-rss', previousState: { enabled: false } });
  assert.deepEqual([failing.res.success, failing.marked], [false, false]);
});

test('boosting twice still reverts to the original state', async () => {
  registry.clear();
  registry.set('HKCU\\Control Panel\\Mouse|MouseSpeed', { type: 'REG_SZ', value: '1' });
  const original = new Map(registry);
  let boosted = false;
  control.answer = (cmd) =>
    cmd.includes("'win11-classic-context-menu' =")
      ? JSON.stringify(Object.fromEntries(GAMING_TWEAKS.map((t) => [t.id, boosted])))
      : cmd.includes('/getactivescheme')
        ? '381b4222-f694-41f0-9685-ff5bb260df2e'
        : '';

  invalidateTweaksCache();
  await runQuickBoost();
  assert.equal(registry.get('HKCU\\Control Panel\\Mouse|MouseSpeed')?.value, '0');
  boosted = true;
  invalidateTweaksCache();
  await runQuickBoost();

  const res = await revertQuickBoost();
  assert.ok(res.success, res.message);
  assert.deepEqual(registry, original);
  assert.equal((await getQuickBoostState()).active, false);
});

test('boost does not wait for a slow TEMP cleanup', async () => {
  const { readdir } = fs.promises;
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  let walked = false;
  fs.promises.readdir = (async (...args: Parameters<typeof readdir>) => {
    walked = true;
    await gate;
    return readdir(...args);
  }) as typeof readdir;
  try {
    const res = await Promise.race([runQuickBoost(), new Promise<null>((r) => setTimeout(r, 5000, null))]);
    assert.ok(walked, 'cleanup was started');
    assert.ok(res, 'boost is stuck behind the cleanup');
    assert.match(res.summary, /w tle/);
    assert.ok((await getQuickBoostState()).active);
  } finally {
    release();
    fs.promises.readdir = readdir;
    await revertQuickBoost();
  }
});

test('backup is on disk before the system is touched', async () => {
  const { id } = await backups.recordBackup({ type: 'tweak', targetId: 't', label: 't', description: '', previousState: {} });
  assert.ok(fs.readFileSync(path.join(data, 'backups.json'), 'utf-8').includes(id));
});

test('processes frozen by a crash are handed to the engine by name and PID', async () => {
  const file = path.join(data, 'suspended-pids.json');
  const frozen = [{ pid: 111, name: 'chrome.exe' }, { pid: 222, name: 'chrome.exe' }];
  fs.writeFileSync(file, JSON.stringify(frozen));
  const sent = fakeEngine(() => ({ resumed: [frozen[0]], failed: [] }));
  await initGameBooster();
  assert.deepEqual(sent, [{ cmd: 'resume', targets: frozen }]);
  assert.equal(fs.existsSync(file), false);
});

test('record of frozen processes survives a failed resume', async () => {
  const file = path.join(data, 'suspended-pids.json');
  const frozen = [{ pid: 111, name: 'chrome.exe' }];
  for (const answer of [() => ({ resumed: [], failed: frozen }), () => { throw new Error('engine gone'); }]) {
    fs.writeFileSync(file, JSON.stringify(frozen));
    fakeEngine(answer);
    await initGameBooster();
    assert.ok(fs.existsSync(file));
  }
});

test('temp cleaning keeps fresh files and the running app, removes old ones', async () => {
  const dir = os.tmpdir();
  const ownDir = path.join(dir, path.basename(path.dirname(process.execPath)));
  fs.mkdirSync(ownDir);
  fs.writeFileSync(path.join(ownDir, 'app.dll'), 'x');
  fs.writeFileSync(path.join(dir, 'a.tmp'), 'x');
  await cleanJunk(['user-temp']);
  assert.ok(fs.existsSync(path.join(dir, 'a.tmp')), 'fresh file');

  const now = Date.now;
  Date.now = () => now() + 48 * 3600 * 1000;
  try {
    await cleanJunk(['user-temp']);
  } finally {
    Date.now = now;
  }
  assert.equal(fs.existsSync(path.join(dir, 'a.tmp')), false, 'old file');
  assert.ok(fs.existsSync(path.join(ownDir, 'app.dll')), 'running app');
});

test('leftovers match the whole program name only', async () => {
  for (const name of ['VLC media player', 'Spotify Player', 'Media Creator']) {
    fs.mkdirSync(path.join(sandbox, 'LOCALAPPDATA', name));
  }
  const found = (await scanProgramLeftovers('VLC media player')).map((l) => path.basename(l.path));
  assert.deepEqual(found, ['VLC media player']);
});

test('icon references from the registry are understood', () => {
  assert.deepEqual(parseIconRef('"C:\\A, B\\a.exe",-101'), ['C:\\A, B\\a.exe', -101]);
  assert.deepEqual(parseIconRef('C:\\A\\a.ico'), ['C:\\A\\a.ico', 0]);
  assert.deepEqual(parseIconRef(''), ['', 0]);
});

test('icon fallback picks the exe named like the program, not its uninstaller', () => {
  const installLocation = path.join(sandbox, 'LOCALAPPDATA', 'Foo');
  fs.mkdirSync(installLocation);
  for (const f of ['unins000.exe', 'crashpad.exe', 'FooPlayer.exe', 'tool.exe', 'foo.dll']) fs.writeFileSync(path.join(installLocation, f), '');
  assert.equal(findMainExe({ name: 'Foo Player 3.1', installLocation }), path.join(installLocation, 'FooPlayer.exe'));
  assert.equal(findMainExe({ name: 'Other', installLocation }), '');
  fs.rmSync(path.join(installLocation, 'tool.exe'));
  assert.equal(findMainExe({ name: 'Other', installLocation }), path.join(installLocation, 'FooPlayer.exe'), 'the only one left');
  assert.equal(findMainExe({ name: 'Foo Player', installLocation: '' }), '');
});

test('memory compression state is read from the field Windows really uses', async () => {
  const { getTweaks } = await import('../electron/services/gaming-tweaks');
  const real = engine.call;
  for (const on of [true, false]) {
    fakeEngine((cmd) => {
      if (cmd === 'reg') return Array(60).fill(null);
      if (cmd === 'wmi_call') return { cmdletOutput: { MemoryCompression: on }, ReturnValue: 0 };
      return cmd === 'wmi' ? [] : {};
    });
    invalidateTweaksCache();
    const tweak = (await getTweaks()).find((t) => t.id === 'disable-ram-compression');
    assert.equal(tweak?.enabled, !on);
  }
  engine.call = real;
  invalidateTweaksCache();
});
