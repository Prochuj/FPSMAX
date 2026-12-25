import React, { useEffect, useState } from 'react';
import { Check, Download, Upload } from 'lucide-react';
import { Badge, Button, Card, SubTabs, Switch, type ModulePageProps } from '../components/ui';
import { BrandMark, BrandWordmark } from '../components/BrandMark';
import { cn } from '../lib/format';
import { useUpdateState } from '../lib/use-update-state';
import { THEMES } from '../shared/tweaks-catalog';
import type { AdminStatus, AppSettings, ThemeId, UpdateState } from '../shared/types';
import { version } from '../../package.json';

export type SettingsPageProps = ModulePageProps & {
  themeId: ThemeId;
  onThemeChange: (id: ThemeId) => void;
  glassEnabled: boolean;
  onGlassChange: (v: boolean) => void;
  animationsEnabled: boolean;
  onAnimationsChange: (v: boolean) => void;
  overlayHotkey: string;
  onOverlayHotkeyChange: (hotkey: string) => void;
};

type SettingsTabId = 'general' | 'appearance' | 'shortcuts' | 'about';

const TABS: { id: SettingsTabId; label: string }[] = [
  { id: 'general', label: 'Ogólne' },
  { id: 'appearance', label: 'Wygląd' },
  { id: 'shortcuts', label: 'Skróty klawiszowe' },
  { id: 'about', label: 'O aplikacji' },
];

const OVERLAY_HOTKEYS = ['Alt+I', 'Alt+O', 'Alt+F10', 'Ctrl+Shift+O'];

const KEY_HINTS = [
  { label: 'Wyszukiwanie w całej aplikacji', keys: 'Ctrl+K' },
  { label: 'Przejście do sekcji menu', keys: 'Ctrl+1–9' },
];

function resolveTab(subTab?: string): SettingsTabId | null {
  if (subTab === 'themes') return 'appearance';
  return TABS.find((t) => t.id === subTab)?.id ?? null;
}

function updateText({ status, version: next, percent }: UpdateState): string {
  switch (status) {
    case 'checking':
      return 'Sprawdzam, czy jest nowa wersja…';
    case 'latest':
      return 'Masz najnowszą wersję.';
    case 'downloading':
      return `Pobieram wersję ${next ?? ''} (${percent ?? 0}%).`;
    case 'ready':
      return `Wersja ${next} jest pobrana. Instalacja zamknie i ponownie otworzy FPSMAX.`;
    case 'error':
      return 'Nie udało się pobrać aktualizacji. Sprawdź połączenie i spróbuj ponownie.';
    default:
      return 'FPSMAX sam pobiera nowe wersje i czeka na Twoją zgodę.';
  }
}

function Row({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-6 py-4">
      <div className="min-w-0 max-w-xl">
        <div className="text-sm font-medium text-[var(--text-primary)]">{title}</div>
        {description && (
          <p className="mt-0.5 text-[13px] leading-relaxed text-[var(--text-secondary)]">
            {description}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2.5">{children}</div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2.5">
      <h2 className="text-sm font-medium text-[var(--text-secondary)]">{title}</h2>
      <Card className="divide-y divide-[var(--border-subtle)] p-0">{children}</Card>
    </section>
  );
}

export function SettingsPage({
  isAdmin,
  onNotify,
  onRequestAdmin,
  onRefreshTelemetry,
  initialSubTab,
  onOpenWizard,
  themeId,
  onThemeChange,
  glassEnabled,
  onGlassChange,
  animationsEnabled,
  onAnimationsChange,
  overlayHotkey,
  onOverlayHotkeyChange,
}: SettingsPageProps) {
  const [activeTab, setActiveTab] = useState<SettingsTabId>(
    () => resolveTab(initialSubTab) ?? 'general'
  );
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [admin, setAdmin] = useState<AdminStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const update = useUpdateState();

  useEffect(() => {
    const mapped = resolveTab(initialSubTab);
    if (mapped) setActiveTab(mapped);
  }, [initialSubTab]);

  useEffect(() => {
    window.fpsmax
      ?.getAppSettings()
      .then(setSettings)
      .catch(() => onNotify('Nie udało się wczytać ustawień.', 'error'));
    window.fpsmax
      ?.getAdminStatus()
      .then(setAdmin)
      .catch(() => {});
  }, [onNotify]);

  const run = async (key: string, errorPrefix: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
    } catch (err) {
      onNotify(`${errorPrefix}: ${err instanceof Error ? err.message : 'Błąd'}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const save = (patch: Partial<AppSettings>) =>
    run(Object.keys(patch)[0], 'Nie udało się zapisać ustawienia', async () => {
      const updated = await window.fpsmax.updateAppSettings(patch);
      setSettings(updated);
      if (patch.overlayHotkey) onOverlayHotkeyChange(updated.overlayHotkey);
    });

  const handleExport = () =>
    run('export', 'Błąd eksportu profilu', async () => {
      const res = await window.fpsmax.exportProfile();
      onNotify(
        res.filePath ? `${res.message} (${res.filePath})` : res.message,
        res.success ? 'success' : 'info'
      );
    });

  const handleImport = () =>
    run('import', 'Błąd importu profilu', async () => {
      const res = await window.fpsmax.importProfile();
      onNotify(res.message, res.success ? 'success' : 'warning');
      if (!res.success) return;
      setSettings(await window.fpsmax.getAppSettings());
      onRefreshTelemetry?.();
    });

  const toggle = (
    key: 'startWithWindows' | 'startupAnimation' | 'minimizeToTray' | 'autoStartBoost' | 'measureFps',
    label: string
  ) => (
    <Switch
      label={label}
      checked={Boolean(settings?.[key])}
      disabled={!settings}
      loading={busy === key}
      onChange={(v) => save({ [key]: v })}
    />
  );

  const hotkeys = OVERLAY_HOTKEYS.includes(overlayHotkey)
    ? OVERLAY_HOTKEYS
    : [overlayHotkey, ...OVERLAY_HOTKEYS];

  return (
    <div className="animate-view-enter space-y-6 pb-8">
      <div>
        <h1 className="text-[30px] font-bold leading-tight tracking-tight text-[var(--text-primary)]">
          Ustawienia
        </h1>
        <p className="mt-1 text-sm text-[var(--text-secondary)]">
          Działanie, wygląd i skróty aplikacji.
        </p>
      </div>

      <SubTabs
        tabs={TABS}
        active={activeTab}
        onChange={(id) => setActiveTab(id as SettingsTabId)}
      />

      {activeTab === 'general' && (
        <>
          <Section title="Uruchamianie">
            <Row
              title="Uruchamiaj z systemem Windows"
              description="FPSMAX startuje w tle, dzięki czemu Auto-Boost działa od razu."
            >
              {toggle('startWithWindows', 'Uruchamiaj z systemem Windows')}
            </Row>
            <Row
              title="Animacja startowa"
              description="Wyłącz, aby okno aplikacji pojawiało się od razu."
            >
              {toggle('startupAnimation', 'Animacja startowa')}
            </Row>
            <Row
              title="Minimalizuj do zasobnika"
              description="Zamknięcie okna chowa aplikację obok zegara zamiast ją wyłączać."
            >
              {toggle('minimizeToTray', 'Minimalizuj do zasobnika')}
            </Row>
            <Row
              title="Boost przy starcie"
              description="Czyści pamięć RAM i DNS przy każdym uruchomieniu aplikacji."
            >
              {toggle('autoStartBoost', 'Boost przy starcie')}
            </Row>
            <Row
              title="Mierz FPS w grach"
              description="FPSMAX zapisuje płynność każdej sesji dłuższej niż minuta. Pomiar nie ingeruje w grę."
            >
              {toggle('measureFps', 'Mierz FPS w grach')}
            </Row>
          </Section>

          <Section title="Profil">
            <Row
              title="Kopia ustawień"
              description="Zapisz swój profil do pliku albo wczytaj go na innym komputerze."
            >
              <Button size="sm" loading={busy === 'export'} onClick={handleExport}>
                <Download className="h-4 w-4" />
                Eksportuj
              </Button>
              <Button size="sm" loading={busy === 'import'} onClick={handleImport}>
                <Upload className="h-4 w-4" />
                Importuj
              </Button>
            </Row>
            {onOpenWizard && (
              <Row
                title="Kreator konfiguracji"
                description="Dobierz cel optymalizacji w 2 krótkich krokach."
              >
                <Button size="sm" onClick={onOpenWizard}>
                  Uruchom kreator
                </Button>
              </Row>
            )}
          </Section>

          <Section title="Uprawnienia">
            <Row
              title="Tryb administratora"
              description={
                isAdmin
                  ? 'Wszystkie funkcje są odblokowane.'
                  : 'Potrzebny do zmian DNS, usług, QoS, TRIM i napraw Windows.'
              }
            >
              <Badge tone={isAdmin ? 'accent' : 'warning'}>
                {isAdmin ? 'Aktywny' : 'Nieaktywny'}
              </Badge>
              {!isAdmin && (
                <Button size="sm" onClick={onRequestAdmin}>
                  Uruchom jako administrator
                </Button>
              )}
            </Row>
          </Section>
        </>
      )}

      {activeTab === 'appearance' && (
        <>
          <section className="space-y-2.5">
            <h2 className="text-sm font-medium text-[var(--text-secondary)]">Motyw</h2>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
              {THEMES.map((theme) => {
                const selected = themeId === theme.id;
                return (
                  <button
                    key={theme.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => onThemeChange(theme.id)}
                    className={cn(
                      'glass rounded-2xl p-4 text-left transition-colors duration-150',
                      selected ? 'border-[var(--accent)]' : 'hover:border-[var(--border-strong)]'
                    )}
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex gap-1.5">
                        {[theme.bgHex, theme.surfaceHex, theme.accentHex].map((hex) => (
                          <span
                            key={hex}
                            className="h-6 w-6 rounded-md border border-white/15"
                            style={{ backgroundColor: hex }}
                          />
                        ))}
                      </div>
                      {selected && <Check className="h-4 w-4 text-[var(--accent)]" />}
                    </div>
                    <div className="mt-3 text-sm font-medium text-[var(--text-primary)]">
                      {theme.name}
                    </div>
                    <p className="mt-0.5 text-[13px] text-[var(--text-secondary)]">
                      {theme.description}
                    </p>
                  </button>
                );
              })}
            </div>
          </section>

          <Section title="Okno">
            <Row title="Efekt szkła" description="Półprzezroczyste panele i rozmyte tło okna.">
              <Switch label="Efekt szkła" checked={glassEnabled} onChange={onGlassChange} />
            </Row>
            <Row
              title="Animacje"
              description="Płynne przejścia w aplikacji, także gdy w Windows animacje są wyłączone."
            >
              <Switch label="Animacje" checked={animationsEnabled} onChange={onAnimationsChange} />
            </Row>
          </Section>
        </>
      )}

      {activeTab === 'shortcuts' && (
        <>
          <Section title="W grze">
            <Row
              title="Włącz lub ukryj nakładkę"
              description="Wybierz skrót, którego nie używa Twoja gra."
            >
              <select
                value={overlayHotkey}
                aria-label="Skrót nakładki"
                disabled={busy === 'overlayHotkey'}
                onChange={(e) => save({ overlayHotkey: e.target.value })}
                className="h-9 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-3 text-[13px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              >
                {hotkeys.map((key) => (
                  <option key={key} value={key} className="bg-[var(--bg-popover)]">
                    {key}
                  </option>
                ))}
              </select>
            </Row>
          </Section>
          <Section title="W aplikacji">
            {KEY_HINTS.map((hint) => (
              <Row key={hint.keys} title={hint.label}>
                <kbd className="font-mono-nums rounded-lg border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-2.5 py-1 text-xs text-[var(--text-primary)]">
                  {hint.keys}
                </kbd>
              </Row>
            ))}
          </Section>
        </>
      )}

      {activeTab === 'about' && (
        <>
          <Card className="flex items-center gap-4">
            <BrandMark size={48} />
            <div className="text-[var(--text-primary)]">
              <BrandWordmark height={18} />
              <p className="mt-2 text-[13px] text-[var(--text-secondary)]">
                Wersja <span className="font-mono-nums">{version}</span>
              </p>
            </div>
          </Card>
          {update.status !== 'unsupported' && (
            <Section title="Aktualizacje">
              <Row title="Nowe wersje" description={updateText(update)}>
                {update.status === 'ready' ? (
                  <Button size="sm" onClick={() => void window.fpsmax.installUpdate()}>
                    Zainstaluj i uruchom ponownie
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    loading={update.status === 'checking' || update.status === 'downloading'}
                    onClick={() => void window.fpsmax.checkForUpdates()}
                  >
                    Sprawdź aktualizacje
                  </Button>
                )}
              </Row>
            </Section>
          )}
          {admin && (
            <Section title="Ten komputer">
              <Row title="Nazwa">
                <span className="text-[13px] text-[var(--text-secondary)]">
                  {admin.computerName}
                </span>
              </Row>
              <Row title="System">
                <span className="text-[13px] text-[var(--text-secondary)]">
                  {admin.osVersion} (kompilacja {admin.osBuild})
                </span>
              </Row>
            </Section>
          )}
        </>
      )}
    </div>
  );
}

export default SettingsPage;
