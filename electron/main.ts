import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  session,
  shell,
  Tray,
} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type {
  ActionResult,
  AppSettings,
  AutoBoostConfig,
  CpuAffinityProfile,
  DnsPresetId,
  GameOptimizeOptions,
  GpuLiveStats,
  LegacyPanelId,
  OverlayConfig,
  ProcessPriorityLevel,
  ProfileId,
  ShortcutGroup,
  SystemTelemetry,
} from '../src/shared/types';

// backend-system services
import { THEMES } from '../src/shared/tweaks-catalog';
import { getAdminStatus, getLaunchPath, relaunchAsAdmin } from './services/admin';
import {
  disposeTelemetry,
  getGpuStats,
  getTelemetry,
  openDisplaySettings,
  runHealthAudit,
  setTelemetryPaused,
} from './services/telemetry';
import {
  applyNvidiaGamingProfile,
  applyProfile,
  applyRecommendedTweaks,
  getActiveProfile,
  getQuickBoostState,
  getTweaks,
  revertQuickBoost,
  runQuickBoost,
  setTweak,
} from './services/gaming-tweaks';
import {
  createRestorePoint,
  exportProfile,
  flushPendingPersistenceSync,
  getActionLogs,
  getBackups,
  getWatchdogStatus,
  importProfile,
  resetWatchdogBlocks,
  restoreAllBackups,
  restoreBackup,
} from './services/backup-manager';

// backend-games services
import {
  launchGame,
  optimizeGame,
  restoreGameConfig,
  scanInstalledGames,
} from './services/games-library';
import * as gameBoosterService from './services/game-booster';
import {
  emergencyRevertAutoBoost,
  getAutoBoostStatus,
  initGameBooster,
  setKernelTimerResolution,
  testAutoBoost,
  updateAutoBoostConfig,
} from './services/game-booster';
import { checkForUpdates, getUpdateState, initUpdater, installUpdate } from './services/updater';
import { getBiosHardwareInfo, restartToUefi } from './services/bios-hardware';
import {
  exportDiagnosticReport,
  openLegacyPanel,
  rebuildIconCache,
  repairWinget,
  resetWindowsUpdate,
  restartExplorer,
  runDismRepair,
  runSfcScan,
} from './services/rescue-toolkit';

// backend-clean-net services
import {
  analyzeDisk,
  cleanJunk,
  cleanShaderCache,
  deleteToRecycleBin,
  getDriveHealth,
  getHibernationInfo,
  openInExplorer,
  optimizeDrives,
  runWinSxSCleanup,
  scanDuplicates,
  scanJunk,
  scanLargeFiles,
  setHibernationEnabled,
} from './services/disk-cleaner';
import {
  getWingetStatus,
  installWingetApps,
  upgradeAllWingetApps,
} from './services/winget-manager';
import {
  cleanProgramLeftovers,
  getInstalledPrograms,
  scanProgramLeftovers,
  uninstallProgram,
} from './services/uninstaller';
import {
  addGameQosRule,
  benchmarkDns,
  flushDns,
  getHostsBlockerStatus,
  getNetworkAdapters,
  getNetworkTweaks,
  getQosRules,
  pingCustomHost,
  removeGameQosRule,
  renewIp,
  resetNetworkStack,
  setDnsPreset,
  setHostsBlocker,
  setNetworkTweak,
  testLatency,
  testOptimalMtu,
} from './services/network-optimizer';
import {
  boostRam,
  closeBackgroundProcesses,
  disableAllTelemetryTasks,
  getBackgroundCleanupTargets,
  getDebloatApps,
  getManagedServices,
  getProcesses,
  getStartupItems,
  getTelemetryTasks,
  killProcess,
  removeDebloatApps,
  resumeProcess,
  setProcessAffinity,
  setProcessPriority,
  setStartupItem,
  setTelemetryTask,
  setWindowsService,
  suspendProcess,
} from './services/startup-processes';

// Chromium & V8 RAM/CPU optimizations (must run before app.whenReady())
// Keep hardware acceleration & WebGL2 enabled for acrylic glass, transparent overlay, and GPU benchmark.
app.commandLine.appendSwitch(
  'disable-features',
  [
    'SpareRendererForSitePerProcess',
    'BackForwardCache',
    'AutofillServerCommunication',
    'Translate',
    'HardwareMediaKeyHandling',
    'MediaRouter',
    'GlobalMediaControls',
    'OptimizationHints',
    'InterestFeedContentSuggestions',
    'SpellCheck',
    'PictureInPicture',
    'AudioServiceOutOfProcess',
  ].join(',')
);
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-domain-reliability');
app.commandLine.appendSwitch('disable-sync');
app.commandLine.appendSwitch('disable-default-apps');
app.commandLine.appendSwitch('disable-extensions');
app.commandLine.appendSwitch('disable-speech-api');
app.commandLine.appendSwitch('disable-print-preview');
app.commandLine.appendSwitch('disable-breakpad');
app.commandLine.appendSwitch('no-pings');
app.commandLine.appendSwitch('disable-site-isolation-trials');
app.commandLine.appendSwitch('disk-cache-size', String(16 * 1024 * 1024));
app.commandLine.appendSwitch('media-cache-size', String(1 * 1024 * 1024));
app.commandLine.appendSwitch('gpu-program-cache-size-kb', '2048');
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=256');

let mainWindow: BrowserWindow | null = null;
let overlayWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let ipcHandlersRegistered = false;
let isMainWindowVisible = false;
let lastSentMainVisibility: boolean | null = null;
let idleTrimTimer: NodeJS.Timeout | null = null;
let lastTelemetrySnapshot: SystemTelemetry | null = null;
let lastGpuStatsSnapshot: GpuLiveStats[] | null = null;
let overlayDisplayListenerAttached = false;
let trayMenuBuilding = false;

let cachedUserDataDir: string | null = null;
let persistFlushTimer: NodeJS.Timeout | null = null;
let dirtySettings = false;
let dirtyOverlay = false;
let dirtyShortcuts = false;

const DEFAULT_SETTINGS: AppSettings = {
  theme: 'emerald-obsidian',
  glassMode: false,
  minimizeToTray: true,
  startWithWindows: false,
  startupAnimation: true,
  autoStartBoost: false,
  sidebarCollapsed: false,
  language: 'pl',
  overlayHotkey: 'Alt+I',
};

const DEFAULT_OVERLAY: OverlayConfig = {
  visible: false,
  interactive: false,
  showHud: true,
  showCpu: true,
  showGpu: true,
  showRam: true,
  showPing: true,
  showClock: true,
  hudPosition: 'top-left',
  hudOpacity: 0.85,
  crosshair: {
    enabled: false,
    style: 'cross',
    color: '#10B981',
    size: 12,
    thickness: 2,
    gap: 4,
    opacity: 0.9,
    outline: true,
  },
};

let appSettings: AppSettings = { ...DEFAULT_SETTINGS };
let overlayConfig: OverlayConfig = {
  ...DEFAULT_OVERLAY,
  crosshair: { ...DEFAULT_OVERLAY.crosshair },
};
let shortcutGroups: ShortcutGroup[] = [];

function getUserDataDir(): string {
  if (cachedUserDataDir) return cachedUserDataDir;
  const dir = path.join(app.getPath('appData'), 'FPSMAX');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  cachedUserDataDir = dir;
  return dir;
}

function loadPersistedState(): void {
  const dir = getUserDataDir();
  try {
    const settingsPath = path.join(dir, 'settings.json');
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as Partial<AppSettings>;
      appSettings = { ...DEFAULT_SETTINGS, ...parsed };
    }
  } catch {
    appSettings = { ...DEFAULT_SETTINGS };
  }

  try {
    const overlayPath = path.join(dir, 'overlay.json');
    if (fs.existsSync(overlayPath)) {
      const parsed = JSON.parse(fs.readFileSync(overlayPath, 'utf-8')) as Partial<OverlayConfig>;
      overlayConfig = {
        ...DEFAULT_OVERLAY,
        ...parsed,
        visible: false,
        crosshair: {
          ...DEFAULT_OVERLAY.crosshair,
          ...(parsed.crosshair ?? {}),
        },
      };
    }
  } catch {
    overlayConfig = {
      ...DEFAULT_OVERLAY,
      crosshair: { ...DEFAULT_OVERLAY.crosshair },
    };
  }

  try {
    const shortcutsPath = path.join(dir, 'shortcuts.json');
    if (fs.existsSync(shortcutsPath)) {
      const parsed = JSON.parse(fs.readFileSync(shortcutsPath, 'utf-8')) as ShortcutGroup[];
      if (Array.isArray(parsed)) {
        shortcutGroups = parsed;
      }
    }
  } catch {
    shortcutGroups = [];
  }
}

function scheduleStateFlush(): void {
  if (persistFlushTimer) return;
  persistFlushTimer = setTimeout(() => {
    persistFlushTimer = null;
    const dir = getUserDataDir();
    if (dirtySettings) {
      dirtySettings = false;
      const payload = JSON.stringify(appSettings, null, 2);
      void fs.promises.writeFile(path.join(dir, 'settings.json'), payload, 'utf-8').catch(() => {});
    }
    if (dirtyOverlay) {
      dirtyOverlay = false;
      const payload = JSON.stringify(overlayConfig, null, 2);
      void fs.promises.writeFile(path.join(dir, 'overlay.json'), payload, 'utf-8').catch(() => {});
    }
    if (dirtyShortcuts) {
      dirtyShortcuts = false;
      const payload = JSON.stringify(shortcutGroups, null, 2);
      void fs.promises.writeFile(path.join(dir, 'shortcuts.json'), payload, 'utf-8').catch(() => {});
    }
  }, 150);
}

function flushPendingStateWritesSync(): void {
  if (persistFlushTimer) {
    clearTimeout(persistFlushTimer);
    persistFlushTimer = null;
  }
  if (!dirtySettings && !dirtyOverlay && !dirtyShortcuts) return;
  const dir = getUserDataDir();
  if (dirtySettings) {
    dirtySettings = false;
    try {
      fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(appSettings, null, 2), 'utf-8');
    } catch {
      // Non-fatal persistence error
    }
  }
  if (dirtyOverlay) {
    dirtyOverlay = false;
    try {
      fs.writeFileSync(path.join(dir, 'overlay.json'), JSON.stringify(overlayConfig, null, 2), 'utf-8');
    } catch {
      // Non-fatal persistence error
    }
  }
  if (dirtyShortcuts) {
    dirtyShortcuts = false;
    try {
      fs.writeFileSync(path.join(dir, 'shortcuts.json'), JSON.stringify(shortcutGroups, null, 2), 'utf-8');
    } catch {
      // Non-fatal persistence error
    }
  }
}

function saveSettings(): void {
  dirtySettings = true;
  scheduleStateFlush();
}

function saveOverlayConfig(): void {
  dirtyOverlay = true;
  scheduleStateFlush();
}

function saveShortcutGroups(): void {
  dirtyShortcuts = true;
  scheduleStateFlush();
}

const START_HIDDEN = process.argv.includes('--hidden');
let startupAwaitingFirstShow = !START_HIDDEN;

function isAnyUiVisible(): boolean {
  const mainVisible =
    (isMainWindowVisible || startupAwaitingFirstShow) &&
    mainWindow !== null &&
    !mainWindow.isDestroyed() &&
    (startupAwaitingFirstShow || (mainWindow.isVisible() && !mainWindow.isMinimized()));
  const overlayActive =
    overlayConfig.visible && overlayWindow !== null && !overlayWindow.isDestroyed();
  return mainVisible || overlayActive;
}

function cancelIdleMemoryTrim(): void {
  if (idleTrimTimer) {
    clearTimeout(idleTrimTimer);
    idleTrimTimer = null;
  }
}

function scheduleIdleMemoryTrim(): void {
  cancelIdleMemoryTrim();
  if (isAnyUiVisible() || isQuitting) return;
  idleTrimTimer = setTimeout(() => {
    idleTrimTimer = null;
    if (isAnyUiVisible() || isQuitting) return;
    lastGpuStatsSnapshot = null;
    try {
      void session.defaultSession.clearHostResolverCache().catch(() => {});
      void session.defaultSession.clearAuthCache().catch(() => {});
    } catch {
      // Non-fatal cache trim error
    }
  }, 10_000);
}

function syncTelemetryPauseState(): void {
  const visible = isAnyUiVisible();
  setTelemetryPaused(!visible);
  if (visible) {
    cancelIdleMemoryTrim();
  } else {
    scheduleIdleMemoryTrim();
  }
}

function notifyMainWindowVisibility(visible: boolean): void {
  isMainWindowVisible = visible;
  if (visible) {
    startupAwaitingFirstShow = false;
  }
  if (
    lastSentMainVisibility !== visible &&
    mainWindow &&
    !mainWindow.isDestroyed()
  ) {
    lastSentMainVisibility = visible;
    mainWindow.webContents.send('window:visibility-changed', visible);
  }
  syncTelemetryPauseState();
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  mainWindow.focus();
}

function applyWindowMaterial(win: BrowserWindow | null, glassMode: boolean): void {
  if (!win || win.isDestroyed()) return;
  try {
    if (process.platform === 'win32' && typeof win.setBackgroundMaterial === 'function') {
      win.setBackgroundMaterial(glassMode ? 'acrylic' : 'none');
    }
  } catch {
    // Windows 10 or unsupported DWM composition falls back cleanly
  }
}

function broadcastOverlayConfig(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('overlay:config-changed', overlayConfig);
  }
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.webContents.send('overlay:config-changed', overlayConfig);
  }
}

function syncOverlayBounds(): void {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  const { x, y, width, height } = screen.getPrimaryDisplay().bounds;
  overlayWindow.setBounds({ x, y, width, height });
}

function detachOverlayDisplayListener(): void {
  if (!overlayDisplayListenerAttached) return;
  overlayDisplayListenerAttached = false;
  try {
    screen.removeListener('display-metrics-changed', syncOverlayBounds);
  } catch {
    // Ignore during shutdown
  }
}

function destroyOverlayWindow(): void {
  detachOverlayDisplayListener();
  if (!overlayWindow) return;
  const win = overlayWindow;
  overlayWindow = null;
  if (!win.isDestroyed()) {
    win.destroy();
  }
}

function getSharedWebPreferences(preloadPath: string): Electron.WebPreferences {
  return {
    preload: preloadPath,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    spellcheck: false,
    backgroundThrottling: true,
    autoplayPolicy: 'user-gesture-required',
    devTools: !app.isPackaged,
  };
}

function createOverlayWindow(): BrowserWindow {
  const primaryDisplay = screen.getPrimaryDisplay();
  const { x, y, width, height } = primaryDisplay.bounds;

  const win = new BrowserWindow({
    x,
    y,
    width,
    height,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    fullscreenable: false,
    focusable: false,
    hasShadow: false,
    show: false,
    autoHideMenuBar: true,
    webPreferences: getSharedWebPreferences(path.join(__dirname, 'preload.cjs')),
  });

  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setIgnoreMouseEvents(!overlayConfig.interactive, { forward: true });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  if (!overlayDisplayListenerAttached) {
    screen.on('display-metrics-changed', syncOverlayBounds);
    overlayDisplayListenerAttached = true;
  }

  win.on('closed', () => {
    detachOverlayDisplayListener();
    if (overlayWindow === win) {
      overlayWindow = null;
    }
    if (!isQuitting && overlayConfig.visible) {
      overlayConfig = { ...overlayConfig, visible: false };
      saveOverlayConfig();
      broadcastOverlayConfig();
    }
    syncTelemetryPauseState();
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    const sep = devServerUrl.includes('?') ? '&' : '?';
    void win.loadURL(`${devServerUrl}${sep}mode=overlay`);
  } else {
    void win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'), {
      query: { mode: 'overlay' },
    });
  }

  return win;
}

function setOverlayVisible(visible: boolean): OverlayConfig {
  overlayConfig = { ...overlayConfig, visible };
  if (visible) {
    if (!overlayWindow || overlayWindow.isDestroyed()) {
      overlayWindow = createOverlayWindow();
      const targetWin = overlayWindow;
      targetWin.once('ready-to-show', () => {
        if (overlayConfig.visible && overlayWindow === targetWin && !targetWin.isDestroyed()) {
          targetWin.showInactive();
          broadcastOverlayConfig();
        }
      });
    } else {
      overlayWindow.setIgnoreMouseEvents(!overlayConfig.interactive, { forward: true });
      overlayWindow.showInactive();
    }
  } else {
    // Fully destroy the overlay BrowserWindow when turned off to release its renderer process & GPU surface (~100+ MB RAM).
    destroyOverlayWindow();
  }
  syncTelemetryPauseState();
  saveOverlayConfig();
  broadcastOverlayConfig();
  return overlayConfig;
}

function registerOverlayShortcut(): void {
  try {
    globalShortcut.unregisterAll();
    const hotkey = appSettings.overlayHotkey || 'Alt+I';
    globalShortcut.register(hotkey, () => {
      setOverlayVisible(!overlayConfig.visible);
    });
  } catch {
    // Fallback if shortcut cannot be registered
  }
}

/** Plays public/splash.html over the hidden main window's bounds, then reveals the app underneath. */
async function showWithSplash(win: BrowserWindow): Promise<void> {
  const splash = new BrowserWindow({
    ...win.getBounds(),
    transparent: true,
    frame: false,
    resizable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  splash.setIgnoreMouseEvents(true);
  win.once('closed', () => !splash.isDestroyed() && splash.destroy());

  const within = <T>(ms: number, p: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout;
    return Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('splash timeout')), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  };
  const run = (w: BrowserWindow, js: string): Promise<unknown> => w.webContents.executeJavaScript(js);
  const appReady = run(
    win,
    `new Promise((done) => {
      if (document.documentElement.dataset.ready) done();
      else addEventListener('fpsmax:ready', () => done(), { once: true });
    })`
  );
  appReady.catch(() => undefined);

  try {
    const accent = THEMES.find((t) => t.id === appSettings.theme)?.accentHex ?? '#5B8CFF';
    const devServerUrl = process.env.VITE_DEV_SERVER_URL;
    await within(
      4000,
      devServerUrl
        ? splash.loadURL(new URL(`splash.html?accent=${encodeURIComponent(accent)}`, devServerUrl).href)
        : splash.loadFile(path.join(__dirname, '..', 'dist', 'splash.html'), { query: { accent } })
    );
    splash.showInactive();
    // A slow boot must not trap the user behind the splash.
    await within(8000, appReady).catch(() => undefined);
    await within(6000, run(splash, 'finish()'));
    if (win.isDestroyed()) return;
    win.show();
    void run(win, 'window.enterApp?.()').catch(() => undefined);
    await within(2000, run(splash, 'leave()'));
  } catch {
    // The splash is decoration: fall through to the app itself
  } finally {
    if (!win.isDestroyed() && !win.isVisible()) win.show();
    if (!splash.isDestroyed()) splash.destroy();
  }
}

function createMainWindow(): BrowserWindow {
  const iconPath = path.join(__dirname, '..', 'assets', 'icon.png');
  const preloadPath = path.join(__dirname, 'preload.cjs');

  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1040,
    minHeight: 680,
    backgroundColor: '#0A0C12',
    frame: false,
    show: false,
    autoHideMenuBar: true,
    paintWhenInitiallyHidden: !START_HIDDEN,
    icon: iconPath,
    webPreferences: getSharedWebPreferences(preloadPath),
  });

  applyWindowMaterial(win, appSettings.glassMode);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  win.once('ready-to-show', () => {
    if (!START_HIDDEN && !appSettings.startupAnimation) {
      win.show();
    }
  });

  win.on('show', () => {
    notifyMainWindowVisibility(true);
  });

  win.on('restore', () => {
    notifyMainWindowVisibility(true);
  });

  win.on('hide', () => {
    notifyMainWindowVisibility(false);
  });

  win.on('minimize', () => {
    notifyMainWindowVisibility(false);
  });

  win.on('maximize', () => {
    if (!win.isDestroyed()) {
      win.webContents.send('window:maximize-changed', true);
    }
  });

  win.on('unmaximize', () => {
    if (!win.isDestroyed()) {
      win.webContents.send('window:maximize-changed', false);
    }
  });

  win.on('close', (event) => {
    if (!isQuitting && appSettings.minimizeToTray) {
      event.preventDefault();
      win.hide();
    } else {
      isQuitting = true;
      destroyOverlayWindow();
    }
  });

  win.on('closed', () => {
    isMainWindowVisible = false;
    lastSentMainVisibility = null;
    mainWindow = null;
    syncTelemetryPauseState();
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    void win.loadURL(devServerUrl);
  } else {
    void win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  if (!START_HIDDEN && appSettings.startupAnimation) void showWithSplash(win);

  return win;
}

function createSystemTray(): void {
  const iconPath = path.join(__dirname, '..', 'assets', 'icon.png');
  const icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip('FPSMAX — Optymalizator Windows');

  // Build context menu lazily only when right-clicked (avoids eager startup disk I/O and native Menu retention)
  const popupTrayMenu = async (): Promise<void> => {
    if (trayMenuBuilding || !tray || tray.isDestroyed()) return;
    trayMenuBuilding = true;
    try {
      const boostState = await getQuickBoostState().catch(() => ({ active: false }));
      if (!tray || tray.isDestroyed()) return;
      const menu = Menu.buildFromTemplate([
        {
          label: 'Otwórz FPSMAX',
          click: () => {
            showMainWindow();
          },
        },
        { type: 'separator' },
        {
          label: boostState.active ? 'Cofnij 1-Klik Boost' : 'Aktywuj 1-Klik Boost',
          click: async () => {
            if (boostState.active) {
              await revertQuickBoost();
            } else {
              await runQuickBoost();
            }
          },
        },
        {
          label: 'Wyczyść pamięć RAM',
          click: () => {
            void boostRam();
          },
        },
        {
          label: 'Wyczyść pliki TEMP',
          click: () => {
            void cleanJunk(['user-temp', 'windows-temp']);
          },
        },
        {
          label: 'Wyczyść Cache Shaderów',
          click: () => {
            void cleanShaderCache();
          },
        },
        {
          label: 'Wyczyść pamięć DNS',
          click: () => {
            void flushDns();
          },
        },
        { type: 'separator' },
        {
          label: overlayConfig.visible
            ? 'Ukryj nakładkę'
            : 'Pokaż nakładkę',
          click: () => {
            setOverlayVisible(!overlayConfig.visible);
          },
        },
        { type: 'separator' },
        {
          label: 'Zakończ FPSMAX',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ]);
      tray.popUpContextMenu(menu);
    } finally {
      trayMenuBuilding = false;
    }
  };

  tray.on('click', () => {
    showMainWindow();
  });

  tray.on('right-click', () => {
    void popupTrayMenu();
  });
}

async function launchShortcutGroupById(id: string): Promise<ActionResult> {
  const group = shortcutGroups.find((g) => g.id === id);
  if (!group) {
    return { success: false, message: 'Nie znaleziono grupy skrótów.' };
  }
  let launched = 0;
  for (const item of group.items) {
    if (!item.path) continue;
    try {
      if (item.args && item.args.trim().length > 0) {
        const child = spawn(item.path, item.args.split(/\s+/), {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.unref();
      } else {
        await shell.openPath(item.path);
      }
      launched += 1;
    } catch {
      // Continue launching remaining items
    }
  }
  return {
    success: launched > 0,
    message:
      launched > 0
        ? `Uruchomiono ${launched} z ${group.items.length} aplikacji w grupie „${group.name}”.`
        : `Nie udało się uruchomić aplikacji z grupy „${group.name}”.`,
  };
}

function applyLoginItem(): void {
  app.setLoginItemSettings({
    openAtLogin: appSettings.startWithWindows,
    path: getLaunchPath(),
    args: appSettings.minimizeToTray ? ['--hidden'] : [],
  });
}

function registerIpcHandlers(): void {
  if (ipcHandlersRegistered) return;
  ipcHandlersRegistered = true;

  // Window controls
  ipcMain.handle('window:minimize', () => {
    mainWindow?.minimize();
  });

  ipcMain.handle('window:maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  });

  ipcMain.handle('window:close', () => {
    if (appSettings.minimizeToTray && mainWindow) {
      mainWindow.hide();
    } else {
      isQuitting = true;
      destroyOverlayWindow();
      mainWindow?.close();
    }
  });

  ipcMain.handle('window:isMaximized', () => {
    return mainWindow?.isMaximized() ?? false;
  });

  // Updates
  ipcMain.handle('updates:getState', () => getUpdateState());
  ipcMain.handle('updates:check', () => checkForUpdates());
  ipcMain.handle('updates:install', () => installUpdate());

  // App Settings & Themes
  ipcMain.handle('settings:get', () => appSettings);
  ipcMain.handle('settings:update', (_e, patch: Partial<AppSettings>) => {
    const prevHotkey = appSettings.overlayHotkey;
    appSettings = { ...appSettings, ...patch };
    applyWindowMaterial(mainWindow, appSettings.glassMode);
    if (patch.startWithWindows !== undefined && app.isPackaged) {
      applyLoginItem();
    }
    if (patch.overlayHotkey && patch.overlayHotkey !== prevHotkey) {
      registerOverlayShortcut();
    }
    saveSettings();
    return appSettings;
  });

  // Overlay controls
  ipcMain.handle('overlay:getConfig', () => overlayConfig);
  ipcMain.handle('overlay:updateConfig', (_e, patch: Partial<OverlayConfig>) => {
    overlayConfig = {
      ...overlayConfig,
      ...patch,
      crosshair: {
        ...overlayConfig.crosshair,
        ...(patch.crosshair ?? {}),
      },
    };
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.setIgnoreMouseEvents(!overlayConfig.interactive, { forward: true });
    }
    if (patch.visible !== undefined) {
      return setOverlayVisible(patch.visible);
    }
    saveOverlayConfig();
    broadcastOverlayConfig();
    return overlayConfig;
  });
  ipcMain.handle('overlay:toggle', (_e, visible?: boolean) => {
    return setOverlayVisible(visible !== undefined ? visible : !overlayConfig.visible);
  });

  // Quick Launch Shortcut Groups
  ipcMain.handle('shortcuts:getAll', () => [...shortcutGroups]);
  ipcMain.handle('shortcuts:save', (_e, group: ShortcutGroup) => {
    const idx = shortcutGroups.findIndex((g) => g.id === group.id);
    if (idx >= 0) {
      shortcutGroups[idx] = group;
    } else {
      shortcutGroups.push(group);
    }
    saveShortcutGroups();
    return [...shortcutGroups];
  });
  ipcMain.handle('shortcuts:delete', (_e, id: string) => {
    shortcutGroups = shortcutGroups.filter((g) => g.id !== id);
    saveShortcutGroups();
    return [...shortcutGroups];
  });
  ipcMain.handle('shortcuts:launch', (_e, id: string) => launchShortcutGroupById(id));

  // Admin & system info
  ipcMain.handle('admin:getStatus', () => getAdminStatus());
  ipcMain.handle('admin:relaunch', () => relaunchAsAdmin());

  // Telemetry, GPU & Health Audit (gated when hidden/minimized & overlay closed)
  ipcMain.handle('telemetry:get', async () => {
    if (!isAnyUiVisible() && lastTelemetrySnapshot !== null) {
      return lastTelemetrySnapshot;
    }
    const data = await getTelemetry();
    lastTelemetrySnapshot = data;
    return data;
  });
  ipcMain.handle('telemetry:getGpuStats', async () => {
    if (!isAnyUiVisible() && lastGpuStatsSnapshot !== null) {
      return lastGpuStatsSnapshot;
    }
    const data = await getGpuStats();
    lastGpuStatsSnapshot = data;
    return data;
  });
  ipcMain.handle('telemetry:runHealthAudit', () => runHealthAudit());
  ipcMain.handle('telemetry:openDisplaySettings', () => openDisplaySettings());

  // Quick Boost & Profiles
  ipcMain.handle('system:runQuickBoost', () => runQuickBoost());
  ipcMain.handle('system:revertQuickBoost', () => revertQuickBoost());
  ipcMain.handle('system:getQuickBoostState', () => getQuickBoostState());
  ipcMain.handle('system:getActiveProfile', () => getActiveProfile());
  ipcMain.handle('system:applyProfile', (_e, profileId: ProfileId) =>
    applyProfile(profileId)
  );

  // Gaming & Windows Tweaks
  ipcMain.handle('tweaks:getAll', () => getTweaks());
  ipcMain.handle('tweaks:set', (_e, id: string, enabled: boolean) =>
    setTweak(id, enabled)
  );
  ipcMain.handle('tweaks:applyRecommended', (_e, tweakIds?: string[]) =>
    applyRecommendedTweaks(tweakIds)
  );
  ipcMain.handle('tweaks:applyNvidiaGamingProfile', () =>
    applyNvidiaGamingProfile()
  );

  // Installed Games Library & Auto-Game-Boost Watchdog
  ipcMain.handle('games:scan', () => scanInstalledGames());
  ipcMain.handle(
    'games:optimize',
    (_e, gameId: string, options?: GameOptimizeOptions) =>
      optimizeGame(gameId, options)
  );
  ipcMain.handle('games:restoreConfig', (_e, gameId: string) =>
    restoreGameConfig(gameId)
  );
  ipcMain.handle('games:launch', (_e, gameId: string) => launchGame(gameId));
  ipcMain.handle('autoboost:getStatus', () => getAutoBoostStatus());
  ipcMain.handle('autoboost:updateConfig', (_e, patch: Partial<AutoBoostConfig>) =>
    updateAutoBoostConfig(patch)
  );
  ipcMain.handle('autoboost:test', (_e, gameExe?: string) => testAutoBoost(gameExe));
  ipcMain.handle('autoboost:emergencyRevert', () => emergencyRevertAutoBoost());
  ipcMain.handle('autoboost:setKernelTimer', (_e, enabled: boolean) =>
    setKernelTimerResolution(enabled)
  );

  // Disk, Shaders, Analyzer, Duplicates, SMART & Uninstaller
  ipcMain.handle('disk:scanJunk', () => scanJunk());
  ipcMain.handle('disk:cleanJunk', (_e, categoryIds: string[]) =>
    cleanJunk(categoryIds)
  );
  ipcMain.handle('disk:cleanShaderCache', () => cleanShaderCache());
  ipcMain.handle(
    'disk:scanLargeFiles',
    (_e, minSizeMb?: number, folderPath?: string) =>
      scanLargeFiles(minSizeMb, folderPath)
  );
  ipcMain.handle('disk:analyze', (_e, folderPath?: string) =>
    analyzeDisk(folderPath)
  );
  ipcMain.handle(
    'disk:scanDuplicates',
    (_e, folderPath?: string, minSizeMb?: number) =>
      scanDuplicates(folderPath, minSizeMb)
  );
  ipcMain.handle('disk:deleteToRecycleBin', (_e, filePath: string) =>
    deleteToRecycleBin(filePath)
  );
  ipcMain.handle('disk:openInExplorer', (_e, filePath: string) =>
    openInExplorer(filePath)
  );
  ipcMain.handle('disk:getDriveHealth', () => getDriveHealth());
  ipcMain.handle('disk:optimizeDrives', () => optimizeDrives());
  ipcMain.handle('uninstaller:getPrograms', () => getInstalledPrograms());
  ipcMain.handle('uninstaller:uninstall', (_e, programId: string) =>
    uninstallProgram(programId)
  );
  ipcMain.handle(
    'uninstaller:scanLeftovers',
    (_e, programName: string, installLocation?: string) =>
      scanProgramLeftovers(programName, installLocation)
  );
  ipcMain.handle('uninstaller:cleanLeftovers', (_e, leftoverPaths: string[]) =>
    cleanProgramLeftovers(leftoverPaths)
  );
  ipcMain.handle('disk:getHibernationInfo', () => getHibernationInfo());
  ipcMain.handle('disk:setHibernationEnabled', (_e, enabled: boolean) =>
    setHibernationEnabled(enabled)
  );
  ipcMain.handle('disk:runWinSxSCleanup', () => runWinSxSCleanup());

  // WinGet App Installer & Bulk Updater
  ipcMain.handle('winget:getStatus', () => getWingetStatus());
  ipcMain.handle('winget:install', (_e, ids: string[]) => installWingetApps(ids));
  ipcMain.handle('winget:upgradeAll', () => upgradeAllWingetApps());

  // Internet, Ping, DNS Benchmark, Tweaks, Hosts Blocker & QoS
  ipcMain.handle('network:getAdapters', () => getNetworkAdapters());
  ipcMain.handle('network:testLatency', () => testLatency());
  ipcMain.handle('network:benchmarkDns', () => benchmarkDns());
  ipcMain.handle(
    'network:setDnsPreset',
    (_e, adapterName: string, presetId: DnsPresetId) =>
      setDnsPreset(adapterName, presetId)
  );
  ipcMain.handle('network:getTweaks', () => getNetworkTweaks());
  ipcMain.handle('network:setTweak', (_e, id: string, enabled: boolean) =>
    setNetworkTweak(id, enabled)
  );
  ipcMain.handle('network:getHostsBlockerStatus', () => getHostsBlockerStatus());
  ipcMain.handle('network:setHostsBlocker', (_e, enabled: boolean) =>
    setHostsBlocker(enabled)
  );
  ipcMain.handle('network:pingCustomHost', (_e, host: string) =>
    pingCustomHost(host)
  );
  ipcMain.handle('network:testOptimalMtu', (_e, host?: string) =>
    testOptimalMtu(host)
  );
  ipcMain.handle('network:getQosRules', () => getQosRules());
  ipcMain.handle('network:addQosRule', (_e, appName: string, exeName: string) =>
    addGameQosRule(appName, exeName)
  );
  ipcMain.handle('network:removeQosRule', (_e, ruleName: string) =>
    removeGameQosRule(ruleName)
  );
  ipcMain.handle('network:flushDns', () => flushDns());
  ipcMain.handle('network:resetStack', () => resetNetworkStack());
  ipcMain.handle('network:renewIp', () => renewIp());

  // Startup, Processes, Services, Telemetry Tasks, Debloat & BIOS/Hardware
  ipcMain.handle('startup:getItems', () => getStartupItems());
  ipcMain.handle('startup:setItem', (_e, id: string, enabled: boolean) =>
    setStartupItem(id, enabled)
  );
  ipcMain.handle('processes:getAll', () => getProcesses());
  ipcMain.handle('processes:getCleanupTargets', () => getBackgroundCleanupTargets());
  ipcMain.handle(
    'processes:closeBatch',
    (_e, processNames: string[], boostRamAfter?: boolean) =>
      closeBackgroundProcesses(processNames, boostRamAfter)
  );
  ipcMain.handle('processes:kill', (_e, pid: number) => killProcess(pid));
  ipcMain.handle('processes:suspend', (_e, pid: number) => suspendProcess(pid));
  ipcMain.handle('processes:resume', (_e, pid: number) => resumeProcess(pid));
  ipcMain.handle(
    'processes:setPriority',
    (_e, pid: number, priority: ProcessPriorityLevel) =>
      setProcessPriority(pid, priority)
  );
  ipcMain.handle(
    'processes:setAffinity',
    (_e, pid: number, profile: CpuAffinityProfile) =>
      setProcessAffinity(pid, profile)
  );
  ipcMain.handle('ram:boost', () => boostRam());
  ipcMain.handle('services:getAll', () => getManagedServices());
  ipcMain.handle(
    'services:setStartType',
    (_e, name: string, startType: 'Automatic' | 'Manual' | 'Disabled') =>
      setWindowsService(name, startType)
  );
  ipcMain.handle('system:getTelemetryTasks', () => getTelemetryTasks());
  ipcMain.handle(
    'system:setTelemetryTask',
    (_e, taskPath: string, enabled: boolean) =>
      setTelemetryTask(taskPath, enabled)
  );
  ipcMain.handle('system:disableAllTelemetryTasks', () =>
    disableAllTelemetryTasks()
  );
  ipcMain.handle('debloat:getApps', () => getDebloatApps());
  ipcMain.handle('debloat:removeApps', (_e, packageNames: string[]) =>
    removeDebloatApps(packageNames)
  );
  ipcMain.handle('bios:getHardwareInfo', () => getBiosHardwareInfo());
  ipcMain.handle('bios:restartToUefi', () => restartToUefi());

  // Backup, Watchdog, Rescue Toolkit & Logs
  ipcMain.handle('backup:createRestorePoint', (_e, description?: string) =>
    createRestorePoint(description)
  );
  ipcMain.handle('backup:getAll', () => getBackups());
  ipcMain.handle('backup:restore', (_e, id: string) => restoreBackup(id));
  ipcMain.handle('backup:restoreAll', () => restoreAllBackups());
  ipcMain.handle('backup:getWatchdogStatus', () => getWatchdogStatus());
  ipcMain.handle('backup:resetWatchdogBlocks', () => resetWatchdogBlocks());
  ipcMain.handle('logs:getAll', () => getActionLogs());
  ipcMain.handle('profile:export', () => exportProfile(mainWindow));
  ipcMain.handle('profile:import', () => importProfile(mainWindow));
  ipcMain.handle('rescue:runSfc', () => runSfcScan());
  ipcMain.handle('rescue:runDism', () => runDismRepair());
  ipcMain.handle('rescue:restartExplorer', () => restartExplorer());
  ipcMain.handle('rescue:rebuildIconCache', () => rebuildIconCache());
  ipcMain.handle('rescue:exportReport', () => exportDiagnosticReport(mainWindow));
  ipcMain.handle('rescue:resetWindowsUpdate', () => resetWindowsUpdate());
  ipcMain.handle('rescue:repairWinget', () => repairWinget());
  ipcMain.handle('rescue:openLegacyPanel', (_e, panel: LegacyPanelId) =>
    openLegacyPanel(panel)
  );
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    cancelIdleMemoryTrim();
    destroyOverlayWindow();
  });

  app.whenReady().then(() => {
    if (app.isPackaged && process.platform !== 'darwin') {
      Menu.setApplicationMenu(null);
    }

    try {
      session.defaultSession.setSpellCheckerEnabled(false);
      session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
        callback(permission === 'clipboard-sanitized-write');
      });
    } catch {
      // Non-fatal session hardening error
    }

    loadPersistedState();
    setTelemetryPaused(START_HIDDEN);
    registerIpcHandlers();
    mainWindow = createMainWindow();
    createSystemTray();
    registerOverlayShortcut();
    void initGameBooster().catch(() => undefined);
    initUpdater(() => mainWindow);

    // Repairs an autostart entry left pointing at a deleted temp folder or a moved exe
    if (
      app.isPackaged &&
      appSettings.startWithWindows &&
      app.getLoginItemSettings({ path: getLaunchPath() }).launchItems.length === 0
    ) {
      applyLoginItem();
    }

    if (appSettings.autoStartBoost) {
      void runQuickBoost();
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createMainWindow();
      }
    });
  });

  app.on('will-quit', () => {
    cancelIdleMemoryTrim();
    globalShortcut.unregisterAll();
    destroyOverlayWindow();
    disposeTelemetry();
    const disposeBooster = (
      gameBoosterService as { disposeGameBooster?: () => void }
    ).disposeGameBooster;
    if (typeof disposeBooster === 'function') {
      disposeBooster();
    }
    flushPendingPersistenceSync();
    flushPendingStateWritesSync();
    if (tray && !tray.isDestroyed()) {
      tray.destroy();
    }
    tray = null;
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && isQuitting) {
      app.quit();
    }
  });
}
