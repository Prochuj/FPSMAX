import { useSyncExternalStore } from 'react';
import type { SystemTelemetry } from '../shared/types';

export interface TelemetryHistory {
  cpu: number[];
  ram: number[];
  gpu: number[];
  ping: number[];
}

export interface TelemetrySnapshot {
  telemetry: SystemTelemetry | null;
  history: TelemetryHistory;
}

const MAX_HISTORY = 120; // five minutes
const POLL_INTERVAL_MS = 2500;
const STALE_MS = 1500;

function appendMetric(prev: number[], nextValue: number): number[] {
  const safeVal = Number.isFinite(nextValue) ? nextValue : 0;
  if (prev.length < MAX_HISTORY) {
    return [...prev, safeVal];
  }
  const next = prev.slice(prev.length - MAX_HISTORY + 1);
  next.push(safeVal);
  return next;
}

let snapshot: TelemetrySnapshot = {
  telemetry: null,
  history: {
    cpu: [],
    ram: [],
    gpu: [],
    ping: [],
  },
};

const subscribers = new Set<() => void>();
const boostListeners = new Set<(active: boolean) => void>();

let pollTimer: number | null = null;
let inFlight = false;
let lastFetchedAt = 0;
let lastBoostActive: boolean | null = null;
let visibilityAttached = false;
let windowVisible = true;
let unsubWindowVisibility: (() => void) | null = null;

function isUiVisible(): boolean {
  return windowVisible && (typeof document === 'undefined' || !document.hidden);
}

function emit() {
  subscribers.forEach((listener) => listener());
}

async function fetchNow(): Promise<void> {
  if (inFlight || typeof window === 'undefined' || !window.fpsmax?.getTelemetry) {
    return;
  }
  inFlight = true;
  try {
    const data = await window.fpsmax.getTelemetry();
    if (!data) return;

    const primaryGpu = data.gpus?.[0];
    const gpuSample =
      primaryGpu?.utilizationPercent ?? primaryGpu?.temperatureC ?? 0;

    snapshot = {
      telemetry: data,
      history: {
        cpu: appendMetric(snapshot.history.cpu, data.cpuPercent),
        ram: appendMetric(snapshot.history.ram, data.ramPercent),
        gpu: appendMetric(snapshot.history.gpu, gpuSample),
        ping: appendMetric(snapshot.history.ping, data.pingMs ?? 0),
      },
    };
    lastFetchedAt = Date.now();

    if (lastBoostActive !== data.isBoostActive) {
      lastBoostActive = data.isBoostActive;
      boostListeners.forEach((cb) => cb(data.isBoostActive));
    }

    emit();
  } catch {
    // ignore transient telemetry poll errors
  } finally {
    inFlight = false;
  }
}

function stopPolling() {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startPolling(forceFetch = false) {
  if (!isUiVisible() || subscribers.size === 0) {
    return;
  }
  if (forceFetch || !snapshot.telemetry || Date.now() - lastFetchedAt >= STALE_MS) {
    void fetchNow();
  }
  if (pollTimer === null) {
    pollTimer = window.setInterval(() => {
      if (isUiVisible() && subscribers.size > 0) {
        void fetchNow();
      }
    }, POLL_INTERVAL_MS);
  }
}

function handleVisibilityChange() {
  if (!isUiVisible()) {
    stopPolling();
  } else if (subscribers.size > 0) {
    startPolling(true);
  }
}

export function subscribeTelemetry(listener: () => void): () => void {
  subscribers.add(listener);
  if (subscribers.size === 1 && typeof document !== 'undefined') {
    if (!visibilityAttached) {
      document.addEventListener('visibilitychange', handleVisibilityChange);
      unsubWindowVisibility =
        window.fpsmax?.onVisibilityChange?.((visible) => {
          windowVisible = Boolean(visible);
          handleVisibilityChange();
        }) ?? null;
      visibilityAttached = true;
    }
    startPolling(false);
  }

  return () => {
    subscribers.delete(listener);
    if (subscribers.size === 0) {
      stopPolling();
      if (visibilityAttached && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
        unsubWindowVisibility?.();
        unsubWindowVisibility = null;
        windowVisible = true;
        visibilityAttached = false;
      }
    }
  };
}

export function subscribeBoostActive(listener: (active: boolean) => void): () => void {
  boostListeners.add(listener);
  return () => {
    boostListeners.delete(listener);
  };
}

export function getTelemetrySnapshot(): TelemetrySnapshot {
  return snapshot;
}

export function refreshTelemetry(): void {
  if (subscribers.size > 0 && isUiVisible()) {
    void fetchNow();
  } else {
    lastFetchedAt = 0;
  }
}

export function useTelemetryStore(): TelemetrySnapshot {
  return useSyncExternalStore(
    subscribeTelemetry,
    getTelemetrySnapshot,
    getTelemetrySnapshot
  );
}
