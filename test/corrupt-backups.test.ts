import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { sandbox } from './stub-electron';
import { getBackups, recordBackup } from '../electron/services/backup-manager';

test('damaged backups.json falls back to the previous copy and is kept aside', async () => {
  const dir = path.join(sandbox, 'APPDATA', 'FPSMAX');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'backups.json'), '[{"id":"bkp-1"');
  fs.writeFileSync(path.join(dir, 'backups.json.bak'), JSON.stringify([{ id: 'bkp-1', type: 'tweak', previousState: {} }]));

  assert.deepEqual((await getBackups()).map((b) => b.id), ['bkp-1']);
  await recordBackup({ type: 'tweak', targetId: 't', label: 't', description: '', previousState: {} });
  assert.ok(fs.readFileSync(path.join(dir, 'backups.json'), 'utf-8').includes('bkp-1'));
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('backups.json.corrupt-')));
});
