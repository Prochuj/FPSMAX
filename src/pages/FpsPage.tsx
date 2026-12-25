import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Minus, Play, Plus, RotateCcw, Square, Trash2 } from 'lucide-react';
import type {
  FpsSession,
  FpsStatus,
  FpsTest,
  FpsVerdict,
  MeasurableWindow,
  MetricComparison,
  TweakState,
} from '../shared/types';
import { compareRuns, limitingFactor, RUNS_PER_SIDE } from '../shared/fps-compare';
import { cn, formatDateTime } from '../lib/format';
import { useFps } from '../lib/fps-store';
import { useTelemetryStore } from '../lib/telemetry-store';
import { FrametimeChart } from '../components/FrametimeChart';
import { Badge, Button, Card, ConfirmModal, SubTabs, type ModulePageProps } from '../components/ui';

type FpsTab = 'live' | 'test' | 'history';
const TABS: { id: FpsTab; label: string }[] = [
  { id: 'live', label: 'Na żywo' },
  { id: 'test', label: 'Sprawdź zmianę' },
  { id: 'history', label: 'Historia' },
];
const FIELD =
  'h-10 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none';
const CUSTOM = 'custom';

const fps = (v: number): string => String(Math.round(v));
const signed = (v: number): string => `${v > 0 ? '+' : ''}${v.toFixed(1).replace('.', ',')}%`;

export function FpsPage(props: ModulePageProps) {
  const [tab, setTab] = useState<FpsTab>('live');
  const { initialSubTab } = props;
  useEffect(() => {
    const match = TABS.find((t) => t.id === initialSubTab);
    if (match) setTab(match.id);
  }, [initialSubTab]);

  return (
    <div className="animate-view-enter flex flex-col gap-6 pb-8">
      <div>
        <h1 className="text-[30px] font-bold leading-tight tracking-tight text-[var(--text-primary)]">Płynność</h1>
        <p className="mt-1 text-sm text-[var(--text-secondary)]">
          Zobacz, ile FPS naprawdę masz i czy dana zmiana coś daje.
        </p>
      </div>
      <SubTabs tabs={TABS} active={tab} onChange={(id) => setTab(id as FpsTab)} />
      {tab === 'live' && <LiveTab {...props} />}
      {tab === 'test' && <TestTab {...props} />}
      {tab === 'history' && <HistoryTab />}
    </div>
  );
}

function Stat({ label, value, unit }: { label: string; value: string; unit?: string }) {
  return (
    <div>
      <div className="text-[13px] text-[var(--text-secondary)]">{label}</div>
      <div className="mt-1.5 text-[28px] font-medium leading-none tracking-[-0.02em] text-[var(--text-primary)]">
        {value}
        {unit && <span className="ml-1.5 text-sm font-normal text-[var(--text-muted)]">{unit}</span>}
      </div>
    </div>
  );
}

function Denied({ status, onRequireAdmin, onRequestAdmin }: { status: FpsStatus } & ModulePageProps) {
  return (
    <Card className="flex flex-wrap items-center justify-between gap-4">
      <div className="max-w-xl">
        <h2 className="text-base font-semibold text-[var(--text-primary)]">Nie mogę zmierzyć FPS</h2>
        <p className="mt-1 text-sm text-[var(--text-secondary)]">{status.message}</p>
      </div>
      {status.state === 'denied' && (
        <Button variant="primary" onClick={() => (onRequireAdmin ? onRequireAdmin('Pomiar FPS') : onRequestAdmin())}>
          Uruchom jako administrator
        </Button>
      )}
    </Card>
  );
}

function LiveTab(props: ModulePageProps) {
  const { onNotify } = props;
  const { status, graph } = useFps();
  const { telemetry } = useTelemetryStore();
  const [windows, setWindows] = useState<MeasurableWindow[]>([]);
  const [chosen, setChosen] = useState('');
  const { live } = status;

  const refresh = useCallback(() => {
    void window.fpsmax?.getMeasurableWindows().then(setWindows);
  }, []);
  useEffect(() => {
    if (status.state !== 'measuring') refresh();
  }, [status.state, refresh]);

  const start = async () => {
    const target = windows.find((w) => String(w.pid) === chosen);
    if (!target) return;
    const res = await window.fpsmax.startFps(target.pid, target.title || target.name);
    if (!res.success) onNotify(res.message, 'warning');
  };

  if (status.state !== 'measuring') {
    return (
      <>
        {(status.state === 'denied' || status.state === 'error') && <Denied status={status} {...props} />}
        <Card className="flex flex-col gap-4">
          <div>
            <h2 className="text-base font-semibold text-[var(--text-primary)]">Czekam na grę</h2>
            <p className="mt-1 text-sm text-[var(--text-secondary)]">
              Pomiar zacznie się sam, gdy uruchomisz grę z biblioteki. Inną grę wybierz z listy otwartych okien.
            </p>
          </div>
          <div className="flex flex-wrap gap-2.5">
            <select
              aria-label="Okno do pomiaru"
              value={chosen}
              onFocus={refresh}
              onChange={(e) => setChosen(e.target.value)}
              className={cn(FIELD, 'max-w-md flex-1')}
            >
              <option value="">Wybierz okno…</option>
              {windows.map((w) => (
                <option key={w.pid} value={w.pid}>
                  {w.title || w.name} ({w.name})
                </option>
              ))}
            </select>
            <Button disabled={!chosen} onClick={() => void start()}>
              <Play className="h-4 w-4" />
              Mierz
            </Button>
          </div>
        </Card>
      </>
    );
  }

  const limit = live && limitingFactor(live.gpuBusyPercent, telemetry?.ramPercent);
  return (
    <Card className="flex flex-col gap-7">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold text-[var(--text-primary)]">{status.game}</h2>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">
            {!status.focused
              ? 'Pomiar wstrzymany, bo gra jest w tle. Wróci sam, gdy wrócisz do gry.'
              : live
                ? 'Pomiar trwa. Zapiszę go po wyjściu z gry.'
                : 'Czekam na pierwsze klatki…'}
          </p>
        </div>
        <Button size="sm" onClick={() => void window.fpsmax.stopFps()}>
          <Square className="h-3.5 w-3.5" />
          Zakończ pomiar
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-6 sm:grid-cols-4">
        <Stat label="FPS" value={live ? fps(live.fps) : '–'} />
        <Stat label="1% low" value={live?.low1Fps ? fps(live.low1Fps) : '–'} unit="FPS" />
        <Stat label="Czas klatki" value={live ? live.frameMs.toFixed(1).replace('.', ',') : '–'} unit="ms" />
        <Stat label="Zajętość GPU" value={live ? `${Math.round(live.gpuBusyPercent)}%` : '–'} />
      </div>
      <FrametimeChart data={graph} />
      {limit && (
        <div className="border-t border-[var(--border-subtle)] pt-5">
          <h3 className="text-sm font-medium text-[var(--text-primary)]">{limit.title}</h3>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">{limit.hint}</p>
          {/Legacy/i.test(live.presentMode) && (
            <p className="mt-3 text-sm text-[var(--text-secondary)]">
              Gra działa w wyłącznym pełnym ekranie, więc nakładka FPSMAX nie będzie w niej widoczna. Pomiar działa
              normalnie.
            </p>
          )}
        </div>
      )}
    </Card>
  );
}

function Delta({ label, metric }: { label: string; metric: MetricComparison }) {
  const Icon = metric.result === 'better' ? ArrowUp : metric.result === 'worse' ? ArrowDown : Minus;
  return (
    <div>
      <div className="text-[13px] text-[var(--text-secondary)]">{label}</div>
      <div className="mt-1.5 flex items-center gap-2 text-2xl font-medium leading-none tracking-[-0.02em] text-[var(--text-primary)]">
        <Icon
          className={cn(
            'h-5 w-5',
            metric.result === 'better' && 'text-emerald-400',
            metric.result === 'worse' && 'text-rose-400',
            metric.result === 'same' && 'text-[var(--text-muted)]'
          )}
        />
        {signed(metric.percent)}
      </div>
      <div className="mt-2 text-[13px] text-[var(--text-muted)]">
        {fps(metric.before)} → {fps(metric.after)} FPS, niepewność ±{metric.marginPercent.toFixed(1).replace('.', ',')}%
      </div>
    </div>
  );
}

const VERDICTS: Record<FpsVerdict['result'], { title: string; text: string }> = {
  better: { title: 'Ta zmiana pomaga', text: 'Różnica jest większa niż zwykłe wahania między przebiegami.' },
  worse: { title: 'Ta zmiana szkodzi', text: 'Gra działa wyraźnie gorzej. Najlepiej cofnij zmianę.' },
  same: {
    title: 'Nie widać różnicy',
    text: 'Wynik mieści się w zwykłych wahaniach albo jest mniejszy niż 1%. Zmianę możesz spokojnie cofnąć.',
  },
  mixed: { title: 'Wynik mieszany', text: 'Jedna miara się poprawiła, a druga pogorszyła. Ważniejsza jest zwykle 1% low.' },
};

function Runs({ label, done }: { label: string; done: number }) {
  return (
    <div className="flex items-center gap-3 text-sm text-[var(--text-secondary)]">
      <span className="w-16">{label}</span>
      <span className="flex gap-1.5" aria-hidden="true">
        {Array.from({ length: RUNS_PER_SIDE }, (_, i) => (
          <span key={i} className={cn('h-1.5 w-8 rounded-full', i < done ? 'bg-[var(--accent)]' : 'bg-white/10')} />
        ))}
      </span>
      <span className="font-mono-nums text-[var(--text-muted)]">
        {Math.min(done, RUNS_PER_SIDE)} z {RUNS_PER_SIDE}
      </span>
    </div>
  );
}

function ActiveTest({
  test,
  tweak,
  onTweaksChanged,
  onNotify,
  onRequireAdmin,
  onRequestAdmin,
}: { test: FpsTest; tweak?: TweakState; onTweaksChanged: () => Promise<void> } & ModulePageProps) {
  const { status } = useFps();
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(test.after.length > 0);
  const [left, setLeft] = useState(0);

  const beforeDone = test.before.length >= RUNS_PER_SIDE;
  const verdict = compareRuns(test.before, test.after);
  const changed = tweak ? tweak.enabled === test.tweakEnable : confirmed;
  const side = verdict ? null : !beforeDone ? 'before' : changed ? 'after' : null;
  // Measuring "before" with the change already in place would compare it with itself
  const wrongStart = side === 'before' && tweak !== undefined && changed;
  const armedSide = wrongStart ? null : side;

  useEffect(() => {
    if (!armedSide) return;
    void window.fpsmax.armFpsTest({ id: test.id, side: armedSide }).then((res) => {
      if (!res.success) onNotify(res.message, 'error');
    });
    return () => void window.fpsmax.armFpsTest(null);
  }, [test.id, armedSide, onNotify]);

  const endsAt = status.capture?.testId === test.id ? status.capture.endsAt : null;
  useEffect(() => {
    if (endsAt === null) return;
    const tick = () => setLeft(Math.max(0, Math.ceil((endsAt - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 500);
    return () => clearInterval(timer);
  }, [endsAt]);

  const switchTweak = async (enable: boolean) => {
    if (!tweak) return;
    setBusy(true);
    try {
      const res = await window.fpsmax.setTweak(tweak.id, enable);
      if (res.requiresAdmin) {
        if (onRequireAdmin) onRequireAdmin(tweak.name);
        else onRequestAdmin();
      } else {
        onNotify(res.message, res.success ? 'success' : 'error');
      }
      await onTweaksChanged();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="flex flex-col gap-6">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-[var(--text-primary)]">{test.change}</h2>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">
            {test.game}, przebiegi po {test.seconds} s
          </p>
        </div>
        <Button size="sm" variant="ghost" title="Usuń test" onClick={() => void window.fpsmax.deleteFpsTest(test.id)}>
          <Trash2 className="h-4 w-4" />
          Usuń
        </Button>
      </div>

      <div className="flex flex-col gap-2.5">
        <Runs label="Przed" done={test.before.length} />
        <Runs label="Po" done={test.after.length} />
      </div>

      {endsAt !== null ? (
        <p role="status" className="text-sm text-[var(--text-primary)]">
          Mierzę, jeszcze {left} s. Graj tak samo jak w poprzednich przebiegach.
        </p>
      ) : wrongStart ? (
        <div className="flex flex-wrap items-center gap-4">
          <p className="max-w-lg text-sm text-[var(--text-secondary)]">
            Ta zmiana jest już wprowadzona. Przywróć poprzednie ustawienie, żeby zmierzyć stan „przed”.
          </p>
          <Button loading={busy} onClick={() => void switchTweak(!test.tweakEnable)}>
            Przywróć
          </Button>
        </div>
      ) : armedSide ? (
        <div className="text-sm leading-relaxed text-[var(--text-secondary)]">
          <p>
            W grze stań zawsze w tym samym miejscu lub odtwórz tę samą powtórkę i naciśnij{' '}
            <kbd className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-xs text-[var(--text-primary)]">
              Ctrl+F10
            </kbd>
            . Dźwięk oznacza początek i koniec przebiegu.
          </p>
          {status.state !== 'measuring' && <p className="mt-2 text-[var(--text-primary)]">Teraz uruchom grę.</p>}
        </div>
      ) : verdict ? (
        <div className="flex flex-col gap-6 border-t border-[var(--border-subtle)] pt-6">
          <div>
            <h3 className="text-lg font-semibold text-[var(--text-primary)]">{VERDICTS[verdict.result].title}</h3>
            <p className="mt-1 text-sm text-[var(--text-secondary)]">{VERDICTS[verdict.result].text}</p>
          </div>
          <div className="grid gap-6 sm:grid-cols-2">
            <Delta label="Średnie FPS" metric={verdict.avg} />
            <Delta label="1% low" metric={verdict.low1} />
          </div>
          {tweak && changed && (
            <div>
              <Button
                variant={verdict.result === 'better' ? 'secondary' : 'primary'}
                loading={busy}
                onClick={() => void switchTweak(!test.tweakEnable)}
              >
                <RotateCcw className="h-4 w-4" />
                Cofnij zmianę
              </Button>
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-4">
          <p className="max-w-lg text-sm text-[var(--text-secondary)]">
            Pomiary „przed” są gotowe. Teraz wprowadź zmianę.
            {tweak?.requiresReboot && ' Zadziała po restarcie komputera; test będzie tu czekał.'}
          </p>
          <Button
            variant="primary"
            loading={busy}
            onClick={() => (tweak ? void switchTweak(test.tweakEnable) : setConfirmed(true))}
          >
            {tweak ? (test.tweakEnable ? 'Włącz teraz' : 'Wyłącz teraz') : 'Zmiana wprowadzona'}
          </Button>
        </div>
      )}
    </Card>
  );
}

function TestTab(props: ModulePageProps) {
  const { status } = useFps();
  const [tests, setTests] = useState<FpsTest[]>([]);
  const [tweaks, setTweaks] = useState<TweakState[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [tweakId, setTweakId] = useState('');
  const [custom, setCustom] = useState('');
  const [game, setGame] = useState('');
  const [seconds, setSeconds] = useState(45);

  const loadTweaks = useCallback(async () => setTweaks(await window.fpsmax.getTweaks()), []);
  useEffect(() => {
    void window.fpsmax.getFpsTests().then(setTests);
    void loadTweaks();
    return window.fpsmax.onFpsTestsChange(setTests);
  }, [loadTweaks]);
  useEffect(() => {
    if (status.game) setGame((g) => g || status.game!);
  }, [status.game]);

  const testable = useMemo(() => tweaks.filter((t) => t.supported && t.evidence !== 'cosmetic'), [tweaks]);
  const tweak = testable.find((t) => t.id === tweakId);
  const change = tweak ? `${tweak.enabled ? 'Cofnij' : 'Włącz'}: ${tweak.name}` : custom.trim();
  const open = tests.find((t) => t.id === openId) ?? tests[0];

  const create = async () => {
    const created = await window.fpsmax.createFpsTest({
      game: game.trim(),
      change,
      tweakId: tweak?.id ?? null,
      tweakEnable: tweak ? !tweak.enabled : false,
      seconds,
    });
    setOpenId(created.id);
    setCreating(false);
    setCustom('');
    setTweakId('');
  };

  return (
    <>
      {(status.state === 'denied' || status.state === 'error') && <Denied status={status} {...props} />}
      {creating || tests.length === 0 ? (
        <Card className="flex flex-col gap-5">
          <div>
            <h2 className="text-base font-semibold text-[var(--text-primary)]">Nowy test</h2>
            <p className="mt-1 max-w-2xl text-sm text-[var(--text-secondary)]">
              Zmierzysz grę trzy razy przed zmianą i trzy razy po niej. Dzięki powtórkom widać, czy różnica jest
              prawdziwa, czy to przypadek.
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="flex flex-col gap-1.5 text-sm text-[var(--text-secondary)]">
              Co sprawdzasz
              <select value={tweakId} onChange={(e) => setTweakId(e.target.value)} className={FIELD}>
                <option value="">Wybierz…</option>
                {testable.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.enabled ? 'Cofnij' : 'Włącz'}: {t.name}
                  </option>
                ))}
                <option value={CUSTOM}>Coś innego (np. sterownik, ustawienia gry)</option>
              </select>
            </label>
            {tweakId === CUSTOM && (
              <label className="flex flex-col gap-1.5 text-sm text-[var(--text-secondary)]">
                Nazwa zmiany
                <input
                  value={custom}
                  maxLength={160}
                  onChange={(e) => setCustom(e.target.value)}
                  placeholder="np. cienie na niskie"
                  className={FIELD}
                />
              </label>
            )}
            <label className="flex flex-col gap-1.5 text-sm text-[var(--text-secondary)]">
              Gra
              <input
                value={game}
                maxLength={120}
                onChange={(e) => setGame(e.target.value)}
                placeholder="np. Counter-Strike 2"
                className={FIELD}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm text-[var(--text-secondary)]">
              Długość przebiegu
              <select value={seconds} onChange={(e) => setSeconds(Number(e.target.value))} className={FIELD}>
                {[30, 45, 60, 120].map((s) => (
                  <option key={s} value={s}>
                    {s} sekund
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="flex gap-2.5">
            <Button variant="primary" disabled={!change || !game.trim()} onClick={() => void create()}>
              Utwórz test
            </Button>
            {tests.length > 0 && (
              <Button variant="ghost" onClick={() => setCreating(false)}>
                Anuluj
              </Button>
            )}
          </div>
        </Card>
      ) : (
        open &&
        (!open.tweakId || tweaks.length > 0) && (
          <>
            <ActiveTest
              key={open.id}
              {...props}
              test={open}
              tweak={tweaks.find((t) => t.id === open.tweakId)}
              onTweaksChanged={loadTweaks}
            />
            <div>
              <Button onClick={() => setCreating(true)}>
                <Plus className="h-4 w-4" />
                Nowy test
              </Button>
            </div>
            {tests.length > 1 && (
              <Card className="divide-y divide-[var(--border-subtle)] p-0">
                {tests.map((t) => {
                  const result = compareRuns(t.before, t.after)?.result;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      aria-current={t.id === open.id}
                      onClick={() => setOpenId(t.id)}
                      className="flex w-full items-center justify-between gap-4 px-6 py-3.5 text-left text-sm transition-colors duration-150 hover:bg-white/[0.03]"
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-[var(--text-primary)]">{t.change}</span>
                        <span className="text-[13px] text-[var(--text-muted)]">
                          {t.game}, {formatDateTime(t.createdAt)}
                        </span>
                      </span>
                      <Badge tone={result === 'better' ? 'accent' : result === 'worse' ? 'danger' : 'neutral'}>
                        {result ? VERDICTS[result].title : 'W toku'}
                      </Badge>
                    </button>
                  );
                })}
              </Card>
            )}
          </>
        )
      )}
    </>
  );
}

function HistoryTab() {
  const { status } = useFps();
  const [sessions, setSessions] = useState<FpsSession[] | null>(null);
  const [game, setGame] = useState('');
  const [confirming, setConfirming] = useState(false);

  // A session is stored when measuring ends
  useEffect(() => {
    void window.fpsmax.getFpsSessions().then(setSessions);
  }, [status.state]);

  if (!sessions) return null;
  if (sessions.length === 0) {
    return (
      <Card>
        <h2 className="text-base font-semibold text-[var(--text-primary)]">Jeszcze nic tu nie ma</h2>
        <p className="mt-1 text-sm text-[var(--text-secondary)]">
          Zagraj dłużej niż minutę przy uruchomionym FPSMAX, a sesja zapisze się tutaj.
        </p>
      </Card>
    );
  }

  const games = [...new Set(sessions.map((s) => s.game))];
  const shown = sessions.filter((s) => !game || s.game === game);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <select
          aria-label="Gra"
          value={game}
          onChange={(e) => setGame(e.target.value)}
          className={cn(FIELD, 'w-64')}
        >
          <option value="">Wszystkie gry</option>
          {games.map((g) => (
            <option key={g}>{g}</option>
          ))}
        </select>
        <Button variant="ghost" size="sm" onClick={() => setConfirming(true)}>
          <Trash2 className="h-4 w-4" />
          Wyczyść historię
        </Button>
      </div>
      <Card className="overflow-x-auto p-0">
        <table className="w-full text-left text-sm">
          <thead className="text-[13px] text-[var(--text-muted)]">
            <tr className="border-b border-[var(--border-subtle)]">
              <th className="px-6 py-3 font-normal">Gra</th>
              {['Średnie FPS', '1% low', '0,1% low', 'Przycięcia', 'Czas'].map((h) => (
                <th key={h} className="px-4 py-3 text-right font-normal last:pr-6">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)] text-[var(--text-primary)]">
            {shown.map((s) => (
              <tr key={s.id}>
                <td className="px-6 py-3">
                  {s.game}
                  <span className="block text-[13px] text-[var(--text-muted)]">{formatDateTime(s.startedAt)}</span>
                </td>
                {[
                  fps(s.summary.avgFps),
                  fps(s.summary.low1Fps),
                  fps(s.summary.low01Fps),
                  String(s.summary.stutters),
                  `${Math.round(s.summary.seconds / 60)} min`,
                ].map((v, i) => (
                  <td key={i} className="font-mono-nums px-4 py-3 text-right last:pr-6">
                    {v}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <ConfirmModal
        open={confirming}
        title="Wyczyścić historię sesji?"
        description="Usunięte zostaną wszystkie zapisane pomiary z gier. Tej operacji nie można cofnąć."
        confirmLabel="Wyczyść"
        danger
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          void window.fpsmax.clearFpsSessions().then(() => setSessions([]));
        }}
      />
    </>
  );
}
