import type { CpuTimes, LiveCounters, ProcessInfo } from './types';

export interface LiveRates {
  /** Load of each logical processor in percent. */
  cores: number[];
  received: number;
  sent: number;
  read: number;
  written: number;
  /** Share of time the busiest disk was working, 0-100. */
  diskBusy: number;
}

export function coreLoad(before: CpuTimes[], now: CpuTimes[]): number[] {
  if (before.length !== now.length) return [];
  return now.map((c, i) => {
    const total = c.total - before[i].total;
    return total > 0 ? Math.round(100 * (1 - (c.idle - before[i].idle) / total)) : 0;
  });
}

/** Speeds between two readings, in bytes per second. */
export function liveRates(before: LiveCounters, now: LiveCounters): LiveRates {
  const seconds = Math.max(0.001, (now.at - before.at) / 1000);
  // A device that has just appeared brings its total since boot, which is no speed
  const pairs = <T extends { id: number }>(a: T[], b: T[]): [T, T][] =>
    b.flatMap((n): [T, T][] => {
      const old = a.find((o) => o.id === n.id);
      return old ? [[old, n]] : [];
    });
  // Counters start from zero again when an adapter is reset
  const speed = <T,>(list: [T, T][], of: (x: T) => number): number =>
    list.reduce((sum, [a, b]) => sum + Math.max(0, of(b) - of(a)), 0) / seconds;
  const net = pairs(before.net, now.net);
  const disks = pairs(before.disks, now.disks);
  return {
    cores: coreLoad(before.cpus, now.cpus),
    received: speed(net, (n) => n.received),
    sent: speed(net, (n) => n.sent),
    read: speed(disks, (d) => d.read),
    written: speed(disks, (d) => d.written),
    diskBusy: Math.max(
      0,
      ...disks.map(([a, b]) => {
        const time = b.queryTime - a.queryTime;
        return time > 0 ? Math.min(100, 100 * (1 - (b.idleTime - a.idleTime) / time)) : 0;
      })
    ),
  };
}

export type ProgramKind = 'window' | 'background' | 'system';

export interface ProgramUsage {
  name: string;
  title: string;
  kind: ProgramKind;
  count: number;
  cpuPercent: number;
  memoryBytes: number;
  ioBytesPerSec: number;
  canClose: boolean;
}

/** Processes Windows does not let us open have no path; those are services and protected ones. */
const isWindowsOwn = (p: ProcessInfo): boolean => p.isSystem || !p.path || /^[a-z]:\\windows\\/i.test(p.path);

/** One row for each program: a browser is one thing to the user, not forty. */
export function groupPrograms(processes: ProcessInfo[]): ProgramUsage[] {
  const groups = new Map<string, ProcessInfo[]>();
  for (const p of processes) {
    const key = p.name.toLowerCase();
    const group = groups.get(key);
    if (group) group.push(p);
    else groups.set(key, [p]);
  }
  return [...groups.values()].map((all) => {
    const sum = (of: (p: ProcessInfo) => number): number => all.reduce((n, p) => n + of(p), 0);
    const title = all.find((p) => p.title)?.title ?? '';
    const kind = all.every(isWindowsOwn) ? 'system' : title ? 'window' : 'background';
    return {
      name: all[0].name,
      title,
      kind,
      count: all.length,
      cpuPercent: sum((p) => p.cpuPercent),
      memoryBytes: sum((p) => p.memoryBytes),
      ioBytesPerSec: sum((p) => p.ioBytesPerSec),
      canClose: kind !== 'system' && all.every((p) => p.canKill),
    };
  });
}
