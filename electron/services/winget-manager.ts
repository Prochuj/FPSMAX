import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WINGET_APPS_CATALOG } from '../../src/shared/tweaks-catalog';
import type {
  WingetActionResult,
  WingetAppStatus,
  WingetStatusResponse,
} from '../../src/shared/types';
import { addActionLog } from './backup-manager';

const execFileAsync = promisify(execFile);

const WINGET_STATUS_TTL_MS = 45_000;
const WINGET_AVAIL_TTL_MS = 60_000;
let wingetStatusCache: { data: WingetStatusResponse; at: number } | null = null;
let wingetStatusInFlight: Promise<WingetStatusResponse> | null = null;
let wingetAvailCache: { ok: boolean; at: number } | null = null;

export function invalidateWingetCache(): void {
  wingetStatusCache = null;
  wingetAvailCache = null;
}

const WINGET_ID_TOKEN_REGEXES = new Map<string, RegExp>(
  WINGET_APPS_CATALOG.map((item) => {
    const escaped = item.id.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return [item.id, new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`, 'i')];
  })
);

interface WingetExecResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

function stripAnsiAndSpinners(raw: string): string {
  // Remove ANSI escape sequences
  const noAnsi = raw.replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, '');
  // Normalize CR progress lines (keep the final text after \r on each line)
  return noAnsi
    .split(/\r?\n/)
    .map((line) => {
      const parts = line.split('\r');
      return parts[parts.length - 1] ?? '';
    })
    .filter((line) => {
      const t = line.trim();
      if (!t) return false;
      // Drop pure spinner or progress bar lines
      if (/^[-\\|/]+$/.test(t)) return false;
      if (/^[█▒░▓\s\d.%KMGB/]+$/i.test(t) && /[█▒░▓]/.test(t)) return false;
      return true;
    })
    .join('\n');
}

async function runWinget(args: string[], timeoutMs = 15000): Promise<WingetExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync('winget.exe', args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 6 * 1024 * 1024,
      encoding: 'utf8',
    });
    return {
      ok: true,
      code: 0,
      stdout: stripAnsiAndSpinners(stdout ?? ''),
      stderr: stripAnsiAndSpinners(stderr ?? ''),
    };
  } catch (err: unknown) {
    const e = err as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const numericCode = typeof e.code === 'number' ? e.code : -1;
    return {
      ok: false,
      code: numericCode,
      stdout: stripAnsiAndSpinners(e.stdout ?? ''),
      stderr: stripAnsiAndSpinners(e.stderr ?? e.message ?? ''),
    };
  }
}

interface ParsedWingetRow {
  name: string;
  id: string;
  version?: string;
  available?: string;
  rawLine: string;
}

function parseWingetTableRows(output: string): ParsedWingetRow[] {
  const lines = output.split(/\r?\n/);
  const sepIdx = lines.findIndex((l) => /^-{10,}\s*$/.test(l.trim()));
  if (sepIdx < 0) return [];

  const rows: ParsedWingetRow[] = [];
  for (let i = sepIdx + 1; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    // Skip summary/footer lines (EN / PL)
    if (
      /^\d+\s+(upgrade|uaktualnie|aktualizacj|package|pakiet)/i.test(trimmed) ||
      /explicitly targeting|wymagają jawnego|nie można określić|cannot be determined|source|źródło/i.test(
        trimmed
      )
    ) {
      continue;
    }

    const cols = trimmed.split(/\s{2,}/);
    if (cols.length < 2) continue;

    // Identify the ID column (usually col[1], or fallback to token containing a dot or ARP/MSIX prefix)
    let idColIdx = 1;
    if (
      !cols[1].includes('.') &&
      !/^(ARP|MSIX)\\/i.test(cols[1]) &&
      cols.length >= 3 &&
      (cols[2].includes('.') || /^(ARP|MSIX)\\/i.test(cols[2]))
    ) {
      idColIdx = 2;
    }

    const name = cols.slice(0, idColIdx).join(' ').trim();
    const id = (cols[idColIdx] ?? '').trim();
    if (!id) continue;

    const version = cols[idColIdx + 1]?.trim();
    const maybeAvailable = cols[idColIdx + 2]?.trim();
    // Distinguish Available version from Source ('winget' / 'msstore')
    const available =
      maybeAvailable && !/^(winget|msstore)$/i.test(maybeAvailable)
        ? maybeAvailable
        : undefined;

    rows.push({
      name,
      id,
      version: version && !/^(winget|msstore)$/i.test(version) ? version : undefined,
      available,
      rawLine: trimmed,
    });
  }

  return rows;
}

const WINGET_NAME_FALLBACK_PATTERNS: Record<string, RegExp> = {
  'Valve.Steam': /^steam$/i,
  'Discord.Discord': /^discord$/i,
  'EpicGames.EpicGamesLauncher': /^epic games launcher/i,
  'OBSProject.OBSStudio': /^obs studio/i,
  'Spotify.Spotify': /^spotify/i,
  'Guru3D.Afterburner': /^msi afterburner/i,
  'REALiX.HWiNFO': /^hwinfo/i,
  'TechPowerUp.GPU-Z': /^(techpowerup )?gpu-z/i,
  'CPUID.CPU-Z': /^(cpuid )?cpu-z/i,
  '7zip.7zip': /^7-zip/i,
  'VideoLAN.VLC': /^vlc media player/i,
  'ShareX.ShareX': /^sharex/i,
  'Notepad++.Notepad++': /^notepad\+\+/i,
  'Microsoft.PowerToys': /^(microsoft )?powertoys/i,
  'Brave.Brave': /^brave(\s+browser)?$/i,
  'Mozilla.Firefox': /^mozilla firefox/i,
  'Google.Chrome': /^google chrome/i,
  'Microsoft.VCRedist.2015+.x64': /^microsoft visual c\+\+ 2015-2022 redistributable \(x64\)/i,
  'Microsoft.DotNet.DesktopRuntime.8': /^microsoft windows desktop runtime - 8\./i,
};

function matchesCatalogItem(
  row: ParsedWingetRow,
  catalogId: string,
  catalogName: string
): boolean {
  const r = row.id.toLowerCase();
  const c = catalogId.toLowerCase();
  if (r === c) return true;
  // WinGet truncates long IDs with trailing '…' (U+2026) or '...'
  if (r.endsWith('…')) {
    const prefix = r.slice(0, -1);
    if (prefix.length >= 8 && c.startsWith(prefix)) return true;
  }
  if (r.endsWith('...')) {
    const prefix = r.slice(0, -3);
    if (prefix.length >= 8 && c.startsWith(prefix)) return true;
  }
  // Fallback exact token match inside the raw line (precompiled regex)
  const tokenRe = WINGET_ID_TOKEN_REGEXES.get(catalogId);
  if (tokenRe && tokenRe.test(row.rawLine)) {
    return true;
  }
  // Fallback for native ARP/MSIX entries (e.g. Discord, Brave installed outside WinGet)
  const pattern = WINGET_NAME_FALLBACK_PATTERNS[catalogId];
  if (pattern && pattern.test(row.name)) {
    return true;
  }
  return row.name.toLowerCase() === catalogName.toLowerCase();
}

async function isWingetAvailableCached(): Promise<boolean> {
  if (wingetAvailCache && Date.now() - wingetAvailCache.at < WINGET_AVAIL_TTL_MS) {
    return wingetAvailCache.ok;
  }
  const versionCheck = await runWinget(['--version'], 6000);
  const ok = Boolean(versionCheck.ok && versionCheck.stdout);
  wingetAvailCache = { ok, at: Date.now() };
  return ok;
}

export async function getWingetStatus(): Promise<WingetStatusResponse> {
  if (wingetStatusCache && Date.now() - wingetStatusCache.at < WINGET_STATUS_TTL_MS) {
    return {
      ...wingetStatusCache.data,
      apps: wingetStatusCache.data.apps.map((a) => ({ ...a })),
    };
  }
  if (wingetStatusInFlight) {
    const res = await wingetStatusInFlight;
    return {
      ...res,
      apps: res.apps.map((a) => ({ ...a })),
    };
  }

  wingetStatusInFlight = fetchWingetStatusInternal().finally(() => {
    wingetStatusInFlight = null;
  });

  const result = await wingetStatusInFlight;
  return {
    ...result,
    apps: result.apps.map((a) => ({ ...a })),
  };
}

async function fetchWingetStatusInternal(): Promise<WingetStatusResponse> {
  const checkedAt = new Date().toISOString();
  const available = await isWingetAvailableCached();

  if (!available) {
    return {
      wingetAvailable: false,
      apps: WINGET_APPS_CATALOG.map((item) => ({
        ...item,
        installed: false,
        hasUpdate: false,
      })),
      outdatedCount: 0,
      checkedAt,
      error:
        'Menedżer pakietów WinGet nie jest dostępny. Użyj narzędzia „Napraw WinGet” w zakładce Bezpieczeństwo → Ratunek.',
    };
  }

  // Run sequentially to avoid WinGet SQLite source lock contention
  const listRes = await runWinget(
    ['list', '--accept-source-agreements', '--disable-interactivity'],
    15000
  );
  const upgradeRes = await runWinget(
    ['upgrade', '--accept-source-agreements', '--disable-interactivity'],
    15000
  );

  const installedRows = parseWingetTableRows(listRes.stdout);
  const upgradeRows = parseWingetTableRows(upgradeRes.stdout);

  const apps: WingetAppStatus[] = WINGET_APPS_CATALOG.map((item) => {
    const inst = installedRows.find((r) => matchesCatalogItem(r, item.id, item.name));
    const upg = upgradeRows.find((r) => matchesCatalogItem(r, item.id, item.name));

    const installed = Boolean(inst || upg);
    const installedVersion = inst?.version ?? upg?.version;
    const availableVersion = upg?.available ?? inst?.available;
    const hasUpdate = Boolean(
      upg ||
        (availableVersion &&
          installedVersion &&
          availableVersion !== installedVersion &&
          availableVersion !== 'Unknown')
    );

    return {
      ...item,
      installed,
      installedVersion,
      availableVersion: hasUpdate ? availableVersion : undefined,
      hasUpdate,
    };
  });

  const catalogOutdated = apps.filter((a) => a.hasUpdate).length;
  const totalOutdated = Math.max(catalogOutdated, upgradeRows.length);

  const response: WingetStatusResponse = {
    wingetAvailable: true,
    apps,
    outdatedCount: totalOutdated,
    checkedAt,
  };
  wingetStatusCache = { data: response, at: Date.now() };
  return response;
}

export async function installWingetApps(ids: string[]): Promise<WingetActionResult> {
  if (!Array.isArray(ids) || ids.length === 0) {
    return {
      success: false,
      message: 'Nie wybrano żadnych aplikacji do instalacji.',
    };
  }

  // Strict allowlist against WINGET_APPS_CATALOG — zero shell injection possible
  const allowedById = new Map(WINGET_APPS_CATALOG.map((item) => [item.id, item]));
  const targets = ids
    .map((id) => allowedById.get(id))
    .filter((item): item is (typeof WINGET_APPS_CATALOG)[number] => Boolean(item));

  if (targets.length === 0) {
    return {
      success: false,
      message: 'Wybrane identyfikatory aplikacji nie znajdują się w katalogu FPSMAX.',
    };
  }

  const available = await isWingetAvailableCached();
  if (!available) {
    return {
      success: false,
      message:
        'Menedżer WinGet nie jest zainstalowany lub wymaga naprawy (Bezpieczeństwo → Ratunek → Napraw WinGet).',
    };
  }

  let installedCount = 0;
  let failedCount = 0;
  const outputLines: string[] = [];

  for (const app of targets) {
    const res = await runWinget(
      [
        'install',
        '--id',
        app.id,
        '--exact',
        '--silent',
        '--accept-package-agreements',
        '--accept-source-agreements',
        '--disable-interactivity',
      ],
      120000
    );

    const combined = `${res.stdout}\n${res.stderr}`.trim();
    const alreadyInstalled =
      /already installed|już zainstalowan|no applicable upgrade|brak dostępnych uaktualnień/i.test(
        combined
      );

    if (res.ok || alreadyInstalled) {
      installedCount += 1;
      outputLines.push(
        `[OK] ${app.name} (${app.id})${alreadyInstalled && !res.ok ? ' — już zainstalowano' : ''}`
      );
    } else {
      failedCount += 1;
      const lastLine = combined.split(/\r?\n/).pop() || 'nieznany błąd';
      outputLines.push(`[BŁĄD] ${app.name} (${app.id}): ${lastLine}`);
    }
  }

  wingetStatusCache = null;

  const message =
    installedCount > 0
      ? `Zainstalowano ${installedCount} z ${targets.length} aplikacji przez WinGet${failedCount > 0 ? ` (błędy: ${failedCount})` : ''}.`
      : `Nie udało się zainstalować wybranych aplikacji (${failedCount} błędów).`;

  await addActionLog({
    module: 'disk',
    action: 'Instalacja aplikacji (WinGet)',
    status: installedCount > 0 ? (failedCount > 0 ? 'warning' : 'success') : 'error',
    details: `${message} [${targets.map((t) => t.id).join(', ')}]`,
  }).catch(() => {});

  return {
    success: installedCount > 0,
    message,
    installedCount,
    output: outputLines.join('\n'),
  };
}

export async function upgradeAllWingetApps(): Promise<WingetActionResult> {
  const available = await isWingetAvailableCached();
  if (!available) {
    return {
      success: false,
      message:
        'Menedżer WinGet nie jest dostępny. Użyj opcji „Napraw WinGet” w zakładce Bezpieczeństwo → Ratunek.',
    };
  }

  const res = await runWinget(
    [
      'upgrade',
      '--all',
      '--silent',
      '--accept-package-agreements',
      '--accept-source-agreements',
      '--disable-interactivity',
    ],
    120000
  );

  const combined = `${res.stdout}\n${res.stderr}`.trim();
  const nothingToUpdate =
    /no applicable update|no installed package found|nie znaleziono dostępnych uaktualnień|wszystkie pakiety są aktualne/i.test(
      combined
    );

  const successMatches = combined.match(/successfully installed|pomyślnie zainstalowano/gi);
  const updatedCount = successMatches ? successMatches.length : 0;

  let message: string;
  let success = res.ok || updatedCount > 0 || nothingToUpdate;

  if (nothingToUpdate) {
    message = 'Wszystkie programy obsługiwane przez WinGet są już aktualne.';
    success = true;
  } else if (updatedCount > 0) {
    message = `Zaktualizowano ${updatedCount} programów za pomocą WinGet.`;
  } else if (res.ok) {
    message = 'Zakończono zbiorczą aktualizację aplikacji WinGet.';
  } else {
    message =
      'Część aktualizacji WinGet nie mogła zostać ukończona automatycznie (niektóre programy wymagają zamknięcia lub uprawnień administratora).';
  }

  wingetStatusCache = null;

  await addActionLog({
    module: 'disk',
    action: 'Zbiorcza aktualizacja aplikacji (WinGet)',
    status: success ? 'success' : 'warning',
    details: message,
  }).catch(() => {});

  return {
    success,
    message,
    updatedCount,
    output: combined.slice(-4000),
  };
}
