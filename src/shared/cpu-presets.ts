import type { LogicalCpu } from './types';

export interface CpuPreset {
  label: string;
  /** null means every processor. */
  cpus: number[] | null;
}

/** Only the choices that make sense on this processor. */
export function cpuPresets(all: LogicalCpu[]): CpuPreset[] {
  const pick = (label: string, keep: (c: LogicalCpu) => boolean): CpuPreset => ({
    label,
    cpus: all.filter(keep).map((c) => c.logical),
  });
  const presets: CpuPreset[] = [{ label: 'Wszystkie', cpus: null }];
  if (all.length === 0) return presets;

  const best = Math.max(...all.map((c) => c.efficiency));
  const caches = [...new Set(all.map((c) => c.cache))].sort((a, b) => a - b);
  if (all.some((c) => c.efficiency !== best)) {
    presets.push(pick('Tylko rdzenie P', (c) => c.efficiency === best));
    presets.push(pick('Tylko rdzenie E', (c) => c.efficiency !== best));
  } else if (caches.length > 1) {
    // Older Ryzens have two L3 blocks (CCX) in one chiplet, hence both names
    caches.forEach((cache, i) => presets.push(pick(`Tylko CCD/CCX ${i}`, (c) => c.cache === cache)));
  }

  const firstOfCore = new Map<number, number>();
  for (const c of all) firstOfCore.set(c.core, Math.min(firstOfCore.get(c.core) ?? Infinity, c.logical));
  if (firstOfCore.size < all.length) {
    presets.push(pick('Bez SMT/HT', (c) => firstOfCore.get(c.core) === c.logical));
  }
  if (firstOfCore.size > 1) {
    const zero = all.find((c) => c.logical === 0)?.core;
    presets.push(pick('Bez rdzenia 0', (c) => c.core !== zero));
  }
  return presets;
}
