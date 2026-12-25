import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { sandbox } from './stub-electron';
import { getAutoBoostStatus } from '../electron/services/game-booster';
import { overlayRows } from '../electron/services/overlay';
import { compareRuns } from '../src/shared/fps-compare';
import { DEFAULT_OVERLAY_CONFIG } from '../src/lib/overlay-defaults';
import type { FpsSummary, SystemTelemetry } from '../src/shared/types';

const runs = (...fps: number[]): FpsSummary[] =>
  fps.map((avgFps) => ({
    frames: avgFps * 45, seconds: 45, avgFps, low1Fps: avgFps * 0.6, low01Fps: avgFps * 0.4,
    p99Ms: 10, stutters: 0, gpuBusyPercent: 80,
  }));

test('noise between runs is not reported as a gain', () => {
  assert.equal(compareRuns(runs(100, 104, 97), runs(101, 106, 99))?.result, 'same');
});

test('a real change is detected in both directions', () => {
  assert.equal(compareRuns(runs(100, 101, 99), runs(110, 111, 109))?.result, 'better');
  assert.equal(compareRuns(runs(110, 111, 109), runs(100, 101, 99))?.result, 'worse');
});

test('a statistically clear but tiny change does not count', () => {
  assert.equal(compareRuns(runs(100, 100, 100), runs(100.5, 100.5, 100.5))?.result, 'same');
});

test('higher average with worse 1% low is mixed', () => {
  const after = runs(110, 111, 109).map((r) => ({ ...r, low1Fps: r.low1Fps * 0.7 }));
  assert.equal(compareRuns(runs(100, 101, 99), after)?.result, 'mixed');
});

test('no verdict before both sides have enough runs', () => {
  assert.equal(compareRuns(runs(100, 101, 99), runs(110, 111)), null);
});

test('overlay shows only the chosen sensors and flags a hot GPU', () => {
  const telemetry = {
    cpuPercent: 41.6, ramPercent: 50, pingMs: null,
    gpus: [{ utilizationPercent: null, temperatureC: 88 }],
  } as unknown as SystemTelemetry;
  const cfg = { ...DEFAULT_OVERLAY_CONFIG, showCpu: true, showGpu: true, showRam: false, showPing: true, showClock: false };
  assert.deepEqual(overlayRows(cfg, telemetry), [
    { label: 'GPU', value: '88°C', tone: 'bad' },
    { label: 'CPU', value: '42%' },
    { label: 'Ping', value: '–', tone: undefined },
  ]);
});

test('1.x default that disabled CPU 0 is dropped, other settings stay', async () => {
  const dir = path.join(sandbox, 'APPDATA', 'FPSMAX');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'autoboost-config.json'),
    JSON.stringify({ enabled: false, cpuAffinityProfile: 'no-cpu0', delaySeconds: 7 })
  );
  const { config } = await getAutoBoostStatus();
  assert.equal(config.cpuAffinityProfile, 'default');
  assert.equal(config.delaySeconds, 7);
});
