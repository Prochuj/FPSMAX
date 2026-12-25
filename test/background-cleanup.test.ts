import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calls, control } from './stub-child-process';
import {
  closeBackgroundProcesses,
  getBackgroundCleanupTargets,
} from '../electron/services/startup-processes';

const SAMPLE_TASKLIST_CSV = [
  '"System Idle Process","0","Services","0","8 K"',
  '"System","4","Services","0","1\u00a0496 K"',
  '"Secure System","236","Services","0","57\u00a0156 K"',
  '"explorer.exe","1200","Console","1","180\u00a0000 K"',
  '"vgc.exe","2100","Services","0","140\u00a0000 K"',
  '"FPSMAX.exe","2200","Console","1","220\u00a0000 K"',
  '"GoogleUpdate.exe","3010","Console","1","12\u00a0500 K"',
  '"CustomAppUpdater.exe","3020","Console","1","8\u00a0000 K"',
  '"chrome.exe","4001","Console","1","150\u00a0000 K"',
  '"chrome.exe","4002","Console","1","210\u00a0000 K"',
  '"notepad.exe","5001","Console","1","15\u00a0000 K"',
].join('\r\n');

test('getBackgroundCleanupTargets classifies updaters and heavy apps while excluding protected processes', async () => {
  control.answer = (cmd) => (cmd.startsWith('tasklist.exe') ? SAMPLE_TASKLIST_CSV : '');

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
  calls.length = 0;
  control.answer = (cmd) => (cmd.startsWith('tasklist.exe') ? SAMPLE_TASKLIST_CSV : '');

  const res = await closeBackgroundProcesses(['GoogleUpdate', 'chrome', 'vgc', 'explorer'], false);

  assert.equal(res.success, true);
  assert.equal(res.closedCount, 3);
  assert.deepEqual(res.closedNames, ['GoogleUpdate', 'chrome']);
  assert.deepEqual(res.skippedProtected, ['vgc', 'explorer']);

  const killCalls = calls.filter((c) => c.startsWith('taskkill.exe'));
  assert.deepEqual(killCalls, [
    'taskkill.exe /F /IM GoogleUpdate.exe',
    'taskkill.exe /F /IM chrome.exe',
  ]);
});
