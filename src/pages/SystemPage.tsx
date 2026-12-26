import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CalendarClock,
  Check,
  Fan,
  Flame,
  Lock,
  MemoryStick,
  Pause,
  Play,
  Power,
  RefreshCw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Trash2,
  XCircle,
  Zap,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  ProgressBar,
  SubTabs,
  Switch,
  type ModulePageProps,
} from '../components/ui';
import { cn, formatBytes } from '../lib/format';
import {
  MANAGED_SERVICES_CATALOG,
  TELEMETRY_TASKS_CATALOG,
} from '../shared/tweaks-catalog';
import type {
  BackgroundCleanupCategory,
  BackgroundCleanupTarget,
  BiosHardwareInfo,
  CloseBackgroundBatchResult,
  DebloatAppInfo,
  GpuLiveStats,
  ProcessInfo,
  ProcessPriorityLevel,
  RamBoostResult,
  StartupItem,
  StartupSource,
  TelemetryTaskItem,
  WindowsServiceInfo,
} from '../shared/types';

type SystemTabId = 'startup' | 'processes' | 'cleanup' | 'services' | 'debloat' | 'hardware';
type ServicesSubMode = 'services' | 'tasks';
type StartupFilter = 'all' | StartupSource;
type ServiceCategoryFilter = 'all' | WindowsServiceInfo['category'];
type CleanupFilter = 'all' | BackgroundCleanupCategory;

const STARTUP_SOURCE_LABELS: Record<StartupSource, string> = {
  hkcu: 'HKCU',
  hklm: 'HKLM',
  folder: 'Folder',
  'scheduled-task': 'Harmonogram',
};

function resolveSystemTab(subTab?: string): SystemTabId | null {
  switch (subTab) {
    case 'startup':
      return 'startup';
    case 'processes':
    case 'ram':
      return 'processes';
    case 'cleanup':
    case 'background':
      return 'cleanup';
    case 'services':
    case 'tasks':
      return 'services';
    case 'debloat':
      return 'debloat';
    case 'bios':
    case 'hardware':
    case 'gpu':
      return 'hardware';
    default:
      return null;
  }
}

function getServiceStatusBadge(status: WindowsServiceInfo['status']): {
  label: string;
  tone: 'accent' | 'neutral' | 'warning';
} {
  switch (status) {
    case 'Running':
      return { label: 'Działa', tone: 'accent' };
    case 'Paused':
      return { label: 'Wstrzymana', tone: 'warning' };
    case 'Stopped':
      return { label: 'Zatrzymana', tone: 'neutral' };
    default:
      return { label: 'Nieznana', tone: 'neutral' };
  }
}

function normalizePriorityValue(priority: string): ProcessPriorityLevel {
  const lower = priority.toLowerCase();
  if (lower.includes('high') || lower.includes('wysok')) return 'high';
  if (lower.includes('above') || lower.includes('powy')) return 'above_normal';
  return 'normal';
}

/** Repeats `poll` while `active` and the window is visible, never two at a time. */
function usePoll(active: boolean, ms: number, poll: () => Promise<void>): void {
  useEffect(() => {
    if (!active) return;
    let inFlight = false;
    const run = async () => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      // The next round tries again, so a single failure needs no message
      await poll().catch(() => undefined);
      inFlight = false;
    };
    const id = window.setInterval(run, ms);
    document.addEventListener('visibilitychange', run);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', run);
    };
  }, [active, ms, poll]);
}

interface ProcessRowProps {
  proc: ProcessInfo;
  isBusy: boolean;
  onSetPriority: (proc: ProcessInfo, level: ProcessPriorityLevel) => void;
  onToggleSuspend: (proc: ProcessInfo) => void;
  onKill: (proc: ProcessInfo) => void;
}

// Every refresh brings new objects, but most rows show the same values as before
const sameRow = (a: ProcessRowProps, b: ProcessRowProps): boolean =>
  a.isBusy === b.isBusy &&
  a.onSetPriority === b.onSetPriority &&
  a.onToggleSuspend === b.onToggleSuspend &&
  a.onKill === b.onKill &&
  (Object.keys({ ...a.proc, ...b.proc }) as (keyof ProcessInfo)[]).every(
    (key) => a.proc[key] === b.proc[key]
  );

const ProcessRow = memo(function ProcessRow({
  proc,
  isBusy,
  onSetPriority,
  onToggleSuspend,
  onKill,
}: ProcessRowProps) {
  const isProtected = proc.isSystem || !proc.canKill;

  return (
    <tr
            className="hover:bg-white/[0.02] transition-colors"
      title={`PID: ${proc.pid}${proc.path ? ` • ${proc.path}` : ''}`}
    >
      <td className="py-3.5 px-5">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="font-medium text-[var(--text-primary)] truncate max-w-[220px]">
            {proc.name}
          </span>
          {isProtected && (
            <Badge tone="info">
              <span className="inline-flex items-center gap-1">
                <Lock className="h-3 w-3" />
                Chroniony
              </span>
            </Badge>
          )}
          {proc.suspended && (
            <Badge tone="warning">Wstrzymany</Badge>
          )}
        </div>
      </td>
      <td className="py-3.5 px-4 text-right font-mono font-semibold tabular-nums text-[var(--text-primary)] whitespace-nowrap">
        {formatBytes(proc.memoryBytes)}
      </td>
      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[var(--text-primary)] whitespace-nowrap">
        {proc.cpuPercent.toFixed(1)}%
      </td>
      <td className="py-3.5 px-4 whitespace-nowrap">
        {isProtected ? (
          <span className="text-sm text-[var(--text-muted)]">System</span>
        ) : (
          <select
            value={normalizePriorityValue(proc.priority)}
            disabled={isBusy}
            onChange={(e) =>
              onSetPriority(
                proc,
                e.target.value as ProcessPriorityLevel
              )
            }
            className="rounded-lg border border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-black/35 px-2.5 py-1.5 text-sm text-[var(--text-primary)] focus:border-[rgba(var(--accent-rgb),0.55)] focus:outline-none"
          >
            <option value="normal" className="bg-[var(--bg-popover)]">
              Normalny
            </option>
            <option value="above_normal" className="bg-[var(--bg-popover)]">
              Powyżej norm.
            </option>
            <option value="high" className="bg-[var(--bg-popover)]">
              Wysoki
            </option>
          </select>
        )}
      </td>
      <td className="py-3.5 px-5 text-right whitespace-nowrap">
        <div className="inline-flex items-center gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            disabled={isProtected || isBusy}
            onClick={() => onToggleSuspend(proc)}
          >
            {proc.suspended ? (
              <>
                <Play className="h-4 w-4 text-[var(--accent)]" />
                Wznów
              </>
            ) : (
              <>
                <Pause className="h-4 w-4" />
                Wstrzymaj
              </>
            )}
          </Button>
          <Button
            variant="danger"
            size="sm"
            disabled={isProtected || isBusy}
            onClick={() => onKill(proc)}
          >
            <XCircle className="h-4 w-4" />
            Zakończ
          </Button>
        </div>
      </td>
    </tr>
  );
}, sameRow);

export function SystemPage(props: ModulePageProps & { only?: 'debloat' }) {
  const {
    isAdmin,
    onNotify,
    onRequestAdmin,
    onRefreshTelemetry,
    initialSubTab,
    onRecordImpact,
    onRequireAdmin,
    only,
  } = props;

  const [activeTab, setActiveTab] = useState<SystemTabId>(
    () => only ?? resolveSystemTab(initialSubTab) ?? 'startup'
  );

  const [servicesSubMode, setServicesSubMode] = useState<ServicesSubMode>(
    () => (initialSubTab === 'tasks' ? 'tasks' : 'services')
  );

  useEffect(() => {
    if (only) return;
    const mapped = resolveSystemTab(initialSubTab);
    if (mapped) setActiveTab(mapped);
    if (initialSubTab === 'tasks') setServicesSubMode('tasks');
  }, [only, initialSubTab]);

  // Tab 1: Startup
  const [startupItems, setStartupItems] = useState<StartupItem[]>([]);
  const [startupLoading, setStartupLoading] = useState(false);
  const [startupFilter, setStartupFilter] = useState<StartupFilter>('all');
  const [startupSearch, setStartupSearch] = useState('');
  const [togglingStartupId, setTogglingStartupId] = useState<string | null>(null);

  // Tab 2: Processes & RAM
  const [processes, setProcesses] = useState<ProcessInfo[]>([]);
  const [processesLoaded, setProcessesLoaded] = useState(false);
  const [processesLoading, setProcessesLoading] = useState(false);
  const [processSearch, setProcessSearch] = useState('');
  const [processSort, setProcessSort] = useState<'memory' | 'cpu'>('memory');
  const processTable = useRef<HTMLTableSectionElement>(null);
  const processOrder = useRef<{ view: string; pids: number[] }>({ view: '', pids: [] });
  const [boostingRam, setBoostingRam] = useState(false);
  const [lastRamBoost, setLastRamBoost] = useState<RamBoostResult | null>(null);
  const [busyPid, setBusyPid] = useState<number | null>(null);
  const [pendingKillProc, setPendingKillProc] = useState<ProcessInfo | null>(null);

  // Tab 2B: Background Cleanup (Updaters & Heavy Processes)
  const [cleanupTargets, setCleanupTargets] = useState<BackgroundCleanupTarget[]>([]);
  const [cleanupLoaded, setCleanupLoaded] = useState(false);
  const [cleanupLoading, setCleanupLoading] = useState(false);
  const [cleanupFilter, setCleanupFilter] = useState<CleanupFilter>('all');
  const [selectedCleanupNames, setSelectedCleanupNames] = useState<string[]>([]);
  const [boostRamAfterCleanup, setBoostRamAfterCleanup] = useState(true);
  const [closingCleanup, setClosingCleanup] = useState(false);
  const [confirmCleanupBatch, setConfirmCleanupBatch] = useState(false);
  const [lastCleanupResult, setLastCleanupResult] =
    useState<CloseBackgroundBatchResult | null>(null);

  // Tab 3: Windows Services & Telemetry Scheduled Tasks
  const [services, setServices] = useState<WindowsServiceInfo[]>([]);
  const [servicesLoaded, setServicesLoaded] = useState(false);
  const [servicesLoading, setServicesLoading] = useState(false);
  const [serviceFilter, setServiceFilter] = useState<ServiceCategoryFilter>('all');
  const [updatingServiceName, setUpdatingServiceName] = useState<string | null>(null);
  const [telemetryTasks, setTelemetryTasks] = useState<TelemetryTaskItem[]>([]);
  const [tasksLoaded, setTasksLoaded] = useState(false);
  const [tasksLoading, setTasksLoading] = useState(false);
  const [togglingTaskPath, setTogglingTaskPath] = useState<string | null>(null);
  const [disablingAllTasks, setDisablingAllTasks] = useState(false);

  // Tab 4: Debloat Windows
  const [debloatApps, setDebloatApps] = useState<DebloatAppInfo[]>([]);
  const [debloatLoaded, setDebloatLoaded] = useState(false);
  const [debloatLoading, setDebloatLoading] = useState(false);
  const [selectedPackages, setSelectedPackages] = useState<string[]>([]);
  const [confirmDebloat, setConfirmDebloat] = useState(false);
  const [removingDebloat, setRemovingDebloat] = useState(false);

  // Tab 5: BIOS / UEFI & Live GPU
  const [biosInfo, setBiosInfo] = useState<BiosHardwareInfo | null>(null);
  const [gpuStats, setGpuStats] = useState<GpuLiveStats[]>([]);
  const [hardwareLoading, setHardwareLoading] = useState(false);
  const [hardwareLoaded, setHardwareLoaded] = useState(false);
  const [confirmUefiReboot, setConfirmUefiReboot] = useState(false);
  const [rebootingUefi, setRebootingUefi] = useState(false);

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

  const loadStartupItems = useCallback(async () => {
    setStartupLoading(true);
    try {
      const list = await window.fpsmax.getStartupItems();
      setStartupItems(list);
    } catch (err) {
      onNotify(
        `Błąd wczytywania Autostartu: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setStartupLoading(false);
    }
  }, [onNotify]);

  const loadProcesses = useCallback(async () => {
    setProcessesLoading(true);
    try {
      const list = await window.fpsmax.getProcesses();
      setProcesses(list);
    } catch (err) {
      onNotify(
        `Błąd wczytywania listy procesów: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      // Also after a failure, or the effect below would retry in a tight loop
      setProcessesLoaded(true);
      setProcessesLoading(false);
    }
  }, [onNotify]);

  const loadCleanupTargets = useCallback(
    async (preserveSelection = false) => {
      setCleanupLoading(true);
      try {
        const list = await window.fpsmax.getBackgroundCleanupTargets();
        setCleanupTargets(list);
        setSelectedCleanupNames((prev) => {
          const available = new Set(list.map((t) => t.name));
          if (preserveSelection) {
            return prev.filter((name) => available.has(name));
          }
          return list.filter((t) => t.recommended).map((t) => t.name);
        });
      } catch (err) {
        onNotify(
          `Błąd skanowania procesów w tle: ${err instanceof Error ? err.message : 'Błąd'}`,
          'error'
        );
      } finally {
        setCleanupLoaded(true);
        setCleanupLoading(false);
      }
    },
    [onNotify]
  );

  const loadServices = useCallback(async () => {
    setServicesLoading(true);
    try {
      const list = await window.fpsmax.getManagedServices();
      setServices(list);
      setServicesLoaded(true);
    } catch (err) {
      onNotify(
        `Błąd odczytu usług Windows: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setServicesLoading(false);
    }
  }, [onNotify]);

  const loadDebloatApps = useCallback(async () => {
    setDebloatLoading(true);
    try {
      const list = await window.fpsmax.getDebloatApps();
      setDebloatApps(list);
      setDebloatLoaded(true);
    } catch (err) {
      onNotify(
        `Błąd odczytu aplikacji UWP: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setDebloatLoading(false);
    }
  }, [onNotify]);

  const loadHardware = useCallback(async () => {
    setHardwareLoading(true);
    try {
      const [bios, gpus] = await Promise.all([
        window.fpsmax.getBiosHardwareInfo(),
        window.fpsmax.getGpuStats().catch(() => [] as GpuLiveStats[]),
      ]);
      setBiosInfo(bios);
      setGpuStats(gpus);
      setHardwareLoaded(true);
    } catch (err) {
      onNotify(
        `Błąd odczytu informacji BIOS/UEFI i GPU: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setHardwareLoading(false);
    }
  }, [onNotify]);

  const loadTelemetryTasks = useCallback(async () => {
    setTasksLoading(true);
    try {
      const list = await window.fpsmax.getTelemetryTasks();
      setTelemetryTasks(list);
      setTasksLoaded(true);
    } catch (err) {
      onNotify(
        `Błąd odczytu zadań telemetrii: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setTasksLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    if (!only) void loadStartupItems();
  }, [only, loadStartupItems]);

  useEffect(() => {
    if (activeTab === 'processes' && !processesLoaded && !processesLoading) {
      void loadProcesses();
    } else if (activeTab === 'cleanup' && !cleanupLoaded && !cleanupLoading) {
      void loadCleanupTargets(false);
    } else if (activeTab === 'services') {
      if (!servicesLoaded && !servicesLoading) void loadServices();
      if (!tasksLoaded && !tasksLoading) void loadTelemetryTasks();
    } else if (activeTab === 'debloat' && !debloatLoaded && !debloatLoading) {
      void loadDebloatApps();
    } else if (activeTab === 'hardware' && !hardwareLoaded && !hardwareLoading) {
      void loadHardware();
    }
  }, [
    activeTab,
    processesLoaded,
    processesLoading,
    loadProcesses,
    cleanupLoaded,
    cleanupLoading,
    loadCleanupTargets,
    servicesLoaded,
    servicesLoading,
    loadServices,
    tasksLoaded,
    tasksLoading,
    loadTelemetryTasks,
    debloatLoaded,
    debloatLoading,
    loadDebloatApps,
    hardwareLoaded,
    hardwareLoading,
    loadHardware,
  ]);

  const pollGpu = useCallback(async () => setGpuStats(await window.fpsmax.getGpuStats()), []);
  const pollProcesses = useCallback(
    async () => setProcesses(await window.fpsmax.getProcesses()),
    []
  );
  usePoll(activeTab === 'hardware', 3000, pollGpu);
  usePoll(activeTab === 'processes' && processesLoaded, 2000, pollProcesses);

  // --- Handlers ---

  const handleToggleStartup = async (
    item: StartupItem,
    nextEnabled: boolean,
    skipUndo = false
  ) => {
    if (item.requiresAdmin && !isAdmin) {
      promptAdmin(`Autostart: ${item.name}`);
      return;
    }
    setTogglingStartupId(item.id);
    try {
      const res = await window.fpsmax.setStartupItem(item.id, nextEnabled);
      if (res.requiresAdmin) {
        promptAdmin(`Autostart: ${item.name}`);
      } else if (res.success) {
        setStartupItems((prev) =>
          prev.map((entry) =>
            entry.id === item.id ? { ...entry, enabled: nextEnabled } : entry
          )
        );
        onNotify(
          res.message,
          'success',
          skipUndo
            ? undefined
            : {
                label: 'Cofnij',
                onClick: () => void handleToggleStartup(item, !nextEnabled, true),
              }
        );
      } else {
        onNotify(res.message, 'warning');
      }
    } catch (err) {
      onNotify(
        `Nie udało się zmienić statusu Autostartu: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setTogglingStartupId(null);
    }
  };

  const handleBoostRam = async () => {
    setBoostingRam(true);
    try {
      const res = await window.fpsmax.boostRam();
      setLastRamBoost(res);
      const freedMb = Math.max(0, Math.round(res.freedBytes / (1024 * 1024)));
      if (res.success && freedMb > 0) {
        onRecordImpact?.({ ramFreedMb: freedMb });
      }
      const breakdownParts: string[] = [];
      if (res.workingSetFreedMb && res.workingSetFreedMb > 0) {
        breakdownParts.push(`Working Set: ${res.workingSetFreedMb} MB`);
      }
      if (res.standbyFreedMb && res.standbyFreedMb > 0) {
        breakdownParts.push(`Standby: ${res.standbyFreedMb} MB`);
      }
      const breakdownSuffix =
        breakdownParts.length > 0 ? ` (${breakdownParts.join(' • ')})` : '';
      onNotify(
        res.freedBytes > 0
          ? `Oczyszczono pamięć RAM — zwolniono ${formatBytes(res.freedBytes)}${breakdownSuffix}.`
          : res.message,
        res.success ? 'success' : 'warning'
      );
      if (processesLoaded) await loadProcesses();
      onRefreshTelemetry?.();
    } catch (err) {
      onNotify(
        `Błąd podczas czyszczenia RAM: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setBoostingRam(false);
    }
  };

  const handleConfirmKillProcess = async () => {
    if (!pendingKillProc) return;
    const target = pendingKillProc;
    setPendingKillProc(null);
    setBusyPid(target.pid);
    try {
      const res = await window.fpsmax.killProcess(target.pid);
      onNotify(res.message, res.success ? 'success' : 'warning');
      if (res.success) {
        setProcesses((prev) => prev.filter((p) => p.pid !== target.pid));
        onRefreshTelemetry?.();
      }
    } catch (err) {
      onNotify(
        `Nie udało się zakończyć procesu: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setBusyPid(null);
    }
  };

  const handleToggleCleanupTarget = (name: string) => {
    setSelectedCleanupNames((prev) =>
      prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name]
    );
  };

  const handleConfirmCloseBackgroundBatch = async () => {
    setConfirmCleanupBatch(false);
    if (selectedCleanupNames.length === 0) return;
    setClosingCleanup(true);
    try {
      const res = await window.fpsmax.closeBackgroundProcesses(
        selectedCleanupNames,
        boostRamAfterCleanup
      );
      setLastCleanupResult(res);
      onNotify(res.message, res.success ? 'success' : 'warning');
      if (res.success) {
        const totalFreedBytes =
          res.estimatedFreedBytes + (res.ramBoostFreedBytes ?? 0);
        const freedMb = Math.max(0, Math.round(totalFreedBytes / (1024 * 1024)));
        if (freedMb > 0) {
          onRecordImpact?.({ ramFreedMb: freedMb });
        }
        await loadCleanupTargets(false);
        if (processesLoaded) await loadProcesses();
        onRefreshTelemetry?.();
      }
    } catch (err) {
      onNotify(
        `Błąd zamykania procesów w tle: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setClosingCleanup(false);
    }
  };

  const handleToggleSuspendProcess = useCallback(async (proc: ProcessInfo) => {
    setBusyPid(proc.pid);
    try {
      const res = proc.suspended
        ? await window.fpsmax.resumeProcess(proc.pid)
        : await window.fpsmax.suspendProcess(proc.pid);
      onNotify(res.message, res.success ? 'success' : 'warning');
      if (res.success) {
        setProcesses((prev) =>
          prev.map((p) =>
            p.pid === proc.pid ? { ...p, suspended: !proc.suspended } : p
          )
        );
      }
    } catch (err) {
      onNotify(
        `Błąd wstrzymywania/wznawiania procesu: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setBusyPid(null);
    }
  }, [onNotify]);

  const handleSetPriority = useCallback(async (proc: ProcessInfo, level: ProcessPriorityLevel) => {
    setBusyPid(proc.pid);
    try {
      const res = await window.fpsmax.setProcessPriority(proc.pid, level);
      onNotify(res.message, res.success ? 'success' : 'warning');
      if (res.success) {
        setProcesses((prev) =>
          prev.map((p) => (p.pid === proc.pid ? { ...p, priority: level } : p))
        );
      }
    } catch (err) {
      onNotify(
        `Błąd zmiany priorytetu procesu: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setBusyPid(null);
    }
  }, [onNotify]);

  const handleChangeServiceStartType = async (
    service: WindowsServiceInfo,
    startType: 'Automatic' | 'Manual' | 'Disabled',
    skipUndo = false
  ) => {
    if (!isAdmin) {
      promptAdmin(`Usługa: ${service.displayName}`);
      return;
    }
    const previousStartType =
      service.startType === 'Automatic' ||
      service.startType === 'Manual' ||
      service.startType === 'Disabled'
        ? service.startType
        : null;

    setUpdatingServiceName(service.name);
    try {
      const res = await window.fpsmax.setWindowsService(service.name, startType);
      if (res.requiresAdmin) {
        promptAdmin(`Usługa: ${service.displayName}`);
      } else if (res.success) {
        setServices((prev) =>
          prev.map((s) =>
            s.name === service.name
              ? {
                  ...s,
                  startType,
                  status: startType === 'Disabled' ? 'Stopped' : s.status,
                }
              : s
          )
        );
        onNotify(
          res.message,
          'success',
          !skipUndo && previousStartType && previousStartType !== startType
            ? {
                label: 'Cofnij',
                onClick: () =>
                  void handleChangeServiceStartType(service, previousStartType, true),
              }
            : undefined
        );
      } else {
        onNotify(res.message, 'warning');
      }
    } catch (err) {
      onNotify(
        `Błąd zmiany trybu usługi: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setUpdatingServiceName(null);
    }
  };

  const handleConfirmDebloat = async () => {
    setConfirmDebloat(false);
    if (selectedPackages.length === 0) return;
    if (!isAdmin) {
      promptAdmin('Debloat aplikacji UWP');
      return;
    }
    setRemovingDebloat(true);
    try {
      const res = await window.fpsmax.removeDebloatApps(selectedPackages);
      if (res.requiresAdmin) {
        promptAdmin('Debloat aplikacji UWP');
      } else {
        onNotify(res.message, res.success ? 'success' : 'warning');
        setSelectedPackages([]);
        await loadDebloatApps();
      }
    } catch (err) {
      onNotify(
        `Błąd podczas usuwania aplikacji UWP: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setRemovingDebloat(false);
    }
  };

  const handleConfirmUefiReboot = async () => {
    setConfirmUefiReboot(false);
    if (!isAdmin) {
      promptAdmin('Restart do BIOS / UEFI');
      return;
    }
    setRebootingUefi(true);
    try {
      const res = await window.fpsmax.restartToUefi();
      onNotify(res.message, res.success ? 'info' : 'warning');
    } catch (err) {
      onNotify(
        `Błąd uruchamiania restartu UEFI: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setRebootingUefi(false);
    }
  };

  // --- Derived Lists ---

  const filteredStartup = useMemo(() => {
    const q = startupSearch.trim().toLowerCase();
    return startupItems.filter((item) => {
      if (startupFilter !== 'all' && item.source !== startupFilter) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.publisher.toLowerCase().includes(q) ||
        item.command.toLowerCase().includes(q)
      );
    });
  }, [startupItems, startupFilter, startupSearch]);

  const filteredProcesses = useMemo(() => {
    const q = processSearch.trim().toLowerCase();
    const list = q
      ? processes.filter(
          (p) =>
            p.name.toLowerCase().includes(q) ||
            p.title.toLowerCase().includes(q) ||
            String(p.pid).includes(q)
        )
      : processes;
    const sorted = [...list].sort((a, b) =>
      processSort === 'memory'
        ? b.memoryBytes - a.memoryBytes
        : b.cpuPercent - a.cpuPercent
    );

    // A live refresh must not move another process under the cursor or an open priority list
    const view = `${processSort}|${q}`;
    const table = processTable.current;
    const inUse = table?.matches(':hover') || table?.querySelector('select:focus');
    const { view: lastView, pids } = processOrder.current;
    if (inUse && view === lastView) {
      const place = new Map(pids.map((pid, i) => [pid, i]));
      sorted.sort((a, b) => (place.get(a.pid) ?? Infinity) - (place.get(b.pid) ?? Infinity) || 0);
    }
    processOrder.current = { view, pids: sorted.map((p) => p.pid) };
    return sorted;
  }, [processes, processSearch, processSort]);

  // Top 3 non-protected RAM hogs
  const topRamHogs = useMemo(() => {
    return [...processes]
      .filter((p) => !p.isSystem && p.canKill && p.memoryBytes > 0)
      .sort((a, b) => b.memoryBytes - a.memoryBytes)
      .slice(0, 3);
  }, [processes]);

  const topRamHogsTotalBytes = useMemo(
    () => topRamHogs.reduce((acc, p) => acc + p.memoryBytes, 0),
    [topRamHogs]
  );

  // Anti-Cheat synthesized readiness verdict
  const antiCheatVerdict = useMemo(() => {
    if (!biosInfo) return null;
    const issues: string[] = [];
    if (biosInfo.secureBootEnabled === false) issues.push('Secure Boot wyłączony');
    if (!biosInfo.tpmReady) issues.push('TPM 2.0 niegotowy');
    const hvciActive = biosInfo.vbsStatus === 'Running' || biosInfo.hvciEnabled === true;

    const readyForTournaments =
      biosInfo.antiCheatReady &&
      biosInfo.secureBootEnabled !== false &&
      biosInfo.tpmReady;

    const summaryParts = [
      `Secure Boot: ${biosInfo.secureBootEnabled ? 'Włączony' : biosInfo.secureBootEnabled === false ? 'Wyłączony' : 'Nieznany'}`,
      `TPM 2.0: ${biosInfo.tpmReady ? 'Gotowy' : 'Wymaga uwagi'}`,
      `Wirtualizacja: ${biosInfo.virtualizationEnabled ? 'Włączona' : 'Wyłączona'}`,
      `HVCI: ${hvciActive ? 'Aktywne (−FPS)' : 'Wyłączone'}`,
    ];

    return {
      ready: readyForTournaments,
      badge: readyForTournaments ? 'Gotowy do turniejów' : 'Wymaga uwagi w BIOS',
      summary: summaryParts.join(' • '),
      issues,
    };
  }, [biosInfo]);

  const displayedServices = useMemo(() => {
    const base: WindowsServiceInfo[] =
      services.length > 0
        ? services
        : MANAGED_SERVICES_CATALOG.map((def) => ({
            ...def,
            status: 'Unknown' as const,
            startType: 'Unknown' as const,
          }));
    if (serviceFilter === 'all') return base;
    return base.filter((s) => s.category === serviceFilter);
  }, [services, serviceFilter]);

  const installedDebloatCount = useMemo(
    () => debloatApps.filter((a) => a.installed).length,
    [debloatApps]
  );

  const handleToggleTelemetryTask = async (
    task: TelemetryTaskItem,
    nextEnabled: boolean,
    skipUndo = false
  ) => {
    if (!isAdmin) {
      promptAdmin(`Zadanie harmonogramu: ${task.name}`);
      return;
    }
    setTogglingTaskPath(task.path);
    try {
      const res = await window.fpsmax.setTelemetryTask(task.path, nextEnabled);
      if (res.requiresAdmin) {
        promptAdmin(`Zadanie harmonogramu: ${task.name}`);
      } else if (res.success) {
        setTelemetryTasks((prev) =>
          prev.map((item) =>
            item.path === task.path
              ? {
                  ...item,
                  enabled: nextEnabled,
                  state: nextEnabled ? 'Ready' : 'Disabled',
                }
              : item
          )
        );
        onNotify(
          res.message,
          'success',
          skipUndo
            ? undefined
            : {
                label: 'Cofnij',
                onClick: () =>
                  void handleToggleTelemetryTask(task, !nextEnabled, true),
              }
        );
      } else {
        onNotify(res.message, 'warning');
      }
    } catch (err) {
      onNotify(
        `Błąd zmiany zadania harmonogramu: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setTogglingTaskPath(null);
    }
  };

  const handleDisableAllTelemetryTasks = async () => {
    if (!isAdmin) {
      promptAdmin('Wyłączenie zadań telemetrii harmonogramu');
      return;
    }
    setDisablingAllTasks(true);
    try {
      const res = await window.fpsmax.disableAllTelemetryTasks();
      if (res.requiresAdmin) {
        promptAdmin('Wyłączenie zadań telemetrii harmonogramu');
      } else {
        onNotify(res.message, res.success ? 'success' : 'warning');
        await loadTelemetryTasks();
      }
    } catch (err) {
      onNotify(
        `Błąd wyłączania zadań telemetrii: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setDisablingAllTasks(false);
    }
  };

  const displayedTelemetryTasks = useMemo<TelemetryTaskItem[]>(() => {
    if (telemetryTasks.length > 0) return telemetryTasks;
    return TELEMETRY_TASKS_CATALOG.map((item) => ({
      path: item.path,
      name: item.name,
      description: item.description,
      enabled: false,
      state: 'Unknown',
    }));
  }, [telemetryTasks]);

  const activeTelemetryTasksCount = useMemo(
    () => displayedTelemetryTasks.filter((t) => t.enabled).length,
    [displayedTelemetryTasks]
  );

  const filteredCleanupTargets = useMemo(() => {
    if (cleanupFilter === 'all') return cleanupTargets;
    return cleanupTargets.filter((t) => t.category === cleanupFilter);
  }, [cleanupTargets, cleanupFilter]);

  const cleanupUpdaterCount = useMemo(
    () => cleanupTargets.filter((t) => t.category === 'updater').length,
    [cleanupTargets]
  );

  const cleanupHeavyCount = useMemo(
    () => cleanupTargets.filter((t) => t.category === 'heavy').length,
    [cleanupTargets]
  );

  const selectedCleanupTargets = useMemo(() => {
    const selectedSet = new Set(selectedCleanupNames);
    return cleanupTargets.filter((t) => selectedSet.has(t.name));
  }, [cleanupTargets, selectedCleanupNames]);

  const selectedCleanupRamBytes = useMemo(
    () => selectedCleanupTargets.reduce((acc, t) => acc + t.memoryBytes, 0),
    [selectedCleanupTargets]
  );

  const selectedCleanupInstanceCount = useMemo(
    () => selectedCleanupTargets.reduce((acc, t) => acc + t.instanceCount, 0),
    [selectedCleanupTargets]
  );

  const tabs = useMemo(
    () => [
      {
        id: 'startup',
        label: 'Autostart',
        count: startupItems.filter((i) => i.enabled).length,
      },
      { id: 'processes', label: 'Procesy' },
      {
        id: 'cleanup',
        label: 'Zamykanie w tle',
        count: cleanupLoaded ? cleanupTargets.length : undefined,
      },
      { id: 'services', label: 'Usługi' },
      { id: 'hardware', label: 'Sprzęt i BIOS' },
    ],
    [startupItems, cleanupLoaded, cleanupTargets.length]
  );

  return (
    <div className="animate-view-enter space-y-6">
      {!only && (
        <>
          {/* Clean Borderless Page Header */}
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h1 className="text-[30px] font-bold leading-tight tracking-tight text-[var(--text-primary)]">
                System
              </h1>
              <p className="mt-1 text-sm text-[var(--text-secondary)]">
                Autostart, procesy, usługi Windows i sprzęt.
              </p>
            </div>

            <div className="flex items-center gap-3">
              {lastRamBoost && (
                <Badge tone="accent">
                  Zwolniono {formatBytes(lastRamBoost.freedBytes)}
                  {lastRamBoost.standbyFreedMb && lastRamBoost.standbyFreedMb > 0
                    ? ` (Standby ${lastRamBoost.standbyFreedMb} MB)`
                    : ''}
                </Badge>
              )}
              {activeTab === 'processes' && (
              <Button
                variant="primary"
                size="md"
                loading={boostingRam}
                onClick={handleBoostRam}
              >
                <MemoryStick className="h-4 w-4" />
                Oczyść RAM
              </Button>
              )}
            </div>
          </div>

          <SubTabs
            tabs={tabs}
            active={activeTab}
            onChange={(id) => setActiveTab(id as SystemTabId)}
          />
        </>
      )}

      {/* TAB 1: STARTUP */}
      {activeTab === 'startup' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[240px]">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={startupSearch}
                onChange={(e) => setStartupSearch(e.target.value)}
                placeholder="Szukaj aplikacji w Autostarcie…"
                className="h-10 w-full rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-[var(--bg-surface)] pl-10 pr-4 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[rgba(var(--accent-rgb),0.55)] focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'all', label: 'Wszystkie' },
                  { id: 'hkcu', label: 'HKCU' },
                  { id: 'hklm', label: 'HKLM' },
                  { id: 'folder', label: 'Folder' },
                  { id: 'scheduled-task', label: 'Harmonogram' },
                ] as { id: StartupFilter; label: string }[]
              ).map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  onClick={() => setStartupFilter(chip.id)}
                  className={cn(
                    'rounded-lg border px-3.5 py-1.5 text-sm font-medium transition-colors',
                    startupFilter === chip.id
                      ? 'border-[rgba(var(--accent-rgb),0.55)] bg-white/[0.09] text-[var(--text-primary)]'
                      : 'border-[var(--border-subtle,rgba(255,255,255,0.08))] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  )}
                >
                  {chip.label}
                </button>
              ))}
              <Button
                variant="ghost"
                size="sm"
                onClick={loadStartupItems}
                loading={startupLoading}
                title="Odśwież"
              >
                <RefreshCw className="h-4 w-4" />
              </Button>
            </div>
          </div>

          <Card className="divide-y divide-[var(--border-subtle,rgba(255,255,255,0.06))]">
            {startupLoading && startupItems.length === 0 ? (
              <div className="py-12 text-center text-sm text-[var(--text-secondary)]">
                Wczytywanie wpisów Autostartu…
              </div>
            ) : filteredStartup.length === 0 ? (
              <div className="py-12 text-center text-sm text-[var(--text-secondary)]">
                Brak wpisów Autostartu pasujących do wyszukiwania.
              </div>
            ) : (
              filteredStartup.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-5 px-5 py-4 hover:bg-white/[0.02] transition-colors"
                  title={item.command}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span
                        className={cn(
                          'text-[15px] font-medium',
                          item.enabled ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)] line-through'
                        )}
                      >
                        {item.name}
                      </span>
                      {item.impact === 'high' && (
                        <Badge tone="warning">Wysoki wpływ</Badge>
                      )}
                      {item.requiresAdmin && !isAdmin && (
                        <Badge tone="warning">Admin</Badge>
                      )}
                    </div>
                    <div className="text-[13.5px] text-[var(--text-secondary)] truncate">
                      {item.publisher || STARTUP_SOURCE_LABELS[item.source]}
                      {item.publisher && (
                        <span className="text-[var(--text-muted)]">
                          {' '}• {STARTUP_SOURCE_LABELS[item.source]}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="shrink-0">
                    <Switch
                      checked={item.enabled}
                      loading={togglingStartupId === item.id}
                      onChange={(next) => void handleToggleStartup(item, next)}
                    />
                  </div>
                </div>
              ))
            )}
          </Card>
        </div>
      )}

      {/* TAB 2: PROCESSES & RAM */}
      {activeTab === 'processes' && (
        <div className="space-y-5">
          {/* Top 3 RAM Hogs Strip */}
          {topRamHogs.length > 0 && (
            <Card className="p-5 space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <Flame className="h-4 w-4 text-amber-400 shrink-0" />
                  <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
                    Najwięksi pożeracze RAM
                  </h2>
                </div>
                <span className="text-sm text-[var(--text-secondary)]">
                  Do zwolnienia:{' '}
                  <strong className="font-mono font-semibold tabular-nums text-[var(--accent)]">
                    {formatBytes(topRamHogsTotalBytes)}
                  </strong>
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                {topRamHogs.map((proc) => (
                  <div
                    key={proc.pid}
                    className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.07))] bg-white/[0.02] px-4 py-3"
                  >
                    <div className="min-w-0">
                      <div className="text-[15px] font-medium text-[var(--text-primary)] truncate" title={proc.name}>
                        {proc.name}
                      </div>
                      <div className="font-mono text-sm font-semibold tabular-nums text-[var(--text-primary)]">
                        {formatBytes(proc.memoryBytes)}
                      </div>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busyPid === proc.pid}
                      onClick={() => setPendingKillProc(proc)}
                    >
                      <XCircle className="h-4 w-4 text-red-400" />
                      Zakończ
                    </Button>
                  </div>
                ))}
              </div>
            </Card>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[240px]">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={processSearch}
                onChange={(e) => setProcessSearch(e.target.value)}
                placeholder="Szukaj procesu po nazwie lub PID…"
                className="h-10 w-full rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-[var(--bg-surface)] pl-10 pr-4 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[rgba(var(--accent-rgb),0.55)] focus:outline-none"
              />
            </div>

            <div className="flex items-center gap-2.5">
              <div className="inline-flex rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-black/25 p-1 text-sm">
                <button
                  type="button"
                  onClick={() => setProcessSort('memory')}
                  className={cn(
                    'rounded-lg px-3 py-1.5 font-medium transition-colors',
                    processSort === 'memory'
                      ? 'bg-white/[0.09] text-[var(--text-primary)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  )}
                >
                  RAM
                </button>
                <button
                  type="button"
                  onClick={() => setProcessSort('cpu')}
                  className={cn(
                    'rounded-lg px-3 py-1.5 font-medium transition-colors',
                    processSort === 'cpu'
                      ? 'bg-white/[0.09] text-[var(--text-primary)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  )}
                >
                  CPU
                </button>
              </div>
              <Button
                variant="secondary"
                size="md"
                onClick={loadProcesses}
                loading={processesLoading}
              >
                <RefreshCw className="h-4 w-4" />
                Odśwież
              </Button>
            </div>
          </div>

          <Card className="overflow-hidden">
            {processesLoading && processes.length === 0 ? (
              <div className="py-12 text-center text-sm text-[var(--text-secondary)]">
                Pobieranie listy procesów…
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[var(--border-subtle,rgba(255,255,255,0.07))] text-xs uppercase tracking-wider text-[var(--text-muted)]">
                      <th className="py-3.5 px-5 font-medium">Proces</th>
                      <th className="py-3.5 px-4 font-medium text-right">RAM</th>
                      <th className="py-3.5 px-4 font-medium text-right">CPU</th>
                      <th className="py-3.5 px-4 font-medium">Priorytet</th>
                      <th className="py-3.5 px-5 font-medium text-right">Akcje</th>
                    </tr>
                  </thead>
                  <tbody
                    ref={processTable}
                    className="divide-y divide-[var(--border-subtle,rgba(255,255,255,0.05))] text-sm"
                  >
                    {filteredProcesses.slice(0, 80).map((proc) => (
                      <ProcessRow
                        key={proc.pid}
                        proc={proc}
                        isBusy={busyPid === proc.pid}
                        onSetPriority={handleSetPriority}
                        onToggleSuspend={handleToggleSuspendProcess}
                        onKill={setPendingKillProc}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
      )}

      {/* TAB 2B: BACKGROUND CLEANUP (UPDATERS & HEAVY PROCESSES) */}
      {activeTab === 'cleanup' && (
        <div className="space-y-5">
          <Card className="p-5 space-y-4">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="text-base font-semibold text-[var(--text-primary)]">
                    Zamykanie zbędnych procesów i aktualizatorów
                  </h2>
                  <Badge tone="info">
                    <span className="inline-flex items-center gap-1">
                      <ShieldCheck className="h-3 w-3" />
                      Ochrona Windows i Anti-Cheat
                    </span>
                  </Badge>
                </div>
                <p className="text-sm text-[var(--text-secondary)]">
                  Zaznacz aktualizatory w tle lub zasobożerne aplikacje (≥ 100 MB), aby szybko zwolnić pamięć RAM przed grą.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void loadCleanupTargets(true)}
                  loading={cleanupLoading}
                >
                  <RefreshCw className="h-4 w-4" />
                  Skanuj
                </Button>
                <Button
                  variant="danger"
                  size="md"
                  loading={closingCleanup}
                  disabled={selectedCleanupTargets.length === 0}
                  onClick={() => setConfirmCleanupBatch(true)}
                >
                  <XCircle className="h-4 w-4" />
                  Zamknij wybrane ({selectedCleanupTargets.length})
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 border-t border-[var(--border-subtle)] pt-4">
              <div className="flex flex-wrap items-center gap-4 text-sm">
                <span className="text-[var(--text-secondary)]">
                  Wybrano:{' '}
                  <strong className="font-mono font-semibold tabular-nums text-[var(--text-primary)]">
                    {selectedCleanupInstanceCount} proc.
                  </strong>
                </span>
                <span className="text-[var(--text-secondary)]">
                  Szacowany RAM do zwolnienia:{' '}
                  <strong className="font-mono font-semibold tabular-nums text-[var(--accent)]">
                    {formatBytes(selectedCleanupRamBytes)}
                  </strong>
                </span>
              </div>

              <div className="flex items-center gap-2.5">
                <span className="text-sm text-[var(--text-secondary)]">
                  Oczyść pamięć RAM po zamknięciu
                </span>
                <Switch
                  checked={boostRamAfterCleanup}
                  onChange={setBoostRamAfterCleanup}
                />
              </div>
            </div>

            {lastCleanupResult && (
              <div
                className={cn(
                  'rounded-xl border px-4 py-3 text-sm',
                  lastCleanupResult.success
                    ? 'border-[rgba(var(--accent-rgb),0.3)] bg-[rgba(var(--accent-rgb),0.08)] text-[var(--text-primary)]'
                    : 'border-amber-500/30 bg-amber-500/10 text-amber-200'
                )}
              >
                {lastCleanupResult.message}
              </div>
            )}
          </Card>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'all', label: `Wszystkie (${cleanupTargets.length})` },
                  { id: 'updater', label: `Aktualizatory (${cleanupUpdaterCount})` },
                  { id: 'heavy', label: `Zasobożerne (${cleanupHeavyCount})` },
                ] as { id: CleanupFilter; label: string }[]
              ).map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  onClick={() => setCleanupFilter(chip.id)}
                  className={cn(
                    'rounded-lg border px-3.5 py-1.5 text-sm font-medium transition-colors',
                    cleanupFilter === chip.id
                      ? 'border-[rgba(var(--accent-rgb),0.55)] bg-white/[0.09] text-[var(--text-primary)]'
                      : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  )}
                >
                  {chip.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                variant="ghost"
                size="sm"
                disabled={cleanupUpdaterCount === 0}
                onClick={() =>
                  setSelectedCleanupNames(
                    cleanupTargets
                      .filter((t) => t.category === 'updater')
                      .map((t) => t.name)
                  )
                }
              >
                Tylko aktualizatory
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={filteredCleanupTargets.length === 0}
                onClick={() =>
                  setSelectedCleanupNames(
                    Array.from(
                      new Set([
                        ...selectedCleanupNames,
                        ...filteredCleanupTargets.map((t) => t.name),
                      ])
                    )
                  )
                }
              >
                Zaznacz widoczne
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={selectedCleanupNames.length === 0}
                onClick={() => setSelectedCleanupNames([])}
              >
                Odznacz
              </Button>
            </div>
          </div>

          <Card className="divide-y divide-[var(--border-subtle)]">
            {cleanupLoading && !cleanupLoaded ? (
              <div className="py-12 text-center text-sm text-[var(--text-secondary)]">
                Skanowanie aktualizatorów i zasobożernych procesów w tle…
              </div>
            ) : filteredCleanupTargets.length === 0 ? (
              <div className="py-12 text-center text-sm text-[var(--text-secondary)]">
                {cleanupTargets.length === 0
                  ? 'System jest czysty — nie wykryto zbędnych aktualizatorów ani zasobożernych aplikacji w tle.'
                  : 'Brak procesów w wybranej kategorii.'}
              </div>
            ) : (
              filteredCleanupTargets.map((target) => {
                const checked = selectedCleanupNames.includes(target.name);
                return (
                  <button
                    key={target.name}
                    type="button"
                    onClick={() => handleToggleCleanupTarget(target.name)}
                    className={cn(
                      'flex w-full items-center justify-between gap-4 px-5 py-4 text-left transition-colors hover:bg-white/[0.025]',
                      checked && 'bg-white/[0.03]'
                    )}
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-3.5">
                      <span
                        className={cn(
                          'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition-colors',
                          checked
                            ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                            : 'border-[var(--border-subtle)] bg-black/25'
                        )}
                      >
                        {checked && <Check className="h-3.5 w-3.5 stroke-[2.5]" />}
                      </span>
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[15px] font-medium text-[var(--text-primary)] truncate">
                            {target.displayName}
                          </span>
                          <span className="font-mono text-xs text-[var(--text-muted)]">
                            {target.name}.exe
                          </span>
                          <Badge tone={target.category === 'updater' ? 'accent' : 'warning'}>
                            {target.category === 'updater' ? 'Aktualizator' : 'Zasobożerny'}
                          </Badge>
                          <Badge tone="neutral">
                            {target.instanceCount} proc.
                          </Badge>
                        </div>
                        <p className="text-[13.5px] text-[var(--text-secondary)] truncate">
                          {target.description}
                        </p>
                      </div>
                    </div>

                    <div className="shrink-0 text-right font-mono text-sm font-semibold tabular-nums text-[var(--text-primary)]">
                      {formatBytes(target.memoryBytes)}
                    </div>
                  </button>
                );
              })
            )}
          </Card>
        </div>
      )}

      {/* TAB 3: WINDOWS SERVICES & TELEMETRY SCHEDULED TASKS */}
      {activeTab === 'services' && (
        <div className="space-y-5">
          {/* Clean Segmented Switcher: Usługi Windows | Zadania telemetrii */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1">
              <button
                type="button"
                onClick={() => setServicesSubMode('services')}
                className={cn(
                  'inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors',
                  servicesSubMode === 'services'
                    ? 'bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                )}
              >
                <Server className="h-4 w-4" />
                Usługi Windows
              </button>
              <button
                type="button"
                onClick={() => setServicesSubMode('tasks')}
                className={cn(
                  'inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors',
                  servicesSubMode === 'tasks'
                    ? 'bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                )}
              >
                <CalendarClock className="h-4 w-4" />
                Zadania telemetrii ({displayedTelemetryTasks.length})
              </button>
            </div>

            {servicesSubMode === 'services' ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={loadServices}
                loading={servicesLoading}
              >
                <RefreshCw className="h-4 w-4" />
                Odśwież
              </Button>
            ) : (
              <div className="flex flex-wrap items-center gap-2.5">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={loadTelemetryTasks}
                  loading={tasksLoading}
                >
                  <RefreshCw className="h-4 w-4" />
                  Odśwież
                </Button>
                <Button
                  variant="primary"
                  size="md"
                  loading={disablingAllTasks}
                  disabled={tasksLoaded && activeTelemetryTasksCount === 0}
                  onClick={handleDisableAllTelemetryTasks}
                >
                  <ShieldOff className="h-4 w-4" />
                  Wyłącz wszystkie zadania telemetrii
                </Button>
              </div>
            )}
          </div>

          {servicesSubMode === 'services' ? (
            <>
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: 'all', label: 'Wszystkie' },
                    { id: 'telemetry', label: 'Telemetria' },
                    { id: 'gaming', label: 'Gaming' },
                    { id: 'system', label: 'System' },
                    { id: 'xbox', label: 'Xbox' },
                  ] as { id: ServiceCategoryFilter; label: string }[]
                ).map((chip) => (
                  <button
                    key={chip.id}
                    type="button"
                    onClick={() => setServiceFilter(chip.id)}
                    className={cn(
                      'rounded-lg border px-3.5 py-1.5 text-sm font-medium transition-colors',
                      serviceFilter === chip.id
                        ? 'border-[rgba(var(--accent-rgb),0.55)] bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)]'
                        : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    )}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>

              <Card className="divide-y divide-[var(--border-subtle)]">
            {displayedServices.map((service) => {
              const statusMeta = getServiceStatusBadge(service.status);
              const isUpdating = updatingServiceName === service.name;

              return (
                <div
                  key={service.name}
                  className="flex flex-col gap-4 p-5 lg:flex-row lg:items-center lg:justify-between"
                  title={`Usługa systemowa: ${service.name}`}
                >
                  <div className="space-y-1.5 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span className="text-[15px] font-medium text-[var(--text-primary)]">
                        {service.displayName}
                      </span>
                      <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                    </div>

                    <p className="text-[13.5px] text-[var(--text-secondary)] leading-relaxed">
                      {service.description}
                    </p>

                    {service.warning && (
                      <div className="inline-flex items-center gap-2 text-sm text-amber-300 pt-0.5">
                        <AlertTriangle className="h-4 w-4 shrink-0" />
                        {service.warning}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1 rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-black/25 p-1 shrink-0 self-start lg:self-center">
                    {(
                      [
                        { value: 'Automatic', label: 'Automat.' },
                        { value: 'Manual', label: 'Ręczny' },
                        { value: 'Disabled', label: 'Wyłączona' },
                      ] as const
                    ).map((opt) => {
                      const active = service.startType === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          disabled={isUpdating}
                          onClick={() =>
                            void handleChangeServiceStartType(service, opt.value)
                          }
                          className={cn(
                            'rounded-lg px-3 py-1.5 text-sm font-medium transition-colors',
                            active
                              ? opt.value === 'Disabled'
                                ? 'bg-white/[0.09] text-[var(--text-primary)]'
                                : 'bg-white/15 text-[var(--text-primary)]'
                              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          )}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </Card>
            </>
          ) : (
            <Card className="divide-y divide-[var(--border-subtle)]">
              {tasksLoading && !tasksLoaded ? (
                <div className="py-12 text-center text-sm text-[var(--text-secondary)]">
                  Sprawdzanie zadań harmonogramu telemetrii…
                </div>
              ) : (
                displayedTelemetryTasks.map((task) => {
                  const notFound = task.state === 'NotFound';
                  return (
                    <div
                      key={task.path}
                      className="flex items-center justify-between gap-5 p-5 hover:bg-[var(--bg-hover)]/40 transition-colors"
                      title={task.path}
                    >
                      <div className="space-y-1 min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2.5">
                          <span className="text-[15px] font-medium text-[var(--text-primary)]">
                            {task.name}
                          </span>
                          <Badge
                            tone={
                              notFound
                                ? 'neutral'
                                : task.enabled
                                  ? 'warning'
                                  : 'accent'
                            }
                          >
                            {notFound
                              ? 'Brak w systemie'
                              : task.enabled
                                ? 'Aktywne'
                                : 'Wyłączone'}
                          </Badge>
                          {!isAdmin && !notFound && <Badge tone="warning">Admin</Badge>}
                        </div>
                        <p className="text-[13.5px] text-[var(--text-secondary)] leading-relaxed">
                          {task.description}
                        </p>
                      </div>
                      <div className="shrink-0">
                        <Switch
                          checked={task.enabled}
                          disabled={notFound}
                          loading={togglingTaskPath === task.path}
                          onChange={(next) =>
                            void handleToggleTelemetryTask(task, next)
                          }
                        />
                      </div>
                    </div>
                  );
                })
              )}
            </Card>
          )}
        </div>
      )}

      {/* TAB 4: DEBLOAT WINDOWS */}
      {activeTab === 'debloat' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <p className="text-sm text-[var(--text-secondary)]">
              Usuwa zbędne aplikacje preinstalowane. Microsoft Store, Xbox i Defender są chronione.
            </p>

            <div className="flex flex-wrap items-center gap-2.5">
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  setSelectedPackages(
                    debloatApps.filter((a) => a.installed).map((a) => a.packageName)
                  )
                }
                disabled={installedDebloatCount === 0}
              >
                Zaznacz zainstalowane ({installedDebloatCount})
              </Button>
              <Button
                variant="danger"
                size="md"
                disabled={selectedPackages.length === 0}
                loading={removingDebloat}
                onClick={() => setConfirmDebloat(true)}
              >
                <Trash2 className="h-4 w-4" />
                Usuń zaznaczone ({selectedPackages.length})
              </Button>
            </div>
          </div>

          {debloatLoading && debloatApps.length === 0 ? (
            <Card className="py-12 text-center text-sm text-[var(--text-secondary)]">
              Sprawdzanie zainstalowanych aplikacji…
            </Card>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {debloatApps.map((app) => {
                const selected = selectedPackages.includes(app.packageName);
                const disabled = !app.installed;

                return (
                  <Card
                    key={app.id}
                    hover={!disabled}
                    onClick={() => {
                      if (disabled) return;
                      setSelectedPackages((prev) =>
                        prev.includes(app.packageName)
                          ? prev.filter((p) => p !== app.packageName)
                          : [...prev, app.packageName]
                      );
                    }}
                    className={cn(
                      'p-5 transition-colors',
                      disabled ? 'opacity-50 cursor-default' : 'cursor-pointer',
                      selected && !disabled ? 'border-red-500/45 bg-red-500/[0.05]' : ''
                    )}
                  >
                    <div className="flex items-start gap-3.5" title={app.packageName}>
                      <div
                        className={cn(
                          'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition-colors',
                          disabled
                            ? 'border-white/10 bg-white/5 text-[var(--text-muted)]'
                            : selected
                              ? 'border-red-500 bg-red-500 text-white'
                              : 'border-white/20 text-transparent'
                        )}
                      >
                        <Check className="h-3.5 w-3.5 stroke-[3]" />
                      </div>

                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[15px] font-medium text-[var(--text-primary)]">
                            {app.displayName}
                          </span>
                          <Badge tone={app.installed ? 'warning' : 'accent'}>
                            {app.installed ? 'Zainstalowano' : 'Usunięto'}
                          </Badge>
                        </div>
                        <p className="text-[13.5px] text-[var(--text-secondary)] leading-relaxed">
                          {app.description}
                        </p>
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 5: BIOS / UEFI & LIVE GPU */}
      {activeTab === 'hardware' && (
        <div className="space-y-6">
          {/* Anti-Cheat Synthesized Verdict Card */}
          <Card
            className={cn(
              'p-6',
              antiCheatVerdict?.ready
                ? 'border-[rgba(var(--accent-rgb),0.40)] bg-[rgba(var(--accent-rgb),0.04)]'
                : antiCheatVerdict
                  ? 'border-amber-500/35 bg-amber-500/[0.04]'
                  : ''
            )}
          >
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex items-start gap-4">
                <div
                  className={cn(
                    'flex h-11 w-11 shrink-0 items-center justify-center rounded-xl',
                    antiCheatVerdict?.ready
                      ? 'bg-white/[0.09] text-[var(--text-primary)]'
                      : 'bg-amber-500/15 text-amber-400'
                  )}
                >
                  {antiCheatVerdict?.ready ? (
                    <ShieldCheck className="h-5 w-5" />
                  ) : (
                    <ShieldAlert className="h-5 w-5" />
                  )}
                </div>
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h2 className="text-base font-semibold text-[var(--text-primary)]">
                      Gotowość pod Anti-Cheat (Vanguard / FACEIT / EAC)
                    </h2>
                    {antiCheatVerdict && (
                      <Badge tone={antiCheatVerdict.ready ? 'accent' : 'warning'}>
                        {antiCheatVerdict.badge}
                      </Badge>
                    )}
                  </div>
                  <p className="text-sm text-[var(--text-primary)]">
                    {antiCheatVerdict
                      ? antiCheatVerdict.summary
                      : 'Odczytywanie Secure Boot, TPM 2.0, wirtualizacji i izolacji rdzenia…'}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={loadHardware}
                  loading={hardwareLoading}
                >
                  <RefreshCw className="h-4 w-4" />
                </Button>
                <Button
                  variant="secondary"
                  size="md"
                  loading={rebootingUefi}
                  onClick={() => setConfirmUefiReboot(true)}
                >
                  <Power className="h-4 w-4 text-amber-400" />
                  Uruchom do UEFI
                </Button>
              </div>
            </div>
          </Card>

          {/* Spacious BIOS Status Tiles */}
          {biosInfo && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <Card className="p-5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm text-[var(--text-secondary)]">Secure Boot</span>
                  <Badge
                    tone={
                      biosInfo.secureBootEnabled === true
                        ? 'accent'
                        : biosInfo.secureBootEnabled === false
                          ? 'warning'
                          : 'neutral'
                    }
                  >
                    {biosInfo.secureBootEnabled === true
                      ? 'Włączony'
                      : biosInfo.secureBootEnabled === false
                        ? 'Wyłączony'
                        : 'Nieznany'}
                  </Badge>
                </div>
                <p className="text-sm text-[var(--text-primary)]">
                  Wymagany przez Riot Vanguard i FACEIT.
                </p>
              </Card>

              <Card className="p-5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm text-[var(--text-secondary)]">TPM 2.0</span>
                  <Badge
                    tone={
                      biosInfo.tpmReady
                        ? 'accent'
                        : biosInfo.tpmPresent
                          ? 'warning'
                          : 'danger'
                    }
                  >
                    {biosInfo.tpmReady
                      ? `Gotowy (${biosInfo.tpmVersion || '2.0'})`
                      : biosInfo.tpmPresent
                        ? 'Niegotowy'
                        : 'Brak'}
                  </Badge>
                </div>
                <p className="text-sm text-[var(--text-primary)]">
                  Sprzętowy moduł zaufania Windows 11.
                </p>
              </Card>

              <Card
                className={cn(
                  'p-5 space-y-2.5',
                  (biosInfo.vbsStatus === 'Running' || biosInfo.hvciEnabled) &&
                    'border-amber-500/35'
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm text-[var(--text-secondary)]">VBS / HVCI</span>
                  <Badge
                    tone={
                      biosInfo.vbsStatus === 'Running' || biosInfo.hvciEnabled
                        ? 'warning'
                        : biosInfo.vbsStatus === 'Off'
                          ? 'accent'
                          : 'neutral'
                    }
                  >
                    {biosInfo.vbsStatus === 'Running' || biosInfo.hvciEnabled
                      ? 'Aktywne (−FPS)'
                      : biosInfo.vbsStatus === 'Off'
                        ? 'Wyłączone'
                        : biosInfo.vbsStatus}
                  </Badge>
                </div>
                <p className="text-sm text-[var(--text-primary)]">
                  {biosInfo.vbsStatus === 'Running' || biosInfo.hvciEnabled
                    ? 'Izolacja rdzenia może obniżać FPS o 5–10%.'
                    : 'Brak narzutu wirtualizacji na wydajność gier.'}
                </p>
              </Card>

              <Card className="p-5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm text-[var(--text-secondary)]">Wirtualizacja CPU</span>
                  <Badge tone={biosInfo.virtualizationEnabled ? 'info' : 'neutral'}>
                    {biosInfo.virtualizationEnabled === true
                      ? 'Włączona'
                      : biosInfo.virtualizationEnabled === false
                        ? 'Wyłączona'
                        : 'Nieznana'}
                  </Badge>
                </div>
                <p className="text-sm text-[var(--text-primary)]">
                  Obsługa VT-x / AMD-V dla maszyn wirtualnych.
                </p>
              </Card>

              <Card className="p-5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm text-[var(--text-secondary)]">RAM XMP</span>
                  <Badge
                    tone={
                      biosInfo.ramXmpLikelyEnabled === true
                        ? 'accent'
                        : biosInfo.ramXmpLikelyEnabled === false
                          ? 'warning'
                          : 'neutral'
                    }
                  >
                    {biosInfo.ramXmpLikelyEnabled === true
                      ? 'Aktywne'
                      : biosInfo.ramXmpLikelyEnabled === false
                        ? 'Sprawdź XMP'
                        : biosInfo.ramChannelMode}
                  </Badge>
                </div>
                <div className="font-mono text-base font-medium text-[var(--text-primary)] tabular-nums">
                  {biosInfo.ramConfiguredSpeedMhz || biosInfo.ramSpeedMhz
                    ? `${biosInfo.ramConfiguredSpeedMhz ?? biosInfo.ramSpeedMhz} MHz`
                    : '—'}{' '}
                  <span className="text-sm font-sans text-[var(--text-secondary)]">
                    ({biosInfo.ramModulesCount} kości • {biosInfo.ramChannelMode})
                  </span>
                </div>
              </Card>

              <Card className="p-5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm text-[var(--text-secondary)]">Tryb MSI (GPU)</span>
                  <Badge
                    tone={
                      biosInfo.gpuMsiSupported === true
                        ? 'accent'
                        : biosInfo.gpuMsiSupported === false
                          ? 'warning'
                          : 'neutral'
                    }
                  >
                    {biosInfo.gpuMsiSupported === true
                      ? 'Włączony'
                      : biosInfo.gpuMsiSupported === false
                        ? 'Wyłączony'
                        : 'Nieznany'}
                  </Badge>
                </div>
                <p className="text-sm text-[var(--text-primary)]">
                  {biosInfo.gpuMsiSupported === true
                    ? 'Message Signaled Interrupts aktywne — niższe opóźnienia DPC.'
                    : biosInfo.gpuMsiSupported === false
                      ? 'Włącz Tryb MSI w Gry i FPS dla mniejszego input laga GPU.'
                      : 'Nowoczesna obsługa przerwań karty graficznej PCIe.'}
                </p>
              </Card>

              <Card className="p-5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm text-[var(--text-secondary)]">Płyta główna i BIOS</span>
                  <Badge tone="neutral">{biosInfo.biosVersion || 'UEFI'}</Badge>
                </div>
                <div
                  className="text-[15px] font-medium text-[var(--text-primary)] truncate"
                  title={`${biosInfo.motherboardVendor} ${biosInfo.motherboardModel} • ${biosInfo.biosVendor} (${biosInfo.biosReleaseDate})`}
                >
                  {biosInfo.motherboardVendor} {biosInfo.motherboardModel}
                </div>
              </Card>
            </div>
          )}

          {/* LIVE GPU MONITOR (NVIDIA + AMD/Intel Live Counters) */}
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-[var(--text-primary)]">
                Monitor GPU na żywo
              </h3>
              <span className="text-sm text-[var(--text-muted)]">Odświeżanie co 3 s</span>
            </div>

            {gpuStats.length === 0 ? (
              <Card className="py-10 text-center text-sm text-[var(--text-secondary)]">
                Brak odczytów telemetrii GPU.
              </Card>
            ) : (
              <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
                {gpuStats.map((gpu, idx) => {
                  const gpuUsage = gpu.utilizationPercent;
                  const vramPercent =
                    gpu.vramUsedMb !== null && gpu.vramTotalMb > 0
                      ? Math.min(100, Math.round((gpu.vramUsedMb / gpu.vramTotalMb) * 100))
                      : null;

                  return (
                    <Card key={`${gpu.name}-${idx}`} className="p-6 space-y-5">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <h4 className="text-base font-semibold text-[var(--text-primary)] truncate">
                            {gpu.name}
                          </h4>
                          <p className="mt-1 text-sm text-[var(--text-secondary)] font-mono">
                            Sterownik {gpu.driverVersion || '—'} • {(gpu.vramTotalMb / 1024).toFixed(1)} GB VRAM
                          </p>
                        </div>
                        <Badge
                          tone={
                            gpu.vendor === 'NVIDIA'
                              ? 'accent'
                              : gpu.vendor === 'AMD'
                                ? 'danger'
                                : 'info'
                          }
                        >
                          {gpu.vendor}
                        </Badge>
                      </div>

                      {/* Live GPU 3D Usage + Dedicated VRAM Progress Bars (works on NVIDIA, AMD & Intel!) */}
                      <div className="space-y-3.5">
                        <div className="space-y-2">
                          <div className="flex items-center justify-between text-sm">
                            <span className="inline-flex items-center gap-2 text-[var(--text-primary)]">
                              <Activity className="h-4 w-4 text-[var(--accent)]" />
                              Obciążenie 3D GPU
                            </span>
                            <span className="font-mono font-semibold tabular-nums text-[var(--text-primary)]">
                              {gpuUsage !== null ? `${Math.round(gpuUsage)}%` : '—'}
                            </span>
                          </div>
                          <ProgressBar
                            value={gpuUsage ?? 0}
                            tone={
                              gpuUsage !== null && gpuUsage >= 92
                                ? 'danger'
                                : gpuUsage !== null && gpuUsage >= 75
                                  ? 'warning'
                                  : 'accent'
                            }
                          />
                        </div>

                        <div className="space-y-2">
                          <div className="flex items-center justify-between text-sm">
                            <span className="text-[var(--text-primary)]">Pamięć dedykowana VRAM</span>
                            <span className="font-mono tabular-nums text-[var(--text-primary)]">
                              {gpu.vramUsedMb !== null
                                ? `${(gpu.vramUsedMb / 1024).toFixed(2)} / ${(gpu.vramTotalMb / 1024).toFixed(1)} GB (${vramPercent ?? 0}%)`
                                : `${(gpu.vramTotalMb / 1024).toFixed(1)} GB łącznie`}
                            </span>
                          </div>
                          <ProgressBar
                            value={vramPercent ?? 0}
                            tone={
                              vramPercent !== null && vramPercent >= 90
                                ? 'danger'
                                : vramPercent !== null && vramPercent >= 75
                                  ? 'warning'
                                  : 'accent'
                            }
                          />
                        </div>
                      </div>

                      {/* Extended hardware sensors (shown cleanly when reported) */}
                      {(gpu.temperatureC !== null ||
                        gpu.coreClockMhz !== null ||
                        gpu.powerWatts !== null ||
                        gpu.fanPercent !== null) && (
                        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 pt-1">
                          <div className="rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.07))] bg-white/[0.02] p-3">
                            <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                              <Flame className="h-3.5 w-3.5 text-amber-400" />
                              Temp.
                            </div>
                            <div
                              className={cn(
                                'mt-1 font-mono text-base font-semibold tabular-nums',
                                gpu.temperatureC !== null && gpu.temperatureC >= 82
                                  ? 'text-red-400'
                                  : 'text-[var(--text-primary)]'
                              )}
                            >
                              {gpu.temperatureC !== null ? `${gpu.temperatureC} °C` : '—'}
                            </div>
                          </div>

                          <div className="rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.07))] bg-white/[0.02] p-3">
                            <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                              <Zap className="h-3.5 w-3.5 text-sky-400" />
                              Zegar
                            </div>
                            <div className="mt-1 font-mono text-base font-semibold tabular-nums text-[var(--text-primary)]">
                              {gpu.coreClockMhz !== null ? `${gpu.coreClockMhz} MHz` : '—'}
                            </div>
                          </div>

                          <div className="rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.07))] bg-white/[0.02] p-3">
                            <div className="text-xs text-[var(--text-secondary)]">Moc</div>
                            <div className="mt-1 font-mono text-base font-semibold tabular-nums text-[var(--text-primary)]">
                              {gpu.powerWatts !== null ? `${Math.round(gpu.powerWatts)} W` : '—'}
                            </div>
                          </div>

                          <div className="rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.07))] bg-white/[0.02] p-3">
                            <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                              <Fan className="h-3.5 w-3.5" />
                              Wentyl.
                            </div>
                            <div className="mt-1 font-mono text-base font-semibold tabular-nums text-[var(--text-primary)]">
                              {gpu.fanPercent !== null ? `${gpu.fanPercent}%` : '—'}
                            </div>
                          </div>
                        </div>
                      )}
                    </Card>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Modals */}
      <ConfirmModal
        open={Boolean(pendingKillProc)}
        title="Zakończyć proces?"
        description={
          pendingKillProc
            ? `Proces „${pendingKillProc.name}” (PID: ${pendingKillProc.pid}) zostanie zamknięty. Niezapisane dane mogą zostać utracone.`
            : ''
        }
        confirmLabel="Zakończ proces"
        cancelLabel="Anuluj"
        danger
        onConfirm={handleConfirmKillProcess}
        onCancel={() => setPendingKillProc(null)}
      />

      <ConfirmModal
        open={confirmCleanupBatch}
        title="Zamknąć wybrane procesy w tle?"
        description={`Zostanie zamkniętych ${selectedCleanupTargets.length} grup aplikacji (${selectedCleanupInstanceCount} procesów, ~${formatBytes(selectedCleanupRamBytes)} RAM)${boostRamAfterCleanup ? ' wraz z oczyszczeniem pamięci RAM' : ''}. Upewnij się, że nie masz niezapisanej pracy w zaznaczonych programach.`}
        confirmLabel="Zamknij wybrane"
        cancelLabel="Anuluj"
        danger
        onConfirm={handleConfirmCloseBackgroundBatch}
        onCancel={() => setConfirmCleanupBatch(false)}
      />

      <ConfirmModal
        open={confirmDebloat}
        title="Usunąć zaznaczone aplikacje?"
        description={`Wybrane aplikacje UWP (${selectedPackages.length}) zostaną odinstalowane dla bieżącego konta. Zawsze możesz je ponownie pobrać ze sklepu Microsoft Store.`}
        confirmLabel="Usuń wybrane"
        cancelLabel="Anuluj"
        danger
        onConfirm={handleConfirmDebloat}
        onCancel={() => setConfirmDebloat(false)}
      />

      <ConfirmModal
        open={confirmUefiReboot}
        title="Uruchomić ponownie do BIOS / UEFI?"
        description="Komputer zostanie uruchomiony ponownie bezpośrednio do menu ustawień firmware UEFI. Zapisz wszystkie otwarte dokumenty przed kontynuacją."
        confirmLabel="Uruchom do UEFI"
        cancelLabel="Anuluj"
        danger
        onConfirm={handleConfirmUefiReboot}
        onCancel={() => setConfirmUefiReboot(false)}
      />
    </div>
  );
}

export default SystemPage;
