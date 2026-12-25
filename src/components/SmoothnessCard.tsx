import { useEffect, useState } from 'react';
import type { FpsSession } from '../shared/types';
import { limitingFactor } from '../shared/fps-compare';
import { formatDateTime } from '../lib/format';
import { useFps } from '../lib/fps-store';
import { Button, Card } from './ui';

/** Current game, or the last one played: how smooth it is and what holds it back. */
export function SmoothnessCard({ onOpen }: { onOpen: () => void }) {
  const { status } = useFps();
  const [last, setLast] = useState<FpsSession | null>(null);
  useEffect(() => {
    void window.fpsmax?.getFpsSessions().then((all) => setLast(all[0] ?? null));
  }, [status.state]);

  const { live } = status;
  const shown =
    status.state === 'measuring' && live
      ? { game: status.game, note: status.focused ? 'Pomiar trwa' : 'Wstrzymany, gra jest w tle', avg: live.fps, low1: live.low1Fps, gpu: live.gpuBusyPercent }
      : last && {
          game: last.game,
          note: formatDateTime(last.startedAt),
          avg: last.summary.avgFps,
          low1: last.summary.low1Fps,
          gpu: last.summary.gpuBusyPercent,
        };

  if (!shown) {
    return (
      <Card className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-[var(--text-primary)]">Uruchom grę, a zmierzę jej płynność</h2>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">
            Po pierwszej sesji zobaczysz tu FPS i to, co ogranicza Twój komputer.
          </p>
        </div>
        <Button onClick={onOpen}>Otwórz pomiar</Button>
      </Card>
    );
  }

  const limit = limitingFactor(shown.gpu);
  return (
    <Card className="flex flex-wrap items-center gap-x-10 gap-y-5">
      <div className="min-w-0 flex-1 basis-48">
        <h2 className="truncate text-base font-semibold text-[var(--text-primary)]">{shown.game}</h2>
        <p className="mt-1 text-[13px] text-[var(--text-muted)]">{shown.note}</p>
      </div>
      {[
        [!live ? 'Średnie FPS' : 'FPS', shown.avg],
        ['1% low', shown.low1],
      ].map(([label, value]) => (
        <div key={label}>
          <div className="text-[13px] text-[var(--text-secondary)]">{label}</div>
          <div className="mt-1 text-[28px] font-medium leading-none tracking-[-0.02em] text-[var(--text-primary)]">
            {value === null ? '–' : Math.round(Number(value))}
          </div>
        </div>
      ))}
      <div className="max-w-xs basis-64">
        <div className="text-sm font-medium text-[var(--text-primary)]">{limit.title}</div>
        <p className="mt-1 text-[13px] leading-relaxed text-[var(--text-secondary)]">{limit.hint}</p>
      </div>
      <Button size="sm" onClick={onOpen}>
        Szczegóły
      </Button>
    </Card>
  );
}
