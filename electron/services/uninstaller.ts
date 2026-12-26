import { nativeImage, shell } from 'electron';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ActionResult,
  InstalledProgram,
  ProgramLeftover,
} from '../../src/shared/types';
import { addActionLog } from './backup-manager';
import { engine } from './engine';
import { readKeys, type RegValue } from './native';

const execFileAsync = promisify(execFile);

const PROGRAMS_CACHE_TTL_MS = 30_000;
let cachedPrograms: InstalledProgram[] = [];
let cachedProgramsAt = 0;
let programsInFlight: Promise<InstalledProgram[]> | null = null;

async function runPowerShell(script: string, timeoutMs = 15000): Promise<{
  ok: boolean;
  stdout: string;
  stderr: string;
}> {
  const fullScript = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    "$ProgressPreference = 'SilentlyContinue'",
    script,
  ].join('\n');

  const encoded = Buffer.from(fullScript, 'utf16le').toString('base64');
  try {
    const { stdout, stderr } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
      }
    );
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: (e.stdout ?? '').trim(),
      stderr: (e.stderr ?? e.message ?? 'PowerShell error').trim(),
    };
  }
}

function formatInstallDate(raw: string): string {
  const cleaned = raw.trim();
  if (/^\d{8}$/.test(cleaned)) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4, 6)}-${cleaned.slice(6, 8)}`;
  }
  return cleaned;
}

export async function getInstalledPrograms(): Promise<InstalledProgram[]> {
  if (cachedPrograms.length > 0 && Date.now() - cachedProgramsAt < PROGRAMS_CACHE_TTL_MS) {
    return cachedPrograms.map((p) => ({ ...p }));
  }
  if (programsInFlight) {
    const res = await programsInFlight;
    return res.map((p) => ({ ...p }));
  }

  programsInFlight = fetchInstalledProgramsInternal().finally(() => {
    programsInFlight = null;
  });

  const list = await programsInFlight;
  return list.map((p) => ({ ...p }));
}

/** Registry form: "C:\\App\\app.exe",-101 */
export function parseIconRef(ref: string): [path: string, index: number] {
  const [, file, index] = /^(.*?)(?:,\s*(-?\d+))?\s*$/.exec(ref)!;
  return [file.replace(/"/g, '').trim(), Number(index ?? 0)];
}

/** For programs that register no icon: the exe in their folder that is named like them, or the only one there. */
export function findMainExe({ name, installLocation }: Pick<InstalledProgram, 'name' | 'installLocation'>): string {
  const plain = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const wanted = plain(name);
  const dir = installLocation.replace(/"/g, '');
  if (!path.isAbsolute(dir)) return '';
  try {
    const exes = fs
      .readdirSync(dir)
      .filter((f) => /\.exe$/i.test(f) && !/unins|setup|crash|redist|helper|update/i.test(f))
      .map((f) => ({ f, base: plain(f.slice(0, -4)) }));
    const named = exes
      .filter(({ base }) => base.length > 2 && (wanted.includes(base) || base.includes(wanted)))
      .sort((x, y) => y.base.length - x.base.length)[0];
    const match = named ?? (exes.length === 1 ? exes[0] : undefined);
    return match ? path.join(dir, match.f) : '';
  } catch {
    return '';
  }
}

const ICON_SIZE = 48;

async function readIcons(files: [path: string, index: number][]): Promise<(string | undefined)[]> {
  const icons = await engine.call<(string | null)[]>('icons', { files }).catch(() => []);
  return files.map((_, i) => {
    const hex = icons[i];
    if (!hex) return undefined;
    return nativeImage
      .createFromBitmap(Buffer.from(hex, 'hex'), { width: ICON_SIZE, height: ICON_SIZE })
      .toDataURL();
  });
}

const UNINSTALL_ROOTS: [source: InstalledProgram['source'], key: string][] = [
  ['registry-64', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall'],
  ['registry-32', 'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'],
  ['registry-user', 'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall'],
];

const regText = (value: RegValue | undefined): string => String(value ?? '').trim();

/** Windows Installer keeps the icon under the product code with its digits reordered. */
function installerIconKeys(productCode: string): string[] {
  if (!/^\{[0-9A-F-]{36}\}$/i.test(productCode)) return [];
  const hex = productCode.replace(/[{}-]/g, '');
  const order = [7, 6, 5, 4, 3, 2, 1, 0, 11, 10, 9, 8, 15, 14, 13, 12];
  for (let i = 16; i < 32; i += 2) order.push(i + 1, i);
  const packed = order.map((i) => hex[i]).join('');
  return ['HKLM\\SOFTWARE\\Classes', 'HKCU\\SOFTWARE\\Microsoft'].map(
    (root) => `${root}\\Installer\\Products\\${packed}`
  );
}

async function fetchInstalledProgramsInternal(): Promise<InstalledProgram[]> {
  try {
    const roots = await readKeys(UNINSTALL_ROOTS.map(([, key]) => ({ key, children: true })));
    const dedup = new Map<string, InstalledProgram>();
    const iconPaths = new Map<InstalledProgram, string>();
    const iconKeys = new Map<InstalledProgram, string[]>();

    for (const [i, [source]] of UNINSTALL_ROOTS.entries()) {
      for (const [subkey, v] of Object.entries(roots[i]?.children ?? {})) {
        const name = regText(v.displayname);
        const uninstallString = regText(v.uninstallstring);
        const quietUninstallString = regText(v.quietuninstallstring) || undefined;
        if (!name || regText(v.systemcomponent) === '1' || regText(v.parentkeyname)) continue;
        if (!uninstallString && !quietUninstallString) continue;

        const version = regText(v.displayversion);
        const program: InstalledProgram = {
          id: `${source}:${subkey}`,
          name,
          publisher: regText(v.publisher) || 'Nieznany wydawca',
          version,
          installDate: formatInstallDate(regText(v.installdate)),
          estimatedSizeKb: Math.max(0, Number(v.estimatedsize) || 0),
          installLocation: regText(v.installlocation),
          uninstallString,
          quietUninstallString,
          source,
        };

        // Installers often store %variables% as plain REG_SZ, which the registry does not expand
        const icon = regText(v.displayicon).replace(/%([^%]+)%/g, (raw, env) => process.env[env] ?? raw);
        iconPaths.set(program, icon);
        if (!icon) iconKeys.set(program, installerIconKeys(subkey));

        const dedupKey = `${name.toLowerCase()}::${version.toLowerCase()}`;
        const existing = dedup.get(dedupKey);
        if (
          !existing ||
          (program.estimatedSizeKb > existing.estimatedSizeKb && program.uninstallString)
        ) {
          dedup.set(dedupKey, program);
        }
      }
    }

    const products = await readKeys([...iconKeys.values()].flat());
    let next = 0;
    for (const [program, keys] of iconKeys) {
      const found = products.slice(next, (next += keys.length)).map((p) => regText(p?.values.producticon));
      iconPaths.set(program, found.find(Boolean) ?? '');
    }

    cachedPrograms = Array.from(dedup.values()).sort((a, b) =>
      a.name.localeCompare(b.name, 'pl', { sensitivity: 'base' })
    );
    const registered = await readIcons(cachedPrograms.map((p) => parseIconRef(iconPaths.get(p) ?? '')));
    const missing = cachedPrograms.filter((_, i) => !registered[i]);
    const found = await readIcons(missing.map((p) => [findMainExe(p), 0]));
    cachedPrograms.forEach((p, i) => {
      p.icon = registered[i] ?? found[missing.indexOf(p)];
    });
    cachedProgramsAt = Date.now();
    return cachedPrograms;
  } catch {
    return [];
  }
}

function parseCommandLine(cmd: string): { file: string; args: string[] } | null {
  const trimmed = cmd.trim();
  if (!trimmed) return null;

  // Handle MSI uninstall strings cleanly (convert /I to /X so it actually uninstalls)
  if (/^msiexec(\.exe)?\b/i.test(trimmed)) {
    const fixed = trimmed.replace(/\s+\/I(?=\s*\{)/i, ' /X');
    const tokens = fixed.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
    const first = tokens[0];
    if (!first) return null;
    return {
      file: first.replace(/^"|"$/g, ''),
      args: tokens.slice(1).map((t) => t.replace(/^"|"$/g, '')),
    };
  }

  // Quoted executable path at start: "C:\Path With Spaces\unins000.exe" /arg1 /arg2
  if (trimmed.startsWith('"')) {
    const closeIdx = trimmed.indexOf('"', 1);
    if (closeIdx > 1) {
      const file = trimmed.slice(1, closeIdx);
      const rest = trimmed.slice(closeIdx + 1).trim();
      const args = rest ? (rest.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []) : [];
      return { file, args: args.map((a) => a.replace(/^"|"$/g, '')) };
    }
  }

  // Unquoted path that may contain spaces up to .exe/.bat/.cmd/.msi
  const exeMatch = trimmed.match(/^(.+?\.(?:exe|bat|cmd|msi))(?:\s+(.*))?$/i);
  if (exeMatch) {
    const file = exeMatch[1].trim();
    const rest = (exeMatch[2] ?? '').trim();
    const args = rest ? (rest.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []) : [];
    return { file, args: args.map((a) => a.replace(/^"|"$/g, '')) };
  }

  const tokens = trimmed.split(/\s+/);
  return { file: tokens[0], args: tokens.slice(1) };
}

export async function uninstallProgram(programId: string): Promise<ActionResult> {
  if (cachedPrograms.length === 0) {
    await getInstalledPrograms();
  }

  const program = cachedPrograms.find((p) => p.id === programId);
  if (!program) {
    return {
      success: false,
      message: 'Nie znaleziono wybranego programu na liście zainstalowanych aplikacji.',
    };
  }

  const commandStr = program.uninstallString || program.quietUninstallString || '';
  if (!commandStr) {
    return {
      success: false,
      message: `Program „${program.name}” nie udostępnia polecenia deinstalacji.`,
    };
  }

  const parsed = parseCommandLine(commandStr);
  if (!parsed) {
    return {
      success: false,
      message: `Nieprawidłowa komenda deinstalacji dla „${program.name}”.`,
    };
  }

  try {
    const child = spawn(parsed.file, parsed.args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      shell: false,
    });
    child.unref();

    cachedProgramsAt = 0;
    await addActionLog({
      module: 'disk',
      action: 'Uruchomiono deinstalator',
      status: 'info',
      details: `${program.name} (${parsed.file})`,
    }).catch(() => {});

    return {
      success: true,
      message: `Uruchomiono oficjalny deinstalator programu „${program.name}”. Po zakończeniu możesz zeskanować pozostałości.`,
    };
  } catch {
    // Fallback for commands that require shell resolution (e.g. rundll32 / UAC elevation via PowerShell)
    const escapedFile = parsed.file.replace(/'/g, "''");
    const escapedArgs = parsed.args
      .map((a) => `'${a.replace(/'/g, "''")}'`)
      .join(', ');
    const psCmd =
      parsed.args.length > 0
        ? `Start-Process -FilePath '${escapedFile}' -ArgumentList @(${escapedArgs})`
        : `Start-Process -FilePath '${escapedFile}'`;

    const psRes = await runPowerShell(psCmd, 10000);
    if (psRes.ok) {
      cachedProgramsAt = 0;
      await addActionLog({
        module: 'disk',
        action: 'Uruchomiono deinstalator',
        status: 'info',
        details: program.name,
      }).catch(() => {});
      return {
        success: true,
        message: `Uruchomiono oficjalny deinstalator programu „${program.name}”.`,
      };
    }

    return {
      success: false,
      message: `Nie udało się uruchomić deinstalatora „${program.name}”: ${psRes.stderr || 'odmowa dostępu'}`,
    };
  }
}

// Strict protected folder/publisher whitelist — NEVER suggest deleting these as leftovers
const PROTECTED_LEFTOVER_NAMES = new Set([
  'windows',
  'microsoft',
  'fpsmax',
  'nvidia',
  'nvidia corporation',
  'amd',
  'ati',
  'intel',
  'realtek',
  'drivers',
  'packages',
  'temp',
  'local',
  'locallow',
  'roaming',
  'common files',
  'windowsapps',
  'windows defender',
  'defender',
  'security',
  'system32',
  'syswow64',
  'dotnet',
  'directx',
  'vulkan',
  'steam',
  'valve',
  'epic',
  'epic games',
  'riot games',
  'program files',
  'program files (x86)',
  'programdata',
  'users',
  'public',
  'default',
  'all users',
  'start menu',
  'programs',
  'startup',
  'administrative tools',
  'accessibility',
  'accessories',
  'system tools',
  'maintenance',
  'google',
  'mozilla',
  'electron',
  'node',
  'npm',
]);

function normalizeProgramTokens(programName: string): string[] {
  const stripped = programName
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(v?\d+(\.\d+)*|x64|x86|64-bit|32-bit|win64|win32|edition|setup|installer|update)\b/gi, ' ')
    .replace(/[^a-zA-Z0-9ąćęłńóśźżĄĆĘŁŃÓŚŹŻ\s-]/g, ' ')
    .trim()
    .toLowerCase();

  const candidates = new Set<string>();
  if (stripped.length >= 4 && !PROTECTED_LEFTOVER_NAMES.has(stripped)) {
    candidates.add(stripped);
    const compact = stripped.replace(/\s+/g, '');
    if (compact.length >= 4 && !PROTECTED_LEFTOVER_NAMES.has(compact)) {
      candidates.add(compact);
    }
  }

  return Array.from(candidates);
}

function isNameSafeAndMatching(entryName: string, tokens: string[]): boolean {
  const lower = entryName.trim().toLowerCase();
  if (!lower || lower.length < 3) return false;

  // Strip .lnk extension when checking shortcut names
  const cleanName = lower.endsWith('.lnk') ? lower.slice(0, -4) : lower;
  if (PROTECTED_LEFTOVER_NAMES.has(cleanName)) return false;

  // Never match Microsoft / Windows / Driver / FPSMAX folders
  if (
    cleanName.startsWith('microsoft') ||
    cleanName.startsWith('windows') ||
    cleanName.includes('fpsmax') ||
    cleanName.includes('driver') ||
    cleanName.includes('nvidia') ||
    cleanName.includes('amd') ||
    cleanName.includes('intel')
  ) {
    return false;
  }

  const compactEntry = cleanName.replace(/[\s_-]+/g, '');
  // Whole name only: partial matches ("player", "launcher") belong to other programs
  return tokens.some((token) => compactEntry === token.replace(/[\s_-]+/g, ''));
}

async function computeQuickSize(targetPath: string): Promise<number> {
  try {
    const stat = await fsp.lstat(targetPath);
    if (stat.isSymbolicLink()) return 0;
    if (stat.isFile()) return stat.size;
    if (!stat.isDirectory()) return 0;
  } catch {
    return 0;
  }

  let total = 0;
  let seen = 0;
  const maxSeen = 2000;

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 6 || seen >= maxSeen) return;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen >= maxSeen) break;
      seen += 1;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          const st = await fsp.lstat(full);
          total += st.size;
        } catch {
          // Ignore
        }
      }
    }
  }

  await walk(targetPath, 0);
  return total;
}

function getAllowedLeftoverRoots(): string[] {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const programData = process.env.PROGRAMDATA || 'C:\\ProgramData';

  return [
    appData,
    localAppData,
    programData,
    path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
  ].map((p) => path.resolve(p));
}

export async function scanProgramLeftovers(
  programName: string,
  installLocation?: string
): Promise<ProgramLeftover[]> {
  const tokens = normalizeProgramTokens(programName);
  if (tokens.length === 0) return [];

  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const programData = process.env.PROGRAMDATA || 'C:\\ProgramData';

  const leftovers: ProgramLeftover[] = [];
  const seenPaths = new Set<string>();

  const folderScanRoots = [appData, localAppData, programData];

  for (const root of folderScanRoots) {
    if (!fs.existsSync(root)) continue;
    try {
      const entries = await fsp.readdir(root, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (!isNameSafeAndMatching(entry.name, tokens)) continue;
        const full = path.resolve(root, entry.name);
        const key = full.toLowerCase();
        if (seenPaths.has(key)) continue;
        seenPaths.add(key);

        const sizeBytes = await computeQuickSize(full);
        leftovers.push({
          id: `leftover-${leftovers.length + 1}`,
          type: 'folder',
          path: full,
          sizeBytes,
          safe: true,
        });
      }
    } catch {
      // Ignore unreadable root
    }
  }

  // Scan Start Menu shortcuts (depth 2)
  const startMenuRoots = [
    path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
  ];

  for (const menuRoot of startMenuRoots) {
    if (!fs.existsSync(menuRoot)) continue;
    try {
      const entries = await fsp.readdir(menuRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.resolve(menuRoot, entry.name);
        if (isNameSafeAndMatching(entry.name, tokens)) {
          const key = full.toLowerCase();
          if (!seenPaths.has(key)) {
            seenPaths.add(key);
            const sizeBytes = await computeQuickSize(full);
            leftovers.push({
              id: `leftover-${leftovers.length + 1}`,
              type: entry.isDirectory() ? 'folder' : 'shortcut',
              path: full,
              sizeBytes,
              safe: true,
            });
          }
        }
      }
    } catch {
      // Ignore
    }
  }

  // Also check explicit installLocation if provided and safely nested (never system roots!)
  if (installLocation && installLocation.trim()) {
    const resolvedLoc = path.resolve(installLocation.trim());
    const base = path.basename(resolvedLoc);
    const parts = resolvedLoc.split(path.sep).filter(Boolean);
    if (
      parts.length >= 3 &&
      fs.existsSync(resolvedLoc) &&
      isNameSafeAndMatching(base, tokens) &&
      !resolvedLoc.toLowerCase().startsWith('c:\\windows')
    ) {
      const key = resolvedLoc.toLowerCase();
      if (!seenPaths.has(key)) {
        seenPaths.add(key);
        const sizeBytes = await computeQuickSize(resolvedLoc);
        leftovers.push({
          id: `leftover-${leftovers.length + 1}`,
          type: 'folder',
          path: resolvedLoc,
          sizeBytes,
          safe: true,
        });
      }
    }
  }

  leftovers.sort((a, b) => b.sizeBytes - a.sizeBytes);
  return leftovers;
}

function isAllowedLeftoverDeletionPath(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const lower = resolved.toLowerCase();
  const base = path.basename(lower).replace(/\.lnk$/, '');

  if (PROTECTED_LEFTOVER_NAMES.has(base)) return false;
  if (lower.startsWith('c:\\windows')) return false;
  if (/^[a-z]:\\?$/.test(lower)) return false;

  const allowedRoots = getAllowedLeftoverRoots();
  for (const root of allowedRoots) {
    const rootLower = root.toLowerCase();
    if (lower.startsWith(`${rootLower}${path.sep}`) && lower !== rootLower) {
      return true;
    }
  }

  // Also allow specific app subfolder under Program Files (depth >= 3, e.g. C:\Program Files\AppName)
  const parts = resolved.split(path.sep).filter(Boolean);
  if (
    parts.length >= 3 &&
    (lower.startsWith('c:\\program files\\') ||
      lower.startsWith('c:\\program files (x86)\\'))
  ) {
    return true;
  }

  return false;
}

export async function cleanProgramLeftovers(
  leftoverPaths: string[]
): Promise<ActionResult> {
  if (!Array.isArray(leftoverPaths) || leftoverPaths.length === 0) {
    return {
      success: false,
      message: 'Nie zaznaczono żadnych pozostałości do usunięcia.',
    };
  }

  let deleted = 0;
  let blocked = 0;
  let failed = 0;

  for (const rawPath of leftoverPaths) {
    if (!rawPath || typeof rawPath !== 'string') continue;
    const resolved = path.resolve(rawPath);

    if (!isAllowedLeftoverDeletionPath(resolved)) {
      blocked += 1;
      continue;
    }

    if (!fs.existsSync(resolved)) continue;

    try {
      await shell.trashItem(resolved);
      deleted += 1;
    } catch {
      failed += 1;
    }
  }

  const message =
    deleted > 0
      ? `Przeniesiono ${deleted} pozostałości do Kosza Windows${failed > 0 ? ` (nie udało się usunąć: ${failed})` : ''}${blocked > 0 ? ` (zablokowano chronione: ${blocked})` : ''}.`
      : blocked > 0
        ? 'Zablokowano usuwanie chronionych ścieżek systemowych.'
        : 'Nie udało się przenieść wskazanych pozostałości do Kosza (mogą być używane lub wymagać uprawnień administratora).';

  await addActionLog({
    module: 'disk',
    action: 'Czyszczenie pozostałości po programie',
    status: deleted > 0 ? 'success' : 'warning',
    details: message,
  }).catch(() => {});

  return {
    success: deleted > 0,
    message,
  };
}
