import assert from 'node:assert/strict';
import { test } from 'node:test';
import './stub-electron';
import { calls, control } from './stub-child-process';
import { joinArgs, launchAsUser, setAutostart } from '../electron/services/user-shell';

test('games start through the desktop shell and cannot inject a command', async () => {
  calls.length = 0;
  await launchAsUser("C:\\Gry\\Tom's $(calc)\\g.exe", joinArgs(['-dir', 'a b']));
  assert.match(calls[0], /ShellExecute\('C:\\Gry\\Tom''s \$\(calc\)\\g\.exe', '-dir "a b"'/);
});

test('autostart is an elevated task, and turning it off removes it', async () => {
  calls.length = 0;
  await setAutostart(true, 'C:\\F\\FPSMAX.exe', '--hidden');
  assert.match(calls[0], /RunLevel Highest/);
  await setAutostart(false, 'C:\\F\\FPSMAX.exe', '');
  assert.match(calls.at(-1)!, /Unregister-ScheduledTask/);

  control.answer = () => {
    throw new Error('no such task');
  };
  await setAutostart(false, 'C:\\F\\FPSMAX.exe', ''); // nothing to remove is fine
});
