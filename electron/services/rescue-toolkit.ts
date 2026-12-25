import { app, dialog, type BrowserWindow } from 'electron';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ActionResult,
  ExportProfileResult,
  LegacyPanelId,
} from '../../src/shared/types';
import { isRunningAsAdmin } from './admin';
import { addActionLog, getActionLogs } from './backup-manager';
import { getBiosHardwareInfo } from './bios-hardware';
import { getAutoBoostStatus } from './game-booster';
import { getCachedDrives } from './telemetry';

const execFileAsync = promisify(execFile);

const MAX_RAW_CAPTURE_BYTES = 512 * 1024;
let sfcInFlight: Promise<ActionResult> | null = null;
let dismInFlight: Promise<ActionResult> | null = null;
let resetWuInFlight: Promise<ActionResult> | null = null;
let repairWingetInFlight: Promise<ActionResult> | null = null;

interface DiagnosticDiskEntry {
  letter: string;
  label: string;
  fileSystem: string;
  totalGb: number;
  freeGb: number;
  usedPercent: number;
}

interface DiagnosticNetworkEntry {
  name: string;
  ipv4: string;
  mac: string;
  internal: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Elevation checks delegate to cached isRunningAsAdmin() in ./admin

function decodeWindowsCommandOutput(buf: Buffer | string): string {
  if (typeof buf === 'string') {
    return buf.replace(/\u0000/g, '').trim();
  }
  // sfc.exe writes UTF-16LE with interleaved null bytes when redirected
  let nullCount = 0;
  const sampleLen = Math.min(buf.length, 200);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) nullCount += 1;
  }
  const text =
    sampleLen > 8 && nullCount > sampleLen * 0.25
      ? buf.toString('utf16le')
      : buf.toString('utf8');

  return text
    .replace(/\u0000/g, '')
    .replace(/\r+/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^\[[=\s\d.%]+]$/.test(line))
    .join('\n')
    .trim();
}

function appendBoundedChunk(
  chunks: Buffer[],
  totalBytesRef: { value: number },
  chunk: Buffer
): void {
  chunks.push(chunk);
  totalBytesRef.value += chunk.length;
  // Keep tail within MAX_RAW_CAPTURE_BYTES so long-running SFC/DISM progress output cannot balloon RAM
  while (totalBytesRef.value > MAX_RAW_CAPTURE_BYTES && chunks.length > 1) {
    const removed = chunks.shift()!;
    totalBytesRef.value -= removed.length;
  }
}

function runCommandRaw(
  command: string,
  args: string[],
  timeoutMs: number
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutBytes = { value: 0 };
    const stderrBytes = { value: 0 };
    let timedOut = false;

    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // Ignore
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) =>
      appendBoundedChunk(stdoutChunks, stdoutBytes, chunk)
    );
    child.stderr?.on('data', (chunk: Buffer) =>
      appendBoundedChunk(stderrChunks, stderrBytes, chunk)
    );

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        stdout: decodeWindowsCommandOutput(Buffer.concat(stdoutChunks)),
        stderr: err.message,
        timedOut,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        stdout: decodeWindowsCommandOutput(Buffer.concat(stdoutChunks)),
        stderr: decodeWindowsCommandOutput(Buffer.concat(stderrChunks)),
        timedOut,
      });
    });
  });
}

export async function runSfcScan(): Promise<ActionResult> {
  if (sfcInFlight) return sfcInFlight;
  sfcInFlight = runSfcScanInternal().finally(() => {
    sfcInFlight = null;
  });
  return sfcInFlight;
}

async function runSfcScanInternal(): Promise<ActionResult> {
  const isAdmin = await isRunningAsAdmin();
  if (!isAdmin) {
    return {
      success: false,
      requiresAdmin: true,
      message:
        'Skanowanie integralności plików systemowych (sfc /scannow) wymaga uprawnień administratora.',
    };
  }

  const sfcExe = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'sfc.exe'
  );

  const res = await runCommandRaw(sfcExe, ['/scannow'], 420_000);
  const combined = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
  const tailDetails = combined.slice(-1500);

  if (res.timedOut) {
    await addActionLog({
      module: 'rescue',
      action: 'Skanowanie SFC /scannow',
      status: 'warning',
      details: 'Przekroczono limit czasu oczekiwania (7 min).',
    }).catch(() => {});

    return {
      success: false,
      message: 'Skanowanie SFC przekroczyło limit czasu (7 minut) i zostało przerwane.',
      details: tailDetails || undefined,
    };
  }

  const lower = combined.toLowerCase();
  let message = 'Zakończono skanowanie integralności plików systemowych (SFC).';
  let requiresReboot = false;
  let success = res.exitCode === 0;

  if (
    lower.includes('did not find any integrity violations') ||
    lower.includes('nie znalazła naruszeń integralności') ||
    lower.includes('nie znaleziono naruszeń integralności')
  ) {
    success = true;
    message =
      'SFC: Nie znaleziono żadnych naruszeń integralności plików systemu Windows.';
  } else if (
    lower.includes('found corrupt files and successfully repaired') ||
    lower.includes('znalazła uszkodzone pliki i pomyślnie je naprawiła')
  ) {
    success = true;
    requiresReboot = true;
    message =
      'SFC: Znaleziono uszkodzone pliki systemowe i pomyślnie je naprawiono. Zalecany restart komputera.';
  } else if (
    lower.includes('unable to fix') ||
    lower.includes('nie mogła naprawić') ||
    lower.includes('nie można naprawić')
  ) {
    success = false;
    message =
      'SFC: Wykryto uszkodzone pliki, których nie udało się naprawić. Uruchom najpierw naprawę obrazu DISM.';
  } else if (!success) {
    message = `SFC zakończył działanie z kodem ${res.exitCode ?? 'nieznanym'}.`;
  }

  await addActionLog({
    module: 'rescue',
    action: 'Skanowanie SFC /scannow',
    status: success ? 'success' : 'warning',
    details: message,
  }).catch(() => {});

  return {
    success,
    requiresReboot: requiresReboot || undefined,
    message,
    details: tailDetails || undefined,
  };
}

export async function runDismRepair(): Promise<ActionResult> {
  if (dismInFlight) return dismInFlight;
  dismInFlight = runDismRepairInternal().finally(() => {
    dismInFlight = null;
  });
  return dismInFlight;
}

async function runDismRepairInternal(): Promise<ActionResult> {
  const isAdmin = await isRunningAsAdmin();
  if (!isAdmin) {
    return {
      success: false,
      requiresAdmin: true,
      message:
        'Naprawa obrazu systemu (DISM RestoreHealth) wymaga uprawnień administratora.',
    };
  }

  const dismExe = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'DISM.exe'
  );

  const res = await runCommandRaw(
    dismExe,
    ['/Online', '/Cleanup-Image', '/RestoreHealth'],
    600_000
  );
  const combined = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
  const tailDetails = combined.slice(-1500);

  if (res.timedOut) {
    await addActionLog({
      module: 'rescue',
      action: 'Naprawa DISM RestoreHealth',
      status: 'warning',
      details: 'Przekroczono limit czasu oczekiwania (10 min).',
    }).catch(() => {});

    return {
      success: false,
      message:
        'Naprawa obrazu DISM przekroczyła limit czasu (10 minut) i została przerwana.',
      details: tailDetails || undefined,
    };
  }

  const success = res.exitCode === 0;
  const message = success
    ? 'DISM: Naprawa obrazu systemu Windows (RestoreHealth) zakończona pomyślnie. Zalecany restart komputera.'
    : `DISM zakończył działanie z błędem (kod ${res.exitCode ?? 'nieznany'}). Sprawdź połączenie z internetem i Windows Update.`;

  await addActionLog({
    module: 'rescue',
    action: 'Naprawa DISM RestoreHealth',
    status: success ? 'success' : 'error',
    details: message,
  }).catch(() => {});

  return {
    success,
    requiresReboot: success ? true : undefined,
    message,
    details: tailDetails || undefined,
  };
}

async function isExplorerRunning(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      'tasklist.exe',
      ['/FI', 'IMAGENAME eq explorer.exe', '/NH'],
      { timeout: 3000, windowsHide: true }
    );
    return stdout.toLowerCase().includes('explorer.exe');
  } catch {
    return false;
  }
}

async function startExplorerSafely(): Promise<void> {
  const explorerExe = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'explorer.exe'
  );
  try {
    const child = spawn(explorerExe, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
  } catch {
    // Fallback via cmd start
    const child = spawn('cmd.exe', ['/c', 'start', '', 'explorer.exe'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  }

  await sleep(900);
  if (!(await isExplorerRunning())) {
    const fallback = spawn('cmd.exe', ['/c', 'start', '', 'explorer.exe'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    fallback.unref();
  }
}

export async function restartExplorer(): Promise<ActionResult> {
  try {
    try {
      await execFileAsync('taskkill.exe', ['/f', '/im', 'explorer.exe'], {
        timeout: 4000,
        windowsHide: true,
      });
    } catch {
      // explorer.exe might already be closed
    }

    await sleep(450);
    await startExplorerSafely();

    const msg = 'Pomyślnie zrestartowano powłokę Windows (explorer.exe).';
    await addActionLog({
      module: 'rescue',
      action: 'Restart Explorer.exe',
      status: 'success',
      details: msg,
    }).catch(() => {});

    return {
      success: true,
      message: msg,
    };
  } catch (err) {
    await startExplorerSafely().catch(() => {});
    return {
      success: false,
      message: 'Wystąpił błąd podczas restartowania powłoki Explorer.',
      details: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function rebuildIconCache(): Promise<ActionResult> {
  const localAppData =
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const legacyCache = path.join(localAppData, 'IconCache.db');
  const explorerCacheDir = path.join(
    localAppData,
    'Microsoft',
    'Windows',
    'Explorer'
  );

  let deletedCount = 0;
  let skippedCount = 0;

  try {
    // 1. Stop Explorer so iconcache_*.db locks are released
    try {
      await execFileAsync('taskkill.exe', ['/f', '/im', 'explorer.exe'], {
        timeout: 4000,
        windowsHide: true,
      });
    } catch {
      // Ignore if already stopped
    }

    await sleep(600);

    // 2. Remove legacy %LOCALAPPDATA%\IconCache.db
    if (fs.existsSync(legacyCache)) {
      try {
        await execFileAsync('attrib.exe', ['-h', '-s', '-r', legacyCache], {
          timeout: 2000,
          windowsHide: true,
        }).catch(() => {});
        fs.rmSync(legacyCache, { force: true });
        deletedCount += 1;
      } catch {
        skippedCount += 1;
      }
    }

    // 3. Remove iconcache_*.db and thumbcache_*.db in Explorer cache folder
    if (fs.existsSync(explorerCacheDir)) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(explorerCacheDir);
      } catch {
        entries = [];
      }

      for (const file of entries) {
        if (!/^(iconcache|thumbcache).*\.db$/i.test(file)) continue;
        const fullPath = path.join(explorerCacheDir, file);
        try {
          fs.rmSync(fullPath, { force: true });
          deletedCount += 1;
        } catch {
          skippedCount += 1;
        }
      }
    }
  } finally {
    // Always restore Windows desktop shell
    await startExplorerSafely();
  }

  const message =
    deletedCount > 0
      ? `Odbudowano pamięć podręczną ikon: usunięto ${deletedCount} plików cache i zrestartowano Explorer.${
          skippedCount > 0 ? ` (${skippedCount} zablokowanych pominięto).` : ''
        }`
      : 'Zrestartowano Explorer (nie znaleziono lub pliki cache ikon były aktualnie zablokowane przez system).';

  await addActionLog({
    module: 'rescue',
    action: 'Odbudowa cache ikon',
    status: 'success',
    details: message,
  }).catch(() => {});

  return {
    success: true,
    message,
  };
}

async function collectDiskSummary(): Promise<DiagnosticDiskEntry[]> {
  // Reuse already-cached telemetry drives with zero PowerShell spawns when available
  const cached = getCachedDrives();
  if (cached.length > 0) {
    return cached.map((d) => ({
      letter: d.letter,
      label: d.label || 'Lokalny',
      fileSystem: d.fileSystem || '—',
      totalGb: Number((d.totalBytes / 1024 ** 3).toFixed(1)),
      freeGb: Number((d.freeBytes / 1024 ** 3).toFixed(1)),
      usedPercent: d.usedPercent,
    }));
  }

  try {
    const ps = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
@(Get-CimInstance -ClassName Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object {
  $tot = if ($_.Size) { [double]$_.Size } else { 0 }
  $free = if ($_.FreeSpace) { [double]$_.FreeSpace } else { 0 }
  [PSCustomObject]@{
    letter = $_.DeviceID
    label = if ($_.VolumeName) { $_.VolumeName } else { 'Lokalny' }
    fileSystem = if ($_.FileSystem) { $_.FileSystem } else { '—' }
    totalGb = [Math]::Round($tot / 1GB, 1)
    freeGb = [Math]::Round($free / 1GB, 1)
    usedPercent = if ($tot -gt 0) { [Math]::Round((($tot - $free) / $tot) * 100, 1) } else { 0 }
  }
}) | ConvertTo-Json -Compress
`;
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      { timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed) as
      | DiagnosticDiskEntry
      | DiagnosticDiskEntry[];
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function collectNetworkSummary(): DiagnosticNetworkEntry[] {
  const result: DiagnosticNetworkEntry[] = [];
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal) {
        result.push({
          name,
          ipv4: addr.address,
          mac: addr.mac,
          internal: addr.internal,
        });
      }
    }
  }
  return result;
}

export async function exportDiagnosticReport(
  window?: BrowserWindow | null
): Promise<ExportProfileResult> {
  const now = new Date();
  const dateStamp = now.toISOString().slice(0, 10);

  let defaultDir: string;
  try {
    defaultDir = app.getPath('desktop');
  } catch {
    defaultDir = os.homedir();
  }

  const saveOptions = {
    title: 'Zapisz raport diagnostyczny FPSMAX',
    defaultPath: path.join(defaultDir, `FPSMAX-Diagnostyka-${dateStamp}.md`),
    filters: [
      { name: 'Raport Markdown (*.md)', extensions: ['md'] },
      { name: 'Raport JSON (*.json)', extensions: ['json'] },
    ],
  };

  const dialogResult =
    window && !window.isDestroyed()
      ? await dialog.showSaveDialog(window, saveOptions)
      : await dialog.showSaveDialog(saveOptions);

  if (dialogResult.canceled || !dialogResult.filePath) {
    return {
      success: false,
      message: 'Anulowano zapisywanie raportu diagnostycznego.',
    };
  }

  const [isAdmin, biosInfo, disks, autoBoost, recentLogs] = await Promise.all([
    isRunningAsAdmin(),
    getBiosHardwareInfo(),
    collectDiskSummary(),
    getAutoBoostStatus(),
    getActionLogs().catch(() => []),
  ]);

  const cpus = os.cpus();
  const totalRamGb = Number((os.totalmem() / 1024 ** 3).toFixed(2));
  const freeRamGb = Number((os.freemem() / 1024 ** 3).toFixed(2));
  const networkAdapters = collectNetworkSummary();

  const reportData = {
    app: 'FPSMAX',
    generatedAt: now.toISOString(),
    system: {
      hostname: os.hostname(),
      username: os.userInfo().username,
      osVersion: typeof os.version === 'function' ? os.version() : os.release(),
      osRelease: os.release(),
      arch: os.arch(),
      isAdmin,
      uptimeHours: Number((os.uptime() / 3600).toFixed(2)),
      cpuModel: cpus[0]?.model?.trim() || 'Nieznany',
      cpuLogicalCores: cpus.length,
      ramTotalGb: totalRamGb,
      ramFreeGb: freeRamGb,
    },
    biosHardware: biosInfo,
    disks,
    networkAdapters,
    autoBoost: {
      watching: autoBoost.watching,
      activeGameName: autoBoost.activeGameName,
      timerResolutionMs: autoBoost.timerResolutionMs,
      lastEvent: autoBoost.lastEvent,
    },
    recentLogs: recentLogs.slice(0, 40),
  };

  const targetPath = dialogResult.filePath;
  const isJson = targetPath.toLowerCase().endsWith('.json');

  try {
    if (isJson) {
      await fsp.writeFile(targetPath, JSON.stringify(reportData, null, 2), 'utf-8');
    } else {
      const lines: string[] = [
        '# FPSMAX — Raport Diagnostyczny Systemu',
        '',
        `- **Wygenerowano:** ${now.toLocaleString('pl-PL')}`,
        `- **Komputer:** ${reportData.system.hostname} (${reportData.system.username})`,
        `- **System operacyjny:** ${reportData.system.osVersion} (${reportData.system.osRelease}, ${reportData.system.arch})`,
        `- **Uprawnienia administratora:** ${isAdmin ? 'Tak' : 'Nie'}`,
        `- **Czas pracy (Uptime):** ${reportData.system.uptimeHours} godz.`,
        '',
        '## Sprzęt i Pamięć',
        `- **Procesor:** ${reportData.system.cpuModel} (${reportData.system.cpuLogicalCores} wątków)`,
        `- **Pamięć RAM:** ${totalRamGb} GB łącznie (wolne: ${freeRamGb} GB)`,
        `- **Konfiguracja RAM:** ${biosInfo.ramModulesCount} kości, ${biosInfo.ramChannelMode} Channel, ${biosInfo.ramConfiguredSpeedMhz ?? '—'} MHz (XMP/EXPO: ${
          biosInfo.ramXmpLikelyEnabled === null
            ? 'Nieznany'
            : biosInfo.ramXmpLikelyEnabled
              ? 'Prawdopodobnie włączony'
              : 'Wyłączony / JEDEC'
        })`,
        '',
        '## Płyta główna, BIOS/UEFI i Anti-Cheat',
        `- **Płyta główna:** ${biosInfo.motherboardVendor} ${biosInfo.motherboardModel}`,
        `- **BIOS:** ${biosInfo.biosVendor} v${biosInfo.biosVersion} (${biosInfo.biosReleaseDate})`,
        `- **Secure Boot:** ${
          biosInfo.secureBootEnabled === null
            ? 'Nieznany'
            : biosInfo.secureBootEnabled
              ? 'Włączony'
              : 'Wyłączony'
        }`,
        `- **TPM:** ${biosInfo.tpmPresent ? `Obecny (${biosInfo.tpmVersion}, gotowy: ${biosInfo.tpmReady ? 'Tak' : 'Nie'})` : 'Brak'}`,
        `- **Wirtualizacja CPU:** ${
          biosInfo.virtualizationEnabled === null
            ? 'Nieznana'
            : biosInfo.virtualizationEnabled
              ? 'Włączona'
              : 'Wyłączona'
        }`,
        `- **VBS / HVCI:** ${biosInfo.vbsStatus} / ${
          biosInfo.hvciEnabled === null
            ? 'Nieznany'
            : biosInfo.hvciEnabled
              ? 'Aktywny'
              : 'Wyłączony'
        }`,
        `- **Gotowość Anti-Cheat:** ${biosInfo.antiCheatReady ? 'TAK' : 'WYMAGA UWAGI'}`,
        `- **GPU MSI Mode:** ${
          biosInfo.gpuMsiSupported === null || biosInfo.gpuMsiSupported === undefined
            ? 'Nieznany'
            : biosInfo.gpuMsiSupported
              ? 'Włączony'
              : 'Wyłączony'
        }`,
        `- **Typ urządzenia:** ${biosInfo.isLaptop ? 'Laptop / Mobilny' : 'Komputer stacjonarny (Desktop)'}`,
        ...biosInfo.antiCheatNotes.map((n) => `  - ${n}`),
        '',
        '## Sterowniki (GPU / Sieć / Audio)',
        ...(biosInfo.drivers.length > 0
          ? biosInfo.drivers.map(
              (d) => `- **[${d.category}]** ${d.name} — wersja \`${d.version}\` (${d.date})`
            )
          : ['- Brak danych o sterownikach']),
        '',
        '## Dyski logiczne',
        ...(disks.length > 0
          ? disks.map(
              (d) =>
                `- **${d.letter}** (${d.label}, ${d.fileSystem}): wolne ${d.freeGb} GB / ${d.totalGb} GB (${d.usedPercent}% zajęte)`
            )
          : ['- Brak danych o dyskach']),
        '',
        '## Interfejsy sieciowe (IPv4)',
        ...(networkAdapters.length > 0
          ? networkAdapters.map((n) => `- **${n.name}**: ${n.ipv4} (MAC: ${n.mac})`)
          : ['- Brak aktywnych interfejsów IPv4']),
        '',
        '## Auto-Game-Boost',
        `- **Watchdog aktywny:** ${autoBoost.watching ? 'Tak' : 'Nie'}`,
        `- **Aktywna gra:** ${autoBoost.activeGameName ?? 'Brak'}`,
        `- **Zegar jądra:** ${autoBoost.timerResolutionMs ? `${autoBoost.timerResolutionMs} ms` : 'Domyślny Windows'}`,
        `- **Ostatnie zdarzenie:** ${autoBoost.lastEvent ?? '—'}`,
        '',
        '## Ostatnie logi FPSMAX',
        ...(reportData.recentLogs.length > 0
          ? reportData.recentLogs.map(
              (l) =>
                `- \`${l.timestamp}\` [${l.module}/${l.status}] **${l.action}** — ${l.details}`
            )
          : ['- Brak zapisanych zdarzeń w bieżącej sesji']),
        '',
      ];
      await fsp.writeFile(targetPath, lines.join('\n'), 'utf-8');
    }

    const msg = `Zapisano raport diagnostyczny w: ${path.basename(targetPath)}.`;
    await addActionLog({
      module: 'rescue',
      action: 'Eksport raportu diagnostycznego',
      status: 'success',
      details: targetPath,
    }).catch(() => {});

    return {
      success: true,
      filePath: targetPath,
      message: msg,
    };
  } catch (err) {
    return {
      success: false,
      message: 'Nie udało się zapisać pliku raportu diagnostycznego.',
      details: err instanceof Error ? err.message : String(err),
    };
  }
}

const LEGACY_PANELS: Record<LegacyPanelId, { cpl: string; label: string }> = {
  network: { cpl: 'ncpa.cpl', label: 'Połączenia sieciowe' },
  power: { cpl: 'powercfg.cpl', label: 'Opcje zasilania' },
  sound: { cpl: 'mmsys.cpl', label: 'Dźwięk' },
  programs: { cpl: 'appwiz.cpl', label: 'Programy i funkcje' },
  system: { cpl: 'sysdm.cpl', label: 'Właściwości systemu' },
};

export async function resetWindowsUpdate(): Promise<ActionResult> {
  if (resetWuInFlight) return resetWuInFlight;
  resetWuInFlight = resetWindowsUpdateInternal().finally(() => {
    resetWuInFlight = null;
  });
  return resetWuInFlight;
}

async function resetWindowsUpdateInternal(): Promise<ActionResult> {
  const isAdmin = await isRunningAsAdmin();
  if (!isAdmin) {
    return {
      success: false,
      requiresAdmin: true,
      message:
        'Reset usługi Windows Update wymaga uprawnień administratora. Uruchom FPSMAX jako Administrator.',
    };
  }

  const stamp = new Date()
    .toISOString()
    .replace(/[-:T]/g, '')
    .slice(0, 14);
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const swDistPath = path.join(sysRoot, 'SoftwareDistribution');
  const catroot2Path = path.join(sysRoot, 'System32', 'catroot2');

  const services = ['wuauserv', 'cryptSvc', 'bits', 'msiserver'];
  const logLines: string[] = [];
  let renamedSwDist = false;
  let renamedCatroot2 = false;
  let renameErrors = 0;

  try {
    // 1. Stop Windows Update related services safely
    for (const svc of services) {
      const res = await runCommandRaw('net.exe', ['stop', svc], 20_000);
      if (res.exitCode === 0) {
        logLines.push(`Zatrzymano usługę ${svc}.`);
      } else {
        logLines.push(`Usługa ${svc} była już zatrzymana lub nie wymagała zatrzymania.`);
      }
    }

    await sleep(900);

    // 2. Rename SoftwareDistribution -> SoftwareDistribution.bak.<timestamp>
    if (fs.existsSync(swDistPath)) {
      const backupTarget = `${swDistPath}.bak.${stamp}`;
      try {
        fs.renameSync(swDistPath, backupTarget);
        renamedSwDist = true;
        logLines.push(`Przeniesiono SoftwareDistribution -> ${path.basename(backupTarget)}.`);
      } catch (err) {
        renameErrors += 1;
        logLines.push(
          `Nie udało się zmienić nazwy SoftwareDistribution (część plików w użyciu): ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    } else {
      logLines.push('Folder SoftwareDistribution nie istnieje (zostanie utworzony ponownie).');
    }

    // 3. Rename System32\catroot2 -> catroot2.bak.<timestamp>
    if (fs.existsSync(catroot2Path)) {
      const backupTarget = `${catroot2Path}.bak.${stamp}`;
      try {
        fs.renameSync(catroot2Path, backupTarget);
        renamedCatroot2 = true;
        logLines.push(`Przeniesiono catroot2 -> ${path.basename(backupTarget)}.`);
      } catch (err) {
        renameErrors += 1;
        logLines.push(
          `Nie udało się zmienić nazwy catroot2 (część plików w użyciu): ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    } else {
      logLines.push('Folder catroot2 nie istnieje (zostanie utworzony ponownie).');
    }
  } finally {
    // 4. Always restart all 4 services
    for (const svc of ['cryptSvc', 'bits', 'wuauserv', 'msiserver']) {
      const res = await runCommandRaw('net.exe', ['start', svc], 20_000);
      if (res.exitCode === 0) {
        logLines.push(`Uruchomiono usługę ${svc}.`);
      } else {
        logLines.push(`Usługa ${svc}: stan uruchomienia zweryfikowany.`);
      }
    }
  }

  const anyRenamed = renamedSwDist || renamedCatroot2;
  const success = anyRenamed || renameErrors === 0;
  const message =
    renamedSwDist && renamedCatroot2
      ? 'Zresetowano komponenty Windows Update (SoftwareDistribution i catroot2 przeniesiono do .bak, usługi uruchomione ponownie). Zalecany restart komputera.'
      : anyRenamed
        ? 'Częściowo zresetowano Windows Update (jeden z folderów był zablokowany przez system — usługi uruchomiono ponownie).'
        : 'Usługi Windows Update zostały zrestartowane, ale foldery cache pozostały zablokowane. Zrestartuj komputer i spróbuj ponownie.';

  const details = logLines.join('\n');
  await addActionLog({
    module: 'rescue',
    action: 'Reset Windows Update',
    status: success ? (renameErrors > 0 ? 'warning' : 'success') : 'error',
    details: message,
  }).catch(() => {});

  return {
    success,
    requiresReboot: anyRenamed ? true : undefined,
    message,
    details,
  };
}

export async function repairWinget(): Promise<ActionResult> {
  if (repairWingetInFlight) return repairWingetInFlight;
  repairWingetInFlight = repairWingetInternal().finally(() => {
    repairWingetInFlight = null;
  });
  return repairWingetInFlight;
}

async function repairWingetInternal(): Promise<ActionResult> {
  const logLines: string[] = [];
  let appInstallerRegistered = false;

  const registerAppInstaller = async (): Promise<boolean> => {
    const ps = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-AppxPackage -RegisterByFamilyName -MainPackage Microsoft.DesktopAppInstaller_8wekyb3d8bbwe
Write-Output 'APPINSTALLER_OK'
`;
    const regRes = await runCommandRaw(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      35_000
    );
    appInstallerRegistered = true;
    const out = [regRes.stdout, regRes.stderr].filter(Boolean).join('\n').trim();
    if (regRes.exitCode === 0) {
      logLines.push('Zarejestrowano ponownie pakiet Microsoft.DesktopAppInstaller (WinGet).');
      return true;
    }
    logLines.push(`Rejestracja AppInstaller zwróciła ostrzeżenie: ${out || `kod ${regRes.exitCode}`}`);
    return false;
  };

  // 1. Check whether winget is reachable
  const verRes = await runCommandRaw('winget.exe', ['--version'], 10_000);
  if (verRes.exitCode === 0 && verRes.stdout) {
    logLines.push(`Wykryto WinGet: ${verRes.stdout.split('\n')[0]}`);
  } else {
    logLines.push('WinGet nie odpowiada — próba ponownej rejestracji Microsoft.DesktopAppInstaller...');
    await registerAppInstaller();
  }

  // 2. Reset WinGet sources
  let resetRes = await runCommandRaw('winget.exe', ['source', 'reset', '--force'], 45_000);
  if (resetRes.exitCode !== 0 && !appInstallerRegistered) {
    logLines.push('Reset źródeł WinGet nie powiódł się — ponowna rejestracja AppInstaller i ponowienie...');
    await registerAppInstaller();
    resetRes = await runCommandRaw('winget.exe', ['source', 'reset', '--force'], 45_000);
  }
  if (resetRes.stdout) logLines.push(`source reset: ${resetRes.stdout.slice(-400)}`);
  if (resetRes.stderr && resetRes.exitCode !== 0) {
    logLines.push(`source reset stderr: ${resetRes.stderr.slice(-300)}`);
  }

  // 3. Update WinGet sources
  const updateRes = await runCommandRaw('winget.exe', ['source', 'update'], 60_000);
  if (updateRes.stdout) logLines.push(`source update: ${updateRes.stdout.slice(-400)}`);
  if (updateRes.stderr && updateRes.exitCode !== 0) {
    logLines.push(`source update stderr: ${updateRes.stderr.slice(-300)}`);
  }

  const timedOut = resetRes.timedOut || updateRes.timedOut;
  const success = !timedOut && resetRes.exitCode === 0 && updateRes.exitCode === 0;
  const message = timedOut
    ? 'Naprawa WinGet przekroczyła limit czasu. Sprawdź połączenie z internetem i spróbuj ponownie.'
    : success
      ? 'Naprawiono i odświeżono źródła pakietów WinGet (AppInstaller).'
      : 'Nie udało się w pełni naprawić WinGet. Zainstaluj lub zaktualizuj „Instalator aplikacji” ze sklepu Microsoft Store.';

  void import('./winget-manager')
    .then((m) => m.invalidateWingetCache?.())
    .catch(() => undefined);

  await addActionLog({
    module: 'rescue',
    action: 'Naprawa WinGet',
    status: success ? 'success' : 'warning',
    details: message,
  }).catch(() => {});

  return {
    success,
    message,
    details: logLines.join('\n').slice(-1500) || undefined,
  };
}

export async function openLegacyPanel(
  panel: LegacyPanelId
): Promise<ActionResult> {
  const entry = LEGACY_PANELS[panel];
  if (!entry) {
    return {
      success: false,
      message: `Nieznany identyfikator klasycznego panelu Windows: ${String(panel)}.`,
    };
  }

  const controlExe = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'control.exe'
  );

  try {
    const launchError = await new Promise<Error | null>((resolve) => {
      const child = spawn(controlExe, [entry.cpl], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      let settled = false;
      const done = (err: Error | null): void => {
        if (settled) return;
        settled = true;
        resolve(err);
      };
      child.once('error', (err) => done(err));
      setTimeout(() => {
        try {
          child.unref();
        } catch {
          // Ignore
        }
        done(null);
      }, 150);
    });

    if (launchError) {
      return {
        success: false,
        message: `Nie udało się otworzyć panelu ${entry.label} (${entry.cpl}).`,
        details: launchError.message,
      };
    }

    const message = `Otwarto klasyczny panel: ${entry.label} (${entry.cpl}).`;
    await addActionLog({
      module: 'rescue',
      action: `Klasyczny panel: ${entry.label}`,
      status: 'info',
      details: entry.cpl,
    }).catch(() => {});

    return {
      success: true,
      message,
    };
  } catch (err) {
    return {
      success: false,
      message: `Błąd podczas otwierania panelu ${entry.label}.`,
      details: err instanceof Error ? err.message : String(err),
    };
  }
}
