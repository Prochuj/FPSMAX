import { app } from 'electron';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DEBLOAT_APPS_CATALOG,
  MANAGED_SERVICES_CATALOG,
  TELEMETRY_TASKS_CATALOG,
} from '../../src/shared/tweaks-catalog';
import type {
  ActionResult,
  BackgroundCleanupTarget,
  CloseBackgroundBatchResult,
  CpuAffinityProfile,
  DebloatAppInfo,
  ProcessInfo,
  ProcessPriorityLevel,
  RamBoostResult,
  ServiceStartType,
  StartupImpact,
  StartupItem,
  StartupSource,
  TelemetryTaskItem,
  WindowsServiceInfo,
} from '../../src/shared/types';
import { engine, type ProcRef } from './engine';
import { getAdminStatus } from './admin';
import { addActionLog, recordBackup } from './backup-manager';

const execFileAsync = promisify(execFile);

interface PsResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

async function runPowerShell(script: string, timeoutMs = 15000): Promise<PsResult> {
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

function escapePsSingle(str: string): string {
  return str.replace(/'/g, "''");
}

function formatMb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

// ============================================================================
// 1. STARTUP MANAGER (4 Sources: HKCU, HKLM, Startup Folders, Scheduled Tasks)
// ============================================================================

interface DisabledFolderBackup {
  id: string;
  name: string;
  originalPath: string;
  backupPath: string;
  requiresAdmin: boolean;
}

interface InternalStartupRecord extends StartupItem {
  regHive?: 'HKCU' | 'HKLM';
  regRunSubkey?: string;
  regApprovedPath?: string;
  regValueName?: string;
  filePath?: string;
  taskName?: string;
  taskPath?: string;
}

let startupRecordsCache = new Map<string, InternalStartupRecord>();
let startupItemsCache: { data: StartupItem[]; at: number } | null = null;
let startupItemsInFlight: Promise<StartupItem[]> | null = null;
const STARTUP_CACHE_TTL_MS = 30_000;

let servicesCache: { data: WindowsServiceInfo[]; at: number } | null = null;
let servicesInFlight: Promise<WindowsServiceInfo[]> | null = null;
const SERVICES_CACHE_TTL_MS = 30_000;

let debloatCache: { data: DebloatAppInfo[]; at: number } | null = null;
let debloatInFlight: Promise<DebloatAppInfo[]> | null = null;
const DEBLOAT_CACHE_TTL_MS = 60_000;

let telemetryTasksCache: { data: TelemetryTaskItem[]; at: number } | null = null;
let telemetryTasksInFlight: Promise<TelemetryTaskItem[]> | null = null;
const TELEMETRY_TASKS_CACHE_TTL_MS = 30_000;

function getFpsmaxDataDir(): string {
  const base = app?.getPath
    ? path.join(app.getPath('appData'), 'FPSMAX')
    : path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'FPSMAX');
  if (!fs.existsSync(base)) {
    fs.mkdirSync(base, { recursive: true });
  }
  return base;
}

function getDisabledStartupStorePath(): string {
  return path.join(getFpsmaxDataDir(), 'disabled-startup.json');
}

function getDisabledStartupFilesDir(): string {
  const dir = path.join(getFpsmaxDataDir(), 'disabled-startup-files');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function loadDisabledFolderBackups(): DisabledFolderBackup[] {
  try {
    const storePath = getDisabledStartupStorePath();
    if (!fs.existsSync(storePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(storePath, 'utf-8')) as DisabledFolderBackup[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveDisabledFolderBackups(items: DisabledFolderBackup[]): void {
  try {
    fs.writeFileSync(
      getDisabledStartupStorePath(),
      JSON.stringify(items, null, 2),
      'utf-8'
    );
  } catch {
    // Non-fatal
  }
}

function estimateStartupImpact(name: string, command: string): StartupImpact {
  const text = `${name} ${command}`.toLowerCase();
  if (
    /steam|epic|discord|spotify|teams|adobe|onedrive|chrome|msedge|opera|brave|riot|vanguard|battle\.net|overwolf|razer|icue|lghub|wallpaper|obs|medal|curseforge|xbox/.test(
      text
    )
  ) {
    return 'high';
  }
  if (/update|sync|cloud|helper|tray|launcher|manager|agent|nvidia|amd|realtek/.test(text)) {
    return 'medium';
  }
  return 'low';
}

function inferPublisher(name: string, command: string): string {
  const text = `${name} ${command}`.toLowerCase();
  if (text.includes('microsoft') || text.includes('onedrive') || text.includes('msedge'))
    return 'Microsoft';
  if (text.includes('steam') || text.includes('valve')) return 'Valve';
  if (text.includes('discord')) return 'Discord Inc.';
  if (text.includes('spotify')) return 'Spotify';
  if (text.includes('nvidia')) return 'NVIDIA';
  if (text.includes('amd') || text.includes('radeon')) return 'AMD';
  if (text.includes('intel')) return 'Intel';
  if (text.includes('epic')) return 'Epic Games';
  if (text.includes('riot')) return 'Riot Games';
  if (text.includes('google') || text.includes('chrome')) return 'Google';
  if (text.includes('razer')) return 'Razer';
  if (text.includes('logitech') || text.includes('lghub')) return 'Logitech';
  if (text.includes('corsair') || text.includes('icue')) return 'Corsair';
  if (text.includes('adobe')) return 'Adobe';
  return 'Aplikacja użytkownika';
}

export async function getStartupItems(): Promise<StartupItem[]> {
  if (startupItemsCache && Date.now() - startupItemsCache.at < STARTUP_CACHE_TTL_MS) {
    return startupItemsCache.data.map((i) => ({ ...i }));
  }
  if (startupItemsInFlight) {
    const res = await startupItemsInFlight;
    return res.map((i) => ({ ...i }));
  }

  startupItemsInFlight = fetchStartupItemsInternal().finally(() => {
    startupItemsInFlight = null;
  });

  const list = await startupItemsInFlight;
  return list.map((i) => ({ ...i }));
}

interface NativeStartup {
  run: { key: keyof typeof RUN_KEYS; name: string; command: string; enabled: boolean }[];
  tasks: { path: string; name: string; command: string; enabled: boolean }[];
}

// Ids built from `location` are stored in backups, so these strings must not change
const RUN_KEYS = {
  hkcu: {
    source: 'hkcu',
    regHive: 'HKCU',
    location: 'HKCU\\...\\Run',
    regApprovedPath:
      'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run',
  },
  hklm: {
    source: 'hklm',
    regHive: 'HKLM',
    location: 'HKLM\\...\\Run',
    regApprovedPath:
      'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run',
  },
  hklm32: {
    source: 'hklm',
    regHive: 'HKLM',
    location: 'HKLM\\WOW6432Node\\...\\Run',
    regApprovedPath:
      'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run32',
  },
} as const;

async function fetchStartupItemsInternal(): Promise<StartupItem[]> {
  // A dead engine must not hide the startup folders below
  const native = await engine.call<NativeStartup>('startup').catch(() => null);
  const records = new Map<string, InternalStartupRecord>();
  const add = (
    r: Omit<InternalStartupRecord, 'publisher' | 'impact'>
  ): void => {
    records.set(r.id, {
      ...r,
      publisher: inferPublisher(r.name, r.command),
      impact: estimateStartupImpact(r.name, r.command),
    });
  };

  for (const { key, name, command, enabled } of native?.run ?? []) {
    const src = RUN_KEYS[key];
    add({
      id: `${src.source}:${src.location}:${name}`,
      name,
      command,
      source: src.source,
      location: src.location,
      enabled,
      requiresAdmin: src.regHive === 'HKLM',
      regHive: src.regHive,
      regApprovedPath: src.regApprovedPath,
      regValueName: name,
    });
  }
  for (const { path: taskPath, name, command, enabled } of native?.tasks ?? []) {
    add({
      id: `task:${taskPath}${name}`,
      name,
      command,
      source: 'scheduled-task',
      location: `Harmonogram (${taskPath})`,
      enabled,
      requiresAdmin: true,
      taskName: name,
      taskPath,
    });
  }

  // Startup Folders (User + Common)
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const programData = process.env.PROGRAMDATA || 'C:\\ProgramData';
  const startupFolders = [
    {
      dir: path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'),
      label: 'Folder Autostart (Użytkownik)',
      requiresAdmin: false,
    },
    {
      dir: path.join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'),
      label: 'Folder Autostart (Wszyscy)',
      requiresAdmin: true,
    },
  ];

  for (const folder of startupFolders) {
    if (!fs.existsSync(folder.dir)) continue;
    try {
      const entries = await fsp.readdir(folder.dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || entry.name.toLowerCase() === 'desktop.ini') continue;
        const full = path.join(folder.dir, entry.name);
        const cleanName = entry.name.replace(/\.(lnk|url|exe|bat|cmd)$/i, '');
        const id = `folder:${full.toLowerCase()}`;
        records.set(id, {
          id,
          name: cleanName,
          publisher: inferPublisher(cleanName, full),
          command: full,
          source: 'folder',
          location: folder.label,
          enabled: true,
          impact: estimateStartupImpact(cleanName, full),
          requiresAdmin: folder.requiresAdmin,
          filePath: full,
        });
      }
    } catch {
      // Skip unreadable startup folder
    }
  }

  // Re-surface disabled startup folder items from our reversible backup store
  const disabledBackups = loadDisabledFolderBackups();
  for (const bkp of disabledBackups) {
    if (!fs.existsSync(bkp.backupPath)) continue;
    if (records.has(bkp.id)) continue;
    records.set(bkp.id, {
      id: bkp.id,
      name: bkp.name,
      publisher: inferPublisher(bkp.name, bkp.originalPath),
      command: bkp.originalPath,
      source: 'folder',
      location: bkp.requiresAdmin ? 'Folder Autostart (Wszyscy)' : 'Folder Autostart (Użytkownik)',
      enabled: false,
      impact: estimateStartupImpact(bkp.name, bkp.originalPath),
      requiresAdmin: bkp.requiresAdmin,
      filePath: bkp.originalPath,
    });
  }

  startupRecordsCache = records;

  const result = Array.from(records.values())
    .map(({ id, name, publisher, command, source, location, enabled, impact, requiresAdmin }) => ({
      id,
      name,
      publisher,
      command,
      source,
      location,
      enabled,
      impact,
      requiresAdmin,
    }))
    .sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      return a.name.localeCompare(b.name, 'pl', { sensitivity: 'base' });
    });

  if (native) startupItemsCache = { data: result, at: Date.now() };
  return result;
}

export async function setStartupItem(
  id: string,
  enabled: boolean
): Promise<ActionResult> {
  if (!startupRecordsCache.has(id)) {
    await getStartupItems();
  }

  const record = startupRecordsCache.get(id);
  if (!record) {
    return {
      success: false,
      message: 'Nie znaleziono wskazanego elementu autostartu.',
    };
  }

  if (record.requiresAdmin) {
    const admin = await getAdminStatus().catch(() => ({ isAdmin: false }));
    if (!admin.isAdmin) {
      return {
        success: false,
        requiresAdmin: true,
        message: `Zmiana elementu „${record.name}” (${record.location}) wymaga uprawnień administratora.`,
      };
    }
  }

  await recordBackup({
    type: 'startup',
    targetId: record.id,
    label: `Autostart: ${record.name}`,
    description: `Poprzedni stan: ${record.enabled ? 'Włączony' : 'Wyłączony'}`,
    previousState: { id: record.id, enabled: record.enabled },
  }).catch(() => {});

  // Case 1: Registry Run (HKCU / HKLM) via native StartupApproved binary flag (100% reversible & synced with Task Manager)
  if ((record.source === 'hkcu' || record.source === 'hklm') && record.regApprovedPath && record.regValueName) {
    const firstByte = enabled ? 2 : 3;
    const script = `
      $approved = '${escapePsSingle(record.regApprovedPath)}'
      if (-not (Test-Path $approved)) { New-Item -Path $approved -Force | Out-Null }
      $bytes = [byte[]]@(${firstByte}, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
      Set-ItemProperty -Path $approved -Name '${escapePsSingle(record.regValueName)}' -Value $bytes -Type Binary -Force -ErrorAction Stop
    `;
    const res = await runPowerShell(script, 10000);
    if (!res.ok) {
      return {
        success: false,
        requiresAdmin: /access|denied|permission/i.test(res.stderr),
        message: `Nie udało się zmienić stanu „${record.name}”: ${res.stderr || 'błąd rejestru'}`,
      };
    }

    record.enabled = enabled;
    startupItemsCache = null;
    const msg = `Autostart „${record.name}” został ${enabled ? 'włączony' : 'wyłączony'}.`;
    await addActionLog({
      module: 'startup',
      action: 'Zmiana autostartu',
      status: 'success',
      details: msg,
    }).catch(() => {});
    return { success: true, message: msg };
  }

  // Case 2: Startup Folder shortcut (reversible move to/from %APPDATA%\FPSMAX\disabled-startup-files)
  if (record.source === 'folder' && record.filePath) {
    const backups = loadDisabledFolderBackups();
    if (!enabled) {
      if (!fs.existsSync(record.filePath)) {
        return { success: false, message: 'Plik skrótu autostartu już nie istnieje.' };
      }
      const safeBackupName = `${Date.now()}_${path.basename(record.filePath)}`;
      const backupPath = path.join(getDisabledStartupFilesDir(), safeBackupName);
      try {
        await fsp.rename(record.filePath, backupPath);
      } catch {
        try {
          await fsp.copyFile(record.filePath, backupPath);
          await fsp.unlink(record.filePath);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : 'odmowa dostępu';
          return {
            success: false,
            requiresAdmin: record.requiresAdmin,
            message: `Nie udało się wyłączyć skrótu „${record.name}”: ${msg}`,
          };
        }
      }
      const next = backups.filter((b) => b.id !== record.id);
      next.push({
        id: record.id,
        name: record.name,
        originalPath: record.filePath,
        backupPath,
        requiresAdmin: record.requiresAdmin,
      });
      saveDisabledFolderBackups(next);
    } else {
      const entry = backups.find((b) => b.id === record.id);
      if (!entry || !fs.existsSync(entry.backupPath)) {
        return {
          success: false,
          message: `Nie znaleziono kopii zapasowej skrótu „${record.name}” do przywrócenia.`,
        };
      }
      try {
        await fsp.mkdir(path.dirname(entry.originalPath), { recursive: true });
        await fsp.rename(entry.backupPath, entry.originalPath);
      } catch {
        try {
          await fsp.copyFile(entry.backupPath, entry.originalPath);
          await fsp.unlink(entry.backupPath);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : 'odmowa dostępu';
          return {
            success: false,
            requiresAdmin: record.requiresAdmin,
            message: `Nie udało się przywrócić skrótu „${record.name}”: ${msg}`,
          };
        }
      }
      saveDisabledFolderBackups(backups.filter((b) => b.id !== record.id));
    }

    record.enabled = enabled;
    startupItemsCache = null;
    const msg = `Skrót autostartu „${record.name}” został ${enabled ? 'włączony' : 'wyłączony'}.`;
    await addActionLog({
      module: 'startup',
      action: 'Zmiana autostartu (folder)',
      status: 'success',
      details: msg,
    }).catch(() => {});
    return { success: true, message: msg };
  }

  // Case 3: Scheduled Task
  if (record.source === 'scheduled-task' && record.taskName) {
    const cmdlet = enabled ? 'Enable-ScheduledTask' : 'Disable-ScheduledTask';
    const pathArg = record.taskPath ? `-TaskPath '${escapePsSingle(record.taskPath)}'` : '';
    const script = `${cmdlet} -TaskName '${escapePsSingle(record.taskName)}' ${pathArg} -ErrorAction Stop | Out-Null`;
    const res = await runPowerShell(script, 10000);
    if (!res.ok) {
      return {
        success: false,
        requiresAdmin: true,
        message: `Nie udało się zmienić zadania „${record.name}”: ${res.stderr || 'wymagane uprawnienia administratora'}`,
      };
    }

    record.enabled = enabled;
    startupItemsCache = null;
    const msg = `Zadanie harmonogramu „${record.name}” zostało ${enabled ? 'włączone' : 'wyłączone'}.`;
    await addActionLog({
      module: 'startup',
      action: 'Zmiana zadania autostartu',
      status: 'success',
      details: msg,
    }).catch(() => {});
    return { success: true, message: msg };
  }

  return { success: false, message: 'Nieobsługiwany typ elementu autostartu.' };
}

// ============================================================================
// 2. PROCESSES MANAGER & RAM BOOST (Strict Protected System & Anti-Cheat List)
// ============================================================================

const PROTECTED_PROCESSES = new Set([
  'system',
  'system idle process',
  'secure system',
  'idle',
  'registry',
  'smss',
  'csrss',
  'wininit',
  'winlogon',
  'services',
  'lsass',
  'lsaiso',
  'lsm',
  'dwm',
  'explorer',
  'svchost',
  'memory compression',
  'memcompression', // the same process as the kernel names it
  'ntoskrnl',
  'fontdrvhost',
  'sihost',
  'taskhostw',
  'runtimebroker',
  'shellexperiencehost',
  'startmenuexperiencehost',
  'ctfmon',
  'conhost',
  'audiodg',
  'spoolsv',
  'searchindexer',
  'securityhealthservice',
  'msmpeng',
  'nissrv',
  'smartscreen',
  'wudfhost',
  'dashost',
  'dllhost',
  'taskmgr',
  // FPSMAX & Electron runtime
  'fpsmax',
  'electron',
  // Anti-Cheats (NEVER kill, suspend, or touch!)
  'vgc',
  'vgk',
  'vgtray',
  'easyanticheat',
  'easyanticheat_eos',
  'beservice',
  'bedaisy',
  'battleye',
  'faceit',
  'faceitclient',
  'faceitservice',
  'ricochet',
  'punkbuster',
  'pnkbstra',
  'pnkbstrb',
  'xhunter1',
]);

function isProcessProtected(name: string, pid: number): boolean {
  if (pid <= 4 || pid === process.pid || pid === process.ppid) return true;
  const normalized = name.trim().toLowerCase().replace(/\.exe$/, '');
  return PROTECTED_PROCESSES.has(normalized);
}

const baseName = (imageName: string): string => imageName.replace(/\.exe$/i, '');

/** Always a fresh look: PIDs get reused, and the engine compares the full image name. */
async function findProcess(pid: number): Promise<ProcRef | null> {
  const all = await engine.call<ProcRef[]>('processes').catch(() => [] as ProcRef[]);
  return all.find((p) => p.pid === pid) ?? null;
}

type NativeProcess = Omit<ProcessInfo, 'isSystem' | 'canKill'>;

async function listProcesses(): Promise<NativeProcess[]> {
  return engine.call<NativeProcess[]>('process_details');
}

export async function getProcesses(): Promise<ProcessInfo[]> {
  return (await listProcesses()).map((p) => {
    const isSystem = isProcessProtected(p.name, p.pid);
    return { ...p, name: baseName(p.name), path: p.path || undefined, isSystem, canKill: !isSystem };
  });
}

interface KillResult {
  killed: ProcRef[];
  failed: (ProcRef & { error: string })[];
}

export async function killProcess(pid: number): Promise<ActionResult> {
  if (!Number.isInteger(pid) || pid <= 4) {
    return { success: false, message: 'Nie można zakończyć krytycznego procesu systemu.' };
  }

  const proc = await findProcess(pid);
  if (!proc) {
    return { success: false, message: `Proces o PID ${pid} już nie działa.` };
  }
  const name = baseName(proc.name);

  if (isProcessProtected(name, pid)) {
    return {
      success: false,
      message: `Proces „${name}” (PID ${pid}) jest chroniony przez FPSMAX i nie może zostać zakończony.`,
    };
  }

  const res = await engine
    .call<KillResult>('kill', { targets: [proc] })
    .catch((err: Error) => ({ killed: [], failed: [{ ...proc, error: err.message }] }));
  const error = res.failed[0]?.error;
  if (error) {
    return {
      success: false,
      requiresAdmin: /access|denied|odmowa/i.test(error),
      message: `Nie udało się zakończyć procesu „${name}” (PID ${pid}): ${error}`,
    };
  }

  const msg = `Zakończono proces „${name}” (PID ${pid}).`;
  await addActionLog({
    module: 'startup',
    action: 'Zakończono proces',
    status: 'info',
    details: msg,
  }).catch(() => {});

  return { success: true, message: msg };
}

// ============================================================================
// 2B. BACKGROUND CLEANUP (Updaters, Helpers & Heavy Apps Batch Closer)
// ============================================================================

const HEAVY_PROCESS_THRESHOLD_BYTES = 100 * 1024 * 1024; // 100 MB combined RAM

const CLEANUP_EXCLUDED_HELPERS = new Set([
  'searchhost',
  'searchapp',
  'textinputhost',
  'lockapp',
  'applicationframehost',
  'systemsettings',
  'msedgewebview2',
  'nvcontainer',
  'nvdisplay.container',
  'amdow',
  'amdrsserv',
  'radeonsoftware',
  'igfxem',
  'igfxtray',
  'rtkauduservice64',
  'vmmem',
  'vmmemwsl',
  'wslservice',
  'powershell',
  'pwsh',
  'cmd',
  'node',
]);

const BACKGROUND_UPDATER_CATALOG: Record<
  string,
  { displayName: string; description: string }
> = {
  googleupdate: {
    displayName: 'Google Update',
    description: 'Aktualizator usług Google i Chrome działający w tle.',
  },
  googlecrashhandler: {
    displayName: 'Google Crash Handler',
    description: 'Proces raportowania awarii Google w tle.',
  },
  googlecrashhandler64: {
    displayName: 'Google Crash Handler (64-bit)',
    description: 'Proces raportowania awarii Google w tle.',
  },
  microsoftedgeupdate: {
    displayName: 'Microsoft Edge Update',
    description: 'Aktualizator przeglądarki Microsoft Edge w tle.',
  },
  adobeupdater: {
    displayName: 'Adobe Updater',
    description: 'Aktualizator pakietu Adobe działający w tle.',
  },
  adobearm: {
    displayName: 'Adobe ARM Updater',
    description: 'Sprawdzanie aktualizacji Adobe Reader/Acrobat.',
  },
  adobearmhelper: {
    displayName: 'Adobe ARM Helper',
    description: 'Proces pomocniczy aktualizacji Adobe.',
  },
  adobeipcbroker: {
    displayName: 'Adobe IPC Broker',
    description: 'Proces komunikacji w tle Creative Cloud.',
  },
  ccxprocess: {
    displayName: 'Adobe Creative Cloud Experience',
    description: 'Usługa Creative Cloud w tle zużywająca pamięć RAM.',
  },
  cclibrary: {
    displayName: 'Adobe Creative Cloud Library',
    description: 'Synchronizacja bibliotek Creative Cloud w tle.',
  },
  adobenotificationclient: {
    displayName: 'Adobe Notification Client',
    description: 'Klient powiadomień Adobe w tle.',
  },
  agsservice: {
    displayName: 'Adobe Genuine Service',
    description: 'Proces weryfikacji licencji Adobe w tle.',
  },
  onedrive: {
    displayName: 'Microsoft OneDrive',
    description: 'Synchronizacja plików w chmurze OneDrive.',
  },
  onedrivestandaloneupdater: {
    displayName: 'OneDrive Updater',
    description: 'Aktualizator Microsoft OneDrive w tle.',
  },
  jucheck: {
    displayName: 'Java Update Checker',
    description: 'Sprawdzanie aktualizacji środowiska Java.',
  },
  jusched: {
    displayName: 'Java Update Scheduler',
    description: 'Harmonogram aktualizacji Java w tle.',
  },
  epicwebhelper: {
    displayName: 'Epic Games Web Helper',
    description: 'Proces pomocniczy sklepu Epic Games.',
  },
  agent: {
    displayName: 'Battle.net Update Agent',
    description: 'Agent aktualizacji gier Blizzard w tle.',
  },
  steamwebhelper: {
    displayName: 'Steam WebHelper',
    description: 'Przeglądarka sklepu i nakładki Steam (uruchomi się ponownie przy otwarciu Steam).',
  },
  phoneexperiencehost: {
    displayName: 'Łącze z telefonem (Phone Link)',
    description: 'Synchronizacja powiadomień telefonu w tle.',
  },
  widgets: {
    displayName: 'Widżety Windows',
    description: 'Panel widżetów i wiadomości paska zadań.',
  },
  widgetservice: {
    displayName: 'Usługa Widżetów Windows',
    description: 'Proces pobierający dane dla Widżetów Windows.',
  },
  gamebar: {
    displayName: 'Xbox Game Bar',
    description: 'Nakładka Xbox Game Bar działająca w tle.',
  },
  gamebarftserver: {
    displayName: 'Xbox Game Bar FT Server',
    description: 'Proces pomocniczy nakładki Xbox Game Bar.',
  },
  copilot: {
    displayName: 'Windows Copilot',
    description: 'Asystent AI Copilot działający w tle.',
  },
  lghub_updater: {
    displayName: 'Logitech G HUB Updater',
    description: 'Aktualizator oprogramowania Logitech w tle.',
  },
  icueupdateservice: {
    displayName: 'Corsair iCUE Updater',
    description: 'Aktualizator Corsair iCUE w tle.',
  },
  asusupdatecheck: {
    displayName: 'ASUS Update Check',
    description: 'Sprawdzanie aktualizacji ASUS w tle.',
  },
  dropboxupdate: {
    displayName: 'Dropbox Update',
    description: 'Aktualizator Dropbox działający w tle.',
  },
  spotifywebhelper: {
    displayName: 'Spotify Web Helper',
    description: 'Proces pomocniczy Spotify w tle.',
  },
  opera_autoupdate: {
    displayName: 'Opera AutoUpdate',
    description: 'Aktualizator przeglądarki Opera w tle.',
  },
  braveupdate: {
    displayName: 'Brave Update',
    description: 'Aktualizator przeglądarki Brave w tle.',
  },
  sdxhelper: {
    displayName: 'Microsoft Office SDX Helper',
    description: 'Pomocnik aktualizacji i telemetrii Microsoft Office.',
  },
  msoia: {
    displayName: 'Microsoft Office Telemetry',
    description: 'Agent telemetrii Microsoft Office w tle.',
  },
};

const HEAVY_APP_LABELS: Record<string, { displayName: string; description: string }> = {
  chrome: {
    displayName: 'Google Chrome',
    description: 'Przeglądarka internetowa (wszystkie otwarte karty i procesy).',
  },
  msedge: {
    displayName: 'Microsoft Edge',
    description: 'Przeglądarka internetowa Microsoft Edge.',
  },
  firefox: {
    displayName: 'Mozilla Firefox',
    description: 'Przeglądarka internetowa Mozilla Firefox.',
  },
  opera: {
    displayName: 'Opera / Opera GX',
    description: 'Przeglądarka internetowa Opera.',
  },
  brave: {
    displayName: 'Brave Browser',
    description: 'Przeglądarka internetowa Brave.',
  },
  discord: {
    displayName: 'Discord',
    description: 'Komunikator głosowy i tekstowy Discord.',
  },
  spotify: {
    displayName: 'Spotify',
    description: 'Odtwarzacz muzyki Spotify.',
  },
  teams: {
    displayName: 'Microsoft Teams',
    description: 'Komunikator Microsoft Teams.',
  },
  'ms-teams': {
    displayName: 'Microsoft Teams',
    description: 'Komunikator Microsoft Teams.',
  },
  slack: {
    displayName: 'Slack',
    description: 'Komunikator zespołowy Slack.',
  },
  code: {
    displayName: 'Visual Studio Code',
    description: 'Edytor kodu Visual Studio Code.',
  },
  obs64: {
    displayName: 'OBS Studio',
    description: 'Program do nagrywania i streamowania OBS.',
  },
  steam: {
    displayName: 'Steam',
    description: 'Klient i launcher gier Steam.',
  },
  epicgameslauncher: {
    displayName: 'Epic Games Launcher',
    description: 'Klient i launcher Epic Games.',
  },
  'battle.net': {
    displayName: 'Battle.net',
    description: 'Klient i launcher Blizzard Battle.net.',
  },
  eadesktop: {
    displayName: 'EA App',
    description: 'Klient i launcher gier EA.',
  },
  upc: {
    displayName: 'Ubisoft Connect',
    description: 'Klient i launcher gier Ubisoft.',
  },
  telegram: {
    displayName: 'Telegram',
    description: 'Komunikator Telegram.',
  },
  whatsapp: {
    displayName: 'WhatsApp',
    description: 'Komunikator WhatsApp.',
  },
};

const GENERIC_UPDATER_PATTERN =
  /(?:updater|autoupdate|updatehelper|updateservice|crashhandler|crashreporter|telemetry)$/i;

export async function getBackgroundCleanupTargets(): Promise<BackgroundCleanupTarget[]> {
  const running = await listProcesses();

  const groups = new Map<
    string,
    {
      baseName: string;
      pids: number[];
      memoryBytes: number;
    }
  >();

  for (const proc of running) {
    if (isProcessProtected(proc.name, proc.pid)) continue;
    const normalized = baseName(proc.name).toLowerCase();
    if (CLEANUP_EXCLUDED_HELPERS.has(normalized)) continue;
    const existing = groups.get(normalized);
    if (existing) {
      existing.pids.push(proc.pid);
      existing.memoryBytes += proc.memoryBytes;
    } else {
      groups.set(normalized, {
        baseName: baseName(proc.name),
        pids: [proc.pid],
        memoryBytes: proc.memoryBytes,
      });
    }
  }

  const targets: BackgroundCleanupTarget[] = [];

  for (const [normalized, grp] of groups.entries()) {
    const updaterMeta = BACKGROUND_UPDATER_CATALOG[normalized];
    if (updaterMeta) {
      targets.push({
        name: grp.baseName,
        displayName: updaterMeta.displayName,
        description: updaterMeta.description,
        category: 'updater',
        pids: grp.pids,
        instanceCount: grp.pids.length,
        memoryBytes: grp.memoryBytes,
        recommended: true,
      });
      continue;
    }

    if (GENERIC_UPDATER_PATTERN.test(normalized)) {
      targets.push({
        name: grp.baseName,
        displayName: grp.baseName,
        description: 'Proces aktualizacji lub raportowania działający w tle.',
        category: 'updater',
        pids: grp.pids,
        instanceCount: grp.pids.length,
        memoryBytes: grp.memoryBytes,
        recommended: true,
      });
      continue;
    }

    if (grp.memoryBytes >= HEAVY_PROCESS_THRESHOLD_BYTES) {
      const heavyMeta = HEAVY_APP_LABELS[normalized];
      targets.push({
        name: grp.baseName,
        displayName: heavyMeta?.displayName ?? grp.baseName,
        description:
          heavyMeta?.description ??
          `Zasobożerna aplikacja w tle (${grp.pids.length} ${grp.pids.length === 1 ? 'proces' : 'procesów'}).`,
        category: 'heavy',
        pids: grp.pids,
        instanceCount: grp.pids.length,
        memoryBytes: grp.memoryBytes,
        recommended: false,
      });
    }
  }

  // Sort: recommended updaters first (by RAM desc), then heavy apps (by RAM desc)
  return targets.sort((a, b) => {
    if (a.category !== b.category) return a.category === 'updater' ? -1 : 1;
    return b.memoryBytes - a.memoryBytes;
  });
}

export async function closeBackgroundProcesses(
  processNames: string[],
  boostRamAfter = false
): Promise<CloseBackgroundBatchResult> {
  const requested = Array.from(
    new Set(
      (Array.isArray(processNames) ? processNames : [])
        .map((n) => String(n ?? '').trim().toLowerCase().replace(/\.exe$/i, ''))
        .filter(Boolean)
    )
  );

  if (requested.length === 0) {
    return {
      success: false,
      closedCount: 0,
      failedCount: 0,
      closedNames: [],
      skippedProtected: [],
      estimatedFreedBytes: 0,
      message: 'Nie zaznaczono żadnych procesów do zamknięcia.',
    };
  }

  const running = await listProcesses();
  let closedCount = 0;
  let failedCount = 0;
  let estimatedFreedBytes = 0;
  const closedNames: string[] = [];
  const skippedProtected: string[] = [];

  for (const target of requested) {
    if (isProcessProtected(target, 9999) || CLEANUP_EXCLUDED_HELPERS.has(target)) {
      skippedProtected.push(target);
      continue;
    }

    const instances = running.filter(
      (p) => baseName(p.name).toLowerCase() === target && !isProcessProtected(p.name, p.pid)
    );
    if (instances.length === 0) continue;

    const res = await engine
      .call<KillResult>('kill', { targets: instances.map(({ name, pid }) => ({ name, pid })) })
      .catch(() => ({ killed: [], failed: instances }));
    failedCount += res.failed.length;
    if (res.killed.length === 0) continue;
    const killed = new Set(res.killed.map((p) => p.pid));
    closedCount += killed.size;
    closedNames.push(baseName(instances[0].name));
    for (const inst of instances) if (killed.has(inst.pid)) estimatedFreedBytes += inst.memoryBytes;
  }

  let ramBoostFreedBytes: number | undefined;
  if (boostRamAfter && closedCount > 0) {
    const ramRes = await boostRam().catch(() => null);
    if (ramRes && ramRes.success) {
      ramBoostFreedBytes = ramRes.freedBytes;
    }
  }

  const success = closedCount > 0;
  const freedText =
    estimatedFreedBytes > 0 ? ` (~${formatMb(estimatedFreedBytes)} RAM)` : '';
  const boostText =
    ramBoostFreedBytes && ramBoostFreedBytes > 0
      ? ` + oczyszczono ${formatMb(ramBoostFreedBytes)} z pamięci RAM`
      : '';
  const skippedText =
    skippedProtected.length > 0
      ? ` Pominięto chronione: ${skippedProtected.join(', ')}.`
      : '';

  const message = success
    ? `Zamknięto ${closedCount} procesów (${closedNames.join(', ')})${freedText}${boostText}.${skippedText}`
    : skippedProtected.length > 0
      ? `Zablokowano zamykanie chronionych procesów (${skippedProtected.join(', ')}).`
      : 'Nie udało się zamknąć wybranych procesów (mogły już zostać zamknięte lub wymagają uprawnień administratora).';

  await addActionLog({
    module: 'startup',
    action: 'Zamykanie procesów w tle',
    status: success ? 'success' : 'warning',
    details: message,
  }).catch(() => {});

  return {
    success,
    closedCount,
    failedCount,
    closedNames,
    skippedProtected,
    estimatedFreedBytes,
    ramBoostFreedBytes,
    message,
  };
}

async function toggleProcessSuspend(pid: number, suspend: boolean): Promise<ActionResult> {
  if (!Number.isInteger(pid) || pid <= 4) {
    return { success: false, message: 'Operacja niedozwolona dla procesów systemowych.' };
  }

  const proc = await findProcess(pid);
  if (!proc) {
    return { success: false, message: `Proces o PID ${pid} nie został znaleziony.` };
  }
  const name = baseName(proc.name);

  if (isProcessProtected(name, pid)) {
    return {
      success: false,
      message: `Proces „${name}” (PID ${pid}) jest chroniony — wstrzymywanie zablokowane.`,
    };
  }

  const targets = [proc];
  const ok = await (suspend
    ? engine.call<ProcRef[]>('suspend', { targets }).then((done) => done.length > 0)
    : engine.call<{ resumed: ProcRef[] }>('resume', { targets }).then((r) => r.resumed.length > 0)
  ).catch(() => false);
  if (!ok) {
    return {
      success: false,
      requiresAdmin: true,
      message: `Nie udało się ${suspend ? 'wstrzymać' : 'wznowić'} procesu „${name}”. Może wymagać uprawnień administratora.`,
    };
  }


  const msg = `${suspend ? 'Wstrzymano' : 'Wznowiono'} proces „${name}” (PID ${pid}).`;
  await addActionLog({
    module: 'startup',
    action: suspend ? 'Wstrzymano proces' : 'Wznowiono proces',
    status: 'info',
    details: msg,
  }).catch(() => {});

  return { success: true, message: msg };
}

export async function suspendProcess(pid: number): Promise<ActionResult> {
  return toggleProcessSuspend(pid, true);
}

export async function resumeProcess(pid: number): Promise<ActionResult> {
  return toggleProcessSuspend(pid, false);
}

export async function setProcessPriority(
  pid: number,
  priority: ProcessPriorityLevel
): Promise<ActionResult> {
  if (!Number.isInteger(pid) || pid <= 4) {
    return { success: false, message: 'Nie można zmienić priorytetu procesu systemowego.' };
  }

  const proc = await findProcess(pid);
  if (!proc) {
    return { success: false, message: `Proces PID ${pid} nie został znaleziony.` };
  }
  const name = baseName(proc.name);

  if (isProcessProtected(name, pid)) {
    return {
      success: false,
      message: `Proces „${name}” jest chroniony — zmiana priorytetu zablokowana.`,
    };
  }

  const res = await engine
    .call<{ priority: boolean; error: string | null }>('tune', { pid, priority })
    .catch((err: Error) => ({ priority: false, error: err.message }));
  if (!res.priority) {
    return {
      success: false,
      requiresAdmin: true,
      message: `Nie udało się zmienić priorytetu „${name}”: ${res.error ?? 'odmowa dostępu'}`,
    };
  }

  const msg = `Ustawiono priorytet (${priority}) dla procesu „${name}” (PID ${pid}).`;
  await addActionLog({
    module: 'startup',
    action: 'Zmiana priorytetu procesu',
    status: 'success',
    details: msg,
  }).catch(() => {});

  return { success: true, message: msg };
}

export async function setProcessAffinity(
  pid: number,
  profile: CpuAffinityProfile
): Promise<ActionResult> {
  if (!Number.isInteger(pid) || pid <= 4) {
    return { success: false, message: 'Nie można zmienić koligacji CPU procesu systemowego.' };
  }

  const proc = await findProcess(pid);
  if (!proc) {
    return { success: false, message: `Proces PID ${pid} nie został znaleziony.` };
  }
  const name = baseName(proc.name);

  if (isProcessProtected(name, pid)) {
    return {
      success: false,
      message: `Proces „${name}” jest chroniony — zmiana koligacji CPU zablokowana.`,
    };
  }

  const res = await engine
    .call<{ cores: number | null; error: string | null }>('tune', { pid, cores: profile })
    .catch((err: Error) => ({ cores: null, error: err.message }));
  if (res.cores === null) {
    return {
      success: false,
      requiresAdmin: true,
      message: `Nie udało się ustawić rdzeni CPU dla „${name}”: ${res.error ?? 'odmowa dostępu'}`,
    };
  }
  if (res.cores === 0 && profile !== 'default') {
    return {
      success: true,
      message: `Ten procesor nie wymaga ograniczania rdzeni, więc „${name}” dalej korzysta ze wszystkich.`,
    };
  }

  const msg = `Zastosowano profil koligacji CPU (${profile}) dla procesu „${name}” (PID ${pid}).`;
  await addActionLog({
    module: 'startup',
    action: 'Zmiana koligacji CPU',
    status: 'success',
    details: msg,
  }).catch(() => {});

  return { success: true, message: msg };
}

export async function boostRam(): Promise<RamBoostResult> {
  const beforeUsedBytes = Math.max(0, os.totalmem() - os.freemem());
  const res = await engine.call<{
    trimmed: number;
    freedBytes: number;
    standbyFreedBytes: number | null;
  }>('boost_ram', { skip: process.pid, protected: [...PROTECTED_PROCESSES] });
  // Brief settle for Windows memory manager counters
  await new Promise((r) => setTimeout(r, 200));
  const afterUsedBytes = Math.max(0, os.totalmem() - os.freemem());

  const processesTrimmed = res.trimmed;
  const deltaWs = res.freedBytes;
  const standbyPurged = res.standbyFreedBytes !== null;
  const standbyFreedBytes = res.standbyFreedBytes ?? 0;

  const workingSetFreedMb = Math.round(deltaWs / (1024 * 1024));
  const standbyFreedMb = Math.round(standbyFreedBytes / (1024 * 1024));
  const osFreed = Math.max(0, beforeUsedBytes - afterUsedBytes);
  const freedBytes = Math.max(
    osFreed,
    Math.min(deltaWs + standbyFreedBytes, beforeUsedBytes)
  );

  let message: string;
  if (freedBytes > 0) {
    const breakdown = standbyPurged
      ? ` (Working Set: ${workingSetFreedMb} MB, Standby List: ${standbyFreedMb} MB)`
      : '';
    message = `Oczyszczono pamięć RAM: zwolniono ${formatMb(freedBytes)} z ${processesTrimmed} procesów${breakdown}.`;
  } else {
    message = `Zoptymalizowano zestawy robocze ${processesTrimmed} procesów${standbyPurged ? ' oraz listę Standby' : ''} (pamięć była już optymalna).`;
  }

  await addActionLog({
    module: 'startup',
    action: standbyPurged ? 'Czyszczenie RAM + Standby List' : 'Czyszczenie pamięci RAM',
    status: 'success',
    details: message,
  }).catch(() => {});

  return {
    success: true,
    beforeUsedBytes,
    afterUsedBytes,
    freedBytes,
    processesTrimmed,
    workingSetFreedMb,
    standbyFreedMb,
    message,
  };
}

// ============================================================================
// 3. WINDOWS SERVICES MANAGER (Curated Safe Allowlist Only)
// ============================================================================

export async function getManagedServices(): Promise<WindowsServiceInfo[]> {
  if (servicesCache && Date.now() - servicesCache.at < SERVICES_CACHE_TTL_MS) {
    return servicesCache.data.map((s) => ({ ...s }));
  }
  if (servicesInFlight) {
    const res = await servicesInFlight;
    return res.map((s) => ({ ...s }));
  }

  servicesInFlight = fetchManagedServicesInternal().finally(() => {
    servicesInFlight = null;
  });

  const list = await servicesInFlight;
  return list.map((s) => ({ ...s }));
}

async function fetchManagedServicesInternal(): Promise<WindowsServiceInfo[]> {
  const states = await engine
    .call<Record<string, Pick<WindowsServiceInfo, 'status' | 'startType'>>>('services', {
      names: MANAGED_SERVICES_CATALOG.map((s) => s.name),
    })
    .catch(() => null);

  const result = MANAGED_SERVICES_CATALOG.map((svc) => ({
    ...svc,
    status: states?.[svc.name]?.status ?? 'Unknown',
    startType: states?.[svc.name]?.startType ?? 'Unknown',
  }));

  if (states) servicesCache = { data: result, at: Date.now() };
  return result;
}

export async function setWindowsService(
  name: string,
  startType: 'Automatic' | 'Manual' | 'Disabled'
): Promise<ActionResult> {
  // Strict allowlist — only curated safe services can be modified
  const def = MANAGED_SERVICES_CATALOG.find(
    (s) => s.name.toLowerCase() === name.trim().toLowerCase()
  );
  if (!def) {
    return {
      success: false,
      message: `Usługa „${name}” nie znajduje się na bezpiecznej liście usług FPSMAX.`,
    };
  }

  const admin = await getAdminStatus().catch(() => ({ isAdmin: false }));
  if (!admin.isAdmin) {
    return {
      success: false,
      requiresAdmin: true,
      message: `Zmiana trybu usługi „${def.displayName}” wymaga uprawnień administratora.`,
    };
  }

  const currentList = await getManagedServices();
  const prev = currentList.find((s) => s.name === def.name);

  await recordBackup({
    type: 'service',
    targetId: def.name,
    label: `Usługa: ${def.displayName}`,
    description: `Poprzedni tryb uruchomienia: ${prev?.startType ?? 'Unknown'}`,
    previousState: {
      name: def.name,
      startType: prev?.startType ?? 'Unknown',
      wasRunning: prev?.status === 'Running',
    },
  }).catch(() => {});

  const stopCmd =
    startType === 'Disabled'
      ? `Stop-Service -Name '${escapePsSingle(def.name)}' -Force -ErrorAction SilentlyContinue`
      : '';
  const script = `
    Set-Service -Name '${escapePsSingle(def.name)}' -StartupType '${startType}' -ErrorAction Stop
    ${stopCmd}
  `;

  const res = await runPowerShell(script, 12000);
  if (!res.ok) {
    return {
      success: false,
      requiresAdmin: /access|denied|permission|odmowa/i.test(res.stderr),
      message: `Nie udało się zmienić usługi „${def.displayName}”: ${res.stderr || 'błąd systemu'}`,
    };
  }

  servicesCache = null;
  const modeLabel =
    startType === 'Automatic' ? 'Automatyczny' : startType === 'Manual' ? 'Ręczny' : 'Wyłączony';
  const msg = `Usługa „${def.displayName}” (${def.name}) ustawiona na tryb: ${modeLabel}.`;

  await addActionLog({
    module: 'startup',
    action: 'Zmiana usługi Windows',
    status: 'success',
    details: msg,
  }).catch(() => {});

  return { success: true, message: msg };
}

// ============================================================================
// 4. WINDOWS UWP / APPX DEBLOAT (Store, Xbox Identity, Shell & Defender Protected)
// ============================================================================

const PROTECTED_APPX_PREFIXES = [
  'microsoft.windowsstore',
  'microsoft.storepurchaseapp',
  'microsoft.desktopappinstaller',
  'microsoft.xboxidentityprovider',
  'microsoft.gamingservices',
  'microsoft.windows.shellexperiencehost',
  'microsoft.windows.startmenuexperiencehost',
  'microsoft.windows.sechealthui',
  'microsoft.sechealthui',
  'windows.defender',
  'microsoft.ui.xaml',
  'microsoft.vclibs',
  'microsoft.net',
];

function isProtectedAppx(pkgName: string): boolean {
  const lower = pkgName.trim().toLowerCase();
  return PROTECTED_APPX_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export async function getDebloatApps(): Promise<DebloatAppInfo[]> {
  if (debloatCache && Date.now() - debloatCache.at < DEBLOAT_CACHE_TTL_MS) {
    return debloatCache.data.map((a) => ({ ...a }));
  }
  if (debloatInFlight) {
    const res = await debloatInFlight;
    return res.map((a) => ({ ...a }));
  }

  debloatInFlight = fetchDebloatAppsInternal().finally(() => {
    debloatInFlight = null;
  });

  const list = await debloatInFlight;
  return list.map((a) => ({ ...a }));
}

async function fetchDebloatAppsInternal(): Promise<DebloatAppInfo[]> {
  const packages = await engine.call<string[]>('packages').catch(() => null);
  const installedSet = new Set(packages?.map((name) => name.toLowerCase()));

  const result = DEBLOAT_APPS_CATALOG.map((appDef) => ({
    ...appDef,
    installed: installedSet.has(appDef.packageName.toLowerCase()),
  }));
  if (packages) debloatCache = { data: result, at: Date.now() };
  return result;
}

export async function removeDebloatApps(
  packageNames: string[]
): Promise<ActionResult> {
  if (!Array.isArray(packageNames) || packageNames.length === 0) {
    return {
      success: false,
      message: 'Nie zaznaczono żadnych aplikacji do usunięcia.',
    };
  }

  // Strict allowlist + protected blocklist check
  const allowedByName = new Map(
    DEBLOAT_APPS_CATALOG.filter((a) => a.safeToRemove).map((a) => [
      a.packageName.toLowerCase(),
      a,
    ])
  );

  const safeTargets = packageNames
    .map((p) => p.trim())
    .filter((p) => {
      if (!p || isProtectedAppx(p)) return false;
      return allowedByName.has(p.toLowerCase());
    });

  if (safeTargets.length === 0) {
    return {
      success: false,
      message:
        'Żadna z wybranych aplikacji nie znajduje się na bezpiecznej liście do usunięcia (Sklep Microsoft, Xbox i Defender są chronione).',
    };
  }

  const pkgsPs = safeTargets.map((p) => `'${escapePsSingle(p)}'`).join(',');
  const script = `
    $removed = 0
    $failed = 0
    foreach ($name in @(${pkgsPs})) {
      try {
        $pkgs = @(Get-AppxPackage -Name $name -ErrorAction SilentlyContinue)
        if ($pkgs.Count -eq 0) { continue }
        foreach ($pkg in $pkgs) {
          Remove-AppxPackage -Package $pkg.PackageFullName -ErrorAction Stop
        }
        $removed++
      } catch {
        $failed++
      }
    }
    @{ removed = $removed; failed = $failed } | ConvertTo-Json -Compress
  `;

  const res = await runPowerShell(script, 45000);
  let removed = 0;
  let failed = 0;
  if (res.ok && res.stdout) {
    try {
      const parsed = JSON.parse(res.stdout) as { removed?: number; failed?: number };
      removed = Number(parsed.removed) || 0;
      failed = Number(parsed.failed) || 0;
    } catch {
      // Ignore
    }
  }

  if (removed > 0) {
    debloatCache = null;
  }

  const message =
    removed > 0
      ? `Usunięto ${removed} aplikacji bloatware${failed > 0 ? ` (nie udało się usunąć: ${failed})` : ''}.`
      : failed > 0
        ? 'Nie udało się usunąć zaznaczonych aplikacji (spróbuj uruchomić FPSMAX jako Administrator).'
        : 'Zaznaczone aplikacje nie są zainstalowane na tym koncie.';

  await addActionLog({
    module: 'startup',
    action: 'Debloat aplikacji UWP',
    status: removed > 0 ? 'success' : 'warning',
    details: message,
  }).catch(() => {});

  return {
    success: removed > 0,
    requiresAdmin: removed === 0 && failed > 0,
    message,
  };
}

// ============================================================================
// 5. TELEMETRY SCHEDULED TASKS MANAGER (Curated 11-Task Allowlist)
// ============================================================================

function splitScheduledTaskPath(fullPath: string): { taskPath: string; taskName: string } {
  const normalized = fullPath.startsWith('\\') ? fullPath : `\\${fullPath}`;
  const lastSlash = normalized.lastIndexOf('\\');
  return {
    taskPath: normalized.slice(0, lastSlash + 1),
    taskName: normalized.slice(lastSlash + 1),
  };
}

export async function getTelemetryTasks(): Promise<TelemetryTaskItem[]> {
  if (telemetryTasksCache && Date.now() - telemetryTasksCache.at < TELEMETRY_TASKS_CACHE_TTL_MS) {
    return telemetryTasksCache.data.map((t) => ({ ...t }));
  }
  if (telemetryTasksInFlight) {
    const res = await telemetryTasksInFlight;
    return res.map((t) => ({ ...t }));
  }

  telemetryTasksInFlight = fetchTelemetryTasksInternal().finally(() => {
    telemetryTasksInFlight = null;
  });

  const list = await telemetryTasksInFlight;
  return list.map((t) => ({ ...t }));
}

async function fetchTelemetryTasksInternal(): Promise<TelemetryTaskItem[]> {
  const states = await engine
    .call<Record<string, TelemetryTaskItem['state']>>('task_states', {
      paths: TELEMETRY_TASKS_CATALOG.map((t) => t.path),
    })
    .catch(() => null);

  const result = TELEMETRY_TASKS_CATALOG.map((task) => {
    const state = states?.[task.path] ?? 'Unknown';
    return {
      path: task.path,
      name: task.name,
      description: task.description,
      enabled: state === 'Ready' || state === 'Running',
      state,
    };
  });

  if (states) telemetryTasksCache = { data: result, at: Date.now() };
  return result;
}

export async function setTelemetryTask(
  taskPath: string,
  enabled: boolean
): Promise<ActionResult> {
  // Strict allowlist against TELEMETRY_TASKS_CATALOG
  const def = TELEMETRY_TASKS_CATALOG.find(
    (t) => t.path.toLowerCase() === taskPath.trim().toLowerCase()
  );
  if (!def) {
    return {
      success: false,
      message: 'Wskazane zadanie nie znajduje się na bezpiecznej liście zadań telemetrii FPSMAX.',
    };
  }

  const admin = await getAdminStatus().catch(() => ({ isAdmin: false }));
  if (!admin.isAdmin) {
    return {
      success: false,
      requiresAdmin: true,
      message: `Zmiana zadania harmonogramu „${def.name}” wymaga uprawnień administratora.`,
    };
  }

  const currentTasks = await getTelemetryTasks();
  const prev = currentTasks.find((t) => t.path === def.path);
  if (prev?.state === 'NotFound') {
    return {
      success: false,
      message: `Zadanie „${def.name}” nie występuje w tej wersji systemu Windows.`,
    };
  }

  await recordBackup({
    type: 'startup',
    targetId: `telemetry-task:${def.path}`,
    label: `Zadanie telemetrii: ${def.name}`,
    description: `Poprzedni stan: ${prev?.enabled ? 'Włączone' : 'Wyłączone'}`,
    previousState: {
      taskPath: def.path,
      enabled: prev?.enabled ?? true,
    },
  }).catch(() => {});

  const { taskPath: folderPath, taskName } = splitScheduledTaskPath(def.path);
  const cmdlet = enabled ? 'Enable-ScheduledTask' : 'Disable-ScheduledTask';
  const script = `${cmdlet} -TaskPath '${escapePsSingle(folderPath)}' -TaskName '${escapePsSingle(taskName)}' -ErrorAction Stop | Out-Null`;

  const res = await runPowerShell(script, 10000);
  if (!res.ok) {
    return {
      success: false,
      requiresAdmin: /access|denied|permission|odmowa/i.test(res.stderr),
      message: `Nie udało się ${enabled ? 'włączyć' : 'wyłączyć'} zadania „${def.name}”: ${res.stderr || 'błąd systemu'}`,
    };
  }

  telemetryTasksCache = null;
  void import('./gaming-tweaks')
    .then((m) => m.invalidateTweaksCache?.())
    .catch(() => undefined);

  const message = `Zadanie telemetrii „${def.name}” zostało ${enabled ? 'włączone' : 'wyłączone'}.`;
  await addActionLog({
    module: 'startup',
    action: enabled ? 'Włączono zadanie telemetrii' : 'Wyłączono zadanie telemetrii',
    status: 'success',
    details: message,
  }).catch(() => {});

  return { success: true, message };
}

export async function disableAllTelemetryTasks(): Promise<ActionResult> {
  const admin = await getAdminStatus().catch(() => ({ isAdmin: false }));
  if (!admin.isAdmin) {
    return {
      success: false,
      requiresAdmin: true,
      message: 'Wyłączanie zadań telemetrii Harmonogramu Windows wymaga uprawnień administratora.',
    };
  }

  const currentTasks = await getTelemetryTasks();
  const activeTasks = currentTasks.filter((t) => t.enabled);

  if (activeTasks.length === 0) {
    return {
      success: true,
      message: 'Wszystkie zadania telemetrii z katalogu FPSMAX są już wyłączone.',
    };
  }

  await recordBackup({
    type: 'startup',
    targetId: 'telemetry-tasks:all',
    label: 'Zadania telemetrii Windows (pakiet)',
    description: `Wyłączono ${activeTasks.length} aktywnych zadań telemetrii`,
    previousState: {
      tasks: activeTasks.map((t) => ({ path: t.path, enabled: true })),
    },
  }).catch(() => {});

  const itemsPs = activeTasks
    .map((t) => {
      const { taskPath, taskName } = splitScheduledTaskPath(t.path);
      return `@{ path = '${escapePsSingle(taskPath)}'; name = '${escapePsSingle(taskName)}' }`;
    })
    .join(',\n');

  const script = `
    $items = @(
      ${itemsPs}
    )
    $disabled = 0
    $failed = 0
    foreach ($it in $items) {
      try {
        Disable-ScheduledTask -TaskPath $it.path -TaskName $it.name -ErrorAction Stop | Out-Null
        $disabled++
      } catch {
        $failed++
      }
    }
    @{ disabled = $disabled; failed = $failed } | ConvertTo-Json -Compress
  `;

  const res = await runPowerShell(script, 15000);
  let disabled = 0;
  let failed = 0;
  if (res.ok && res.stdout) {
    try {
      const parsed = JSON.parse(res.stdout) as { disabled?: number; failed?: number };
      disabled = Number(parsed.disabled) || 0;
      failed = Number(parsed.failed) || 0;
    } catch {
      // Ignore
    }
  }

  if (disabled > 0) {
    telemetryTasksCache = null;
    void import('./gaming-tweaks')
      .then((m) => m.invalidateTweaksCache?.())
      .catch(() => undefined);
  }

  const message =
    disabled > 0
      ? `Wyłączono ${disabled} zadań telemetrii Windows${failed > 0 ? ` (nie udało się wyłączyć: ${failed})` : ''}.`
      : 'Nie udało się wyłączyć zadań telemetrii (sprawdź uprawnienia administratora).';

  await addActionLog({
    module: 'startup',
    action: 'Wyłączono zadania telemetrii (pakiet)',
    status: disabled > 0 ? 'success' : 'warning',
    details: message,
  }).catch(() => {});

  return {
    success: disabled > 0,
    requiresAdmin: disabled === 0 && failed > 0,
    message,
  };
}
