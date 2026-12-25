import { formatBytes } from './format';

export type SetupGoalId = 'gaming' | 'cleanup' | 'network' | 'complete';

export interface ImpactDelta {
  freedBytes?: number;
  tweaksApplied?: number;
  ramFreedMb?: number;
  scansRun?: number;
}

export interface ImpactStats {
  totalFreedBytes: number;
  totalRamFreedMb: number;
  totalBoosts: number;
  totalTweaksApplied: number;
  totalScansRun: number;
  lastSmartScanAt: string | null;
  preferredGoal: SetupGoalId | null;
  wizardDismissed: boolean;
  wizardCompleted: boolean;
}

const STORAGE_KEY = 'fpsmax_impact_stats_v1';

export const DEFAULT_IMPACT_STATS: ImpactStats = {
  totalFreedBytes: 0,
  totalRamFreedMb: 0,
  totalBoosts: 0,
  totalTweaksApplied: 0,
  totalScansRun: 0,
  lastSmartScanAt: null,
  preferredGoal: null,
  wizardDismissed: false,
  wizardCompleted: false,
};

export function loadImpactStats(): ImpactStats {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_IMPACT_STATS };
    const parsed = JSON.parse(raw) as Partial<ImpactStats>;
    return {
      ...DEFAULT_IMPACT_STATS,
      ...parsed,
      totalFreedBytes: Math.max(0, Number(parsed.totalFreedBytes) || 0),
      totalRamFreedMb: Math.max(0, Number(parsed.totalRamFreedMb) || 0),
      totalBoosts: Math.max(0, Number(parsed.totalBoosts) || 0),
      totalTweaksApplied: Math.max(0, Number(parsed.totalTweaksApplied) || 0),
      totalScansRun: Math.max(0, Number(parsed.totalScansRun) || 0),
    };
  } catch {
    return { ...DEFAULT_IMPACT_STATS };
  }
}

export function saveImpactStats(next: ImpactStats): ImpactStats {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

export function recordImpactDelta(
  current: ImpactStats,
  delta: ImpactDelta & { boosts?: number; lastSmartScanAt?: string }
): ImpactStats {
  const next: ImpactStats = {
    ...current,
    totalFreedBytes: current.totalFreedBytes + Math.max(0, delta.freedBytes ?? 0),
    totalRamFreedMb: current.totalRamFreedMb + Math.max(0, delta.ramFreedMb ?? 0),
    totalTweaksApplied:
      current.totalTweaksApplied + Math.max(0, delta.tweaksApplied ?? 0),
    totalScansRun: current.totalScansRun + Math.max(0, delta.scansRun ?? 0),
    totalBoosts: current.totalBoosts + Math.max(0, delta.boosts ?? 0),
    lastSmartScanAt: delta.lastSmartScanAt ?? current.lastSmartScanAt,
  };
  return saveImpactStats(next);
}

export function updateImpactMeta(
  current: ImpactStats,
  patch: Partial<
    Pick<
      ImpactStats,
      'preferredGoal' | 'wizardDismissed' | 'wizardCompleted' | 'lastSmartScanAt'
    >
  >
): ImpactStats {
  return saveImpactStats({ ...current, ...patch });
}

function pluralizePolish(count: number, one: string, few: string, many: string): string {
  const abs = Math.abs(count);
  const mod10 = abs % 10;
  const mod100 = abs % 100;
  if (abs === 1) return `${count} ${one}`;
  if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) {
    return `${count} ${few}`;
  }
  return `${count} ${many}`;
}

export function formatImpactSummary(stats: ImpactStats): string | null {
  const parts: string[] = [];
  if (stats.totalFreedBytes > 1024 * 1024) {
    parts.push(`zwolniono ${formatBytes(stats.totalFreedBytes)}`);
  }
  if (stats.totalRamFreedMb >= 32) {
    parts.push(`odzyskano ${Math.round(stats.totalRamFreedMb)} MB RAM`);
  }
  const totalOpt = stats.totalBoosts + stats.totalTweaksApplied;
  if (totalOpt > 0) {
    parts.push(pluralizePolish(totalOpt, 'optymalizacja', 'optymalizacje', 'optymalizacji'));
  }
  if (parts.length === 0) return null;
  return `Twój bilans: ${parts.slice(0, 2).join(' · ')}`;
}
