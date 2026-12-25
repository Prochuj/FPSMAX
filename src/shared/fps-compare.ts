import type { FpsSummary, FpsVerdict, MetricComparison } from './types';

export const RUNS_PER_SIDE = 3;
/** Differences below this are not worth a tweak even when they are statistically real. */
const MIN_EFFECT_PERCENT = 1;

// Two-sided 95% critical values of Student's t for 1..30 degrees of freedom
const T95 = [
  12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11,
  2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042,
];

const mean = (v: number[]): number => v.reduce((a, b) => a + b, 0) / v.length;
const variance = (v: number[]): number => {
  const m = mean(v);
  return v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1);
};

/** Welch's t-test: runs may differ in spread before and after the change. */
export function compareMetric(before: number[], after: number[]): MetricComparison {
  const [a, b] = [mean(before), mean(after)];
  const [va, vb] = [variance(before) / before.length, variance(after) / after.length];
  const se = Math.sqrt(va + vb);
  const df = se === 0 ? 1 : (va + vb) ** 2 / (va ** 2 / (before.length - 1) + vb ** 2 / (after.length - 1));
  const margin = se === 0 ? 0 : T95[Math.min(T95.length, Math.max(1, Math.floor(df))) - 1] * se;
  const percent = ((b - a) / a) * 100;
  const real = Math.abs(b - a) > margin && Math.abs(percent) >= MIN_EFFECT_PERCENT;
  return {
    before: a,
    after: b,
    percent,
    marginPercent: (margin / a) * 100,
    result: !real ? 'same' : b > a ? 'better' : 'worse',
  };
}

export function compareRuns(before: FpsSummary[], after: FpsSummary[]): FpsVerdict | null {
  if (before.length < RUNS_PER_SIDE || after.length < RUNS_PER_SIDE) return null;
  const avg = compareMetric(before.map((r) => r.avgFps), after.map((r) => r.avgFps));
  const low1 = compareMetric(before.map((r) => r.low1Fps), after.map((r) => r.low1Fps));
  const results = [avg.result, low1.result];
  const better = results.includes('better');
  const worse = results.includes('worse');
  return { avg, low1, result: better && worse ? 'mixed' : better ? 'better' : worse ? 'worse' : 'same' };
}

export interface Limit {
  id: 'gpu' | 'cpu' | 'ram';
  title: string;
  hint: string;
}

/** What holds the frame rate back, judged by how much of each frame the GPU was busy. */
export function limitingFactor(gpuBusyPercent: number, ramPercent?: number): Limit {
  if (ramPercent !== undefined && ramPercent >= 95) {
    return { id: 'ram', title: 'Brakuje pamięci RAM', hint: 'Zamknij przeglądarkę i inne ciężkie programy przed grą.' };
  }
  if (gpuBusyPercent >= 90) {
    return { id: 'gpu', title: 'Ogranicza karta graficzna', hint: 'Obniż rozdzielczość, cienie lub włącz DLSS albo FSR.' };
  }
  return {
    id: 'cpu',
    title: 'Ogranicza procesor lub limit FPS',
    hint: 'Karta graficzna ma zapas. Sprawdź limit FPS i V-Sync, a potem zamknij programy w tle.',
  };
}
