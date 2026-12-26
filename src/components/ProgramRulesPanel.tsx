import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { cpuPresets } from '../shared/cpu-presets';
import { coreLoad } from '../shared/live-stats';
import type { CpuTimes, LogicalCpu, ProgramRule, ProgramRuleStatus } from '../shared/types';
import { cn } from '../lib/format';
import { Badge, Button, Card, Switch, type ModulePageProps } from './ui';

const KEEP = { value: '', label: 'Nie zmieniaj' };
const PRIORITY_OPTIONS = [
  KEEP,
  { value: 'idle', label: 'Bardzo niski' },
  { value: 'below_normal', label: 'Poniżej normalnego' },
  { value: 'normal', label: 'Normalny' },
  { value: 'above_normal', label: 'Powyżej normalnego' },
  { value: 'high', label: 'Wysoki' },
];
const IO_OPTIONS = [
  KEEP,
  { value: 'very_low', label: 'Bardzo niski' },
  { value: 'low', label: 'Niski' },
  { value: 'normal', label: 'Normalny' },
];
const GPU_OPTIONS = PRIORITY_OPTIONS.filter((o) => o.value !== 'idle');

const FIELD =
  'h-10 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none';

const EMPTY: ProgramRule = { exe: '', enabled: true, priority: null, io: null, gpu: null, cpus: null };

const labelOf = (options: { value: string; label: string }[], value: string): string =>
  (options.find((o) => o.value === value)?.label ?? value).toLowerCase();

function describe(rule: ProgramRule, threads: number): string {
  return [
    rule.priority && `CPU: ${labelOf(PRIORITY_OPTIONS, rule.priority)}`,
    rule.io && `dysk: ${labelOf(IO_OPTIONS, rule.io)}`,
    rule.gpu && `GPU: ${labelOf(GPU_OPTIONS, rule.gpu)}`,
    rule.cpus && `wątki: ${rule.cpus.length}${threads ? ` z ${threads}` : ''}`,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Load of each logical processor in percent, refreshed every second while mounted. */
function useCpuLoad(): number[] {
  const [load, setLoad] = useState<number[]>([]);
  useEffect(() => {
    let last: CpuTimes[] = [];
    let alive = true;
    const tick = async (): Promise<void> => {
      const now = await window.fpsmax.getCpuTimes();
      if (!alive) return;
      if (last.length === now.length) {
        setLoad(coreLoad(last, now));
      }
      last = now;
    };
    const run = (): void => void tick().catch(() => undefined);
    run();
    const id = window.setInterval(run, 1000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, []);
  return load;
}

function CpuGrid({
  topology,
  selected,
  onToggle,
}: {
  topology: LogicalCpu[];
  selected: number[] | null;
  onToggle: (logical: number) => void;
}) {
  const load = useCpuLoad();
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(72px,1fr))] gap-2">
      {topology.map(({ logical }) => {
        const on = !selected || selected.includes(logical);
        const percent = load[logical];
        return (
          <button
            key={logical}
            type="button"
            aria-pressed={on}
            aria-label={`Wątek ${logical}`}
            onClick={() => onToggle(logical)}
            className={cn(
              'flex flex-col gap-1.5 rounded-lg border px-2.5 py-2 text-left transition-[border-color,opacity] duration-150',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgba(var(--accent-rgb),0.6)]',
              on
                ? 'border-[rgba(var(--accent-rgb),0.55)] bg-[rgba(var(--accent-rgb),0.1)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] opacity-55 hover:opacity-80'
            )}
          >
            <span className="flex justify-between font-mono-nums text-xs text-[var(--text-secondary)]">
              <span>{logical}</span>
              <span>{percent === undefined ? '–' : `${percent}%`}</span>
            </span>
            <span className="h-1 overflow-hidden rounded-full bg-white/10">
              <span
                className="block h-full origin-left bg-[var(--accent)] transition-transform duration-500"
                style={{ transform: `scaleX(${(percent ?? 0) / 100})` }}
              />
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function ProgramRulesPanel({ onNotify }: Pick<ModulePageProps, 'onNotify'>) {
  const [rules, setRules] = useState<ProgramRuleStatus[]>([]);
  const [topology, setTopology] = useState<LogicalCpu[]>([]);
  const [running, setRunning] = useState<string[]>([]);
  const [draft, setDraft] = useState<ProgramRule | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);

  const presets = useMemo(() => cpuPresets(topology), [topology]);

  const refresh = useCallback(async () => {
    try {
      setRules(await window.fpsmax.getProgramRules());
    } catch {
      // The next refresh tries again
    }
  }, []);

  useEffect(() => {
    void refresh();
    window.fpsmax.getCpuTopology().then(setTopology).catch(() => undefined);
    const id = window.setInterval(() => void refresh(), 3000);
    return () => window.clearInterval(id);
  }, [refresh]);

  const open = (rule: ProgramRule | null): void => {
    setEditing(rule !== null);
    setDraft(rule ? { ...rule } : { ...EMPTY });
    window.fpsmax
      .getProcesses()
      .then((list) =>
        setRunning([...new Set(list.filter((p) => !p.isSystem).map((p) => `${p.name}.exe`))].sort((a, b) => a.localeCompare(b)))
      )
      .catch(() => undefined);
  };

  const run = async (work: () => ReturnType<typeof window.fpsmax.saveProgramRule>): Promise<boolean> => {
    setBusy(true);
    try {
      const res = await work();
      onNotify(res.message, res.success ? 'success' : 'error');
      await refresh();
      return res.success;
    } catch {
      onNotify('Nie udało się zmienić reguły.', 'error');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const save = async (): Promise<void> => {
    if (draft && (await run(() => window.fpsmax.saveProgramRule(draft)))) setDraft(null);
  };

  const patch = (change: Partial<ProgramRule>): void => setDraft((d) => d && { ...d, ...change });

  const toggleCpu = (logical: number): void => {
    if (!draft) return;
    const current = draft.cpus ?? topology.map((c) => c.logical);
    const next = current.includes(logical) ? current.filter((c) => c !== logical) : [...current, logical].sort((a, b) => a - b);
    if (next.length === 0) return; // a program has to run somewhere
    patch({ cpus: next.length === topology.length ? null : next });
  };

  const select = (
    label: string,
    options: { value: string; label: string }[],
    value: string | null,
    onChange: (value: string | null) => void
  ) => (
    <label className="flex flex-col gap-1.5">
      <span className="text-sm text-[var(--text-muted)]">{label}</span>
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value || null)} className={FIELD}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className="flex flex-col gap-5">
      <Card className="flex flex-col gap-5 p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-2xl">
            <h2 className="text-base font-semibold text-[var(--text-primary)]">Reguły programów</h2>
            <p className="mt-1 text-sm text-[var(--text-secondary)]">
              Priorytet i rdzenie dla wybranego programu, ustawiane przy każdym jego uruchomieniu. FPSMAX musi wtedy działać, wystarczy w zasobniku. Dla gry z regułą Auto-Boost nie zmienia priorytetu ani rdzeni.
            </p>
          </div>
          {!draft && (
            <Button variant="primary" onClick={() => open(null)}>
              <Plus className="h-4 w-4" />
              Dodaj regułę
            </Button>
          )}
        </div>

        {rules.length === 0 && !draft && (
          <p className="text-sm text-[var(--text-muted)]">Nie masz jeszcze żadnych reguł.</p>
        )}

        {rules.length > 0 && (
          <ul className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
            {rules.map(({ running: count, error, ...rule }) => (
              <li key={rule.exe} className="flex items-center justify-between gap-4 px-4 py-3.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-mono text-sm text-[var(--text-primary)]">{rule.exe}</span>
                    {count > 0 && <Badge tone={error ? 'warning' : 'accent'}>{error ? 'Częściowo' : 'Działa'}</Badge>}
                  </div>
                  <div className="text-[13.5px] text-[var(--text-muted)]">{describe(rule, topology.length)}</div>
                  {error && <div className="mt-1 text-[13.5px] text-amber-300">Odrzucono: {error}</div>}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button variant="ghost" size="sm" title={`Edytuj ${rule.exe}`} disabled={busy} onClick={() => open(rule)}>
                    <Pencil className="h-4 w-4" />
                    <span className="sr-only">Edytuj {rule.exe}</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    title={`Usuń ${rule.exe}`}
                    disabled={busy}
                    onClick={() => void run(() => window.fpsmax.deleteProgramRule(rule.exe))}
                  >
                    <Trash2 className="h-4 w-4" />
                    <span className="sr-only">Usuń {rule.exe}</span>
                  </Button>
                  <Switch
                    checked={rule.enabled}
                    disabled={busy}
                    label={`Reguła dla ${rule.exe}`}
                    onChange={(enabled) => void run(() => window.fpsmax.saveProgramRule({ ...rule, enabled }))}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {draft && (
        <Card className="flex flex-col gap-5 p-6">
          <h3 className="text-base font-semibold text-[var(--text-primary)]">
            {editing ? `Reguła dla ${draft.exe}` : 'Nowa reguła'}
          </h3>

          {!editing && (
            <label className="flex flex-col gap-1.5">
              <span className="text-sm text-[var(--text-muted)]">Plik programu (wpisz lub wybierz z uruchomionych)</span>
              <input
                type="text"
                list="rule-programs"
                value={draft.exe}
                onChange={(e) => patch({ exe: e.target.value })}
                placeholder="np. gra.exe"
                className={cn(FIELD, 'font-mono placeholder:text-[var(--text-muted)]')}
              />
              <datalist id="rule-programs">
                {running.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
            </label>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {select('Priorytet CPU', PRIORITY_OPTIONS, draft.priority, (v) => patch({ priority: v as ProgramRule['priority'] }))}
            {select('Priorytet dysku', IO_OPTIONS, draft.io, (v) => patch({ io: v as ProgramRule['io'] }))}
            {select('Priorytet GPU', GPU_OPTIONS, draft.gpu, (v) => patch({ gpu: v as ProgramRule['gpu'] }))}
          </div>

          {topology.length > 0 && (
            <div className="flex flex-col gap-3">
              <span className="text-sm text-[var(--text-muted)]">Wątki procesora i ich bieżące obciążenie</span>
              <div className="flex flex-wrap gap-2">
                {presets.map((p) => (
                  <Button
                    key={p.label}
                    size="sm"
                    variant={JSON.stringify(p.cpus) === JSON.stringify(draft.cpus) ? 'primary' : 'secondary'}
                    onClick={() => patch({ cpus: p.cpus })}
                  >
                    {p.label}
                  </Button>
                ))}
              </div>
              <CpuGrid topology={topology} selected={draft.cpus} onToggle={toggleCpu} />
              <p className="text-[13.5px] text-[var(--text-muted)]">
                To CPU Sets: Windows preferuje wybrane wątki, ale pod dużym obciążeniem może użyć też innych. Menedżer zadań tego nie pokazuje i nadal wyświetla wszystkie rdzenie.
              </p>
            </div>
          )}

          <p className="rounded-xl border border-amber-500/25 bg-amber-500/10 px-4 py-3 text-[13.5px] text-amber-200">
            Anti-cheat może odrzucić takie zmiany albo źle na nie zareagować. W grach online z ostrym anti-cheatem, np. VALORANT, najbezpieczniej nie dodawać reguły. Zmieniaj jedną rzecz naraz i porównaj FPS przed i po.
          </p>

          <div className="flex justify-end gap-2">
            <Button variant="ghost" disabled={busy} onClick={() => setDraft(null)}>
              Anuluj
            </Button>
            <Button variant="primary" loading={busy} onClick={() => void save()}>
              Zapisz i zastosuj
            </Button>
          </div>
        </Card>
      )}
    </div>
  );
}
