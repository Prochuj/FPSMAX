import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Cpu, HardDrive, MemoryStick, Network, X } from 'lucide-react';
import { groupPrograms, liveRates, type LiveRates, type ProgramKind, type ProgramUsage } from '../shared/live-stats';
import type { LiveCounters, ProcessInfo } from '../shared/types';
import { cn, formatBytes, formatUptime } from '../lib/format';
import { refreshTelemetry, useTelemetryStore } from '../lib/telemetry-store';
import type { NavSectionId } from './Sidebar';
import { Badge, Button, Card, ConfirmModal, ProgressBar, Sparkline, type ModulePageProps } from './ui';

const HISTORY = 60;
const ROWS = 8;

type SortKey = 'cpuPercent' | 'memoryBytes' | 'ioBytesPerSec';

const SORTS: { id: SortKey; label: string }[] = [
  { id: 'cpuPercent', label: 'CPU' },
  { id: 'memoryBytes', label: 'RAM' },
  { id: 'ioBytesPerSec', label: 'Odczyt i zapis' },
];

const FILTERS: { id: ProgramKind | 'all'; label: string }[] = [
  { id: 'all', label: 'Wszystkie' },
  { id: 'background', label: 'W tle' },
];

const KIND_LABEL: Record<ProgramKind, string> = { window: 'Otwarty', background: 'W tle', system: 'Windows' };

const speed = (bytes: number): string => `${formatBytes(bytes)}/s`;

interface Live {
  processes: ProcessInfo[];
  rates: LiveRates | null;
  net: number[];
  disk: number[];
}

/** Reads together with the telemetry, so it also stops while the window is hidden. */
function useLive(timestamp: number | undefined): { live: Live | null; failed: boolean } {
  const [live, setLive] = useState<Live | null>(null);
  const [failed, setFailed] = useState(false);
  const last = useRef<LiveCounters | null>(null);
  const busy = useRef(false);

  useEffect(() => {
    if (timestamp === undefined || busy.current || !window.fpsmax) return;
    busy.current = true;
    Promise.all([window.fpsmax.getProcesses(), window.fpsmax.getLiveCounters()])
      .then(([processes, counters]) => {
        const rates = last.current && liveRates(last.current, counters);
        last.current = counters;
        setFailed(false);
        setLive((prev) => {
          const add = (list: number[] = [], value?: number): number[] =>
            value === undefined ? list : [...list, value].slice(-HISTORY);
          return {
            processes,
            rates,
            net: add(prev?.net, rates ? rates.received + rates.sent : undefined),
            disk: add(prev?.disk, rates ? rates.read + rates.written : undefined),
          };
        });
      })
      .catch(() => setFailed(true))
      .finally(() => {
        busy.current = false;
      });
  }, [timestamp]);

  return { live, failed };
}

function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { id: T; label: string }[];
  value: T;
  onChange: (id: T) => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex items-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1"
    >
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          aria-pressed={value === o.id}
          onClick={() => onChange(o.id)}
          className={cn(
            'rounded-lg border border-transparent px-3 py-1.5 text-[13px] font-medium transition-colors duration-150',
            value === o.id
              ? 'glass-active text-[var(--text-primary)]'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function StatHeader({ icon: Icon, children }: { icon: React.ElementType; children: React.ReactNode }) {
  return (
    <h2 className="flex items-center gap-2 text-sm font-medium text-[var(--text-secondary)]">
      <Icon className="h-4 w-4" />
      {children}
    </h2>
  );
}

const NUMBER = 'font-mono-nums text-lg font-semibold text-[var(--text-primary)]';

export function LiveStats({
  onNotify,
  onNavigate,
}: Pick<ModulePageProps, 'onNotify'> & { onNavigate: (section: NavSectionId, subTab?: string) => void }) {
  const { telemetry } = useTelemetryStore();
  const { live, failed } = useLive(telemetry?.timestamp);
  const [sort, setSort] = useState<SortKey>('cpuPercent');
  const [filter, setFilter] = useState<ProgramKind | 'all'>('all');
  const [closing, setClosing] = useState<ProgramUsage | null>(null);
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  const order = useRef<{ view: string; names: string[] }>({ view: '', names: [] });

  const programs = useMemo(() => groupPrograms(live?.processes ?? []), [live]);
  const background = programs.filter((p) => p.kind === 'background');
  const total = (all: ProgramUsage[], key: SortKey): number => all.reduce((n, p) => n + p[key], 0);

  const rows = useMemo(() => {
    const sorted = programs
      .filter((p) => filter === 'all' || p.kind === filter)
      .sort((a, b) => b[sort] - a[sort] || b.memoryBytes - a.memoryBytes);
    const view = `${sort}|${filter}`;
    // A refresh must not put another program under the cursor
    if (order.current.view === view && list.current?.matches(':hover')) {
      const place = new Map(order.current.names.map((name, i) => [name, i]));
      sorted.sort((a, b) => (place.get(a.name) ?? Infinity) - (place.get(b.name) ?? Infinity) || 0);
    }
    order.current = { view, names: sorted.map((p) => p.name) };
    return sorted.slice(0, ROWS);
  }, [programs, filter, sort]);

  const run = async (work: () => Promise<{ success: boolean; message: string }>): Promise<void> => {
    setBusy(true);
    try {
      const res = await work();
      onNotify(res.message, res.success ? 'success' : 'warning');
      refreshTelemetry();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Operacja nie powiodła się.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const rates = live?.rates;
  const gpu = telemetry?.gpus[0];
  const details: [string, string][] = [
    ['Czas od uruchomienia Windows', telemetry ? formatUptime(telemetry.uptimeSeconds) : '–'],
    ['Uruchomione procesy', live ? String(live.processes.length) : '–'],
    ...(gpu?.coreClockMhz != null ? [['Zegar GPU', `${Math.round(gpu.coreClockMhz)} MHz`] as [string, string]] : []),
    ...(gpu?.powerWatts != null ? [['Pobór mocy GPU', `${Math.round(gpu.powerWatts)} W`] as [string, string]] : []),
    ...(gpu?.fanPercent != null ? [['Wentylator GPU', `${Math.round(gpu.fanPercent)}%`] as [string, string]] : []),
  ];

  return (
    <>
      <Card className="flex flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-[var(--text-primary)]">Co obciąża komputer</h2>
            <p className="mt-0.5 text-sm text-[var(--text-muted)]">
              {live
                ? `Programy w tle: ${background.length}. Zajmują ${formatBytes(total(background, 'memoryBytes'))} RAM i ${total(background, 'cpuPercent').toFixed(1)}% procesora.`
                : failed
                  ? 'Nie udało się odczytać procesów. Kolejna próba za chwilę.'
                  : 'Odczytywanie procesów…'}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" disabled={busy} onClick={() => run(() => window.fpsmax.boostRam())}>
              <MemoryStick className="h-4 w-4" />
              Zwolnij RAM
            </Button>
            <Button variant="secondary" size="sm" onClick={() => onNavigate('system', 'cleanup')}>
              Posprzątaj tło
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <Segmented label="Pokaż programy" options={FILTERS} value={filter} onChange={setFilter} />
          <Segmented label="Sortuj według" options={SORTS} value={sort} onChange={setSort} />
        </div>

        {live && (
          <ul ref={list} className="divide-y divide-[var(--border-subtle)]">
            {rows.map((p) => (
              <li key={p.name} className="flex items-center gap-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium text-[var(--text-primary)]">{p.name}</span>
                    {p.count > 1 && <span className="text-xs text-[var(--text-muted)]">×{p.count}</span>}
                    <Badge>{KIND_LABEL[p.kind]}</Badge>
                  </div>
                  {p.title && <div className="truncate text-[13px] text-[var(--text-muted)]">{p.title}</div>}
                </div>
                {SORTS.map(({ id, label }) => (
                  <div
                    key={id}
                    title={label}
                    className={cn(
                      'w-24 shrink-0 text-right font-mono-nums text-[13px]',
                      sort === id ? 'font-semibold text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'
                    )}
                  >
                    {id === 'cpuPercent' ? `${p[id].toFixed(1)}%` : id === 'memoryBytes' ? formatBytes(p[id]) : speed(p[id])}
                  </div>
                ))}
                <div className="w-8 shrink-0">
                  {p.canClose && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setClosing(p)}
                      aria-label={`Zamknij ${p.name}`}
                      title={`Zamknij ${p.name}`}
                      className="rounded-lg p-2 text-[var(--text-muted)] transition-colors duration-150 hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-50"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}

        <Button variant="ghost" size="sm" className="self-start" onClick={() => onNavigate('system', 'processes')}>
          Wszystkie procesy
        </Button>
      </Card>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card className="flex flex-col gap-3.5 p-5">
          <StatHeader icon={Network}>Transfer sieci</StatHeader>
          <div className="flex gap-8">
            <div>
              <div className="flex items-center gap-1 text-[13px] text-[var(--text-muted)]">
                <ArrowDown className="h-3.5 w-3.5" /> Pobieranie
              </div>
              <div className={NUMBER}>{rates ? speed(rates.received) : '–'}</div>
            </div>
            <div>
              <div className="flex items-center gap-1 text-[13px] text-[var(--text-muted)]">
                <ArrowUp className="h-3.5 w-3.5" /> Wysyłanie
              </div>
              <div className={NUMBER}>{rates ? speed(rates.sent) : '–'}</div>
            </div>
          </div>
          <Sparkline data={live?.net ?? []} height={36} />
        </Card>

        <Card className="flex flex-col gap-3.5 p-5">
          <StatHeader icon={HardDrive}>Praca dysku</StatHeader>
          <div className="flex gap-8">
            {(
              [
                ['Odczyt', rates && speed(rates.read)],
                ['Zapis', rates && speed(rates.written)],
                ['Zajętość', rates && `${Math.round(rates.diskBusy)}%`],
              ] as const
            ).map(([label, value]) => (
              <div key={label}>
                <div className="text-[13px] text-[var(--text-muted)]">{label}</div>
                <div className={NUMBER}>{value ?? '–'}</div>
              </div>
            ))}
          </div>
          <Sparkline data={live?.disk ?? []} height={36} />
        </Card>

        <Card className="flex flex-col gap-3.5 p-5 lg:col-span-2">
          <StatHeader icon={Cpu}>Obciążenie wątków procesora</StatHeader>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(84px,1fr))] gap-x-4 gap-y-3">
            {(rates?.cores ?? []).map((percent, i) => (
              <div key={i}>
                <div className="mb-1.5 flex justify-between font-mono-nums text-xs">
                  <span className="text-[var(--text-muted)]">{i}</span>
                  <span className="text-[var(--text-secondary)]">{percent}%</span>
                </div>
                <ProgressBar value={percent} tone={percent >= 90 ? 'warning' : 'accent'} />
              </div>
            ))}
          </div>
        </Card>

        <Card hover onClick={() => onNavigate('storage')} className="flex flex-col gap-3.5 p-5">
          <StatHeader icon={HardDrive}>Miejsce na dyskach</StatHeader>
          {(telemetry?.drives ?? []).map((d) => (
            <div key={d.letter}>
              <div className="mb-1.5 flex justify-between gap-3 text-[13px]">
                <span className="truncate text-[var(--text-primary)]">
                  {d.letter} {d.label}
                </span>
                <span className="shrink-0 text-[var(--text-secondary)]">
                  {formatBytes(d.freeBytes)} wolne z {formatBytes(d.totalBytes)}
                </span>
              </div>
              <ProgressBar
                value={d.usedPercent}
                tone={d.usedPercent >= 90 ? 'danger' : d.usedPercent >= 80 ? 'warning' : 'accent'}
              />
            </div>
          ))}
        </Card>

        <Card className="p-5">
          <dl className="flex flex-col gap-2.5 text-sm">
            {details.map(([label, value]) => (
              <div key={label} className="flex justify-between gap-3">
                <dt className="text-[var(--text-secondary)]">{label}</dt>
                <dd className="font-mono-nums font-medium text-[var(--text-primary)]">{value}</dd>
              </div>
            ))}
          </dl>
        </Card>
      </div>

      <ConfirmModal
        open={closing !== null}
        title={`Zamknąć ${closing?.name ?? ''}?`}
        description={`Liczba procesów do zamknięcia: ${closing?.count ?? 0}. Niezapisane dane w tym programie zostaną utracone.`}
        confirmLabel="Zamknij program"
        danger
        onConfirm={() => {
          const target = closing;
          setClosing(null);
          if (target) void run(() => window.fpsmax.closeBackgroundProcesses([target.name]));
        }}
        onCancel={() => setClosing(null)}
      />
    </>
  );
}
