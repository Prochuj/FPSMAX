import { app, type BrowserWindow } from 'electron';
import { autoUpdater } from 'electron-updater';
import type { UpdateState } from '../../src/shared/types';
import { getAutoBoostStatus } from './game-booster';

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

// Only the installed build can replace itself: portable and dev runs have nothing to update
const supported = (): boolean => app.isPackaged && !process.env.PORTABLE_EXECUTABLE_FILE;

let state: UpdateState = { status: 'idle' };

export function getUpdateState(): UpdateState {
  return supported() ? state : { status: 'unsupported' };
}

export async function checkForUpdates(): Promise<UpdateState> {
  if (supported() && state.status !== 'checking' && state.status !== 'downloading' && state.status !== 'ready') {
    await autoUpdater.checkForUpdates().catch(() => undefined); // reported through the 'error' event
  }
  return getUpdateState();
}

export function installUpdate(): void {
  if (state.status === 'ready') autoUpdater.quitAndInstall(true, true);
}

export function initUpdater(getWindow: () => BrowserWindow | null): void {
  if (!supported()) return;

  const set = (next: UpdateState): void => {
    state = next;
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send('updates:changed', state);
  };

  // Quitting also happens on "run as administrator", where an installer would kill the new instance
  autoUpdater.autoInstallOnAppQuit = false;
  // Diffing needs versioned file names; ours is fixed so the website link never changes
  autoUpdater.disableDifferentialDownload = true;
  autoUpdater.logger = null;
  autoUpdater.on('checking-for-update', () => set({ status: 'checking' }));
  autoUpdater.on('update-not-available', () => set({ status: 'latest' }));
  autoUpdater.on('update-available', (i) => set({ status: 'downloading', version: i.version, percent: 0 }));
  autoUpdater.on('download-progress', (p) => {
    const percent = Math.round(p.percent);
    if (percent !== state.percent) set({ ...state, status: 'downloading', percent });
  });
  autoUpdater.on('update-downloaded', (i) => set({ status: 'ready', version: i.version }));
  autoUpdater.on('error', () => set({ status: 'error' }));

  const backgroundCheck = async (): Promise<void> => {
    // Never spend the player's bandwidth mid-game
    if ((await getAutoBoostStatus()).activeGamePid === null) await checkForUpdates();
  };
  setTimeout(() => void backgroundCheck(), 10_000);
  setInterval(() => void backgroundCheck(), CHECK_EVERY_MS);
}
