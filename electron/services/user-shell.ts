import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const TASK = 'FPSMAX';

const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`;

async function powershell(script: string): Promise<void> {
  const encoded = Buffer.from(`$ErrorActionPreference = 'Stop'; ${script}`, 'utf16le').toString('base64');
  await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    timeout: 20_000,
    windowsHide: true,
  });
}

export const joinArgs = (args: string[]): string => args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');

/**
 * Opens a program or link through the desktop shell. FPSMAX runs elevated, and a direct
 * spawn would hand those rights to the game, Steam and everything Steam starts later.
 */
export async function launchAsUser(target: string, args = '', cwd = ''): Promise<void> {
  await powershell(
    '$hwnd = 0; ' +
      '$desktop = (New-Object -ComObject Shell.Application).Windows().FindWindowSW(0, $null, 8, [ref]$hwnd, 1); ' +
      `$desktop.Document.Application.ShellExecute(${quote(target)}, ${quote(args)}, ${quote(cwd)}, 'open', 1)`
  );
}

/** Windows skips programs that need elevation in the usual Run key, so autostart is a scheduled task. */
export async function setAutostart(enabled: boolean, exe: string, args: string): Promise<void> {
  if (!enabled) {
    if (await hasAutostart()) await powershell(`Unregister-ScheduledTask -TaskName '${TASK}' -Confirm:$false`);
    return;
  }
  await powershell(
    '$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name; ' +
      `$action = New-ScheduledTaskAction -Execute ${quote(exe)}${args ? ` -Argument ${quote(args)}` : ''}; ` +
      '$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user; ' +
      '$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest; ' +
      // Defaults would stop FPSMAX after 3 days, skip it on battery and run it at low priority
      '$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0 -Priority 4; ' +
      `Register-ScheduledTask -TaskName '${TASK}' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null`
  );
}

export const hasAutostart = (): Promise<boolean> =>
  execFileAsync('schtasks.exe', ['/query', '/tn', TASK], { windowsHide: true }).then(
    () => true,
    () => false
  );
