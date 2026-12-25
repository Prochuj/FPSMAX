import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Download,
  FileSearch,
  FolderOpen,
  Gamepad2,
  HardDrive,
  Layers,
  ListChecks,
  Moon,
  Package,
  PackageX,
  RefreshCw,
  Search,
  ShieldCheck,
  Thermometer,
  Trash2,
  Wrench,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  ProgressBar,
  SubTabs,
  type ModulePageProps,
} from '../components/ui';
import { cn, formatBytes, formatDateTime } from '../lib/format';
import { WINGET_APPS_CATALOG } from '../shared/tweaks-catalog';
import type {
  DiskAnalysisResult,
  DriveInfo,
  DuplicateScanResult,
  HibernationInfo,
  InstalledProgram,
  JunkCategory,
  JunkCleanResult,
  JunkScanResult,
  LargeFileEntry,
  LargeFileScanResult,
  ProgramLeftover,
  SmartDriveHealth,
  WingetActionResult,
  WingetAppCategory,
  WingetAppStatus,
  WingetStatusResponse,
} from '../shared/types';
import { SystemPage } from './SystemPage';

type StorageTabId = 'junk' | 'analyzer' | 'smart' | 'uninstaller' | 'apps' | 'debloat';

export type StoragePageProps = ModulePageProps & {
  /** Same module shown as two menu entries: disk tools or installed programs. */
  section?: 'disk' | 'programs';
};

type AnalyzerMode = 'large' | 'duplicates';
type WingetFilter = 'all' | WingetAppCategory;

const LARGE_THRESHOLDS = [50, 100, 250, 500];

const WINGET_CATEGORY_LABELS: { id: WingetFilter; label: string }[] = [
  { id: 'all', label: 'Wszystkie' },
  { id: 'gaming', label: 'Gry' },
  { id: 'monitoring', label: 'Monitoring' },
  { id: 'utilities', label: 'Narzędzia' },
  { id: 'browsers', label: 'Przeglądarki' },
  { id: 'runtimes', label: 'Runtime' },
];

function resolveStorageTab(subTab?: string): StorageTabId | null {
  switch (subTab) {
    case 'clean':
    case 'junk':
      return 'junk';
    case 'analyze':
    case 'analyzer':
    case 'duplicates':
      return 'analyzer';
    case 'uninstall':
    case 'uninstaller':
      return 'uninstaller';
    case 'apps':
    case 'winget':
      return 'apps';
    case 'debloat':
      return 'debloat';
    case 'health':
    case 'smart':
      return 'smart';
    default:
      return null;
  }
}

function getSmartHealthBadge(status: SmartDriveHealth['healthStatus']): {
  label: string;
  tone: 'accent' | 'warning' | 'danger' | 'neutral';
} {
  switch (status) {
    case 'Healthy':
      return { label: 'Zdrowy', tone: 'accent' };
    case 'Warning':
      return { label: 'Ostrzeżenie', tone: 'warning' };
    case 'Unhealthy':
      return { label: 'Krytyczny', tone: 'danger' };
    default:
      return { label: 'Nieznany', tone: 'neutral' };
  }
}

function formatFilesCount(count: number): string {
  if (count === 1) return '1 plik';
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) {
    return `${count.toLocaleString('pl-PL')} pliki`;
  }
  return `${count.toLocaleString('pl-PL')} plików`;
}

export function StoragePage(props: StoragePageProps) {
  const {
    isAdmin,
    onNotify,
    onRequestAdmin,
    onRefreshTelemetry,
    initialSubTab,
    onRecordImpact,
    onRequireAdmin,
    section = 'disk',
  } = props;

  const [activeTab, setActiveTab] = useState<StorageTabId>(
    () => resolveStorageTab(initialSubTab) ?? (section === 'programs' ? 'uninstaller' : 'junk')
  );

  useEffect(() => {
    const mapped = resolveStorageTab(initialSubTab);
    if (mapped) setActiveTab(mapped);
  }, [initialSubTab]);

  // Drives overview
  const [drives, setDrives] = useState<DriveInfo[]>([]);
  const [drivesLoading, setDrivesLoading] = useState(false);
  const [drivesRetrying, setDrivesRetrying] = useState(false);
  const [trimming, setTrimming] = useState(false);
  const driveRetryTimerRef = useRef<number | null>(null);

  // Tab 1: Junk cleaner
  const [junkResult, setJunkResult] = useState<JunkScanResult | null>(null);
  const [junkScanning, setJunkScanning] = useState(false);
  const [junkCleaning, setJunkCleaning] = useState(false);
  const [shaderCleaning, setShaderCleaning] = useState(false);
  const [selectedJunkIds, setSelectedJunkIds] = useState<string[]>([]);
  const [lastCleanResult, setLastCleanResult] = useState<JunkCleanResult | null>(null);

  // Tab 2: Analyzer & Duplicates
  const [analyzerMode, setAnalyzerMode] = useState<AnalyzerMode>('large');
  const [minSizeMb, setMinSizeMb] = useState<number>(100);
  const [largeResult, setLargeResult] = useState<LargeFileScanResult | null>(null);
  const [diskAnalysis, setDiskAnalysis] = useState<DiskAnalysisResult | null>(null);
  const [largeScanning, setLargeScanning] = useState(false);
  const [dupResult, setDupResult] = useState<DuplicateScanResult | null>(null);
  const [dupScanning, setDupScanning] = useState(false);
  const [pendingTrashFile, setPendingTrashFile] = useState<{
    path: string;
    name: string;
    sizeBytes?: number;
  } | null>(null);
  const [trashingFile, setTrashingFile] = useState(false);

  // Tab 3: Uninstaller
  const [programs, setPrograms] = useState<InstalledProgram[]>([]);
  const [programsLoaded, setProgramsLoaded] = useState(false);
  const [programsLoading, setProgramsLoading] = useState(false);
  const [programSearch, setProgramSearch] = useState('');
  const [uninstallingId, setUninstallingId] = useState<string | null>(null);
  const [leftoverTarget, setLeftoverTarget] = useState<InstalledProgram | null>(null);
  const [leftovers, setLeftovers] = useState<ProgramLeftover[]>([]);
  const [leftoversScanning, setLeftoversScanning] = useState(false);
  const [selectedLeftoverPaths, setSelectedLeftoverPaths] = useState<string[]>([]);
  const [confirmCleanLeftovers, setConfirmCleanLeftovers] = useState(false);
  const [cleaningLeftovers, setCleaningLeftovers] = useState(false);

  // Tab 4: WinGet Apps
  const [wingetStatus, setWingetStatus] = useState<WingetStatusResponse | null>(null);
  const [wingetLoaded, setWingetLoaded] = useState(false);
  const [wingetLoading, setWingetLoading] = useState(false);
  const [wingetCategory, setWingetCategory] = useState<WingetFilter>('all');
  const [selectedWingetIds, setSelectedWingetIds] = useState<string[]>([]);
  const [wingetInstalling, setWingetInstalling] = useState(false);
  const [wingetUpgradingAll, setWingetUpgradingAll] = useState(false);
  const [wingetLastAction, setWingetLastAction] = useState<WingetActionResult | null>(null);

  // Hibernation & WinSxS utilities inside Clean tab
  const [hiberInfo, setHiberInfo] = useState<HibernationInfo | null>(null);
  const [hiberToggling, setHiberToggling] = useState(false);
  const [winSxSCleaning, setWinSxSCleaning] = useState(false);
  const [winSxSResultMsg, setWinSxSResultMsg] = useState<string | null>(null);

  // Tab 5: SMART
  const [smartDrives, setSmartDrives] = useState<SmartDriveHealth[]>([]);
  const [smartLoaded, setSmartLoaded] = useState(false);
  const [smartLoading, setSmartLoading] = useState(false);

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

  const loadDrives = useCallback(async (retryAttempt = 0) => {
    if (driveRetryTimerRef.current !== null) {
      window.clearTimeout(driveRetryTimerRef.current);
      driveRetryTimerRef.current = null;
    }
    setDrivesLoading(true);
    try {
      const telemetry = await window.fpsmax.getTelemetry();
      const nextDrives = telemetry.drives ?? [];
      setDrives(nextDrives);
      if (nextDrives.length === 0 && retryAttempt < 2) {
        setDrivesRetrying(true);
        driveRetryTimerRef.current = window.setTimeout(() => {
          driveRetryTimerRef.current = null;
          void loadDrives(retryAttempt + 1);
        }, 2500);
      } else {
        setDrivesRetrying(false);
      }
    } catch {
      setDrivesRetrying(false);
    } finally {
      setDrivesLoading(false);
    }
  }, []);

  const handleScanJunk = useCallback(async () => {
    setJunkScanning(true);
    try {
      const res = await window.fpsmax.scanJunk();
      setJunkResult(res);
      const safeDefaults = res.categories
        .filter((c) => c.safeByDefault && c.sizeBytes > 0)
        .map((c) => c.id);
      setSelectedJunkIds(
        safeDefaults.length > 0
          ? safeDefaults
          : res.categories.filter((c) => c.safeByDefault).map((c) => c.id)
      );
    } catch (err) {
      onNotify(
        `Nie udało się przeskanować plików śmieci: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setJunkScanning(false);
    }
  }, [onNotify]);

  const handleOptimizeDrives = useCallback(async () => {
    if (!isAdmin) {
      promptAdmin('Optymalizacja SSD (TRIM)');
      return;
    }
    setTrimming(true);
    try {
      const res = await window.fpsmax.optimizeDrives();
      onNotify(res.message, res.success ? 'success' : 'warning');
      await loadDrives(0);
    } catch (err) {
      onNotify(
        `Błąd podczas optymalizacji TRIM: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setTrimming(false);
    }
  }, [isAdmin, loadDrives, onNotify, promptAdmin]);

  const handleCleanJunk = async () => {
    if (selectedJunkIds.length === 0) {
      onNotify('Zaznacz przynajmniej jedną kategorię do wyczyszczenia.', 'warning');
      return;
    }
    setJunkCleaning(true);
    try {
      const res = await window.fpsmax.cleanJunk(selectedJunkIds);
      setLastCleanResult(res);
      if (res.freedBytes > 0) {
        onRecordImpact?.({ freedBytes: res.freedBytes });
      }
      onNotify(
        `Zwolniono ${formatBytes(res.freedBytes)} (${formatFilesCount(res.deletedFiles)}).`,
        'success'
      );
      await Promise.all([handleScanJunk(), loadDrives(0)]);
      onRefreshTelemetry?.();
    } catch (err) {
      onNotify(
        `Błąd podczas czyszczenia: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setJunkCleaning(false);
    }
  };

  const handleCleanShaders = async () => {
    setShaderCleaning(true);
    try {
      const res = await window.fpsmax.cleanShaderCache();
      setLastCleanResult(res);
      if (res.freedBytes > 0) {
        onRecordImpact?.({ freedBytes: res.freedBytes });
      }
      onNotify(
        `Cache shaderów GPU wyczyszczony — zwolniono ${formatBytes(res.freedBytes)}.`,
        'success'
      );
      await Promise.all([handleScanJunk(), loadDrives(0)]);
      onRefreshTelemetry?.();
    } catch (err) {
      onNotify(
        `Nie udało się wyczyścić cache shaderów: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setShaderCleaning(false);
    }
  };

  const handleScanLargeFiles = useCallback(
    async (threshold = minSizeMb) => {
      setLargeScanning(true);
      try {
        const [largeRes, analysisRes] = await Promise.all([
          window.fpsmax.scanLargeFiles(threshold),
          window.fpsmax.analyzeDisk().catch(() => null),
        ]);
        setLargeResult(largeRes);
        if (analysisRes) setDiskAnalysis(analysisRes);
      } catch (err) {
        onNotify(
          `Błąd analizy dużych plików: ${err instanceof Error ? err.message : 'Błąd'}`,
          'error'
        );
      } finally {
        setLargeScanning(false);
      }
    },
    [minSizeMb, onNotify]
  );

  const handleScanDuplicates = useCallback(async () => {
    setDupScanning(true);
    try {
      const res = await window.fpsmax.scanDuplicates();
      setDupResult(res);
      onNotify(
        res.totalGroups > 0
          ? `Znaleziono ${res.totalGroups} grup duplikatów (${formatBytes(res.totalWastedBytes)} do odzyskania).`
          : 'Nie wykryto duplikatów plików powyżej 1 MB.',
        'info'
      );
    } catch (err) {
      onNotify(
        `Błąd skanowania duplikatów: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setDupScanning(false);
    }
  }, [onNotify]);

  const handleConfirmTrashFile = async () => {
    if (!pendingTrashFile) return;
    setTrashingFile(true);
    try {
      const res = await window.fpsmax.deleteToRecycleBin(pendingTrashFile.path);
      if (res.success) {
        if (pendingTrashFile.sizeBytes && pendingTrashFile.sizeBytes > 0) {
          onRecordImpact?.({ freedBytes: pendingTrashFile.sizeBytes });
        }
        onNotify(`Przeniesiono do Kosza: ${pendingTrashFile.name}`, 'success');
        setLargeResult((prev) =>
          prev
            ? {
                ...prev,
                files: prev.files.filter((f) => f.path !== pendingTrashFile.path),
              }
            : prev
        );
        setDupResult((prev) => {
          if (!prev) return prev;
          const updatedGroups = prev.groups
            .map((g) => {
              const remaining = g.files.filter((f) => f.path !== pendingTrashFile.path);
              return {
                ...g,
                files: remaining,
                wastedBytes: Math.max(0, remaining.length - 1) * g.sizeBytes,
              };
            })
            .filter((g) => g.files.length > 1);
          return {
            ...prev,
            groups: updatedGroups,
            totalGroups: updatedGroups.length,
            totalWastedBytes: updatedGroups.reduce((acc, g) => acc + g.wastedBytes, 0),
          };
        });
        await loadDrives(0);
        onRefreshTelemetry?.();
      } else {
        onNotify(res.message || 'Nie udało się przenieść pliku do Kosza.', 'warning');
      }
    } catch (err) {
      onNotify(
        `Błąd przenoszenia do Kosza: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setTrashingFile(false);
      setPendingTrashFile(null);
    }
  };

  const handleOpenInExplorer = async (filePath: string) => {
    try {
      const res = await window.fpsmax.openInExplorer(filePath);
      if (!res.success) {
        onNotify(res.message || 'Nie można otworzyć lokalizacji pliku.', 'warning');
      }
    } catch {
      onNotify('Nie udało się otworzyć Eksploratora Windows.', 'error');
    }
  };

  const loadPrograms = useCallback(async () => {
    setProgramsLoading(true);
    try {
      const list = await window.fpsmax.getInstalledPrograms();
      setPrograms(list);
      setProgramsLoaded(true);
    } catch (err) {
      onNotify(
        `Błąd wczytywania listy programów: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setProgramsLoading(false);
    }
  }, [onNotify]);

  const handleUninstallProgram = async (prog: InstalledProgram) => {
    setUninstallingId(prog.id);
    try {
      const res = await window.fpsmax.uninstallProgram(prog.id);
      if (res.requiresAdmin) {
        promptAdmin(`Odinstalowanie ${prog.name}`);
      } else {
        onNotify(res.message, res.success ? 'info' : 'warning');
      }
    } catch (err) {
      onNotify(
        `Błąd uruchamiania deinstalatora: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setUninstallingId(null);
    }
  };

  const handleScanLeftovers = async (prog: InstalledProgram) => {
    setLeftoverTarget(prog);
    setLeftovers([]);
    setSelectedLeftoverPaths([]);
    setLeftoversScanning(true);
    try {
      const found = await window.fpsmax.scanProgramLeftovers(
        prog.name,
        prog.installLocation || undefined
      );
      setLeftovers(found);
      setSelectedLeftoverPaths(found.filter((l) => l.safe).map((l) => l.path));
      if (found.length === 0) {
        onNotify(`Nie znaleziono pozostałości dla „${prog.name}”.`, 'info');
      }
    } catch (err) {
      onNotify(
        `Błąd skanowania pozostałości: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setLeftoversScanning(false);
    }
  };

  const handleConfirmCleanLeftovers = async () => {
    if (selectedLeftoverPaths.length === 0) return;
    setCleaningLeftovers(true);
    try {
      const reclaimedEstimate = leftovers
        .filter((l) => selectedLeftoverPaths.includes(l.path))
        .reduce((acc, l) => acc + l.sizeBytes, 0);
      const res = await window.fpsmax.cleanProgramLeftovers(selectedLeftoverPaths);
      onNotify(res.message, res.success ? 'success' : 'warning');
      if (res.success) {
        if (reclaimedEstimate > 0) {
          onRecordImpact?.({ freedBytes: reclaimedEstimate });
        }
        setLeftovers((prev) => prev.filter((l) => !selectedLeftoverPaths.includes(l.path)));
        setSelectedLeftoverPaths([]);
        await loadDrives(0);
        onRefreshTelemetry?.();
      }
    } catch (err) {
      onNotify(
        `Błąd usuwania pozostałości: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setCleaningLeftovers(false);
      setConfirmCleanLeftovers(false);
    }
  };

  const loadHibernationInfo = useCallback(async () => {
    try {
      const info = await window.fpsmax.getHibernationInfo();
      setHiberInfo(info);
    } catch {
      // non-fatal
    }
  }, []);

  const handleToggleHibernation = async () => {
    if (!hiberInfo) return;
    if (!isAdmin) {
      promptAdmin('Zarządzanie hibernacją (hiberfil.sys)');
      return;
    }
    const nextEnabled = !hiberInfo.enabled;
    const prevBytes = hiberInfo.fileSizeBytes;
    setHiberToggling(true);
    try {
      const res = await window.fpsmax.setHibernationEnabled(nextEnabled);
      if (res.requiresAdmin) {
        promptAdmin('Zarządzanie hibernacją (hiberfil.sys)');
      } else {
        onNotify(res.message, res.success ? 'success' : 'warning');
        if (res.success && !nextEnabled && prevBytes > 0) {
          onRecordImpact?.({ freedBytes: prevBytes });
        }
        await Promise.all([loadHibernationInfo(), loadDrives(0)]);
        onRefreshTelemetry?.();
      }
    } catch (err) {
      onNotify(
        `Błąd zmiany hibernacji: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setHiberToggling(false);
    }
  };

  const handleRunWinSxSCleanup = async () => {
    if (!isAdmin) {
      promptAdmin('Czyszczenie magazynu WinSxS (DISM)');
      return;
    }
    setWinSxSCleaning(true);
    setWinSxSResultMsg(null);
    try {
      const res = await window.fpsmax.runWinSxSCleanup();
      if (res.requiresAdmin) {
        promptAdmin('Czyszczenie magazynu WinSxS (DISM)');
      } else {
        setWinSxSResultMsg(res.message);
        onNotify(res.message, res.success ? 'success' : 'warning');
        await loadDrives(0);
        onRefreshTelemetry?.();
      }
    } catch (err) {
      onNotify(
        `Błąd czyszczenia WinSxS: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setWinSxSCleaning(false);
    }
  };

  const loadWingetStatus = useCallback(async () => {
    setWingetLoading(true);
    try {
      const status = await window.fpsmax.getWingetStatus();
      setWingetStatus(status);
      setWingetLoaded(true);
    } catch (err) {
      onNotify(
        `Błąd sprawdzania statusu WinGet: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setWingetLoading(false);
    }
  }, [onNotify]);

  const handleInstallWingetSelected = async () => {
    if (selectedWingetIds.length === 0) return;
    setWingetInstalling(true);
    try {
      const res = await window.fpsmax.installWingetApps(selectedWingetIds);
      setWingetLastAction(res);
      onNotify(res.message, res.success ? 'success' : 'warning');
      if (res.success) {
        setSelectedWingetIds([]);
        await loadWingetStatus();
      }
    } catch (err) {
      onNotify(
        `Błąd instalacji WinGet: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setWingetInstalling(false);
    }
  };

  const handleUpgradeAllWinget = async () => {
    setWingetUpgradingAll(true);
    try {
      const res = await window.fpsmax.upgradeAllWingetApps();
      setWingetLastAction(res);
      onNotify(res.message, res.success ? 'success' : 'warning');
      await loadWingetStatus();
    } catch (err) {
      onNotify(
        `Błąd aktualizacji programów WinGet: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setWingetUpgradingAll(false);
    }
  };

  const loadSmartHealth = useCallback(async () => {
    setSmartLoading(true);
    try {
      const data = await window.fpsmax.getDriveHealth();
      setSmartDrives(data);
      setSmartLoaded(true);
    } catch (err) {
      onNotify(
        `Błąd odczytu danych SMART: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setSmartLoading(false);
    }
  }, [onNotify]);

  // Initial load
  useEffect(() => {
    if (section === 'programs') return;
    void loadDrives(0);
    void handleScanJunk();
    void loadHibernationInfo();
    return () => {
      if (driveRetryTimerRef.current !== null) {
        window.clearTimeout(driveRetryTimerRef.current);
        driveRetryTimerRef.current = null;
      }
    };
  }, [section, loadDrives, handleScanJunk, loadHibernationInfo]);

  // Lazy load secondary tabs
  useEffect(() => {
    if (activeTab === 'uninstaller' && !programsLoaded && !programsLoading) {
      void loadPrograms();
    }
    if (activeTab === 'apps' && !wingetLoaded && !wingetLoading) {
      void loadWingetStatus();
    }
    if (activeTab === 'smart' && !smartLoaded && !smartLoading) {
      void loadSmartHealth();
    }
  }, [
    activeTab,
    programsLoaded,
    programsLoading,
    loadPrograms,
    wingetLoaded,
    wingetLoading,
    loadWingetStatus,
    smartLoaded,
    smartLoading,
    loadSmartHealth,
  ]);

  const toggleJunkId = (id: string) => {
    setSelectedJunkIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  // Selection presets
  const dailyPresetIds = useMemo(() => {
    if (!junkResult) return [];
    const daily = junkResult.categories
      .filter(
        (c) =>
          c.safeByDefault &&
          c.group !== 'shaders' &&
          c.group !== 'launchers' &&
          c.group !== 'recycle'
      )
      .map((c) => c.id);
    return daily.length > 0
      ? daily
      : junkResult.categories.filter((c) => c.safeByDefault).map((c) => c.id);
  }, [junkResult]);

  const gamingPresetIds = useMemo(() => {
    if (!junkResult) return [];
    return junkResult.categories
      .filter(
        (c) =>
          c.safeByDefault || c.group === 'shaders' || c.group === 'launchers'
      )
      .map((c) => c.id);
  }, [junkResult]);

  const activePreset = useMemo(() => {
    if (!junkResult || selectedJunkIds.length === 0) return 'none';
    const selectedSet = new Set(selectedJunkIds);
    const sameSet = (ids: string[]) =>
      ids.length === selectedSet.size && ids.every((id) => selectedSet.has(id));
    if (sameSet(dailyPresetIds)) return 'daily';
    if (sameSet(gamingPresetIds)) return 'gaming';
    if (selectedJunkIds.length === junkResult.categories.length) return 'all';
    return 'custom';
  }, [junkResult, selectedJunkIds, dailyPresetIds, gamingPresetIds]);

  const selectedJunkStats = useMemo(() => {
    if (!junkResult) return { bytes: 0, files: 0 };
    return junkResult.categories.reduce(
      (acc, cat) => {
        if (selectedJunkIds.includes(cat.id)) {
          acc.bytes += cat.sizeBytes;
          acc.files += cat.fileCount;
        }
        return acc;
      },
      { bytes: 0, files: 0 }
    );
  }, [junkResult, selectedJunkIds]);

  const filteredPrograms = useMemo(() => {
    const q = programSearch.trim().toLowerCase();
    if (!q) return programs;
    return programs.filter(
      (p) =>
        p.name.toLowerCase().includes(q) || p.publisher.toLowerCase().includes(q)
    );
  }, [programs, programSearch]);

  const wingetAppsList = useMemo<WingetAppStatus[]>(() => {
    const base: WingetAppStatus[] =
      wingetStatus?.apps && wingetStatus.apps.length > 0
        ? wingetStatus.apps
        : WINGET_APPS_CATALOG.map((item) => ({
            ...item,
            installed: false,
            hasUpdate: false,
          }));
    if (wingetCategory === 'all') return base;
    return base.filter((app) => app.category === wingetCategory);
  }, [wingetStatus, wingetCategory]);

  const tabs = useMemo(
    () => section === 'disk' ? [
      { id: 'junk', label: 'Czyszczenie' },
      { id: 'analyzer', label: 'Duże pliki i duplikaty' },
      { id: 'smart', label: 'Kondycja dysków' },
    ] : [
      {
        id: 'uninstaller',
        label: 'Zainstalowane',
        count: programsLoaded ? programs.length : undefined,
      },
      {
        id: 'apps',
        label: 'Instalacja i aktualizacje',
        count:
          wingetStatus && wingetStatus.outdatedCount > 0
            ? wingetStatus.outdatedCount
            : undefined,
      },
      { id: 'debloat', label: 'Zbędne aplikacje Windows' },
    ],
    [section, programsLoaded, programs.length, wingetStatus]
  );

  return (
    <div className="animate-view-enter space-y-6">
      {/* Clean Borderless Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-[30px] font-bold leading-tight tracking-tight text-[var(--text-primary)]">
            {section === 'programs' ? 'Programy' : 'Dysk'}
          </h1>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">
            {section === 'programs'
              ? 'Odinstaluj, zainstaluj i zaktualizuj programy.'
              : 'Zwolnij miejsce i sprawdź stan dysków.'}
          </p>
        </div>
      </div>

      {/* macOS-Style 3-Segment Proportional Storage Cards */}
      {section === 'programs' ? null : drives.length === 0 ? (
        drivesLoading || drivesRetrying ? (
          <Card className="p-5 space-y-3.5 animate-pulse">
            <div className="h-4 w-44 rounded bg-white/10" />
            <div className="h-3 w-full rounded-full bg-white/[0.07]" />
            <div className="flex gap-6">
              <div className="h-3.5 w-32 rounded bg-white/[0.06]" />
              <div className="h-3.5 w-32 rounded bg-white/[0.06]" />
            </div>
          </Card>
        ) : (
          <div className="rounded-2xl border border-[var(--border-subtle,rgba(255,255,255,0.07))] bg-[var(--bg-surface)] px-5 py-4 text-sm text-[var(--text-secondary)]">
            Brak wykrytych dysków logicznych.
          </div>
        )
      ) : (
        <div
          className={cn(
            'grid grid-cols-1 gap-4',
            drives.length === 2 && 'md:grid-cols-2',
            drives.length >= 3 && 'md:grid-cols-2 xl:grid-cols-3'
          )}
        >
          {drives.map((drive, index) => {
            const isSystemDrive =
              drive.letter.toUpperCase().startsWith('C') || index === 0;
            const reclaimBytes = isSystemDrive
              ? Math.min(drive.usedBytes, junkResult?.totalBytes ?? 0)
              : 0;
            const systemUsedBytes = Math.max(0, drive.usedBytes - reclaimBytes);
            const total = Math.max(1, drive.totalBytes);
            const rawReclaimPct = (reclaimBytes / total) * 100;
            const reclaimPct =
              reclaimBytes > 0 ? Math.max(1.5, Math.min(100, rawReclaimPct)) : 0;
            const systemPct = Math.max(
              0,
              Math.min(100 - reclaimPct, (systemUsedBytes / total) * 100)
            );

            return (
              <Card key={drive.letter} className="p-5 space-y-3.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <HardDrive className="h-4 w-4 shrink-0 text-[var(--accent)]" />
                    <span className="font-mono text-base font-semibold text-[var(--text-primary)]">
                      {drive.letter}
                    </span>
                    <span className="truncate text-sm text-[var(--text-secondary)]">
                      {drive.label || 'Dysk lokalny'}
                    </span>
                  </div>
                  <div className="flex items-center gap-2.5 shrink-0">
                    <span className="text-xs font-medium uppercase tracking-wide text-[var(--text-muted)]">
                      {drive.driveType}
                    </span>
                    <span className="font-mono text-sm font-medium tabular-nums text-[var(--text-primary)]">
                      {formatBytes(drive.totalBytes)}
                    </span>
                  </div>
                </div>

                {/* 3-Segment Proportional Bar */}
                <div className="flex h-3 w-full overflow-hidden rounded-full bg-white/[0.07]">
                  <div
                    className={cn(
                      'h-full transition-opacity',
                      drive.usedPercent >= 90
                        ? 'bg-red-500/80'
                        : drive.usedPercent >= 78
                          ? 'bg-amber-400/80'
                          : 'bg-zinc-400/75'
                    )}
                    style={{ width: `${systemPct}%` }}
                  />
                  {reclaimPct > 0 && (
                    <div
                      className="h-full bg-[var(--accent)] transition-opacity"
                      style={{ width: `${reclaimPct}%` }}
                    />
                  )}
                </div>

                {/* Clean 13.5px 3-Dot Legend */}
                <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-[13.5px] text-[var(--text-secondary)]">
                  <span className="inline-flex items-center gap-2">
                    <span
                      className={cn(
                        'h-2.5 w-2.5 rounded-full shrink-0',
                        drive.usedPercent >= 90
                          ? 'bg-red-500/80'
                          : drive.usedPercent >= 78
                            ? 'bg-amber-400/80'
                            : 'bg-zinc-400/75'
                      )}
                    />
                    Zajęte:{' '}
                    <strong className="font-mono font-medium tabular-nums text-[var(--text-primary)]">
                      {formatBytes(systemUsedBytes)}
                    </strong>
                  </span>

                  {isSystemDrive && (
                    <span className="inline-flex items-center gap-2">
                      <span className="h-2.5 w-2.5 rounded-full shrink-0 bg-[var(--accent)]" />
                      Śmieci:{' '}
                      <strong className="font-mono font-medium tabular-nums text-[var(--accent)]">
                        {junkScanning && !junkResult
                          ? '…'
                          : formatBytes(reclaimBytes)}
                      </strong>
                    </span>
                  )}

                  <span className="inline-flex items-center gap-2">
                    <span className="h-2.5 w-2.5 rounded-full shrink-0 bg-white/20" />
                    Wolne:{' '}
                    <strong className="font-mono font-medium tabular-nums text-[var(--text-primary)]">
                      {formatBytes(drive.freeBytes)}
                    </strong>
                  </span>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {/* Navigation SubTabs */}
      <SubTabs
        tabs={tabs}
        active={activeTab}
        onChange={(id) => setActiveTab(id as StorageTabId)}
      />

      {/* TAB 1: JUNK CLEANER */}
      {activeTab === 'junk' && (
        <div className="space-y-5">
          {/* Calm Hero Card */}
          <Card className="p-6">
            <div className="flex flex-col gap-5 xl:flex-row xl:items-center xl:justify-between">
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-sm text-[var(--text-secondary)]">
                    Do odzyskania (zaznaczone)
                  </span>
                  {junkResult?.scannedAt && (
                    <span className="text-xs text-[var(--text-muted)] whitespace-nowrap">
                      Ostatni skan: {formatDateTime(junkResult.scannedAt)}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-baseline gap-3">
                  <span className="font-mono text-4xl font-semibold tracking-tight tabular-nums text-[var(--accent)] whitespace-nowrap">
                    {junkScanning && !junkResult
                      ? 'Skanowanie…'
                      : formatBytes(selectedJunkStats.bytes)}
                  </span>
                  {junkResult && (
                    <span className="text-sm text-[var(--text-secondary)] tabular-nums whitespace-nowrap">
                      {formatFilesCount(selectedJunkStats.files)}
                    </span>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                <Button
                  variant="ghost"
                  size="md"
                  className="whitespace-nowrap"
                  onClick={handleScanJunk}
                  loading={junkScanning}
                >
                  <RefreshCw className="h-4 w-4 shrink-0" />
                  Skanuj ponownie
                </Button>
                <Button
                  variant="secondary"
                  size="md"
                  className="whitespace-nowrap"
                  onClick={handleCleanShaders}
                  loading={shaderCleaning}
                >
                  <Cpu className="h-4 w-4 shrink-0 text-[var(--accent)]" />
                  Shadery GPU
                </Button>
                <Button
                  variant="primary"
                  size="lg"
                  className="whitespace-nowrap"
                  onClick={handleCleanJunk}
                  loading={junkCleaning}
                  disabled={junkScanning || selectedJunkIds.length === 0}
                >
                  <Trash2 className="h-4 w-4 shrink-0" />
                  Wyczyść zaznaczone
                </Button>
              </div>
            </div>
          </Card>

          {/* Post-clean rewarding summary banner */}
          {lastCleanResult && (
            <div className="flex items-center justify-between gap-4 rounded-2xl border border-[rgba(var(--accent-rgb),0.36)] bg-[rgba(var(--accent-rgb),0.10)] px-5 py-4">
              <div className="flex items-center gap-3.5">
                <CheckCircle2 className="h-5 w-5 shrink-0 text-[var(--accent)]" />
                <div>
                  <p className="text-[15px] font-medium text-[var(--text-primary)]">
                    Czyszczenie zakończone — odzyskano{' '}
                    <span className="font-mono tabular-nums text-[var(--accent)]">
                      {formatBytes(lastCleanResult.freedBytes)}
                    </span>
                  </p>
                  <p className="text-sm text-[var(--text-primary)]">
                    Usunięto {formatFilesCount(lastCleanResult.deletedFiles)}
                    {lastCleanResult.skippedFiles > 0 && (
                      <>
                        {' '}• pominięto {formatFilesCount(lastCleanResult.skippedFiles)} w użyciu
                      </>
                    )}
                  </p>
                </div>
              </div>
              <Button variant="ghost" size="sm" onClick={() => setLastCleanResult(null)}>
                Ukryj
              </Button>
            </div>
          )}

          {/* 1-Click Selection Presets */}
          {junkResult && junkResult.categories.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedJunkIds(dailyPresetIds)}
                  className={cn(
                    'inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-sm font-medium transition-colors',
                    activePreset === 'daily'
                      ? 'border-[rgba(var(--accent-rgb),0.55)] bg-white/[0.09] text-[var(--text-primary)]'
                      : 'border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:text-[var(--text-primary)]'
                  )}
                >
                  <ShieldCheck className="h-4 w-4" />
                  Bezpieczne codzienne
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedJunkIds(gamingPresetIds)}
                  className={cn(
                    'inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-sm font-medium transition-colors',
                    activePreset === 'gaming'
                      ? 'border-[rgba(var(--accent-rgb),0.55)] bg-white/[0.09] text-[var(--text-primary)]'
                      : 'border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:text-[var(--text-primary)]'
                  )}
                >
                  <Gamepad2 className="h-4 w-4" />
                  Pełne pod gry (+Shadery)
                </button>
              </div>

              <div className="flex items-center gap-4 text-sm text-[var(--text-secondary)]">
                <button
                  type="button"
                  onClick={() => setSelectedJunkIds(junkResult.categories.map((c) => c.id))}
                  className={cn(
                    'transition-colors',
                    activePreset === 'all' ? 'text-[var(--text-primary)] font-medium' : 'hover:text-[var(--text-primary)]'
                  )}
                >
                  Wszystkie
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedJunkIds([])}
                  className="hover:text-[var(--text-primary)] transition-colors"
                >
                  Odznacz
                </button>
              </div>
            </div>
          )}

          {/* Skeleton Shimmer during initial scan OR Category Grid */}
          {junkScanning && !junkResult ? (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {Array.from({ length: 6 }).map((_, i) => (
                <Card key={i} className="p-5 animate-pulse">
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex items-start gap-3.5 flex-1">
                      <div className="mt-0.5 h-5 w-5 rounded-md bg-white/10 shrink-0" />
                      <div className="space-y-2 flex-1">
                        <div className="h-4 w-40 rounded bg-white/10" />
                        <div className="h-3.5 w-60 rounded bg-white/[0.06]" />
                      </div>
                    </div>
                    <div className="space-y-1.5 text-right">
                      <div className="h-4 w-16 rounded bg-white/10 ml-auto" />
                      <div className="h-3 w-12 rounded bg-white/[0.06] ml-auto" />
                    </div>
                  </div>
                </Card>
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {(junkResult?.categories ?? []).map((cat: JunkCategory) => {
                const selected = selectedJunkIds.includes(cat.id);

                return (
                  <Card
                    key={cat.id}
                    hover
                    onClick={() => toggleJunkId(cat.id)}
                    className={cn(
                      'p-5 cursor-pointer transition-colors',
                      selected
                        ? 'border-[rgba(var(--accent-rgb),0.50)] bg-[rgba(var(--accent-rgb),0.05)]'
                        : 'opacity-85 hover:opacity-100'
                    )}
                  >
                    <div
                      className="flex items-start justify-between gap-4"
                      title={cat.pathHint}
                    >
                      <div className="flex items-start gap-3.5 min-w-0">
                        <div
                          className={cn(
                            'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition-colors',
                            selected
                              ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                              : 'border-white/20 bg-transparent text-transparent'
                          )}
                        >
                          <Check className="h-3.5 w-3.5 stroke-[3]" />
                        </div>

                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[15px] font-medium text-[var(--text-primary)]">
                              {cat.name}
                            </span>
                            {cat.requiresAdmin && !isAdmin && (
                              <Badge tone="warning">Admin</Badge>
                            )}
                          </div>
                          <p className="text-[13.5px] text-[var(--text-secondary)] leading-relaxed line-clamp-1">
                            {cat.description}
                          </p>
                        </div>
                      </div>

                      <div className="shrink-0 text-right font-mono tabular-nums">
                        <div
                          className={cn(
                            'text-base font-semibold',
                            cat.sizeBytes > 0 ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
                          )}
                        >
                          {formatBytes(cat.sizeBytes)}
                        </div>
                        <div className="text-xs text-[var(--text-muted)] mt-0.5">
                          {formatFilesCount(cat.fileCount)}
                        </div>
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}

          {/* Hibernation & WinSxS Deep Space Utilities */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 pt-1">
            <Card className="p-5 flex flex-col justify-between gap-4">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <Moon className="h-4 w-4 text-[var(--accent)] shrink-0" />
                    <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">
                      Hibernacja (hiberfil.sys)
                    </h3>
                  </div>
                  {hiberInfo && (
                    <Badge tone={hiberInfo.enabled ? 'warning' : 'accent'}>
                      {hiberInfo.enabled
                        ? hiberInfo.fileSizeBytes > 0
                          ? `Zajmuje ${formatBytes(hiberInfo.fileSizeBytes)}`
                          : 'Włączona'
                        : 'Wyłączona'}
                    </Badge>
                  )}
                </div>
                <p className="text-[13.5px] text-[var(--text-secondary)] leading-relaxed">
                  {hiberInfo?.recommendation ||
                    'Wyłączenie hibernacji na komputerze stacjonarnym natychmiast uwalnia 6–16 GB na dysku SSD.'}
                </p>
                {hiberInfo?.isLaptop && hiberInfo.enabled && (
                  <div className="inline-flex items-center gap-2 text-sm text-amber-400">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    Wykryto laptopa — hibernacja chroni stan baterii.
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between gap-2">
                {!isAdmin && <Badge tone="warning">Admin</Badge>}
                <Button
                  variant="secondary"
                  size="sm"
                  className="ml-auto"
                  loading={hiberToggling}
                  disabled={!hiberInfo}
                  onClick={handleToggleHibernation}
                >
                  {hiberInfo?.enabled ? 'Wyłącz hibernację' : 'Włącz hibernację'}
                </Button>
              </div>
            </Card>

            <Card className="p-5 flex flex-col justify-between gap-4">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <Layers className="h-4 w-4 text-[var(--accent)] shrink-0" />
                    <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">
                      Magazyn WinSxS (DISM)
                    </h3>
                  </div>
                  {!isAdmin && <Badge tone="warning">Admin</Badge>}
                </div>
                <p className="text-[13.5px] text-[var(--text-secondary)] leading-relaxed">
                  Bezpiecznie usuwa przestarzałe pliki starych aktualizacji systemu Windows (StartComponentCleanup).
                </p>
                {winSxSResultMsg && (
                  <p className="text-sm text-[var(--accent)]">{winSxSResultMsg}</p>
                )}
              </div>

              <div className="flex justify-end">
                <Button
                  variant="secondary"
                  size="sm"
                  loading={winSxSCleaning}
                  onClick={handleRunWinSxSCleanup}
                >
                  <ListChecks className="h-4 w-4 text-[var(--accent)]" />
                  Oczyść WinSxS
                </Button>
              </div>
            </Card>
          </div>
        </div>
      )}

      {/* TAB 2: ANALYZER & DUPLICATES */}
      {activeTab === 'analyzer' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="inline-flex rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-black/25 p-1">
              <button
                type="button"
                onClick={() => setAnalyzerMode('large')}
                className={cn(
                  'flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors',
                  analyzerMode === 'large'
                    ? 'bg-white/[0.09] text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                )}
              >
                <FileSearch className="h-4 w-4" />
                Duże pliki
              </button>
              <button
                type="button"
                onClick={() => setAnalyzerMode('duplicates')}
                className={cn(
                  'flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors',
                  analyzerMode === 'duplicates'
                    ? 'bg-white/[0.09] text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                )}
              >
                <Copy className="h-4 w-4" />
                Duplikaty
              </button>
            </div>

            {analyzerMode === 'large' ? (
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="flex items-center gap-1.5">
                  {LARGE_THRESHOLDS.map((mb) => (
                    <button
                      key={mb}
                      type="button"
                      onClick={() => setMinSizeMb(mb)}
                      className={cn(
                        'rounded-lg border px-3.5 py-1.5 font-mono text-sm tabular-nums transition-colors',
                        minSizeMb === mb
                          ? 'border-[rgba(var(--accent-rgb),0.55)] bg-white/[0.09] text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle,rgba(255,255,255,0.08))] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      )}
                    >
                      &gt;{mb} MB
                    </button>
                  ))}
                </div>
                <Button
                  variant="primary"
                  size="md"
                  onClick={() => handleScanLargeFiles(minSizeMb)}
                  loading={largeScanning}
                >
                  <Search className="h-4 w-4" />
                  Skanuj
                </Button>
              </div>
            ) : (
              <Button
                variant="primary"
                size="md"
                onClick={handleScanDuplicates}
                loading={dupScanning}
              >
                <Copy className="h-4 w-4" />
                Szukaj duplikatów
              </Button>
            )}
          </div>

          {analyzerMode === 'large' ? (
            <div className="space-y-5">
              {diskAnalysis && diskAnalysis.categories.length > 0 && (
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                  {diskAnalysis.categories.map((cat) => (
                    <Card key={cat.category} className="p-4">
                      <div className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
                        <span
                          className="h-2.5 w-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: cat.color || 'var(--accent)' }}
                        />
                        <span className="truncate">{cat.label}</span>
                      </div>
                      <div className="mt-2 font-mono text-xl font-semibold tabular-nums text-[var(--text-primary)]">
                        {formatBytes(cat.sizeBytes)}
                      </div>
                    </Card>
                  ))}
                </div>
              )}

              <Card className="overflow-hidden">
                {!largeResult ? (
                  <div className="flex flex-col items-center justify-center gap-4 py-14 px-6 text-center">
                    <FileSearch className="h-9 w-9 text-[var(--text-muted)]" />
                    <div className="space-y-1.5">
                      <p className="text-base font-medium text-[var(--text-primary)]">
                        Znajdź największe pliki na dysku
                      </p>
                      <p className="text-sm text-[var(--text-secondary)] max-w-md">
                        Przeszukuje foldery użytkownika (Pobrane, Pulpit, Dokumenty, Wideo) z pominięciem plików systemowych.
                      </p>
                    </div>
                    <Button
                      variant="primary"
                      size="md"
                      onClick={() => handleScanLargeFiles(minSizeMb)}
                      loading={largeScanning}
                    >
                      Rozpocznij skanowanie (&gt;{minSizeMb} MB)
                    </Button>
                  </div>
                ) : largeResult.files.length === 0 ? (
                  <div className="py-12 text-center text-sm text-[var(--text-secondary)]">
                    Nie znaleziono plików większych niż {largeResult.minSizeMb} MB.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-[var(--border-subtle,rgba(255,255,255,0.07))] text-xs uppercase tracking-wider text-[var(--text-muted)]">
                          <th className="py-3.5 px-5 font-medium">Plik</th>
                          <th className="py-3.5 px-4 font-medium text-right">Rozmiar</th>
                          <th className="py-3.5 px-5 font-medium text-right">Akcje</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-subtle,rgba(255,255,255,0.05))] text-sm">
                        {largeResult.files.map((file: LargeFileEntry) => (
                          <tr
                            key={file.path}
                            className="hover:bg-white/[0.02] transition-colors"
                          >
                            <td className="py-3.5 px-5 max-w-[440px]" title={file.path}>
                              <div className="font-medium text-[var(--text-primary)] truncate">
                                {file.name}
                              </div>
                              <div className="text-xs text-[var(--text-muted)] truncate mt-0.5">
                                {file.directory}
                              </div>
                            </td>
                            <td className="py-3.5 px-4 text-right font-mono font-semibold tabular-nums text-[var(--text-primary)] whitespace-nowrap">
                              {formatBytes(file.sizeBytes)}
                            </td>
                            <td className="py-3.5 px-5 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-2">
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => handleOpenInExplorer(file.path)}
                                  title="Pokaż w Eksploratorze"
                                >
                                  <FolderOpen className="h-4 w-4" />
                                  Pokaż
                                </Button>
                                <Button
                                  variant="danger"
                                  size="sm"
                                  onClick={() =>
                                    setPendingTrashFile({
                                      path: file.path,
                                      name: file.name,
                                      sizeBytes: file.sizeBytes,
                                    })
                                  }
                                >
                                  <Trash2 className="h-4 w-4" />
                                  Do Kosza
                                </Button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Card>
            </div>
          ) : (
            <div className="space-y-4">
              {!dupResult ? (
                <Card className="flex flex-col items-center justify-center gap-4 py-14 px-6 text-center">
                  <Copy className="h-9 w-9 text-[var(--text-muted)]" />
                  <div className="space-y-1.5">
                    <p className="text-base font-medium text-[var(--text-primary)]">
                      Wyszukiwarka duplikatów plików
                    </p>
                    <p className="text-sm text-[var(--text-secondary)] max-w-md">
                      Wykrywa identyczne kopie plików powyżej 1 MB, aby bezpiecznie przenieść zbędne duplikaty do Kosza.
                    </p>
                  </div>
                  <Button
                    variant="primary"
                    size="md"
                    onClick={handleScanDuplicates}
                    loading={dupScanning}
                  >
                    Skanuj duplikaty
                  </Button>
                </Card>
              ) : dupResult.groups.length === 0 ? (
                <Card className="py-12 text-center text-sm text-[var(--text-secondary)]">
                  Nie wykryto żadnych duplikatów plików w folderach użytkownika.
                </Card>
              ) : (
                <>
                  <div className="flex items-center justify-between px-1 text-sm text-[var(--text-secondary)]">
                    <span>
                      Wykryto <strong className="text-[var(--text-primary)]">{dupResult.totalGroups}</strong> grup duplikatów
                    </span>
                    <span>
                      Do odzyskania:{' '}
                      <strong className="text-[var(--accent)] font-mono tabular-nums">
                        {formatBytes(dupResult.totalWastedBytes)}
                      </strong>
                    </span>
                  </div>

                  {dupResult.groups.map((group) => (
                    <Card key={group.hash} className="p-5 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[var(--border-subtle,rgba(255,255,255,0.06))]">
                        <span className="text-sm font-medium text-[var(--text-primary)]">
                          {group.files.length} identyczne pliki •{' '}
                          <span className="font-mono tabular-nums text-[var(--text-primary)]">
                            {formatBytes(group.sizeBytes)}
                          </span>
                        </span>
                        <Badge tone="warning">
                          Oszczędność: {formatBytes(group.wastedBytes)}
                        </Badge>
                      </div>

                      <div className="space-y-2">
                        {group.files.map((file, idx) => (
                          <div
                            key={file.path}
                            className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-white/[0.02] px-4 py-3 text-sm"
                            title={file.path}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2.5">
                                <span className="font-medium text-[var(--text-primary)] truncate">
                                  {file.name}
                                </span>
                                {idx === 0 && <Badge tone="accent">Oryginał</Badge>}
                              </div>
                            </div>

                            <div className="flex items-center gap-2 shrink-0">
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => handleOpenInExplorer(file.path)}
                                title="Pokaż w Eksploratorze"
                              >
                                <FolderOpen className="h-4 w-4" />
                              </Button>
                              <Button
                                variant={idx === 0 ? 'ghost' : 'danger'}
                                size="sm"
                                onClick={() =>
                                  setPendingTrashFile({
                                    path: file.path,
                                    name: file.name,
                                    sizeBytes: group.sizeBytes,
                                  })
                                }
                              >
                                <Trash2 className="h-4 w-4" />
                                Do Kosza
                              </Button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </Card>
                  ))}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: UNINSTALLER */}
      {activeTab === 'uninstaller' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[240px]">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={programSearch}
                onChange={(e) => setProgramSearch(e.target.value)}
                placeholder="Szukaj programu lub wydawcy…"
                className="h-10 w-full rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-[var(--bg-surface)] pl-10 pr-4 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[rgba(var(--accent-rgb),0.55)] focus:outline-none"
              />
            </div>

            <Button
              variant="secondary"
              size="md"
              onClick={loadPrograms}
              loading={programsLoading}
            >
              <RefreshCw className="h-4 w-4" />
              Odśwież
            </Button>
          </div>

          {leftoverTarget && (
            <Card className="p-5 border-[rgba(var(--accent-rgb),0.38)] space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-semibold text-[var(--text-primary)]">
                    Pozostałości: {leftoverTarget.name}
                  </h3>
                  <p className="text-sm text-[var(--text-secondary)]">
                    Zaznaczone elementy zostaną przeniesione do Kosza po potwierdzeniu.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {leftovers.length > 0 && (
                    <Button
                      variant="danger"
                      size="sm"
                      disabled={selectedLeftoverPaths.length === 0}
                      loading={cleaningLeftovers}
                      onClick={() => setConfirmCleanLeftovers(true)}
                    >
                      <Trash2 className="h-4 w-4" />
                      Usuń zaznaczone ({selectedLeftoverPaths.length})
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setLeftoverTarget(null);
                      setLeftovers([]);
                    }}
                  >
                    Zamknij
                  </Button>
                </div>
              </div>

              {leftoversScanning ? (
                <div className="py-4 text-sm text-[var(--text-secondary)]">
                  Przeszukiwanie pozostałych folderów i skrótów…
                </div>
              ) : leftovers.length === 0 ? (
                <div className="rounded-xl bg-white/[0.02] px-4 py-3 text-sm text-[var(--text-secondary)]">
                  Brak wykrytych pozostałości dla tego programu.
                </div>
              ) : (
                <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                  {leftovers.map((item) => {
                    const checked = selectedLeftoverPaths.includes(item.path);
                    return (
                      <div
                        key={item.id}
                        onClick={() =>
                          setSelectedLeftoverPaths((prev) =>
                            prev.includes(item.path)
                              ? prev.filter((p) => p !== item.path)
                              : [...prev, item.path]
                          )
                        }
                        className={cn(
                          'flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-sm cursor-pointer transition-colors',
                          checked
                            ? 'border-[rgba(var(--accent-rgb),0.45)] bg-[rgba(var(--accent-rgb),0.10)]'
                            : 'border-[var(--border-subtle,rgba(255,255,255,0.06))] bg-white/[0.02]'
                        )}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div
                            className={cn(
                              'flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors',
                              checked
                                ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                                : 'border-white/20 text-transparent'
                            )}
                          >
                            <Check className="h-3 w-3 stroke-[3]" />
                          </div>
                          <span className="truncate font-mono text-sm text-[var(--text-primary)]" title={item.path}>
                            {item.path}
                          </span>
                        </div>
                        <span className="shrink-0 font-mono text-sm tabular-nums text-[var(--text-secondary)]">
                          {formatBytes(item.sizeBytes)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>
          )}

          <Card className="overflow-hidden">
            {programsLoading && programs.length === 0 ? (
              <div className="p-5 space-y-3 animate-pulse">
                {Array.from({ length: 5 }).map((_, i) => (
                  <div key={i} className="flex items-center justify-between py-2">
                    <div className="space-y-1.5">
                      <div className="h-4 w-48 rounded bg-white/10" />
                      <div className="h-3 w-28 rounded bg-white/[0.06]" />
                    </div>
                    <div className="h-8 w-36 rounded-lg bg-white/[0.06]" />
                  </div>
                ))}
              </div>
            ) : filteredPrograms.length === 0 ? (
              <div className="py-12 text-center text-sm text-[var(--text-secondary)]">
                Brak programów pasujących do wyszukiwania.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[var(--border-subtle,rgba(255,255,255,0.07))] text-xs uppercase tracking-wider text-[var(--text-muted)]">
                      <th className="py-3.5 px-5 font-medium">Program</th>
                      <th className="py-3.5 px-4 font-medium">Wersja</th>
                      <th className="py-3.5 px-4 font-medium text-right">Rozmiar</th>
                      <th className="py-3.5 px-5 font-medium text-right">Akcje</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle,rgba(255,255,255,0.05))] text-sm">
                    {filteredPrograms.map((prog) => (
                      <tr
                        key={prog.id}
                        className="hover:bg-white/[0.02] transition-colors"
                      >
                        <td className="w-full max-w-0 py-3.5 px-5">
                          <div className="flex items-center gap-3">
                            {prog.icon ? (
                              <img src={prog.icon} alt="" className="h-8 w-8 shrink-0 object-contain" />
                            ) : (
                              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/[0.05] text-[var(--text-muted)]">
                                <Package className="h-4 w-4" />
                              </span>
                            )}
                            <div className="min-w-0">
                              <div className="font-medium text-[var(--text-primary)] truncate" title={prog.name}>
                                {prog.name}
                              </div>
                              {prog.publisher && (
                                <div className="text-xs text-[var(--text-muted)] truncate mt-0.5">
                                  {prog.publisher}
                                </div>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="py-3.5 px-4 font-mono text-sm text-[var(--text-secondary)] whitespace-nowrap">
                          {prog.version || '—'}
                        </td>
                        <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[var(--text-primary)] whitespace-nowrap">
                          {prog.estimatedSizeKb > 0
                            ? formatBytes(prog.estimatedSizeKb * 1024)
                            : '—'}
                        </td>
                        <td className="py-3.5 px-5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-2">
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleScanLeftovers(prog)}
                            >
                              <Search className="h-4 w-4" />
                              Pozostałości
                            </Button>
                            <Button
                              variant="danger"
                              size="sm"
                              loading={uninstallingId === prog.id}
                              onClick={() => handleUninstallProgram(prog)}
                            >
                              <PackageX className="h-4 w-4" />
                              Odinstaluj
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
      )}

      {/* TAB 4: WINGET APP INSTALLER & UPDATER */}
      {activeTab === 'apps' && (
        <div className="space-y-5">
          {/* Calm WinGet Hero Card */}
          <Card className="p-6">
            <div className="flex flex-col gap-5 xl:flex-row xl:items-center xl:justify-between">
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-2.5">
                  <Package className="h-5 w-5 text-[var(--accent)]" />
                  <h2 className="text-base font-semibold text-[var(--text-primary)]">
                    Menedżer aplikacji i aktualizacji (WinGet)
                  </h2>
                  {wingetStatus && (
                    <Badge
                      tone={
                        !wingetStatus.wingetAvailable
                          ? 'warning'
                          : wingetStatus.outdatedCount > 0
                            ? 'warning'
                            : 'accent'
                      }
                    >
                      {!wingetStatus.wingetAvailable
                        ? 'WinGet niedostępny'
                        : wingetStatus.outdatedCount > 0
                          ? `Dostępne aktualizacje: ${wingetStatus.outdatedCount}`
                          : 'Wszystko aktualne'}
                    </Badge>
                  )}
                </div>
                <p className="text-sm text-[var(--text-secondary)]">
                  {wingetStatus?.error
                    ? wingetStatus.error
                    : 'Instaluj niezbędne aplikacje gamingowe, narzędzia i biblioteki (VC++/DirectX) lub zaktualizuj wszystkie programy na PC 1 kliknięciem.'}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                <Button
                  variant="ghost"
                  size="md"
                  onClick={loadWingetStatus}
                  loading={wingetLoading}
                >
                  <RefreshCw className="h-4 w-4" />
                  Odśwież
                </Button>
                <Button
                  variant="primary"
                  size="lg"
                  onClick={handleUpgradeAllWinget}
                  loading={wingetUpgradingAll}
                  disabled={wingetStatus ? !wingetStatus.wingetAvailable : false}
                >
                  <ArrowUpCircle className="h-4 w-4" />
                  Aktualizuj wszystkie (WinGet)
                </Button>
              </div>
            </div>
          </Card>

          {wingetLastAction && (
            <div className="flex items-center justify-between gap-4 rounded-2xl border border-[rgba(var(--accent-rgb),0.32)] bg-[rgba(var(--accent-rgb),0.08)] px-5 py-4">
              <div className="flex items-center gap-3">
                <CheckCircle2 className="h-5 w-5 shrink-0 text-[var(--accent)]" />
                <p className="text-sm text-[var(--text-primary)]">{wingetLastAction.message}</p>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setWingetLastAction(null)}
              >
                Ukryj
              </Button>
            </div>
          )}

          {/* Category Filter Pills + Install Selected */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {WINGET_CATEGORY_LABELS.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setWingetCategory(cat.id)}
                  className={cn(
                    'rounded-lg border px-3.5 py-1.5 text-sm font-medium transition-colors',
                    wingetCategory === cat.id
                      ? 'border-[rgba(var(--accent-rgb),0.55)] bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)]'
                      : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  )}
                >
                  {cat.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2.5">
              {selectedWingetIds.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedWingetIds([])}
                  className="text-sm text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
                >
                  Wyczyść ({selectedWingetIds.length})
                </button>
              )}
              <Button
                variant="primary"
                size="md"
                disabled={
                  selectedWingetIds.length === 0 ||
                  (wingetStatus ? !wingetStatus.wingetAvailable : false)
                }
                loading={wingetInstalling}
                onClick={handleInstallWingetSelected}
              >
                <Download className="h-4 w-4" />
                Zainstaluj wybrane ({selectedWingetIds.length})
              </Button>
            </div>
          </div>

          {/* Curated Apps Grid */}
          {wingetLoading && !wingetLoaded ? (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {Array.from({ length: 6 }).map((_, i) => (
                <Card key={i} className="p-5 animate-pulse">
                  <div className="flex items-start gap-3.5">
                    <div className="mt-0.5 h-5 w-5 rounded-md bg-[var(--bg-hover)] shrink-0" />
                    <div className="space-y-2 flex-1">
                      <div className="h-4 w-36 rounded bg-[var(--bg-hover)]" />
                      <div className="h-3.5 w-64 rounded bg-[var(--bg-elevated)]" />
                    </div>
                  </div>
                </Card>
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {wingetAppsList.map((app) => {
                const selected = selectedWingetIds.includes(app.id);
                const canSelect = !app.installed || app.hasUpdate;

                return (
                  <Card
                    key={app.id}
                    hover={canSelect}
                    onClick={() => {
                      if (!canSelect) return;
                      setSelectedWingetIds((prev) =>
                        prev.includes(app.id)
                          ? prev.filter((id) => id !== app.id)
                          : [...prev, app.id]
                      );
                    }}
                    className={cn(
                      'p-5 transition-colors',
                      canSelect ? 'cursor-pointer' : 'opacity-75',
                      selected
                        ? 'border-[rgba(var(--accent-rgb),0.55)] bg-[rgba(var(--accent-rgb),0.06)]'
                        : ''
                    )}
                  >
                    <div
                      className="flex items-start justify-between gap-4"
                      title={
                        app.installedVersion
                          ? `${app.id} • v${app.installedVersion}${
                              app.availableVersion ? ` → v${app.availableVersion}` : ''
                            }`
                          : app.id
                      }
                    >
                      <div className="flex items-start gap-3.5 min-w-0 flex-1">
                        <div
                          className={cn(
                            'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition-colors',
                            !canSelect
                              ? 'border-[rgba(var(--accent-rgb),0.4)] bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)]'
                              : selected
                                ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                                : 'border-[var(--border-strong)] text-transparent'
                          )}
                        >
                          <Check className="h-3.5 w-3.5 stroke-[3]" />
                        </div>

                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[15px] font-medium text-[var(--text-primary)]">
                              {app.name}
                            </span>
                            {app.hasUpdate ? (
                              <Badge tone="warning">Aktualizacja</Badge>
                            ) : app.installed ? (
                              <Badge tone="accent">Zainstalowano</Badge>
                            ) : null}
                          </div>
                          <p className="text-[13.5px] text-[var(--text-secondary)] leading-relaxed line-clamp-2">
                            {app.description}
                          </p>
                        </div>
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 5: SMART DISK HEALTH */}
      {activeTab === 'smart' && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-[var(--text-secondary)]">
              Diagnostyka fizyczna dysków — temperatura, zużycie komórek SSD oraz błędy odczytu i zapisu.
            </p>
            <div className="flex items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={loadSmartHealth}
                loading={smartLoading}
              >
                <RefreshCw className="h-4 w-4" />
                Odśwież
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={handleOptimizeDrives}
                loading={trimming}
              >
                <Wrench className="h-4 w-4" />
                Uruchom SSD TRIM
              </Button>
            </div>
          </div>

          {smartLoading && smartDrives.length === 0 ? (
            <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
              {Array.from({ length: 2 }).map((_, i) => (
                <Card key={i} className="p-6 space-y-4 animate-pulse">
                  <div className="h-5 w-48 rounded bg-white/10" />
                  <div className="grid grid-cols-3 gap-3">
                    <div className="h-16 rounded-xl bg-white/[0.06]" />
                    <div className="h-16 rounded-xl bg-white/[0.06]" />
                    <div className="h-16 rounded-xl bg-white/[0.06]" />
                  </div>
                </Card>
              ))}
            </div>
          ) : smartDrives.length === 0 ? (
            <Card className="py-12 text-center text-sm text-[var(--text-secondary)]">
              Nie udało się odczytać parametrów SMART. Uruchom FPSMAX jako Administrator, aby uzyskać pełny dostęp do czujników dysku.
            </Card>
          ) : (
            <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
              {smartDrives.map((disk) => {
                const health = getSmartHealthBadge(disk.healthStatus);
                const tempWarning = disk.temperatureC !== null && disk.temperatureC >= 55;
                const wearVal = disk.wearPercent ?? 0;

                return (
                  <Card key={disk.deviceId} className="p-6 space-y-5">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <h3 className="text-base font-semibold text-[var(--text-primary)] truncate">
                          {disk.friendlyName}
                        </h3>
                        <p className="mt-1 text-sm text-[var(--text-secondary)] font-mono tabular-nums">
                          {disk.mediaType} • {formatBytes(disk.sizeBytes)}
                          {disk.powerOnHours !== null && (
                            <> • {disk.powerOnHours.toLocaleString('pl-PL')} godz.</>
                          )}
                        </p>
                      </div>
                      <Badge tone={health.tone}>{health.label}</Badge>
                    </div>

                    <div className="grid grid-cols-3 gap-3">
                      <div className="rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.07))] bg-white/[0.02] p-3.5">
                        <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                          <Thermometer className="h-3.5 w-3.5" />
                          Temperatura
                        </div>
                        <div
                          className={cn(
                            'mt-1.5 font-mono text-xl font-semibold tabular-nums',
                            tempWarning ? 'text-amber-400' : 'text-[var(--text-primary)]'
                          )}
                        >
                          {disk.temperatureC !== null ? `${disk.temperatureC} °C` : '—'}
                        </div>
                      </div>

                      <div className="rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.07))] bg-white/[0.02] p-3.5">
                        <div className="text-xs text-[var(--text-secondary)]">Błędy odczytu</div>
                        <div
                          className={cn(
                            'mt-1.5 font-mono text-xl font-semibold tabular-nums',
                            disk.readErrors && disk.readErrors > 0 ? 'text-red-400' : 'text-[var(--text-primary)]'
                          )}
                        >
                          {disk.readErrors !== null ? disk.readErrors : '—'}
                        </div>
                      </div>

                      <div className="rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.07))] bg-white/[0.02] p-3.5">
                        <div className="text-xs text-[var(--text-secondary)]">Błędy zapisu</div>
                        <div
                          className={cn(
                            'mt-1.5 font-mono text-xl font-semibold tabular-nums',
                            disk.writeErrors && disk.writeErrors > 0 ? 'text-red-400' : 'text-[var(--text-primary)]'
                          )}
                        >
                          {disk.writeErrors !== null ? disk.writeErrors : '—'}
                        </div>
                      </div>
                    </div>

                    {disk.wearPercent !== null && (
                      <div className="space-y-2">
                        <div className="flex items-center justify-between text-sm">
                          <span className="text-[var(--text-secondary)]">Zużycie komórek SSD</span>
                          <span className="font-mono font-semibold tabular-nums text-[var(--text-primary)]">
                            {wearVal}%
                          </span>
                        </div>
                        <ProgressBar
                          value={wearVal}
                          tone={wearVal >= 80 ? 'danger' : wearVal >= 50 ? 'warning' : 'accent'}
                        />
                      </div>
                    )}

                    {tempWarning && (
                      <div className="flex items-center gap-2.5 rounded-xl border border-amber-500/25 bg-amber-500/10 px-4 py-3 text-sm text-amber-300">
                        <AlertTriangle className="h-4 w-4 shrink-0" />
                        Podwyższona temperatura dysku — sprawdź chłodzenie obudowy.
                      </div>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* SystemPage owns the debloat state and modals */}
      {activeTab === 'debloat' && <SystemPage {...props} only="debloat" />}

      {/* Modals */}
      <ConfirmModal
        open={Boolean(pendingTrashFile)}
        title="Przenieść plik do Kosza?"
        description={
          pendingTrashFile
            ? `Plik „${pendingTrashFile.name}”${
                pendingTrashFile.sizeBytes ? ` (${formatBytes(pendingTrashFile.sizeBytes)})` : ''
              } zostanie przeniesiony do Kosza systemu Windows, skąd możesz go przywrócić.`
            : ''
        }
        confirmLabel={trashingFile ? 'Przenoszenie…' : 'Przenieś do Kosza'}
        cancelLabel="Anuluj"
        danger
        onConfirm={handleConfirmTrashFile}
        onCancel={() => setPendingTrashFile(null)}
      />

      <ConfirmModal
        open={confirmCleanLeftovers}
        title="Usunąć zaznaczone pozostałości?"
        description={`Zaznaczone elementy (${selectedLeftoverPaths.length}) po aplikacji „${leftoverTarget?.name ?? ''}” zostaną bezpiecznie przeniesione do Kosza.`}
        confirmLabel={cleaningLeftovers ? 'Usuwanie…' : 'Przenieś do Kosza'}
        cancelLabel="Anuluj"
        danger
        onConfirm={handleConfirmCleanLeftovers}
        onCancel={() => setConfirmCleanLeftovers(false)}
      />
    </div>
  );
}

export default StoragePage;
