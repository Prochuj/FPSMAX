import { useMemo, useState } from 'react';
import { GRAPH_POINTS } from '../lib/fps-store';

const WIDTH = GRAPH_POINTS - 1;
const HEIGHT = 100;
const STEP_SECONDS = 0.1;

/** Slowest frame of every 100 ms over the last minute. Spikes are the stutters you feel. */
export function FrametimeChart({ data }: { data: number[] }) {
  const [hover, setHover] = useState<number | null>(null);

  const { path, top, ticks } = useMemo(() => {
    const max = Math.max(0, ...data);
    const scale = [10, 20, 40, 60, 100].find((v) => max <= v) ?? 200;
    const offset = GRAPH_POINTS - data.length;
    return {
      top: scale,
      ticks: [scale, scale / 2, 0],
      path: data
        .map((v, i) => `${i ? 'L' : 'M'}${offset + i} ${(HEIGHT * (1 - Math.min(v, scale) / scale)).toFixed(2)}`)
        .join(''),
    };
  }, [data]);

  const offset = GRAPH_POINTS - data.length;
  const value = hover === null ? undefined : data[hover - offset];

  return (
    <figure className="m-0">
      <figcaption className="mb-3 flex justify-between text-[13px] text-[var(--text-secondary)]">
        <span>Czas klatki w ostatniej minucie (ms)</span>
        <span className="text-[var(--text-muted)]">Im niżej i równiej, tym płynniej</span>
      </figcaption>
      <div className="flex gap-3">
        <div className="font-mono-nums flex w-7 flex-col justify-between text-right text-xs leading-none text-[var(--text-muted)]">
          {ticks.map((t) => (
            <span key={t}>{t}</span>
          ))}
        </div>
        <div
          className="relative h-40 flex-1"
          onPointerMove={(e) => {
            const box = e.currentTarget.getBoundingClientRect();
            setHover(Math.round(((e.clientX - box.left) / box.width) * WIDTH));
          }}
          onPointerLeave={() => setHover(null)}
        >
          <svg
            viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
            preserveAspectRatio="none"
            className="h-full w-full overflow-visible"
            role="img"
            aria-label={
              data.length ? `Najdłuższa klatka w ostatniej minucie: ${Math.max(...data).toFixed(1)} ms` : 'Brak danych'
            }
          >
            {[0, 50, 100].map((y) => (
              <line key={y} x1={0} x2={WIDTH} y1={y} y2={y} stroke="var(--border-subtle)" vectorEffect="non-scaling-stroke" />
            ))}
            <path
              d={path}
              fill="none"
              stroke="var(--accent)"
              strokeWidth={2}
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
          {hover !== null && value !== undefined && (
            <>
              <div
                className="pointer-events-none absolute inset-y-0 w-px bg-[var(--border-strong)]"
                style={{ left: `${(hover / WIDTH) * 100}%` }}
              />
              <div
                className="pointer-events-none absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[var(--bg-surface)] bg-[var(--accent)]"
                style={{ left: `${(hover / WIDTH) * 100}%`, top: `${100 * (1 - Math.min(value, top) / top)}%` }}
              />
              <div
                className="font-mono-nums pointer-events-none absolute -top-1 whitespace-nowrap rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                style={hover > WIDTH / 2 ? { right: `${100 - (hover / WIDTH) * 100 + 1}%` } : { left: `${(hover / WIDTH) * 100 + 1}%` }}
              >
                {value.toFixed(1)} ms
                <span className="ml-2 text-[var(--text-muted)]">
                  {Math.round((WIDTH - hover) * STEP_SECONDS)} s temu
                </span>
              </div>
            </>
          )}
        </div>
      </div>
    </figure>
  );
}
