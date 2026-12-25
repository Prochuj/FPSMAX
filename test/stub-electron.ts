import fs from 'node:fs';
import path from 'node:path';

if (!process.env.FPSMAX_TEST_DIR) throw new Error('Run through "npm test"');
export const sandbox = fs.mkdtempSync(path.join(process.env.FPSMAX_TEST_DIR, 'box-'));
for (const name of ['APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'TEMP', 'TMP', 'SYSTEMROOT']) {
  const dir = path.join(sandbox, name === 'TMP' ? 'TEMP' : name);
  fs.mkdirSync(dir, { recursive: true });
  process.env[name] = dir;
}

export const app = { getPath: () => path.join(sandbox, 'APPDATA'), on() {}, isPackaged: true };
export const shell = {};
export const nativeImage = {};
export const dialog = {};
export const screen = {};
