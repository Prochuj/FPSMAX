import { screen, shell } from 'electron';
import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import type {
  ActionResult,
  BottleneckFinding,
  DisplayInfo,
  DriveInfo,
  DriveKind,
  GpuLiveStats,
  HealthAuditResult,
  SystemTelemetry,
} from '../../src/shared/types';
import { getFpsmaxDataDir } from './backup-manager';

const execFileAsync = promisify(execFile);

const DRIVES_TTL_MS = 30_000;
const DRIVES_META_TTL_MS = 5 * 60_000;
const PING_TTL_MS = 10_000;
const GPU_TTL_MS = 4_000;
const WMI_GPU_TTL_MS = 10 * 60_000;
const WMI_GPU_NVIDIA_TTL_MS = 30 * 60_000;
const DISPLAYS_TTL_MS = 10 * 60_000;
const NETWORK_NAME_TTL_MS = 15_000;
const PS_MAX_BUFFER = 2 * 1024 * 1024;

interface CpuTotals {
  idle: number;
  total: number;
}

// Capture baseline CPU counters immediately at module load so even the 1st poll has a real delta
let prevCpuTotals: CpuTotals = readCpuTotals();
let lastCpuPercent = 0;

// Cached static CPU metadata
const staticCpus = os.cpus();
const staticCpuName = (staticCpus[0]?.model ?? 'Procesor').replace(/\s+/g, ' ').trim();
const staticCpuCores = staticCpus.length;
const staticCpuSpeedGhz = staticCpus[0]
  ? Number((staticCpus[0].speed / 1000).toFixed(2))
  : 0;

// Cached dynamic/semi-static metrics
let drivesCache: DriveInfo[] = [];
let drivesUpdatedAt = 0;
let drivesMetaUpdatedAt = 0;
let drivesInFlight: Promise<DriveInfo[]> | null = null;

let pingCache: number | null = null;
let pingUpdatedAt = 0;
let pingInFlight: Promise<number | null> | null = null;

let gpuCache: GpuLiveStats[] = [];
let gpuUpdatedAt = 0;
let gpuInFlight: Promise<GpuLiveStats[]> | null = null;

interface WindowsGpuPerfSample {
  utilizationPercent: number | null;
  vramUsedMb: number | null;
}

const GPU_PERF_TTL_MS = 6_000;
const GPU_PERF_STALE_FALLBACK_MS = 20_000;
const GPU_PERF_FAILURE_BACKOFF_MS = 60_000;
let gpuPerfCache: WindowsGpuPerfSample | null = null;
let gpuPerfUpdatedAt = 0;
let gpuPerfFailureCount = 0;
let gpuPerfNextRetryAt = 0;
let gpuPerfInFlight: Promise<WindowsGpuPerfSample> | null = null;

let wmiGpuCache: GpuLiveStats[] = [];
let wmiGpuUpdatedAt = 0;
let wmiGpuInFlight: Promise<GpuLiveStats[]> | null = null;

let nvidiaSmiPath: string | null | undefined = undefined;

let displaysCache: DisplayInfo[] = [];
let displaysUpdatedAt = 0;
let displaysInFlight: Promise<DisplayInfo[]> | null = null;
let screenListenersAttached = false;

let networkNameCache = 'Brak połączenia';
let networkNameUpdatedAt = 0;

let boostActiveFlag = readInitialBoostActive();
let hasCompletedColdWarmup = false;
let telemetryPaused = false;
let healthAuditInFlight: Promise<HealthAuditResult> | null = null;

const onDisplayEvent = (): void => {
  displaysUpdatedAt = 0;
};

function ensureScreenListeners(): void {
  if (screenListenersAttached) return;
  try {
    screen.on('display-added', onDisplayEvent);
    screen.on('display-removed', onDisplayEvent);
    screen.on('display-metrics-changed', onDisplayEvent);
    screenListenersAttached = true;
  } catch {
    // Screen API not ready yet
  }
}

export function setTelemetryPaused(paused: boolean): void {
  telemetryPaused = paused;
}

export function disposeTelemetry(): void {
  telemetryPaused = true;
  if (screenListenersAttached) {
    try {
      screen.removeListener('display-added', onDisplayEvent);
      screen.removeListener('display-removed', onDisplayEvent);
      screen.removeListener('display-metrics-changed', onDisplayEvent);
    } catch {
      // Ignore during shutdown
    }
    screenListenersAttached = false;
  }
}

export function getCachedDrives(): DriveInfo[] {
  return drivesCache.map((d) => ({ ...d }));
}

function readInitialBoostActive(): boolean {
  try {
    const file = path.join(getFpsmaxDataDir(), 'quick-boost-state.json');
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { active?: boolean };
      return Boolean(parsed.active);
    }
  } catch {
    // Ignore
  }
  return false;
}

export function setTelemetryBoostActive(active: boolean): void {
  boostActiveFlag = active;
}

function readCpuTotals(): CpuTotals {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total +=
      cpu.times.user +
      cpu.times.nice +
      cpu.times.sys +
      cpu.times.idle +
      cpu.times.irq;
  }
  return { idle, total };
}

function sampleCpuPercent(): number {
  const current = readCpuTotals();
  const totalDiff = current.total - prevCpuTotals.total;
  const idleDiff = current.idle - prevCpuTotals.idle;
  if (totalDiff > 0) {
    prevCpuTotals = current;
    const busy = Math.max(0, totalDiff - idleDiff);
    lastCpuPercent = Math.min(100, Math.max(0, Math.round((busy / totalDiff) * 100)));
  }
  return lastCpuPercent;
}

function getActiveNetworkNameInstant(): string {
  const now = Date.now();
  if (networkNameUpdatedAt > 0 && now - networkNameUpdatedAt < NETWORK_NAME_TTL_MS) {
    return networkNameCache;
  }
  const ifaces = os.networkInterfaces();
  let fallback = 'Brak połączenia';
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    for (const entry of list) {
      if (entry.family === 'IPv4' && !entry.internal) {
        if (!/vEthernet|Loopback|Virtual|VMware|VirtualBox|Tailscale|ZeroTier/i.test(name)) {
          networkNameCache = name;
          networkNameUpdatedAt = now;
          return name;
        }
        fallback = name;
      }
    }
  }
  networkNameCache = fallback;
  networkNameUpdatedAt = now;
  return fallback;
}

function parseNullableNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.trim();
  if (!cleaned || /n\/a|not supported|\[/i.test(cleaned)) return null;
  const num = Number(cleaned.replace(',', '.'));
  return Number.isFinite(num) ? num : null;
}

function detectGpuVendor(name: string): GpuLiveStats['vendor'] {
  if (/nvidia|geforce|quadro|rtx|gtx/i.test(name)) return 'NVIDIA';
  if (/amd|radeon|rx\s?\d|vega|firepro/i.test(name)) return 'AMD';
  if (/intel|arc|uhd|iris|hd graphics/i.test(name)) return 'Intel';
  return 'Unknown';
}

function resolveNvidiaSmiPath(): string | null {
  if (nvidiaSmiPath !== undefined) return nvidiaSmiPath;
  const candidates = [
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'nvidia-smi.exe'),
    'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      nvidiaSmiPath = candidate;
      return nvidiaSmiPath;
    }
  }
  nvidiaSmiPath = 'nvidia-smi.exe';
  return nvidiaSmiPath;
}

async function queryNvidiaSmi(): Promise<GpuLiveStats[]> {
  const exe = resolveNvidiaSmiPath();
  if (!exe) return [];

  try {
    const { stdout } = await execFileAsync(
      exe,
      [
        '--query-gpu=name,driver_version,temperature.gpu,utilization.gpu,memory.used,memory.total,clocks.gr,clocks.mem,power.draw,power.limit,fan.speed',
        '--format=csv,noheader,nounits',
      ],
      {
        timeout: 3000,
        windowsHide: true,
        maxBuffer: 512 * 1024,
      }
    );

    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const result: GpuLiveStats[] = [];
    for (const line of lines) {
      const parts = line.split(',').map((p) => p.trim());
      if (parts.length < 6) continue;
      const [
        name,
        driverVersion,
        temp,
        util,
        vramUsed,
        vramTotal,
        coreClock,
        memClock,
        powerDraw,
        powerLimit,
        fan,
      ] = parts;

      result.push({
        name: name || 'NVIDIA GPU',
        vendor: 'NVIDIA',
        driverVersion: driverVersion || 'Nieznany',
        vramTotalMb: Math.round(parseNullableNumber(vramTotal) ?? 0),
        vramUsedMb:
          parseNullableNumber(vramUsed) !== null
            ? Math.round(parseNullableNumber(vramUsed)!)
            : null,
        temperatureC:
          parseNullableNumber(temp) !== null ? Math.round(parseNullableNumber(temp)!) : null,
        utilizationPercent:
          parseNullableNumber(util) !== null ? Math.round(parseNullableNumber(util)!) : null,
        coreClockMhz:
          parseNullableNumber(coreClock) !== null
            ? Math.round(parseNullableNumber(coreClock)!)
            : null,
        memClockMhz:
          parseNullableNumber(memClock) !== null
            ? Math.round(parseNullableNumber(memClock)!)
            : null,
        powerWatts:
          parseNullableNumber(powerDraw) !== null
            ? Number(parseNullableNumber(powerDraw)!.toFixed(1))
            : null,
        powerLimitWatts:
          parseNullableNumber(powerLimit) !== null
            ? Number(parseNullableNumber(powerLimit)!.toFixed(1))
            : null,
        fanPercent:
          parseNullableNumber(fan) !== null ? Math.round(parseNullableNumber(fan)!) : null,
        nvidiaSmiAvailable: true,
      });
    }
    return result;
  } catch {
    if (nvidiaSmiPath === 'nvidia-smi.exe') {
      // Not present in PATH either
      nvidiaSmiPath = null;
    }
    return [];
  }
}

async function queryWmiGpus(hasNvidiaLive = false): Promise<GpuLiveStats[]> {
  const now = Date.now();
  const ttl = hasNvidiaLive ? WMI_GPU_NVIDIA_TTL_MS : WMI_GPU_TTL_MS;
  if (wmiGpuUpdatedAt > 0 && now - wmiGpuUpdatedAt < ttl) {
    return wmiGpuCache;
  }
  if (wmiGpuInFlight) return wmiGpuInFlight;

  wmiGpuInFlight = (async () => {
    try {
      const psScript = `
$gpus = Get-CimInstance -ClassName Win32_VideoController -ErrorAction SilentlyContinue | ForEach-Object {
  $vramBytes = 0
  if ($_.AdapterRAM -and $_.AdapterRAM -gt 0) { $vramBytes = [uint64]$_.AdapterRAM }
  [PSCustomObject]@{
    name = [string]$_.Name
    driverVersion = [string]$_.DriverVersion
    vramMb = [int][Math]::Round($vramBytes / 1MB)
  }
}
$regVram = @{}
Get-ItemProperty -Path 'HKLM:\\SYSTEM\\ControlSet001\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' -ErrorAction SilentlyContinue | ForEach-Object {
  if ($_.DriverDesc -and $_.'HardwareInformation.qwMemorySize') {
    $regVram[[string]$_.DriverDesc] = [int][Math]::Round([uint64]$_.'HardwareInformation.qwMemorySize' / 1MB)
  }
}
$perfOk = $false; $perfUsage = $null; $perfVramMb = $null
if (-not ${hasNvidiaLive ? '$true' : '$false'}) {
  try {
    $v = 0.0
    $s2 = [wmisearcher]'SELECT DedicatedUsage FROM Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory'
    foreach ($o in $s2.Get()) { $perfOk = $true; $d = [double]$o['DedicatedUsage']; if ($d -gt $v) { $v = $d } }
    if ($perfOk) {
      $u = 0.0
      $s1 = [wmisearcher]"SELECT UtilizationPercentage FROM Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine WHERE Name LIKE '%engtype_3D%' AND UtilizationPercentage > 0"
      foreach ($o in $s1.Get()) { $u += [double]$o['UtilizationPercentage'] }
      $perfUsage = [int][Math]::Max(0, [Math]::Min(100, [Math]::Round($u)))
      $perfVramMb = [int][Math]::Max(0, [Math]::Round($v / 1MB))
    }
  } catch {}
}
$out = @($gpus) | ForEach-Object {
  $mb = $_.vramMb
  if ($regVram.ContainsKey($_.name) -and $regVram[$_.name] -gt $mb) { $mb = $regVram[$_.name] }
  [PSCustomObject]@{ name = $_.name; driverVersion = $_.driverVersion; vramMb = $mb }
}
[PSCustomObject]@{ gpus = @($out); perfOk = $perfOk; usage = $perfUsage; vramUsedMb = $perfVramMb } | ConvertTo-Json -Compress
`;
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        { timeout: 5000, windowsHide: true, maxBuffer: PS_MAX_BUFFER }
      );

      const raw = stdout.trim();
      if (!raw) return wmiGpuCache;
      const parsed = JSON.parse(raw) as {
        gpus?: Array<{ name?: string; driverVersion?: string; vramMb?: number }>;
        perfOk?: boolean;
        usage?: number | null;
        vramUsedMb?: number | null;
      };
      const rawGpus = parsed.gpus ?? [];
      const list = Array.isArray(rawGpus) ? rawGpus : [rawGpus];

      if (parsed.perfOk && (typeof parsed.usage === 'number' || typeof parsed.vramUsedMb === 'number')) {
        gpuPerfCache = {
          utilizationPercent:
            typeof parsed.usage === 'number'
              ? Math.max(0, Math.min(100, Math.round(parsed.usage)))
              : null,
          vramUsedMb:
            typeof parsed.vramUsedMb === 'number'
              ? Math.max(0, Math.round(parsed.vramUsedMb))
              : null,
        };
        gpuPerfUpdatedAt = Date.now();
      }

      wmiGpuCache = list
        .filter((g) => g.name && !/Microsoft Basic Display|Parsec|Virtual/i.test(g.name))
        .map((g) => {
          const name = (g.name || 'Karta graficzna').trim();
          return {
            name,
            vendor: detectGpuVendor(name),
            driverVersion: (g.driverVersion || 'Nieznany').trim(),
            vramTotalMb: typeof g.vramMb === 'number' && g.vramMb > 0 ? g.vramMb : 0,
            vramUsedMb: null,
            temperatureC: null,
            utilizationPercent: null,
            coreClockMhz: null,
            memClockMhz: null,
            powerWatts: null,
            powerLimitWatts: null,
            fanPercent: null,
            nvidiaSmiAvailable: false,
          };
        });
      wmiGpuUpdatedAt = Date.now();
      return wmiGpuCache;
    } catch {
      return wmiGpuCache;
    } finally {
      wmiGpuInFlight = null;
    }
  })();

  return wmiGpuInFlight;
}

const WINDOWS_GPU_PERF_ENCODED_CMD = Buffer.from(
  [
    '$ProgressPreference = "SilentlyContinue"',
    '$ok = 0; $u = 0.0; $v = 0.0',
    'try {',
    '  $s2 = [wmisearcher]"SELECT DedicatedUsage FROM Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory"',
    '  foreach ($o in $s2.Get()) { $ok = 1; $d = [double]$o["DedicatedUsage"]; if ($d -gt $v) { $v = $d } }',
    '  if ($ok -eq 1) {',
    '    $s1 = [wmisearcher]"SELECT UtilizationPercentage FROM Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine WHERE Name LIKE \'%engtype_3D%\' AND UtilizationPercentage > 0"',
    '    foreach ($o in $s1.Get()) { $u += [double]$o["UtilizationPercentage"] }',
    '  }',
    '} catch {}',
    'if ($ok -eq 0) {',
    '  try {',
    '    $c = Get-Counter -Counter @("\\GPU Engine(*engtype_3D)\\Utilization Percentage", "\\GPU Adapter Memory(*)\\Dedicated Usage") -ErrorAction Stop',
    '    $samples = @($c.CounterSamples)',
    '    if ($samples.Count -gt 0) {',
    '      $ok = 1',
    '      $u = ($samples | Where-Object { $_.Path -like "*gpu engine*" } | Measure-Object -Property CookedValue -Sum).Sum',
    '      $v = ($samples | Where-Object { $_.Path -like "*gpu adapter memory*" } | Measure-Object -Property CookedValue -Maximum).Maximum',
    '    }',
    '  } catch {}',
    '}',
    '$pct = [int][Math]::Max(0, [Math]::Min(100, [Math]::Round([double]$u)))',
    '$mb = [int][Math]::Max(0, [Math]::Round([double]$v / 1MB))',
    '[Console]::WriteLine("$ok,$pct,$mb")',
  ].join('\n'),
  'utf16le'
).toString('base64');

async function queryWindowsGpuPerfCounters(): Promise<WindowsGpuPerfSample> {
  const now = Date.now();
  if (gpuPerfCache && now - gpuPerfUpdatedAt < GPU_PERF_TTL_MS) {
    return gpuPerfCache;
  }
  if (gpuPerfNextRetryAt > now) {
    return gpuPerfCache && now - gpuPerfUpdatedAt < GPU_PERF_STALE_FALLBACK_MS
      ? gpuPerfCache
      : { utilizationPercent: null, vramUsedMb: null };
  }
  if (gpuPerfInFlight) return gpuPerfInFlight;

  gpuPerfInFlight = (async () => {
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-EncodedCommand',
          WINDOWS_GPU_PERF_ENCODED_CMD,
        ],
        { timeout: 2500, windowsHide: true, maxBuffer: 512 * 1024 }
      );

      const line = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /^\d+,\d+,\d+$/.test(l))
        .pop();

      if (line) {
        const [okStr, pctStr, mbStr] = line.split(',');
        if (okStr === '1') {
          const pct = Math.max(0, Math.min(100, parseInt(pctStr, 10)));
          const mb = Math.max(0, parseInt(mbStr, 10));
          gpuPerfCache = {
            utilizationPercent: Number.isFinite(pct) ? pct : null,
            vramUsedMb: Number.isFinite(mb) ? mb : null,
          };
          gpuPerfUpdatedAt = Date.now();
          gpuPerfFailureCount = 0;
          gpuPerfNextRetryAt = 0;
          return gpuPerfCache;
        }
      }

      gpuPerfFailureCount += 1;
      if (gpuPerfFailureCount >= 2) {
        gpuPerfNextRetryAt = Date.now() + GPU_PERF_FAILURE_BACKOFF_MS;
      }

      if (gpuPerfCache && Date.now() - gpuPerfUpdatedAt < GPU_PERF_STALE_FALLBACK_MS) {
        return gpuPerfCache;
      }
      return { utilizationPercent: null, vramUsedMb: null };
    } catch {
      gpuPerfFailureCount += 1;
      if (gpuPerfFailureCount >= 2) {
        gpuPerfNextRetryAt = Date.now() + GPU_PERF_FAILURE_BACKOFF_MS;
      }
      if (gpuPerfCache && Date.now() - gpuPerfUpdatedAt < GPU_PERF_STALE_FALLBACK_MS) {
        return gpuPerfCache;
      }
      return { utilizationPercent: null, vramUsedMb: null };
    } finally {
      gpuPerfInFlight = null;
    }
  })();

  return gpuPerfInFlight;
}

export async function getGpuStats(): Promise<GpuLiveStats[]> {
  const now = Date.now();
  const effectiveTtl =
    gpuCache.length > 0 && !gpuCache[0].nvidiaSmiAvailable
      ? GPU_PERF_TTL_MS
      : GPU_TTL_MS;
  if (gpuCache.length > 0 && now - gpuUpdatedAt < effectiveTtl) {
    return gpuCache.map((g) => ({ ...g }));
  }
  if (gpuInFlight) {
    const res = await gpuInFlight;
    return res.map((g) => ({ ...g }));
  }

  gpuInFlight = (async () => {
    const nvGpus = await queryNvidiaSmi();
    const wmiGpus = await queryWmiGpus(nvGpus.length > 0);
    const perf =
      nvGpus.length === 0 && wmiGpus.length > 0
        ? await queryWindowsGpuPerfCounters()
        : null;

    const combined: GpuLiveStats[] = nvGpus.map((g) => ({ ...g }));

    for (const wmi of wmiGpus) {
      const duplicate = combined.some(
        (existing) =>
          existing.vendor === wmi.vendor &&
          (existing.name.toLowerCase().includes(wmi.name.toLowerCase()) ||
            wmi.name.toLowerCase().includes(existing.name.toLowerCase()))
      );
      if (!duplicate) {
        combined.push({ ...wmi });
      }
    }

    // When nvidia-smi is absent (AMD / Intel GPUs), populate live 3D % and Dedicated VRAM via Windows GPU counters
    if (nvGpus.length === 0 && combined.length > 0 && perf) {
      if (perf.utilizationPercent !== null || perf.vramUsedMb !== null) {
        // Attach live counters to the primary discrete AMD/Intel GPU (highest VRAM first)
        let targetIdx = 0;
        let maxVram = -1;
        for (let i = 0; i < combined.length; i += 1) {
          if (combined[i].vramTotalMb > maxVram) {
            maxVram = combined[i].vramTotalMb;
            targetIdx = i;
          }
        }
        const target = combined[targetIdx];
        if (perf.utilizationPercent !== null) {
          target.utilizationPercent = perf.utilizationPercent;
        }
        if (perf.vramUsedMb !== null) {
          target.vramUsedMb =
            target.vramTotalMb > 0
              ? Math.min(target.vramTotalMb, perf.vramUsedMb)
              : perf.vramUsedMb;
        }
      }
    }

    gpuCache = combined;
    gpuUpdatedAt = Date.now();
    return combined;
  })();

  try {
    const res = await gpuInFlight;
    return res.map((g) => ({ ...g }));
  } finally {
    gpuInFlight = null;
  }
}

async function refreshDrivesSpaceNative(): Promise<boolean> {
  if (drivesCache.length === 0 || typeof fsp.statfs !== 'function') return false;
  try {
    const updated = await Promise.all(
      drivesCache.map(async (drive) => {
        const root = drive.letter.endsWith('\\') ? drive.letter : `${drive.letter}\\`;
        const st = await fsp.statfs(root);
        const totalBytes = Math.max(0, Math.round(st.blocks * st.bsize));
        const freeBytes = Math.max(0, Math.round(st.bfree * st.bsize));
        const usedBytes = Math.max(0, totalBytes - freeBytes);
        const usedPercent =
          totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 100)) : 0;
        return {
          ...drive,
          totalBytes,
          freeBytes,
          usedBytes,
          usedPercent,
        };
      })
    );
    drivesCache = updated;
    drivesUpdatedAt = Date.now();
    return true;
  } catch {
    return false;
  }
}

async function refreshDrives(forceMetadata = false): Promise<DriveInfo[]> {
  if (drivesInFlight) return drivesInFlight;

  drivesInFlight = (async () => {
    try {
      const now = Date.now();
      // Fast zero-spawn path: refresh free/used space natively via Node fs.statfs()
      if (
        !forceMetadata &&
        drivesCache.length > 0 &&
        now - drivesMetaUpdatedAt < DRIVES_META_TTL_MS
      ) {
        const nativeOk = await refreshDrivesSpaceNative();
        if (nativeOk) return drivesCache;
      }

      const psScript = `
$diskMedia = @{}
try {
  $phys = @{}
  Get-PhysicalDisk -ErrorAction SilentlyContinue | ForEach-Object {
    $kind = 'Unknown'
    if ($_.BusType -eq 'NVMe') { $kind = 'NVMe' }
    elseif ($_.MediaType -eq 'SSD') { $kind = 'SSD' }
    elseif ($_.MediaType -eq 'HDD') { $kind = 'HDD' }
    $phys[[string]$_.DeviceId] = $kind
  }
  Get-Partition -ErrorAction SilentlyContinue | Where-Object { $_.DriveLetter } | ForEach-Object {
    $dn = [string]$_.DiskNumber
    if ($phys.ContainsKey($dn)) {
      $diskMedia[[string]$_.DriveLetter] = $phys[$dn]
    }
  }
} catch {}

$drives = Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction SilentlyContinue | ForEach-Object {
  $letter = ([string]$_.DeviceID).TrimEnd(':')
  $total = [double]$_.Size
  $free = [double]$_.FreeSpace
  $used = [Math]::Max([double]0, $total - $free)
  $pct = if ($total -gt 0) { [int][Math]::Round(($used / $total) * 100) } else { 0 }
  $kind = if ($diskMedia.ContainsKey($letter)) { $diskMedia[$letter] } else { 'SSD' }
  [PSCustomObject]@{
    letter = "$($letter):"
    label = if ($_.VolumeName) { [string]$_.VolumeName } else { 'Dysk lokalny' }
    fileSystem = if ($_.FileSystem) { [string]$_.FileSystem } else { 'NTFS' }
    driveType = $kind
    usedBytes = [int64]$used
    totalBytes = [int64]$total
    freeBytes = [int64]$free
    usedPercent = $pct
  }
}
ConvertTo-Json -InputObject @($drives) -Compress
`;
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        { timeout: 6000, windowsHide: true, maxBuffer: PS_MAX_BUFFER }
      );
      const raw = stdout.trim();
      if (!raw) return drivesCache;
      const parsed = JSON.parse(raw) as DriveInfo | DriveInfo[];
      const list = Array.isArray(parsed) ? parsed : [parsed];
      drivesCache = list.map((d) => {
        const totalBytes = Math.max(0, Number(d.totalBytes) || 0);
        const freeBytes = Math.max(0, Number(d.freeBytes) || 0);
        let usedBytes = Math.max(0, Number(d.usedBytes) || 0);
        if (totalBytes > 0 && usedBytes === 0 && freeBytes < totalBytes) {
          usedBytes = Math.max(0, totalBytes - freeBytes);
        }
        let usedPercent = Math.max(0, Math.min(100, Number(d.usedPercent) || 0));
        if (totalBytes > 0 && usedPercent === 0 && usedBytes > 0) {
          usedPercent = Math.min(100, Math.round((usedBytes / totalBytes) * 100));
        }
        return {
          letter: String(d.letter || 'C:'),
          label: String(d.label || 'Dysk lokalny'),
          fileSystem: String(d.fileSystem || 'NTFS'),
          driveType: (['NVMe', 'SSD', 'HDD', 'Unknown'].includes(d.driveType)
            ? d.driveType
            : 'Unknown') as DriveKind,
          usedBytes,
          totalBytes,
          freeBytes,
          usedPercent,
        };
      });
      const ts = Date.now();
      drivesUpdatedAt = ts;
      drivesMetaUpdatedAt = ts;
      return drivesCache;
    } catch {
      return drivesCache;
    } finally {
      drivesInFlight = null;
    }
  })();

  return drivesInFlight;
}

// Prebuilt minimal DNS A-record query packet for cloudflare.com (0 process spawns for ping)
const CLOUDFLARE_DNS_PROBE = Buffer.from([
  0x12, 0x34, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x0a, 0x63, 0x6c, 0x6f, 0x75, 0x64, 0x66, 0x6c, 0x61, 0x72, 0x65,
  0x03, 0x63, 0x6f, 0x6d, 0x00, 0x00, 0x01, 0x00, 0x01,
]);

function probeUdpPing1111(timeoutMs = 1100): Promise<number | null> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;
    const timer = setTimeout(() => done(null), timeoutMs);
    const done = (ms: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Ignore
      }
      resolve(ms);
    };
    const start = performance.now();
    socket.once('message', () => {
      done(Math.max(1, Math.round(performance.now() - start)));
    });
    socket.once('error', () => done(null));
    socket.send(CLOUDFLARE_DNS_PROBE, 53, '1.1.1.1', (err) => {
      if (err) done(null);
    });
  });
}

function probeTcpPing1111(timeoutMs = 1200): Promise<number | null> {
  return new Promise((resolve) => {
    const start = performance.now();
    const socket = net.createConnection({ host: '1.1.1.1', port: 443 });
    let settled = false;
    const done = (ms: number | null): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ms);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      done(Math.max(1, Math.round(performance.now() - start)));
    });
    socket.once('timeout', () => done(null));
    socket.once('error', () => done(null));
  });
}

async function refreshPing(): Promise<number | null> {
  if (pingInFlight) return pingInFlight;

  pingInFlight = (async () => {
    try {
      // Zero-spawn native UDP RTT to 1.1.1.1:53 with TCP 1.1.1.1:443 fallback
      let ms = await probeUdpPing1111(1100);
      if (ms === null) {
        ms = await probeTcpPing1111(1200);
      }
      pingCache = ms;
      pingUpdatedAt = Date.now();
      return pingCache;
    } catch {
      pingCache = null;
      pingUpdatedAt = Date.now();
      return null;
    } finally {
      pingInFlight = null;
    }
  })();

  return pingInFlight;
}

async function refreshDisplays(force = false): Promise<DisplayInfo[]> {
  ensureScreenListeners();
  if (!force && displaysCache.length > 0 && Date.now() - displaysUpdatedAt < DISPLAYS_TTL_MS) {
    return displaysCache;
  }
  if (displaysInFlight) return displaysInFlight;

  displaysInFlight = (async () => {
    // Electron screen API gives accurate instant display geometry + current refresh rate
    let electronDisplays: Electron.Display[] = [];
    let primaryId = -1;
    try {
      electronDisplays = screen.getAllDisplays();
      primaryId = screen.getPrimaryDisplay().id;
    } catch {
      electronDisplays = [];
    }

    // Query max supported refresh rate at current resolution via Win32 EnumDisplaySettingsW
    // Only runs once on cold start or when Electron screen reports a display/metrics change!
    let psDisplayInfo: Array<{
      deviceName: string;
      width: number;
      height: number;
      currentHz: number;
      maxHz: number;
      isPrimary: boolean;
    }> = [];

    try {
      const psScript = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class FpsmaxDisplayHelper {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
    public short dmSpecVersion; public short dmDriverVersion; public short dmSize; public short dmDriverExtra;
    public int dmFields;
    public int dmPositionX; public int dmPositionY; public int dmDisplayOrientation; public int dmDisplayFixedOutput;
    public short dmColor; public short dmDuplex; public short dmYResolution; public short dmTTOption; public short dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
    public short dmLogPixels; public int dmBitsPerPel; public int dmPelsWidth; public int dmPelsHeight;
    public int dmDisplayFlags; public int dmDisplayFrequency;
    public int dmICMMethod; public int dmICMIntent; public int dmMediaType; public int dmDitherType;
    public int dmReserved1; public int dmReserved2; public int dmPanningWidth; public int dmPanningHeight;
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern bool EnumDisplaySettingsW(string lpszDeviceName, int iModeNum, ref DEVMODE lpDevMode);
}
"@ -ErrorAction Stop

Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
$results = New-Object System.Collections.Generic.List[object]
foreach ($scr in [System.Windows.Forms.Screen]::AllScreens) {
  $dm = New-Object FpsmaxDisplayHelper+DEVMODE
  $dm.dmSize = [System.Runtime.InteropServices.Marshal]::SizeOf($dm)
  $curW = $scr.Bounds.Width; $curH = $scr.Bounds.Height; $curHz = 60
  if ([FpsmaxDisplayHelper]::EnumDisplaySettingsW($scr.DeviceName, -1, [ref]$dm)) {
    $curW = $dm.dmPelsWidth; $curH = $dm.dmPelsHeight; $curHz = $dm.dmDisplayFrequency
  }
  $maxHz = $curHz
  $i = 0
  while ($i -lt 512) {
    $m = New-Object FpsmaxDisplayHelper+DEVMODE
    $m.dmSize = [System.Runtime.InteropServices.Marshal]::SizeOf($m)
    if (-not [FpsmaxDisplayHelper]::EnumDisplaySettingsW($scr.DeviceName, $i, [ref]$m)) { break }
    if ($m.dmPelsWidth -eq $curW -and $m.dmPelsHeight -eq $curH -and $m.dmDisplayFrequency -gt $maxHz) {
      $maxHz = $m.dmDisplayFrequency
    }
    $i++
  }
  $results.Add([PSCustomObject]@{
    deviceName = $scr.DeviceName
    width = $curW
    height = $curH
    currentHz = $curHz
    maxHz = $maxHz
    isPrimary = $scr.Primary
  })
}
ConvertTo-Json -InputObject @($results) -Compress
`;
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
        { timeout: 6000, windowsHide: true, maxBuffer: PS_MAX_BUFFER }
      );
      const raw = stdout.trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        psDisplayInfo = Array.isArray(parsed) ? parsed : [parsed];
      }
    } catch {
      psDisplayInfo = [];
    }

    if (psDisplayInfo.length > 0) {
      displaysCache = psDisplayInfo.map((d, idx) => {
        const matchedElectron = electronDisplays[idx];
        const label =
          matchedElectron?.label?.trim() ||
          `Monitor ${idx + 1}${d.isPrimary ? ' (Główny)' : ''}`;
        const currentHz = d.currentHz || Math.round(matchedElectron?.displayFrequency || 60);
        const maxSupportedHz = Math.max(currentHz, d.maxHz || currentHz);
        const isRefreshRateTrap =
          (currentHz <= 60 && maxSupportedHz >= 100) || maxSupportedHz - currentHz >= 30;
        return {
          name: label,
          width: d.width || matchedElectron?.bounds.width || 1920,
          height: d.height || matchedElectron?.bounds.height || 1080,
          currentHz,
          maxSupportedHz,
          isRefreshRateTrap,
          isPrimary: Boolean(d.isPrimary),
        };
      });
    } else if (electronDisplays.length > 0) {
      displaysCache = electronDisplays.map((d, idx) => {
        const hz = Math.round(d.displayFrequency || 60);
        return {
          name: d.label?.trim() || `Monitor ${idx + 1}`,
          width: Math.round(d.size.width * d.scaleFactor),
          height: Math.round(d.size.height * d.scaleFactor),
          currentHz: hz,
          maxSupportedHz: hz,
          isRefreshRateTrap: false,
          isPrimary: d.id === primaryId,
        };
      });
    }

    displaysUpdatedAt = Date.now();
    return displaysCache;
  })().finally(() => {
    displaysInFlight = null;
  });

  return displaysInFlight;
}

function pickPrimaryGpuName(gpus: GpuLiveStats[]): string {
  if (gpus.length === 0) return 'Wykrywanie karty graficznej...';
  const discrete = gpus.find((g) => g.vendor === 'NVIDIA' || g.vendor === 'AMD');
  return (discrete ?? gpus[0]).name;
}

function computeHealthScore(params: {
  cpuPercent: number;
  ramPercent: number;
  drives: DriveInfo[];
  gpus: GpuLiveStats[];
  pingMs: number | null;
  refreshRateTrap: boolean;
  isBoostActive: boolean;
}): number {
  let score = 100;

  if (params.ramPercent > 90) score -= 20;
  else if (params.ramPercent > 80) score -= 12;
  else if (params.ramPercent > 70) score -= 5;

  if (params.cpuPercent > 90) score -= 15;
  else if (params.cpuPercent > 75) score -= 8;

  const sysDrive =
    params.drives.find((d) => d.letter.toUpperCase() === 'C:') ?? params.drives[0];
  if (sysDrive) {
    const freePercent = 100 - sysDrive.usedPercent;
    if (freePercent < 10) score -= 18;
    else if (freePercent < 15) score -= 10;
    else if (freePercent < 20) score -= 5;
  }

  if (params.refreshRateTrap) score -= 12;

  if (params.pingMs !== null) {
    if (params.pingMs > 100) score -= 10;
    else if (params.pingMs > 60) score -= 5;
  }

  const hotGpu = params.gpus.some(
    (g) => g.temperatureC !== null && g.temperatureC >= 85
  );
  if (hotGpu) score -= 8;

  if (params.isBoostActive) score += 5;

  return Math.max(0, Math.min(100, Math.round(score)));
}

function triggerStaleBackgroundRefreshes(): Promise<void>[] {
  if (telemetryPaused) return [];

  const now = Date.now();
  const started: Promise<void>[] = [];

  if (now - drivesUpdatedAt >= DRIVES_TTL_MS && !drivesInFlight) {
    started.push(refreshDrives().then(() => undefined));
  }
  if (now - pingUpdatedAt >= PING_TTL_MS && !pingInFlight) {
    started.push(refreshPing().then(() => undefined));
  }
  const effectiveGpuTtl =
    gpuCache.length > 0 && !gpuCache[0].nvidiaSmiAvailable
      ? GPU_PERF_TTL_MS
      : GPU_TTL_MS;
  if (now - gpuUpdatedAt >= effectiveGpuTtl && !gpuInFlight) {
    started.push(getGpuStats().then(() => undefined));
  }
  if (now - displaysUpdatedAt >= DISPLAYS_TTL_MS && !displaysInFlight) {
    started.push(refreshDisplays().then(() => undefined));
  }

  return started;
}

export async function getTelemetry(): Promise<SystemTelemetry> {
  const started = triggerStaleBackgroundRefreshes();

  // On the very first cold start only, give background tasks up to 750ms so initial render has real data;
  // every steady-state poll returns immediately in <5ms!
  if (!hasCompletedColdWarmup && started.length > 0) {
    hasCompletedColdWarmup = true;
    await Promise.race([
      Promise.allSettled(started),
      new Promise<void>((resolve) => setTimeout(resolve, 750)),
    ]);
  }

  const cpuPercent = sampleCpuPercent();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = Math.max(0, totalMem - freeMem);
  const ramPercent = totalMem > 0 ? Math.round((usedMem / totalMem) * 100) : 0;

  const refreshRateTrapDetected = displaysCache.some((d) => d.isRefreshRateTrap);
  const healthScore = computeHealthScore({
    cpuPercent,
    ramPercent,
    drives: drivesCache,
    gpus: gpuCache,
    pingMs: pingCache,
    refreshRateTrap: refreshRateTrapDetected,
    isBoostActive: boostActiveFlag,
  });

  return {
    cpuPercent,
    cpuName: staticCpuName,
    cpuCores: staticCpuCores,
    cpuSpeedGhz: staticCpuSpeedGhz,
    cpuTempC: null,
    ramUsedBytes: usedMem,
    ramTotalBytes: totalMem,
    ramPercent,
    gpuName: pickPrimaryGpuName(gpuCache),
    gpus: gpuCache.map((g) => ({ ...g })),
    displays: displaysCache.map((d) => ({ ...d })),
    refreshRateTrapDetected,
    drives: drivesCache.map((d) => ({ ...d })),
    uptimeSeconds: Math.floor(os.uptime()),
    pingMs: pingCache,
    networkName: getActiveNetworkNameInstant(),
    healthScore,
    isBoostActive: boostActiveFlag,
    timestamp: Date.now(),
  };
}

interface RawAuditSnapshot {
  vbsStatus: number | null;
  hvciRunning: boolean;
  gameMode: number | null;
  gameDvrEnabled: number | null;
  appCaptureEnabled: number | null;
  hwSchMode: number | null;
  ramSpeedMhz: number | null;
  ramConfiguredSpeedMhz: number | null;
  ramStickCount: number;
  powerPlanOutput: string;
  startupCount: number;
  isLaptop: boolean;
  hiberfilBytes: number;
  gpuMsiSupported: boolean | null;
  copilotDisabled: boolean;
  recallDisabled: boolean;
}

async function gatherSystemAuditSnapshot(): Promise<RawAuditSnapshot> {
  const psScript = `
$vbs = $null
$hvci = $false
try {
  $dg = Get-CimInstance -Namespace root\\Microsoft\\Windows\\DeviceGuard -ClassName Win32_DeviceGuard -ErrorAction SilentlyContinue
  if ($dg) {
    $vbs = [int]$dg.VirtualizationBasedSecurityStatus
    if ($dg.SecurityServicesRunning -contains 2) { $hvci = $true }
  }
} catch {}

function Read-RegInt($path, $name) {
  try {
    $v = (Get-ItemProperty -Path $path -Name $name -ErrorAction Stop).$name
    return [int]$v
  } catch { return $null }
}

$gameMode = Read-RegInt 'HKCU:\\Software\\Microsoft\\GameBar' 'AutoGameModeEnabled'
$gameDvr = Read-RegInt 'HKCU:\\System\\GameConfigStore' 'GameDVR_Enabled'
$appCap = Read-RegInt 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\GameDVR' 'AppCaptureEnabled'
$hags = Read-RegInt 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers' 'HwSchMode'

$ramSpeed = $null
$ramConf = $null
$ramCount = 0
try {
  $sticks = @(Get-CimInstance -ClassName Win32_PhysicalMemory -ErrorAction SilentlyContinue)
  $ramCount = $sticks.Count
  if ($ramCount -gt 0) {
    $speeds = @($sticks | Where-Object { $_.Speed -gt 0 } | ForEach-Object { [int]$_.Speed })
    $confs = @($sticks | Where-Object { $_.ConfiguredClockSpeed -gt 0 } | ForEach-Object { [int]$_.ConfiguredClockSpeed })
    if ($speeds.Count -gt 0) { $ramSpeed = ($speeds | Measure-Object -Maximum).Maximum }
    if ($confs.Count -gt 0) { $ramConf = ($confs | Measure-Object -Maximum).Maximum }
  }
} catch {}

$powerOut = ''
try { $powerOut = (powercfg /getactivescheme 2>$null) -join ' ' } catch {}

$startupCount = 0
foreach ($rp in @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run')) {
  try {
    $item = Get-ItemProperty -Path $rp -ErrorAction SilentlyContinue
    if ($item) {
      $props = $item.PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' }
      $startupCount += @($props).Count
    }
  } catch {}
}
foreach ($fp in @("$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs\\Startup", "$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\StartUp")) {
  if (Test-Path $fp) {
    $startupCount += @(Get-ChildItem -Path $fp -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'desktop.ini' }).Count
  }
}

$isLaptop = $false
try {
  $bat = @(Get-CimInstance -ClassName Win32_Battery -ErrorAction SilentlyContinue)
  if ($bat.Count -gt 0) { $isLaptop = $true }
  else {
    $enc = Get-CimInstance -ClassName Win32_SystemEnclosure -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($enc -and $enc.ChassisTypes) {
      foreach ($ct in $enc.ChassisTypes) {
        if ($ct -in @(8,9,10,11,14,30,31,32)) { $isLaptop = $true; break }
      }
    }
  }
} catch {}

$hiberBytes = [int64]0
try {
  $fi = [System.IO.FileInfo]'C:\\hiberfil.sys'
  if ($fi.Exists) { $hiberBytes = [int64]$fi.Length }
} catch {}

$gpuMsi = $null
try {
  $pnpGpus = @(Get-CimInstance -ClassName Win32_VideoController -ErrorAction SilentlyContinue | Where-Object { $_.PNPDeviceID -like 'PCI\\*' })
  if ($pnpGpus.Count -gt 0) {
    $gpuMsi = $false
    foreach ($g in $pnpGpus) {
      $msiPath = "HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\$($g.PNPDeviceID)\\Device Parameters\\Interrupt Management\\MessageSignaledInterruptProperties"
      $mv = Read-RegInt $msiPath 'MSISupported'
      if ($null -ne $mv -and $mv -eq 1) { $gpuMsi = $true; break }
    }
  }
} catch {}

$copLm = Read-RegInt 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsCopilot' 'TurnOffWindowsCopilot'
$copCu = Read-RegInt 'HKCU:\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsCopilot' 'TurnOffWindowsCopilot'
$copilotDisabled = ($copLm -eq 1) -or ($copCu -eq 1)
$recallAllow = Read-RegInt 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsAI' 'AllowRecallEnablement'
$recallDisabled = ($recallAllow -eq 0)

[PSCustomObject]@{
  vbsStatus = $vbs
  hvciRunning = $hvci
  gameMode = $gameMode
  gameDvrEnabled = $gameDvr
  appCaptureEnabled = $appCap
  hwSchMode = $hags
  ramSpeedMhz = $ramSpeed
  ramConfiguredSpeedMhz = $ramConf
  ramStickCount = $ramCount
  powerPlanOutput = $powerOut
  startupCount = $startupCount
  isLaptop = $isLaptop
  hiberfilBytes = $hiberBytes
  gpuMsiSupported = $gpuMsi
  copilotDisabled = $copilotDisabled
  recallDisabled = $recallDisabled
} | ConvertTo-Json -Compress
`;

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      { timeout: 8000, windowsHide: true, maxBuffer: PS_MAX_BUFFER }
    );
    const parsed = JSON.parse(stdout.trim()) as Partial<RawAuditSnapshot>;
    return {
      vbsStatus: typeof parsed.vbsStatus === 'number' ? parsed.vbsStatus : null,
      hvciRunning: Boolean(parsed.hvciRunning),
      gameMode: typeof parsed.gameMode === 'number' ? parsed.gameMode : null,
      gameDvrEnabled: typeof parsed.gameDvrEnabled === 'number' ? parsed.gameDvrEnabled : null,
      appCaptureEnabled:
        typeof parsed.appCaptureEnabled === 'number' ? parsed.appCaptureEnabled : null,
      hwSchMode: typeof parsed.hwSchMode === 'number' ? parsed.hwSchMode : null,
      ramSpeedMhz: typeof parsed.ramSpeedMhz === 'number' ? parsed.ramSpeedMhz : null,
      ramConfiguredSpeedMhz:
        typeof parsed.ramConfiguredSpeedMhz === 'number' ? parsed.ramConfiguredSpeedMhz : null,
      ramStickCount: typeof parsed.ramStickCount === 'number' ? parsed.ramStickCount : 0,
      powerPlanOutput: String(parsed.powerPlanOutput || ''),
      startupCount: typeof parsed.startupCount === 'number' ? parsed.startupCount : 0,
      isLaptop: Boolean(parsed.isLaptop),
      hiberfilBytes: typeof parsed.hiberfilBytes === 'number' ? parsed.hiberfilBytes : 0,
      gpuMsiSupported:
        typeof parsed.gpuMsiSupported === 'boolean' ? parsed.gpuMsiSupported : null,
      copilotDisabled: Boolean(parsed.copilotDisabled),
      recallDisabled: Boolean(parsed.recallDisabled),
    };
  } catch {
    return {
      vbsStatus: null,
      hvciRunning: false,
      gameMode: null,
      gameDvrEnabled: null,
      appCaptureEnabled: null,
      hwSchMode: null,
      ramSpeedMhz: null,
      ramConfiguredSpeedMhz: null,
      ramStickCount: 0,
      powerPlanOutput: '',
      startupCount: 0,
      isLaptop: false,
      hiberfilBytes: 0,
      gpuMsiSupported: null,
      copilotDisabled: false,
      recallDisabled: false,
    };
  }
}

function classifyHardwareTier(
  ramGb: number,
  cores: number,
  gpus: GpuLiveStats[]
): HealthAuditResult['hardwareTier'] {
  const maxVramGb = Math.max(0, ...gpus.map((g) => g.vramTotalMb / 1024));
  const primaryName = pickPrimaryGpuName(gpus);
  const isEnthusiastGpu = /4090|4080|5090|5080|7900\s*XT|3090/i.test(primaryName);
  const isHighEndGpu = /4070|5070|3080|3070|7800|7700|6800|6900/i.test(primaryName);

  if (isEnthusiastGpu || (ramGb >= 32 && cores >= 16 && maxVramGb >= 12)) {
    return 'enthusiast';
  }
  if (isHighEndGpu || (ramGb >= 16 && cores >= 12 && maxVramGb >= 8)) {
    return 'high-end';
  }
  if (ramGb >= 16 && cores >= 6) {
    return 'midrange';
  }
  return 'budget';
}

export async function runHealthAudit(): Promise<HealthAuditResult> {
  if (healthAuditInFlight) {
    return healthAuditInFlight;
  }

  healthAuditInFlight = runHealthAuditInternal().finally(() => {
    healthAuditInFlight = null;
  });
  return healthAuditInFlight;
}

async function runHealthAuditInternal(): Promise<HealthAuditResult> {
  const [displays, drives, gpus, pingMs, snap] = await Promise.all([
    refreshDisplays(displaysCache.length === 0 || Date.now() - displaysUpdatedAt > 60_000),
    refreshDrives(),
    getGpuStats(),
    refreshPing(),
    gatherSystemAuditSnapshot(),
  ]);

  const findings: BottleneckFinding[] = [];
  const recommendedTweaks = new Set<string>();
  const recommendedNetTweaks = new Set<string>();

  // 1. Monitor 60Hz Refresh Rate Trap Check
  const trappedDisplay = displays.find((d) => d.isRefreshRateTrap);
  if (trappedDisplay) {
    findings.push({
      id: 'display-refresh-trap',
      severity: 'critical',
      category: 'display',
      title: `Pułapka ${trappedDisplay.currentHz} Hz na monitorze ${trappedDisplay.maxSupportedHz} Hz!`,
      description: `Twój ekran (${trappedDisplay.name}) działa obecnie w ${trappedDisplay.currentHz} Hz, mimo że obsługuje ${trappedDisplay.maxSupportedHz} Hz. Tracisz płynność mimo wysokiego FPS.`,
      recommendation:
        'Otwórz ustawienia ekranu Windows → Zaawansowane ustawienia wyświetlacza i wybierz maksymalną częstotliwość odświeżania.',
      actionLabel: 'Otwórz ustawienia ekranu',
      actionTarget: 'display-settings',
    });
  } else if (displays.length > 0) {
    const primary = displays.find((d) => d.isPrimary) ?? displays[0];
    findings.push({
      id: 'display-refresh-ok',
      severity: 'ok',
      category: 'display',
      title: `Odświeżanie monitora optymalne (${primary.currentHz} Hz)`,
      description: `Ekran ${primary.name} (${primary.width}×${primary.height}) pracuje z pełnym odświeżaniem ${primary.currentHz} Hz.`,
      recommendation: 'Brak wymaganych działań.',
    });
  }

  // 2. VBS / HVCI (Memory Integrity) Check
  if (snap.vbsStatus === 2 || snap.hvciRunning) {
    findings.push({
      id: 'vbs-hvci-active',
      severity: 'warning',
      category: 'security',
      title: 'Aktywna izolacja rdzenia VBS / HVCI',
      description:
        'Zabezpieczenie oparte na wirtualizacji (VBS/Memory Integrity) jest uruchomione. W grach zależnych od CPU może obniżać wydajność o 5–15%.',
      recommendation:
        'Jeśli grasz kompetytywnie i nie wymagasz izolacji rdzenia, rozważ sprawdzenie ustawień „Izolacja rdzenia” w Zabezpieczeniach Windows (uwaga: niektóre systemy korporacyjne wymagają VBS).',
      actionLabel: 'Sprawdź BIOS / Zabezpieczenia',
      actionTarget: 'system:bios',
    });
  } else {
    findings.push({
      id: 'vbs-hvci-off',
      severity: 'ok',
      category: 'security',
      title: 'Brak narzutu wirtualizacji VBS/HVCI',
      description: 'VBS/HVCI nie obciąża dodatkowo procesora podczas rozgrywki.',
      recommendation: 'Optymalne ustawienie dla maksymalnych FPS.',
    });
  }

  // 3. Game Mode, Game DVR & HAGS
  if (snap.gameMode === 0) {
    recommendedTweaks.add('game-mode');
    findings.push({
      id: 'game-mode-off',
      severity: 'warning',
      category: 'system',
      title: 'Tryb gry Windows (Game Mode) jest wyłączony',
      description:
        'Windows nie priorytetyzuje procesów aktywnej gry i pozwala zadaniom w tle przerywać rozgrywkę.',
      recommendation: 'Włącz Tryb gry Windows w zakładce Optymalizacje.',
      actionLabel: 'Włącz Tryb gry',
      actionTarget: 'tweak:game-mode',
    });
  }

  const dvrOn = snap.gameDvrEnabled !== 0 && snap.appCaptureEnabled !== 0;
  if (dvrOn) {
    recommendedTweaks.add('disable-game-dvr');
    findings.push({
      id: 'game-dvr-on',
      severity: 'warning',
      category: 'gpu',
      title: 'Nagrywanie w tle Game DVR jest aktywne',
      description:
        'Xbox Game Bar / Game DVR rezerwuje zasoby GPU i enkoder wideo, powodując spadki 1% Low FPS.',
      recommendation: 'Wyłącz Game DVR w FPSMAX, aby natychmiast odciążyć GPU.',
      actionLabel: 'Wyłącz Game DVR',
      actionTarget: 'tweak:disable-game-dvr',
    });
  }

  if (snap.hwSchMode !== 2) {
    recommendedTweaks.add('hardware-gpu-scheduling');
    findings.push({
      id: 'hags-off',
      severity: 'info',
      category: 'gpu',
      title: 'Planowanie GPU (HAGS) nie jest włączone',
      description:
        'Hardware-Accelerated GPU Scheduling przenosi kolejkowanie klatek z CPU na GPU i jest wymagane m.in. przez DLSS Frame Generation.',
      recommendation: 'Włącz HAGS (wymaga ponownego uruchomienia komputera).',
      actionLabel: 'Włącz HAGS',
      actionTarget: 'tweak:hardware-gpu-scheduling',
    });
  }

  // 4. System Drive C: Free Space Check
  const sysDrive = drives.find((d) => d.letter.toUpperCase() === 'C:') ?? drives[0];
  if (sysDrive && sysDrive.totalBytes > 0) {
    const freePercent = Math.round((sysDrive.freeBytes / sysDrive.totalBytes) * 100);
    const freeGb = (sysDrive.freeBytes / 1024 ** 3).toFixed(1);
    if (freePercent < 10) {
      findings.push({
        id: 'disk-c-critical',
        severity: 'critical',
        category: 'disk',
        title: `Krytycznie mało miejsca na dysku ${sysDrive.letter} (${freePercent}% — ${freeGb} GB)`,
        description:
          'Dyski SSD/NVMe tracą prędkość zapisu i powodują zacięcia w grach, gdy mają poniżej 10–15% wolnej przestrzeni.',
        recommendation: 'Uruchom czyszczenie plików tymczasowych i cache shaderów w zakładce Dysk.',
        actionLabel: 'Wyczyść dysk',
        actionTarget: 'nav:disk',
      });
    } else if (freePercent < 15) {
      findings.push({
        id: 'disk-c-warning',
        severity: 'warning',
        category: 'disk',
        title: `Niski poziom wolnego miejsca na ${sysDrive.letter} (${freePercent}% — ${freeGb} GB)`,
        description:
          'Zaleca się utrzymywanie minimum 15% wolnej przestrzeni na dysku systemowym dla pliku stronicowania i bufora SSD.',
        recommendation: 'Oczyść zbędne pliki oraz stare shadery w module Dysk.',
        actionLabel: 'Przejdź do Dysku',
        actionTarget: 'nav:disk',
      });
    } else {
      findings.push({
        id: 'disk-c-ok',
        severity: 'ok',
        category: 'disk',
        title: `Dysk systemowy ${sysDrive.letter} w dobrej kondycji (${freeGb} GB wolne)`,
        description: `Dostępne ${freePercent}% wolnej przestrzeni (${sysDrive.driveType}).`,
        recommendation: 'Brak wymaganych działań.',
      });
    }
  }

  // 5. RAM Capacity & Speed / XMP Check
  const totalRamGb = Math.round(os.totalmem() / 1024 ** 3);
  if (totalRamGb < 12) {
    recommendedTweaks.add('disable-background-apps');
    findings.push({
      id: 'ram-low',
      severity: 'warning',
      category: 'ram',
      title: `Mała pojemność pamięci RAM (${totalRamGb} GB)`,
      description:
        'Nowoczesne gry (Warzone, Rust, Fortnite, FiveM) często przekraczają 10–14 GB użycia pamięci.',
      recommendation:
        'Ogranicz aplikacje w tle, wyłącz zbędny autostart i używaj 1-Klik Czyszczenia RAM przed grą.',
      actionLabel: 'Zarządzaj RAM',
      actionTarget: 'nav:system',
    });
  } else {
    recommendedTweaks.add('disable-ram-compression');
    const configured = snap.ramConfiguredSpeedMhz ?? snap.ramSpeedMhz;
    if (
      configured !== null &&
      ((snap.ramSpeedMhz !== null && configured < snap.ramSpeedMhz - 200) ||
        configured === 2133 ||
        configured === 2400)
    ) {
      findings.push({
        id: 'ram-xmp-warning',
        severity: 'warning',
        category: 'ram',
        title: `Pamięć RAM działa z bazowym taktowaniem (${configured} MT/s)`,
        description:
          'Prawdopodobnie profil XMP / EXPO / DOCP w BIOS nie jest włączony, co mocno ogranicza FPS w grach procesorowych (CS2, Valorant).',
        recommendation: 'Wejdź do BIOS/UEFI i aktywuj profil XMP lub AMD EXPO dla pamięci RAM.',
        actionLabel: 'Zobacz szczegóły BIOS',
        actionTarget: 'system:bios',
      });
    } else {
      findings.push({
        id: 'ram-ok',
        severity: 'ok',
        category: 'ram',
        title: `Pamięć RAM: ${totalRamGb} GB${configured ? ` @ ${configured} MT/s` : ''}`,
        description:
          snap.ramStickCount === 1
            ? 'Wykryto pojedynczą kość RAM (Single Channel) — druga kość zwiększyłaby przepustowość.'
            : `Pojemność i konfiguracja (${snap.ramStickCount || 'wykryte'} moduły) są odpowiednie dla gier.`,
        recommendation:
          snap.ramStickCount === 1
            ? 'Rozważ rozbudowę do Dual Channel.'
            : 'Brak wymaganych działań.',
      });
    }
  }

  // 6. Active Power Plan Check
  const powerLower = snap.powerPlanOutput.toLowerCase();
  const isPowerSaver = powerLower.includes('a1841308-3541-4fab-bc81-f71556f20b4a');
  const isUltimateOrHigh =
    powerLower.includes('e9a42b02-d5df-448d-aa00-03f14749eb61') ||
    powerLower.includes('8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c') ||
    /ultimate|najwyższa|high performance|wysoka wydajność/i.test(powerLower);

  if (isPowerSaver) {
    recommendedTweaks.add('ultimate-power-plan');
    recommendedTweaks.add('cpu-core-unparking');
    findings.push({
      id: 'power-saver-active',
      severity: 'critical',
      category: 'cpu',
      title: 'Aktywny plan „Oszczędzanie energii” ogranicza procesor!',
      description:
        'System agresywnie obniża taktowanie CPU i parkuje rdzenie, powodując dotkliwe spadki FPS i zacięcia.',
      recommendation: 'Przełącz plan zasilania na „Najwyższa wydajność” w FPSMAX.',
      actionLabel: 'Włącz Najwyższą wydajność',
      actionTarget: 'tweak:ultimate-power-plan',
    });
  } else if (!isUltimateOrHigh) {
    recommendedTweaks.add('ultimate-power-plan');
    recommendedTweaks.add('cpu-core-unparking');
    findings.push({
      id: 'power-balanced',
      severity: 'info',
      category: 'cpu',
      title: 'Plan zasilania: Zrównoważony',
      description:
        'Plan zrównoważony parkuje rdzenie CPU między klatkami. Dla gier kompetytywnych lepszy jest plan Najwyższa wydajność.',
      recommendation: 'Aktywuj plan „Najwyższa wydajność” i Core Unparking.',
      actionLabel: 'Zastosuj plan Gaming',
      actionTarget: 'tweak:ultimate-power-plan',
    });
  } else {
    findings.push({
      id: 'power-optimal',
      severity: 'ok',
      category: 'cpu',
      title: 'Wydajny plan zasilania aktywny',
      description: 'Procesor ma pełny dostęp do wysokich stanów zegara podczas gry.',
      recommendation: 'Optymalne ustawienie.',
    });
  }

  // 7. Startup Clutter Check
  if (snap.startupCount > 12) {
    findings.push({
      id: 'startup-clutter-high',
      severity: 'warning',
      category: 'system',
      title: `Dużo aplikacji w autostarcie (${snap.startupCount} wpisów)`,
      description:
        'Nadmierna liczba programów uruchamianych z Windows wydłuża start systemu i zabiera RAM w tle.',
      recommendation: 'Wyłącz niepotrzebne launchery i komunikatory w zakładce System → Autostart.',
      actionLabel: 'Zarządzaj autostartem',
      actionTarget: 'nav:system',
    });
  } else if (snap.startupCount > 7) {
    findings.push({
      id: 'startup-clutter-medium',
      severity: 'info',
      category: 'system',
      title: `Umiarkowana liczba programów w autostarcie (${snap.startupCount})`,
      description: 'Warto okresowo przejrzeć listę programów startowych i wyłączyć rzadko używane.',
      recommendation: 'Sprawdź zakładkę Autostart w module System.',
    });
  }

  // 8. Network Latency Check
  if (pingMs !== null && pingMs > 70) {
    recommendedNetTweaks.add('disable-nagle');
    recommendedNetTweaks.add('disable-network-throttling');
    recommendedNetTweaks.add('disable-nic-power-saving');
    findings.push({
      id: 'network-high-ping',
      severity: 'warning',
      category: 'network',
      title: `Podwyższone opóźnienie sieci (${pingMs} ms do 1.1.1.1)`,
      description:
        'Wysoki bazowy ping może wskazywać na połączenie Wi-Fi, oszczędzanie energii karty sieciowej lub suboptymalny routing DNS.',
      recommendation: 'Przetestuj najszybszy DNS i włącz optymalizacje TCP/Nagle w zakładce Sieć.',
      actionLabel: 'Optymalizuj sieć',
      actionTarget: 'nav:network',
    });
  } else if (pingMs !== null) {
    recommendedNetTweaks.add('disable-nagle');
    recommendedNetTweaks.add('disable-network-throttling');
    findings.push({
      id: 'network-ok',
      severity: 'ok',
      category: 'network',
      title: `Niskie opóźnienie bazowe (${pingMs} ms)`,
      description: 'Łącze ma stabilny czas odpowiedzi do serwerów Cloudflare (1.1.1.1).',
      recommendation: 'Możesz dodatkowo włączyć TCPNoDelay (Nagle off) dla gier online.',
    });
  }

  // 9. Desktop Hibernation (C:\hiberfil.sys >= 3 GB)
  const hiberGb = snap.hiberfilBytes / 1024 ** 3;
  if (!snap.isLaptop && hiberGb >= 3) {
    recommendedTweaks.add('disable-hibernation');
    findings.push({
      id: 'hibernation-desktop-space',
      severity: 'warning',
      category: 'disk',
      title: `Hibernacja zajmuje ${hiberGb.toFixed(1)} GB na dysku`,
      description: `Na komputerze stacjonarnym ukryty plik C:\\hiberfil.sys niepotrzebnie rezerwuje ${hiberGb.toFixed(1)} GB przestrzeni dyskowej i zwiększa zapisy na SSD.`,
      recommendation:
        'Wyłącz hibernację jednym kliknięciem w zakładce Dysk lub Optymalizacje (w pełni odwracalne).',
      actionLabel: 'Zwolnij miejsce (Dysk)',
      actionTarget: 'storage:disable-hibernation',
    });
  }

  // 10. GPU MSI Mode (Message Signaled Interrupts)
  if (snap.gpuMsiSupported === false) {
    recommendedTweaks.add('gpu-msi-mode');
    findings.push({
      id: 'gpu-msi-mode-off',
      severity: 'warning',
      category: 'gpu',
      title: 'Tryb MSI karty graficznej wyłączony',
      description:
        'Karta graficzna nie ma włączonego nowoczesnego trybu przerwań MSI (MSISupported=1), co może zwiększać opóźnienia DPC i micro-stuttering.',
      recommendation:
        'Włącz „Tryb MSI dla GPU” w zakładce Gry i FPS → Optymalizacje (wymaga restartu).',
      actionLabel: 'Włącz Tryb MSI',
      actionTarget: 'gaming:gpu-msi-mode',
    });
  }

  // 11. Windows AI / Copilot & Recall Bloat Check
  if (!snap.copilotDisabled || !snap.recallDisabled) {
    if (!snap.copilotDisabled) recommendedTweaks.add('disable-windows-copilot');
    if (!snap.recallDisabled) recommendedTweaks.add('disable-windows-recall');
    findings.push({
      id: 'windows-ai-bloat-active',
      severity: 'info',
      category: 'cpu',
      title: 'Aktywne funkcje AI Windows (Copilot / Recall)',
      description:
        'Polityki wyłączające Windows Copilot i Recall nie są jeszcze aktywne — funkcje AI mogą działać w tle i zajmować pamięć RAM oraz dysk.',
      recommendation:
        'Wyłącz funkcje Windows AI w kategorii „Windows AI” w zakładce Gry i FPS (100% odwracalne).',
      actionLabel: 'Wyłącz AI w tle',
      actionTarget: 'gaming:disable-windows-copilot',
    });
  }

  // Always recommend core safe gaming tweaks if not already added
  recommendedTweaks.add('mmcss-gaming-priority');
  recommendedTweaks.add('disable-delivery-optimization');

  // Compute audit score
  let score = 100;
  for (const f of findings) {
    if (f.severity === 'critical') score -= 18;
    else if (f.severity === 'warning') score -= 8;
    else if (f.severity === 'info') score -= 2;
  }
  score = Math.max(15, Math.min(100, score));

  const criticalCount = findings.filter((f) => f.severity === 'critical').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;

  const pluralPl = (n: number, one: string, few: string, many: string): string => {
    const abs = Math.abs(n);
    if (abs === 1) return one;
    const mod10 = abs % 10;
    const mod100 = abs % 100;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
    return many;
  };

  let summary = 'Twój komputer jest bardzo dobrze skonfigurowany pod kątem gier.';
  if (criticalCount > 0) {
    const critPhrase = `${criticalCount} ${pluralPl(
      criticalCount,
      'krytyczne wąskie gardło',
      'krytyczne wąskie gardła',
      'krytycznych wąskich gardeł'
    )}`;
    const warnPart =
      warningCount > 0
        ? ` oraz ${warningCount} ${pluralPl(
            warningCount,
            'ostrzeżenie',
            'ostrzeżenia',
            'ostrzeżeń'
          )}`
        : '';
    summary = `Wykryto ${critPhrase}${warnPart} — ich usunięcie da największy wzrost płynności.`;
  } else if (warningCount > 0) {
    const areaPhrase = `${warningCount} ${pluralPl(
      warningCount,
      'obszar',
      'obszary',
      'obszarów'
    )}`;
    summary = `Znaleziono ${areaPhrase} do optymalizacji. Zastosowanie rekomendowanych poprawek poprawi stabilność 1% Low FPS.`;
  }

  return {
    score,
    findings,
    hardwareTier: classifyHardwareTier(totalRamGb, staticCpuCores, gpus),
    recommendedTweakIds: Array.from(recommendedTweaks),
    recommendedNetworkTweakIds: Array.from(recommendedNetTweaks),
    summary,
    auditedAt: new Date().toISOString(),
  };
}

export async function openDisplaySettings(): Promise<ActionResult> {
  try {
    await shell.openExternal('ms-settings:display');
    return {
      success: true,
      message:
        'Otwarto ustawienia ekranu Windows. Wejdź w „Zaawansowane ustawienia wyświetlacza”, aby zmienić częstotliwość (Hz).',
    };
  } catch {
    try {
      await execFileAsync('cmd.exe', ['/c', 'start', '', 'ms-settings:display'], {
        timeout: 4000,
        windowsHide: true,
      });
      return {
        success: true,
        message: 'Otwarto ustawienia ekranu Windows.',
      };
    } catch (err: unknown) {
      return {
        success: false,
        message: 'Nie udało się otworzyć ustawień ekranu Windows.',
        details: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
