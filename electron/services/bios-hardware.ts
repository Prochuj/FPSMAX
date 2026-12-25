import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  ActionResult,
  BiosHardwareInfo,
  DriverSummary,
} from '../../src/shared/types';
import { isRunningAsAdmin } from './admin';
import { addActionLog } from './backup-manager';

const execFileAsync = promisify(execFile);

const BIOS_CACHE_TTL_MS = 5 * 60_000;
let biosCache: BiosHardwareInfo | null = null;
let biosCachedAt = 0;
let biosInFlight: Promise<BiosHardwareInfo> | null = null;

export function invalidateBiosHardwareCache(): void {
  biosCache = null;
  biosCachedAt = 0;
}

export function getCachedIsLaptop(): boolean | null {
  return typeof biosCache?.isLaptop === 'boolean' ? biosCache.isLaptop : null;
}

interface RawMemoryStick {
  Speed?: number | null;
  ConfiguredClockSpeed?: number | null;
  Capacity?: number | null;
  BankLabel?: string | null;
  DeviceLocator?: string | null;
  SMBIOSMemoryType?: number | null;
}

interface RawDriverItem {
  category?: string;
  name?: string;
  version?: string;
  date?: string;
}

interface RawBiosPayload {
  motherboardVendor?: string | null;
  motherboardModel?: string | null;
  biosVendor?: string | null;
  biosVersion?: string | null;
  biosReleaseDate?: string | null;
  secureBootEnabled?: boolean | null;
  tpmPresent?: boolean | null;
  tpmReady?: boolean | null;
  tpmVersion?: string | null;
  virtualizationEnabled?: boolean | null;
  vbsStatusCode?: number | null;
  hvciEnabled?: boolean | null;
  memorySticks?: RawMemoryStick[];
  drivers?: RawDriverItem[];
  gpuMsiSupported?: boolean | null;
  isLaptop?: boolean;
}

// Elevation checks delegate to cached isRunningAsAdmin() in ./admin

function normalizeDateString(raw?: string | null): string {
  if (!raw) return '—';
  const trimmed = raw.trim();
  if (!trimmed) return '—';

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;

  const dmtf = trimmed.match(/^(\d{4})(\d{2})(\d{2})/);
  if (dmtf) {
    return `${dmtf[1]}-${dmtf[2]}-${dmtf[3]}`;
  }

  const msDate = trimmed.match(/\/Date\((\d+)\)\//);
  if (msDate) {
    const dt = new Date(Number(msDate[1]));
    if (!Number.isNaN(dt.getTime())) {
      return dt.toISOString().slice(0, 10);
    }
  }

  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }

  return trimmed;
}

function mapVbsStatus(
  code?: number | null
): 'Off' | 'EnabledNotRunning' | 'Running' | 'Unknown' {
  switch (code) {
    case 0:
      return 'Off';
    case 1:
      return 'EnabledNotRunning';
    case 2:
      return 'Running';
    default:
      return 'Unknown';
  }
}

function inferRamChannelMode(
  sticks: RawMemoryStick[]
): 'Single' | 'Dual' | 'Quad' | 'Unknown' {
  const count = sticks.length;
  if (count === 0) return 'Unknown';
  if (count === 1) return 'Single';
  if (count === 2) return 'Dual';

  const channels = new Set<string>();
  for (const stick of sticks) {
    const label = `${stick.BankLabel ?? ''} ${stick.DeviceLocator ?? ''}`.toUpperCase();
    const chMatch = label.match(/(CHANNEL\s*[A-H]|CH\s*[A-H]|NODE\s*\d+|BANK\s*\d+)/);
    if (chMatch) {
      channels.add(chMatch[1].replace(/\s+/g, ''));
    }
  }

  if (count >= 4) {
    if (channels.size >= 4) return 'Quad';
    return 'Dual';
  }
  return 'Dual';
}

function inferXmpLikelyEnabled(
  sticks: RawMemoryStick[],
  speedMhz: number | null,
  configuredSpeedMhz: number | null
): boolean | null {
  const effective = configuredSpeedMhz ?? speedMhz;
  if (!effective || effective <= 0) return null;

  const memType = sticks.find((s) => typeof s.SMBIOSMemoryType === 'number')
    ?.SMBIOSMemoryType;

  // DDR5 (SMBIOSMemoryType 34) or >= 4400 MHz: JEDEC base is 4800 MHz
  if (memType === 34 || effective >= 4400) {
    return effective > 4800;
  }
  // DDR4 (SMBIOSMemoryType 26) or 2000-4399 MHz: JEDEC base is 2133/2400/2666 MHz
  if (memType === 26 || effective >= 2000) {
    return effective >= 3000;
  }
  return null;
}

function buildAntiCheatAssessment(info: {
  secureBootEnabled: boolean | null;
  tpmPresent: boolean;
  tpmReady: boolean;
  tpmVersion: string;
  vbsStatus: 'Off' | 'EnabledNotRunning' | 'Running' | 'Unknown';
  hvciEnabled: boolean | null;
  ramXmpLikelyEnabled: boolean | null;
  ramConfiguredSpeedMhz: number | null;
  ramChannelMode: 'Single' | 'Dual' | 'Quad' | 'Unknown';
}): { ready: boolean; notes: string[] } {
  const notes: string[] = [];

  if (info.secureBootEnabled === true) {
    notes.push('Secure Boot jest aktywny (wymagany przez Riot Vanguard i FACEIT AC).');
  } else if (info.secureBootEnabled === false) {
    notes.push(
      'Secure Boot jest WYŁĄCZONY — włącz go w UEFI/BIOS dla Valorant (Vanguard) i FACEIT.'
    );
  } else {
    notes.push(
      'Nie udało się odczytać stanu Secure Boot (uruchom jako Administrator dla pełnego odczytu).'
    );
  }

  if (info.tpmPresent && info.tpmReady) {
    notes.push(`Moduł TPM ${info.tpmVersion || '2.0'} obecny i gotowy.`);
  } else if (info.tpmPresent) {
    notes.push(
      `Wykryto TPM (${info.tpmVersion || 'nieznana wersja'}), ale moduł nie jest w pełni gotowy.`
    );
  } else {
    notes.push(
      'Nie wykryto aktywnego modułu TPM 2.0 (włącz fTPM / PTT w ustawieniach UEFI/BIOS).'
    );
  }

  if (info.hvciEnabled === true || info.vbsStatus === 'Running') {
    notes.push(
      'VBS / Izolacja rdzenia (HVCI) aktywna — wysoki poziom bezpieczeństwa (może obniżyć FPS o 3–6% w wybranych grach).'
    );
  } else if (info.vbsStatus === 'Off') {
    notes.push(
      'VBS / HVCI jest wyłączone — maksymalna wydajność CPU w grach (uwaga: część systemów Anti-Cheat może wymagać HVCI).'
    );
  }

  if (info.ramChannelMode === 'Single') {
    notes.push(
      'Pamięć RAM działa w trybie Single Channel — dołożenie drugiej kości znacząco zwiększy 1% Low FPS.'
    );
  }

  if (info.ramXmpLikelyEnabled === false && info.ramConfiguredSpeedMhz) {
    notes.push(
      `RAM pracuje na ${info.ramConfiguredSpeedMhz} MHz (prawdopodobnie bez profilu XMP/EXPO) — sprawdź profil pamięci w BIOS.`
    );
  }

  const ready =
    info.secureBootEnabled === true &&
    info.tpmPresent &&
    info.tpmReady &&
    !info.tpmVersion.startsWith('1.');

  return { ready, notes };
}

// STRICTLY 100% READ-ONLY batched PowerShell hardware probe (<1.5s typical)
const READ_ONLY_BIOS_PROBE_PS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

$bb = Get-CimInstance -ClassName Win32_BaseBoard -Property Manufacturer,Product | Select-Object -First 1
$bios = Get-CimInstance -ClassName Win32_BIOS -Property Manufacturer,SMBIOSBIOSVersion,ReleaseDate | Select-Object -First 1
$cs = Get-CimInstance -ClassName Win32_ComputerSystem -Property HypervisorPresent | Select-Object -First 1

# Secure Boot (Confirm-SecureBootUEFI when Admin; instant HKLM read-only fallback otherwise)
$sb = $null
if ($isAdmin) {
  try { $sb = [bool](Confirm-SecureBootUEFI -ErrorAction Stop) } catch {}
}
if ($null -eq $sb) {
  try {
    $regSb = Get-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\SecureBoot\\State' -Name 'UEFISecureBootEnabled' -ErrorAction Stop
    if ($null -ne $regSb.UEFISecureBootEnabled) {
      $sb = ([int]$regSb.UEFISecureBootEnabled -eq 1)
    }
  } catch {}
}

# TPM 2.0 (fast Get-Tpm + Admin Win32_Tpm / registry read-only version lookup)
$tpmPresent = $false
$tpmReady = $false
$tpmVersion = '—'
try {
  $t = Get-Tpm -ErrorAction Stop
  if ($null -ne $t) {
    $tpmPresent = [bool]$t.TpmPresent
    $tpmReady = [bool]$t.TpmReady
    if ($t.ManufacturerVersionFull20 -and $t.ManufacturerVersionFull20 -notmatch 'not supported') {
      $tpmVersion = '2.0'
    }
  }
} catch {}

if ($isAdmin) {
  try {
    $wmiTpm = Get-CimInstance -Namespace 'root\\cimv2\\Security\\MicrosoftTpm' -ClassName Win32_Tpm -ErrorAction Stop | Select-Object -First 1
    if ($null -ne $wmiTpm) {
      $tpmPresent = $true
      if ($wmiTpm.IsEnabled_InitialValue -and $wmiTpm.IsActivated_InitialValue) { $tpmReady = $true }
      if ($wmiTpm.SpecVersion) { $tpmVersion = ($wmiTpm.SpecVersion -split ',')[0].Trim() }
    }
  } catch {}
}

if (-not $tpmPresent -or $tpmVersion -eq '—') {
  try {
    $tpmReg = Get-ItemProperty -Path 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\TPM\\WMI' -ErrorAction Stop
    if ($tpmReg -and ($tpmReg.WindowsAIKHash -or $tpmReg.EndorsementKeyCertThumbprint)) {
      $tpmPresent = $true
      $tpmReady = $true
      $tpmVersion = '2.0'
    }
  } catch {}
}
if ($tpmPresent -and $tpmVersion -eq '—') {
  $tpmVersion = '2.0'
}

# VBS / HVCI (DeviceGuard — ~50ms)
$vbsCode = $null
$hvci = $null
try {
  $dg = Get-CimInstance -Namespace 'root\\Microsoft\\Windows\\DeviceGuard' -ClassName Win32_DeviceGuard -Property VirtualizationBasedSecurityStatus,SecurityServicesRunning -ErrorAction Stop | Select-Object -First 1
  if ($null -ne $dg) {
    $vbsCode = [int]$dg.VirtualizationBasedSecurityStatus
    $runningSvcs = @($dg.SecurityServicesRunning)
    $hvci = ($runningSvcs -contains 2)
  }
} catch {}

# Virtualization (skip slow Win32_Processor LoadPercentage if HypervisorPresent is already true)
$virt = $null
if ($null -ne $cs -and $cs.HypervisorPresent -eq $true) {
  $virt = $true
} else {
  $cpu = Get-CimInstance -ClassName Win32_Processor -Property VirtualizationFirmwareEnabled | Select-Object -First 1
  if ($null -ne $cpu -and $null -ne $cpu.VirtualizationFirmwareEnabled) {
    $virt = [bool]$cpu.VirtualizationFirmwareEnabled
  }
}

# Physical Memory Sticks (~25ms)
$memSticks = @(Get-CimInstance -ClassName Win32_PhysicalMemory -Property Speed,ConfiguredClockSpeed,Capacity,BankLabel,DeviceLocator,SMBIOSMemoryType | ForEach-Object {
  [PSCustomObject]@{
    Speed = if ($_.Speed) { [int]$_.Speed } else { $null }
    ConfiguredClockSpeed = if ($_.ConfiguredClockSpeed) { [int]$_.ConfiguredClockSpeed } else { $null }
    Capacity = if ($_.Capacity) { [int64]$_.Capacity } else { $null }
    BankLabel = $_.BankLabel
    DeviceLocator = $_.DeviceLocator
    SMBIOSMemoryType = if ($_.SMBIOSMemoryType) { [int]$_.SMBIOSMemoryType } else { $null }
  }
})

# Key Drivers (GPU + Physical Network + Audio — fast CIM queries only)
$drivers = New-Object System.Collections.ArrayList

$gpus = @(Get-CimInstance -ClassName Win32_VideoController -Property Name,DriverVersion,DriverDate,PNPDeviceID)
$gpus | ForEach-Object {
  if ($_.Name) {
    $dDate = if ($_.DriverDate) { $_.DriverDate.ToString('yyyy-MM-dd') } else { '—' }
    [void]$drivers.Add([PSCustomObject]@{
      category = 'GPU'
      name = $_.Name
      version = if ($_.DriverVersion) { $_.DriverVersion } else { '—' }
      date = $dDate
    })
  }
}

# GPU MSI Mode (read-only registry inspection of primary PCIe Display GPU)
$gpuMsi = $null
$pciGpus = @($gpus | Where-Object { $_.PNPDeviceID -like 'PCI\\*' })
$primaryGpu = $pciGpus | Where-Object { $_.Name -match 'NVIDIA|GeForce|RTX|GTX|Radeon|AMD|Intel.*Arc' } | Select-Object -First 1
if (-not $primaryGpu) { $primaryGpu = $pciGpus | Select-Object -First 1 }
if ($primaryGpu -and $primaryGpu.PNPDeviceID) {
  $enumBase = "HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\$($primaryGpu.PNPDeviceID)\\Device Parameters"
  $msiKey = "$enumBase\\Interrupt Management\\MessageSignaledInterruptProperties"
  try {
    if (Test-Path -LiteralPath $msiKey) {
      $msiProp = Get-ItemProperty -LiteralPath $msiKey -Name 'MSISupported' -ErrorAction Stop
      if ($null -ne $msiProp.MSISupported) {
        $gpuMsi = ([int]$msiProp.MSISupported -eq 1)
      } else {
        $gpuMsi = $false
      }
    } elseif (Test-Path -LiteralPath $enumBase) {
      $gpuMsi = $false
    }
  } catch {}
}

# Laptop / portable detection (Battery OR portable chassis types 8,9,10,11,14,30,31,32)
$isLaptop = $false
try {
  $batt = Get-CimInstance -ClassName Win32_Battery -Property BatteryStatus -ErrorAction Stop | Select-Object -First 1
  if ($null -ne $batt) { $isLaptop = $true }
} catch {}
if (-not $isLaptop) {
  try {
    $portableChassis = @(8, 9, 10, 11, 14, 30, 31, 32)
    $enc = Get-CimInstance -ClassName Win32_SystemEnclosure -Property ChassisTypes -ErrorAction Stop | Select-Object -First 1
    if ($enc -and $enc.ChassisTypes) {
      foreach ($ct in @($enc.ChassisTypes)) {
        if ($portableChassis -contains [int]$ct) {
          $isLaptop = $true
          break
        }
      }
    }
  } catch {}
}

@(Get-CimInstance -ClassName Win32_NetworkAdapter -Filter 'PhysicalAdapter=TRUE AND NetEnabled=TRUE' -Property Name,ServiceName,Speed | Select-Object -First 3) | ForEach-Object {
  if ($_.Name) {
    [void]$drivers.Add([PSCustomObject]@{
      category = 'Sieć'
      name = $_.Name
      version = if ($_.ServiceName) { $_.ServiceName } else { '—' }
      date = '—'
    })
  }
}

@(Get-CimInstance -ClassName Win32_SoundDevice -Filter "Status='OK'" -Property Name | Select-Object -First 2) | ForEach-Object {
  if ($_.Name) {
    [void]$drivers.Add([PSCustomObject]@{
      category = 'Audio'
      name = $_.Name
      version = 'System'
      date = '—'
    })
  }
}

$biosDateStr = if ($bios -and $bios.ReleaseDate) { $bios.ReleaseDate.ToString('yyyy-MM-dd') } else { '—' }

$payload = [PSCustomObject]@{
  motherboardVendor = if ($bb) { $bb.Manufacturer } else { 'Nieznany' }
  motherboardModel = if ($bb) { $bb.Product } else { 'Nieznany' }
  biosVendor = if ($bios) { $bios.Manufacturer } else { 'Nieznany' }
  biosVersion = if ($bios) { $bios.SMBIOSBIOSVersion } else { '—' }
  biosReleaseDate = $biosDateStr
  secureBootEnabled = $sb
  tpmPresent = $tpmPresent
  tpmReady = $tpmReady
  tpmVersion = $tpmVersion
  virtualizationEnabled = $virt
  vbsStatusCode = $vbsCode
  hvciEnabled = $hvci
  memorySticks = $memSticks
  drivers = @($drivers)
  gpuMsiSupported = $gpuMsi
  isLaptop = $isLaptop
}

$payload | ConvertTo-Json -Depth 5 -Compress
`;

export async function getBiosHardwareInfo(): Promise<BiosHardwareInfo> {
  if (biosCache && Date.now() - biosCachedAt < BIOS_CACHE_TTL_MS) {
    return {
      ...biosCache,
      antiCheatNotes: [...biosCache.antiCheatNotes],
      drivers: biosCache.drivers.map((d) => ({ ...d })),
    };
  }
  if (biosInFlight) {
    const res = await biosInFlight;
    return {
      ...res,
      antiCheatNotes: [...res.antiCheatNotes],
      drivers: res.drivers.map((d) => ({ ...d })),
    };
  }

  biosInFlight = fetchBiosHardwareInfoInternal().finally(() => {
    biosInFlight = null;
  });

  const info = await biosInFlight;
  return {
    ...info,
    antiCheatNotes: [...info.antiCheatNotes],
    drivers: info.drivers.map((d) => ({ ...d })),
  };
}

async function fetchBiosHardwareInfoInternal(): Promise<BiosHardwareInfo> {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        READ_ONLY_BIOS_PROBE_PS,
      ],
      {
        timeout: 8000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      }
    );

    const trimmed = stdout.trim();
    const jsonStart = trimmed.indexOf('{');
    const jsonStr = jsonStart >= 0 ? trimmed.slice(jsonStart) : '{}';
    const raw = JSON.parse(jsonStr) as RawBiosPayload;

    const sticks: RawMemoryStick[] = Array.isArray(raw.memorySticks)
      ? raw.memorySticks
      : [];

    const speeds = sticks
      .map((s) => s.Speed)
      .filter((v): v is number => typeof v === 'number' && v > 0);
    const configuredSpeeds = sticks
      .map((s) => s.ConfiguredClockSpeed)
      .filter((v): v is number => typeof v === 'number' && v > 0);

    const ramSpeedMhz = speeds.length > 0 ? Math.max(...speeds) : null;
    const ramConfiguredSpeedMhz =
      configuredSpeeds.length > 0
        ? Math.max(...configuredSpeeds)
        : ramSpeedMhz;

    const ramChannelMode = inferRamChannelMode(sticks);
    const ramXmpLikelyEnabled = inferXmpLikelyEnabled(
      sticks,
      ramSpeedMhz,
      ramConfiguredSpeedMhz
    );

    const vbsStatus = mapVbsStatus(raw.vbsStatusCode);
    const secureBootEnabled =
      typeof raw.secureBootEnabled === 'boolean' ? raw.secureBootEnabled : null;
    const tpmPresent = Boolean(raw.tpmPresent);
    const tpmReady = Boolean(raw.tpmReady);
    const tpmVersion = (raw.tpmVersion || '—').trim() || '—';

    const assessment = buildAntiCheatAssessment({
      secureBootEnabled,
      tpmPresent,
      tpmReady,
      tpmVersion,
      vbsStatus,
      hvciEnabled:
        typeof raw.hvciEnabled === 'boolean' ? raw.hvciEnabled : null,
      ramXmpLikelyEnabled,
      ramConfiguredSpeedMhz,
      ramChannelMode,
    });

    const drivers: DriverSummary[] = (Array.isArray(raw.drivers) ? raw.drivers : [])
      .filter((d) => d && d.name)
      .map((d) => ({
        category: d.category || 'Sprzęt',
        name: (d.name || '').trim(),
        version: (d.version || '—').trim(),
        date: normalizeDateString(d.date),
      }));

    const result: BiosHardwareInfo = {
      motherboardVendor: (raw.motherboardVendor || 'Nieznany').trim(),
      motherboardModel: (raw.motherboardModel || 'Nieznany').trim(),
      biosVendor: (raw.biosVendor || 'Nieznany').trim(),
      biosVersion: (raw.biosVersion || '—').trim(),
      biosReleaseDate: normalizeDateString(raw.biosReleaseDate),
      secureBootEnabled,
      tpmPresent,
      tpmReady,
      tpmVersion,
      virtualizationEnabled:
        typeof raw.virtualizationEnabled === 'boolean'
          ? raw.virtualizationEnabled
          : null,
      vbsStatus,
      hvciEnabled:
        typeof raw.hvciEnabled === 'boolean' ? raw.hvciEnabled : null,
      ramSpeedMhz,
      ramConfiguredSpeedMhz,
      ramModulesCount: sticks.length,
      ramChannelMode,
      ramXmpLikelyEnabled,
      antiCheatReady: assessment.ready,
      antiCheatNotes: assessment.notes,
      drivers,
      gpuMsiSupported:
        typeof raw.gpuMsiSupported === 'boolean' ? raw.gpuMsiSupported : null,
      isLaptop: Boolean(raw.isLaptop),
    };
    biosCache = result;
    biosCachedAt = Date.now();
    return result;
  } catch (err) {
    return {
      motherboardVendor: 'Błąd odczytu',
      motherboardModel: '—',
      biosVendor: '—',
      biosVersion: '—',
      biosReleaseDate: '—',
      secureBootEnabled: null,
      tpmPresent: false,
      tpmReady: false,
      tpmVersion: '—',
      virtualizationEnabled: null,
      vbsStatus: 'Unknown',
      hvciEnabled: null,
      ramSpeedMhz: null,
      ramConfiguredSpeedMhz: null,
      ramModulesCount: 0,
      ramChannelMode: 'Unknown',
      ramXmpLikelyEnabled: null,
      antiCheatReady: false,
      antiCheatNotes: [
        `Nie udało się odczytać parametrów płyty/BIOS (tryb tylko do odczytu): ${
          err instanceof Error ? err.message : String(err)
        }`,
      ],
      drivers: [],
      gpuMsiSupported: null,
      isLaptop: false,
    };
  }
}

export async function restartToUefi(): Promise<ActionResult> {
  const isAdmin = await isRunningAsAdmin();
  if (!isAdmin) {
    return {
      success: false,
      requiresAdmin: true,
      message:
        'Restart do ustawień BIOS/UEFI wymaga uprawnień administratora. Uruchom FPSMAX jako Administrator.',
    };
  }

  try {
    await execFileAsync(
      'shutdown.exe',
      ['/r', '/fw', '/t', '5', '/c', 'FPSMAX: Ponowne uruchamianie do UEFI/BIOS'],
      {
        timeout: 5000,
        windowsHide: true,
      }
    );

    await addActionLog({
      module: 'system',
      action: 'Restart do BIOS/UEFI',
      status: 'info',
      details: 'Zaplanowano ponowne uruchomienie komputera do firmware UEFI za 5 sekund.',
    }).catch(() => {});

    return {
      success: true,
      requiresReboot: true,
      message:
        'Komputer uruchomi się ponownie do ustawień UEFI/BIOS za 5 sekund. Zapisz otwartą pracę.',
    };
  } catch (err) {
    const details = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      message:
        'Nie udało się zainicjować restartu do UEFI/BIOS (system może pracować w trybie Legacy BIOS lub brak uprawnień firmware).',
      details,
    };
  }
}
