// Bundles the real services against stubs: nothing here can reach the registry, processes or user files.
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
  alias: {
    electron: path.join(here, 'stub-electron.ts'),
    'node:child_process': path.join(here, 'stub-child-process.ts'),
  },
  logLevel: 'error',
});
const run = spawnSync(process.execPath, ['--test', ...files.map((f) => path.join(out, f.replace('.ts', '.cjs')))], {
  stdio: 'inherit',
  env: { ...process.env, FPSMAX_TEST_DIR: out },
});
fs.rmSync(out, { recursive: true, force: true });
process.exit(run.status ?? 1);
