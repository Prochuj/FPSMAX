import React, { useCallback, useEffect, useState } from 'react';
import { Power, RotateCcw } from 'lucide-react';
import type { AutoBoostStatus } from '../shared/types';
import { Badge, Button, Card, Switch, type ModulePageProps } from './ui';

export function SteamPanel({ onNotify }: Pick<ModulePageProps, 'onNotify'>) {
  const [status, setStatus] = useState<AutoBoostStatus | null>(null);
  const [busy, setBusy] = useState<'manual' | 'auto' | null>(null);

  const refresh = useCallback(async () => {
    setStatus(await window.fpsmax.getAutoBoostStatus());
  }, []);

  // A game or the tray menu can change the state while this tab is open
  useEffect(() => {
    const run = (): void => void refresh().catch(() => undefined);
    run();
    const id = window.setInterval(run, 2000);
    return () => window.clearInterval(id);
  }, [refresh]);

  const paused = Boolean(status?.steamUiPaused);

  const togglePaused = async (): Promise<void> => {
    setBusy('manual');
    try {
      const res = await window.fpsmax.setSteamUiPaused(!paused);
      onNotify(res.message, res.success ? 'success' : 'error');
      await refresh();
    } catch {
      onNotify('Nie udało się zmienić stanu interfejsu Steam.', 'error');
    } finally {
      setBusy(null);
    }
  };

  const setAutomatic = async (pauseSteamUi: boolean): Promise<void> => {
    setBusy('auto');
    try {
      setStatus(await window.fpsmax.updateAutoBoostConfig({ pauseSteamUi }));
    } catch {
      onNotify('Nie udało się zapisać ustawienia.', 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card className="flex flex-col gap-5 p-6">
      <div>
        <h2 className="text-base font-semibold text-[var(--text-primary)]">Interfejs Steam</h2>
        <p className="mt-1 text-sm text-[var(--text-secondary)]">
          Zamyka okna Steam i zwalnia zajętą przez nie pamięć. Sam Steam działa dalej, ale do przywrócenia nie ma czatu, zaproszeń, sklepu ani biblioteki.
        </p>
      </div>

      <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
        <div className="flex items-center justify-between gap-4 px-4 py-3.5">
          <div>
            <div className="flex items-center gap-2 text-sm font-medium text-[var(--text-primary)]">
              Ręcznie
              {paused && <Badge tone="accent">Wyłączony</Badge>}
            </div>
            <div className="text-[13.5px] text-[var(--text-muted)]">
              Działa od razu. To samo zrobisz z menu ikony FPSMAX przy zegarze.
            </div>
          </div>
          <Button
            variant={paused ? 'primary' : 'secondary'}
            size="md"
            loading={busy === 'manual'}
            disabled={!status || busy !== null}
            onClick={() => void togglePaused()}
          >
            {paused ? <RotateCcw className="h-4 w-4" /> : <Power className="h-4 w-4" />}
            {paused ? 'Przywróć interfejs' : 'Wyłącz interfejs'}
          </Button>
        </div>

        <div className="flex items-center justify-between gap-4 px-4 py-3.5">
          <div>
            <div className="text-sm font-medium text-[var(--text-primary)]">Automatycznie podczas gry</div>
            <div className="text-[13.5px] text-[var(--text-muted)]">
              Wyłącza interfejs po wykryciu gry i przywraca go po wyjściu. Nie wymaga Auto-Boost.
            </div>
          </div>
          <Switch
            checked={Boolean(status?.config.pauseSteamUi)}
            loading={busy === 'auto'}
            label="Automatycznie wyłączaj interfejs Steam podczas gry"
            onChange={(on) => void setAutomatic(on)}
          />
        </div>
      </div>
    </Card>
  );
}
