import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { FpsmaxApi } from '../shared/types';

const EVENTS: Record<string, string> = {
  onMaximizeChange: 'window:maximize-changed',
  onVisibilityChange: 'window:visibility-changed',
  onUpdateStateChange: 'updates:changed',
  onFpsStatusChange: 'fps:status',
  onFpsTestsChange: 'fps:tests',
  onOverlayConfigChange: 'overlay:config-changed',
};

function subscribe<T>(event: string, cb: (payload: T) => void): () => void {
  let active = true;
  const stop = listen<T>(event, (e) => {
    if (active) cb(e.payload);
  });
  return () => {
    active = false;
    void stop.then((off) => off());
  };
}

/** Every other name in FpsmaxApi is a command answered by src-tauri/src/api.rs. */
export const bridge = new Proxy({} as FpsmaxApi, {
  get(target, name) {
    if (typeof name !== 'string' || name === 'then') return undefined;
    const known = target as unknown as Record<string, unknown>;
    known[name] ??= EVENTS[name]
      ? (cb: (payload: unknown) => void) => subscribe(EVENTS[name], cb)
      : (...args: unknown[]) => invoke('call', { method: name, args });
    return known[name];
  },
});
