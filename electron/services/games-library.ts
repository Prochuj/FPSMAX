import { app, shell } from 'electron';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { GAME_PRESETS } from '../../src/shared/tweaks-catalog';
import type {
  ActionResult,
  CpuAffinityProfile,
  DetectedGame,
  GameLauncher,
  GameOptimizeOptions,
  GamePresetDefinition,
  ProcessPriorityLevel,
} from '../../src/shared/types';
import { isRunningAsAdmin } from './admin';
import { addActionLog, recordBackup } from './backup-manager';

const execFileAsync = promisify(execFile);

const PROTECTED_EXECUTABLES = new Set([
  'vgc.exe',
  'vgk.exe',
  'vgtray.exe',
  'easyanticheat.exe',
  'easyanticheat_eos.exe',
  'beservice.exe',
  'bedaisy.exe',
  'faceit.exe',
  'faceitclient.exe',
  'faceitservice.exe',
  'csrss.exe',
  'lsass.exe',
  'dwm.exe',
  'explorer.exe',
  'svchost.exe',
  'fpsmax.exe',
]);

const STEAM_IGNORED_APPIDS = new Set([
  '228980', // Steamworks Common Redistributables
  '1070560', // Steam Linux Runtime
  '1391110', // Steam Linux Runtime - Soldier
  '1628350', // Steam Linux Runtime - Sniper
  '1493710', // Proton Experimental
  '250820', // SteamVR
]);

const STEAM_IGNORED_NAME_RE =
  /^(steamworks common redistributables|proton\b|steam linux runtime|directx|vcredist)/i;

interface PersistedGameState {
  id: string;
  name: string;
  launcher: GameLauncher;
  installDir: string;
  appId?: string;
  exeName?: string;
  exePath?: string;
  priority: ProcessPriorityLevel;
  cpuAffinityProfile: CpuAffinityProfile;
  appliedLaunchOptions?: string;
  optimized: boolean;
  lastOptimizedAt?: string;
}

interface GameBackupRecord {
  gameId: string;
  name: string;
  launcher: GameLauncher;
  exeName?: string;
  exePath?: string;
  timestamp: string;
  previousAppCompatLayer: string | null;
  previousIfeoCpuPriority: number | null;
  qosRuleName: string | null;
  previousState: PersistedGameState | null;
}

interface RawDetectedGame {
  id: string;
  name: string;
  launcher: GameLauncher;
  installDir: string;
  appId?: string;
  exeName?: string;
  exePath?: string;
}

let cachedGames: DetectedGame[] = [];
let cachedSteamPath: string | null = null;
let scanGamesInFlight: Promise<DetectedGame[]> | null = null;

function getFpsmaxDataDir(): string {
  let base: string;
  try {
    base = path.join(app.getPath('appData'), 'FPSMAX');
  } catch {
    base = path.join(process.env.APPDATA || os.homedir(), 'FPSMAX');
  }
  if (!fs.existsSync(base)) {
    fs.mkdirSync(base, { recursive: true });
  }
  return base;
}

function getGameBackupsDir(): string {
  const dir = path.join(getFpsmaxDataDir(), 'game-backups');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function getGamesStatePath(): string {
  return path.join(getFpsmaxDataDir(), 'games-state.json');
}

function safeFileId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96);
}

function getBackupFilePath(gameId: string): string {
  return path.join(getGameBackupsDir(), `${safeFileId(gameId)}.json`);
}

function loadGamesState(): Record<string, PersistedGameState> {
  try {
    const filePath = getGamesStatePath();
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Record<
      string,
      PersistedGameState
    >;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveGamesState(state: Record<string, PersistedGameState>): void {
  try {
    fs.writeFileSync(getGamesStatePath(), JSON.stringify(state, null, 2), 'utf-8');
  } catch {
    // Non-fatal persistence failure
  }
}

async function runReg(args: string[], timeoutMs = 3000): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('reg.exe', args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return null;
  }
}

// Elevation checks delegate to cached isRunningAsAdmin() in ./admin

function parseRegValue(output: string | null, valueName: string): string | null {
  if (!output) return null;
  const escaped = valueName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\s*${escaped}\\s+REG_[A-Z_]+\\s+(.*)$`, 'im');
  const match = output.match(re);
  return match ? match[1].trim() : null;
}

function parseVdfField(content: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`"${escaped}"\\s+"([^"]*)"`, 'i');
  const match = content.match(re);
  return match ? match[1].replace(/\\\\/g, '\\') : null;
}

async function resolveSteamPath(): Promise<string | null> {
  if (cachedSteamPath && fs.existsSync(cachedSteamPath)) {
    return cachedSteamPath;
  }

  const hkcuOut = await runReg([
    'query',
    'HKCU\\Software\\Valve\\Steam',
    '/v',
    'SteamPath',
  ]);
  const hkcuPath = parseRegValue(hkcuOut, 'SteamPath');
  if (hkcuPath) {
    const normalized = path.normalize(hkcuPath);
    if (fs.existsSync(normalized)) {
      cachedSteamPath = normalized;
      return normalized;
    }
  }

  const hklmOut = await runReg([
    'query',
    'HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam',
    '/v',
    'InstallPath',
  ]);
  const hklmPath = parseRegValue(hklmOut, 'InstallPath');
  if (hklmPath) {
    const normalized = path.normalize(hklmPath);
    if (fs.existsSync(normalized)) {
      cachedSteamPath = normalized;
      return normalized;
    }
  }

  const fallbacks = [
    'C:\\Program Files (x86)\\Steam',
    'C:\\Program Files\\Steam',
    'D:\\Steam',
  ];
  for (const candidate of fallbacks) {
    if (fs.existsSync(path.join(candidate, 'steamapps'))) {
      cachedSteamPath = candidate;
      return candidate;
    }
  }

  return null;
}

async function scanSteamGames(): Promise<RawDetectedGame[]> {
  const steamPath = await resolveSteamPath();
  if (!steamPath) return [];

  const libraryRoots = new Set<string>();
  libraryRoots.add(path.normalize(steamPath));

  const vdfCandidates = [
    path.join(steamPath, 'steamapps', 'libraryfolders.vdf'),
    path.join(steamPath, 'config', 'libraryfolders.vdf'),
  ];

  for (const vdfPath of vdfCandidates) {
    try {
      const content = await fsp.readFile(vdfPath, 'utf-8');
      // Modern format: "path" "D:\\SteamLibrary"
      const pathMatches = content.matchAll(/"path"\s+"([^"]+)"/gi);
      for (const m of pathMatches) {
        const cleaned = path.normalize(m[1].replace(/\\\\/g, '\\'));
        if (cleaned) libraryRoots.add(cleaned);
      }
      // Legacy format: "1" "D:\\SteamLibrary"
      const legacyMatches = content.matchAll(/"\d+"\s+"([A-Za-z]:[^"]+)"/g);
      for (const m of legacyMatches) {
        const cleaned = path.normalize(m[1].replace(/\\\\/g, '\\'));
        if (cleaned) libraryRoots.add(cleaned);
      }
    } catch {
      // Ignore missing or unreadable VDF
    }
  }

  const found: RawDetectedGame[] = [];
  const seenAppIds = new Set<string>();

  for (const libRoot of libraryRoots) {
    const steamappsDir = path.join(libRoot, 'steamapps');
    let files: string[];
    try {
      files = await fsp.readdir(steamappsDir);
    } catch {
      continue;
    }

    const acfFiles = files.filter((file) => /^appmanifest_\d+\.acf$/i.test(file));
    await Promise.all(
      acfFiles.map(async (file) => {
        try {
          const acfContent = await fsp.readFile(path.join(steamappsDir, file), 'utf-8');
          const appId = parseVdfField(acfContent, 'appid');
          const name = parseVdfField(acfContent, 'name');
          const installdir = parseVdfField(acfContent, 'installdir');

          if (!appId || !name || !installdir) return;
          if (seenAppIds.has(appId) || STEAM_IGNORED_APPIDS.has(appId)) return;
          if (STEAM_IGNORED_NAME_RE.test(name.trim())) return;

          seenAppIds.add(appId);
          const fullInstallDir = path.join(steamappsDir, 'common', installdir);
          found.push({
            id: `steam-${appId}`,
            name: name.trim(),
            launcher: 'steam',
            installDir: fullInstallDir,
            appId,
          });
        } catch {
          // Ignore corrupt manifest
        }
      })
    );
  }

  return found;
}

async function scanEpicGames(): Promise<RawDetectedGame[]> {
  const programData = process.env.PROGRAMDATA || 'C:\\ProgramData';
  const manifestsDir = path.join(
    programData,
    'Epic',
    'EpicGamesLauncher',
    'Data',
    'Manifests'
  );

  let files: string[];
  try {
    files = await fsp.readdir(manifestsDir);
  } catch {
    return [];
  }

  const found: RawDetectedGame[] = [];
  const itemFiles = files.filter((file) => file.toLowerCase().endsWith('.item'));

  await Promise.all(
    itemFiles.map(async (file) => {
      try {
        const raw = JSON.parse(
          await fsp.readFile(path.join(manifestsDir, file), 'utf-8')
        ) as {
          DisplayName?: string;
          InstallLocation?: string;
          LaunchExecutable?: string;
          AppName?: string;
          CatalogItemId?: string;
          bIsIncompleteInstall?: boolean;
          AppCategories?: string[];
        };

        if (raw.bIsIncompleteInstall) return;
        if (!raw.DisplayName || !raw.InstallLocation) return;
        if (
          Array.isArray(raw.AppCategories) &&
          raw.AppCategories.length > 0 &&
          !raw.AppCategories.includes('games') &&
          (raw.AppCategories.includes('engines') || raw.AppCategories.includes('plugins'))
        ) {
          return;
        }

        const appId = raw.AppName || raw.CatalogItemId || file.replace(/\.item$/i, '');
        const installDir = path.normalize(raw.InstallLocation);
        const exePath = raw.LaunchExecutable
          ? path.normalize(path.join(installDir, raw.LaunchExecutable))
          : undefined;
        const exeName = raw.LaunchExecutable
          ? path.basename(raw.LaunchExecutable)
          : undefined;

        found.push({
          id: `epic-${safeFileId(appId)}`,
          name: raw.DisplayName.trim(),
          launcher: 'epic',
          installDir,
          appId,
          exeName,
          exePath,
        });
      } catch {
        // Ignore malformed manifest
      }
    })
  );

  return found;
}

async function scanGogGames(): Promise<RawDetectedGame[]> {
  const out = await runReg(
    ['query', 'HKLM\\SOFTWARE\\WOW6432Node\\GOG.com\\Games', '/s'],
    3500
  );
  if (!out) return [];

  const found: RawDetectedGame[] = [];
  const blocks = out.split(/\r?\n\r?\n/);

  for (const block of blocks) {
    const lines = block
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) continue;

    const header = lines[0];
    const subkeyMatch = header.match(/\\GOG\.com\\Games\\([^\\]+)$/i);
    if (!subkeyMatch) continue;

    const gameId = parseRegValue(block, 'gameID') || subkeyMatch[1];
    const gameName = parseRegValue(block, 'gameName');
    const gamePath = parseRegValue(block, 'path');
    const exe = parseRegValue(block, 'exe');
    const exeFile = parseRegValue(block, 'exeFile');

    if (!gameName || !gamePath) continue;

    const normalizedDir = path.normalize(gamePath);
    const exePath = exe
      ? path.normalize(exe)
      : exeFile
        ? path.join(normalizedDir, exeFile)
        : undefined;
    const exeName = exePath ? path.basename(exePath) : exeFile || undefined;

    found.push({
      id: `gog-${safeFileId(gameId)}`,
      name: gameName.trim(),
      launcher: 'gog',
      installDir: normalizedDir,
      appId: gameId,
      exeName,
      exePath,
    });
  }

  return found;
}

async function scanRiotGames(): Promise<RawDetectedGame[]> {
  const found: RawDetectedGame[] = [];
  const seenIds = new Set<string>();
  const programData = process.env.PROGRAMDATA || 'C:\\ProgramData';
  const riotDir = path.join(programData, 'Riot Games');

  const productDisplayNames: Record<string, { name: string; exeHint?: string }> = {
    valorant: { name: 'VALORANT', exeHint: 'ShooterGame\\Binaries\\Win64\\VALORANT-Win64-Shipping.exe' },
    league_of_legends: { name: 'League of Legends', exeHint: 'Game\\League of Legends.exe' },
    bacon: { name: 'Legends of Runeterra', exeHint: 'LoR.exe' },
    lion: { name: '2XKO' },
  };

  // 1. Metadata YAML files under C:\ProgramData\Riot Games\Metadata
  const metadataDir = path.join(riotDir, 'Metadata');
  if (fs.existsSync(metadataDir)) {
    try {
      const subdirs = fs.readdirSync(metadataDir, { withFileTypes: true });
      for (const entry of subdirs) {
        if (!entry.isDirectory()) continue;
        const folderPath = path.join(metadataDir, entry.name);
        let metaFiles: string[] = [];
        try {
          metaFiles = fs.readdirSync(folderPath);
        } catch {
          continue;
        }
        const yamlFile = metaFiles.find((f) => f.endsWith('.product_settings.yaml'));
        if (!yamlFile) continue;

        try {
          const yaml = fs.readFileSync(path.join(folderPath, yamlFile), 'utf-8');
          const installMatch = yaml.match(
            /product_install_full_path:\s*"?([^"\r\n]+)"?/i
          );
          if (!installMatch) continue;
          const installDir = path.normalize(installMatch[1].trim());
          if (!fs.existsSync(installDir)) continue;

          const productKey = entry.name.split('.')[0].toLowerCase();
          if (productKey === 'riot_client') continue;

          const meta = productDisplayNames[productKey];
          const displayName =
            meta?.name ||
            productKey
              .split('_')
              .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
              .join(' ');
          const id = `riot-${safeFileId(productKey)}`;
          if (seenIds.has(id)) continue;
          seenIds.add(id);

          const candidateExe = meta?.exeHint
            ? path.join(installDir, meta.exeHint)
            : undefined;
          const exePath =
            candidateExe && fs.existsSync(candidateExe) ? candidateExe : undefined;

          found.push({
            id,
            name: displayName,
            launcher: 'riot',
            installDir,
            appId: entry.name,
            exePath,
            exeName: exePath ? path.basename(exePath) : undefined,
          });
        } catch {
          // Ignore malformed yaml
        }
      }
    } catch {
      // Ignore inaccessible directory
    }
  }

  // 2. Fallback: HKCU Uninstall keys created by Riot Client
  const uninstallOut = await runReg(
    ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall', '/s'],
    3500
  );
  if (uninstallOut) {
    const blocks = uninstallOut.split(/\r?\n\r?\n/);
    for (const block of blocks) {
      const firstLine = block.split(/\r?\n/)[0]?.trim() || '';
      const match = firstLine.match(/\\Uninstall\\Riot Game ([^\\]+)$/i);
      if (!match) continue;
      const productRaw = match[1].trim();
      const productKey = productRaw.split('.')[0].toLowerCase();
      const id = `riot-${safeFileId(productKey)}`;
      if (seenIds.has(id)) continue;

      const displayName = parseRegValue(block, 'DisplayName');
      const installLocation = parseRegValue(block, 'InstallLocation');
      if (!displayName || !installLocation) continue;

      const normalizedDir = path.normalize(installLocation);
      seenIds.add(id);
      const meta = productDisplayNames[productKey];
      const candidateExe = meta?.exeHint
        ? path.join(normalizedDir, meta.exeHint)
        : undefined;
      const exePath =
        candidateExe && fs.existsSync(candidateExe) ? candidateExe : undefined;

      found.push({
        id,
        name: displayName.trim(),
        launcher: 'riot',
        installDir: normalizedDir,
        appId: productRaw,
        exePath,
        exeName: exePath ? path.basename(exePath) : undefined,
      });
    }
  }

  // 3. Validate RiotClientInstalls.json exists for Riot Client path if needed
  const installsJson = path.join(riotDir, 'RiotClientInstalls.json');
  if (found.length === 0 && fs.existsSync(installsJson)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(installsJson, 'utf-8')) as Record<
        string,
        unknown
      >;
      const assoc = parsed.associated_client;
      if (assoc && typeof assoc === 'object') {
        for (const installPath of Object.keys(assoc as Record<string, unknown>)) {
          const cleanDir = path.normalize(installPath);
          if (!fs.existsSync(cleanDir)) continue;
          const folderName = path.basename(cleanDir).toLowerCase();
          if (folderName.includes('valorant') && !seenIds.has('riot-valorant')) {
            seenIds.add('riot-valorant');
            found.push({
              id: 'riot-valorant',
              name: 'VALORANT',
              launcher: 'riot',
              installDir: cleanDir,
              appId: 'valorant.live',
            });
          } else if (
            folderName.includes('league') &&
            !seenIds.has('riot-league_of_legends')
          ) {
            seenIds.add('riot-league_of_legends');
            found.push({
              id: 'riot-league_of_legends',
              name: 'League of Legends',
              launcher: 'riot',
              installDir: cleanDir,
              appId: 'league_of_legends.live',
            });
          }
        }
      }
    } catch {
      // Ignore malformed JSON
    }
  }

  return found;
}

function matchPreset(game: RawDetectedGame): GamePresetDefinition | undefined {
  if (game.launcher === 'steam' && game.appId) {
    const byAppId = GAME_PRESETS.find((p) => p.steamAppId === game.appId);
    if (byAppId) return byAppId;
  }

  if (game.exeName) {
    const lowerExe = game.exeName.toLowerCase();
    const byExe = GAME_PRESETS.find((p) =>
      p.exeNames.some((e) => e.toLowerCase() === lowerExe)
    );
    if (byExe) return byExe;
  }

  const normalizedName = game.name.toLowerCase();
  for (const preset of GAME_PRESETS) {
    for (const kw of preset.matchKeywords) {
      const kwLower = kw.toLowerCase();
      if (kwLower.length <= 4) {
        const escaped = kwLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(normalizedName)) {
          return preset;
        }
      } else if (normalizedName.includes(kwLower)) {
        return preset;
      }
    }
  }

  return undefined;
}

function findGameExecutable(
  installDir: string,
  preset?: GamePresetDefinition
): { exeName?: string; exePath?: string } {
  if (!installDir || !fs.existsSync(installDir)) {
    return preset?.exeNames[0] ? { exeName: preset.exeNames[0] } : {};
  }

  const preferredExes = new Set(
    (preset?.exeNames ?? []).map((e) => e.toLowerCase())
  );

  const skipExeRe =
    /(unins|crash|report|redist|setup|install|update|launcher|easyanticheat|battleye|vc_redist|dxsetup|ue4prereq|helper|overlay)/i;

  const candidateSubdirs = [
    '',
    'Binaries\\Win64',
    'game\\bin\\win64',
    'bin\\x64',
    'bin',
    'x64',
    'Game',
    'ShooterGame\\Binaries\\Win64',
    'FortniteGame\\Binaries\\Win64',
    'TslGame\\Binaries\\Win64',
    'Marvel\\Binaries\\Win64',
  ];

  let bestFallback: { path: string; name: string; size: number } | null = null;

  const inspectDir = (dir: string): { exeName: string; exePath: string } | null => {
    if (!fs.existsSync(dir)) return null;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.exe')) continue;
      const lower = entry.name.toLowerCase();
      const fullPath = path.join(dir, entry.name);

      if (preferredExes.has(lower)) {
        return { exeName: entry.name, exePath: fullPath };
      }

      if (skipExeRe.test(lower)) continue;
      try {
        const stat = fs.statSync(fullPath);
        if (!bestFallback || stat.size > bestFallback.size) {
          bestFallback = { path: fullPath, name: entry.name, size: stat.size };
        }
      } catch {
        // Ignore stat error
      }
    }

    return null;
  };

  for (const rel of candidateSubdirs) {
    const target = rel ? path.join(installDir, rel) : installDir;
    const exact = inspectDir(target);
    if (exact) return exact;
  }

  // Shallow 1-level scan for Unreal Engine `<Sub>/Binaries/Win64`
  try {
    const topEntries = fs.readdirSync(installDir, { withFileTypes: true });
    for (const entry of topEntries) {
      if (!entry.isDirectory()) continue;
      const ueDir = path.join(installDir, entry.name, 'Binaries', 'Win64');
      const exact = inspectDir(ueDir);
      if (exact) return exact;
    }
  } catch {
    // Ignore
  }

  if (bestFallback !== null) {
    const fallback = bestFallback as { path: string; name: string; size: number };
    return { exeName: fallback.name, exePath: fallback.path };
  }

  return preset?.exeNames[0] ? { exeName: preset.exeNames[0] } : {};
}

export function getCachedGameExes(): Array<{ name: string; exeName: string }> {
  const result: Array<{ name: string; exeName: string }> = [];
  for (const game of cachedGames) {
    if (game.exeName) {
      result.push({ name: game.name, exeName: game.exeName });
    }
  }
  return result;
}

export async function scanInstalledGames(): Promise<DetectedGame[]> {
  if (scanGamesInFlight) {
    const res = await scanGamesInFlight;
    return res.map((g) => ({ ...g }));
  }

  scanGamesInFlight = scanInstalledGamesInternal().finally(() => {
    scanGamesInFlight = null;
  });

  const list = await scanGamesInFlight;
  return list.map((g) => ({ ...g }));
}

async function scanInstalledGamesInternal(): Promise<DetectedGame[]> {
  const [steamGames, epicGames, gogGames, riotGames] = await Promise.all([
    scanSteamGames(),
    scanEpicGames(),
    scanGogGames(),
    scanRiotGames(),
  ]);

  const combined = [...steamGames, ...epicGames, ...gogGames, ...riotGames];
  const savedState = loadGamesState();

  const deduped = new Map<string, DetectedGame>();

  for (const raw of combined) {
    const dedupeKey = `${raw.launcher}:${(raw.appId || raw.installDir || raw.name).toLowerCase()}`;
    if (deduped.has(dedupeKey)) continue;

    const preset = matchPreset(raw);
    const saved = savedState[raw.id];

    let exeName = raw.exeName || saved?.exeName;
    let exePath = raw.exePath || saved?.exePath;

    if (!exePath || !fs.existsSync(exePath)) {
      const located = findGameExecutable(raw.installDir, preset);
      exeName = located.exeName || exeName;
      exePath = located.exePath || exePath;
    }

    const backupExists = fs.existsSync(getBackupFilePath(raw.id));

    const detected: DetectedGame = {
      id: raw.id,
      name: raw.name,
      launcher: raw.launcher,
      installDir: raw.installDir,
      exeName,
      exePath,
      appId: raw.appId,
      hasPreset: Boolean(preset),
      presetSummary: preset?.fpsTip,
      recommendedLaunchOptions: preset?.recommendedLaunchOptions || undefined,
      appliedLaunchOptions: saved?.appliedLaunchOptions,
      priority: saved?.priority ?? preset?.recommendedPriority ?? 'normal',
      cpuAffinityProfile:
        saved?.cpuAffinityProfile ?? preset?.recommendedAffinity ?? 'default',
      optimized: Boolean(saved?.optimized),
      configBackupExists: backupExists,
      lastOptimizedAt: saved?.lastOptimizedAt,
    };

    deduped.set(dedupeKey, detected);
  }

  const list = Array.from(deduped.values()).sort((a, b) => {
    if (a.optimized !== b.optimized) return a.optimized ? -1 : 1;
    if (a.hasPreset !== b.hasPreset) return a.hasPreset ? -1 : 1;
    return a.name.localeCompare(b.name, 'pl');
  });

  cachedGames = list;
  return list;
}

async function readAppCompatLayer(exePath: string): Promise<string | null> {
  const out = await runReg([
    'query',
    'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\AppCompatFlags\\Layers',
    '/v',
    exePath,
  ]);
  return parseRegValue(out, exePath);
}

async function readIfeoCpuPriority(exeName: string): Promise<number | null> {
  const key = `HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\${exeName}\\PerfOptions`;
  const out = await runReg(['query', key, '/v', 'CpuPriorityClass']);
  const raw = parseRegValue(out, 'CpuPriorityClass');
  if (!raw) return null;
  const parsed = raw.startsWith('0x') ? parseInt(raw, 16) : parseInt(raw, 10);
  return Number.isNaN(parsed) ? null : parsed;
}

function priorityToIfeoValue(priority: ProcessPriorityLevel): number {
  switch (priority) {
    case 'high':
      return 3;
    case 'above_normal':
      return 6;
    default:
      return 2;
  }
}

async function runPowerShellQuick(script: string, timeoutMs = 5000): Promise<boolean> {
  try {
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: timeoutMs, windowsHide: true }
    );
    return true;
  } catch {
    return false;
  }
}

export async function optimizeGame(
  gameId: string,
  options?: GameOptimizeOptions
): Promise<ActionResult> {
  if (cachedGames.length === 0) {
    await scanInstalledGames();
  }
  const game = cachedGames.find((g) => g.id === gameId);
  if (!game) {
    return {
      success: false,
      message: `Nie znaleziono gry o identyfikatorze „${gameId}”. Odśwież bibliotekę gier.`,
    };
  }

  const exeName = game.exeName;
  const exePath = game.exePath;

  if (exeName && PROTECTED_EXECUTABLES.has(exeName.toLowerCase())) {
    return {
      success: false,
      message: `Plik ${exeName} znajduje się na liście chronionych procesów systemowych / Anti-Cheat.`,
    };
  }

  const priority: ProcessPriorityLevel = options?.priority ?? game.priority ?? 'high';
  const cpuAffinityProfile: CpuAffinityProfile =
    options?.cpuAffinityProfile ?? game.cpuAffinityProfile ?? 'default';
  const launchOptions =
    options?.applyLaunchOptions === false
      ? undefined
      : (options?.launchOptions ?? game.recommendedLaunchOptions ?? undefined)?.trim() ||
        undefined;

  const isAdmin = await isRunningAsAdmin();
  const backupPath = getBackupFilePath(game.id);
  const allState = loadGamesState();

  // Create original backup only once so restoring always returns to true pre-FPSMAX state
  if (!fs.existsSync(backupPath)) {
    const previousAppCompatLayer = exePath ? await readAppCompatLayer(exePath) : null;
    const previousIfeoCpuPriority = exeName
      ? await readIfeoCpuPriority(exeName)
      : null;

    const backup: GameBackupRecord = {
      gameId: game.id,
      name: game.name,
      launcher: game.launcher,
      exeName,
      exePath,
      timestamp: new Date().toISOString(),
      previousAppCompatLayer,
      previousIfeoCpuPriority,
      qosRuleName: null,
      previousState: allState[game.id] ?? null,
    };

    try {
      fs.writeFileSync(backupPath, JSON.stringify(backup, null, 2), 'utf-8');
      await recordBackup({
        type: 'game-config',
        targetId: game.id,
        label: `Konfiguracja gry: ${game.name}`,
        description: `Kopia flag kompatybilności, priorytetu IFEO i parametrów startowych dla ${game.name}.`,
        previousState: backup as unknown as Record<string, unknown>,
      }).catch(() => {});
    } catch {
      return {
        success: false,
        message: `Nie udało się zapisać kopii zapasowej konfiguracji gry ${game.name}.`,
      };
    }
  }

  const appliedSteps: string[] = [];
  const warnings: string[] = [];

  // 1. Disable Fullscreen Optimizations + High DPI Aware via HKCU (no admin required)
  if (exePath && fs.existsSync(exePath)) {
    const existing = (await readAppCompatLayer(exePath)) ?? '';
    const tokens = new Set(
      existing
        .split(/\s+/)
        .map((t) => t.trim())
        .filter(Boolean)
    );
    tokens.add('~');
    tokens.add('DISABLEDXMAXIMIZEDWINDOWEDMODE');
    tokens.add('HIGHDPIAWARE');
    const ordered = [
      '~',
      ...Array.from(tokens).filter((t) => t !== '~'),
    ].join(' ');

    const regRes = await runReg([
      'add',
      'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\AppCompatFlags\\Layers',
      '/v',
      exePath,
      '/t',
      'REG_SZ',
      '/d',
      ordered,
      '/f',
    ]);
    if (regRes !== null) {
      appliedSteps.push('Flagi FSO / High-DPI (HKCU)');
    }
  }

  // 2. Process priority via IFEO PerfOptions (requires Admin)
  if (exeName && priority !== 'normal') {
    if (isAdmin) {
      const ifeoKey = `HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\${exeName}\\PerfOptions`;
      const ifeoVal = priorityToIfeoValue(priority);
      const regRes = await runReg([
        'add',
        ifeoKey,
        '/v',
        'CpuPriorityClass',
        '/t',
        'REG_DWORD',
        '/d',
        String(ifeoVal),
        '/f',
      ]);
      if (regRes !== null) {
        appliedSteps.push(
          `Priorytet IFEO (${priority === 'high' ? 'Wysoki' : 'Powyżej normalnego'})`
        );
      } else {
        warnings.push('Nie udało się zapisać wpisu IFEO w rejestrze.');
      }
    } else {
      warnings.push(
        'Priorytet IFEO w rejestrze HKLM wymaga uprawnień administratora (profil zapisany dla Auto-Boost).'
      );
    }
  }

  // 3. Optional QoS DSCP 46 rule (requires Admin)
  if (options?.applyQoS && exeName) {
    if (isAdmin) {
      const qosName = `FPSMAX_${safeFileId(game.id)}`;
      const safeExe = exeName.replace(/'/g, "''");
      const ok = await runPowerShellQuick(
        `Remove-NetQosPolicy -Name '${qosName}' -Confirm:$false -ErrorAction SilentlyContinue; ` +
          `New-NetQosPolicy -Name '${qosName}' -AppPathNameMatchCondition '${safeExe}' -DSCPAction 46 -PolicyStore ActiveStore -ErrorAction Stop | Out-Null`
      );
      if (ok) {
        appliedSteps.push('Reguła QoS DSCP 46');
        try {
          const bkp = JSON.parse(
            fs.readFileSync(backupPath, 'utf-8')
          ) as GameBackupRecord;
          bkp.qosRuleName = qosName;
          fs.writeFileSync(backupPath, JSON.stringify(bkp, null, 2), 'utf-8');
        } catch {
          // Non-fatal
        }
      }
    } else {
      warnings.push('Reguła sieciowa QoS wymaga uprawnień administratora.');
    }
  }

  // 4. Launch options & affinity profile saved in FPSMAX state
  if (launchOptions) {
    appliedSteps.push('Parametry startowe');
  }
  if (cpuAffinityProfile !== 'default') {
    appliedSteps.push(`Profil rdzeni CPU (${cpuAffinityProfile})`);
  }

  const nowIso = new Date().toISOString();
  allState[game.id] = {
    id: game.id,
    name: game.name,
    launcher: game.launcher,
    installDir: game.installDir,
    appId: game.appId,
    exeName,
    exePath,
    priority,
    cpuAffinityProfile,
    appliedLaunchOptions: launchOptions,
    optimized: true,
    lastOptimizedAt: nowIso,
  };
  saveGamesState(allState);

  game.priority = priority;
  game.cpuAffinityProfile = cpuAffinityProfile;
  game.appliedLaunchOptions = launchOptions;
  game.optimized = true;
  game.configBackupExists = true;
  game.lastOptimizedAt = nowIso;

  const summary =
    appliedSteps.length > 0
      ? `Zoptymalizowano „${game.name}”: ${appliedSteps.join(', ')}. Kopia zapasowa została zapisana.`
      : `Zapisano profil optymalizacji dla „${game.name}”.`;

  await addActionLog({
    module: 'games',
    action: `Optymalizacja gry: ${game.name}`,
    status: warnings.length > 0 ? 'warning' : 'success',
    details: [summary, ...warnings].join(' '),
  }).catch(() => {});

  return {
    success: true,
    message: summary,
    requiresAdmin: !isAdmin && warnings.length > 0 ? true : undefined,
    details: warnings.length > 0 ? warnings.join('\n') : undefined,
  };
}

export function hasGameBackup(gameId: string): boolean {
  return fs.existsSync(getBackupFilePath(gameId));
}

export async function restoreGameConfig(gameId: string): Promise<ActionResult> {
  const backupPath = getBackupFilePath(gameId);
  if (!fs.existsSync(backupPath)) {
    return {
      success: false,
      message: 'Nie znaleziono zapisanej kopii zapasowej dla tej gry.',
    };
  }

  let backup: GameBackupRecord;
  try {
    backup = JSON.parse(fs.readFileSync(backupPath, 'utf-8')) as GameBackupRecord;
  } catch {
    return {
      success: false,
      message: 'Plik kopii zapasowej gry jest uszkodzony.',
    };
  }

  const isAdmin = await isRunningAsAdmin();
  if (!isAdmin) {
    const currentPriority = backup.exeName ? await readIfeoCpuPriority(backup.exeName) : null;
    if (backup.qosRuleName || currentPriority !== (backup.exeName ? backup.previousIfeoCpuPriority : null)) {
      return {
        success: false,
        requiresAdmin: true,
        message: `Przywrócenie gry „${backup.name}” wymaga uprawnień administratora.`,
      };
    }
  }

  const restoredSteps: string[] = [];

  // 1. Restore HKCU AppCompatFlags\Layers
  if (backup.exePath) {
    const layersKey =
      'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\AppCompatFlags\\Layers';
    if (backup.previousAppCompatLayer !== null) {
      await runReg([
        'add',
        layersKey,
        '/v',
        backup.exePath,
        '/t',
        'REG_SZ',
        '/d',
        backup.previousAppCompatLayer,
        '/f',
      ]);
    } else {
      await runReg(['delete', layersKey, '/v', backup.exePath, '/f']);
    }
    restoredSteps.push('flagi FSO/DPI');
  }

  // 2. Restore HKLM IFEO PerfOptions
  if (backup.exeName && isAdmin) {
    const ifeoKey = `HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\${backup.exeName}\\PerfOptions`;
    if (backup.previousIfeoCpuPriority !== null) {
      await runReg([
        'add',
        ifeoKey,
        '/v',
        'CpuPriorityClass',
        '/t',
        'REG_DWORD',
        '/d',
        String(backup.previousIfeoCpuPriority),
        '/f',
      ]);
    } else {
      await runReg(['delete', ifeoKey, '/v', 'CpuPriorityClass', '/f']);
    }
    restoredSteps.push('priorytet IFEO');
  }

  // 3. Remove QoS rule if created
  if (backup.qosRuleName && isAdmin) {
    const safeName = backup.qosRuleName.replace(/'/g, "''");
    await runPowerShellQuick(
      `Remove-NetQosPolicy -Name '${safeName}' -Confirm:$false -ErrorAction SilentlyContinue`
    );
    restoredSteps.push('regułę QoS');
  }

  // 4. Clean up persisted state and backup file
  const allState = loadGamesState();
  if (backup.previousState) {
    allState[gameId] = backup.previousState;
  } else {
    delete allState[gameId];
  }
  saveGamesState(allState);

  try {
    fs.unlinkSync(backupPath);
  } catch {
    // Non-fatal
  }

  const cached = cachedGames.find((g) => g.id === gameId);
  if (cached) {
    cached.optimized = false;
    cached.configBackupExists = false;
    cached.appliedLaunchOptions = undefined;
    cached.lastOptimizedAt = undefined;
  }

  const msg = `Przywrócono domyślną konfigurację gry „${backup.name}”${
    restoredSteps.length > 0 ? ` (${restoredSteps.join(', ')})` : ''
  }.`;

  await addActionLog({
    module: 'games',
    action: `Przywrócenie konfiguracji: ${backup.name}`,
    status: 'success',
    details: msg,
  }).catch(() => {});

  return {
    success: true,
    message: msg,
  };
}

function splitLaunchArgs(raw?: string): string[] {
  if (!raw || !raw.trim()) return [];
  const matches = raw.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  return matches.map((token) => token.replace(/^"(.*)"$/, '$1'));
}

export async function launchGame(gameId: string): Promise<ActionResult> {
  if (cachedGames.length === 0) {
    await scanInstalledGames();
  }
  const game = cachedGames.find((g) => g.id === gameId);
  if (!game) {
    return {
      success: false,
      message: `Nie znaleziono gry o identyfikatorze „${gameId}”.`,
    };
  }

  try {
    // 1. Steam launch
    if (game.launcher === 'steam' && game.appId) {
      const args = splitLaunchArgs(game.appliedLaunchOptions);
      if (args.length > 0) {
        const steamPath = await resolveSteamPath();
        const steamExe = steamPath ? path.join(steamPath, 'steam.exe') : null;
        if (steamExe && fs.existsSync(steamExe)) {
          const child = spawn(steamExe, ['-applaunch', game.appId, ...args], {
            detached: true,
            stdio: 'ignore',
            windowsHide: false,
          });
          child.unref();
          return {
            success: true,
            message: `Uruchomiono „${game.name}” przez Steam z parametrami startowymi.`,
          };
        }
      }
      await shell.openExternal(`steam://rungameid/${game.appId}`);
      return {
        success: true,
        message: `Uruchomiono „${game.name}” przez klienta Steam.`,
      };
    }

    // 2. Epic Games launch
    if (game.launcher === 'epic' && game.appId) {
      try {
        await shell.openExternal(
          `com.epicgames.launcher://apps/${encodeURIComponent(game.appId)}?action=launch&silent=true`
        );
        return {
          success: true,
          message: `Uruchomiono „${game.name}” przez Epic Games Launcher.`,
        };
      } catch {
        // Fall through to direct executable launch
      }
    }

    // 3. Direct executable launch
    if (game.exePath && fs.existsSync(game.exePath)) {
      const args = splitLaunchArgs(game.appliedLaunchOptions);
      const child = spawn(game.exePath, args, {
        cwd: path.dirname(game.exePath),
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
      return {
        success: true,
        message: `Uruchomiono „${game.name}” (${game.exeName ?? path.basename(game.exePath)}).`,
      };
    }

    // 4. Fallback: open install folder if executable wasn't resolved
    if (game.installDir && fs.existsSync(game.installDir)) {
      await shell.openPath(game.installDir);
      return {
        success: true,
        message: `Nie wykryto pliku .exe — otwarto folder instalacji gry „${game.name}”.`,
      };
    }

    return {
      success: false,
      message: `Nie można uruchomić „${game.name}” — brak pliku wykonywalnego w katalogu instalacji.`,
    };
  } catch (err) {
    return {
      success: false,
      message: `Błąd podczas uruchamiania „${game.name}”.`,
      details: err instanceof Error ? err.message : String(err),
    };
  }
}
