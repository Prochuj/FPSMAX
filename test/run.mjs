// Tests of the logic shared by the pages; the services have theirs in src-tauri.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSync } from 'esbuild';

const here = import.meta.dirname;
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'fpsmax-test-'));
const files = fs.readdirSync(here).filter((f) => f.endsWith('.test.ts'));
buildSync({
  entryPoints: files.map((f) => path.join(here, f)),
  outdir: out,
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  logLevel: 'error',
});
const run = spawnSync(process.execPath, ['--test', ...files.map((f) => path.join(out, f.replace('.ts', '.cjs')))], { stdio: 'inherit' });
fs.rmSync(out, { recursive: true, force: true });
process.exit(run.status ?? 1);
