import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AppWindow,
  Download,
  ExternalLink,
  FileText,
  FolderSync,
  Image,
  ListChecks,
  Package,
  RefreshCw,
  RotateCcw,
  Search,
  Shield,
  ShieldCheck,
  Terminal,
  Wrench,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  SubTabs,
  type ModulePageProps,
} from '../components/ui';
import { cn, formatDateTime } from '../lib/format';
import type {
  ActionLogEntry,
  ActionLogModule,
  ActionLogStatus,
  ActionResult,
  BackupEntry,
  BackupEntryType,
  LegacyPanelId,
  WatchdogStatus,
} from '../shared/types';

const LEGACY_PANELS: { id: LegacyPanelId; label: string; applet: string }[] = [
  { id: 'network', label: 'Sieć', applet: 'ncpa.cpl' },
  { id: 'power', label: 'Zasilanie', applet: 'powercfg.cpl' },
  { id: 'sound', label: 'Dźwięk', applet: 'mmsys.cpl' },
  { id: 'programs', label: 'Programy', applet: 'appwiz.cpl' },
  { id: 'system', label: 'System', applet: 'sysdm.cpl' },
];

type SafetyTabId = 'backups' | 'rescue' | 'logs';

function resolveSafetyTab(subTab?: string): SafetyTabId | null {
  switch (subTab) {
    case 'backups':
      return 'backups';
    case 'rescue':
      return 'rescue';
    case 'logs':
      return 'logs';
    default:
      return null;
  }
}

const BACKUP_TYPE_LABELS: Record<BackupEntryType, string> = {
  tweak: 'Optymalizacja',
  network: 'Sieć',
  dns: 'DNS',
  startup: 'Autostart',
  service: 'Usługa',
  'game-config': 'Gra',
  profile: 'Profil',
  'restore-point': 'Punkt Windows',
};

const LOG_MODULE_LABELS: Record<ActionLogModule, string> = {
  system: 'System',
  gaming: 'Gaming',
  games: 'Gry',
  disk: 'Dysk',
  network: 'Sieć',
  startup: 'Autostart',
  backup: 'Kopia',
  rescue: 'Ratunek',
  profile: 'Profil',
};

function getLogStatusMeta(status: ActionLogStatus): {
  label: string;
  tone: 'accent' | 'warning' | 'danger' | 'info';
} {
  switch (status) {
    case 'success':
      return { label: 'Sukces', tone: 'accent' };
    case 'warning':
      return { label: 'Uwaga', tone: 'warning' };
    case 'error':
      return { label: 'Błąd', tone: 'danger' };
    default:
      return { label: 'Info', tone: 'info' };
  }
}

function summarizePreviousState(state: Record<string, unknown>): string {
  const entries = Object.entries(state);
  if (entries.length === 0) return 'Domyślny stan sprzed zmiany';
  return entries
    .slice(0, 3)
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(' • ');
}

function formatBackupCount(count: number): string {
  if (count === 1) return '1 zmiana';
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) {
    return `${count} zmiany`;
  }
  return `${count} zmian`;
}

export function SafetyPage(props: ModulePageProps) {
  const {
    isAdmin,
    onNotify,
    onRequestAdmin,
    onRefreshTelemetry,
    initialSubTab,
    onRequireAdmin,
  } = props;

  const [activeTab, setActiveTab] = useState<SafetyTabId>(
    () => resolveSafetyTab(initialSubTab) ?? 'backups'
  );

  useEffect(() => {
    const mapped = resolveSafetyTab(initialSubTab);
    if (mapped) setActiveTab(mapped);
  }, [initialSubTab]);

  // Tab 1: Backups & Watchdog
  const [backups, setBackups] = useState<BackupEntry[]>([]);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [watchdog, setWatchdog] = useState<WatchdogStatus | null>(null);
  const [creatingRestorePoint, setCreatingRestorePoint] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [restoringAll, setRestoringAll] = useState(false);
  const [confirmRestoreAll, setConfirmRestoreAll] = useState(false);
  const [resettingWatchdog, setResettingWatchdog] = useState(false);

  // Tab 2: Rescue Toolkit
  const [runningRescueId, setRunningRescueId] = useState<string | null>(null);
  const [terminalOutput, setTerminalOutput] = useState<{
    command: string;
    timestamp: string;
    success: boolean;
    text: string;
  } | null>(null);

  // Tab 3: Audit Logs
  const [logs, setLogs] = useState<ActionLogEntry[]>([]);
  const [logsLoaded, setLogsLoaded] = useState(false);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logStatusFilter, setLogStatusFilter] = useState<'all' | ActionLogStatus>('all');
  const [logModuleFilter, setLogModuleFilter] = useState<'all' | ActionLogModule>('all');
  const [logSearch, setLogSearch] = useState('');

  const promptAdmin = useCallback(
    (featureName: string) => {
      if (onRequireAdmin) {
        onRequireAdmin(featureName);
      } else {
        onNotify(`${featureName} wymaga uprawnień Administratora.`, 'warning');
        onRequestAdmin();
      }
    },
    [onNotify, onRequestAdmin, onRequireAdmin]
  );

  const loadBackupsAndWatchdog = useCallback(async () => {
    setBackupsLoading(true);
    try {
      const [bk, wd] = await Promise.all([
        window.fpsmax.getBackups(),
        window.fpsmax.getWatchdogStatus().catch(() => null),
      ]);
      setBackups(bk);
      if (wd) setWatchdog(wd);
    } catch (err) {
      onNotify(
        `Błąd wczytywania kopii zapasowych: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setBackupsLoading(false);
    }
  }, [onNotify]);

  const loadLogs = useCallback(async () => {
    setLogsLoading(true);
    try {
      const list = await window.fpsmax.getActionLogs();
      setLogs(list);
      setLogsLoaded(true);
    } catch (err) {
      onNotify(
        `Błąd wczytywania dziennika akcji: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setLogsLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadBackupsAndWatchdog();
  }, [loadBackupsAndWatchdog]);

  useEffect(() => {
    if (activeTab === 'logs' && !logsLoaded && !logsLoading) {
      void loadLogs();
    }
  }, [activeTab, logsLoaded, logsLoading, loadLogs]);

  // --- Handlers: Backups ---

  const handleCreateRestorePoint = async () => {
    if (!isAdmin) {
      promptAdmin('Punkt przywracania Windows');
      return;
    }
    setCreatingRestorePoint(true);
    try {
      const res = await window.fpsmax.createRestorePoint('FPSMAX — Punkt bezpieczeństwa');
      if (res.requiresAdmin) {
        promptAdmin('Punkt przywracania Windows');
      } else {
        onNotify(res.message, res.success ? 'success' : 'warning');
        await loadBackupsAndWatchdog();
      }
    } catch (err) {
      onNotify(
        `Błąd tworzenia punktu przywracania: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setCreatingRestorePoint(false);
    }
  };

  const handleRestoreOne = async (entry: BackupEntry) => {
    setRestoringId(entry.id);
    try {
      const res = await window.fpsmax.restoreBackup(entry.id);
      if (res.requiresAdmin) {
        promptAdmin(`Przywracanie: ${entry.label}`);
      } else {
        onNotify(res.message, res.success ? 'success' : 'warning');
        await loadBackupsAndWatchdog();
        onRefreshTelemetry?.();
      }
    } catch (err) {
      onNotify(
        `Błąd przywracania kopii: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setRestoringId(null);
    }
  };

  const handleConfirmRestoreAll = async () => {
    setConfirmRestoreAll(false);
    setRestoringAll(true);
    try {
      const res = await window.fpsmax.restoreAllBackups();
      onNotify(res.message, res.success ? 'success' : 'warning');
      await loadBackupsAndWatchdog();
      onRefreshTelemetry?.();
    } catch (err) {
      onNotify(
        `Błąd przywracania wszystkich zmian: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setRestoringAll(false);
    }
  };

  const handleResetWatchdog = async () => {
    setResettingWatchdog(true);
    try {
      const res = await window.fpsmax.resetWatchdogBlocks();
      onNotify(res.message, res.success ? 'success' : 'warning');
      await loadBackupsAndWatchdog();
    } catch (err) {
      onNotify(
        `Błąd resetowania Watchdoga: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setResettingWatchdog(false);
    }
  };

  // --- Handlers: Rescue Toolkit ---

  const runRescueAction = async (
    id: string,
    commandLabel: string,
    needsAdmin: boolean,
    fn: () => Promise<ActionResult & { filePath?: string }>
  ) => {
    if (needsAdmin && !isAdmin) {
      promptAdmin(commandLabel);
      return;
    }
    setRunningRescueId(id);
    setTerminalOutput({
      command: commandLabel,
      timestamp: new Date().toISOString(),
      success: true,
      text: `Uruchamianie: ${commandLabel}…\nProszę czekać.`,
    });
    try {
      const res = await fn();
      const outputLines = [
        res.message,
        res.filePath ? `Plik: ${res.filePath}` : '',
        res.details ? `\n${res.details}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      setTerminalOutput({
        command: commandLabel,
        timestamp: new Date().toISOString(),
        success: res.success,
        text: outputLines,
      });
      onNotify(res.message, res.success ? 'success' : 'warning');
      if (logsLoaded) void loadLogs();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Nieznany błąd wykonania.';
      setTerminalOutput({
        command: commandLabel,
        timestamp: new Date().toISOString(),
        success: false,
        text: `BŁĄD: ${msg}`,
      });
      onNotify(msg, 'error');
    } finally {
      setRunningRescueId(null);
    }
  };

  // --- Derived ---

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    return logs.filter((entry) => {
      if (logStatusFilter !== 'all' && entry.status !== logStatusFilter) return false;
      if (logModuleFilter !== 'all' && entry.module !== logModuleFilter) return false;
      if (!q) return true;
      return (
        entry.action.toLowerCase().includes(q) ||
        entry.details.toLowerCase().includes(q) ||
        entry.module.toLowerCase().includes(q)
      );
    });
  }, [logs, logStatusFilter, logModuleFilter, logSearch]);

  const activeBackupsCount = useMemo(
    () => backups.filter((b) => !b.restored && b.type !== 'restore-point').length,
    [backups]
  );

  const lastRestorePoint = useMemo(
    () => backups.find((b) => b.type === 'restore-point') ?? null,
    [backups]
  );

  const tabs = useMemo(
    () => [
      {
        id: 'backups',
        label: 'Kopie zapasowe',
        count: activeBackupsCount,
      },
      { id: 'rescue', label: 'Naprawa Windows' },
      { id: 'logs', label: 'Dziennik' },
    ],
    [activeBackupsCount]
  );

  return (
    <div className="animate-view-enter space-y-6">
      {/* Clean Borderless Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-[30px] font-bold leading-tight tracking-tight text-[var(--text-primary)]">
            Bezpieczeństwo
          </h1>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">
            Cofanie zmian, naprawa Windows i historia działań.
          </p>
        </div>

        <Button
          variant="primary"
          size="md"
          loading={creatingRestorePoint}
          onClick={handleCreateRestorePoint}
        >
          <Shield className="h-4 w-4" />
          Utwórz punkt przywracania
        </Button>
      </div>

      <SubTabs
        tabs={tabs}
        active={activeTab}
        onChange={(id) => setActiveTab(id as SafetyTabId)}
      />

      {/* TAB 1: BACKUPS & TRUST CENTER */}
      {activeTab === 'backups' && (
        <div className="space-y-5">
          {/* Calm Trust Center Status Strip */}
          <Card className="p-6 space-y-5">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/[0.06] text-[var(--text-secondary)]">
                  <ShieldCheck className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-base font-semibold text-[var(--text-primary)]">
                    Centrum ochrony
                  </h2>
                  <p className="text-sm text-[var(--text-secondary)]">
                    Każda zmiana wprowadzona przez FPSMAX ma zapisaną kopię i cofnięcie 1 kliknięciem.
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                <Button
                  variant="danger"
                  size="sm"
                  loading={restoringAll}
                  disabled={activeBackupsCount === 0}
                  onClick={() => setConfirmRestoreAll(true)}
                >
                  <RotateCcw className="h-4 w-4" />
                  Przywróć wszystko
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              <div className="rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.07))] bg-white/[0.02] p-4 space-y-1">
                <div className="text-xs text-[var(--text-secondary)]">Aktywne kopie zmian</div>
                <div className="font-mono text-lg font-semibold tabular-nums text-[var(--text-primary)]">
                  {formatBackupCount(activeBackupsCount)}
                </div>
                <div className="text-sm text-[var(--text-secondary)]">100% odwracalne</div>
              </div>

              <div className="rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.07))] bg-white/[0.02] p-4 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-[var(--text-secondary)]">System Watchdog</span>
                  <Badge
                    tone={
                      watchdog?.disabledSteps.length
                        ? 'warning'
                        : watchdog?.enabled !== false
                          ? 'accent'
                          : 'neutral'
                    }
                  >
                    {watchdog?.disabledSteps.length
                      ? `Blokady: ${watchdog.disabledSteps.length}`
                      : watchdog?.enabled !== false
                        ? 'Aktywny'
                        : 'Wyłączony'}
                  </Badge>
                </div>
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <span className="text-sm text-[var(--text-primary)] truncate">
                    {watchdog?.disabledSteps.length
                      ? `Pomijane: ${watchdog.disabledSteps.join(', ')}`
                      : 'Ochrona stabilności bez błędów'}
                  </span>
                  {watchdog && watchdog.disabledSteps.length > 0 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      loading={resettingWatchdog}
                      onClick={handleResetWatchdog}
                    >
                      Resetuj
                    </Button>
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.07))] bg-white/[0.02] p-4 space-y-1">
                <div className="text-xs text-[var(--text-secondary)]">Ostatni punkt przywracania</div>
                <div className="text-[15px] font-medium text-[var(--text-primary)]">
                  {lastRestorePoint
                    ? formatDateTime(lastRestorePoint.timestamp)
                    : 'Brak punktu Windows'}
                </div>
                <div className="text-sm text-[var(--text-secondary)]">
                  {lastRestorePoint
                    ? 'Gotowy do przywrócenia systemu'
                    : 'Zalecane przed większymi zmianami'}
                </div>
              </div>
            </div>
          </Card>

          <Card className="overflow-hidden">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle,rgba(255,255,255,0.07))] px-5 py-3.5">
              <span className="text-sm font-medium text-[var(--text-primary)]">
                Historia zmian ({backups.length})
              </span>
              <Button
                variant="ghost"
                size="sm"
                onClick={loadBackupsAndWatchdog}
                loading={backupsLoading}
              >
                <RefreshCw className="h-4 w-4" />
                Odśwież
              </Button>
            </div>

            {backupsLoading && backups.length === 0 ? (
              <div className="py-12 text-center text-sm text-[var(--text-secondary)]">
                Wczytywanie kopii zapasowych…
              </div>
            ) : backups.length === 0 ? (
              <div className="py-12 text-center text-sm text-[var(--text-secondary)]">
                Brak zapisanych zmian. Gdy włączysz dowolną optymalizację, jej kopia pojawi się tutaj.
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-subtle,rgba(255,255,255,0.05))]">
                {backups.map((entry) => (
                  <div
                    key={entry.id}
                    className="flex flex-wrap items-center justify-between gap-4 px-5 py-4 hover:bg-white/[0.02] transition-colors"
                    title={`Poprzedni stan: ${summarizePreviousState(entry.previousState)}`}
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span className="text-[15px] font-medium text-[var(--text-primary)]">
                          {entry.label}
                        </span>
                        <Badge tone="neutral">
                          {BACKUP_TYPE_LABELS[entry.type] ?? entry.type}
                        </Badge>
                        {entry.restored && <Badge tone="accent">Przywrócono</Badge>}
                      </div>
                      <p className="text-[13.5px] text-[var(--text-secondary)]">
                        {entry.description}
                        <span className="text-[var(--text-muted)]">
                          {' '}• {formatDateTime(entry.timestamp)}
                        </span>
                      </p>
                    </div>

                    {entry.type !== 'restore-point' && (
                      <Button
                        variant={entry.restored ? 'ghost' : 'secondary'}
                        size="sm"
                        disabled={Boolean(entry.restored)}
                        loading={restoringId === entry.id}
                        onClick={() => handleRestoreOne(entry)}
                      >
                        <RotateCcw className="h-4 w-4" />
                        {entry.restored ? 'Przywrócono' : 'Przywróć'}
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>
      )}

      {/* TAB 2: RESCUE TOOLKIT */}
      {activeTab === 'rescue' && (
        <div className="space-y-5">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            <Card className="p-5 flex flex-col justify-between gap-5">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/[0.06] text-[var(--text-secondary)]">
                    <ShieldCheck className="h-5 w-5" />
                  </div>
                  {!isAdmin && <Badge tone="warning">Admin</Badge>}
                </div>
                <h3 className="text-base font-semibold text-[var(--text-primary)]">
                  Weryfikacja plików (SFC)
                </h3>
                <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
                  Skanuje i automatycznie naprawia uszkodzone pliki systemowe Windows.
                </p>
              </div>
              <Button
                variant="secondary"
                size="md"
                className="w-full justify-center"
                loading={runningRescueId === 'sfc'}
                disabled={runningRescueId !== null && runningRescueId !== 'sfc'}
                onClick={() =>
                  runRescueAction('sfc', 'sfc /scannow', true, () =>
                    window.fpsmax.runSfcScan()
                  )
                }
              >
                <Wrench className="h-4 w-4" />
                Uruchom SFC
              </Button>
            </Card>

            <Card className="p-5 flex flex-col justify-between gap-5">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/[0.06] text-[var(--text-secondary)]">
                    <FolderSync className="h-5 w-5" />
                  </div>
                  {!isAdmin && <Badge tone="warning">Admin</Badge>}
                </div>
                <h3 className="text-base font-semibold text-[var(--text-primary)]">
                  Naprawa obrazu (DISM)
                </h3>
                <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
                  Naprawia obraz systemu Windows w przypadku błędów aktualizacji lub plików jądra.
                </p>
              </div>
              <Button
                variant="secondary"
                size="md"
                className="w-full justify-center"
                loading={runningRescueId === 'dism'}
                disabled={runningRescueId !== null && runningRescueId !== 'dism'}
                onClick={() =>
                  runRescueAction('dism', 'DISM /RestoreHealth', true, () =>
                    window.fpsmax.runDismRepair()
                  )
                }
              >
                <Wrench className="h-4 w-4" />
                Uruchom DISM
              </Button>
            </Card>

            <Card className="p-5 flex flex-col justify-between gap-5">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400">
                    <RefreshCw className="h-5 w-5" />
                  </div>
                </div>
                <h3 className="text-base font-semibold text-[var(--text-primary)]">
                  Restart Eksploratora
                </h3>
                <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
                  Natychmiast odświeża pasek zadań, pulpit i menu Start bez ponownego uruchamiania PC.
                </p>
              </div>
              <Button
                variant="secondary"
                size="md"
                className="w-full justify-center"
                loading={runningRescueId === 'explorer'}
                disabled={runningRescueId !== null && runningRescueId !== 'explorer'}
                onClick={() =>
                  runRescueAction('explorer', 'Restart explorer.exe', false, () =>
                    window.fpsmax.restartExplorer()
                  )
                }
              >
                <RefreshCw className="h-4 w-4" />
                Restartuj
              </Button>
            </Card>

            <Card className="p-5 flex flex-col justify-between gap-5">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/[0.06] text-[var(--text-secondary)]">
                    <Image className="h-5 w-5" />
                  </div>
                </div>
                <h3 className="text-base font-semibold text-[var(--text-primary)]">
                  Odbudowa cache ikon
                </h3>
                <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
                  Naprawia puste lub białe ikony na pulpicie i pasku zadań.
                </p>
              </div>
              <Button
                variant="secondary"
                size="md"
                className="w-full justify-center"
                loading={runningRescueId === 'icons'}
                disabled={runningRescueId !== null && runningRescueId !== 'icons'}
                onClick={() =>
                  runRescueAction('icons', 'Odbudowa cache ikon', false, () =>
                    window.fpsmax.rebuildIconCache()
                  )
                }
              >
                <ListChecks className="h-4 w-4" />
                Odbuduj ikony
              </Button>
            </Card>

            <Card className="p-5 flex flex-col justify-between gap-5">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/[0.06] text-[var(--text-secondary)]">
                    <RotateCcw className="h-5 w-5" />
                  </div>
                  {!isAdmin && <Badge tone="warning">Admin</Badge>}
                </div>
                <h3 className="text-base font-semibold text-[var(--text-primary)]">
                  Reset Windows Update
                </h3>
                <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
                  Bezpiecznie resetuje usługi i cache aktualizacji (SoftwareDistribution / catroot2), naprawiając zablokowane aktualizacje.
                </p>
              </div>
              <Button
                variant="secondary"
                size="md"
                className="w-full justify-center"
                loading={runningRescueId === 'wu-reset'}
                disabled={runningRescueId !== null && runningRescueId !== 'wu-reset'}
                onClick={() =>
                  runRescueAction('wu-reset', 'Reset Windows Update', true, () =>
                    window.fpsmax.resetWindowsUpdate()
                  )
                }
              >
                <RotateCcw className="h-4 w-4" />
                Resetuj Windows Update
              </Button>
            </Card>

            <Card className="p-5 flex flex-col justify-between gap-5">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/[0.06] text-[var(--text-secondary)]">
                    <Package className="h-5 w-5" />
                  </div>
                </div>
                <h3 className="text-base font-semibold text-[var(--text-primary)]">
                  Napraw WinGet
                </h3>
                <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
                  Resetuje źródła pakietów WinGet i ponownie rejestruje App Installer w Windows.
                </p>
              </div>
              <Button
                variant="secondary"
                size="md"
                className="w-full justify-center"
                loading={runningRescueId === 'winget-repair'}
                disabled={runningRescueId !== null && runningRescueId !== 'winget-repair'}
                onClick={() =>
                  runRescueAction('winget-repair', 'Naprawa WinGet', false, () =>
                    window.fpsmax.repairWinget()
                  )
                }
              >
                <Wrench className="h-4 w-4" />
                Napraw WinGet
              </Button>
            </Card>

            <Card className="p-5 flex flex-col justify-between gap-5 lg:col-span-3">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-start gap-3.5">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)]">
                    <FileText className="h-5 w-5" />
                  </div>
                  <div className="space-y-1">
                    <h3 className="text-base font-semibold text-[var(--text-primary)]">
                      Raport diagnostyczny PC
                    </h3>
                    <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
                      Zapisuje pełny raport konfiguracji sprzętu, dysków, BIOS/UEFI i ostatnich akcji FPSMAX do pliku.
                    </p>
                  </div>
                </div>
                <Button
                  variant="primary"
                  size="md"
                  className="shrink-0"
                  loading={runningRescueId === 'report'}
                  disabled={runningRescueId !== null && runningRescueId !== 'report'}
                  onClick={() =>
                    runRescueAction('report', 'Eksport raportu diagnostycznego', false, () =>
                      window.fpsmax.exportDiagnosticReport()
                    )
                  }
                >
                  <Download className="h-4 w-4" />
                  Eksportuj raport
                </Button>
              </div>
            </Card>
          </div>

          {terminalOutput && (
            <Card className="overflow-hidden border-white/10 bg-black/30">
              <div className="flex items-center justify-between border-b border-white/[0.07] bg-white/[0.02] px-5 py-3">
                <div className="flex items-center gap-2.5 text-sm">
                  <Terminal className="h-4 w-4 text-[var(--accent)]" />
                  <span className="font-mono font-medium text-[var(--text-primary)]">
                    {terminalOutput.command}
                  </span>
                  <Badge tone={terminalOutput.success ? 'accent' : 'danger'}>
                    {runningRescueId
                      ? 'Wykonywanie…'
                      : terminalOutput.success
                        ? 'Gotowe'
                        : 'Błąd'}
                  </Badge>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setTerminalOutput(null)}
                >
                  Zamknij
                </Button>
              </div>
              <pre className="max-h-64 overflow-auto p-5 font-mono text-sm leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap">
                {terminalOutput.text}
              </pre>
            </Card>
          )}

          {/* Classic Windows Control Panels Quick-Launch Strip */}
          <Card className="p-5 space-y-3.5">
            <div className="flex items-center gap-2.5">
              <AppWindow className="h-4 w-4 text-[var(--accent)]" />
              <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">
                Klasyczne panele Windows
              </h3>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              {LEGACY_PANELS.map((panel) => (
                <button
                  key={panel.id}
                  type="button"
                  onClick={async () => {
                    try {
                      const res = await window.fpsmax.openLegacyPanel(panel.id);
                      if (!res.success) {
                        onNotify(res.message, 'warning');
                      }
                    } catch {
                      onNotify(`Nie udało się otworzyć panelu ${panel.applet}.`, 'error');
                    }
                  }}
                  className="inline-flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 text-sm text-[var(--text-primary)] hover:border-[rgba(var(--accent-rgb),0.45)] transition-colors"
                >
                  <span className="font-medium">{panel.label}</span>
                  <span className="font-mono text-xs text-[var(--text-muted)]">
                    {panel.applet}
                  </span>
                  <ExternalLink className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                </button>
              ))}
            </div>
          </Card>
        </div>
      )}

      {/* TAB 3: AUDIT LOGS */}
      {activeTab === 'logs' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[240px]">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={logSearch}
                onChange={(e) => setLogSearch(e.target.value)}
                placeholder="Szukaj w dzienniku akcji…"
                className="h-10 w-full rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-[var(--bg-surface)] pl-10 pr-4 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[rgba(var(--accent-rgb),0.55)] focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={logModuleFilter}
                onChange={(e) =>
                  setLogModuleFilter(e.target.value as 'all' | ActionLogModule)
                }
                className="h-10 rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] focus:border-[rgba(var(--accent-rgb),0.55)] focus:outline-none"
              >
                <option value="all" className="bg-[var(--bg-popover)]">
                  Wszystkie moduły
                </option>
                {(Object.keys(LOG_MODULE_LABELS) as ActionLogModule[]).map((mod) => (
                  <option key={mod} value={mod} className="bg-[var(--bg-popover)]">
                    {LOG_MODULE_LABELS[mod]}
                  </option>
                ))}
              </select>

              <Button
                variant="secondary"
                size="md"
                onClick={loadLogs}
                loading={logsLoading}
              >
                <RefreshCw className="h-4 w-4" />
                Odśwież
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'all', label: 'Wszystkie' },
                { id: 'success', label: 'Sukces' },
                { id: 'warning', label: 'Uwagi' },
                { id: 'error', label: 'Błędy' },
                { id: 'info', label: 'Info' },
              ] as { id: 'all' | ActionLogStatus; label: string }[]
            ).map((chip) => (
              <button
                key={chip.id}
                type="button"
                onClick={() => setLogStatusFilter(chip.id)}
                className={cn(
                  'rounded-lg border px-3.5 py-1.5 text-sm font-medium transition-colors',
                  logStatusFilter === chip.id
                    ? 'border-[rgba(var(--accent-rgb),0.55)] bg-white/[0.09] text-[var(--text-primary)]'
                    : 'border-[var(--border-subtle,rgba(255,255,255,0.08))] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                )}
              >
                {chip.label}
              </button>
            ))}
          </div>

          <Card className="divide-y divide-[var(--border-subtle,rgba(255,255,255,0.05))]">
            {logsLoading && logs.length === 0 ? (
              <div className="py-12 text-center text-sm text-[var(--text-secondary)]">
                Wczytywanie dziennika akcji…
              </div>
            ) : filteredLogs.length === 0 ? (
              <div className="py-12 text-center text-sm text-[var(--text-secondary)]">
                Brak wpisów w dzienniku dla wybranych filtrów.
              </div>
            ) : (
              filteredLogs.map((entry) => {
                const statusMeta = getLogStatusMeta(entry.status);
                return (
                  <div
                    key={entry.id}
                    className="flex flex-col gap-1.5 px-5 py-4 sm:flex-row sm:items-start sm:justify-between hover:bg-white/[0.02] transition-colors"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span className="text-[15px] font-medium text-[var(--text-primary)]">
                          {entry.action}
                        </span>
                        <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                        <span className="text-xs text-[var(--text-muted)]">
                          {LOG_MODULE_LABELS[entry.module] ?? entry.module}
                        </span>
                      </div>
                      {entry.details && (
                        <p className="text-[13.5px] text-[var(--text-secondary)]">{entry.details}</p>
                      )}
                    </div>
                    <span className="shrink-0 font-mono text-xs tabular-nums text-[var(--text-muted)]">
                      {formatDateTime(entry.timestamp)}
                    </span>
                  </div>
                );
              })
            )}
          </Card>
        </div>
      )}

      {/* Confirm Restore All Backups */}
      <ConfirmModal
        open={confirmRestoreAll}
        title="Przywrócić wszystkie zmiany FPSMAX?"
        description={`Wszystkie aktywne kopie zapasowe (${activeBackupsCount}) zostaną przywrócone do pierwotnego stanu systemu Windows.`}
        confirmLabel="Przywróć wszystko"
        cancelLabel="Anuluj"
        danger
        onConfirm={handleConfirmRestoreAll}
        onCancel={() => setConfirmRestoreAll(false)}
      />
    </div>
  );
}

export default SafetyPage;
