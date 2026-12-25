import { app, dialog, type BrowserWindow } from 'electron';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ActionLogEntry,
  ActionResult,
  AppSettings,
  BackupEntry,
  ExportProfileResult,
  ImportProfileResult,
  ProfileExportData,
  ProfileId,
  WatchdogStatus,
} from '../../src/shared/types';
import { isRunningAsAdmin } from './admin';

const execFileAsync = promisify(execFile);

// Restoring goes through the same setters as the UI; without this they would
// record "backups" of the very change being undone, and restoring those re-applies it.
const restoreContext = new AsyncLocalStorage<boolean>();

const MAX_BACKUPS = 500;
const MAX_LOGS = 500;

export interface RegistryBackupItem {
  key: string;
  name: string; // empty string '' represents (Default)
  existed: boolean;
  type?: string; // REG_DWORD, REG_SZ, REG_QWORD, REG_BINARY, etc.
  value?: string;
  deleteKeyOnRestore?: boolean;
}

export interface PowerSettingBackupItem {
  schemeGuid: string;
  subgroupGuid: string;
  settingGuid: string;
  acValue?: number;
  dcValue?: number;
}

export interface ServiceBackupItem {
  name: string;
  startType: 'Automatic' | 'Manual' | 'Disabled' | string;
  wasRunning?: boolean;
}

export interface DnsBackupItem {
  adapterName: string;
  servers: string[];
  isDhcp?: boolean;
}

let loaded = false;
let loadPromise: Promise<void> | null = null;
let backupsCache: BackupEntry[] = [];
let logsCache: ActionLogEntry[] = [];
let watchdogCache: WatchdogStatus = {
  enabled: true,
  activeStep: null,
  disabledSteps: [],
  lastRollbackReason: null,
};
let persistChain: Promise<void> = Promise.resolve();
let backupsDirty = false;
let logsDirty = false;
let flushTimer: NodeJS.Timeout | null = null;
const PERSIST_DEBOUNCE_MS = 250;

export function getFpsmaxDataDir(): string {
  try {
    return path.join(app.getPath('appData'), 'FPSMAX');
  } catch {
    const base =
      process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(base, 'FPSMAX');
  }
}

function getFilePath(filename: string): string {
  return path.join(getFpsmaxDataDir(), filename);
}

async function ensureDir(): Promise<void> {
  await fs.mkdir(getFpsmaxDataDir(), { recursive: true });
}

function enqueuePersist(task: () => Promise<void>): Promise<void> {
  persistChain = persistChain
    .then(task)
    .catch(() => {
      // Non-fatal persistence error; state stays consistent in memory
    });
  return persistChain;
}

async function readJsonFile<T>(filename: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(getFilePath(filename), 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Damaged backups must never read as "no backups": the next write would erase them for good. */
async function readBackups(): Promise<BackupEntry[]> {
  for (const filename of ['backups.json', 'backups.json.bak']) {
    const full = getFilePath(filename);
    try {
      const parsed = JSON.parse(await fs.readFile(full, 'utf-8')) as unknown;
      if (Array.isArray(parsed)) return parsed as BackupEntry[];
      throw new Error('not an array');
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      await fs.rename(full, `${full}.corrupt-${Date.now()}`).catch(() => undefined);
    }
  }
  return [];
}

async function writeJsonFile(
  filename: string,
  data: unknown,
  compact = false
): Promise<void> {
  await ensureDir();
  const fullPath = getFilePath(filename);
  const tmpPath = `${fullPath}.tmp`;
  const serialized = compact ? JSON.stringify(data) : JSON.stringify(data, null, 2);
  await fs.writeFile(tmpPath, serialized, { encoding: 'utf-8', flush: true });
  if (filename === 'backups.json') {
    await fs.copyFile(fullPath, `${fullPath}.bak`).catch(() => undefined);
  }
  try {
    await fs.rename(tmpPath, fullPath);
  } catch {
    await fs.writeFile(fullPath, serialized, 'utf-8');
    await fs.unlink(tmpPath).catch(() => undefined);
  }
}

function enqueueBackupWrite(): Promise<void> {
  backupsDirty = true;
  return flushPendingPersistence();
}

function scheduleCoalescedPersist(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushPendingPersistence();
  }, PERSIST_DEBOUNCE_MS);
}

export async function flushPendingPersistence(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  const writeBackups = backupsDirty;
  const writeLogs = logsDirty;
  backupsDirty = false;
  logsDirty = false;

  if (writeBackups) {
    const snap = [...backupsCache];
    void enqueuePersist(() => writeJsonFile('backups.json', snap, true));
  }
  if (writeLogs) {
    const snap = [...logsCache];
    void enqueuePersist(() => writeJsonFile('logs.json', snap, true));
  }
  await persistChain;
}

/** For will-quit: the process exits before any pending async write could finish. */
export function flushPendingPersistenceSync(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  try {
    mkdirSync(getFpsmaxDataDir(), { recursive: true });
    if (backupsDirty) writeFileSync(getFilePath('backups.json'), JSON.stringify(backupsCache), 'utf-8');
    if (logsDirty) writeFileSync(getFilePath('logs.json'), JSON.stringify(logsCache), 'utf-8');
    backupsDirty = false;
    logsDirty = false;
  } catch {
    // Nothing left to do during shutdown
  }
}

async function ensureLoaded(): Promise<void> {
  if (loaded) return;
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    await ensureDir().catch(() => undefined);

    const [bkp, lgs, wd] = await Promise.all([
      readBackups(),
      readJsonFile<ActionLogEntry[]>('logs.json', []),
      readJsonFile<Partial<WatchdogStatus>>('watchdog.json', {}),
    ]);

    backupsCache = bkp;
    if (Array.isArray(lgs)) {
      logsCache = lgs.slice(0, MAX_LOGS);
    }
    watchdogCache = {
      enabled: wd.enabled ?? true,
      activeStep: null, // Any stale activeStep from an unclean exit becomes a rollback note
      disabledSteps: Array.isArray(wd.disabledSteps) ? wd.disabledSteps : [],
      lastRollbackReason: wd.lastRollbackReason ?? null,
    };

    if (wd.activeStep) {
      if (!watchdogCache.disabledSteps.includes(wd.activeStep)) {
        watchdogCache.disabledSteps.push(wd.activeStep);
      }
      watchdogCache.lastRollbackReason = `Krok „${wd.activeStep}” został przerwany nieoczekiwanym zamknięciem i tymczasowo zablokowany przez Strażnika.`;
      void enqueuePersist(() => writeJsonFile('watchdog.json', watchdogCache));
    }

    loaded = true;
  })().finally(() => {
    loadPromise = null;
  });

  return loadPromise;
}

function escapePsSingle(value: string): string {
  return value.replace(/'/g, "''");
}

function isValidGuid(value: string): boolean {
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
    value
  );
}

async function restoreRegistryItem(item: RegistryBackupItem): Promise<void> {
  if (!item.key) return;

  if (item.deleteKeyOnRestore && !item.existed) {
    await execFileAsync('reg.exe', ['delete', item.key, '/f'], {
      timeout: 5000,
      windowsHide: true,
    }).catch(() => undefined);
    return;
  }

  if (!item.existed) {
    const args =
      item.name === ''
        ? ['delete', item.key, '/ve', '/f']
        : ['delete', item.key, '/v', item.name, '/f'];
    await execFileAsync('reg.exe', args, {
      timeout: 5000,
      windowsHide: true,
    }).catch(() => undefined);
    return;
  }

  const regType = item.type || 'REG_SZ';
  const regVal = item.value ?? '';
  const args =
    item.name === ''
      ? ['add', item.key, '/ve', '/t', regType, '/d', regVal, '/f']
      : ['add', item.key, '/v', item.name, '/t', regType, '/d', regVal, '/f'];

  await execFileAsync('reg.exe', args, {
    timeout: 5000,
    windowsHide: true,
  });
}

async function restorePowerSetting(item: PowerSettingBackupItem): Promise<void> {
  const scheme = item.schemeGuid || 'SCHEME_CURRENT';
  if (typeof item.acValue === 'number' && Number.isFinite(item.acValue)) {
    await execFileAsync(
      'powercfg.exe',
      [
        '/setacvalueindex',
        scheme,
        item.subgroupGuid,
        item.settingGuid,
        String(item.acValue),
      ],
      { timeout: 5000, windowsHide: true }
    );
  }
  if (typeof item.dcValue === 'number' && Number.isFinite(item.dcValue)) {
    await execFileAsync(
      'powercfg.exe',
      [
        '/setdcvalueindex',
        scheme,
        item.subgroupGuid,
        item.settingGuid,
        String(item.dcValue),
      ],
      { timeout: 5000, windowsHide: true }
    );
  }
  await execFileAsync('powercfg.exe', ['/setactive', scheme], {
    timeout: 5000,
    windowsHide: true,
  }).catch(() => undefined);
}

async function restoreServiceItem(item: ServiceBackupItem): Promise<void> {
  if (!item.name || !/^[A-Za-z0-9_.-]+$/.test(item.name)) return;
  const startLower = String(item.startType || 'Manual').toLowerCase();
  let scMode = 'demand';
  if (startLower.startsWith('auto')) scMode = 'auto';
  else if (startLower.startsWith('dis')) scMode = 'disabled';

  await execFileAsync('sc.exe', ['config', item.name, `start=`, scMode], {
    timeout: 6000,
    windowsHide: true,
  });

  if (item.wasRunning) {
    await execFileAsync('sc.exe', ['start', item.name], {
      timeout: 6000,
      windowsHide: true,
    }).catch(() => undefined);
  }
}

async function restoreDnsItem(item: DnsBackupItem): Promise<void> {
  if (!item.adapterName) return;
  if (item.isDhcp || !item.servers || item.servers.length === 0) {
    await execFileAsync(
      'netsh.exe',
      ['interface', 'ip', 'set', 'dns', `name=${item.adapterName}`, 'source=dhcp'],
      { timeout: 6000, windowsHide: true }
    );
    return;
  }

  await execFileAsync(
    'netsh.exe',
    [
      'interface',
      'ip',
      'set',
      'dns',
      `name=${item.adapterName}`,
      'source=static',
      `address=${item.servers[0]}`,
      'validate=no',
    ],
    { timeout: 6000, windowsHide: true }
  );

  for (let i = 1; i < item.servers.length; i += 1) {
    await execFileAsync(
      'netsh.exe',
      [
        'interface',
        'ip',
        'add',
        'dns',
        `name=${item.adapterName}`,
        `address=${item.servers[i]}`,
        `index=${i + 1}`,
        'validate=no',
      ],
      { timeout: 6000, windowsHide: true }
    ).catch(() => undefined);
  }
}

export async function runWithWatchdog<T>(
  stepId: string,
  fn: () => Promise<T>,
  timeoutMs = 15000
): Promise<T> {
  await ensureLoaded();

  if (watchdogCache.enabled && watchdogCache.disabledSteps.includes(stepId)) {
    throw new Error(
      `Krok „${stepId}” został zablokowany przez Strażnika Systemu po wcześniejszym błędzie. Zresetuj blokady w zakładce Bezpieczeństwo.`
    );
  }

  watchdogCache.activeStep = stepId;
  await enqueuePersist(() => writeJsonFile('watchdog.json', watchdogCache));

  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      fn(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Przekroczono limit czasu (${timeoutMs} ms) dla kroku „${stepId}”.`));
        }, timeoutMs);
      }),
    ]);

    watchdogCache.activeStep = null;
    await enqueuePersist(() => writeJsonFile('watchdog.json', watchdogCache));
    return result;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const isTimeout = /limit czasu|timeout/i.test(msg);
    watchdogCache.activeStep = null;

    if (watchdogCache.enabled && isTimeout) {
      if (!watchdogCache.disabledSteps.includes(stepId)) {
        watchdogCache.disabledSteps.push(stepId);
      }
      watchdogCache.lastRollbackReason = msg;
    }
    await enqueuePersist(() => writeJsonFile('watchdog.json', watchdogCache));
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function createRestorePoint(
  description?: string
): Promise<ActionResult> {
  await ensureLoaded();
  const isAdmin = await isRunningAsAdmin();
  const label = (description?.trim() || 'FPSMAX — Punkt przywracania').slice(0, 96);

  if (!isAdmin) {
    await addActionLog({
      module: 'backup',
      action: 'Punkt przywracania Windows',
      status: 'warning',
      details: 'Pominięto — wymagane uprawnienia administratora.',
    });
    return {
      success: false,
      requiresAdmin: true,
      message:
        'Tworzenie punktu przywracania Windows wymaga uprawnień administratora. Kliknij „Uruchom jako Administrator”.',
    };
  }

  const safeDesc = escapePsSingle(label.replace(/[\r\n]/g, ' '));
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    `Checkpoint-Computer -Description '${safeDesc}' -RestorePointType 'MODIFY_SETTINGS'`,
  ].join('; ');

  try {
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        psScript,
      ],
      {
        timeout: 45000,
        windowsHide: true,
      }
    );

    await recordBackup({
      type: 'restore-point',
      targetId: 'windows-restore-point',
      label,
      description: 'Punkt przywracania systemu Windows (VSS)',
      previousState: {
        restorePointDescription: label,
      },
    });

    await addActionLog({
      module: 'backup',
      action: 'Punkt przywracania Windows',
      status: 'success',
      details: `Utworzono punkt przywracania: ${label}`,
    });

    return {
      success: true,
      message: `Utworzono punkt przywracania systemu Windows: „${label}”.`,
    };
  } catch (err: unknown) {
    const raw =
      typeof err === 'object' && err !== null && 'stderr' in err
        ? `${String((err as { stderr?: unknown }).stderr ?? '')} ${
            err instanceof Error ? err.message : ''
          }`
        : err instanceof Error
          ? err.message
          : String(err);

    let friendly = 'Nie udało się utworzyć punktu przywracania systemu Windows.';
    if (/1058|disabled|wyłączon|not enabled|protection/i.test(raw)) {
      friendly =
        'Ochrona systemu (Przywracanie systemu) jest wyłączona na dysku C:. Włącz ją w ustawieniach Windows (SystemPropertiesProtection.exe), aby tworzyć punkty przywracania.';
    } else if (/1440|24\s*hour|already been created|frequency|częstotliw/i.test(raw)) {
      friendly =
        'Windows pozwala domyślnie na 1 punkt przywracania na 24 godziny — świeży punkt został już utworzony wcześniej dzisiaj.';
    }

    await addActionLog({
      module: 'backup',
      action: 'Punkt przywracania Windows',
      status: 'error',
      details: friendly,
    });

    return {
      success: false,
      message: friendly,
      details: raw.trim().slice(0, 400),
    };
  }
}

export async function getBackups(): Promise<BackupEntry[]> {
  await ensureLoaded();
  return backupsCache.map((entry) => ({ ...entry }));
}

export async function recordBackup(
  entry: Omit<BackupEntry, 'id' | 'timestamp'>
): Promise<BackupEntry> {
  await ensureLoaded();
  const created: BackupEntry = {
    ...entry,
    id: `bkp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
  };
  if (restoreContext.getStore()) return created;
  backupsCache.unshift(created);
  if (backupsCache.length > MAX_BACKUPS) {
    // Drop already-undone entries first: the oldest live ones hold the user's original settings
    const doneIdx = backupsCache.map((b) => Boolean(b.restored)).lastIndexOf(true);
    if (doneIdx > 0) backupsCache.splice(doneIdx, 1);
  }
  // The caller changes the system right after this returns, so the backup has to be on disk by then.
  await enqueueBackupWrite();
  return created;
}

export function restoreBackup(id: string): Promise<ActionResult> {
  return restoreContext.run(true, () => restoreBackupInner(id));
}

/** Entries that only store the previous on/off state are undone by the module that made the change. */
async function restoreThroughOwner(entry: BackupEntry): Promise<ActionResult | null> {
  const prev = entry.previousState ?? {};
  const enabled = typeof prev.enabled === 'boolean' ? prev.enabled : null;

  if (entry.type === 'game-config') {
    const { hasGameBackup, restoreGameConfig } = await import('./games-library');
    if (!hasGameBackup(entry.targetId)) return { success: true, message: '' }; // already undone on the games page
    return restoreGameConfig(entry.targetId);
  }

  if (entry.type === 'service') {
    const startType = prev.startType;
    if (startType !== 'Automatic' && startType !== 'Manual' && startType !== 'Disabled') return null;
    const { setWindowsService } = await import('./startup-processes');
    const res = await setWindowsService(entry.targetId, startType);
    if (res.success && prev.wasRunning) {
      await execFileAsync('sc.exe', ['start', entry.targetId], {
        timeout: 6000,
        windowsHide: true,
      }).catch(() => undefined);
    }
    return res;
  }

  if (entry.targetId === 'telemetry-tasks:all' && Array.isArray(prev.tasks)) {
    const { setTelemetryTask } = await import('./startup-processes');
    for (const task of prev.tasks as Array<{ path: string; enabled: boolean }>) {
      const res = await setTelemetryTask(task.path, task.enabled);
      if (!res.success) return res;
    }
    return { success: true, message: '' };
  }

  if (enabled === null) return null;

  if (entry.type === 'startup') {
    const mod = await import('./startup-processes');
    return typeof prev.taskPath === 'string'
      ? mod.setTelemetryTask(prev.taskPath, enabled)
      : mod.setStartupItem(entry.targetId, enabled);
  }

  if (entry.type === 'network') {
    const mod = await import('./network-optimizer');
    return entry.targetId === 'hosts-telemetry-blocker'
      ? mod.setHostsBlocker(enabled)
      : mod.setNetworkTweak(entry.targetId, enabled);
  }

  if (entry.type === 'tweak' && entry.targetId === 'disable-hibernation') {
    const { setHibernationEnabled } = await import('./disk-cleaner');
    return setHibernationEnabled(enabled);
  }

  return null;
}

async function restoreBackupInner(id: string): Promise<ActionResult> {
  await ensureLoaded();
  const entry = backupsCache.find((b) => b.id === id);
  if (!entry) {
    return {
      success: false,
      message: `Nie znaleziono kopii zapasowej o identyfikatorze ${id}.`,
    };
  }

  if (entry.type === 'restore-point') {
    try {
      const child = spawn('rstrui.exe', [], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
      return {
        success: true,
        message:
          'Otwarto kreator Przywracania systemu Windows (rstrui.exe), aby przywrócić wybrany punkt.',
      };
    } catch {
      return {
        success: false,
        message:
          'Punkty przywracania systemu Windows (VSS) należy przywrócić za pomocą narzędzia systemowego „Przywracanie systemu” (rstrui.exe).',
      };
    }
  }

  const prev = entry.previousState ?? {};
  const isAdmin = await isRunningAsAdmin();
  let actionsExecuted = 0;

  try {
    // 1. Registry array
    if (Array.isArray(prev.registryValues)) {
      const items = prev.registryValues as RegistryBackupItem[];
      const needsAdmin = items.some(
        (it) => typeof it.key === 'string' && /^HKLM|^HKEY_LOCAL_MACHINE/i.test(it.key)
      );
      if (needsAdmin && !isAdmin) {
        return {
          success: false,
          requiresAdmin: true,
          message:
            'Przywrócenie tej kopii wymaga uprawnień administratora (klucze HKLM). Kliknij „Uruchom jako Administrator”.',
        };
      }
      for (const item of items) {
        await restoreRegistryItem(item);
        actionsExecuted += 1;
      }
    } else if (typeof prev.key === 'string' && typeof prev.name === 'string') {
      // Single flat registry record compatibility
      const single: RegistryBackupItem = {
        key: prev.key,
        name: prev.name,
        existed: Boolean(prev.existed),
        type: typeof prev.type === 'string' ? prev.type : undefined,
        value: prev.value !== undefined ? String(prev.value) : undefined,
      };
      if (/^HKLM|^HKEY_LOCAL_MACHINE/i.test(single.key) && !isAdmin) {
        return {
          success: false,
          requiresAdmin: true,
          message:
            'Przywrócenie tej kopii wymaga uprawnień administratora. Kliknij „Uruchom jako Administrator”.',
        };
      }
      await restoreRegistryItem(single);
      actionsExecuted += 1;
    }

    // 2. Power plan GUID
    if (typeof prev.powerPlanGuid === 'string' && isValidGuid(prev.powerPlanGuid)) {
      await execFileAsync('powercfg.exe', ['/setactive', prev.powerPlanGuid], {
        timeout: 5000,
        windowsHide: true,
      });
      actionsExecuted += 1;
    }

    // 3. Powercfg individual AC/DC settings
    if (Array.isArray(prev.powerSettings)) {
      if (!isAdmin) {
        return {
          success: false,
          requiresAdmin: true,
          message:
            'Przywrócenie ustawień zasilania wymaga uprawnień administratora. Kliknij „Uruchom jako Administrator”.',
        };
      }
      for (const ps of prev.powerSettings as PowerSettingBackupItem[]) {
        await restorePowerSetting(ps);
        actionsExecuted += 1;
      }
    }

    // 4. Windows services (structured array or flat fields)
    if (Array.isArray(prev.services)) {
      if (!isAdmin) {
        return {
          success: false,
          requiresAdmin: true,
          message:
            'Przywrócenie usług Windows wymaga uprawnień administratora. Kliknij „Uruchom jako Administrator”.',
        };
      }
      for (const svc of prev.services as ServiceBackupItem[]) {
        await restoreServiceItem(svc);
        actionsExecuted += 1;
      }
    } else if (typeof prev.serviceName === 'string' && typeof prev.startType === 'string') {
      if (!isAdmin) {
        return {
          success: false,
          requiresAdmin: true,
          message:
            'Przywrócenie usługi Windows wymaga uprawnień administratora. Kliknij „Uruchom jako Administrator”.',
        };
      }
      await restoreServiceItem({
        name: prev.serviceName,
        startType: prev.startType,
        wasRunning: Boolean(prev.wasRunning),
      });
      actionsExecuted += 1;
    }

    // 5. RAM Compression (MMAgent)
    if (typeof prev.memoryCompression === 'boolean') {
      if (!isAdmin) {
        return {
          success: false,
          requiresAdmin: true,
          message:
            'Przywrócenie kompresji pamięci RAM wymaga uprawnień administratora. Kliknij „Uruchom jako Administrator”.',
        };
      }
      const cmd = prev.memoryCompression ? 'Enable-MMAgent -mc' : 'Disable-MMAgent -mc';
      await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
        { timeout: 10000, windowsHide: true }
      );
      actionsExecuted += 1;
    }

    // 6. DNS settings (structured or flat)
    if (prev.dns && typeof prev.dns === 'object') {
      if (!isAdmin) {
        return {
          success: false,
          requiresAdmin: true,
          message:
            'Przywrócenie ustawień DNS wymaga uprawnień administratora. Kliknij „Uruchom jako Administrator”.',
        };
      }
      await restoreDnsItem(prev.dns as DnsBackupItem);
      actionsExecuted += 1;
    } else if (typeof prev.adapterName === 'string') {
      if (!isAdmin) {
        return {
          success: false,
          requiresAdmin: true,
          message:
            'Przywrócenie ustawień DNS wymaga uprawnień administratora. Kliknij „Uruchom jako Administrator”.',
        };
      }
      const servers = Array.isArray(prev.dnsServers)
        ? (prev.dnsServers as string[])
        : [];
      await restoreDnsItem({
        adapterName: prev.adapterName,
        servers,
        isDhcp: Boolean(prev.isDhcp) || servers.length === 0,
      });
      actionsExecuted += 1;
    }

    // 7. Fallback via tweak toggle if only tweakId/wasEnabled was saved
    if (
      actionsExecuted === 0 &&
      entry.type === 'tweak' &&
      typeof prev.wasEnabled === 'boolean'
    ) {
      const { setTweak } = await import('./gaming-tweaks');
      const res = await setTweak(entry.targetId, prev.wasEnabled);
      if (!res.success) {
        return {
          success: false,
          requiresAdmin: res.requiresAdmin,
          message: res.message,
        };
      }
      actionsExecuted += 1;
    }

    if (
      actionsExecuted === 0 &&
      entry.type === 'network' &&
      typeof prev.wasEnabled === 'boolean'
    ) {
      const { setNetworkTweak } = await import('./network-optimizer');
      const res = await setNetworkTweak(entry.targetId, prev.wasEnabled);
      if (!res.success) {
        return {
          success: false,
          requiresAdmin: res.requiresAdmin,
          message: res.message,
        };
      }
      actionsExecuted += 1;
    }

    if (actionsExecuted === 0) {
      const res = await restoreThroughOwner(entry);
      if (!res?.success) {
        return {
          success: false,
          requiresAdmin: res?.requiresAdmin,
          message: res?.message || `Kopii „${entry.label}” nie da się przywrócić automatycznie.`,
        };
      }
      actionsExecuted += 1;
    }

    entry.restored = true;
    backupsDirty = true;
    scheduleCoalescedPersist();

    if (entry.type === 'tweak') {
      void import('./gaming-tweaks')
        .then((m) => m.invalidateTweaksCache?.())
        .catch(() => undefined);
    } else if (entry.type === 'network' || entry.type === 'dns') {
      void import('./network-optimizer')
        .then((m) => m.invalidateNetworkCaches?.())
        .catch(() => undefined);
    }

    await addActionLog({
      module: 'backup',
      action: `Przywrócono: ${entry.label}`,
      status: 'success',
      details: `Przywrócono ${actionsExecuted} parametr(ów) z kopii ${entry.id}.`,
    });

    return {
      success: true,
      message: `Przywrócono poprzedni stan dla: „${entry.label}”.`,
    };
  } catch (err: unknown) {
    const details = err instanceof Error ? err.message : String(err);
    await addActionLog({
      module: 'backup',
      action: `Błąd przywracania: ${entry.label}`,
      status: 'error',
      details,
    });
    return {
      success: false,
      message: `Nie udało się przywrócić kopii „${entry.label}”.`,
      details,
    };
  }
}

export async function restoreAllBackups(): Promise<ActionResult> {
  await ensureLoaded();
  const candidates = backupsCache.filter(
    (b) => !b.restored && b.type !== 'restore-point'
  );

  if (candidates.length === 0) {
    return {
      success: true,
      message: 'Brak aktywnych zmian FPSMAX do przywrócenia.',
    };
  }

  // Restore newest-to-oldest (already sorted newest first) so earlier snapshots win cleanly
  let restored = 0;
  let failed = 0;
  let needsAdmin = false;

  for (const bkp of candidates) {
    const res = await restoreBackup(bkp.id);
    if (res.success) {
      restored += 1;
    } else {
      failed += 1;
      if (res.requiresAdmin) needsAdmin = true;
    }
  }

  await addActionLog({
    module: 'backup',
    action: 'Przywróć wszystkie zmiany',
    status: failed === 0 ? 'success' : restored > 0 ? 'warning' : 'error',
    details: `Przywrócono ${restored} kopii, niepowodzeń: ${failed}.`,
  });

  if (failed > 0 && restored === 0) {
    return {
      success: false,
      requiresAdmin: needsAdmin,
      message: needsAdmin
        ? 'Nie udało się przywrócić zmian — uruchom FPSMAX jako Administrator i spróbuj ponownie.'
        : 'Nie udało się przywrócić zapisanych kopii zapasowych.',
    };
  }

  return {
    success: failed === 0,
    requiresAdmin: needsAdmin || undefined,
    message:
      failed === 0
        ? `Przywrócono wszystkie zmiany FPSMAX (${restored} wpisów).`
        : `Przywrócono ${restored} zmian, pominięto ${failed}${needsAdmin ? ' (wymagane uprawnienia administratora)' : ''}.`,
  };
}

export async function getWatchdogStatus(): Promise<WatchdogStatus> {
  await ensureLoaded();
  return {
    ...watchdogCache,
    disabledSteps: [...watchdogCache.disabledSteps],
  };
}

export async function resetWatchdogBlocks(): Promise<ActionResult> {
  await ensureLoaded();
  watchdogCache.disabledSteps = [];
  watchdogCache.lastRollbackReason = null;
  watchdogCache.activeStep = null;
  await enqueuePersist(() => writeJsonFile('watchdog.json', watchdogCache));

  await addActionLog({
    module: 'backup',
    action: 'Reset Strażnika Systemu',
    status: 'info',
    details: 'Wyczyszczono listę zablokowanych kroków Strażnika Systemu.',
  });

  return {
    success: true,
    message: 'Zresetowano blokady Strażnika Systemu.',
  };
}

export async function getActionLogs(): Promise<ActionLogEntry[]> {
  await ensureLoaded();
  return logsCache.map((entry) => ({ ...entry }));
}

export async function addActionLog(
  entry: Omit<ActionLogEntry, 'id' | 'timestamp'>
): Promise<ActionLogEntry> {
  await ensureLoaded();
  const created: ActionLogEntry = {
    ...entry,
    id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
  };
  logsCache.unshift(created);
  if (logsCache.length > MAX_LOGS) {
    logsCache = logsCache.slice(0, MAX_LOGS);
  }
  logsDirty = true;
  scheduleCoalescedPersist();
  return created;
}

export async function exportProfile(
  window?: BrowserWindow | null
): Promise<ExportProfileResult> {
  await ensureLoaded();
  const dateTag = new Date().toISOString().slice(0, 10);
  const dialogOptions: Electron.SaveDialogOptions = {
    title: 'Eksportuj profil optymalizacji FPSMAX',
    defaultPath: path.join(os.homedir(), 'Desktop', `fpsmax-profil-${dateTag}.json`),
    filters: [{ name: 'Profil FPSMAX (JSON)', extensions: ['json'] }],
  };

  const result = window
    ? await dialog.showSaveDialog(window, dialogOptions)
    : await dialog.showSaveDialog(dialogOptions);

  if (result.canceled || !result.filePath) {
    return {
      success: false,
      message: 'Anulowano eksport profilu.',
    };
  }

  try {
    const [{ getTweaks, getActiveProfile }, networkMod, settings] = await Promise.all([
      import('./gaming-tweaks'),
      import('./network-optimizer').catch(() => null),
      readJsonFile<Partial<AppSettings>>('settings.json', {}),
    ]);

    const [tweaks, activeProfile, netTweaks] = await Promise.all([
      getTweaks(),
      getActiveProfile(),
      networkMod ? networkMod.getNetworkTweaks().catch(() => []) : Promise.resolve([]),
    ]);

    const payload: ProfileExportData = {
      version: '1.0.0',
      exportedAt: new Date().toISOString(),
      appName: 'FPSMAX',
      activeProfile,
      enabledTweaks: tweaks.filter((t) => t.enabled).map((t) => t.id),
      enabledNetworkTweaks: netTweaks.filter((t) => t.enabled).map((t) => t.id),
      theme: settings.theme,
    };

    await fs.writeFile(result.filePath, JSON.stringify(payload, null, 2), 'utf-8');

    await addActionLog({
      module: 'profile',
      action: 'Eksport profilu',
      status: 'success',
      details: `Zapisano profil (${payload.enabledTweaks.length} optymalizacji) w ${result.filePath}`,
    });

    return {
      success: true,
      filePath: result.filePath,
      message: `Wyeksportowano profil FPSMAX (${payload.enabledTweaks.length} optymalizacji systemowych).`,
    };
  } catch (err: unknown) {
    const details = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      message: 'Nie udało się zapisać pliku profilu.',
      details,
    };
  }
}

export async function importProfile(
  window?: BrowserWindow | null
): Promise<ImportProfileResult> {
  await ensureLoaded();
  const dialogOptions: Electron.OpenDialogOptions = {
    title: 'Importuj profil optymalizacji FPSMAX',
    properties: ['openFile'],
    filters: [{ name: 'Profil FPSMAX (JSON)', extensions: ['json'] }],
  };

  const result = window
    ? await dialog.showOpenDialog(window, dialogOptions)
    : await dialog.showOpenDialog(dialogOptions);

  if (result.canceled || result.filePaths.length === 0) {
    return {
      success: false,
      message: 'Anulowano import profilu.',
    };
  }

  const filePath = result.filePaths[0];
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<ProfileExportData>;

    if (parsed.appName !== 'FPSMAX' || !Array.isArray(parsed.enabledTweaks)) {
      return {
        success: false,
        message: 'Wybrany plik nie jest prawidłowym profilem FPSMAX.',
      };
    }

    const [{ setTweak, applyProfile }, networkMod] = await Promise.all([
      import('./gaming-tweaks'),
      import('./network-optimizer').catch(() => null),
    ]);

    let appliedCount = 0;
    let failedCount = 0;
    let needsAdmin = false;

    for (const tweakId of parsed.enabledTweaks) {
      if (typeof tweakId !== 'string') continue;
      const res = await setTweak(tweakId, true);
      if (res.success) {
        appliedCount += 1;
      } else {
        failedCount += 1;
        if (res.requiresAdmin) needsAdmin = true;
      }
    }

    if (networkMod && Array.isArray(parsed.enabledNetworkTweaks)) {
      for (const netId of parsed.enabledNetworkTweaks) {
        if (typeof netId !== 'string') continue;
        const res = await networkMod
          .setNetworkTweak(netId, true)
          .catch(() => ({ success: false, requiresAdmin: false }));
        if (res.success) {
          appliedCount += 1;
        } else {
          failedCount += 1;
          if (res.requiresAdmin) needsAdmin = true;
        }
      }
    }

    if (
      parsed.activeProfile === 'gaming' ||
      parsed.activeProfile === 'balanced' ||
      parsed.activeProfile === 'battery'
    ) {
      await applyProfile(parsed.activeProfile as ProfileId).catch(() => undefined);
    }

    await addActionLog({
      module: 'profile',
      action: 'Import profilu',
      status: failedCount === 0 ? 'success' : 'warning',
      details: `Zaimportowano z ${path.basename(filePath)}: zastosowano ${appliedCount}, pominięto ${failedCount}.`,
    });

    return {
      success: appliedCount > 0 || failedCount === 0,
      appliedCount,
      requiresAdmin: needsAdmin || undefined,
      message:
        failedCount === 0
          ? `Zaimportowano profil FPSMAX — zastosowano ${appliedCount} optymalizacji.`
          : `Zastosowano ${appliedCount} optymalizacji, pominięto ${failedCount}${needsAdmin ? ' (wymagane uprawnienia administratora)' : ''}.`,
    };
  } catch (err: unknown) {
    const details = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      message: 'Nie udało się odczytać lub przetworzyć pliku profilu JSON.',
      details,
    };
  }
}
