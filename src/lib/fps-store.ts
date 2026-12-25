import { useSyncExternalStore } from 'react';
import type { FpsStatus } from '../shared/types';

/** The engine reports the slowest frame of every 100 ms, so 600 points are one minute. */
export const GRAPH_POINTS = 600;

interface FpsSnapshot {
  status: FpsStatus;
  graph: number[];
}

let snapshot: FpsSnapshot = {
  status: { state: 'idle', game: null, pid: null, message: null, live: null, focused: true, capture: null },
  graph: [],
};
const subscribers = new Set<() => void>();
let connected = false;

function apply(status: FpsStatus): void {
  const { status: prev, graph } = snapshot;
  const sameRun = status.pid === prev.pid;
  // Status also changes without a new sample, for example when a benchmark run starts
  const fresh = status.live && status.live !== prev.live && status.live.graph ? status.live.graph : [];
  snapshot = { status, graph: [...(sameRun ? graph : []), ...fresh].slice(-GRAPH_POINTS) };
  subscribers.forEach((cb) => cb());
}

function subscribe(cb: () => void): () => void {
  subscribers.add(cb);
  if (!connected && window.fpsmax) {
    connected = true;
    window.fpsmax.onFpsStatusChange(apply);
    void window.fpsmax.getFpsStatus().then(apply);
  }
  return () => subscribers.delete(cb);
}

export const useFps = (): FpsSnapshot => useSyncExternalStore(subscribe, () => snapshot);
