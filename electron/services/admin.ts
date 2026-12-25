import { app } from 'electron';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ActionResult, AdminStatus } from '../../src/shared/types';

const execFileAsync = promisify(execFile);

let cachedIsAdmin: boolean | null = null;
let elevationInFlight: Promise<boolean> | null = null;
let cachedAdminStatus: AdminStatus | null = null;
let adminStatusInFlight: Promise<AdminStatus> | null = null;

/** The portable build runs from a temp folder that is deleted on exit; this is the file the user keeps. */
export function getLaunchPath(): string {
  return process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
}

function escapePsSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

async function checkElevation(): Promise<boolean> {
  if (cachedIsAdmin !== null) {
    return cachedIsAdmin;
  }
  if (elevationInFlight) {
    return elevationInFlight;
  }

  elevationInFlight = (async () => {
    if (process.platform !== 'win32') {
      cachedIsAdmin = typeof process.getuid === 'function' ? process.getuid() === 0 : false;
      return cachedIsAdmin;
    }

    // Fast native check (~20ms): `net session` succeeds with exit code 0 only when elevated
    try {
      await execFileAsync('net.exe', ['session'], {
        timeout: 3000,
        windowsHide: true,
        maxBuffer: 256 * 1024,
      });
      cachedIsAdmin = true;
      return true;
    } catch (err: unknown) {
      const stderr =
        typeof err === 'object' && err !== null && 'stderr' in err
          ? String((err as { stderr?: unknown }).stderr ?? '')
          : '';
      // Error 5 = Access Denied (definitely not elevated, no need to spawn PowerShell)
      if (/error\s*5|odmowa|access is denied/i.test(stderr)) {
        cachedIsAdmin = false;
        return false;
      }
    }

    // Fallback when Server (LanmanServer) service is stopped: WindowsPrincipal check
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
        ],
        {
          timeout: 4500,
          windowsHide: true,
          maxBuffer: 256 * 1024,
        }
      );
      cachedIsAdmin = stdout.trim().toLowerCase() === 'true';
      return cachedIsAdmin;
    } catch {
      cachedIsAdmin = false;
      return false;
    }
  })().finally(() => {
    elevationInFlight = null;
  });

  return elevationInFlight;
}

async function readWindowsVersionInfo(): Promise<{ osVersion: string; osBuild: string }> {
  const fallbackBuild = os.release();
  const fallbackVersion = `Windows (${fallbackBuild})`;

  if (process.platform !== 'win32') {
    return { osVersion: `${os.type()} ${os.release()}`, osBuild: fallbackBuild };
  }

  try {
    const { stdout } = await execFileAsync(
      'reg.exe',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'],
      {
        timeout: 3000,
        windowsHide: true,
      }
    );

    const extractValue = (name: string): string => {
      const regex = new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.+)$`, 'mi');
      const match = stdout.match(regex);
      return match ? match[1].trim() : '';
    };

    let productName = extractValue('ProductName') || 'Windows';
    const displayVersion = extractValue('DisplayVersion') || extractValue('ReleaseId');
    const currentBuild =
      extractValue('CurrentBuildNumber') || extractValue('CurrentBuild') || fallbackBuild;
    const ubrRaw = extractValue('UBR');
    const ubrNum = ubrRaw.startsWith('0x') ? parseInt(ubrRaw, 16) : parseInt(ubrRaw, 10);

    const buildNum = parseInt(currentBuild, 10);
    // Windows 11 keeps "Windows 10" in ProductName in registry; build >= 22000 is Windows 11
    if (!Number.isNaN(buildNum) && buildNum >= 22000 && /Windows 10/i.test(productName)) {
      productName = productName.replace(/Windows 10/i, 'Windows 11');
    }

    const osVersion = displayVersion ? `${productName} ${displayVersion}` : productName;
    const osBuild =
      !Number.isNaN(ubrNum) && ubrNum >= 0 ? `${currentBuild}.${ubrNum}` : currentBuild;

    return { osVersion, osBuild };
  } catch {
    return { osVersion: fallbackVersion, osBuild: fallbackBuild };
  }
}

export async function isRunningAsAdmin(): Promise<boolean> {
  return checkElevation();
}

export async function getAdminStatus(): Promise<AdminStatus> {
  if (cachedAdminStatus) {
    return { ...cachedAdminStatus };
  }
  if (adminStatusInFlight) {
    const res = await adminStatusInFlight;
    return { ...res };
  }

  adminStatusInFlight = (async () => {
    const [isAdmin, versionInfo] = await Promise.all([
      checkElevation(),
      readWindowsVersionInfo(),
    ]);

    let username = 'Użytkownik';
    try {
      username = os.userInfo().username;
    } catch {
      username = process.env.USERNAME || 'Użytkownik';
    }

    cachedAdminStatus = {
      isAdmin,
      osVersion: versionInfo.osVersion,
      osBuild: versionInfo.osBuild,
      computerName: os.hostname(),
      username,
      arch: os.arch(),
    };

    return cachedAdminStatus;
  })().finally(() => {
    adminStatusInFlight = null;
  });

  const result = await adminStatusInFlight;
  return { ...result };
}

export async function relaunchAsAdmin(): Promise<ActionResult> {
  const alreadyAdmin = await checkElevation();
  if (alreadyAdmin) {
    return {
      success: true,
      message: 'FPSMAX działa już z uprawnieniami administratora.',
    };
  }

  if (process.platform !== 'win32') {
    return {
      success: false,
      requiresAdmin: true,
      message: 'Podnoszenie uprawnień UAC jest obsługiwane wyłącznie w systemie Windows.',
    };
  }

  const exePath = getLaunchPath();
  const rawArgs = process.argv.slice(1).filter((arg) => arg !== '--hidden');
  const cwd = path.dirname(exePath);

  const escapedExe = escapePsSingleQuoted(exePath);
  const escapedCwd = escapePsSingleQuoted(cwd);

  const argListExpr =
    rawArgs.length > 0
      ? `-ArgumentList @(${rawArgs.map((arg) => `'${escapePsSingleQuoted(arg)}'`).join(', ')})`
      : '';

  const psCommand = [
    "$ErrorActionPreference = 'Stop'",
    `Start-Process -FilePath '${escapedExe}' ${argListExpr} -WorkingDirectory '${escapedCwd}' -Verb RunAs`,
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
        psCommand,
      ],
      {
        timeout: 20000,
        windowsHide: true,
      }
    );

    // Give IPC response a brief moment to reach renderer before terminating current instance
    setTimeout(() => {
      // quit, not exit: will-quit resumes suspended processes and saves state
      app.releaseSingleInstanceLock();
      app.quit();
    }, 350);

    return {
      success: true,
      message: 'Uruchamianie FPSMAX ponownie z uprawnieniami administratora...',
    };
  } catch (err: unknown) {
    const details = err instanceof Error ? err.message : String(err);
    const canceled = /cancel|anulow|1223/i.test(details);
    return {
      success: false,
      requiresAdmin: true,
      message: canceled
        ? 'Anulowano monit kontroli konta użytkownika (UAC). Zatwierdź uprawnienia, aby odblokować wszystkie optymalizacje.'
        : 'Nie udało się uruchomić aplikacji jako Administrator.',
      details,
    };
  }
}
