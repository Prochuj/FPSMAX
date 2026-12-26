import { engine } from './engine';

/** WMI providers sometimes hang; callers cache in-flight promises, so those must always settle. */
const TIMEOUT_MS = 15_000;

async function ask<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Silnik nie odpowiedział na „${cmd}”.`)), TIMEOUT_MS);
  });
  try {
    return await Promise.race([engine.call<T>(cmd, args), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** DWORD and QWORD, SZ (EXPAND_SZ already expanded), MULTI_SZ, binary as bytes. */
export type RegValue = number | string | string[] | number[];
/** Value names are lowercase. */
export type RegValues = Record<string, RegValue>;
export interface RegKey {
  values: RegValues;
  children?: Record<string, RegValues>;
}

/** Keys as in reg.exe ("HKLM\\SOFTWARE\\..."); null for a key that is missing or unreadable. */
export async function readKeys(keys: (string | { key: string; children: true })[]): Promise<(RegKey | null)[]> {
  return ask('reg', { keys: keys.map((k) => (typeof k === 'string' ? { key: k } : k)) });
}

/** One read for many [key, name] pairs, answers in the same order. */
export async function readValues(wanted: [key: string, name: string][]): Promise<(RegValue | null)[]> {
  const keys = [...new Set(wanted.map(([key]) => key))];
  const found = await readKeys(keys);
  return wanted.map(([key, name]) => found[keys.indexOf(key)]?.values[name.toLowerCase()] ?? null);
}

export const CIMV2 = 'root\\cimv2';
export const NET = 'root\\StandardCimv2';
export const STORAGE = 'root\\Microsoft\\Windows\\Storage';

/** uint64 and datetime ("20261117000000.000000-000") properties arrive as strings. */
export async function wmi<T>(namespace: string, query: string): Promise<T[]> {
  return ask('wmi', { namespace, query });
}

/** Static WMI method without arguments. */
export async function wmiCall<T>(namespace: string, className: string, method: string): Promise<T> {
  return ask('wmi_call', { namespace, class: className, method });
}

export const isElevated = (): Promise<boolean> => ask('is_admin');
export const recycleBin = (): Promise<{ sizeBytes: number; fileCount: number }> => ask('recycle_bin');
export const emptyRecycleBin = (): Promise<null> => ask('empty_recycle_bin');

const PORTABLE_CHASSIS = [8, 9, 10, 11, 14, 30, 31, 32];

/** A battery or a portable case. */
export async function isPortable(): Promise<boolean> {
  const [batteries, cases] = await Promise.all([
    wmi(CIMV2, 'SELECT BatteryStatus FROM Win32_Battery').catch(() => []),
    wmi<{ ChassisTypes: number[] | null }>(CIMV2, 'SELECT ChassisTypes FROM Win32_SystemEnclosure').catch(() => []),
  ]);
  return batteries.length > 0 || cases.some((c) => c.ChassisTypes?.some((t) => PORTABLE_CHASSIS.includes(t)));
}

export interface PciGpu {
  name: string;
  pnpId: string;
  /** null when Windows keeps no settings for this device */
  msi: boolean | null;
}

export const msiKey = (pnpId: string): string =>
  `HKLM\\SYSTEM\\CurrentControlSet\\Enum\\${pnpId}\\Device Parameters\\Interrupt Management\\MessageSignaledInterruptProperties`;

export async function pciGpus(): Promise<PciGpu[]> {
  const cards = await wmi<{ Name: string | null; PNPDeviceID: string | null }>(
    CIMV2,
    'SELECT Name, PNPDeviceID FROM Win32_VideoController'
  );
  const pci = cards.filter((c) => /^PCI\\/i.test(c.PNPDeviceID ?? ''));
  const found = await readKeys(
    pci.flatMap((c) => [msiKey(c.PNPDeviceID!), `HKLM\\SYSTEM\\CurrentControlSet\\Enum\\${c.PNPDeviceID}\\Device Parameters`])
  );
  return pci.map((c, i) => ({
    name: c.Name ?? '',
    pnpId: c.PNPDeviceID!,
    msi: found[2 * i] || found[2 * i + 1] ? found[2 * i]?.values.msisupported === 1 : null,
  }));
}
