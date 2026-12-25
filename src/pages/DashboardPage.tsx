import React, { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cpu,
  Flame,
  Globe,
  HardDrive,
  Layers,
  MemoryStick,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Shield,
  ScanSearch,
  Trash2,
  Wand2,
  Wifi,
  X,
  Zap,
} from 'lucide-react';
import type {
  BottleneckFinding,
  HealthAuditResult,
  JunkScanResult,
  LatencyTestResult,
  ProfileId,
  QuickBoostState,
  ShortcutGroup,
  SystemTelemetry,
} from '../shared/types';
import { cn, formatBytes } from '../lib/format';
import { formatImpactSummary, type ImpactStats } from '../lib/impact-store';
import {
  Badge,
  Button,
  Card,
  RingGauge,
  Sparkline,
  type ModulePageProps,
} from '../components/ui';
import { SmoothnessCard } from '../components/SmoothnessCard';
import {
  subscribeBoostActive,
  useTelemetryStore,
  type TelemetryHistory,
} from '../lib/telemetry-store';
import type { NavSectionId } from '../components/Sidebar';

export type { TelemetryHistory };

export interface DashboardPageProps extends ModulePageProps {
  telemetry?: SystemTelemetry | null;
  telemetryHistory?: TelemetryHistory;
  boostState: QuickBoostState;
  activeProfile: ProfileId;
  impactStats: ImpactStats;
  smartScanTrigger?: number;
  onDismissWelcome: () => void;
  onBoostStateChange: React.Dispatch<React.SetStateAction<QuickBoostState>>;
  onProfileChange: (profile: ProfileId) => void;
  onNavigate: (section: NavSectionId, subTab?: string) => void;
}

const BOOST_STEPS = [
  'Zwalnianie nieaktywnej pamięci RAM',
  'Czyszczenie plików tymczasowych TEMP',
  'Odświeżanie pamięci podręcznej DNS',
  'Aktywacja bezpiecznych optymalizacji FPS',
];

const SMART_SCAN_STEPS = [
  { key: 'audit', label: 'Wydajność i FPS' },
  { key: 'junk', label: 'Śmieci i shadery' },
  { key: 'network', label: 'Ping i DNS' },
  { key: 'safety', label: 'Bezpieczeństwo' },
] as const;

const PROFILE_OPTIONS: { id: ProfileId; label: string }[] = [
  { id: 'gaming', label: 'Gry' },
  { id: 'balanced', label: 'Zbalansowany' },
  { id: 'battery', label: 'Oszczędzanie' },
];

type SmartScanPhase = 'idle' | 'scanning' | 'review' | 'done';

interface SmartScanResults {
  audit: HealthAuditResult | null;
  junk: JunkScanResult | null;
  safeJunkCategoryIds: string[];
  safeJunkBytes: number;
  latency: LatencyTestResult | null;
  recommendedTweakIds: string[];
  pendingTweaksCount: number;
}

interface SmartScanSummary {
  freedBytes: number;
  ramFreedMb: number;
  tweaksApplied: number;
  dnsFlushed: boolean;
}

const LiveRamPercentLabel = memo(function LiveRamPercentLabel() {
  const { telemetry } = useTelemetryStore();
  return <>{telemetry ? `${Math.round(telemetry.ramPercent)}%` : 'Gotowe'}</>;
});

const DashboardHealthGauge = memo(function DashboardHealthGauge({
  auditScore,
}: {
  auditScore?: number;
}) {
  const { telemetry } = useTelemetryStore();
  const score = telemetry?.healthScore ?? auditScore ?? 0;

  return (
    <div className="flex flex-col items-center gap-2.5 lg:pr-2">
      <RingGauge
        value={score}
        size={136}
        strokeWidth={9}
        label={telemetry || auditScore !== undefined ? `${Math.round(score)}` : '–'}
        sublabel="na 100"
      />
      <span className="text-sm font-medium text-[var(--text-secondary)]">
        Kondycja systemu
      </span>
    </div>
  );
});

const DashboardTelemetryGrid = memo(function DashboardTelemetryGrid({
  onNavigate,
}: {
  onNavigate: (section: NavSectionId, subTab?: string) => void;
}) {
  const { telemetry, history: telemetryHistory } = useTelemetryStore();

  const primaryGpu = telemetry?.gpus?.[0];
  const freeRamBytes = telemetry
    ? Math.max(0, telemetry.ramTotalBytes - telemetry.ramUsedBytes)
    : 0;

  const gpuPrimaryValue =
    primaryGpu?.utilizationPercent != null
      ? `${Math.round(primaryGpu.utilizationPercent)}%`
      : primaryGpu?.temperatureC != null
        ? `${Math.round(primaryGpu.temperatureC)}°C`
        : primaryGpu
          ? 'Aktywna'
          : '--';

  const gpuSecondaryLine = (() => {
    if (!primaryGpu) return telemetry?.gpuName || 'Wykrywanie…';
    if (primaryGpu.vramUsedMb != null && primaryGpu.vramTotalMb > 0) {
      const usedGb = (primaryGpu.vramUsedMb / 1024).toFixed(1);
      const totalGb = (primaryGpu.vramTotalMb / 1024).toFixed(1);
      return primaryGpu.temperatureC != null
        ? `${usedGb} / ${totalGb} GB VRAM · ${Math.round(primaryGpu.temperatureC)}°C`
        : `${usedGb} / ${totalGb} GB VRAM`;
    }
    if (primaryGpu.temperatureC != null && primaryGpu.utilizationPercent != null) {
      return `${Math.round(primaryGpu.temperatureC)}°C · ${primaryGpu.name}`;
    }
    return primaryGpu.name || telemetry?.gpuName || 'Wykrywanie…';
  })();

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <Card
        hover
        onClick={() => onNavigate('system', 'processes')}
        className="flex flex-col gap-3.5 p-5"
      >
        <div className="flex items-center gap-2 text-sm font-medium text-[var(--text-secondary)]">
          <Cpu className="h-4 w-4 text-[var(--text-secondary)]" />
          CPU
        </div>
        <div className="font-mono-nums text-[28px] font-medium tracking-[-0.02em] leading-none text-[var(--text-primary)]">
          {telemetry ? `${Math.round(telemetry.cpuPercent)}%` : '--'}
        </div>
        <div className="truncate text-[13.5px] text-[var(--text-muted)]">
          {telemetry?.cpuName || 'Odczytywanie…'}
        </div>
        <Sparkline data={telemetryHistory.cpu} height={36} />
      </Card>

      <Card
        hover
        onClick={() => onNavigate('system', 'processes')}
        className="flex flex-col gap-3.5 p-5"
      >
        <div className="flex items-center gap-2 text-sm font-medium text-[var(--text-secondary)]">
          <MemoryStick className="h-4 w-4 text-[var(--text-secondary)]" />
          RAM
        </div>
        <div className="font-mono-nums text-[28px] font-medium tracking-[-0.02em] leading-none text-[var(--text-primary)]">
          {telemetry ? `${Math.round(telemetry.ramPercent)}%` : '--'}
        </div>
        <div className="truncate text-[13.5px] text-[var(--text-muted)]">
          {telemetry ? `${formatBytes(freeRamBytes)} wolne` : 'Odczytywanie…'}
        </div>
        <Sparkline data={telemetryHistory.ram} height={36} color="var(--text-muted)" />
      </Card>

      <Card
        hover
        onClick={() => onNavigate('system', 'bios')}
        className="flex flex-col gap-3.5 p-5"
      >
        <div className="flex items-center gap-2 text-sm font-medium text-[var(--text-secondary)]">
          <Flame className="h-4 w-4 text-[var(--text-secondary)]" />
          GPU
        </div>
        <div className="font-mono-nums text-[28px] font-medium tracking-[-0.02em] leading-none text-[var(--text-primary)]">
          {gpuPrimaryValue}
        </div>
        <div
          className="truncate text-[13.5px] text-[var(--text-muted)]"
          title={primaryGpu?.name || telemetry?.gpuName}
        >
          {gpuSecondaryLine}
        </div>
        <Sparkline data={telemetryHistory.gpu} height={36} color="var(--text-muted)" />
      </Card>

      <Card
        hover
        onClick={() => onNavigate('network', 'ping')}
        className="flex flex-col gap-3.5 p-5"
      >
        <div className="flex items-center gap-2 text-sm font-medium text-[var(--text-secondary)]">
          <Wifi className="h-4 w-4 text-[var(--text-secondary)]" />
          Ping
        </div>
        <div
          className={cn(
            'font-mono-nums text-[28px] font-medium tracking-[-0.02em] leading-none',
            telemetry?.pingMs == null
              ? 'text-[var(--text-primary)]'
              : telemetry.pingMs <= 35
                ? 'text-[var(--text-primary)]'
                : telemetry.pingMs <= 70
                  ? 'text-amber-300'
                  : 'text-rose-400'
          )}
        >
          {telemetry?.pingMs != null ? `${Math.round(telemetry.pingMs)} ms` : '--'}
        </div>
        <div className="truncate text-[13.5px] text-[var(--text-muted)]">
          {telemetry?.networkName || 'Połączenie sieciowe'}
        </div>
        <Sparkline data={telemetryHistory.ping} height={36} color="var(--text-muted)" />
      </Card>
    </div>
  );
});

export function DashboardPage({
  isAdmin,
  onNotify,
  onRequestAdmin,
  onRequireAdmin,
  onRefreshTelemetry,
  onRecordImpact,
  onOpenWizard,
  boostState,
  activeProfile,
  impactStats,
  smartScanTrigger = 0,
  onDismissWelcome,
  onBoostStateChange,
  onProfileChange,
  onNavigate,
}: DashboardPageProps) {
  const [boosting, setBoosting] = useState(false);
  const [boostStepIdx, setBoostStepIdx] = useState(0);
  const [reverting, setReverting] = useState(false);
  const [switchingProfile, setSwitchingProfile] = useState<ProfileId | null>(null);
  const [microLoading, setMicroLoading] = useState<string | null>(null);

  // Smart Scan 3-state machine
  const [scanPhase, setScanPhase] = useState<SmartScanPhase>('idle');
  const [scanStepsDone, setScanStepsDone] = useState<Record<string, boolean>>({});
  const [scanData, setScanData] = useState<SmartScanResults | null>(null);
  const [selectedPillars, setSelectedPillars] = useState({
    junk: true,
    tweaks: true,
    ramDns: true,
  });
  const [executingScan, setExecutingScan] = useState(false);
  const [scanSummary, setScanSummary] = useState<SmartScanSummary | null>(null);
  const lastTriggerRef = useRef(smartScanTrigger);

  const [audit, setAudit] = useState<HealthAuditResult | null>(null);
  const [auditing, setAuditing] = useState(false);
  const [applyingAudit, setApplyingAudit] = useState(false);
  const [showAllFindings, setShowAllFindings] = useState(false);

  const [shortcuts, setShortcuts] = useState<ShortcutGroup[]>([]);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [launchingGroupId, setLaunchingGroupId] = useState<string | null>(null);
  const [showNewGroup, setShowNewGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupPaths, setNewGroupPaths] = useState('');

  const runAudit = useCallback(
    async (silent = false) => {
      if (!window.fpsmax?.runHealthAudit) return;
      setAuditing(true);
      try {
        const res = await window.fpsmax.runHealthAudit();
        setAudit(res);
        if (!silent) {
          onNotify(`Audyt zakończony — wynik kondycji: ${res.score}/100.`, 'info');
        }
      } catch (err) {
        if (!silent) {
          onNotify(
            `Nie udało się wykonać audytu: ${err instanceof Error ? err.message : 'Błąd'}`,
            'error'
          );
        }
      } finally {
        setAuditing(false);
      }
    },
    [onNotify]
  );

  const loadShortcuts = useCallback(async () => {
    if (!window.fpsmax?.getShortcutGroups) return;
    try {
      const groups = await window.fpsmax.getShortcutGroups();
      setShortcuts(Array.isArray(groups) ? groups : []);
    } catch {
      // non-critical
    }
  }, []);

  useEffect(() => {
    runAudit(true);
    loadShortcuts();
  }, [runAudit, loadShortcuts]);

  useEffect(() => {
    return subscribeBoostActive((active) => {
      onBoostStateChange((prev) =>
        prev.active !== active ? { ...prev, active } : prev
      );
    });
  }, [onBoostStateChange]);

  useEffect(() => {
    if (!boosting) {
      setBoostStepIdx(0);
      return;
    }
    const timer = window.setInterval(() => {
      setBoostStepIdx((prev) => (prev < BOOST_STEPS.length - 1 ? prev + 1 : prev));
    }, 550);
    return () => window.clearInterval(timer);
  }, [boosting]);

  const handleStartSmartScan = useCallback(async () => {
    if (!window.fpsmax || scanPhase === 'scanning') return;
    setScanPhase('scanning');
    setScanSummary(null);
    setScanStepsDone({});

    try {
      const auditPromise = window.fpsmax
        .runHealthAudit()
        .then((res) => {
          setScanStepsDone((prev) => ({ ...prev, audit: true }));
          setAudit(res);
          return res;
        })
        .catch(() => {
          setScanStepsDone((prev) => ({ ...prev, audit: true }));
          return null;
        });

      const junkPromise = window.fpsmax
        .scanJunk()
        .then((res) => {
          setScanStepsDone((prev) => ({ ...prev, junk: true }));
          return res;
        })
        .catch(() => {
          setScanStepsDone((prev) => ({ ...prev, junk: true }));
          return null;
        });

      const latencyPromise = window.fpsmax
        .testLatency()
        .then((res) => {
          setScanStepsDone((prev) => ({ ...prev, network: true }));
          return res;
        })
        .catch(() => {
          setScanStepsDone((prev) => ({ ...prev, network: true }));
          return null;
        });

      const tweaksPromise = window.fpsmax
        .getTweaks()
        .then((res) => {
          setScanStepsDone((prev) => ({ ...prev, safety: true }));
          return res;
        })
        .catch(() => {
          setScanStepsDone((prev) => ({ ...prev, safety: true }));
          return [];
        });

      const [auditRes, junkRes, latencyRes, tweaksRes] = await Promise.all([
        auditPromise,
        junkPromise,
        latencyPromise,
        tweaksPromise,
      ]);

      const safeCategories = (junkRes?.categories ?? []).filter(
        (c) => c.safeByDefault && c.sizeBytes > 0 && (!c.requiresAdmin || isAdmin)
      );
      const safeJunkBytes = safeCategories.reduce((acc, c) => acc + c.sizeBytes, 0);

      const pendingRecommended = tweaksRes
        .filter((t) => t.recommended && !t.enabled && t.supported && (!t.requiresAdmin || isAdmin))
        .map((t) => t.id);

      const auditRecs = (auditRes?.recommendedTweakIds ?? []).filter((id) => {
        const match = tweaksRes.find((t) => t.id === id);
        return match ? !match.enabled && (!match.requiresAdmin || isAdmin) : true;
      });
      const mergedRecIds = Array.from(new Set([...auditRecs, ...pendingRecommended]));

      setScanData({
        audit: auditRes,
        junk: junkRes,
        safeJunkCategoryIds: safeCategories.map((c) => c.id),
        safeJunkBytes,
        latency: latencyRes,
        recommendedTweakIds: mergedRecIds,
        pendingTweaksCount: mergedRecIds.length,
      });

      setSelectedPillars({
        junk: safeJunkBytes > 0,
        tweaks: mergedRecIds.length > 0,
        ramDns: true,
      });

      onRecordImpact?.({ scansRun: 1 });
      setScanPhase('review');
    } catch (err) {
      setScanPhase('idle');
      onNotify(
        `Inteligentny Skan przerwany: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    }
  }, [isAdmin, onNotify, onRecordImpact, scanPhase]);

  useEffect(() => {
    if (smartScanTrigger > 0 && smartScanTrigger !== lastTriggerRef.current) {
      lastTriggerRef.current = smartScanTrigger;
      handleStartSmartScan();
    }
  }, [smartScanTrigger, handleStartSmartScan]);

  const handleExecuteSmartScan = async () => {
    if (!window.fpsmax || !scanData || executingScan) return;
    setExecutingScan(true);
    let freedBytes = 0;
    let ramFreedMb = 0;
    let tweaksApplied = 0;
    let dnsFlushed = false;

    try {
      if (selectedPillars.junk && scanData.safeJunkCategoryIds.length > 0) {
        const cleanRes = await window.fpsmax
          .cleanJunk(scanData.safeJunkCategoryIds)
          .catch(() => null);
        if (cleanRes) freedBytes += cleanRes.freedBytes;
      }

      if (selectedPillars.tweaks && scanData.recommendedTweakIds.length > 0) {
        const tweakRes = await window.fpsmax
          .applyRecommendedTweaks(scanData.recommendedTweakIds)
          .catch(() => null);
        if (tweakRes) tweaksApplied += tweakRes.applied;
      }

      if (selectedPillars.ramDns) {
        const [ramRes, dnsRes] = await Promise.all([
          window.fpsmax.boostRam().catch(() => null),
          window.fpsmax.flushDns().catch(() => null),
        ]);
        if (ramRes && ramRes.freedBytes > 0) {
          ramFreedMb = Math.round(ramRes.freedBytes / (1024 * 1024));
        }
        dnsFlushed = Boolean(dnsRes?.success);
      }

      setScanSummary({ freedBytes, ramFreedMb, tweaksApplied, dnsFlushed });
      onRecordImpact?.({
        freedBytes,
        ramFreedMb,
        tweaksApplied,
      });
      setScanPhase('done');
      onRefreshTelemetry?.();
      runAudit(true);

      const parts: string[] = [];
      if (freedBytes > 0) parts.push(`zwolniono ${formatBytes(freedBytes)}`);
      if (ramFreedMb > 0) parts.push(`+${ramFreedMb} MB RAM`);
      if (tweaksApplied > 0) parts.push(`${tweaksApplied} optymalizacji`);
      onNotify(
        parts.length > 0
          ? `Inteligentny Skan wykonany: ${parts.join(' · ')}.`
          : 'Inteligentny Skan zakończony — system odświeżony.',
        'success'
      );
    } catch (err) {
      onNotify(
        `Błąd podczas wykonywania zmian: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setExecutingScan(false);
    }
  };

  const handleQuickBoost = async () => {
    if (!window.fpsmax?.runQuickBoost) return;
    setBoosting(true);
    setBoostStepIdx(0);
    try {
      const res = await window.fpsmax.runQuickBoost();
      setBoostStepIdx(BOOST_STEPS.length);
      onBoostStateChange({
        active: res.success,
        activatedAt: new Date().toISOString(),
        lastResult: res,
      });
      if (res.success) {
        onRecordImpact?.({
          freedBytes: res.cleanedJunkBytes,
          ramFreedMb: Math.round(res.freedRamMb),
          tweaksApplied: res.tweaksApplied,
        });
      }
      onNotify(
        res.summary ||
          `Optymalizacja zakończona: zwolniono ${Math.round(res.freedRamMb)} MB RAM.`,
        res.success ? 'success' : 'warning',
        res.success
          ? {
              label: 'Cofnij',
              onClick: () => {
                handleRevertBoost();
              },
            }
          : undefined
      );
      onRefreshTelemetry?.();
      runAudit(true);
    } catch (err) {
      onNotify(
        `Błąd podczas optymalizacji: ${err instanceof Error ? err.message : 'Nieznany błąd'}`,
        'error'
      );
    } finally {
      setBoosting(false);
    }
  };

  const handleRevertBoost = async () => {
    if (!window.fpsmax?.revertQuickBoost) return;
    setReverting(true);
    try {
      const res = await window.fpsmax.revertQuickBoost();
      if (res.success) {
        onBoostStateChange({ active: false, lastResult: boostState.lastResult });
      }
      onNotify(
        res.message || 'Cofnięto zmiany optymalizacji.',
        res.success ? 'success' : 'warning'
      );
      onRefreshTelemetry?.();
    } catch (err) {
      onNotify(
        `Nie udało się cofnąć optymalizacji: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setReverting(false);
    }
  };

  const handleApplyProfile = async (profileId: ProfileId) => {
    if (!window.fpsmax?.applyProfile || switchingProfile) return;
    const prevProfile = activeProfile;
    setSwitchingProfile(profileId);
    try {
      const res = await window.fpsmax.applyProfile(profileId);
      if (res.requiresAdmin && !isAdmin) {
        if (onRequireAdmin) {
          onRequireAdmin(`Profil „${PROFILE_OPTIONS.find((p) => p.id === profileId)?.label ?? profileId}”`);
        } else {
          onNotify(res.message || 'Ten profil wymaga uprawnień Administratora.', 'warning');
          onRequestAdmin();
        }
        return;
      }
      if (res.success) {
        onProfileChange(profileId);
        onRecordImpact?.({ tweaksApplied: 1 });
      }
      onNotify(
        res.message || 'Zastosowano profil wydajności.',
        res.success ? 'success' : 'warning',
        res.success && prevProfile !== profileId
          ? {
              label: 'Cofnij',
              onClick: () => {
                handleApplyProfile(prevProfile);
              },
            }
          : undefined
      );
      onRefreshTelemetry?.();
    } catch (err) {
      onNotify(
        `Błąd zmiany profilu: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setSwitchingProfile(null);
    }
  };

  const handleMicroAction = async (key: 'ram' | 'temp' | 'shaders' | 'dns') => {
    if (!window.fpsmax || microLoading) return;
    setMicroLoading(key);
    try {
      if (key === 'ram') {
        const res = await window.fpsmax.boostRam();
        if (res.success && res.freedBytes > 0) {
          onRecordImpact?.({ ramFreedMb: Math.round(res.freedBytes / (1024 * 1024)) });
        }
        onNotify(
          res.message || `Zwolniono ${formatBytes(res.freedBytes)} pamięci RAM.`,
          res.success ? 'success' : 'warning'
        );
      } else if (key === 'temp') {
        const res = await window.fpsmax.cleanJunk(['user-temp', 'windows-temp']);
        if (res.freedBytes > 0) {
          onRecordImpact?.({ freedBytes: res.freedBytes });
        }
        onNotify(
          res.message || `Usunięto ${formatBytes(res.freedBytes)} plików tymczasowych.`,
          'success'
        );
      } else if (key === 'shaders') {
        const res = await window.fpsmax.cleanShaderCache();
        if (res.freedBytes > 0) {
          onRecordImpact?.({ freedBytes: res.freedBytes });
        }
        onNotify(
          res.message || `Wyczyszczono ${formatBytes(res.freedBytes)} cache shaderów GPU.`,
          'success'
        );
      } else if (key === 'dns') {
        const res = await window.fpsmax.flushDns();
        onNotify(
          res.message || 'Pamięć podręczna DNS została odświeżona.',
          res.success ? 'success' : 'warning'
        );
      }
      onRefreshTelemetry?.();
    } catch (err) {
      onNotify(
        `Operacja nie powiodła się: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setMicroLoading(null);
    }
  };

  const handleApplyAuditRecommendations = async () => {
    if (!window.fpsmax?.applyRecommendedTweaks || !audit) return;
    setApplyingAudit(true);
    try {
      const ids =
        audit.recommendedTweakIds.length > 0 ? audit.recommendedTweakIds : undefined;
      const res = await window.fpsmax.applyRecommendedTweaks(ids);
      if (res.applied > 0) {
        onRecordImpact?.({ tweaksApplied: res.applied });
      }
      onNotify(
        res.message || `Zastosowano ${res.applied} zalecanych optymalizacji.`,
        res.applied > 0 ? 'success' : 'info'
      );
      onRefreshTelemetry?.();
      runAudit(true);
    } catch (err) {
      onNotify(
        `Nie udało się zastosować zaleceń: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setApplyingAudit(false);
    }
  };

  const handleFindingAction = async (finding: BottleneckFinding) => {
    if (finding.category === 'display' || finding.actionTarget === 'display-settings') {
      try {
        await window.fpsmax?.openDisplaySettings();
      } catch {
        onNotify('Nie udało się otworzyć ustawień ekranu Windows.', 'error');
      }
      return;
    }
    if (finding.category === 'disk') {
      onNavigate('storage', 'clean');
    } else if (finding.category === 'network') {
      onNavigate('network', 'ping');
    } else if (finding.category === 'security') {
      onNavigate('system', 'bios');
    } else if (finding.category === 'ram') {
      onNavigate('system', 'processes');
    } else if (finding.category === 'gpu') {
      onNavigate('system', 'bios');
    } else if (finding.category === 'system') {
      onNavigate('system', 'startup');
    } else {
      onNavigate('gaming', 'tweaks');
    }
  };

  const handleSaveShortcutGroup = async () => {
    const trimmedName = newGroupName.trim();
    const lines = newGroupPaths
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    if (!trimmedName || lines.length === 0) {
      onNotify('Podaj nazwę grupy oraz przynajmniej jedną ścieżkę.', 'warning');
      return;
    }

    const group: ShortcutGroup = {
      id: `grp-${Date.now()}`,
      name: trimmedName,
      icon: 'zap',
      items: lines.map((line) => {
        const clean = line.replace(/^"|"$/g, '');
        const parts = clean.split(/[\\/]/);
        const fileName = parts[parts.length - 1] || clean;
        return { name: fileName, path: clean };
      }),
    };

    try {
      const updated = await window.fpsmax.saveShortcutGroup(group);
      setShortcuts(updated);
      setNewGroupName('');
      setNewGroupPaths('');
      setShowNewGroup(false);
      onNotify(`Zapisano grupę „${trimmedName}”.`, 'success');
    } catch (err) {
      onNotify(
        `Błąd zapisu grupy: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    }
  };

  const handleLaunchGroup = async (id: string) => {
    if (!window.fpsmax?.launchShortcutGroup) return;
    setLaunchingGroupId(id);
    try {
      const res = await window.fpsmax.launchShortcutGroup(id);
      onNotify(
        res.message || 'Uruchomiono aplikacje z grupy.',
        res.success ? 'success' : 'warning'
      );
    } catch (err) {
      onNotify(
        `Nie udało się uruchomić grupy: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setLaunchingGroupId(null);
    }
  };

  const handleDeleteGroup = async (id: string) => {
    if (!window.fpsmax?.deleteShortcutGroup) return;
    try {
      const updated = await window.fpsmax.deleteShortcutGroup(id);
      setShortcuts(updated);
      onNotify('Usunięto grupę skrótów.', 'info');
    } catch {
      onNotify('Nie udało się usunąć grupy skrótów.', 'error');
    }
  };

  const actionableFindings = (audit?.findings ?? []).filter(
    (f) => f.severity === 'critical' || f.severity === 'warning' || f.severity === 'info'
  );
  const visibleFindings = showAllFindings
    ? actionableFindings
    : actionableFindings.slice(0, 3);

  const impactLine = formatImpactSummary(impactStats);
  const showWelcomeBanner = !impactStats.wizardDismissed && !impactStats.wizardCompleted;

  const heroSubtitle = boostState.active
    ? boostState.lastResult
      ? `Tryb Boost aktywny · zwolniono ${Math.round(boostState.lastResult.freedRamMb)} MB RAM i ${formatBytes(boostState.lastResult.cleanedJunkBytes)} śmieci`
      : 'Tryb Boost aktywny — wszystkie zmiany możesz cofnąć jednym kliknięciem.'
    : 'Sprawdź wydajność, wolne miejsce i ping w jednym skanie lub odpal szybki Boost.';

  const anyPillarSelected =
    (selectedPillars.junk && (scanData?.safeJunkBytes ?? 0) > 0) ||
    (selectedPillars.tweaks && (scanData?.pendingTweaksCount ?? 0) > 0) ||
    selectedPillars.ramDns;

  return (
    <div className="animate-view-enter flex flex-col gap-6 pb-8">
      {/* NON-BLOCKING FIRST-RUN WELCOME BANNER */}
      {showWelcomeBanner && onOpenWizard && (
        <div className="flex flex-wrap items-center justify-between gap-3 glass rounded-2xl px-5 py-3.5">
          <div className="flex items-center gap-3 text-sm text-[var(--text-primary)]">
            <Wand2 className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
            <span>
              Pierwsze uruchomienie? Dobierz bezpieczny profil optymalizacji w 2 krótkich krokach.
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={onOpenWizard}>
              Kreator konfiguracji
            </Button>
            <button
              type="button"
              onClick={onDismissWelcome}
              aria-label="Ukryj baner powitalny"
              className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors duration-150 hover:bg-white/[0.06] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      <SmoothnessCard onOpen={() => onNavigate('fps')} />

      {/* HERO CARD — 3-STATE INTELIGENTNY SKAN */}
      <Card className="p-7">
        {/* STATE 1 & DONE: IDLE / SUMMARY */}
        {(scanPhase === 'idle' || scanPhase === 'done') && (
          <div className="flex flex-col gap-6">
            <div className="flex flex-col justify-between gap-8 lg:flex-row lg:items-center">
              <div className="flex flex-col gap-5">
                <div>
                  <h1 className="text-2xl font-semibold tracking-tight text-[var(--text-primary)]">
                    Optymalizacja komputera
                  </h1>
                  <p className="mt-1.5 text-sm text-[var(--text-secondary)]">
                    {heroSubtitle}
                  </p>
                  {impactLine && (
                    <p className="mt-1 text-[13.5px] font-medium text-[var(--accent-soft)]">
                      {impactLine}
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    variant="primary"
                    size="lg"
                    onClick={handleStartSmartScan}
                  >
                    <ScanSearch className="h-4 w-4" />
                    Inteligentny Skan
                  </Button>

                  {!boostState.active ? (
                    <Button
                      variant="secondary"
                      size="lg"
                      loading={boosting}
                      onClick={handleQuickBoost}
                    >
                      <Zap className="h-4 w-4 text-[var(--text-secondary)]" />
                      {boosting ? 'Optymalizowanie…' : 'Szybki Boost'}
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      size="lg"
                      loading={reverting}
                      onClick={handleRevertBoost}
                    >
                      <RotateCcw className="h-4 w-4" />
                      Cofnij Boost
                    </Button>
                  )}

                  {/* Clean 3-option segmented profile switcher */}
                  <div className="inline-flex items-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1">
                    {PROFILE_OPTIONS.map((prof) => {
                      const isActive = activeProfile === prof.id;
                      const isBusy = switchingProfile === prof.id;
                      return (
                        <button
                          key={prof.id}
                          type="button"
                          disabled={switchingProfile !== null}
                          onClick={() => handleApplyProfile(prof.id)}
                          className={cn(
                            'rounded-lg px-3.5 py-2 text-sm font-medium transition-colors duration-150',
                            isActive
                              ? 'bg-white/[0.09] text-[var(--text-primary)]'
                              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          )}
                        >
                          {isBusy ? 'Zmiana…' : prof.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {boosting && (
                  <div className="grid grid-cols-1 gap-2 rounded-xl border border-[rgba(var(--accent-rgb),0.22)] bg-[var(--bg-canvas)] p-4 sm:grid-cols-2">
                    {BOOST_STEPS.map((step, idx) => {
                      const done = idx < boostStepIdx;
                      const active = idx === boostStepIdx;
                      return (
                        <div
                          key={step}
                          className={cn(
                            'flex items-center gap-2.5 text-sm',
                            done
                              ? 'text-[var(--accent-soft)]'
                              : active
                                ? 'text-[var(--text-primary)] font-medium'
                                : 'text-[var(--text-muted)]'
                          )}
                        >
                          <span
                            className={cn(
                              'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-xs',
                              done
                                ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                                : active
                                  ? 'border-[var(--accent)] text-[var(--accent-soft)] animate-pulse'
                                  : 'border-[var(--border-strong)]'
                            )}
                          >
                            {done ? <Check className="h-3 w-3" /> : idx + 1}
                          </span>
                          <span className="truncate">{step}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Right: Clean Health Score RingGauge (localized telemetry subscription) */}
              <DashboardHealthGauge auditScore={audit?.score} />
            </div>

            {/* Post-Smart-Scan Outcome Summary Banner */}
            {scanPhase === 'done' && scanSummary && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[rgba(var(--accent-rgb),0.3)] bg-[rgba(var(--accent-rgb),0.1)] px-5 py-3.5">
                <div className="flex items-center gap-3 text-sm text-[var(--text-primary)]">
                  <CheckCircle2 className="h-5 w-5 shrink-0 text-[var(--accent-soft)]" />
                  <span>
                    <strong className="font-semibold">Podsumowanie efektów:</strong>{' '}
                    Zwolniono {formatBytes(scanSummary.freedBytes)} · Zastosowano{' '}
                    {scanSummary.tweaksApplied} zmian
                    {scanSummary.ramFreedMb > 0 && ` · +${scanSummary.ramFreedMb} MB RAM`}
                    {scanSummary.dnsFlushed && ' · Odświeżono DNS'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setScanPhase('idle')}
                  aria-label="Zamknij podsumowanie"
                  className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-white/[0.06] hover:text-[var(--text-primary)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}
          </div>
        )}

        {/* STATE 2: SCANNING */}
        {scanPhase === 'scanning' && (
          <div className="flex flex-col gap-5 py-2">
            <div>
              <h1 className="text-2xl font-semibold tracking-tight text-[var(--text-primary)]">
                Trwa Inteligentny Skan…
              </h1>
              <p className="mt-1 text-sm text-[var(--text-secondary)]">
                Sprawdzamy wydajność, pliki tymczasowe, opóźnienia sieci i bezpieczeństwo.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {SMART_SCAN_STEPS.map((step) => {
                const done = Boolean(scanStepsDone[step.key]);
                return (
                  <div
                    key={step.key}
                    className={cn(
                      'flex items-center gap-3 rounded-xl border px-4 py-3.5 text-sm transition-colors duration-150',
                      done
                        ? 'border-[rgba(var(--accent-rgb),0.35)] bg-[rgba(var(--accent-rgb),0.1)] text-[var(--text-primary)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]'
                    )}
                  >
                    <span
                      className={cn(
                        'flex h-6 w-6 shrink-0 items-center justify-center rounded-full border',
                        done
                          ? 'border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-fg)]'
                          : 'border-[rgba(var(--accent-rgb),0.6)] text-[var(--accent-soft)] animate-pulse'
                      )}
                    >
                      {done ? <Check className="h-3.5 w-3.5" /> : <ScanSearch className="h-3 w-3" />}
                    </span>
                    <span className="font-medium">{step.label}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* STATE 3: REVIEW & 1-CLICK FIX */}
        {scanPhase === 'review' && scanData && (
          <div className="flex flex-col gap-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h1 className="text-2xl font-semibold tracking-tight text-[var(--text-primary)]">
                  Wyniki Inteligentnego Skanu
                </h1>
                <p className="mt-1 text-sm text-[var(--text-secondary)]">
                  Zaznacz elementy, które chcesz bezpiecznie zoptymalizować jednym kliknięciem.
                  {scanData.latency?.averagePingMs != null &&
                    ` Średni ping: ${Math.round(scanData.latency.averagePingMs)} ms.`}
                </p>
              </div>
              <div className="flex items-center gap-2.5">
                <Button
                  variant="ghost"
                  size="md"
                  disabled={executingScan}
                  onClick={() => setScanPhase('idle')}
                >
                  Anuluj
                </Button>
                <Button
                  variant="primary"
                  size="lg"
                  loading={executingScan}
                  disabled={!anyPillarSelected}
                  onClick={handleExecuteSmartScan}
                >
                  <Zap className="h-4 w-4" />
                  Wykonaj wybrane
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
              {/* Pillar 1: Junk & Shaders */}
              <label
                className={cn(
                  'flex cursor-pointer items-start gap-3.5 rounded-2xl border p-5 transition-colors duration-150',
                  selectedPillars.junk && scanData.safeJunkBytes > 0
                    ? 'border-[rgba(var(--accent-rgb),0.5)] bg-white/[0.04]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]'
                )}
              >
                <input
                  type="checkbox"
                  checked={selectedPillars.junk && scanData.safeJunkBytes > 0}
                  disabled={scanData.safeJunkBytes <= 0 || executingScan}
                  onChange={(e) =>
                    setSelectedPillars((p) => ({ ...p, junk: e.target.checked }))
                  }
                  className="mt-1 h-4 w-4 accent-[var(--accent)]"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
                    <HardDrive className="h-4 w-4 text-[var(--text-secondary)]" />
                    Miejsce do odzyskania
                  </div>
                  <div className="mt-1.5 font-mono-nums text-2xl font-semibold text-[var(--text-primary)]">
                    {formatBytes(scanData.safeJunkBytes)}
                  </div>
                  <div className="mt-1 text-[13.5px] text-[var(--text-muted)]">
                    {scanData.safeJunkCategoryIds.length > 0
                      ? 'Bezpieczne pliki TEMP, przeglądarki i shadery'
                      : 'Dysk jest czysty'}
                  </div>
                </div>
              </label>

              {/* Pillar 2: Recommended Tweaks */}
              <label
                className={cn(
                  'flex cursor-pointer items-start gap-3.5 rounded-2xl border p-5 transition-colors duration-150',
                  selectedPillars.tweaks && scanData.pendingTweaksCount > 0
                    ? 'border-[rgba(var(--accent-rgb),0.5)] bg-white/[0.04]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]'
                )}
              >
                <input
                  type="checkbox"
                  checked={selectedPillars.tweaks && scanData.pendingTweaksCount > 0}
                  disabled={scanData.pendingTweaksCount === 0 || executingScan}
                  onChange={(e) =>
                    setSelectedPillars((p) => ({ ...p, tweaks: e.target.checked }))
                  }
                  className="mt-1 h-4 w-4 accent-[var(--accent)]"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
                    <Shield className="h-4 w-4 text-[var(--text-secondary)]" />
                    Zalecane optymalizacje
                  </div>
                  <div className="mt-1.5 font-mono-nums text-2xl font-semibold text-[var(--text-primary)]">
                    {scanData.pendingTweaksCount}
                  </div>
                  <div className="mt-1 text-[13.5px] text-[var(--text-muted)]">
                    {scanData.pendingTweaksCount > 0
                      ? 'Odwracalne ustawienia pod FPS i stabilność'
                      : 'Wszystkie zalecane już aktywne'}
                  </div>
                </div>
              </label>

              {/* Pillar 3: RAM & DNS */}
              <label
                className={cn(
                  'flex cursor-pointer items-start gap-3.5 rounded-2xl border p-5 transition-colors duration-150',
                  selectedPillars.ramDns
                    ? 'border-[rgba(var(--accent-rgb),0.5)] bg-white/[0.04]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)]'
                )}
              >
                <input
                  type="checkbox"
                  checked={selectedPillars.ramDns}
                  disabled={executingScan}
                  onChange={(e) =>
                    setSelectedPillars((p) => ({ ...p, ramDns: e.target.checked }))
                  }
                  className="mt-1 h-4 w-4 accent-[var(--accent)]"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
                    <MemoryStick className="h-4 w-4 text-[var(--text-secondary)]" />
                    Pamięć RAM i DNS
                  </div>
                  <div className="mt-1.5 font-mono-nums text-2xl font-semibold text-[var(--text-primary)]">
                    <LiveRamPercentLabel />
                  </div>
                  <div className="mt-1 text-[13.5px] text-[var(--text-muted)]">
                    Zwolnienie pamięci roboczej i odświeżenie DNS
                  </div>
                </div>
              </label>
            </div>
          </div>
        )}
      </Card>

      {/* QUIET QUICK ACTIONS STRIP */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Button
          variant="secondary"
          size="md"
          loading={microLoading === 'ram'}
          disabled={microLoading !== null && microLoading !== 'ram'}
          onClick={() => handleMicroAction('ram')}
          className="h-11 justify-center"
        >
          <MemoryStick className="h-4 w-4 text-[var(--text-secondary)]" />
          Oczyść RAM
        </Button>
        <Button
          variant="secondary"
          size="md"
          loading={microLoading === 'temp'}
          disabled={microLoading !== null && microLoading !== 'temp'}
          onClick={() => handleMicroAction('temp')}
          className="h-11 justify-center"
        >
          <Trash2 className="h-4 w-4 text-[var(--text-secondary)]" />
          Wyczyść TEMP
        </Button>
        <Button
          variant="secondary"
          size="md"
          loading={microLoading === 'shaders'}
          disabled={microLoading !== null && microLoading !== 'shaders'}
          onClick={() => handleMicroAction('shaders')}
          className="h-11 justify-center"
        >
          <Layers className="h-4 w-4 text-[var(--text-secondary)]" />
          Shadery GPU
        </Button>
        <Button
          variant="secondary"
          size="md"
          loading={microLoading === 'dns'}
          disabled={microLoading !== null && microLoading !== 'dns'}
          onClick={() => handleMicroAction('dns')}
          className="h-11 justify-center"
        >
          <Globe className="h-4 w-4 text-[var(--text-secondary)]" />
          Odśwież DNS
        </Button>
      </div>

      {/* 4 SPACIOUS TELEMETRY CARDS (localized telemetry subscription) */}
      <DashboardTelemetryGrid onNavigate={onNavigate} />

      {/* ZALECENIA (CLEAN SINGLE-COLUMN SECTION WITH DEEP LINKS) */}
      <section className="flex flex-col gap-4 pt-1">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-[var(--text-primary)]">
              Zalecenia
            </h2>
            <p className="mt-0.5 text-sm text-[var(--text-muted)]">
              {audit?.summary || 'Automatyczna analiza wąskich gardeł Twojego komputera.'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              loading={auditing}
              onClick={() => runAudit(false)}
            >
              <RefreshCw className="h-4 w-4" />
              Odśwież
            </Button>
            {audit && audit.recommendedTweakIds.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                loading={applyingAudit}
                onClick={handleApplyAuditRecommendations}
              >
                Zastosuj zalecane
              </Button>
            )}
          </div>
        </div>

        {actionableFindings.length === 0 ? (
          <Card className="p-5 text-sm text-[var(--text-secondary)]">
            {auditing
              ? 'Trwa analiza ustawień komputera…'
              : 'Nie wykryto istotnych problemów — komputer jest dobrze skonfigurowany.'}
          </Card>
        ) : (
          <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            {visibleFindings.map((finding) => (
              <div
                key={finding.id}
                className="flex flex-col justify-between gap-4 px-6 py-4 sm:flex-row sm:items-center"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="text-[15px] font-medium text-[var(--text-primary)]">
                      {finding.title}
                    </span>
                    {finding.severity === 'critical' && (
                      <Badge tone="danger">Ważne</Badge>
                    )}
                    {finding.severity === 'warning' && (
                      <Badge tone="warning">Uwaga</Badge>
                    )}
                  </div>
                  <p className="mt-1 text-[13.5px] leading-relaxed text-[var(--text-secondary)]">
                    {finding.description}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => handleFindingAction(finding)}
                  className="shrink-0"
                >
                  {finding.actionLabel || 'Sprawdź'}
                </Button>
              </div>
            ))}

            {actionableFindings.length > 3 && (
              <div className="px-6 py-3">
                <button
                  type="button"
                  onClick={() => setShowAllFindings((v) => !v)}
                  className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--text-secondary)] transition-colors duration-150 hover:text-[var(--text-primary)]"
                >
                  {showAllFindings ? (
                    <>
                      <ChevronUp className="h-4 w-4" />
                      Pokaż mniej
                    </>
                  ) : (
                    <>
                      <ChevronDown className="h-4 w-4" />
                      Pokaż wszystkie ({actionableFindings.length})
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      {/* COMPACT COLLAPSIBLE SHORTCUT GROUPS DRAWER */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <button
          type="button"
          onClick={() => setShortcutsOpen((v) => !v)}
          className="flex w-full items-center justify-between rounded-2xl px-6 py-4 text-left transition-colors duration-150 hover:bg-white/[0.02]"
        >
          <div className="flex items-center gap-3">
            <span className="text-[15px] font-medium text-[var(--text-primary)]">
              Grupy skrótów
            </span>
            <span className="text-sm text-[var(--text-muted)]">
              {shortcuts.length > 0
                ? `${shortcuts.length} zapisane`
                : 'Uruchamiaj zestaw aplikacji jednym kliknięciem'}
            </span>
          </div>
          {shortcutsOpen ? (
            <ChevronUp className="h-4 w-4 text-[var(--text-muted)]" />
          ) : (
            <ChevronDown className="h-4 w-4 text-[var(--text-muted)]" />
          )}
        </button>

        {shortcutsOpen && (
          <div className="flex flex-col gap-4 border-t border-[var(--border-subtle)] px-6 py-5">
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm text-[var(--text-secondary)]">
                Dodaj zestaw programów (np. gra + Discord), aby uruchamiać je jednocześnie.
              </p>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setShowNewGroup((v) => !v)}
              >
                <Plus className="h-4 w-4" />
                Nowa grupa
              </Button>
            </div>

            {showNewGroup && (
              <div className="flex flex-col gap-3 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-canvas)] p-4">
                <input
                  type="text"
                  value={newGroupName}
                  onChange={(e) => setNewGroupName(e.target.value)}
                  placeholder="Nazwa grupy, np. Wieczór CS2"
                  className="h-10 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
                <textarea
                  rows={3}
                  value={newGroupPaths}
                  onChange={(e) => setNewGroupPaths(e.target.value)}
                  placeholder={'Ścieżki .exe (jedna na linię), np.\nC:\\Program Files (x86)\\Steam\\steam.exe'}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 font-mono text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
                <div className="flex items-center justify-end gap-2">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowNewGroup(false)}
                  >
                    Anuluj
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={handleSaveShortcutGroup}
                  >
                    Zapisz grupę
                  </Button>
                </div>
              </div>
            )}

            {shortcuts.length > 0 && (
              <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
                {shortcuts.map((group) => (
                  <div
                    key={group.id}
                    className="flex items-center justify-between gap-3 px-4 py-3.5"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-[15px] font-medium text-[var(--text-primary)]">
                        {group.name}
                      </div>
                      <div className="truncate text-sm text-[var(--text-muted)]">
                        {group.items.map((i) => i.name).join(' · ')}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={launchingGroupId === group.id}
                        onClick={() => handleLaunchGroup(group.id)}
                      >
                        <Play className="h-3.5 w-3.5 text-[var(--accent-soft)]" />
                        Uruchom
                      </Button>
                      <button
                        type="button"
                        onClick={() => handleDeleteGroup(group.id)}
                        title="Usuń grupę"
                        className="rounded-lg p-2 text-[var(--text-muted)] transition-colors duration-150 hover:bg-rose-500/15 hover:text-rose-300"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export default DashboardPage;
