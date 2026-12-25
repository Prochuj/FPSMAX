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

async function fetchInstalledProgramsInternal(): Promise<InstalledProgram[]> {
  const script = `
    $sources = @(
      @{ Path = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'; Source = 'registry-64' },
      @{ Path = 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'; Source = 'registry-32' },
      @{ Path = 'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'; Source = 'registry-user' }
    )
    $list = New-Object System.Collections.Generic.List[object]
    foreach ($s in $sources) {
      $items = Get-ItemProperty -Path $s.Path -ErrorAction SilentlyContinue
      foreach ($it in $items) {
        $name = [string]$it.DisplayName
        if ([string]::IsNullOrWhiteSpace($name)) { continue }
        if ($it.SystemComponent -eq 1) { continue }
        if (-not [string]::IsNullOrWhiteSpace([string]$it.ParentKeyName)) { continue }
        $uninstall = [string]$it.UninstallString
        $quiet = [string]$it.QuietUninstallString
        if ([string]::IsNullOrWhiteSpace($uninstall) -and [string]::IsNullOrWhiteSpace($quiet)) { continue }

        $sizeKb = 0
        try { if ($null -ne $it.EstimatedSize) { $sizeKb = [int]$it.EstimatedSize } } catch {}

        $icon = [Environment]::ExpandEnvironmentVariables([string]$it.DisplayIcon)
        if (-not $icon -and $it.PSChildName -match '^\\{[0-9A-Fa-f-]{36}\\}$') {
          # Windows Installer keeps the icon under the product code with its digits reordered
          $hex = $it.PSChildName -replace '[{}-]', ''
          $packed = -join (7,6,5,4,3,2,1,0,11,10,9,8,15,14,13,12,17,16,19,18,21,20,23,22,25,24,27,26,29,28,31,30 | ForEach-Object { $hex[$_] })
          foreach ($root in 'HKLM:\\SOFTWARE\\Classes', 'HKCU:\\SOFTWARE\\Microsoft') {
            if (-not $icon) { $icon = [string](Get-ItemProperty "$root\\Installer\\Products\\$packed" -ErrorAction SilentlyContinue).ProductIcon }
          }
        }

        $list.Add([PSCustomObject]@{
          iconPath = $icon
          id = "$($s.Source):$($it.PSChildName)"
          name = $name.Trim()
          publisher = ([string]$it.Publisher).Trim()
          version = ([string]$it.DisplayVersion).Trim()
          installDate = ([string]$it.InstallDate).Trim()
          estimatedSizeKb = $sizeKb
          installLocation = ([string]$it.InstallLocation).Trim()
          uninstallString = $uninstall.Trim()
          quietUninstallString = $quiet.Trim()
          source = $s.Source
        })
      }
    }
    $list | ConvertTo-Json -Depth 3 -Compress
  `;

  const res = await runPowerShell(script, 15000);
  if (!res.ok || !res.stdout) return [];

  try {
    const raw = JSON.parse(res.stdout) as unknown;
    const arr = Array.isArray(raw) ? raw : [raw];
    const dedup = new Map<string, InstalledProgram>();
    const iconPaths = new Map<InstalledProgram, string>();

    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const name = String(rec.name ?? '').trim();
      if (!name) continue;

      const version = String(rec.version ?? '').trim();
      const sourceRaw = String(rec.source ?? 'registry-64');
      const source: InstalledProgram['source'] =
        sourceRaw === 'registry-32' || sourceRaw === 'registry-user'
          ? sourceRaw
          : 'registry-64';

      const program: InstalledProgram = {
        id: String(rec.id ?? `${source}:${name}`),
        name,
        publisher: String(rec.publisher ?? '').trim() || 'Nieznany wydawca',
        version,
        installDate: formatInstallDate(String(rec.installDate ?? '')),
        estimatedSizeKb: Math.max(0, Number(rec.estimatedSizeKb) || 0),
        installLocation: String(rec.installLocation ?? '').trim(),
        uninstallString: String(rec.uninstallString ?? '').trim(),
        quietUninstallString: String(rec.quietUninstallString ?? '').trim() || undefined,
        source,
      };

      iconPaths.set(program, String(rec.iconPath ?? ''));

      const dedupKey = `${name.toLowerCase()}::${version.toLowerCase()}`;
      const existing = dedup.get(dedupKey);
      if (
        !existing ||
        (program.estimatedSizeKb > existing.estimatedSizeKb && program.uninstallString)
      ) {
        dedup.set(dedupKey, program);
      }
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
