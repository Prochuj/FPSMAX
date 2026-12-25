'use strict';

const fs = require('node:fs');
const path = require('node:path');

const KEEP_LOCALES = new Set(['pl.pak', 'en-US.pak']);
const SAFE_REMOVE_FILES = ['LICENSES.chromium.html'];

/**
 * Electron Builder afterPack hook.
 * Safely strips unused Chromium locales and non-essential license bloat without
 * touching any Electron/Chromium runtime DLLs, ICU data, V8 snapshots, or core paks.
 */
async function afterPack(context) {
  const { appOutDir } = context;
  let removedCount = 0;
  let removedBytes = 0;

  const removeFileIfExists = (filePath) => {
    try {
      const stat = fs.statSync(filePath);
      if (stat.isFile()) {
        fs.unlinkSync(filePath);
        removedCount += 1;
        removedBytes += stat.size;
      }
    } catch {
      // File already absent or handled earlier
    }
  };

  // 1. Defensive locale pruning (paired with electronLanguages in electron-builder.yml)
  const localesDir = path.join(appOutDir, 'locales');
  if (fs.existsSync(localesDir)) {
    for (const entry of fs.readdirSync(localesDir)) {
      if (!KEEP_LOCALES.has(entry)) {
        removeFileIfExists(path.join(localesDir, entry));
      }
    }
  }

  // 2. Remove non-essential multi-megabyte Chromium license dump (keep LICENSE.electron.txt)
  for (const relFile of SAFE_REMOVE_FILES) {
    removeFileIfExists(path.join(appOutDir, relFile));
  }

  // 3. Icon and name inside FPSMAX.exe: signAndEditExecutable is off because its tooling
  // needs symlink rights, and without this shortcuts would show the Electron logo.
  const { NtExecutable, NtExecutableResource, Data, Resource } = require('resedit'); // ships with electron-builder
  const { appInfo } = context.packager;
  const exePath = path.join(appOutDir, `${appInfo.productFilename}.exe`);
  const exe = NtExecutable.from(fs.readFileSync(exePath));
  const res = NtExecutableResource.from(exe);
  const ico = Data.IconFile.from(fs.readFileSync(path.join(__dirname, '..', 'assets', 'icon.ico')));
  const group = Resource.IconGroupEntry.fromEntries(res.entries)[0];
  Resource.IconGroupEntry.replaceIconsForResource(res.entries, group.id, group.lang, ico.icons.map((i) => i.data));
  const info = Resource.VersionInfo.fromEntries(res.entries)[0];
  const lang = info.getAvailableLanguages()[0];
  info.setStringValues(lang, {
    ProductName: appInfo.productName,
    FileDescription: appInfo.productName,
    CompanyName: appInfo.productName,
    InternalName: appInfo.productName,
    OriginalFilename: path.basename(exePath),
    LegalCopyright: '',
    ProductVersion: appInfo.version,
    FileVersion: appInfo.version,
  });
  const [major, minor, patch] = appInfo.version.split('.').map(Number);
  info.setFileVersion(major, minor, patch, 0, lang.lang);
  info.setProductVersion(major, minor, patch, 0, lang.lang);
  info.outputToResourceEntries(res.entries);

  const manifest = res.entries.find((e) => e.type === 24);
  const xml = Buffer.from(manifest.bin).toString('utf8');
  if (!xml.includes('level="asInvoker"')) throw new Error('Unexpected Electron manifest');
  manifest.bin = Buffer.from(xml.replace('level="asInvoker"', 'level="requireAdministrator"'));

  res.outputResource(exe);
  const bytes = Buffer.from(exe.generate());
  // Fuses: without this, a user-level environment variable could turn the elevated exe into plain Node
  const wire = bytes.indexOf('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX') + 34; // sentinel, version byte, length byte
  if (wire < 34 || bytes[wire - 2] !== 1) throw new Error('Unexpected Electron fuse layout');
  for (const fuse of [0, 2, 3]) bytes[wire + fuse] = 0x30; // RunAsNode, NODE_OPTIONS, --inspect
  fs.writeFileSync(exePath, bytes);

  const savedMb = (removedBytes / (1024 * 1024)).toFixed(2);
  console.log(
    `[afterPack] Trimmed ${removedCount} non-essential file(s), saved ${savedMb} MB unpacked in ${appOutDir}`
  );
}

module.exports = afterPack;
module.exports.default = afterPack;
