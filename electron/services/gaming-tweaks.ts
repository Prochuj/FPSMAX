import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  GAMING_TWEAKS,
  PROFILES,
  TELEMETRY_TASKS_CATALOG,
} from '../../src/shared/tweaks-catalog';
import type {
  ActionResult,
  BatchTweakResult,
  ProfileId,
  QuickBoostResult,
  QuickBoostState,
  TweakApplyResult,
  TweakDefinition,
  TweakState,
} from '../../src/shared/types';
import { getAdminStatus, isRunningAsAdmin } from './admin';
import {
  addActionLog,
  getBackups,
  getFpsmaxDataDir,
  recordBackup,
  restoreBackup,
  runWithWatchdog,
  type PowerSettingBackupItem,
  type RegistryBackupItem,
  type ServiceBackupItem,
} from './backup-manager';
import { engine } from './engine';
import { msiKey, pciGpus, readKeys, wmiCall, type RegValue } from './native';
import { getGpuStats, setTelemetryBoostActive } from './telemetry';

const execFileAsync = promisify(execFile);

const SCHEME_ULTIMATE = 'e9a42b02-d5df-448d-aa00-03f14749eb61';
const SCHEME_HIGH = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c';
const SCHEME_BALANCED = '381b4222-f694-41f0-9685-ff5bb260df2e';
const SCHEME_POWER_SAVER = 'a1841308-3541-4fab-bc81-f71556f20b4a';

const SUB_PROCESSOR = '54533251-82be-4824-96c1-47b60b740d00';
const SET_CPMINCORES = '0cc5b647-c1df-4637-891a-dec35c318583';

const SUB_USB = '2a737441-1930-4402-8d77-b2bebba308a3';
const SET_USB_SUSPEND = '48e6b7a6-50f5-4782-a5d4-53bb8f07e226';

const SUB_PCIE = '501a4d13-42af-4429-9fd1-a8218c268e20';
const SET_PCIE_ASPM = 'ee12f906-d277-404b-b6da-e5fa1a576df5';

const XBOX_SERVICES = [
  'XblAuthManager',
  'XblGameSave',
  'XboxNetApiSvc',
  'XboxGipSvc',
] as const;

const WIN11_CLSID_BASE =
  'HKCU\\Software\\Classes\\CLSID\\{86ca1aa0-34aa-4e8b-a509-50c905bae2a2}';
const WIN11_CLSID_INPROC = `${WIN11_CLSID_BASE}\\InprocServer32`;

interface PersistedQuickBoost extends QuickBoostState {
  backupIds?: string[];
  previousProfile?: ProfileId;
}

interface PersistedProfileState {
  activeProfile: ProfileId;
}

interface RegWriteSpec {
  key: string;
  name: string; // '' for (Default)
  type: 'REG_DWORD' | 'REG_SZ' | 'REG_QWORD';
  value: string;
  deleteValue?: boolean;
  deleteKey?: boolean;
}

let stateLoaded = false;
let stateLoadPromise: Promise<void> | null = null;
let activeProfile: ProfileId = 'balanced';
let boostState: PersistedQuickBoost = { active: false };
let tweaksCache: { data: TweakState[]; at: number } | null = null;
let tweaksInFlight: Promise<TweakState[]> | null = null;
const lastChangedMap = new Map<string, string>();

const TWEAKS_CACHE_TTL_MS = 30_000;

export function invalidateTweaksCache(): void {
  tweaksCache = null;
}

async function ensurePersistedStateLoaded(): Promise<void> {
  if (stateLoaded) return;
  if (stateLoadPromise) return stateLoadPromise;

  stateLoadPromise = (async () => {
    const dir = getFpsmaxDataDir();
    try {
      const raw = await fs.readFile(path.join(dir, 'profile-state.json'), 'utf-8');
      const parsed = JSON.parse(raw) as Partial<PersistedProfileState>;
      if (
        parsed.activeProfile === 'gaming' ||
        parsed.activeProfile === 'balanced' ||
        parsed.activeProfile === 'battery'
      ) {
        activeProfile = parsed.activeProfile;
      }
    } catch {
      // Use default
    }

    try {
      const raw = await fs.readFile(path.join(dir, 'quick-boost-state.json'), 'utf-8');
      const parsed = JSON.parse(raw) as Partial<PersistedQuickBoost>;
      boostState = {
        active: Boolean(parsed.active),
        activatedAt: parsed.activatedAt,
        lastResult: parsed.lastResult,
        backupIds: Array.isArray(parsed.backupIds) ? parsed.backupIds : [],
        previousProfile: parsed.previousProfile,
      };
      setTelemetryBoostActive(boostState.active);
    } catch {
      boostState = { active: false };
    }
    stateLoaded = true;
  })().finally(() => {
    stateLoadPromise = null;
  });

  return stateLoadPromise;
}

async function saveProfileState(): Promise<void> {
  const dir = getFpsmaxDataDir();
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'profile-state.json'),
    JSON.stringify({ activeProfile }, null, 2),
    'utf-8'
  );
}

async function saveBoostState(): Promise<void> {
  setTelemetryBoostActive(boostState.active);
  const dir = getFpsmaxDataDir();
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'quick-boost-state.json'),
    JSON.stringify(boostState, null, 2),
    'utf-8'
  );
}

async function readRegValue(key: string, name: string): Promise<RegistryBackupItem> {
  try {
    const args = name === '' ? ['query', key, '/ve'] : ['query', key, '/v', name];
    const { stdout } = await execFileAsync('reg.exe', args, {
      timeout: 4000,
      windowsHide: true,
    });
    const lines = stdout.split(/\r?\n/);
    for (const line of lines) {
      const match = line.match(/^\s+\S.*?\s+(REG_\w+)\s*(.*)$/);
      if (match) {
        const regType = match[1].trim();
        let val = match[2].trim();
        if (regType === 'REG_DWORD' && val.startsWith('0x')) {
          const parsed = parseInt(val, 16);
          if (!Number.isNaN(parsed)) val = String(parsed);
        }
        return {
          key,
          name,
          existed: true,
          type: regType,
          value: val,
        };
      }
    }
    return { key, name, existed: false };
  } catch {
    return { key, name, existed: false };
  }
}

async function applyRegSpec(spec: RegWriteSpec): Promise<void> {
  if (spec.deleteKey) {
    await execFileAsync('reg.exe', ['delete', spec.key, '/f'], {
      timeout: 5000,
      windowsHide: true,
    }).catch(() => undefined);
    return;
  }

  if (spec.deleteValue) {
    const args =
      spec.name === ''
        ? ['delete', spec.key, '/ve', '/f']
        : ['delete', spec.key, '/v', spec.name, '/f'];
    await execFileAsync('reg.exe', args, {
      timeout: 5000,
      windowsHide: true,
    }).catch(() => undefined);
    return;
  }

  const args =
    spec.name === ''
      ? ['add', spec.key, '/ve', '/t', spec.type, '/d', spec.value, '/f']
      : ['add', spec.key, '/v', spec.name, '/t', spec.type, '/d', spec.value, '/f'];

  await execFileAsync('reg.exe', args, {
    timeout: 5000,
    windowsHide: true,
  });
}

async function applyRegistryTweakWithBackup(
  tweak: TweakDefinition,
  enabled: boolean,
  specs: RegWriteSpec[]
): Promise<{ backupId: string }> {
  const prevItems = await Promise.all(
    specs.map(async (spec) => {
      const prev = await readRegValue(spec.key, spec.name);
      if (spec.deleteKey === undefined && spec.key === WIN11_CLSID_INPROC && !prev.existed) {
        prev.deleteKeyOnRestore = true;
      }
      return prev;
    })
  );

  const backup = await recordBackup({
    type: 'tweak',
    targetId: tweak.id,
    label: tweak.name,
    description: enabled
      ? `Stan przed włączeniem: ${tweak.name}`
      : `Stan przed wyłączeniem: ${tweak.name}`,
    previousState: {
      tweakId: tweak.id,
      wasEnabled: !enabled,
      registryValues: prevItems,
    },
  });

  for (const spec of specs) {
    await applyRegSpec(spec);
  }

  return { backupId: backup.id };
}

/** GUID and name as powercfg prints them, empty on failure. */
async function readActivePowerScheme(): Promise<string> {
  return execFileAsync('powercfg.exe', ['/getactivescheme'], { timeout: 4000, windowsHide: true })
    .then(({ stdout }) => stdout)
    .catch(() => '');
}

async function getActivePowerSchemeGuid(): Promise<string | null> {
  const match = (await readActivePowerScheme()).match(
    /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/
  );
  return match ? match[1].toLowerCase() : null;
}

async function queryPowerSettingAcDc(
  subgroupGuid: string,
  settingGuid: string
): Promise<{ acValue?: number; dcValue?: number }> {
  try {
    const { stdout } = await execFileAsync(
      'powercfg.exe',
      ['/query', 'SCHEME_CURRENT', subgroupGuid, settingGuid],
      { timeout: 4000, windowsHide: true }
    );
    const acMatch = stdout.match(/AC[^:\r\n]*:\s*0x([0-9a-fA-F]+)/i);
    const dcMatch = stdout.match(/DC[^:\r\n]*:\s*0x([0-9a-fA-F]+)/i);
    return {
      acValue: acMatch ? parseInt(acMatch[1], 16) : undefined,
      dcValue: dcMatch ? parseInt(dcMatch[1], 16) : undefined,
    };
  } catch {
    return {};
  }
}

async function setPowerPlan(
  target: 'ultimate' | 'balanced' | 'power_saver',
  label: string,
  targetId: string
): Promise<{ backupId?: string; activatedGuid: string }> {
  const prevGuid = await getActivePowerSchemeGuid();
  let backupId: string | undefined;

  if (prevGuid) {
    const bkp = await recordBackup({
      type: 'tweak',
      targetId,
      label,
      description: `Poprzedni plan zasilania (${prevGuid})`,
      previousState: {
        powerPlanGuid: prevGuid,
      },
    });
    backupId = bkp.id;
  }

  if (target === 'balanced') {
    await execFileAsync('powercfg.exe', ['/setactive', SCHEME_BALANCED], {
      timeout: 5000,
      windowsHide: true,
    });
    return { backupId, activatedGuid: SCHEME_BALANCED };
  }

  if (target === 'power_saver') {
    try {
      await execFileAsync('powercfg.exe', ['/setactive', SCHEME_POWER_SAVER], {
        timeout: 5000,
        windowsHide: true,
      });
      return { backupId, activatedGuid: SCHEME_POWER_SAVER };
    } catch {
      await execFileAsync('powercfg.exe', ['/setactive', SCHEME_BALANCED], {
        timeout: 5000,
        windowsHide: true,
      });
      return { backupId, activatedGuid: SCHEME_BALANCED };
    }
  }

  // target === 'ultimate'
  const { stdout: listOut } = await execFileAsync('powercfg.exe', ['/list'], {
    timeout: 5000,
    windowsHide: true,
  });

  // Look for existing Ultimate Performance scheme first
  const lines = listOut.split(/\r?\n/);
  for (const line of lines) {
    if (/ultimate|najwyższa wydajność/i.test(line)) {
      const m = line.match(
        /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/
      );
      if (m) {
        await execFileAsync('powercfg.exe', ['/setactive', m[1]], {
          timeout: 5000,
          windowsHide: true,
        });
        return { backupId, activatedGuid: m[1].toLowerCase() };
      }
    }
  }

  // Try unlocking Ultimate Performance via duplicatescheme
  try {
    const { stdout: dupOut } = await execFileAsync(
      'powercfg.exe',
      ['-duplicatescheme', SCHEME_ULTIMATE],
      { timeout: 5000, windowsHide: true }
    );
    const m = dupOut.match(
      /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/
    );
    const guid = m ? m[1] : SCHEME_ULTIMATE;
    await execFileAsync('powercfg.exe', ['/setactive', guid], {
      timeout: 5000,
      windowsHide: true,
    });
    return { backupId, activatedGuid: guid.toLowerCase() };
  } catch {
    // Fallback to High Performance (common on Modern Standby laptops)
    try {
      await execFileAsync('powercfg.exe', ['/setactive', SCHEME_HIGH], {
        timeout: 5000,
        windowsHide: true,
      });
      return { backupId, activatedGuid: SCHEME_HIGH };
    } catch {
      const { stdout: dupHigh } = await execFileAsync(
        'powercfg.exe',
        ['-duplicatescheme', SCHEME_HIGH],
        { timeout: 5000, windowsHide: true }
      );
      const m = dupHigh.match(
        /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/
      );
      const guid = m ? m[1] : SCHEME_HIGH;
      await execFileAsync('powercfg.exe', ['/setactive', guid], {
        timeout: 5000,
        windowsHide: true,
      });
      return { backupId, activatedGuid: guid.toLowerCase() };
    }
  }
}

async function applyPowerSettingTweak(
  tweak: TweakDefinition,
  enabled: boolean,
  subgroupGuid: string,
  settingGuid: string,
  acVal: number,
  dcVal: number
): Promise<{ backupId: string }> {
  const activeScheme = (await getActivePowerSchemeGuid()) || 'SCHEME_CURRENT';
  const prev = await queryPowerSettingAcDc(subgroupGuid, settingGuid);

  const settingBackup: PowerSettingBackupItem = {
    schemeGuid: activeScheme,
    subgroupGuid,
    settingGuid,
    acValue: prev.acValue,
    dcValue: prev.dcValue,
  };

  const bkp = await recordBackup({
    type: 'tweak',
    targetId: tweak.id,
    label: tweak.name,
    description: enabled
      ? `Stan zasilania przed włączeniem: ${tweak.name}`
      : `Stan zasilania przed wyłączeniem: ${tweak.name}`,
    previousState: {
      tweakId: tweak.id,
      wasEnabled: !enabled,
      powerSettings: [settingBackup],
    },
  });

  await execFileAsync(
    'powercfg.exe',
    ['/setacvalueindex', 'SCHEME_CURRENT', subgroupGuid, settingGuid, String(acVal)],
    { timeout: 5000, windowsHide: true }
  );
  await execFileAsync(
    'powercfg.exe',
    ['/setdcvalueindex', 'SCHEME_CURRENT', subgroupGuid, settingGuid, String(dcVal)],
    { timeout: 5000, windowsHide: true }
  );
  await execFileAsync('powercfg.exe', ['/setactive', 'SCHEME_CURRENT'], {
    timeout: 5000,
    windowsHide: true,
  });

  return { backupId: bkp.id };
}

const DISPLAY_CLASS =
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}';

async function readAmdAdapters(): Promise<{ key: string; ulps: RegValue | undefined }[]> {
  const [display] = await readKeys([{ key: DISPLAY_CLASS, children: true }]);
  return Object.entries(display?.children ?? {})
    .filter(([name, v]) => /^\d{4}$/.test(name) && /AMD|ATI|Radeon/i.test(`${v.providername ?? ''} ${v.driverdesc ?? ''}`))
    .map(([name, v]) => ({ key: `${DISPLAY_CLASS}\\${name}`, ulps: v.enableulps }));
}

async function readMemoryCompression(): Promise<boolean> {
  const out = await wmiCall<{ CmdletOutput?: { MemoryCompression?: boolean } }>(
    'root\\Microsoft\\Windows\\PS_MMAgent',
    'PS_MMAgent',
    'Get'
  );
  const on = out?.CmdletOutput?.MemoryCompression;
  if (typeof on !== 'boolean') throw new Error('PS_MMAgent nie podał stanu kompresji pamięci.');
  return on;
}

/** Asks the engine directly: getTelemetryTasks() may answer from a cache older than the last change. */
async function readTelemetryTaskStates(): Promise<Record<string, string>> {
  try {
    return await engine.call<Record<string, string>>('task_states', {
      paths: TELEMETRY_TASKS_CATALOG.map((t) => t.path),
    });
  } catch {
    const { getTelemetryTasks } = await import('./startup-processes');
    return Object.fromEntries((await getTelemetryTasks()).map((t) => [t.path, t.state]));
  }
}

async function hibernationFileExists(): Promise<boolean> {
  return fs.stat('C:\\hiberfil.sys').then(
    () => true,
    (err: NodeJS.ErrnoException) => err.code !== 'ENOENT'
  );
}

const HKCU_CV = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion';
const HKLM_CV = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion';
const CONTROL = 'HKLM\\SYSTEM\\CurrentControlSet\\Control';
const POLICIES = 'HKLM\\SOFTWARE\\Policies\\Microsoft';
const MM_PROFILE = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Multimedia\\SystemProfile';

const LIVE_STATE_KEYS = {
  gameBar: 'HKCU\\Software\\Microsoft\\GameBar',
  gameDvr: `${HKCU_CV}\\GameDVR`,
  gameStore: 'HKCU\\System\\GameConfigStore',
  graphics: `${CONTROL}\\GraphicsDrivers`,
  mmProfile: MM_PROFILE,
  mmGames: `${MM_PROFILE}\\Tasks\\Games`,
  mouse: 'HKCU\\Control Panel\\Mouse',
  keyboard: 'HKCU\\Control Panel\\Keyboard',
  stickyKeys: 'HKCU\\Control Panel\\Accessibility\\StickyKeys',
  desktop: 'HKCU\\Control Panel\\Desktop',
  windowMetrics: 'HKCU\\Control Panel\\Desktop\\WindowMetrics',
  kernel: `${CONTROL}\\Session Manager\\kernel`,
  sessionPower: `${CONTROL}\\Session Manager\\Power`,
  power: `${CONTROL}\\Power`,
  powerThrottling: `${CONTROL}\\Power\\PowerThrottling`,
  priority: `${CONTROL}\\PriorityControl`,
  fileSystem: `${CONTROL}\\FileSystem`,
  dwm: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\Dwm',
  backgroundApps: `${HKCU_CV}\\BackgroundAccessApplications`,
  classicMenu: WIN11_CLSID_INPROC,
  explorer: `${HKCU_CV}\\Explorer\\Advanced`,
  taskbarDev: `${HKCU_CV}\\Explorer\\Advanced\\TaskbarDeveloperSettings`,
  serialize: `${HKCU_CV}\\Explorer\\Serialize`,
  allFolders: 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\Shell\\Bags\\AllFolders\\Shell',
  themes: `${HKCU_CV}\\Themes\\Personalize`,
  advertising: `${HKCU_CV}\\AdvertisingInfo`,
  telemetry: `${POLICIES}\\Windows\\DataCollection`,
  deliveryPolicy: `${POLICIES}\\Windows\\DeliveryOptimization`,
  deliveryConfig: `${HKLM_CV}\\DeliveryOptimization\\Config`,
  windowsUpdate: `${POLICIES}\\Windows\\WindowsUpdate`,
  windowsUpdateAu: `${POLICIES}\\Windows\\WindowsUpdate\\AU`,
  copilotMachine: `${POLICIES}\\Windows\\WindowsCopilot`,
  copilotUser: 'HKCU\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsCopilot',
  windowsAi: `${POLICIES}\\Windows\\WindowsAI`,
  edge: `${POLICIES}\\Edge`,
  paint: `${HKLM_CV}\\Policies\\Paint`,
  notepad: 'HKLM\\SOFTWARE\\Policies\\WindowsNotepad',
  explorerPolicy: 'HKCU\\SOFTWARE\\Policies\\Microsoft\\Windows\\Explorer',
  widgets: `${POLICIES}\\Dsh`,
};

async function readAllTweaksLiveState(): Promise<Record<string, boolean>> {
  const ids = Object.keys(LIVE_STATE_KEYS) as (keyof typeof LIVE_STATE_KEYS)[];
  try {
    const [keys, xboxKeys, scheme, unparking, usb, aspm, compressionOff, gpus, amd, tasks, hiberFile] =
      await Promise.all([
        readKeys(Object.values(LIVE_STATE_KEYS)),
        readKeys(XBOX_SERVICES.map((svc) => `HKLM\\SYSTEM\\CurrentControlSet\\Services\\${svc}`)),
        readActivePowerScheme(),
        queryPowerSettingAcDc(SUB_PROCESSOR, SET_CPMINCORES),
        queryPowerSettingAcDc(SUB_USB, SET_USB_SUSPEND),
        queryPowerSettingAcDc(SUB_PCIE, SET_PCIE_ASPM),
        readMemoryCompression().then((on) => !on, () => false),
        pciGpus().catch(() => []),
        readAmdAdapters().catch(() => []),
        readTelemetryTaskStates().catch(() => ({})),
        hibernationFileExists(),
      ]);

    const raw = (id: (typeof ids)[number], name: string): RegValue | undefined =>
      keys[ids.indexOf(id)]?.values[name.toLowerCase()];
    /** null when the value is missing: a missing value never equals a number below. */
    const num = (id: (typeof ids)[number], name: string): number | null => {
      const v = raw(id, name);
      return v === undefined ? null : Number(v);
    };
    const str = (id: (typeof ids)[number], name: string): string => String(raw(id, name) ?? '');
    const atMost = (v: number | null, max: number): boolean => v !== null && v <= max;
    const atLeast = (v: number | null, min: number): boolean => v !== null && v >= min;

    const gameMode = num('gameBar', 'AutoGameModeEnabled');
    const hibernate = num('power', 'HibernateEnabled');
    const menuDelay = str('desktop', 'MenuShowDelay');
    const taskStates = Object.values(tasks);
    const existing = taskStates.filter((s) => s === 'Ready' || s === 'Running' || s === 'Disabled').length;
    const disabled = taskStates.filter((s) => s === 'Disabled').length;

    return {
      _hasAmdGpu: amd.length > 0,
      _hasPcieGpu: gpus.length > 0,
      'ultimate-power-plan':
        /e9a42b02-d5df-448d-aa00-03f14749eb61|8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c|Ultimate|Najwy|High performance|Wysoka wydajno/i.test(scheme),
      'cpu-core-unparking': atLeast(unparking.acValue ?? null, 100),
      'disable-usb-selective-suspend': usb.acValue === 0,
      'disable-pcie-aspm': aspm.acValue === 0,
      'disable-hibernation': hibernate === null ? !hiberFile : hibernate === 0,
      'game-mode': gameMode === null || gameMode === 1,
      'disable-game-dvr': num('gameDvr', 'AppCaptureEnabled') === 0 || num('gameStore', 'GameDVR_Enabled') === 0,
      'hardware-gpu-scheduling': num('graphics', 'HwSchMode') === 2,
      'mmcss-gaming-priority': atMost(num('mmProfile', 'SystemResponsiveness'), 10) && atLeast(num('mmGames', 'Priority'), 6),
      'disable-power-throttling': num('powerThrottling', 'PowerThrottlingOff') === 1,
      'win32-priority-separation': num('priority', 'Win32PrioritySeparation') === 38,
      'disable-mpo': num('dwm', 'OverlayTestMode') === 5,
      'gpu-msi-mode': gpus.some((g) => g.msi === true),
      'disable-sticky-keys': str('stickyKeys', 'Flags') === '506',
      'optimize-keyboard-latency': str('keyboard', 'KeyboardDelay') === '0' && str('keyboard', 'KeyboardSpeed') === '31',
      'amd-disable-ulps': amd.some((a) => a.ulps !== undefined && Number(a.ulps) === 0),
      'disable-mouse-acceleration': str('mouse', 'MouseSpeed') === '0',
      'disable-fullscreen-optimizations':
        num('gameStore', 'GameDVR_FSEBehaviorMode') === 2 && num('gameStore', 'GameDVR_HonorUserFSEBehaviorMode') === 1,
      'kernel-timer-resolution': num('kernel', 'GlobalTimerResolutionRequests') === 1,
      'disable-xbox-services': xboxKeys.filter((k) => k?.values.start === 4).length >= 2,
      'disable-ram-compression': compressionOff,
      'disable-fast-startup': num('sessionPower', 'HiberbootEnabled') === 0,
      'disable-background-apps': num('backgroundApps', 'GlobalUserDisabled') === 1,
      'disable-explorer-startup-delay': num('serialize', 'StartupDelayInMSec') === 0,
      'enable-long-paths': num('fileSystem', 'LongPathsEnabled') === 1,
      'win11-classic-context-menu': keys[ids.indexOf('classicMenu')] !== null,
      'win11-taskbar-end-task': num('taskbarDev', 'TaskbarEndTask') === 1,
      'show-file-extensions': num('explorer', 'HideFileExt') === 0,
      'show-hidden-files': num('explorer', 'Hidden') === 1,
      'disable-explorer-folder-discovery': str('allFolders', 'FolderType').toLowerCase() === 'notspecified',
      'reduce-visual-effects': num('themes', 'EnableTransparency') === 0 && str('windowMetrics', 'MinAnimate') === '0',
      'reduce-menu-show-delay': /^\d+$/.test(menuDelay) && Number(menuDelay) <= 50,
      'disable-telemetry': num('telemetry', 'AllowTelemetry') === 0,
      'disable-advertising-id': num('advertising', 'Enabled') === 0,
      'disable-telemetry-tasks': existing > 0 && disabled >= Math.ceil(existing * 0.6),
      'disable-delivery-optimization':
        num('deliveryPolicy', 'DODownloadMode') === 0 || num('deliveryConfig', 'DODownloadMode') === 0,
      'defer-windows-update-reboots': num('windowsUpdateAu', 'NoAutoRebootWithLoggedOnUsers') === 1,
      'wu-security-only':
        num('windowsUpdate', 'DeferFeatureUpdates') === 1 && atLeast(num('windowsUpdate', 'DeferFeatureUpdatesPeriodInDays'), 180),
      'wu-exclude-drivers': num('windowsUpdate', 'ExcludeWUDriversInQualityUpdate') === 1,
      'disable-windows-copilot':
        num('copilotMachine', 'TurnOffWindowsCopilot') === 1 || num('copilotUser', 'TurnOffWindowsCopilot') === 1,
      'disable-windows-recall': num('windowsAi', 'AllowRecallEnablement') === 0,
      'disable-apps-ai':
        num('edge', 'HubsSidebarEnabled') === 0 && num('paint', 'DisableCocreator') === 1 && num('notepad', 'DisableAIFeatures') === 1,
      'disable-bing-widgets':
        num('explorerPolicy', 'DisableSearchBoxSuggestions') === 1 && num('widgets', 'AllowNewsAndInterests') === 0,
    };
  } catch {
    return {};
  }
}

export async function getTweaks(): Promise<TweakState[]> {
  await ensurePersistedStateLoaded();
  if (tweaksCache && Date.now() - tweaksCache.at < TWEAKS_CACHE_TTL_MS) {
    return tweaksCache.data.map((t) => ({ ...t }));
  }
  if (tweaksInFlight) {
    const res = await tweaksInFlight;
    return res.map((t) => ({ ...t }));
  }

  tweaksInFlight = (async () => {
    const [liveMap, adminInfo] = await Promise.all([
      readAllTweaksLiveState(),
      getAdminStatus(),
    ]);

    const buildMajor = parseInt(adminInfo.osBuild.split('.')[0] || '0', 10);
    const isWin11 = !Number.isNaN(buildMajor) && buildMajor >= 22000;

    const list: TweakState[] = GAMING_TWEAKS.map((tweak) => {
      let supported = true;
      if (
        tweak.id === 'win11-classic-context-menu' ||
        tweak.id === 'win11-taskbar-end-task'
      ) {
        supported = isWin11;
      } else if (tweak.id === 'amd-disable-ulps') {
        supported = Boolean(liveMap._hasAmdGpu);
      } else if (tweak.id === 'gpu-msi-mode') {
        supported = liveMap._hasPcieGpu !== false;
      }
      return {
        ...tweak,
        enabled: Boolean(liveMap[tweak.id]),
        supported,
        lastChanged: lastChangedMap.get(tweak.id),
      };
    });

    tweaksCache = { data: list, at: Date.now() };
    return list;
  })().finally(() => {
    tweaksInFlight = null;
  });

  const list = await tweaksInFlight;
  return list.map((t) => ({ ...t }));
}

function getRegistrySpecsForTweak(id: string, enabled: boolean): RegWriteSpec[] | null {
  switch (id) {
    case 'game-mode':
      return [
        {
          key: 'HKCU\\Software\\Microsoft\\GameBar',
          name: 'AutoGameModeEnabled',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
        {
          key: 'HKCU\\Software\\Microsoft\\GameBar',
          name: 'AllowAutoGameMode',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
      ];

    case 'disable-game-dvr':
      return [
        {
          key: 'HKCU\\System\\GameConfigStore',
          name: 'GameDVR_Enabled',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\GameDVR',
          name: 'AppCaptureEnabled',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
      ];

    case 'hardware-gpu-scheduling':
      return [
        {
          key: 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers',
          name: 'HwSchMode',
          type: 'REG_DWORD',
          value: enabled ? '2' : '1',
        },
      ];

    case 'mmcss-gaming-priority':
      return [
        {
          key: 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Multimedia\\SystemProfile',
          name: 'SystemResponsiveness',
          type: 'REG_DWORD',
          value: enabled ? '10' : '20',
        },
        {
          key: 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Multimedia\\SystemProfile',
          name: 'NetworkThrottlingIndex',
          type: 'REG_DWORD',
          value: enabled ? '4294967295' : '10',
        },
        {
          key: 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Multimedia\\SystemProfile\\Tasks\\Games',
          name: 'GPU Priority',
          type: 'REG_DWORD',
          value: enabled ? '8' : '2',
        },
        {
          key: 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Multimedia\\SystemProfile\\Tasks\\Games',
          name: 'Priority',
          type: 'REG_DWORD',
          value: enabled ? '6' : '2',
        },
        {
          key: 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Multimedia\\SystemProfile\\Tasks\\Games',
          name: 'Scheduling Category',
          type: 'REG_SZ',
          value: enabled ? 'High' : 'Medium',
        },
        {
          key: 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Multimedia\\SystemProfile\\Tasks\\Games',
          name: 'SFIO Priority',
          type: 'REG_SZ',
          value: enabled ? 'High' : 'Normal',
        },
      ];

    case 'disable-windows-copilot':
      return [
        {
          key: 'HKCU\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsCopilot',
          name: 'TurnOffWindowsCopilot',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
        {
          key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsCopilot',
          name: 'TurnOffWindowsCopilot',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced',
          name: 'ShowCopilotButton',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKCU\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsAI',
          name: 'DisableClickToDo',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
        {
          key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsAI',
          name: 'DisableClickToDo',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
      ];

    case 'disable-windows-recall':
      return [
        {
          key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsAI',
          name: 'AllowRecallEnablement',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKCU\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsAI',
          name: 'DisableAIDataAnalysis',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
        {
          key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsAI',
          name: 'DisableAIDataAnalysis',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
      ];

    case 'disable-bing-widgets':
      return [
        {
          key: 'HKCU\\SOFTWARE\\Policies\\Microsoft\\Windows\\Explorer',
          name: 'DisableSearchBoxSuggestions',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Search',
          name: 'BingSearchEnabled',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Dsh',
          name: 'AllowNewsAndInterests',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced',
          name: 'TaskbarDa',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
      ];

    case 'disable-power-throttling':
      return [
        {
          key: 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Power\\PowerThrottling',
          name: 'PowerThrottlingOff',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
      ];

    case 'win32-priority-separation':
      return [
        {
          key: 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\PriorityControl',
          name: 'Win32PrioritySeparation',
          type: 'REG_DWORD',
          value: enabled ? '38' : '2',
        },
      ];

    case 'disable-mpo':
      return [
        {
          key: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\Dwm',
          name: 'OverlayTestMode',
          type: 'REG_DWORD',
          value: '5',
          deleteValue: !enabled,
        },
      ];

    case 'disable-sticky-keys':
      return [
        {
          key: 'HKCU\\Control Panel\\Accessibility\\StickyKeys',
          name: 'Flags',
          type: 'REG_SZ',
          value: enabled ? '506' : '510',
        },
        {
          key: 'HKCU\\Control Panel\\Accessibility\\Keyboard Response',
          name: 'Flags',
          type: 'REG_SZ',
          value: enabled ? '122' : '126',
        },
        {
          key: 'HKCU\\Control Panel\\Accessibility\\ToggleKeys',
          name: 'Flags',
          type: 'REG_SZ',
          value: enabled ? '58' : '62',
        },
      ];

    case 'optimize-keyboard-latency':
      return [
        {
          key: 'HKCU\\Control Panel\\Keyboard',
          name: 'KeyboardDelay',
          type: 'REG_SZ',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKCU\\Control Panel\\Keyboard',
          name: 'KeyboardSpeed',
          type: 'REG_SZ',
          value: '31',
        },
      ];

    case 'wu-security-only':
      return [
        {
          key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate',
          name: 'DeferFeatureUpdates',
          type: 'REG_DWORD',
          value: '1',
          deleteValue: !enabled,
        },
        {
          key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate',
          name: 'DeferFeatureUpdatesPeriodInDays',
          type: 'REG_DWORD',
          value: '365',
          deleteValue: !enabled,
        },
        {
          key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate',
          name: 'DeferQualityUpdates',
          type: 'REG_DWORD',
          value: '1',
          deleteValue: !enabled,
        },
        {
          key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate',
          name: 'DeferQualityUpdatesPeriodInDays',
          type: 'REG_DWORD',
          value: '4',
          deleteValue: !enabled,
        },
        {
          key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate\\AU',
          name: 'AUOptions',
          type: 'REG_DWORD',
          value: '3',
          deleteValue: !enabled,
        },
      ];

    case 'wu-exclude-drivers':
      return [
        {
          key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate',
          name: 'ExcludeWUDriversInQualityUpdate',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
        {
          key: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Device Metadata',
          name: 'PreventDeviceMetadataFromNetwork',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
      ];

    case 'show-file-extensions':
      return [
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced',
          name: 'HideFileExt',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
      ];

    case 'show-hidden-files':
      return [
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced',
          name: 'Hidden',
          type: 'REG_DWORD',
          value: enabled ? '1' : '2',
        },
      ];

    case 'disable-explorer-startup-delay':
      return [
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Serialize',
          name: 'StartupDelayInMSec',
          type: 'REG_DWORD',
          value: '0',
          deleteValue: !enabled,
        },
      ];

    case 'disable-explorer-folder-discovery':
      return [
        {
          key: 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\Shell\\Bags\\AllFolders\\Shell',
          name: 'FolderType',
          type: 'REG_SZ',
          value: 'NotSpecified',
          deleteValue: !enabled,
        },
      ];

    case 'reduce-menu-show-delay':
      return [
        {
          key: 'HKCU\\Control Panel\\Desktop',
          name: 'MenuShowDelay',
          type: 'REG_SZ',
          value: enabled ? '20' : '400',
        },
      ];

    case 'enable-long-paths':
      return [
        {
          key: 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem',
          name: 'LongPathsEnabled',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
      ];

    case 'disable-mouse-acceleration':
      return [
        {
          key: 'HKCU\\Control Panel\\Mouse',
          name: 'MouseSpeed',
          type: 'REG_SZ',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKCU\\Control Panel\\Mouse',
          name: 'MouseThreshold1',
          type: 'REG_SZ',
          value: enabled ? '0' : '6',
        },
        {
          key: 'HKCU\\Control Panel\\Mouse',
          name: 'MouseThreshold2',
          type: 'REG_SZ',
          value: enabled ? '0' : '10',
        },
      ];

    case 'disable-fullscreen-optimizations':
      return [
        {
          key: 'HKCU\\System\\GameConfigStore',
          name: 'GameDVR_FSEBehaviorMode',
          type: 'REG_DWORD',
          value: enabled ? '2' : '0',
        },
        {
          key: 'HKCU\\System\\GameConfigStore',
          name: 'GameDVR_HonorUserFSEBehaviorMode',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
        {
          key: 'HKCU\\System\\GameConfigStore',
          name: 'GameDVR_DXGIHonorFSEWindowsCompatible',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
        {
          key: 'HKCU\\System\\GameConfigStore',
          name: 'GameDVR_FSEBehavior',
          type: 'REG_DWORD',
          value: enabled ? '2' : '0',
        },
      ];

    case 'disable-fast-startup':
      return [
        {
          key: 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Power',
          name: 'HiberbootEnabled',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
      ];

    case 'disable-background-apps':
      return [
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\BackgroundAccessApplications',
          name: 'GlobalUserDisabled',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Search',
          name: 'BackgroundAppGlobalToggle',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
      ];

    case 'win11-classic-context-menu':
      return enabled
        ? [
            {
              key: WIN11_CLSID_INPROC,
              name: '',
              type: 'REG_SZ',
              value: '',
            },
          ]
        : [
            {
              key: WIN11_CLSID_BASE,
              name: '',
              type: 'REG_SZ',
              value: '',
              deleteKey: true,
            },
          ];

    case 'win11-taskbar-end-task':
      return [
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced\\TaskbarDeveloperSettings',
          name: 'TaskbarEndTask',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
      ];

    case 'reduce-visual-effects':
      return [
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize',
          name: 'EnableTransparency',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\VisualEffects',
          name: 'VisualFXSetting',
          type: 'REG_DWORD',
          value: enabled ? '3' : '0',
        },
        {
          key: 'HKCU\\Control Panel\\Desktop\\WindowMetrics',
          name: 'MinAnimate',
          type: 'REG_SZ',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\DWM',
          name: 'EnableAeroPeek',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
      ];

    case 'disable-telemetry':
      return [
        {
          key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\DataCollection',
          name: 'AllowTelemetry',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\DataCollection',
          name: 'AllowTelemetry',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Diagnostics\\DiagTrack',
          name: 'ShowedToastAtLevel',
          type: 'REG_DWORD',
          value: '1',
        },
      ];

    case 'disable-advertising-id':
      return [
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\AdvertisingInfo',
          name: 'Enabled',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\ContentDeliveryManager',
          name: 'SubscribedContent-338388Enabled',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\ContentDeliveryManager',
          name: 'SubscribedContent-338389Enabled',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\ContentDeliveryManager',
          name: 'SystemPaneSuggestionsEnabled',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\ContentDeliveryManager',
          name: 'SoftLandingEnabled',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
      ];

    case 'disable-delivery-optimization':
      return [
        {
          key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\DeliveryOptimization',
          name: 'DODownloadMode',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
        {
          key: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\DeliveryOptimization\\Config',
          name: 'DODownloadMode',
          type: 'REG_DWORD',
          value: enabled ? '0' : '1',
        },
      ];

    case 'defer-windows-update-reboots':
      return [
        {
          key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsUpdate\\AU',
          name: 'NoAutoRebootWithLoggedOnUsers',
          type: 'REG_DWORD',
          value: enabled ? '1' : '0',
        },
        {
          key: 'HKLM\\SOFTWARE\\Microsoft\\WindowsUpdate\\UX\\Settings',
          name: 'ActiveHoursStart',
          type: 'REG_DWORD',
          value: enabled ? '8' : '8',
        },
        {
          key: 'HKLM\\SOFTWARE\\Microsoft\\WindowsUpdate\\UX\\Settings',
          name: 'ActiveHoursEnd',
          type: 'REG_DWORD',
          value: enabled ? '2' : '17',
        },
      ];

    default:
      return null;
  }
}

async function applyXboxServicesTweak(
  tweak: TweakDefinition,
  enabled: boolean
): Promise<{ backupId: string }> {
  const prevServices: ServiceBackupItem[] = [];

  for (const svc of XBOX_SERVICES) {
    try {
      const reg = await readRegValue(
        `HKLM\\SYSTEM\\CurrentControlSet\\Services\\${svc}`,
        'Start'
      );
      let startType: ServiceBackupItem['startType'] = 'Manual';
      if (reg.value === '2') startType = 'Automatic';
      else if (reg.value === '4') startType = 'Disabled';

      let wasRunning = false;
      try {
        const { stdout } = await execFileAsync('sc.exe', ['query', svc], {
          timeout: 3000,
          windowsHide: true,
        });
        wasRunning = /RUNNING/i.test(stdout);
      } catch {
        wasRunning = false;
      }

      if (reg.existed) {
        prevServices.push({ name: svc, startType, wasRunning });
      }
    } catch {
      // Service may not exist on LTSC editions
    }
  }

  const bkp = await recordBackup({
    type: 'tweak',
    targetId: tweak.id,
    label: tweak.name,
    description: enabled
      ? 'Stan usług Xbox przed wstrzymaniem'
      : 'Stan usług Xbox przed przywróceniem',
    previousState: {
      tweakId: tweak.id,
      wasEnabled: !enabled,
      services: prevServices,
    },
  });

  const targetMode = enabled ? 'disabled' : 'demand';
  for (const svc of prevServices) {
    await execFileAsync('sc.exe', ['config', svc.name, 'start=', targetMode], {
      timeout: 5000,
      windowsHide: true,
    }).catch(() => undefined);
    if (enabled && svc.wasRunning) {
      await execFileAsync('sc.exe', ['stop', svc.name], {
        timeout: 5000,
        windowsHide: true,
      }).catch(() => undefined);
    }
  }

  return { backupId: bkp.id };
}

async function applyRamCompressionTweak(
  tweak: TweakDefinition,
  enabled: boolean
): Promise<{ backupId: string }> {
  const prevCompression = await readMemoryCompression().catch(() => true);

  const bkp = await recordBackup({
    type: 'tweak',
    targetId: tweak.id,
    label: tweak.name,
    description: enabled
      ? 'Stan kompresji RAM przed wyłączeniem'
      : 'Stan kompresji RAM przed włączeniem',
    previousState: {
      tweakId: tweak.id,
      wasEnabled: !enabled,
      memoryCompression: prevCompression,
    },
  });

  const psCmd = enabled ? 'Disable-MMAgent -mc' : 'Enable-MMAgent -mc';
  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
    { timeout: 10000, windowsHide: true }
  );

  return { backupId: bkp.id };
}

async function applyDisableAppsAiTweak(
  tweak: TweakDefinition,
  enabled: boolean
): Promise<{ backupId: string }> {
  const specs: RegWriteSpec[] = [
    {
      key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge',
      name: 'HubsSidebarEnabled',
      type: 'REG_DWORD',
      value: enabled ? '0' : '1',
    },
    {
      key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge',
      name: 'CopilotPageContext',
      type: 'REG_DWORD',
      value: enabled ? '0' : '1',
    },
    {
      key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge',
      name: 'NewTabPageBingChatEnabled',
      type: 'REG_DWORD',
      value: enabled ? '0' : '1',
    },
    {
      key: 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge',
      name: 'GenAILocalFoundationalModelSettings',
      type: 'REG_DWORD',
      value: enabled ? '1' : '0',
    },
    {
      key: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\Paint',
      name: 'DisableCocreator',
      type: 'REG_DWORD',
      value: enabled ? '1' : '0',
    },
    {
      key: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\Paint',
      name: 'DisableGenerativeFill',
      type: 'REG_DWORD',
      value: enabled ? '1' : '0',
    },
    {
      key: 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\Paint',
      name: 'DisableImageCreator',
      type: 'REG_DWORD',
      value: enabled ? '1' : '0',
    },
    {
      key: 'HKLM\\SOFTWARE\\Policies\\WindowsNotepad',
      name: 'DisableAIFeatures',
      type: 'REG_DWORD',
      value: enabled ? '1' : '0',
    },
  ];

  const prevItems = await Promise.all(
    specs.map((spec) => readRegValue(spec.key, spec.name))
  );

  // Safely inspect WSAIFabricSvc (ALWAYS set to Manual, NEVER Disabled!)
  const prevServices: ServiceBackupItem[] = [];
  const svcReg = await readRegValue(
    'HKLM\\SYSTEM\\CurrentControlSet\\Services\\WSAIFabricSvc',
    'Start'
  );
  if (svcReg.existed) {
    let startType: ServiceBackupItem['startType'] = 'Manual';
    if (svcReg.value === '2') startType = 'Automatic';
    else if (svcReg.value === '4') startType = 'Disabled';
    prevServices.push({ name: 'WSAIFabricSvc', startType, wasRunning: false });
  }

  const backup = await recordBackup({
    type: 'tweak',
    targetId: tweak.id,
    label: tweak.name,
    description: enabled
      ? 'Stan polityk AI (Edge/Paint/Notatnik) i WSAIFabricSvc przed wyłączeniem'
      : 'Stan polityk AI (Edge/Paint/Notatnik) przed przywróceniem',
    previousState: {
      tweakId: tweak.id,
      wasEnabled: !enabled,
      registryValues: prevItems,
      services: prevServices.length > 0 ? prevServices : undefined,
    },
  });

  for (const spec of specs) {
    await applyRegSpec(spec);
  }

  if (prevServices.length > 0 && enabled) {
    // Keep WSAIFabricSvc as Manual (demand), never Disabled
    await execFileAsync('sc.exe', ['config', 'WSAIFabricSvc', 'start=', 'demand'], {
      timeout: 5000,
      windowsHide: true,
    }).catch(() => undefined);
  }

  return { backupId: backup.id };
}

async function applyGpuMsiModeTweak(
  tweak: TweakDefinition,
  enabled: boolean
): Promise<{ backupId: string }> {
  const gpus = await pciGpus();

  if (gpus.length === 0) {
    throw new Error('Nie wykryto karty graficznej PCIe obsługującej tryb MSI.');
  }

  const specs: RegWriteSpec[] = gpus.map((gpu) => ({
    key: msiKey(gpu.pnpId),
    name: 'MSISupported',
    type: 'REG_DWORD',
    value: enabled ? '1' : '0',
  }));

  return applyRegistryTweakWithBackup(tweak, enabled, specs);
}

async function applyAmdDisableUlpsTweak(
  tweak: TweakDefinition,
  enabled: boolean
): Promise<{ backupId: string }> {
  const keys = (await readAmdAdapters()).map((a) => a.key);

  if (keys.length === 0) {
    throw new Error(
      'Nie wykryto karty graficznej AMD Radeon. Ustawienie ULPS dotyczy wyłącznie układów AMD.'
    );
  }

  const specs: RegWriteSpec[] = keys.map((key) => ({
    key,
    name: 'EnableULPS',
    type: 'REG_DWORD',
    value: enabled ? '0' : '1',
  }));

  return applyRegistryTweakWithBackup(tweak, enabled, specs);
}

async function applyHibernationTweak(
  tweak: TweakDefinition,
  enabled: boolean
): Promise<{ backupId: string }> {
  const prevReg = await readRegValue(
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Power',
    'HibernateEnabled'
  );
  const wasDisabled = prevReg.existed && prevReg.value === '0';

  const backup = await recordBackup({
    type: 'tweak',
    targetId: tweak.id,
    label: tweak.name,
    description: enabled
      ? 'Stan hibernacji Windows przed wyłączeniem (powercfg /hibernate off)'
      : 'Stan hibernacji Windows przed włączeniem (powercfg /hibernate on)',
    previousState: {
      tweakId: tweak.id,
      wasEnabled: wasDisabled,
    },
  });

  await execFileAsync('powercfg.exe', ['/hibernate', enabled ? 'off' : 'on'], {
    timeout: 8000,
    windowsHide: true,
  });

  return { backupId: backup.id };
}

async function applyTelemetryTasksTweak(
  tweak: TweakDefinition,
  enabled: boolean
): Promise<{ backupId: string }> {
  const taskPathsPs = TELEMETRY_TASKS_CATALOG.map(
    (t) => `'${t.path.replace(/'/g, "''")}'`
  ).join(',');

  // 1. Read previous states BEFORE modifying tasks
  const states = await readTelemetryTaskStates().catch(() => ({}));
  const prevStates: Record<string, string> = {};
  for (const [task, state] of Object.entries(states)) {
    if (state === 'Disabled') prevStates[task] = 'Disabled';
    else if (state === 'Ready' || state === 'Running') prevStates[task] = 'Ready';
  }

  const backup = await recordBackup({
    type: 'tweak',
    targetId: tweak.id,
    label: tweak.name,
    description: enabled
      ? 'Stan 11 zadań harmonogramu telemetrii przed wyłączeniem'
      : 'Stan 11 zadań harmonogramu telemetrii przed przywróceniem',
    previousState: {
      tweakId: tweak.id,
      wasEnabled: !enabled,
      telemetryTaskStates: prevStates,
    },
  });

  // 2. Now toggle the scheduled tasks
  const actionCmd = enabled ? 'Disable-ScheduledTask' : 'Enable-ScheduledTask';
  const applyScript = `
foreach ($full in @(${taskPathsPs})) {
  $idx = $full.LastIndexOf('\\')
  if ($idx -gt 0) {
    $tp = $full.Substring(0, $idx + 1)
    $tn = $full.Substring($idx + 1)
    try {
      ${actionCmd} -TaskPath $tp -TaskName $tn -ErrorAction Stop | Out-Null
    } catch {}
  }
}
`;

  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', applyScript],
    { timeout: 12000, windowsHide: true }
  );

  return { backupId: backup.id };
}

export async function setTweak(
  id: string,
  enabled: boolean
): Promise<TweakApplyResult> {
  await ensurePersistedStateLoaded();
  const tweak = GAMING_TWEAKS.find((t) => t.id === id);
  if (!tweak) {
    return {
      id,
      enabled,
      success: false,
      message: `Nieznana optymalizacja: ${id}.`,
    };
  }

  if (tweak.requiresAdmin) {
    const isAdmin = await isRunningAsAdmin();
    if (!isAdmin) {
      await addActionLog({
        module: 'gaming',
        action: tweak.name,
        status: 'warning',
        details: 'Wymagane uprawnienia administratora.',
      });
      return {
        id,
        enabled: !enabled,
        success: false,
        requiresAdmin: true,
        message: `Zmiana „${tweak.name}” wymaga uprawnień administratora. Kliknij „Uruchom jako Administrator”.`,
      };
    }
  }

  try {
    let backupId: string | undefined;

    await runWithWatchdog(`tweak:${id}`, async () => {
      if (id === 'ultimate-power-plan') {
        const res = await setPowerPlan(
          enabled ? 'ultimate' : 'balanced',
          tweak.name,
          tweak.id
        );
        backupId = res.backupId;
        return;
      }

      if (id === 'cpu-core-unparking') {
        const res = await applyPowerSettingTweak(
          tweak,
          enabled,
          SUB_PROCESSOR,
          SET_CPMINCORES,
          enabled ? 100 : 5,
          enabled ? 100 : 5
        );
        backupId = res.backupId;
        return;
      }

      if (id === 'disable-usb-selective-suspend') {
        const res = await applyPowerSettingTweak(
          tweak,
          enabled,
          SUB_USB,
          SET_USB_SUSPEND,
          enabled ? 0 : 1,
          enabled ? 0 : 1
        );
        backupId = res.backupId;
        return;
      }

      if (id === 'disable-pcie-aspm') {
        const res = await applyPowerSettingTweak(
          tweak,
          enabled,
          SUB_PCIE,
          SET_PCIE_ASPM,
          enabled ? 0 : 1,
          enabled ? 0 : 2
        );
        backupId = res.backupId;
        return;
      }

      if (id === 'kernel-timer-resolution') {
        const res = await applyRegistryTweakWithBackup(tweak, enabled, [
          {
            key: 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\kernel',
            name: 'GlobalTimerResolutionRequests',
            type: 'REG_DWORD',
            value: enabled ? '1' : '0',
          },
        ]);
        backupId = res.backupId;
        // Also engage active timer resolution via game-booster service if available
        try {
          const booster = await import('./game-booster');
          await booster.setKernelTimerResolution(enabled);
        } catch {
          // Non-fatal if game-booster unavailable
        }
        return;
      }

      if (id === 'disable-xbox-services') {
        const res = await applyXboxServicesTweak(tweak, enabled);
        backupId = res.backupId;
        return;
      }

      if (id === 'disable-ram-compression') {
        const res = await applyRamCompressionTweak(tweak, enabled);
        backupId = res.backupId;
        return;
      }

      if (id === 'disable-apps-ai') {
        const res = await applyDisableAppsAiTweak(tweak, enabled);
        backupId = res.backupId;
        return;
      }

      if (id === 'gpu-msi-mode') {
        const res = await applyGpuMsiModeTweak(tweak, enabled);
        backupId = res.backupId;
        return;
      }

      if (id === 'amd-disable-ulps') {
        const res = await applyAmdDisableUlpsTweak(tweak, enabled);
        backupId = res.backupId;
        return;
      }

      if (id === 'disable-hibernation') {
        const res = await applyHibernationTweak(tweak, enabled);
        backupId = res.backupId;
        return;
      }

      if (id === 'disable-telemetry-tasks') {
        const res = await applyTelemetryTasksTweak(tweak, enabled);
        backupId = res.backupId;
        return;
      }

      const specs = getRegistrySpecsForTweak(id, enabled);
      if (!specs) {
        throw new Error(`Brak handlera dla optymalizacji ${id}`);
      }
      const res = await applyRegistryTweakWithBackup(tweak, enabled, specs);
      backupId = res.backupId;

      // Refresh per-user desktop parameters for mouse/keyboard/visual/accessibility tweaks
      if (
        id === 'disable-mouse-acceleration' ||
        id === 'reduce-visual-effects' ||
        id === 'disable-sticky-keys' ||
        id === 'optimize-keyboard-latency' ||
        id === 'reduce-menu-show-delay'
      ) {
        await execFileAsync(
          'rundll32.exe',
          ['user32.dll,UpdatePerUserSystemParameters', '1', 'True'],
          { timeout: 3000, windowsHide: true }
        ).catch(() => undefined);
      }
    });

    invalidateTweaksCache();
    if (id === 'gpu-msi-mode') {
      void import('./bios-hardware')
        .then((m) => m.invalidateBiosHardwareCache?.())
        .catch(() => undefined);
    }
    lastChangedMap.set(id, new Date().toISOString());

    await addActionLog({
      module: 'gaming',
      action: `${enabled ? 'Włączono' : 'Wyłączono'}: ${tweak.name}`,
      status: 'success',
      details: backupId
        ? `Zastosowano pomyślnie (kopia: ${backupId}).`
        : 'Zastosowano pomyślnie.',
    });

    const rebootNote =
      tweak.requiresReboot && enabled
        ? ' Zmiana będzie w pełni aktywna po ponownym uruchomieniu komputera.'
        : '';

    return {
      id,
      enabled,
      success: true,
      requiresReboot: tweak.requiresReboot,
      backupId,
      message: `${enabled ? 'Włączono' : 'Wyłączono'}: „${tweak.name}”.${rebootNote}`,
    };
  } catch (err: unknown) {
    const details = err instanceof Error ? err.message : String(err);
    await addActionLog({
      module: 'gaming',
      action: `Błąd: ${tweak.name}`,
      status: 'error',
      details,
    });
    return {
      id,
      enabled: !enabled,
      success: false,
      message: `Nie udało się zmienić „${tweak.name}”: ${details}`,
    };
  }
}

export async function applyRecommendedTweaks(
  tweakIds?: string[]
): Promise<BatchTweakResult> {
  const current = await getTweaks();
  const targetSet =
    tweakIds && tweakIds.length > 0
      ? new Set(tweakIds)
      : new Set(GAMING_TWEAKS.filter((t) => t.recommended).map((t) => t.id));

  const results: TweakApplyResult[] = [];
  let applied = 0;
  let failed = 0;
  let skipped = 0;

  for (const tweak of current) {
    if (!targetSet.has(tweak.id)) continue;
    if (!tweak.supported || tweak.enabled) {
      skipped += 1;
      continue;
    }
    const res = await setTweak(tweak.id, true);
    results.push(res);
    if (res.success) applied += 1;
    else failed += 1;
  }

  const adminSkipped = results.some((r) => r.requiresAdmin);
  const message =
    failed === 0
      ? `Zastosowano ${applied} rekomendowanych optymalizacji (pominięto już aktywne: ${skipped}).`
      : `Zastosowano ${applied} optymalizacji, pominięto ${skipped}, błędy: ${failed}${adminSkipped ? ' (uruchom jako Administrator dla pełnego zestawu)' : ''}.`;

  await addActionLog({
    module: 'gaming',
    action: 'Zastosuj rekomendowane optymalizacje',
    status: failed === 0 ? 'success' : applied > 0 ? 'warning' : 'error',
    details: message,
  });

  return { applied, failed, skipped, results, message };
}

export async function applyNvidiaGamingProfile(): Promise<ActionResult> {
  const gpus = await getGpuStats();
  const hasNvidia = gpus.some((g) => g.vendor === 'NVIDIA');
  if (!hasNvidia) {
    return {
      success: false,
      message:
        'Nie wykryto karty graficznej NVIDIA na tym komputerze. Profil NVIDIA jest przeznaczony dla układów GeForce/RTX.',
    };
  }

  const isAdmin = await isRunningAsAdmin();
  if (!isAdmin) {
    return {
      success: false,
      requiresAdmin: true,
      message:
        'Zastosowanie profilu gamingowego NVIDIA wymaga uprawnień administratora. Kliknij „Uruchom jako Administrator”.',
    };
  }

  const specs: RegWriteSpec[] = [
    {
      key: 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\nvlddmkm\\Global\\NVTweak',
      name: 'DisplayPowerSaving',
      type: 'REG_DWORD',
      value: '0',
    },
    {
      key: 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\nvlddmkm\\Global\\NVTweak',
      name: 'PowerMizerEnable',
      type: 'REG_DWORD',
      value: '1',
    },
    {
      key: 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\nvlddmkm\\Global\\NVTweak',
      name: 'PowerMizerLevel',
      type: 'REG_DWORD',
      value: '1',
    },
    {
      key: 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\nvlddmkm\\Global\\NVTweak',
      name: 'PowerMizerLevelAC',
      type: 'REG_DWORD',
      value: '1',
    },
    {
      key: 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers',
      name: 'HwSchMode',
      type: 'REG_DWORD',
      value: '2',
    },
    {
      key: 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers',
      name: 'TdrDelay',
      type: 'REG_DWORD',
      value: '10',
    },
    {
      key: 'HKLM\\SOFTWARE\\NVIDIA Corporation\\Global\\FTS',
      name: 'EnableRID44231',
      type: 'REG_DWORD',
      value: '0',
    },
    {
      key: 'HKLM\\SOFTWARE\\NVIDIA Corporation\\Global\\FTS',
      name: 'EnableRID64640',
      type: 'REG_DWORD',
      value: '0',
    },
    {
      key: 'HKLM\\SOFTWARE\\NVIDIA Corporation\\Global\\FTS',
      name: 'EnableRID66610',
      type: 'REG_DWORD',
      value: '0',
    },
  ];

  try {
    const prevItems = await Promise.all(
      specs.map((spec) => readRegValue(spec.key, spec.name))
    );

    const backup = await recordBackup({
      type: 'tweak',
      targetId: 'nvidia-gaming-profile',
      label: 'Profil NVIDIA pod maksymalne FPS',
      description: 'Kopia ustawień sterownika NVIDIA (PowerMizer, HAGS, telemetria)',
      previousState: {
        registryValues: prevItems,
      },
    });

    for (const spec of specs) {
      await applyRegSpec(spec);
    }

    invalidateTweaksCache();
    await addActionLog({
      module: 'gaming',
      action: 'Profil NVIDIA Gaming',
      status: 'success',
      details: `Zastosowano profil NVIDIA (kopia: ${backup.id}).`,
    });

    return {
      success: true,
      requiresReboot: true,
      message:
        'Zastosowano profil NVIDIA pod maksymalne FPS (Preferuj maks. wydajność, HAGS, wyłączona telemetria NV). Kopia zapasowa została zapisana.',
    };
  } catch (err: unknown) {
    const details = err instanceof Error ? err.message : String(err);
    await addActionLog({
      module: 'gaming',
      action: 'Błąd profilu NVIDIA Gaming',
      status: 'error',
      details,
    });
    return {
      success: false,
      message: 'Nie udało się zastosować profilu NVIDIA.',
      details,
    };
  }
}

export async function getActiveProfile(): Promise<ProfileId> {
  await ensurePersistedStateLoaded();
  return activeProfile;
}

export async function applyProfile(profileId: ProfileId): Promise<ActionResult> {
  await ensurePersistedStateLoaded();
  const profile = PROFILES.find((p) => p.id === profileId);
  if (!profile) {
    return {
      success: false,
      message: `Nieznany profil: ${profileId}.`,
    };
  }

  const isAdmin = await isRunningAsAdmin();
  const currentTweaks = await getTweaks();
  let applied = 0;
  let skippedAdmin = 0;

  // Apply power plan
  if (isAdmin) {
    await setPowerPlan(profile.powerPlan, `Profil: ${profile.name}`, `profile:${profileId}`).catch(
      () => undefined
    );
  }

  const desiredSet = new Set(profile.enabledTweaks);
  const disableWhenNotDesired = new Set([
    'ultimate-power-plan',
    'cpu-core-unparking',
    'disable-usb-selective-suspend',
    'disable-pcie-aspm',
    'reduce-visual-effects',
  ]);

  for (const tweak of currentTweaks) {
    if (!tweak.supported) continue;
    const shouldEnable = desiredSet.has(tweak.id);

    if (shouldEnable && !tweak.enabled) {
      if (tweak.requiresAdmin && !isAdmin) {
        skippedAdmin += 1;
        continue;
      }
      const res = await setTweak(tweak.id, true);
      if (res.success) applied += 1;
    } else if (!shouldEnable && tweak.enabled && disableWhenNotDesired.has(tweak.id)) {
      if (tweak.requiresAdmin && !isAdmin) {
        skippedAdmin += 1;
        continue;
      }
      const res = await setTweak(tweak.id, false);
      if (res.success) applied += 1;
    }
  }

  // Best-effort network tweaks for profile
  if (isAdmin && profile.enabledNetworkTweaks.length > 0) {
    try {
      const netMod = await import('./network-optimizer');
      for (const netId of profile.enabledNetworkTweaks) {
        await netMod.setNetworkTweak(netId, true).catch(() => undefined);
      }
    } catch {
      // Ignore if unavailable
    }
  }

  activeProfile = profileId;
  await saveProfileState();
  invalidateTweaksCache();

  const msg =
    skippedAdmin > 0
      ? `Aktywowano profil „${profile.name}” (zastosowano ${applied} zmian; ${skippedAdmin} wymaga uruchomienia jako Administrator).`
      : `Aktywowano profil „${profile.name}” (zastosowano ${applied} zmian).`;

  await addActionLog({
    module: 'profile',
    action: `Profil: ${profile.name}`,
    status: skippedAdmin > 0 ? 'warning' : 'success',
    details: msg,
  });

  return {
    success: true,
    requiresAdmin: skippedAdmin > 0 ? true : undefined,
    message: msg,
  };
}

export async function getQuickBoostState(): Promise<QuickBoostState> {
  await ensurePersistedStateLoaded();
  return {
    active: boostState.active,
    activatedAt: boostState.activatedAt,
    lastResult: boostState.lastResult,
  };
}

async function trimRamFallbackMb(): Promise<number> {
  const beforeFree = os.freemem();
  const psScript = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class FpsmaxMemTrim {
  [DllImport("psapi.dll")]
  public static extern bool EmptyWorkingSet(IntPtr hProcess);
}
"@ -ErrorAction SilentlyContinue
$skip = @('System','Idle','Registry','smss','csrss','wininit','services','lsass','svchost','dwm','MsMpEng','SecurityHealthService','explorer')
Get-Process -ErrorAction SilentlyContinue | Where-Object { $skip -notcontains $_.ProcessName -and $_.WorkingSet64 -gt 20MB } | ForEach-Object {
  try { [void][FpsmaxMemTrim]::EmptyWorkingSet($_.Handle) } catch {}
}
`;
  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
    { timeout: 6000, windowsHide: true }
  ).catch(() => undefined);

  const afterFree = os.freemem();
  return Math.max(0, Math.round((afterFree - beforeFree) / (1024 * 1024)));
}

async function flushDnsForBoost(): Promise<boolean> {
  try {
    const { flushDns } = await import('./network-optimizer');
    return (await flushDns()).success;
  } catch {
    return false;
  }
}

async function boostRamMb(): Promise<number> {
  try {
    const { boostRam } = await import('./startup-processes');
    return Math.max(0, Math.round((await boostRam()).freedBytes / (1024 * 1024)));
  } catch {
    return trimRamFallbackMb();
  }
}

let tempCleanup: Promise<number> | null = null;

/** One walk at a time: it can outlive the boost that started it. */
function cleanTempForBoost(): Promise<number> {
  tempCleanup ??= import('./disk-cleaner')
    .then(({ cleanJunk }) => cleanJunk(['user-temp']))
    .then((res) => res.freedBytes)
    .catch(() => 0)
    .finally(() => {
      tempCleanup = null;
    });
  return tempCleanup;
}

export async function runQuickBoost(): Promise<QuickBoostResult> {
  await ensurePersistedStateLoaded();
  const startedAt = Date.now();
  const isAdmin = await isRunningAsAdmin();
  const details: string[] = [];

  // Independent of the tweaks, so they run alongside them. TEMP can hold hundreds of thousands
  // of files (half a minute of walking), so the boost never waits for it.
  let cleanedJunkBytes: number | null = null;
  void cleanTempForBoost().then((bytes) => {
    cleanedJunkBytes = bytes;
  });
  const sideJobs = Promise.all([flushDnsForBoost(), boostRamMb()]);

  // Apply safe gaming tweaks (only those not already enabled, recording backupIds for revert!)
  const userSafeIds = [
    'game-mode',
    'disable-game-dvr',
    'disable-mouse-acceleration',
    'disable-background-apps',
    'reduce-visual-effects',
  ];
  const adminSafeIds = [
    'ultimate-power-plan',
    'cpu-core-unparking',
    'mmcss-gaming-priority',
    'disable-delivery-optimization',
  ];
  const targetIds = isAdmin ? [...adminSafeIds, ...userSafeIds] : userSafeIds;

  const currentTweaks = await getTweaks();
  let tweaksApplied = 0;

  for (const tweakId of targetIds) {
    const state = currentTweaks.find((t) => t.id === tweakId);
    if (!state || !state.supported || state.enabled) continue;
    const res = await setTweak(tweakId, true);
    if (res.success) {
      tweaksApplied += 1;
      if (res.backupId) {
        // Saved per tweak and appended to earlier runs, so a crash or a second boost stays revertible
        boostState = {
          ...boostState,
          active: true,
          backupIds: [...(boostState.backupIds ?? []), res.backupId],
        };
        await saveBoostState();
      }
    }
  }
  details.push(
    tweaksApplied > 0
      ? `Aktywowano ${tweaksApplied} optymalizacji gamingowych${isAdmin ? ' (w tym plan zasilania i CPU)' : ' (tryb użytkownika)'}.`
      : 'Wszystkie bezpieczne optymalizacje 1-Klik Boost były już aktywne.'
  );

  const [dnsFlushed, freedRamMb] = await sideJobs;
  const freedTempBytes = cleanedJunkBytes as number | null;
  if (dnsFlushed) {
    details.push('Wyczyszczono pamięć podręczną DNS (ipconfig /flushdns).');
  }
  if (freedTempBytes === null) {
    details.push('Pliki tymczasowe czyszczą się dalej w tle.');
  } else if (freedTempBytes > 0) {
    details.push(`Usunięto ${(freedTempBytes / (1024 * 1024)).toFixed(1)} MB plików tymczasowych.`);
  }
  if (freedRamMb > 0) {
    details.push(`Zwolniono ~${freedRamMb} MB pamięci RAM z procesów tła.`);
  }

  const durationMs = Date.now() - startedAt;
  const summary = `1-Klik Boost zakończony w ${(durationMs / 1000).toFixed(1)} s — ${tweaksApplied} zmian, ${freedRamMb} MB RAM, ${freedTempBytes === null ? 'TEMP czyści się w tle' : `${(freedTempBytes / (1024 * 1024)).toFixed(1)} MB TEMP`}.`;

  const result: QuickBoostResult = {
    success: true,
    freedRamMb,
    cleanedJunkBytes: freedTempBytes ?? 0,
    dnsFlushed,
    tweaksApplied,
    durationMs,
    summary,
    details,
  };

  boostState = {
    active: true,
    activatedAt: new Date().toISOString(),
    lastResult: result,
    backupIds: boostState.backupIds ?? [],
    previousProfile: activeProfile,
  };
  await saveBoostState();
  invalidateTweaksCache();

  await addActionLog({
    module: 'gaming',
    action: '1-Klik Boost',
    status: 'success',
    details: summary,
  });

  return result;
}

export async function revertQuickBoost(): Promise<ActionResult> {
  await ensurePersistedStateLoaded();

  if (!boostState.active) {
    return {
      success: true,
      message: '1-Klik Boost nie jest obecnie aktywny.',
    };
  }

  const pending = new Set((await getBackups()).filter((b) => !b.restored).map((b) => b.id));
  const idsToRestore = (boostState.backupIds ?? []).filter((id) => pending.has(id)).reverse();
  const failedIds: string[] = [];
  let restored = 0;
  let needsAdmin = false;

  for (const bkpId of idsToRestore) {
    const res = await restoreBackup(bkpId);
    if (res.success) {
      restored += 1;
    } else {
      failedIds.push(bkpId);
      if (res.requiresAdmin) needsAdmin = true;
    }
  }

  const failed = failedIds.length;
  boostState =
    failed > 0
      ? { ...boostState, backupIds: failedIds.reverse() }
      : { active: false, backupIds: [] };
  await saveBoostState();
  invalidateTweaksCache();

  const message =
    failed === 0
      ? `Cofnięto 1-Klik Boost i przywrócono stan sprzed optymalizacji (${restored} zmian).`
      : `Przywrócono ${restored} zmian z 1-Klik Boost, pominięto ${failed}${needsAdmin ? ' (uruchom jako Administrator)' : ''}.`;

  await addActionLog({
    module: 'gaming',
    action: 'Cofnij 1-Klik Boost',
    status: failed === 0 ? 'success' : 'warning',
    details: message,
  });

  return {
    success: failed === 0 || restored > 0,
    requiresAdmin: needsAdmin || undefined,
    message,
  };
}
