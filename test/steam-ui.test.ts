import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { engine, type ProcRef } from '../electron/services/engine';
import {
  emergencyRevertAutoBoost,
  getAutoBoostStatus,
  isSteamUiPaused,
  testAutoBoost,
  setSteamUiPaused,
  updateAutoBoostConfig,
} from '../electron/services/game-booster';

const steam = { name: 'steam.exe', pid: 100 };
const chrome = { name: 'chrome.exe', pid: 200 };
const RUNNING = [steam, chrome, { name: 'cs2.exe', pid: 300 }];

let sent: { cmd: string; args: Record<string, unknown> }[] = [];
let refuse = false;
const commands = (name: string) => sent.filter((c) => c.cmd === name).map((c) => c.args);

beforeEach(async () => {
  refuse = false;
  engine.call = async <T>(cmd: string, args: Record<string, unknown> = {}) => {
    sent.push({ cmd, args });
    if (cmd === 'pause_steam' && refuse) throw new Error('refused');
    const answers: Record<string, unknown> = {
      processes: RUNNING,
      suspend: args.targets,
      resume: { resumed: args.targets as ProcRef[], failed: [] },
      tune: { priority: true, cores: null },
      timer: 0.5,
      trim: 0,
    };
    return (answers[cmd] ?? null) as T;
  };
  await emergencyRevertAutoBoost();
  await updateAutoBoostConfig({ pauseSteamUi: true, suspendBackgroundProcesses: true });
  sent = [];
});

test('a game pauses Steam once and the revert resumes it with the other programs', async () => {
  await testAutoBoost('cs2.exe');
  await testAutoBoost('cs2.exe');
  assert.deepEqual(commands('pause_steam'), [{ target: steam }]);
  assert.deepEqual(commands('suspend'), [{ targets: [chrome] }]);
  await emergencyRevertAutoBoost();
  assert.deepEqual(commands('resume'), [{ targets: [chrome, steam] }]);
  assert.equal(isSteamUiPaused(), false);
});

test('Steam stays untouched unless the option is on', async () => {
  await updateAutoBoostConfig({ pauseSteamUi: false });
  await testAutoBoost('cs2.exe');
  assert.deepEqual(commands('pause_steam'), []);
});

test('the manual switch restores only Steam during a game', async () => {
  await testAutoBoost('cs2.exe');
  await setSteamUiPaused(false);
  assert.deepEqual(commands('resume'), [{ targets: [steam] }]);
  assert.deepEqual((await getAutoBoostStatus()).suspendedPids, [chrome.pid]);
});

test('a refused pause is not recorded', async () => {
  refuse = true;
  assert.equal((await setSteamUiPaused(true)).success, false);
  assert.deepEqual((await getAutoBoostStatus()).suspendedPids, []);
});

test('Steam paused by hand survives turning Auto-Boost off', async () => {
  await updateAutoBoostConfig({ pauseSteamUi: false, enabled: true });
  await setSteamUiPaused(true);
  await testAutoBoost('cs2.exe');
  await updateAutoBoostConfig({ enabled: false });
  assert.deepEqual(commands('resume'), [{ targets: [chrome] }]);
  assert.equal((await getAutoBoostStatus()).steamUiPaused, true);
});

test('the automatic option works without Auto-Boost and restores Steam after the game', async (t) => {
  await emergencyRevertAutoBoost();
  sent = [];
  const realRunning = RUNNING.splice(0);
  RUNNING.push(steam, chrome, { name: 'cs2.exe', pid: 2 ** 30 });
  t.after(() => RUNNING.splice(0, RUNNING.length, ...realRunning));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const poll = async () => {
    t.mock.timers.tick(5000);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };

  await updateAutoBoostConfig({ pauseSteamUi: true, delaySeconds: 0 });
  await poll();
  assert.deepEqual(commands('pause_steam'), [{ target: steam }]);
  assert.deepEqual([...commands('tune'), ...commands('suspend')], []);

  RUNNING.pop(); // the game closes
  await poll();
  assert.deepEqual(commands('resume'), [{ targets: [steam] }]);
  assert.equal(isSteamUiPaused(), false);
});
