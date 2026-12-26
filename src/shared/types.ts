// ============================================================================
// FPSMAX — Complete Shared Domain & IPC Types (Full v1 Feature Parity + More)
// ============================================================================

export interface ActionResult {
  success: boolean;
  message: string;
  requiresAdmin?: boolean;
  requiresReboot?: boolean;
  details?: string;
}

// --- App Settings, Themes & Overlay ---

export type ThemeId =
  | 'emerald-obsidian'
  | 'dusk'
  | 'onyx'
  | 'aurora'
  | 'ember'
  | 'glacier';

export interface ThemeDefinition {
  id: ThemeId;
  name: string;
  description: string;
  accentHex: string;
  accentSoftHex: string;
  bgHex: string;
  surfaceHex: string;
  /** The other two ambient colours (--amb-b, --amb-c), for the startup splash */
  glowHex: [string, string];
}

export interface AppSettings {
  theme: ThemeId;
  glassMode: boolean;
  minimizeToTray: boolean;
  startWithWindows: boolean;
  startupAnimation: boolean;
  /** Interface motion. Overrides the Windows setting, which gaming tweaks usually turn off. */
  animations: boolean;
  autoStartBoost: boolean;
  sidebarCollapsed: boolean;
  language: 'pl' | 'en';
  overlayHotkey: string;
  measureFps: boolean;
}

export type CrosshairStyle = 'cross' | 'dot' | 'circle' | 't-shape' | 'chevron';
export type HudPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

export interface CrosshairConfig {
  enabled: boolean;
  style: CrosshairStyle;
  color: string;
  size: number;
  thickness: number;
  gap: number;
  opacity: number;
  outline: boolean;
}

export interface OverlayConfig {
  visible: boolean;
  showHud: boolean;
  showFps: boolean;
  showGraph: boolean;
  showCpu: boolean;
  showGpu: boolean;
  showRam: boolean;
  showPing: boolean;
  showClock: boolean;
  hudPosition: HudPosition;
  hudOpacity: number;
  crosshair: CrosshairConfig;
}

// --- Quick Launch Shortcut Groups ---

export interface ShortcutGroupItem {
  name: string;
  path: string;
  args?: string;
}

export interface ShortcutGroup {
  id: string;
  name: string;
  icon: string;
  items: ShortcutGroupItem[];
}

// --- Admin & System Info ---

export interface AdminStatus {
  isAdmin: boolean;
  osVersion: string;
  osBuild: string;
  computerName: string;
  username: string;
  arch: string;
}

// --- Telemetry, Live GPU, Displays & Health Audit ---

export type DriveKind = 'NVMe' | 'SSD' | 'HDD' | 'Unknown';

export interface DriveInfo {
  letter: string;
  label: string;
  fileSystem: string;
  driveType: DriveKind;
  usedBytes: number;
  totalBytes: number;
  freeBytes: number;
  usedPercent: number;
}

export interface GpuLiveStats {
  name: string;
  vendor: 'NVIDIA' | 'AMD' | 'Intel' | 'Unknown';
  driverVersion: string;
  vramTotalMb: number;
  vramUsedMb: number | null;
  temperatureC: number | null;
  hotspotC: number | null;
  utilizationPercent: number | null;
  coreClockMhz: number | null;
  memClockMhz: number | null;
  powerWatts: number | null;
  powerLimitWatts: number | null;
  fanPercent: number | null;
}

export interface DisplayInfo {
  name: string;
  width: number;
  height: number;
  currentHz: number;
  maxSupportedHz: number;
  isRefreshRateTrap: boolean;
  isPrimary: boolean;
}

export interface SystemTelemetry {
  cpuPercent: number;
  cpuName: string;
  cpuCores: number;
  cpuSpeedGhz: number;
  cpuTempC: number | null;
  ramUsedBytes: number;
  ramTotalBytes: number;
  ramPercent: number;
  gpuName: string;
  gpus: GpuLiveStats[];
  displays: DisplayInfo[];
  refreshRateTrapDetected: boolean;
  drives: DriveInfo[];
  uptimeSeconds: number;
  pingMs: number | null;
  networkName: string;
  healthScore: number; // 0-100
  isBoostActive: boolean;
  timestamp: number;
}

export type AuditSeverity = 'critical' | 'warning' | 'info' | 'ok';

export interface BottleneckFinding {
  id: string;
  severity: AuditSeverity;
  category: 'display' | 'gpu' | 'cpu' | 'ram' | 'disk' | 'network' | 'security' | 'system';
  title: string;
  description: string;
  recommendation: string;
  actionLabel?: string;
  actionTarget?: string;
}

export interface HealthAuditResult {
  score: number;
  findings: BottleneckFinding[];
  hardwareTier: 'budget' | 'midrange' | 'high-end' | 'enthusiast';
  recommendedTweakIds: string[];
  recommendedNetworkTweakIds: string[];
  summary: string;
  auditedAt: string;
}

// --- Quick Boost (Revertable) & Profiles ---

export type ProfileId = 'gaming' | 'balanced' | 'battery';

export interface ProfileDefinition {
  id: ProfileId;
  name: string;
  subtitle: string;
  description: string;
  badge: string;
  powerPlan: 'ultimate' | 'balanced' | 'power_saver';
  enabledTweaks: string[];
  enabledNetworkTweaks: string[];
}

export interface QuickBoostResult {
  success: boolean;
  freedRamMb: number;
  cleanedJunkBytes: number;
  dnsFlushed: boolean;
  tweaksApplied: number;
  durationMs: number;
  summary: string;
  details: string[];
}

export interface QuickBoostState {
  active: boolean;
  activatedAt?: string;
  lastResult?: QuickBoostResult;
}

// --- Gaming & Windows Tweaks ---

export type TweakCategory =
  | 'ai'
  | 'gaming'
  | 'power'
  | 'system'
  | 'win11'
  | 'privacy'
  | 'update'
  | 'visual';

/** What the change is really worth in games: a certain effect, one that needs the right PC, or none. */
export type TweakEvidence = 'works' | 'depends' | 'cosmetic';
export type TweakRisk = 'safe' | 'moderate';

export interface TweakDefinition {
  id: string;
  name: string;
  description: string;
  category: TweakCategory;
  evidence: TweakEvidence;
  risk: TweakRisk;
  requiresAdmin: boolean;
  requiresReboot?: boolean;
  recommended: boolean;
  benefitBadge: string;
  warning?: string;
  technicalDetails?: string;
  sourceRef?: string;
}

export interface TweakState extends TweakDefinition {
  enabled: boolean;
  supported: boolean;
  lastChanged?: string;
}

export type TweakItem = TweakState;

export interface TweakApplyResult {
  id: string;
  enabled: boolean;
  success: boolean;
  message: string;
  requiresAdmin?: boolean;
  requiresReboot?: boolean;
  backupId?: string;
}

export interface BatchTweakResult {
  applied: number;
  failed: number;
  skipped: number;
  results: TweakApplyResult[];
  message: string;
}

// --- Games Library & Auto-Game-Boost Watchdog ---

export type GameLauncher =
  | 'steam'
  | 'epic'
  | 'gog'
  | 'riot'
  | 'battlenet'
  | 'xbox'
  | 'custom';

export type ProcessPriorityLevel = 'normal' | 'above_normal' | 'high';
export type CpuAffinityProfile = 'default' | 'no-cpu0' | 'performance-cores';

export type RulePriority = 'idle' | 'below_normal' | ProcessPriorityLevel;
export type RuleIoPriority = 'very_low' | 'low' | 'normal';
export type RuleGpuPriority = 'below_normal' | ProcessPriorityLevel;

/** Applied each time the program starts. null means "leave as it is". */
export interface ProgramRule {
  exe: string;
  enabled: boolean;
  priority: RulePriority | null;
  io: RuleIoPriority | null;
  gpu: RuleGpuPriority | null;
  /** Logical processors the program should prefer. */
  cpus: number[] | null;
}

export interface ProgramRuleStatus extends ProgramRule {
  running: number;
  /** What Windows or an anti-cheat refused, for the instances running now. */
  error: string | null;
}

export interface LogicalCpu {
  logical: number;
  core: number;
  cache: number;
  efficiency: number;
}

/** Time counters of one logical processor since boot, in ms. */
export interface CpuTimes {
  idle: number;
  total: number;
}

/** Totals since boot; two readings give a speed. */
export interface LiveCounters {
  /** When they were read, in ms. */
  at: number;
  cpus: CpuTimes[];
  net: { id: number; received: number; sent: number }[];
  /** Times in 100 ns units. */
  disks: { id: number; read: number; written: number; idleTime: number; queryTime: number }[];
}

export interface GamePresetDefinition {
  id: string;
  name: string;
  matchKeywords: string[];
  steamAppId?: string;
  exeNames: string[];
  recommendedLaunchOptions: string;
  recommendedPriority: ProcessPriorityLevel;
  recommendedAffinity: CpuAffinityProfile;
  fpsTip: string;
}

export interface DetectedGame {
  id: string;
  name: string;
  launcher: GameLauncher;
  installDir: string;
  exeName?: string;
  exePath?: string;
  appId?: string;
  hasPreset: boolean;
  presetSummary?: string;
  recommendedLaunchOptions?: string;
  appliedLaunchOptions?: string;
  priority: ProcessPriorityLevel;
  cpuAffinityProfile: CpuAffinityProfile;
  optimized: boolean;
  configBackupExists: boolean;
  lastOptimizedAt?: string;
}

export interface GameOptimizeOptions {
  applyLaunchOptions?: boolean;
  launchOptions?: string;
  priority?: ProcessPriorityLevel;
  cpuAffinityProfile?: CpuAffinityProfile;
  applyQoS?: boolean;
}

export interface AutoBoostConfig {
  version?: number;
  enabled: boolean;
  delaySeconds: number;
  gamePriority: ProcessPriorityLevel;
  cpuAffinityProfile: CpuAffinityProfile;
  enableKernelTimer: boolean;
  trimBackgroundRam: boolean;
  suspendBackgroundProcesses: boolean;
  /** Closes Steam's browser-based interface for the length of the game. */
  pauseSteamUi: boolean;
  suspendList: string[];
  excludeGames: string[];
  borderlessGames: string[];
  aggressiveUiSleep: boolean;
}

export interface AutoBoostStatus {
  watching: boolean;
  activeGameName: string | null;
  activeGamePid: number | null;
  suspendedPids: number[];
  steamUiPaused: boolean;
  timerResolutionMs: number | null;
  lastEvent: string | null;
  config: AutoBoostConfig;
}

// --- FPS measurement ---

export interface FpsSummary {
  frames: number;
  seconds: number;
  avgFps: number;
  low1Fps: number;
  low01Fps: number;
  p99Ms: number;
  stutters: number;
  gpuBusyPercent: number;
}

export interface FpsLive {
  pid: number;
  fps: number;
  frameMs: number;
  low1Fps: number | null;
  gpuBusyPercent: number;
  presentMode: string;
  graph: number[];
}

/** 'denied': Windows only lets administrators and "Performance Log Users" trace frames. */
export type FpsState = 'idle' | 'measuring' | 'denied' | 'error';

export interface FpsStatus {
  state: FpsState;
  game: string | null;
  pid: number | null;
  message: string | null;
  live: FpsLive | null;
  /** Only frames drawn while the game is the front window are counted. */
  focused: boolean;
  /** Benchmark run in progress. */
  capture: { testId: string; side: FpsTestSide; endsAt: number } | null;
}

export interface FpsSession {
  id: string;
  game: string;
  startedAt: string;
  summary: FpsSummary;
}

export type FpsTestSide = 'before' | 'after';

export interface FpsTest {
  id: string;
  game: string;
  change: string;
  tweakId: string | null;
  /** State the tweak is switched to between the two sides. */
  tweakEnable: boolean;
  seconds: number;
  createdAt: string;
  before: FpsSummary[];
  after: FpsSummary[];
}

export interface MetricComparison {
  before: number;
  after: number;
  percent: number;
  marginPercent: number;
  result: 'better' | 'worse' | 'same';
}

export interface FpsVerdict {
  avg: MetricComparison;
  low1: MetricComparison;
  result: 'better' | 'worse' | 'same' | 'mixed';
}

export interface MeasurableWindow {
  name: string;
  pid: number;
  title: string;
  foreground: boolean;
}

// --- Disk, Storage, Duplicates, SMART & Uninstaller ---

export type JunkGroup = 'system' | 'shaders' | 'browsers' | 'launchers' | 'recycle';

export interface JunkCategory {
  id: string;
  name: string;
  description: string;
  group: JunkGroup;
  pathHint: string;
  sizeBytes: number;
  fileCount: number;
  requiresAdmin: boolean;
  safeByDefault: boolean;
}

export interface JunkScanResult {
  categories: JunkCategory[];
  totalBytes: number;
  totalFiles: number;
  scannedAt: string;
}

export interface JunkCategoryCleanResult {
  id: string;
  freedBytes: number;
  deletedFiles: number;
  error?: string;
}

export interface JunkCleanResult {
  freedBytes: number;
  deletedFiles: number;
  skippedFiles: number;
  categoryResults: JunkCategoryCleanResult[];
  message: string;
}

export interface LargeFileEntry {
  path: string;
  name: string;
  directory: string;
  extension: string;
  sizeBytes: number;
  modifiedAt: string;
}

export interface LargeFileScanResult {
  files: LargeFileEntry[];
  totalScannedSizeBytes: number;
  rootPath: string;
  minSizeMb: number;
  scannedAt: string;
}

export interface DiskCategoryBreakdown {
  category: string;
  label: string;
  sizeBytes: number;
  fileCount: number;
  color: string;
}

export interface DiskAnalysisResult {
  rootPath: string;
  totalAnalyzedBytes: number;
  categories: DiskCategoryBreakdown[];
  largeFiles: LargeFileEntry[];
  scannedAt: string;
}

export interface DuplicateFileEntry {
  path: string;
  name: string;
  modifiedAt: string;
}

export interface DuplicateFileGroup {
  hash: string;
  sizeBytes: number;
  wastedBytes: number;
  files: DuplicateFileEntry[];
}

export interface DuplicateScanResult {
  groups: DuplicateFileGroup[];
  totalGroups: number;
  totalWastedBytes: number;
  rootPath: string;
  scannedAt: string;
}

export interface SmartDriveHealth {
  deviceId: string;
  friendlyName: string;
  mediaType: DriveKind;
  busType: string;
  healthStatus: 'Healthy' | 'Warning' | 'Unhealthy' | 'Unknown';
  sizeBytes: number;
  temperatureC: number | null;
  wearPercent: number | null;
  readErrors: number | null;
  writeErrors: number | null;
  powerOnHours: number | null;
}

export interface DriveOptimizeItem {
  letter: string;
  driveType: string;
  action: string;
  success: boolean;
  message: string;
}

export interface DriveOptimizeResult {
  success: boolean;
  drivesProcessed: DriveOptimizeItem[];
  message: string;
}

export interface InstalledProgram {
  id: string;
  name: string;
  publisher: string;
  version: string;
  installDate: string;
  estimatedSizeKb: number;
  installLocation: string;
  uninstallString: string;
  quietUninstallString?: string;
  /** Data URL. */
  icon?: string;
  source: 'registry-64' | 'registry-32' | 'registry-user' | 'steam' | 'epic';
}

export interface ProgramLeftover {
  id: string;
  type: 'folder' | 'shortcut' | 'registry';
  path: string;
  sizeBytes: number;
  safe: boolean;
}

// --- Internet & Network ---

export type DnsPresetId =
  | 'cloudflare'
  | 'google'
  | 'quad9'
  | 'adguard'
  | 'opendns'
  | 'dhcp';

export interface DnsPreset {
  id: DnsPresetId;
  name: string;
  description: string;
  primary: string;
  secondary: string;
  badge: string;
}

export interface DnsBenchmarkResult {
  presetId: DnsPresetId;
  name: string;
  server: string;
  pingMs: number | null;
  fastest: boolean;
}

export interface NetworkAdapterInfo {
  name: string;
  description: string;
  status: 'Up' | 'Down' | 'Unknown';
  macAddress: string;
  ipv4: string;
  speedMbps: number | null;
  dnsServers: string[];
  activeDnsPreset: DnsPresetId | 'custom';
  isWireless: boolean;
}

export interface LatencyTargetResult {
  id: string;
  name: string;
  host: string;
  region: string;
  pingMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  jitterMs: number | null;
  packetLossPercent: number;
  status: 'good' | 'fair' | 'poor' | 'timeout';
}

export interface LatencyTestResult {
  targets: LatencyTargetResult[];
  averagePingMs: number | null;
  averageJitterMs: number | null;
  rating: 'excellent' | 'good' | 'fair' | 'poor';
  testedAt: string;
}

export interface NetworkTweakDefinition {
  id: string;
  name: string;
  description: string;
  evidence: TweakEvidence;
  requiresAdmin: boolean;
  recommended: boolean;
  benefitBadge: string;
  warning?: string;
  technicalDetails?: string;
  sourceRef?: string;
}

export interface NetworkTweakState extends NetworkTweakDefinition {
  enabled: boolean;
  supported: boolean;
}

export interface QosRuleInfo {
  name: string;
  appPath: string;
  dscpValue: number;
}

export interface HostsBlockerStatus {
  enabled: boolean;
  blockedDomainsCount: number;
  lastUpdated?: string;
}

export interface CustomPingResult {
  host: string;
  reachable: boolean;
  avgMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  jitterMs: number | null;
  packetLoss: number;
}

export interface MtuTestResult {
  host: string;
  optimalMtu: number | null;
  maxPayloadBytes: number | null;
  status: 'optimal' | 'suboptimal' | 'error';
  message: string;
}

// --- Startup, Processes, Services, Debloat & BIOS/Hardware ---

export type StartupImpact = 'high' | 'medium' | 'low';
export type StartupSource = 'hkcu' | 'hklm' | 'folder' | 'scheduled-task';

export interface StartupItem {
  id: string;
  name: string;
  publisher: string;
  command: string;
  source: StartupSource;
  location: string;
  enabled: boolean;
  impact: StartupImpact;
  requiresAdmin: boolean;
}

export interface ProcessInfo {
  pid: number;
  name: string;
  title: string;
  cpuPercent: number;
  memoryBytes: number;
  /** Everything the process read and wrote, cached files included. */
  ioBytesPerSec: number;
  priority: string;
  suspended?: boolean;
  isSystem: boolean;
  canKill: boolean;
  path?: string;
}

export type BackgroundCleanupCategory = 'updater' | 'heavy';

export interface BackgroundCleanupTarget {
  name: string;
  displayName: string;
  description: string;
  category: BackgroundCleanupCategory;
  pids: number[];
  instanceCount: number;
  memoryBytes: number;
  recommended: boolean;
}

export interface CloseBackgroundBatchResult {
  success: boolean;
  closedCount: number;
  failedCount: number;
  closedNames: string[];
  skippedProtected: string[];
  estimatedFreedBytes: number;
  ramBoostFreedBytes?: number;
  message: string;
}

export interface RamBoostResult {
  success: boolean;
  beforeUsedBytes: number;
  afterUsedBytes: number;
  freedBytes: number;
  processesTrimmed: number;
  workingSetFreedMb?: number;
  standbyFreedMb?: number;
  message: string;
}

export type ServiceStartType = 'Automatic' | 'Manual' | 'Disabled' | 'Unknown';

export interface ManagedServiceDefinition {
  name: string;
  displayName: string;
  description: string;
  recommendedStartType: 'Manual' | 'Disabled';
  risk: TweakRisk;
  warning?: string;
  category: 'telemetry' | 'gaming' | 'system' | 'xbox';
}

export interface WindowsServiceInfo extends ManagedServiceDefinition {
  status: 'Running' | 'Stopped' | 'Paused' | 'Unknown';
  startType: ServiceStartType;
}

export interface DebloatAppDefinition {
  id: string;
  packageName: string;
  displayName: string;
  publisher: string;
  description: string;
  category: 'bloat' | 'telemetry' | 'media' | 'communication';
  safeToRemove: boolean;
}

export interface DebloatAppInfo extends DebloatAppDefinition {
  installed: boolean;
}

export interface DriverSummary {
  category: string;
  name: string;
  version: string;
  date: string;
}

export interface BiosHardwareInfo {
  motherboardVendor: string;
  motherboardModel: string;
  biosVendor: string;
  biosVersion: string;
  biosReleaseDate: string;
  secureBootEnabled: boolean | null;
  tpmPresent: boolean;
  tpmReady: boolean;
  tpmVersion: string;
  virtualizationEnabled: boolean | null;
  vbsStatus: 'Off' | 'EnabledNotRunning' | 'Running' | 'Unknown';
  hvciEnabled: boolean | null;
  ramSpeedMhz: number | null;
  ramConfiguredSpeedMhz: number | null;
  ramModulesCount: number;
  ramChannelMode: 'Single' | 'Dual' | 'Quad' | 'Unknown';
  ramXmpLikelyEnabled: boolean | null;
  antiCheatReady: boolean;
  antiCheatNotes: string[];
  drivers: DriverSummary[];
  gpuMsiSupported?: boolean | null;
  isLaptop?: boolean;
}

// --- WinGet App Manager, Hibernation, Telemetry Tasks & Legacy Panels ---

export type WingetAppCategory =
  | 'gaming'
  | 'monitoring'
  | 'utilities'
  | 'browsers'
  | 'runtimes';

export interface WingetAppCatalogItem {
  id: string;
  name: string;
  category: WingetAppCategory;
  description: string;
  badge?: string;
}

export interface WingetAppStatus extends WingetAppCatalogItem {
  installed: boolean;
  installedVersion?: string;
  availableVersion?: string;
  hasUpdate: boolean;
}

export interface WingetStatusResponse {
  wingetAvailable: boolean;
  apps: WingetAppStatus[];
  outdatedCount: number;
  checkedAt: string;
  error?: string;
}

export interface WingetActionResult {
  success: boolean;
  message: string;
  output?: string;
  updatedCount?: number;
  installedCount?: number;
}

export interface HibernationInfo {
  enabled: boolean;
  fileSizeBytes: number;
  isLaptop: boolean;
  recommendation: string;
}

export interface TelemetryTaskCatalogItem {
  path: string;
  name: string;
  description: string;
  category: 'telemetry' | 'feedback' | 'diagnostic';
}

export interface TelemetryTaskItem {
  path: string;
  name: string;
  description: string;
  enabled: boolean;
  state: 'Ready' | 'Running' | 'Disabled' | 'NotFound' | 'Unknown';
}

export type LegacyPanelId = 'network' | 'power' | 'sound' | 'programs' | 'system';

// --- Backup, Watchdog, Rescue Toolkit & Logs ---

export type BackupEntryType =
  | 'tweak'
  | 'network'
  | 'dns'
  | 'startup'
  | 'service'
  | 'game-config'
  | 'profile'
  | 'restore-point';

export interface BackupEntry {
  id: string;
  timestamp: string;
  type: BackupEntryType;
  targetId: string;
  label: string;
  description: string;
  previousState: Record<string, unknown>;
  restored?: boolean;
}

export interface WatchdogStatus {
  enabled: boolean;
  activeStep: string | null;
  disabledSteps: string[];
  lastRollbackReason: string | null;
}

export type ActionLogModule =
  | 'system'
  | 'gaming'
  | 'games'
  | 'disk'
  | 'network'
  | 'startup'
  | 'backup'
  | 'rescue'
  | 'profile';

export type ActionLogStatus = 'success' | 'warning' | 'error' | 'info';

export interface ActionLogEntry {
  id: string;
  timestamp: string;
  module: ActionLogModule;
  action: string;
  status: ActionLogStatus;
  details: string;
}

export interface ProfileExportData {
  version: string;
  exportedAt: string;
  appName: 'FPSMAX';
  activeProfile: ProfileId;
  enabledTweaks: string[];
  enabledNetworkTweaks: string[];
  dnsPreset?: DnsPresetId;
  theme?: ThemeId;
}

export interface ExportProfileResult extends ActionResult {
  filePath?: string;
}

export interface ImportProfileResult extends ActionResult {
  appliedCount?: number;
}

// --- Preload Bridge API (`window.fpsmax`) ---

export interface UpdateState {
  status: 'unsupported' | 'idle' | 'checking' | 'latest' | 'downloading' | 'ready' | 'error';
  version?: string;
  percent?: number;
}

export interface FpsmaxApi {
  // Updates
  getUpdateState: () => Promise<UpdateState>;
  checkForUpdates: () => Promise<UpdateState>;
  installUpdate: () => Promise<void>;
  onUpdateStateChange: (cb: (state: UpdateState) => void) => () => void;

  // Window controls
  minimize: () => Promise<void>;
  maximize: () => Promise<void>;
  close: () => Promise<void>;
  isMaximized: () => Promise<boolean>;
  onMaximizeChange: (cb: (maximized: boolean) => void) => () => void;
  onVisibilityChange?: (cb: (visible: boolean) => void) => () => void;

  // App Settings & Themes
  getAppSettings: () => Promise<AppSettings>;
  updateAppSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;

  // FPS measurement
  getFpsStatus: () => Promise<FpsStatus>;
  onFpsStatusChange: (cb: (status: FpsStatus) => void) => () => void;
  getMeasurableWindows: () => Promise<MeasurableWindow[]>;
  startFps: (pid: number, name: string) => Promise<ActionResult>;
  stopFps: () => Promise<void>;
  getFpsSessions: () => Promise<FpsSession[]>;
  clearFpsSessions: () => Promise<void>;
  getFpsTests: () => Promise<FpsTest[]>;
  onFpsTestsChange: (cb: (tests: FpsTest[]) => void) => () => void;
  createFpsTest: (test: Pick<FpsTest, 'game' | 'change' | 'tweakId' | 'tweakEnable' | 'seconds'>) => Promise<FpsTest>;
  deleteFpsTest: (id: string) => Promise<void>;
  /** Arms the in-game hotkey for this test; null disarms it. */
  armFpsTest: (arm: { id: string; side: FpsTestSide } | null) => Promise<ActionResult>;

  // Overlay (Alt+I)
  getOverlayConfig: () => Promise<OverlayConfig>;
  updateOverlayConfig: (patch: Partial<OverlayConfig>) => Promise<OverlayConfig>;
  toggleOverlay: (visible?: boolean) => Promise<OverlayConfig>;
  onOverlayConfigChange: (cb: (config: OverlayConfig) => void) => () => void;

  // Quick Launch Shortcut Groups
  getShortcutGroups: () => Promise<ShortcutGroup[]>;
  saveShortcutGroup: (group: ShortcutGroup) => Promise<ShortcutGroup[]>;
  deleteShortcutGroup: (id: string) => Promise<ShortcutGroup[]>;
  launchShortcutGroup: (id: string) => Promise<ActionResult>;

  // Admin & system info
  getAdminStatus: () => Promise<AdminStatus>;
  relaunchAsAdmin: () => Promise<ActionResult>;

  // Telemetry, GPU & Health Audit
  getTelemetry: () => Promise<SystemTelemetry>;
  getLiveCounters: () => Promise<LiveCounters>;
  getGpuStats: () => Promise<GpuLiveStats[]>;
  runHealthAudit: () => Promise<HealthAuditResult>;
  openDisplaySettings: () => Promise<ActionResult>;

  // Quick Boost (Revertable) & Profiles
  runQuickBoost: () => Promise<QuickBoostResult>;
  revertQuickBoost: () => Promise<ActionResult>;
  getQuickBoostState: () => Promise<QuickBoostState>;
  getActiveProfile: () => Promise<ProfileId>;
  applyProfile: (profileId: ProfileId) => Promise<ActionResult>;

  // Gaming & Windows Tweaks
  getTweaks: () => Promise<TweakState[]>;
  setTweak: (id: string, enabled: boolean) => Promise<TweakApplyResult>;
  applyRecommendedTweaks: (tweakIds?: string[]) => Promise<BatchTweakResult>;
  applyNvidiaGamingProfile: () => Promise<ActionResult>;

  // Installed Games Library & Auto-Game-Boost Watchdog
  scanInstalledGames: () => Promise<DetectedGame[]>;
  optimizeGame: (gameId: string, options?: GameOptimizeOptions) => Promise<ActionResult>;
  restoreGameConfig: (gameId: string) => Promise<ActionResult>;
  launchGame: (gameId: string) => Promise<ActionResult>;
  getAutoBoostStatus: () => Promise<AutoBoostStatus>;
  updateAutoBoostConfig: (patch: Partial<AutoBoostConfig>) => Promise<AutoBoostStatus>;
  testAutoBoost: (gameExe?: string) => Promise<ActionResult>;
  emergencyRevertAutoBoost: () => Promise<ActionResult>;
  setSteamUiPaused: (paused: boolean) => Promise<ActionResult>;
  getProgramRules: () => Promise<ProgramRuleStatus[]>;
  saveProgramRule: (rule: ProgramRule) => Promise<ActionResult>;
  deleteProgramRule: (exe: string) => Promise<ActionResult>;
  getCpuTopology: () => Promise<LogicalCpu[]>;
  getCpuTimes: () => Promise<CpuTimes[]>;
  setKernelTimerResolution: (enabled: boolean) => Promise<ActionResult>;

  // Disk, Shaders, Analyzer, Duplicates, SMART & Uninstaller
  scanJunk: () => Promise<JunkScanResult>;
  cleanJunk: (categoryIds: string[]) => Promise<JunkCleanResult>;
  cleanShaderCache: () => Promise<JunkCleanResult>;
  scanLargeFiles: (minSizeMb?: number, folderPath?: string) => Promise<LargeFileScanResult>;
  analyzeDisk: (folderPath?: string) => Promise<DiskAnalysisResult>;
  scanDuplicates: (folderPath?: string, minSizeMb?: number) => Promise<DuplicateScanResult>;
  deleteToRecycleBin: (filePath: string) => Promise<ActionResult>;
  openInExplorer: (filePath: string) => Promise<ActionResult>;
  getDriveHealth: () => Promise<SmartDriveHealth[]>;
  optimizeDrives: () => Promise<DriveOptimizeResult>;
  getInstalledPrograms: () => Promise<InstalledProgram[]>;
  uninstallProgram: (programId: string) => Promise<ActionResult>;
  scanProgramLeftovers: (
    programName: string,
    installLocation?: string
  ) => Promise<ProgramLeftover[]>;
  cleanProgramLeftovers: (leftoverPaths: string[]) => Promise<ActionResult>;
  getHibernationInfo: () => Promise<HibernationInfo>;
  setHibernationEnabled: (enabled: boolean) => Promise<ActionResult>;
  runWinSxSCleanup: () => Promise<ActionResult>;

  // WinGet App Installer & Bulk Updater
  getWingetStatus: () => Promise<WingetStatusResponse>;
  installWingetApps: (ids: string[]) => Promise<WingetActionResult>;
  upgradeAllWingetApps: () => Promise<WingetActionResult>;

  // Internet, Ping, DNS Benchmark, Tweaks, Hosts Blocker & QoS
  getNetworkAdapters: () => Promise<NetworkAdapterInfo[]>;
  testLatency: () => Promise<LatencyTestResult>;
  benchmarkDns: () => Promise<DnsBenchmarkResult[]>;
  setDnsPreset: (adapterName: string, presetId: DnsPresetId) => Promise<ActionResult>;
  getNetworkTweaks: () => Promise<NetworkTweakState[]>;
  setNetworkTweak: (id: string, enabled: boolean) => Promise<TweakApplyResult>;
  getHostsBlockerStatus: () => Promise<HostsBlockerStatus>;
  setHostsBlocker: (enabled: boolean) => Promise<ActionResult>;
  pingCustomHost: (host: string) => Promise<CustomPingResult>;
  testOptimalMtu: (host?: string) => Promise<MtuTestResult>;
  getQosRules: () => Promise<QosRuleInfo[]>;
  addGameQosRule: (appName: string, exeName: string) => Promise<ActionResult>;
  removeGameQosRule: (ruleName: string) => Promise<ActionResult>;
  flushDns: () => Promise<ActionResult>;
  resetNetworkStack: () => Promise<ActionResult>;
  renewIp: () => Promise<ActionResult>;

  // Startup, Processes, Services, Telemetry Tasks, Debloat & Read-Only BIOS/Hardware
  getStartupItems: () => Promise<StartupItem[]>;
  setStartupItem: (id: string, enabled: boolean) => Promise<ActionResult>;
  getProcesses: () => Promise<ProcessInfo[]>;
  getBackgroundCleanupTargets: () => Promise<BackgroundCleanupTarget[]>;
  closeBackgroundProcesses: (
    processNames: string[],
    boostRamAfter?: boolean
  ) => Promise<CloseBackgroundBatchResult>;
  killProcess: (pid: number) => Promise<ActionResult>;
  suspendProcess: (pid: number) => Promise<ActionResult>;
  resumeProcess: (pid: number) => Promise<ActionResult>;
  setProcessPriority: (pid: number, priority: ProcessPriorityLevel) => Promise<ActionResult>;
  setProcessAffinity: (pid: number, profile: CpuAffinityProfile) => Promise<ActionResult>;
  boostRam: () => Promise<RamBoostResult>;
  getManagedServices: () => Promise<WindowsServiceInfo[]>;
  setWindowsService: (
    name: string,
    startType: 'Automatic' | 'Manual' | 'Disabled'
  ) => Promise<ActionResult>;
  getTelemetryTasks: () => Promise<TelemetryTaskItem[]>;
  setTelemetryTask: (path: string, enabled: boolean) => Promise<ActionResult>;
  disableAllTelemetryTasks: () => Promise<ActionResult>;
  getDebloatApps: () => Promise<DebloatAppInfo[]>;
  removeDebloatApps: (packageNames: string[]) => Promise<ActionResult>;
  getBiosHardwareInfo: () => Promise<BiosHardwareInfo>;
  restartToUefi: () => Promise<ActionResult>;

  // Backup, Watchdog, Rescue Toolkit & Logs
  createRestorePoint: (description?: string) => Promise<ActionResult>;
  getBackups: () => Promise<BackupEntry[]>;
  restoreBackup: (id: string) => Promise<ActionResult>;
  restoreAllBackups: () => Promise<ActionResult>;
  getWatchdogStatus: () => Promise<WatchdogStatus>;
  resetWatchdogBlocks: () => Promise<ActionResult>;
  getActionLogs: () => Promise<ActionLogEntry[]>;
  exportProfile: () => Promise<ExportProfileResult>;
  importProfile: () => Promise<ImportProfileResult>;
  runSfcScan: () => Promise<ActionResult>;
  runDismRepair: () => Promise<ActionResult>;
  restartExplorer: () => Promise<ActionResult>;
  rebuildIconCache: () => Promise<ActionResult>;
  exportDiagnosticReport: () => Promise<ExportProfileResult>;
  resetWindowsUpdate: () => Promise<ActionResult>;
  repairWinget: () => Promise<ActionResult>;
  openLegacyPanel: (panel: LegacyPanelId) => Promise<ActionResult>;
}
