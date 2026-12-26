import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  ActionResult,
  BiosHardwareInfo,
  DriverSummary,
} from '../../src/shared/types';
import { isRunningAsAdmin } from './admin';
import { addActionLog } from './backup-manager';
import { CIMV2, isPortable, pciGpus, readKeys, wmi } from './native';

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

const TPM = 'root\\cimv2\\Security\\MicrosoftTpm';
const DEVICE_GUARD = 'root\\Microsoft\\Windows\\DeviceGuard';
const KNOWN_GPU = /NVIDIA|GeForce|RTX|GTX|Radeon|AMD|Intel.*Arc/i;

/** One class that fails must not hide the rest. */
const rows = <T>(namespace: string, query: string): Promise<T[]> => wmi<T>(namespace, query).catch(() => []);

/** true when the hypervisor already runs; only otherwise is the slow Win32_Processor needed. */
async function readVirtualization(): Promise<boolean | null> {
  const [system] = await rows<{ HypervisorPresent: boolean | null }>(
    CIMV2,
    'SELECT HypervisorPresent FROM Win32_ComputerSystem'
  );
  if (system?.HypervisorPresent) return true;
  const [cpu] = await rows<{ VirtualizationFirmwareEnabled: boolean | null }>(
    CIMV2,
    'SELECT VirtualizationFirmwareEnabled FROM Win32_Processor'
  );
  return cpu?.VirtualizationFirmwareEnabled ?? null;
}

/** Strictly read-only. Rejects only when the engine itself does not work. */
async function probeHardware(): Promise<RawBiosPayload> {
  const [
    [secureBoot, tpmRegistry],
    [board],
    [bios],
    [tpm],
    [guard],
    virtualizationEnabled,
    sticks,
    videos,
    pci,
    isLaptop,
    networks,
    sounds,
  ] = await Promise.all([
    readKeys([
      'HKLM\\SYSTEM\\CurrentControlSet\\Control\\SecureBoot\\State',
      'HKLM\\SYSTEM\\CurrentControlSet\\Services\\TPM\\WMI',
    ]),
    rows<{ Manufacturer: string; Product: string }>(CIMV2, 'SELECT Manufacturer, Product FROM Win32_BaseBoard'),
    rows<{ Manufacturer: string; SMBIOSBIOSVersion: string; ReleaseDate: string }>(
      CIMV2,
      'SELECT Manufacturer, SMBIOSBIOSVersion, ReleaseDate FROM Win32_BIOS'
    ),
    // Without administrator rights Windows refuses, and only after 5 seconds
    isRunningAsAdmin().then((admin) =>
      admin
        ? rows<{ IsEnabled_InitialValue: boolean; IsActivated_InitialValue: boolean; SpecVersion: string | null }>(
            TPM,
            'SELECT IsEnabled_InitialValue, IsActivated_InitialValue, SpecVersion FROM Win32_Tpm'
          )
        : []
    ),
    rows<{ VirtualizationBasedSecurityStatus: number; SecurityServicesRunning: number[] | null }>(
      DEVICE_GUARD,
      'SELECT VirtualizationBasedSecurityStatus, SecurityServicesRunning FROM Win32_DeviceGuard'
    ),
    readVirtualization(),
    rows<Omit<RawMemoryStick, 'Capacity'> & { Capacity: string | null }>(
      CIMV2,
      'SELECT Speed, ConfiguredClockSpeed, Capacity, BankLabel, DeviceLocator, SMBIOSMemoryType FROM Win32_PhysicalMemory'
    ),
    rows<{ Name: string | null; DriverVersion: string | null; DriverDate: string | null }>(
      CIMV2,
      'SELECT Name, DriverVersion, DriverDate FROM Win32_VideoController'
    ),
    pciGpus().catch(() => []),
    isPortable(),
    rows<{ Name: string | null; ServiceName: string | null }>(
      CIMV2,
      'SELECT Name, ServiceName FROM Win32_NetworkAdapter WHERE PhysicalAdapter=TRUE AND NetEnabled=TRUE'
    ),
    rows<{ Name: string | null }>(CIMV2, "SELECT Name FROM Win32_SoundDevice WHERE Status='OK'"),
  ]);

  const uefiSecureBoot = secureBoot?.values.uefisecurebootenabled;
  const tpmInRegistry = Boolean(tpmRegistry?.values.windowsaikhash || tpmRegistry?.values.endorsementkeycertthumbprint);
  const tpmSpec = tpm?.SpecVersion?.split(',')[0].trim();
  // The registry only counts where WMI left something unknown
  const useRegistry = tpmInRegistry && !tpmSpec;
  const tpmPresent = Boolean(tpm) || useRegistry;
  const primaryGpu = pci.find((g) => KNOWN_GPU.test(g.name)) ?? pci[0];

  return {
    motherboardVendor: board?.Manufacturer,
    motherboardModel: board?.Product,
    biosVendor: bios?.Manufacturer,
    biosVersion: bios?.SMBIOSBIOSVersion,
    biosReleaseDate: bios?.ReleaseDate,
    secureBootEnabled: typeof uefiSecureBoot === 'number' ? uefiSecureBoot === 1 : null,
    tpmPresent,
    tpmReady: Boolean(tpm?.IsEnabled_InitialValue && tpm.IsActivated_InitialValue) || useRegistry,
    tpmVersion: tpmPresent ? tpmSpec || '2.0' : '—',
    virtualizationEnabled,
    vbsStatusCode: guard?.VirtualizationBasedSecurityStatus,
    hvciEnabled: guard ? Boolean(guard.SecurityServicesRunning?.includes(2)) : null,
    memorySticks: sticks.map((s) => ({ ...s, Capacity: Number(s.Capacity) || null })),
    drivers: [
      ...videos.map((v) => ({
        category: 'GPU',
        name: v.Name ?? '',
        version: v.DriverVersion ?? '',
        date: v.DriverDate ?? '',
      })),
      ...networks.slice(0, 3).map((n) => ({ category: 'Sieć', name: n.Name ?? '', version: n.ServiceName ?? '' })),
      ...sounds.slice(0, 2).map((a) => ({ category: 'Audio', name: a.Name ?? '', version: 'System' })),
    ],
    gpuMsiSupported: primaryGpu?.msi ?? null,
    isLaptop,
  };
}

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
    const raw = await probeHardware();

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
