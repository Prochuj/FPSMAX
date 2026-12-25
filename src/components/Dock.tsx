import React, { memo, useEffect, useState } from 'react';
import { Crosshair, Globe, Layers, Loader2, MemoryStick, RotateCcw, Trash2, Zap } from 'lucide-react';
import { cn, formatBytes } from '../lib/format';
import { useTelemetryStore } from '../lib/telemetry-store';
import type { QuickBoostState } from '../shared/types';
import { BRAND_BARS } from './BrandMark';
import { ProgressBar } from './ui';

export type QuickActionId = 'ram' | 'temp' | 'shaders' | 'dns';
export type DockBusy = QuickActionId | 'boost' | 'revert';

export interface DockProps {
  boostState: QuickBoostState;
  busy: DockBusy | null;
  overlayVisible: boolean;
  overlayHotkey: string;
  onBoost: () => void;
  onRevertBoost: () => void;
  onQuickAction: (id: QuickActionId) => void;
  onToggleOverlay: () => void;
}

const BOOST_STEPS = ['Zwalniam pamięć RAM', 'Czyszczę pliki TEMP', 'Odświeżam DNS', 'Włączam optymalizacje FPS'];

type DockIcon = React.ComponentType<{ className?: string }>;

const LEFT_ACTIONS: { id: QuickActionId; label: string; title: string; icon: DockIcon }[] = [
  { id: 'ram', label: 'RAM', title: 'Oczyść RAM', icon: MemoryStick },
  { id: 'temp', label: 'TEMP', title: 'Wyczyść TEMP', icon: Trash2 },
];
const RIGHT_ACTIONS: typeof LEFT_ACTIONS = [
  { id: 'shaders', label: 'Shadery', title: 'Wyczyść shadery GPU', icon: Layers },
  { id: 'dns', label: 'DNS', title: 'Odśwież DNS', icon: Globe },
];

const FOCUS =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgba(var(--accent-rgb),0.6)]';

const DockMeters = memo(function DockMeters() {
  const { telemetry } = useTelemetryStore();
  const meters: [string, number | null | undefined][] = [
    ['CPU', telemetry?.cpuPercent],
    ['RAM', telemetry?.ramPercent],
    ['GPU', telemetry?.gpus?.[0]?.utilizationPercent],
  ];
  return (
    <>
      {meters.map(([label, value]) => (
        <div key={label} className="w-[60px]">
          <div className="mb-1.5 flex justify-between text-xs">
            <span className="text-[var(--text-secondary)]">{label}</span>
            <span className="font-display font-semibold text-[var(--text-primary)]">
              {value == null ? '–' : Math.round(value)}
            </span>
          </div>
          <ProgressBar value={value ?? 0} />
        </div>
      ))}
    </>
  );
});

/** Always-visible controls, laid out like a music player: state, actions, live load. */
export const Dock = memo(function Dock({
  boostState,
  busy,
  overlayVisible,
  overlayHotkey,
  onBoost,
  onRevertBoost,
  onQuickAction,
  onToggleOverlay,
}: DockProps) {
  const [step, setStep] = useState(0);
  const boosting = busy === 'boost';
  const { active, lastResult } = boostState;

  useEffect(() => {
    if (!boosting) return;
    setStep(0);
    const timer = window.setInterval(
      () => setStep((prev) => Math.min(prev + 1, BOOST_STEPS.length - 1)),
      550
    );
    return () => window.clearInterval(timer);
  }, [boosting]);

  const title = boosting ? 'Włączam Boost…' : active ? 'Boost włączony' : 'Boost wyłączony';
  const detail = boosting
    ? BOOST_STEPS[step]
    : !active
      ? 'Kliknij błyskawicę przed grą'
      : lastResult
        ? `+${Math.round(lastResult.freedRamMb)} MB RAM${lastResult.cleanedJunkBytes > 0 ? `, ${formatBytes(lastResult.cleanedJunkBytes)} z dysku` : ''}`
        : 'Możesz go cofnąć w każdej chwili';

  const renderAction = ({ id, label, title: actionTitle, icon: Icon }: (typeof LEFT_ACTIONS)[number]) => (
    <button
      key={id}
      type="button"
      title={actionTitle}
      aria-label={actionTitle}
      disabled={busy !== null}
      onClick={() => onQuickAction(id)}
      className={cn(
        'flex h-14 w-16 flex-col items-center justify-center gap-1 rounded-xl text-[var(--text-secondary)] transition-colors duration-150 hover:bg-white/[0.08] hover:text-[var(--text-primary)] disabled:pointer-events-none',
        busy !== null && busy !== id && 'opacity-45',
        FOCUS
      )}
    >
      {busy === id ? <Loader2 className="h-5 w-5 animate-spin" /> : <Icon className="h-5 w-5" />}
      <span className="text-xs">{label}</span>
    </button>
  );

  const BoostIcon = active ? RotateCcw : Zap;

  return (
    <section
      aria-label="Szybkie sterowanie"
      className="glass-dock absolute inset-x-3 bottom-3 z-30 grid h-[88px] grid-cols-[1fr_auto_1fr] items-center gap-4 rounded-2xl px-4 transition-[border-color,box-shadow] duration-500 ease-out"
      data-live={active || boosting}
    >
      {boosting && (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden rounded-2xl">
          <div className="animate-dock-sweep h-full w-1/4 bg-gradient-to-r from-transparent via-[rgba(var(--accent-rgb),0.45)] to-transparent" />
        </div>
      )}
      <div className="flex min-w-0 items-center gap-3.5">
        {/* The brand mark's three bars double as the boost light */}
        <svg viewBox="4 5 24 22" className="h-12 w-[52px] shrink-0 pl-1" aria-hidden="true">
          {BRAND_BARS.map((d, i) => (
            <path
              key={d}
              d={d}
              style={{ transitionDelay: `${i * 90}ms`, animationDelay: `${i * 120}ms` }}
              className={cn(
                'transition-[fill] duration-300 ease-out',
                active || boosting ? 'fill-[var(--accent)]' : 'fill-white/20',
                boosting && 'animate-bolt-bar'
              )}
            />
          ))}
        </svg>
        <div className="min-w-0" aria-live="polite">
          <div className="truncate text-sm font-semibold text-[var(--text-primary)]">{title}</div>
          <div className="mt-0.5 truncate text-[13px] text-[var(--text-secondary)]">{detail}</div>
        </div>
      </div>

      <div className="flex items-center gap-1">
        {LEFT_ACTIONS.map(renderAction)}
        <button
          type="button"
          title={active ? 'Cofnij Boost' : 'Włącz Boost'}
          aria-label={active ? 'Cofnij Boost' : 'Włącz Boost'}
          disabled={busy !== null}
          onClick={active ? onRevertBoost : onBoost}
          className={cn(
            'cta mx-4 flex h-14 w-20 rounded-2xl items-center justify-center transition-transform duration-150 ease-out active:scale-[0.96] disabled:pointer-events-none'
          )}
        >
          {boosting || busy === 'revert' ? (
            <Loader2 className="h-6 w-6 animate-spin" />
          ) : (
            <BoostIcon className={cn('h-6 w-6', !active && 'fill-current')} />
          )}
        </button>
        {RIGHT_ACTIONS.map(renderAction)}
      </div>

      <div className="flex items-center justify-end gap-4">
        <DockMeters />
        <button
          type="button"
          onClick={onToggleOverlay}
          title={`Nakładka w grach (${overlayHotkey})`}
          aria-label="Nakładka w grach"
          aria-pressed={overlayVisible}
          className={cn(
            'flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border transition-colors duration-150',
            overlayVisible
              ? 'border-[rgba(var(--accent-rgb),0.55)] bg-[rgba(var(--accent-rgb),0.24)] text-[var(--accent-soft)]'
              : 'border-transparent text-[var(--text-secondary)] hover:bg-white/[0.08] hover:text-[var(--text-primary)]',
            FOCUS
          )}
        >
          <Crosshair className="h-5 w-5" />
        </button>
      </div>
    </section>
  );
});
