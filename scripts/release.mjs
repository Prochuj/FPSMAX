// Collects what a GitHub release needs: the installer under its fixed name and latest.yml, which the
// updater of this version and electron-updater in the older ones both read.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const out = path.join(root, 'release', version);
const installer = fs.readFileSync(path.join(root, `src-tauri/target/release/bundle/nsis/FPSMAX_${version}_x64-setup.exe`));
const sha512 = createHash('sha512').update(installer).digest('base64');

fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'FPSMAX-Setup.exe'), installer);
fs.writeFileSync(
  path.join(out, 'latest.yml'),
  `version: ${version}
files:
  - url: FPSMAX-Setup.exe
    sha512: ${sha512}
    size: ${installer.length}
    isAdminRightsRequired: true
path: FPSMAX-Setup.exe
sha512: ${sha512}
releaseDate: '${new Date().toISOString()}'
`
);
console.log(`${out}: FPSMAX-Setup.exe, ${(installer.length / 1048576).toFixed(1)} MB`);
