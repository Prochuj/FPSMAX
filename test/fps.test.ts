import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareRuns } from '../src/shared/fps-compare';
import type { FpsSummary } from '../src/shared/types';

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
