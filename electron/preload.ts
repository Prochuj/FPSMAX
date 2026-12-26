import { contextBridge, ipcRenderer } from 'electron';
import type {
  AppSettings,
  AutoBoostConfig,
  CpuAffinityProfile,
  DnsPresetId,
  FpsStatus,
  FpsTest,
  FpsmaxApi,
  GameOptimizeOptions,
  LegacyPanelId,
  OverlayConfig,
  ProcessPriorityLevel,
  ProfileId,
  ProgramRule,
  ShortcutGroup,
  UpdateState,
} from '../src/shared/types';

function subscribeIpc<T>(
  channel: string,
  cb: (payload: T) => void
): () => void {
  let disposed = false;
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => {
    if (!disposed) {
      cb(payload);
    }
  };
  ipcRenderer.on(channel, listener);
  return () => {
    if (disposed) return;
    disposed = true;
    ipcRenderer.removeListener(channel, listener);
  };
}

type PreloadFpsmaxApi = FpsmaxApi & {
  onVisibilityChange: (cb: (visible: boolean) => void) => () => void;
};

const api: PreloadFpsmaxApi = {
  // Window controls
  minimize: () => ipcRenderer.invoke('window:minimize'),
  maximize: () => ipcRenderer.invoke('window:maximize'),
  close: () => ipcRenderer.invoke('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:isMaximized'),
  onMaximizeChange: (cb: (maximized: boolean) => void) =>
    subscribeIpc<boolean>('window:maximize-changed', cb),
  onVisibilityChange: (cb: (visible: boolean) => void) =>
    subscribeIpc<boolean>('window:visibility-changed', cb),

  // Updates
  getUpdateState: () => ipcRenderer.invoke('updates:getState'),
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  installUpdate: () => ipcRenderer.invoke('updates:install'),
  onUpdateStateChange: (cb: (state: UpdateState) => void) =>
    subscribeIpc<UpdateState>('updates:changed', cb),

  // App Settings & Themes
  getAppSettings: () => ipcRenderer.invoke('settings:get'),
  updateAppSettings: (patch: Partial<AppSettings>) =>
    ipcRenderer.invoke('settings:update', patch),

  // FPS measurement
  getFpsStatus: () => ipcRenderer.invoke('fps:getStatus'),
  onFpsStatusChange: (cb: (status: FpsStatus) => void) => subscribeIpc<FpsStatus>('fps:status', cb),
  getMeasurableWindows: () => ipcRenderer.invoke('fps:getWindows'),
  startFps: (pid: number, name: string) => ipcRenderer.invoke('fps:start', pid, name),
  stopFps: () => ipcRenderer.invoke('fps:stop'),
  getFpsSessions: () => ipcRenderer.invoke('fps:getSessions'),
  clearFpsSessions: () => ipcRenderer.invoke('fps:clearSessions'),
  getFpsTests: () => ipcRenderer.invoke('fps:getTests'),
  onFpsTestsChange: (cb: (tests: FpsTest[]) => void) => subscribeIpc<FpsTest[]>('fps:tests', cb),
  createFpsTest: (test) => ipcRenderer.invoke('fps:createTest', test),
  deleteFpsTest: (id: string) => ipcRenderer.invoke('fps:deleteTest', id),
  armFpsTest: (arm) => ipcRenderer.invoke('fps:armTest', arm),

  // Overlay (Alt+I)
  getOverlayConfig: () => ipcRenderer.invoke('overlay:getConfig'),
  updateOverlayConfig: (patch: Partial<OverlayConfig>) =>
    ipcRenderer.invoke('overlay:updateConfig', patch),
  toggleOverlay: (visible?: boolean) =>
    ipcRenderer.invoke('overlay:toggle', visible),
  onOverlayConfigChange: (cb: (config: OverlayConfig) => void) =>
    subscribeIpc<OverlayConfig>('overlay:config-changed', cb),

  // Quick Launch Shortcut Groups
  getShortcutGroups: () => ipcRenderer.invoke('shortcuts:getAll'),
  saveShortcutGroup: (group: ShortcutGroup) =>
    ipcRenderer.invoke('shortcuts:save', group),
  deleteShortcutGroup: (id: string) => ipcRenderer.invoke('shortcuts:delete', id),
  launchShortcutGroup: (id: string) => ipcRenderer.invoke('shortcuts:launch', id),

  // Admin & system info
  getAdminStatus: () => ipcRenderer.invoke('admin:getStatus'),
  relaunchAsAdmin: () => ipcRenderer.invoke('admin:relaunch'),

  // Telemetry, GPU & Health Audit
  getTelemetry: () => ipcRenderer.invoke('telemetry:get'),
  getLiveCounters: () => ipcRenderer.invoke('telemetry:getCounters'),
  getGpuStats: () => ipcRenderer.invoke('telemetry:getGpuStats'),
  runHealthAudit: () => ipcRenderer.invoke('telemetry:runHealthAudit'),
  openDisplaySettings: () => ipcRenderer.invoke('telemetry:openDisplaySettings'),

  // Quick Boost (Revertable) & Profiles
  runQuickBoost: () => ipcRenderer.invoke('system:runQuickBoost'),
  revertQuickBoost: () => ipcRenderer.invoke('system:revertQuickBoost'),
  getQuickBoostState: () => ipcRenderer.invoke('system:getQuickBoostState'),
  getActiveProfile: () => ipcRenderer.invoke('system:getActiveProfile'),
  applyProfile: (profileId: ProfileId) =>
    ipcRenderer.invoke('system:applyProfile', profileId),

  // Gaming & Windows Tweaks
  getTweaks: () => ipcRenderer.invoke('tweaks:getAll'),
  setTweak: (id: string, enabled: boolean) =>
    ipcRenderer.invoke('tweaks:set', id, enabled),
  applyRecommendedTweaks: (tweakIds?: string[]) =>
    ipcRenderer.invoke('tweaks:applyRecommended', tweakIds),
  applyNvidiaGamingProfile: () =>
    ipcRenderer.invoke('tweaks:applyNvidiaGamingProfile'),

  // Installed Games Library & Auto-Game-Boost Watchdog
  scanInstalledGames: () => ipcRenderer.invoke('games:scan'),
  optimizeGame: (gameId: string, options?: GameOptimizeOptions) =>
    ipcRenderer.invoke('games:optimize', gameId, options),
  restoreGameConfig: (gameId: string) =>
    ipcRenderer.invoke('games:restoreConfig', gameId),
  launchGame: (gameId: string) => ipcRenderer.invoke('games:launch', gameId),
  getAutoBoostStatus: () => ipcRenderer.invoke('autoboost:getStatus'),
  updateAutoBoostConfig: (patch: Partial<AutoBoostConfig>) =>
    ipcRenderer.invoke('autoboost:updateConfig', patch),
  testAutoBoost: (gameExe?: string) =>
    ipcRenderer.invoke('autoboost:test', gameExe),
  emergencyRevertAutoBoost: () => ipcRenderer.invoke('autoboost:emergencyRevert'),
  setSteamUiPaused: (paused: boolean) => ipcRenderer.invoke('steam:setUiPaused', paused),
  getProgramRules: () => ipcRenderer.invoke('rules:getAll'),
  saveProgramRule: (rule: ProgramRule) => ipcRenderer.invoke('rules:save', rule),
  deleteProgramRule: (exe: string) => ipcRenderer.invoke('rules:delete', exe),
  getCpuTopology: () => ipcRenderer.invoke('rules:cpuTopology'),
  getCpuTimes: () => ipcRenderer.invoke('rules:cpuTimes'),
  setKernelTimerResolution: (enabled: boolean) =>
    ipcRenderer.invoke('autoboost:setKernelTimer', enabled),

  // Disk, Shaders, Analyzer, Duplicates, SMART & Uninstaller
  scanJunk: () => ipcRenderer.invoke('disk:scanJunk'),
  cleanJunk: (categoryIds: string[]) =>
    ipcRenderer.invoke('disk:cleanJunk', categoryIds),
  cleanShaderCache: () => ipcRenderer.invoke('disk:cleanShaderCache'),
  scanLargeFiles: (minSizeMb?: number, folderPath?: string) =>
    ipcRenderer.invoke('disk:scanLargeFiles', minSizeMb, folderPath),
  analyzeDisk: (folderPath?: string) =>
    ipcRenderer.invoke('disk:analyze', folderPath),
  scanDuplicates: (folderPath?: string, minSizeMb?: number) =>
    ipcRenderer.invoke('disk:scanDuplicates', folderPath, minSizeMb),
  deleteToRecycleBin: (filePath: string) =>
    ipcRenderer.invoke('disk:deleteToRecycleBin', filePath),
  openInExplorer: (filePath: string) =>
    ipcRenderer.invoke('disk:openInExplorer', filePath),
  getDriveHealth: () => ipcRenderer.invoke('disk:getDriveHealth'),
  optimizeDrives: () => ipcRenderer.invoke('disk:optimizeDrives'),
  getInstalledPrograms: () => ipcRenderer.invoke('uninstaller:getPrograms'),
  uninstallProgram: (programId: string) =>
    ipcRenderer.invoke('uninstaller:uninstall', programId),
  scanProgramLeftovers: (programName: string, installLocation?: string) =>
    ipcRenderer.invoke('uninstaller:scanLeftovers', programName, installLocation),
  cleanProgramLeftovers: (leftoverPaths: string[]) =>
    ipcRenderer.invoke('uninstaller:cleanLeftovers', leftoverPaths),
  getHibernationInfo: () => ipcRenderer.invoke('disk:getHibernationInfo'),
  setHibernationEnabled: (enabled: boolean) =>
    ipcRenderer.invoke('disk:setHibernationEnabled', enabled),
  runWinSxSCleanup: () => ipcRenderer.invoke('disk:runWinSxSCleanup'),

  // WinGet App Installer & Bulk Updater
  getWingetStatus: () => ipcRenderer.invoke('winget:getStatus'),
  installWingetApps: (ids: string[]) => ipcRenderer.invoke('winget:install', ids),
  upgradeAllWingetApps: () => ipcRenderer.invoke('winget:upgradeAll'),

  // Internet, Ping, DNS Benchmark, Tweaks, Hosts Blocker & QoS
  getNetworkAdapters: () => ipcRenderer.invoke('network:getAdapters'),
  testLatency: () => ipcRenderer.invoke('network:testLatency'),
  benchmarkDns: () => ipcRenderer.invoke('network:benchmarkDns'),
  setDnsPreset: (adapterName: string, presetId: DnsPresetId) =>
    ipcRenderer.invoke('network:setDnsPreset', adapterName, presetId),
  getNetworkTweaks: () => ipcRenderer.invoke('network:getTweaks'),
  setNetworkTweak: (id: string, enabled: boolean) =>
    ipcRenderer.invoke('network:setTweak', id, enabled),
  getHostsBlockerStatus: () => ipcRenderer.invoke('network:getHostsBlockerStatus'),
  setHostsBlocker: (enabled: boolean) =>
    ipcRenderer.invoke('network:setHostsBlocker', enabled),
  pingCustomHost: (host: string) => ipcRenderer.invoke('network:pingCustomHost', host),
  testOptimalMtu: (host?: string) => ipcRenderer.invoke('network:testOptimalMtu', host),
  getQosRules: () => ipcRenderer.invoke('network:getQosRules'),
  addGameQosRule: (appName: string, exeName: string) =>
    ipcRenderer.invoke('network:addQosRule', appName, exeName),
  removeGameQosRule: (ruleName: string) =>
    ipcRenderer.invoke('network:removeQosRule', ruleName),
  flushDns: () => ipcRenderer.invoke('network:flushDns'),
  resetNetworkStack: () => ipcRenderer.invoke('network:resetStack'),
  renewIp: () => ipcRenderer.invoke('network:renewIp'),

  // Startup, Processes, Services, Telemetry Tasks, Debloat & Read-Only BIOS/Hardware
  getStartupItems: () => ipcRenderer.invoke('startup:getItems'),
  setStartupItem: (id: string, enabled: boolean) =>
    ipcRenderer.invoke('startup:setItem', id, enabled),
  getProcesses: () => ipcRenderer.invoke('processes:getAll'),
  getBackgroundCleanupTargets: () => ipcRenderer.invoke('processes:getCleanupTargets'),
  closeBackgroundProcesses: (processNames: string[], boostRamAfter?: boolean) =>
    ipcRenderer.invoke('processes:closeBatch', processNames, boostRamAfter),
  killProcess: (pid: number) => ipcRenderer.invoke('processes:kill', pid),
  suspendProcess: (pid: number) => ipcRenderer.invoke('processes:suspend', pid),
  resumeProcess: (pid: number) => ipcRenderer.invoke('processes:resume', pid),
  setProcessPriority: (pid: number, priority: ProcessPriorityLevel) =>
    ipcRenderer.invoke('processes:setPriority', pid, priority),
  setProcessAffinity: (pid: number, profile: CpuAffinityProfile) =>
    ipcRenderer.invoke('processes:setAffinity', pid, profile),
  boostRam: () => ipcRenderer.invoke('ram:boost'),
  getManagedServices: () => ipcRenderer.invoke('services:getAll'),
  setWindowsService: (
    name: string,
    startType: 'Automatic' | 'Manual' | 'Disabled'
  ) => ipcRenderer.invoke('services:setStartType', name, startType),
  getTelemetryTasks: () => ipcRenderer.invoke('system:getTelemetryTasks'),
  setTelemetryTask: (path: string, enabled: boolean) =>
    ipcRenderer.invoke('system:setTelemetryTask', path, enabled),
  disableAllTelemetryTasks: () =>
    ipcRenderer.invoke('system:disableAllTelemetryTasks'),
  getDebloatApps: () => ipcRenderer.invoke('debloat:getApps'),
  removeDebloatApps: (packageNames: string[]) =>
    ipcRenderer.invoke('debloat:removeApps', packageNames),
  getBiosHardwareInfo: () => ipcRenderer.invoke('bios:getHardwareInfo'),
  restartToUefi: () => ipcRenderer.invoke('bios:restartToUefi'),

  // Backup, Watchdog, Rescue Toolkit & Logs
  createRestorePoint: (description?: string) =>
    ipcRenderer.invoke('backup:createRestorePoint', description),
  getBackups: () => ipcRenderer.invoke('backup:getAll'),
  restoreBackup: (id: string) => ipcRenderer.invoke('backup:restore', id),
  restoreAllBackups: () => ipcRenderer.invoke('backup:restoreAll'),
  getWatchdogStatus: () => ipcRenderer.invoke('backup:getWatchdogStatus'),
  resetWatchdogBlocks: () => ipcRenderer.invoke('backup:resetWatchdogBlocks'),
  getActionLogs: () => ipcRenderer.invoke('logs:getAll'),
  exportProfile: () => ipcRenderer.invoke('profile:export'),
  importProfile: () => ipcRenderer.invoke('profile:import'),
  runSfcScan: () => ipcRenderer.invoke('rescue:runSfc'),
  runDismRepair: () => ipcRenderer.invoke('rescue:runDism'),
  restartExplorer: () => ipcRenderer.invoke('rescue:restartExplorer'),
  rebuildIconCache: () => ipcRenderer.invoke('rescue:rebuildIconCache'),
  exportDiagnosticReport: () => ipcRenderer.invoke('rescue:exportReport'),
  resetWindowsUpdate: () => ipcRenderer.invoke('rescue:resetWindowsUpdate'),
  repairWinget: () => ipcRenderer.invoke('rescue:repairWinget'),
  openLegacyPanel: (panel: LegacyPanelId) =>
    ipcRenderer.invoke('rescue:openLegacyPanel', panel),
};

contextBridge.exposeInMainWorld('fpsmax', api);
