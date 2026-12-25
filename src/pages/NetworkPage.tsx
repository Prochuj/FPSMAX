import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Check,
  Gauge,
  Info,
  ListChecks,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  Wrench,
  Zap,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  Sparkline,
  SubTabs,
  Switch,
  type ModulePageProps,
} from '../components/ui';
import { cn } from '../lib/format';
import { DNS_PRESETS } from '../shared/tweaks-catalog';
import type {
  CustomPingResult,
  DnsBenchmarkResult,
  DnsPresetId,
  HostsBlockerStatus,
  LatencyTargetResult,
  LatencyTestResult,
  MtuTestResult,
  NetworkAdapterInfo,
  NetworkTweakState,
  QosRuleInfo,
} from '../shared/types';

type NetworkTabId = 'ping' | 'dns' | 'tweaks' | 'rescue';

function resolveNetworkTab(subTab?: string): NetworkTabId | null {
  switch (subTab) {
    case 'ping':
      return 'ping';
    case 'dns':
      return 'dns';
    case 'tweaks':
    case 'qos':
      return 'tweaks';
    case 'rescue':
      return 'rescue';
    default:
      return null;
  }
}

function getRatingMeta(rating: LatencyTestResult['rating']): {
  label: string;
  tone: 'accent' | 'info' | 'warning' | 'danger';
} {
  switch (rating) {
    case 'excellent':
      return { label: 'Świetny', tone: 'accent' };
    case 'good':
      return { label: 'Dobry', tone: 'info' };
    case 'fair':
      return { label: 'Średni', tone: 'warning' };
    default:
      return { label: 'Słaby', tone: 'danger' };
  }
}

function getTargetStatusMeta(status: LatencyTargetResult['status']): {
  label: string;
  tone: 'accent' | 'warning' | 'danger' | 'neutral';
} {
  switch (status) {
    case 'good':
      return { label: 'Świetny', tone: 'accent' };
    case 'fair':
      return { label: 'Średni', tone: 'warning' };
    case 'poor':
      return { label: 'Słaby', tone: 'danger' };
    default:
      return { label: 'Brak odpowiedzi', tone: 'neutral' };
  }
}

function formatLinkSpeed(mbps: number | null): string {
  if (!mbps) return '—';
  if (mbps >= 1000) return `${(mbps / 1000).toFixed(mbps % 1000 === 0 ? 0 : 1)} Gbps`;
  return `${mbps} Mbps`;
}

function formatSamplesCount(count: number): string {
  if (count === 1) return '1 próbka';
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) {
    return `${count} próbki`;
  }
  return `${count} próbek`;
}

function formatDnsLabel(adapter: NetworkAdapterInfo): string {
  const preset = DNS_PRESETS.find((p) => p.id === adapter.activeDnsPreset);
  if (preset && preset.id !== 'dhcp') return preset.name;
  if (adapter.dnsServers.length > 0) return adapter.dnsServers[0] ?? 'DHCP';
  return 'DHCP';
}

export function NetworkPage(props: ModulePageProps) {
  const {
    isAdmin,
    onNotify,
    onRequestAdmin,
    onRefreshTelemetry,
    initialSubTab,
    onRequireAdmin,
  } = props;

  const [activeTab, setActiveTab] = useState<NetworkTabId>(
    () => resolveNetworkTab(initialSubTab) ?? 'ping'
  );

  useEffect(() => {
    const mapped = resolveNetworkTab(initialSubTab);
    if (mapped) setActiveTab(mapped);
  }, [initialSubTab]);

  // Adapters
  const [adapters, setAdapters] = useState<NetworkAdapterInfo[]>([]);
  const [selectedAdapterName, setSelectedAdapterName] = useState<string>('');
  const [adaptersLoading, setAdaptersLoading] = useState(false);

  // Tab 1: Ping & Stability
  const [latencyResult, setLatencyResult] = useState<LatencyTestResult | null>(null);
  const [pingHistory, setPingHistory] = useState<number[]>([]);
  const [pingTesting, setPingTesting] = useState(false);
  const [livePolling, setLivePolling] = useState(false);
  const pollBusyRef = useRef(false);

  // Custom Ping & MTU Tester
  const [customHost, setCustomHost] = useState('1.1.1.1');
  const [customPingLoading, setCustomPingLoading] = useState(false);
  const [customPingResult, setCustomPingResult] = useState<CustomPingResult | null>(null);
  const [mtuLoading, setMtuLoading] = useState(false);
  const [mtuResult, setMtuResult] = useState<MtuTestResult | null>(null);

  // Tab 2: DNS Switcher
  const [dnsBenchmarks, setDnsBenchmarks] = useState<DnsBenchmarkResult[]>([]);
  const [benchmarkingDns, setBenchmarkingDns] = useState(false);
  const [applyingDnsId, setApplyingDnsId] = useState<DnsPresetId | null>(null);

  // Tab 3: TCP Tweaks, Hosts Blocker & QoS
  const [tweaks, setTweaks] = useState<NetworkTweakState[]>([]);
  const [tweaksLoaded, setTweaksLoaded] = useState(false);
  const [togglingTweakId, setTogglingTweakId] = useState<string | null>(null);
  const [expandedTweakIds, setExpandedTweakIds] = useState<string[]>([]);
  const [hostsStatus, setHostsStatus] = useState<HostsBlockerStatus | null>(null);
  const [togglingHosts, setTogglingHosts] = useState(false);
  const [qosRules, setQosRules] = useState<QosRuleInfo[]>([]);
  const [qosAppName, setQosAppName] = useState('');
  const [qosExeName, setQosExeName] = useState('');
  const [addingQos, setAddingQos] = useState(false);
  const [removingQosName, setRemovingQosName] = useState<string | null>(null);

  // Tab 4: Rescue Tools
  const [flushingDns, setFlushingDns] = useState(false);
  const [renewingIp, setRenewingIp] = useState(false);
  const [resettingStack, setResettingStack] = useState(false);
  const [confirmStackReset, setConfirmStackReset] = useState(false);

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

  const loadAdapters = useCallback(async () => {
    setAdaptersLoading(true);
    try {
      const list = await window.fpsmax.getNetworkAdapters();
      setAdapters(list);
      setSelectedAdapterName((prev) => {
        if (prev && list.some((a) => a.name === prev)) return prev;
        const primary = list.find((a) => a.status === 'Up') ?? list[0];
        return primary?.name ?? '';
      });
    } catch {
      // ignore
    } finally {
      setAdaptersLoading(false);
    }
  }, []);

  const activeAdapter = useMemo(
    () =>
      adapters.find((a) => a.name === selectedAdapterName) ??
      adapters.find((a) => a.status === 'Up') ??
      adapters[0] ??
      null,
    [adapters, selectedAdapterName]
  );

  const runLatencyTest = useCallback(
    async (silent = false) => {
      if (pollBusyRef.current) return;
      pollBusyRef.current = true;
      if (!silent) setPingTesting(true);
      try {
        const res = await window.fpsmax.testLatency();
        setLatencyResult(res);
        if (res.averagePingMs !== null) {
          setPingHistory((prev) => [...prev.slice(-23), Math.round(res.averagePingMs!)]);
        }
      } catch (err) {
        if (!silent) {
          onNotify(
            `Nie udało się zmierzyć opóźnień: ${err instanceof Error ? err.message : 'Błąd'}`,
            'error'
          );
        }
      } finally {
        pollBusyRef.current = false;
        if (!silent) setPingTesting(false);
      }
    },
    [onNotify]
  );

  const loadTweaksAndQos = useCallback(async () => {
    try {
      const [tw, qos, hosts] = await Promise.all([
        window.fpsmax.getNetworkTweaks(),
        window.fpsmax.getQosRules().catch(() => [] as QosRuleInfo[]),
        window.fpsmax.getHostsBlockerStatus().catch(() => null),
      ]);
      setTweaks(tw);
      setQosRules(qos);
      if (hosts) setHostsStatus(hosts);
      setTweaksLoaded(true);
    } catch (err) {
      onNotify(
        `Błąd wczytywania ustawień sieciowych: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    }
  }, [onNotify]);

  const handleCustomPing = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const target = customHost.trim();
    if (!target) {
      onNotify('Podaj adres IP lub domenę do sprawdzenia.', 'warning');
      return;
    }
    setCustomPingLoading(true);
    try {
      const res = await window.fpsmax.pingCustomHost(target);
      setCustomPingResult(res);
    } catch (err) {
      onNotify(
        `Błąd testu Ping: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setCustomPingLoading(false);
    }
  };

  const handleTestMtu = async () => {
    const target = customHost.trim() || '1.1.1.1';
    setMtuLoading(true);
    try {
      const res = await window.fpsmax.testOptimalMtu(target);
      setMtuResult(res);
    } catch (err) {
      onNotify(
        `Błąd testu MTU: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setMtuLoading(false);
    }
  };

  const handleToggleHostsBlocker = async (enabled: boolean, skipUndo = false) => {
    if (!isAdmin) {
      promptAdmin('Blokada telemetrii (plik Hosts)');
      return;
    }
    setTogglingHosts(true);
    try {
      const res = await window.fpsmax.setHostsBlocker(enabled);
      if (res.requiresAdmin) {
        promptAdmin('Blokada telemetrii (plik Hosts)');
      } else if (res.success) {
        const refreshed = await window.fpsmax.getHostsBlockerStatus().catch(() => null);
        if (refreshed) {
          setHostsStatus(refreshed);
        } else {
          setHostsStatus((prev) =>
            prev ? { ...prev, enabled } : { enabled, blockedDomainsCount: 35 }
          );
        }
        onNotify(
          res.message,
          'success',
          skipUndo
            ? undefined
            : {
                label: 'Cofnij',
                onClick: () => void handleToggleHostsBlocker(!enabled, true),
              }
        );
      } else {
        onNotify(res.message, 'warning');
      }
    } catch (err) {
      onNotify(
        `Błąd zmiany blokady Hosts: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setTogglingHosts(false);
    }
  };

  const toggleExpandTweak = (id: string) => {
    setExpandedTweakIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  useEffect(() => {
    void loadAdapters();
    void runLatencyTest(false);
  }, [loadAdapters, runLatencyTest]);

  useEffect(() => {
    if (!livePolling || activeTab !== 'ping') return;
    let interval: number | null = null;

    const start = () => {
      if (document.hidden) return;
      if (interval === null) {
        interval = window.setInterval(() => {
          if (!document.hidden) void runLatencyTest(true);
        }, 4000);
      }
    };

    const stop = () => {
      if (interval !== null) {
        window.clearInterval(interval);
        interval = null;
      }
    };

    const onVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        void runLatencyTest(true);
        start();
      }
    };

    document.addEventListener('visibilitychange', onVisibility);
    start();

    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [livePolling, activeTab, runLatencyTest]);

  useEffect(() => {
    if (activeTab === 'tweaks' && !tweaksLoaded) {
      void loadTweaksAndQos();
    }
  }, [activeTab, tweaksLoaded, loadTweaksAndQos]);

  const handleFlushDns = async () => {
    setFlushingDns(true);
    try {
      const res = await window.fpsmax.flushDns();
      onNotify(res.message, res.success ? 'success' : 'warning');
    } catch (err) {
      onNotify(
        `Błąd czyszczenia pamięci DNS: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setFlushingDns(false);
    }
  };

  const handleBenchmarkDns = async () => {
    setBenchmarkingDns(true);
    try {
      const results = await window.fpsmax.benchmarkDns();
      setDnsBenchmarks(results);
      const winner = results.find((r) => r.fastest);
      if (winner) {
        onNotify(
          `Najszybszy DNS: ${winner.name}${winner.pingMs !== null ? ` (${Math.round(winner.pingMs)} ms)` : ''}.`,
          'success'
        );
      }
    } catch (err) {
      onNotify(
        `Błąd testu prędkości DNS: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setBenchmarkingDns(false);
    }
  };

  const handleApplyDns = async (presetId: DnsPresetId) => {
    if (!activeAdapter) {
      onNotify('Nie wykryto aktywnej karty sieciowej.', 'warning');
      return;
    }
    if (!isAdmin) {
      promptAdmin('Zmiana serwerów DNS');
      return;
    }
    setApplyingDnsId(presetId);
    try {
      const res = await window.fpsmax.setDnsPreset(activeAdapter.name, presetId);
      if (res.requiresAdmin) {
        promptAdmin('Zmiana serwerów DNS');
      } else {
        onNotify(res.message, res.success ? 'success' : 'warning');
        await loadAdapters();
        onRefreshTelemetry?.();
      }
    } catch (err) {
      onNotify(
        `Nie udało się zastosować DNS: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setApplyingDnsId(null);
    }
  };

  const handleToggleTweak = async (
    tweak: NetworkTweakState,
    enabled: boolean,
    skipUndo = false
  ) => {
    if (tweak.requiresAdmin && !isAdmin) {
      promptAdmin(tweak.name);
      return;
    }
    setTogglingTweakId(tweak.id);
    try {
      const res = await window.fpsmax.setNetworkTweak(tweak.id, enabled);
      if (res.requiresAdmin) {
        promptAdmin(tweak.name);
      } else {
        if (res.success) {
          setTweaks((prev) =>
            prev.map((item) => (item.id === tweak.id ? { ...item, enabled } : item))
          );
          onNotify(
            res.message,
            'success',
            skipUndo
              ? undefined
              : {
                  label: 'Cofnij',
                  onClick: () => void handleToggleTweak(tweak, !enabled, true),
                }
          );
        } else {
          onNotify(res.message, 'warning');
        }
      }
    } catch (err) {
      onNotify(
        `Błąd zmiany optymalizacji TCP: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setTogglingTweakId(null);
    }
  };

  const handleAddQosRule = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanApp = qosAppName.trim();
    const cleanExe = qosExeName.trim();
    if (!cleanApp || !cleanExe) {
      onNotify('Podaj nazwę gry oraz nazwę pliku .exe (np. cs2.exe).', 'warning');
      return;
    }
    if (!isAdmin) {
      promptAdmin('Reguły QoS DSCP 46');
      return;
    }
    setAddingQos(true);
    try {
      const exeWithExt = cleanExe.toLowerCase().endsWith('.exe') ? cleanExe : `${cleanExe}.exe`;
      const res = await window.fpsmax.addGameQosRule(cleanApp, exeWithExt);
      if (res.requiresAdmin) {
        promptAdmin('Reguły QoS DSCP 46');
      } else {
        onNotify(res.message, res.success ? 'success' : 'warning');
        if (res.success) {
          setQosAppName('');
          setQosExeName('');
          const updated = await window.fpsmax.getQosRules().catch(() => qosRules);
          setQosRules(updated);
        }
      }
    } catch (err) {
      onNotify(
        `Błąd dodawania reguły QoS: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setAddingQos(false);
    }
  };

  const handleRemoveQosRule = async (ruleName: string) => {
    if (!isAdmin) {
      promptAdmin('Zarządzanie regułami QoS');
      return;
    }
    setRemovingQosName(ruleName);
    try {
      const res = await window.fpsmax.removeGameQosRule(ruleName);
      onNotify(res.message, res.success ? 'success' : 'warning');
      if (res.success) {
        setQosRules((prev) => prev.filter((r) => r.name !== ruleName));
      }
    } catch (err) {
      onNotify(
        `Błąd usuwania reguły QoS: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setRemovingQosName(null);
    }
  };

  const handleRenewIp = async () => {
    if (!isAdmin) {
      promptAdmin('Odnawianie adresu IP');
      return;
    }
    setRenewingIp(true);
    try {
      const res = await window.fpsmax.renewIp();
      onNotify(res.message, res.success ? 'success' : 'warning');
      await loadAdapters();
    } catch (err) {
      onNotify(
        `Błąd odnawiania IP: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setRenewingIp(false);
    }
  };

  const handleResetStack = async () => {
    setConfirmStackReset(false);
    if (!isAdmin) {
      promptAdmin('Reset stosu Winsock i TCP/IP');
      return;
    }
    setResettingStack(true);
    try {
      const res = await window.fpsmax.resetNetworkStack();
      onNotify(
        res.requiresReboot
          ? `${res.message} Zalecane ponowne uruchomienie PC.`
          : res.message,
        res.success ? 'success' : 'warning'
      );
    } catch (err) {
      onNotify(
        `Błąd resetowania stosu sieciowego: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setResettingStack(false);
    }
  };

  const avgPacketLoss = useMemo(() => {
    if (!latencyResult || latencyResult.targets.length === 0) return 0;
    const sum = latencyResult.targets.reduce((acc, t) => acc + t.packetLossPercent, 0);
    return Math.round((sum / latencyResult.targets.length) * 10) / 10;
  }, [latencyResult]);

  // Plain-Polish gaming latency verdict
  const gamingVerdict = useMemo(() => {
    if (!latencyResult || latencyResult.averagePingMs === null) {
      return null;
    }
    const ping = Math.round(latencyResult.averagePingMs);
    const jitter = latencyResult.averageJitterMs ?? 0;

    if (avgPacketLoss > 0) {
      return {
        tone: 'danger' as const,
        text: `Wykryto utratę pakietów (${avgPacketLoss}%) przy pingu ${ping} ms — sprawdź kabel sieciowy lub skorzystaj z zakładki Naprawa.`,
      };
    }
    if (ping <= 25 && jitter <= 6) {
      return {
        tone: 'accent' as const,
        text: `Świetne połączenie do gier FPS — stabilny ping ${ping} ms, niski jitter (${jitter.toFixed(1)} ms) i 0% straty pakietów.`,
      };
    }
    if (ping <= 50 && jitter <= 12) {
      return {
        tone: 'info' as const,
        text: `Dobre połączenie do gier online — ping ${ping} ms (jitter ${jitter.toFixed(1)} ms). Optymalizacje TCP i DNS mogą jeszcze poprawić stabilność.`,
      };
    }
    return {
      tone: 'warning' as const,
      text: `Podwyższone opóźnienie (${ping} ms, jitter ${jitter.toFixed(1)} ms) — zalecane połączenie kablowe Ethernet, zmiana DNS i włączenie optymalizacji TCP.`,
    };
  }, [latencyResult, avgPacketLoss]);

  const dnsBenchmarkMap = useMemo(() => {
    const map = new Map<DnsPresetId, DnsBenchmarkResult>();
    dnsBenchmarks.forEach((b) => map.set(b.presetId, b));
    return map;
  }, [dnsBenchmarks]);

  const fastestDns = useMemo(
    () => dnsBenchmarks.find((b) => b.fastest) ?? null,
    [dnsBenchmarks]
  );

  const currentDnsBench = useMemo(() => {
    if (!activeAdapter || activeAdapter.activeDnsPreset === 'custom') return null;
    return dnsBenchmarkMap.get(activeAdapter.activeDnsPreset) ?? null;
  }, [activeAdapter, dnsBenchmarkMap]);

  const tabs = useMemo(
    () => [
      { id: 'ping', label: 'Ping' },
      { id: 'dns', label: 'DNS' },
      {
        id: 'tweaks',
        label: 'Optymalizacje',
        count: tweaksLoaded ? tweaks.filter((t) => t.enabled).length : undefined,
      },
      { id: 'rescue', label: 'Naprawa' },
    ],
    [tweaksLoaded, tweaks]
  );

  return (
    <div className="animate-view-enter space-y-6">
      {/* Clean Borderless Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-[30px] font-bold leading-tight tracking-tight text-[var(--text-primary)]">
            Internet
          </h1>
          <p className="mt-1 text-sm text-[var(--text-secondary)] truncate">
            {activeAdapter ? (
              <>
                <span className="text-[var(--text-primary)] font-medium">{activeAdapter.name}</span>
                {' • '}
                <span className="font-mono tabular-nums">{formatLinkSpeed(activeAdapter.speedMbps)}</span>
                {activeAdapter.ipv4 && (
                  <>
                    {' • '}
                    <span className="font-mono tabular-nums">{activeAdapter.ipv4}</span>
                  </>
                )}
                {' • '}
                DNS: <span className="text-[var(--text-primary)]">{formatDnsLabel(activeAdapter)}</span>
              </>
            ) : adaptersLoading ? (
              'Wykrywanie kart sieciowych…'
            ) : (
              'Brak aktywnego połączenia sieciowego.'
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {adapters.length > 1 && (
            <select
              value={selectedAdapterName}
              onChange={(e) => setSelectedAdapterName(e.target.value)}
              className="h-10 rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] focus:border-[rgba(var(--accent-rgb),0.55)] focus:outline-none"
              aria-label="Wybierz kartę sieciową"
            >
              {adapters.map((a) => (
                <option key={a.name} value={a.name} className="bg-[var(--bg-popover)] text-[var(--text-primary)]">
                  {a.name}
                </option>
              ))}
            </select>
          )}
          {activeTab === 'dns' && (
          <Button
            variant="secondary"
            size="md"
            onClick={handleFlushDns}
            loading={flushingDns}
          >
            <Zap className="h-4 w-4 text-[var(--accent)]" />
            Wyczyść DNS
          </Button>
          )}
        </div>
      </div>

      <SubTabs
        tabs={tabs}
        active={activeTab}
        onChange={(id) => setActiveTab(id as NetworkTabId)}
      />

      {/* TAB 1: PING & STABILITY */}
      {activeTab === 'ping' && (
        <div className="space-y-5">
          <Card className="p-6 space-y-5">
            <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex flex-wrap items-center gap-8">
                <div>
                  <div className="text-sm text-[var(--text-secondary)]">Średni ping</div>
                  <div className="mt-1 flex items-baseline gap-1.5 font-mono tabular-nums">
                    <span className="text-3xl font-semibold text-[var(--accent)]">
                      {latencyResult?.averagePingMs !== null &&
                      latencyResult?.averagePingMs !== undefined
                        ? Math.round(latencyResult.averagePingMs)
                        : '—'}
                    </span>
                    <span className="text-sm text-[var(--text-secondary)]">ms</span>
                  </div>
                </div>

                <div>
                  <div className="text-sm text-[var(--text-secondary)]">Jitter</div>
                  <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-[var(--text-primary)]">
                    {latencyResult?.averageJitterMs !== null &&
                    latencyResult?.averageJitterMs !== undefined
                      ? `${latencyResult.averageJitterMs.toFixed(1)} ms`
                      : '—'}
                  </div>
                </div>

                <div>
                  <div className="text-sm text-[var(--text-secondary)]">Utrata</div>
                  <div
                    className={cn(
                      'mt-1 font-mono text-2xl font-semibold tabular-nums',
                      avgPacketLoss > 0 ? 'text-amber-400' : 'text-[var(--text-primary)]'
                    )}
                  >
                    {latencyResult ? `${avgPacketLoss}%` : '—'}
                  </div>
                </div>

                {latencyResult && (
                  <Badge tone={getRatingMeta(latencyResult.rating).tone}>
                    {getRatingMeta(latencyResult.rating).label}
                  </Badge>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-4">
                <div className="flex items-center gap-2.5">
                  <Activity
                    className={cn(
                      'h-4 w-4',
                      livePolling ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]'
                    )}
                  />
                  <Switch
                    checked={livePolling}
                    onChange={setLivePolling}
                    label="Na żywo"
                  />
                </div>
                <Button
                  variant="primary"
                  size="lg"
                  onClick={() => runLatencyTest(false)}
                  loading={pingTesting}
                >
                  <Gauge className="h-4 w-4" />
                  Testuj ping
                </Button>
              </div>
            </div>

            {/* Plain-Polish Gaming Verdict */}
            {gamingVerdict && (
              <div className="flex items-center gap-3 rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.07))] bg-white/[0.02] px-4 py-3 text-sm text-[var(--text-primary)]">
                <span
                  className={cn(
                    'h-2.5 w-2.5 rounded-full shrink-0',
                    gamingVerdict.tone === 'accent' && 'bg-[var(--accent)]',
                    gamingVerdict.tone === 'info' && 'bg-sky-400',
                    gamingVerdict.tone === 'warning' && 'bg-amber-400',
                    gamingVerdict.tone === 'danger' && 'bg-red-400'
                  )}
                />
                <span>{gamingVerdict.text}</span>
              </div>
            )}

            <div className="rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.06))] bg-black/20 px-4 py-3.5">
              <div className="flex items-center justify-between text-sm text-[var(--text-secondary)] mb-2">
                <span>Historia opóźnień</span>
                <span className="font-mono tabular-nums text-[var(--text-secondary)]">
                  {formatSamplesCount(pingHistory.length)}
                  {livePolling ? ' • co 4 s' : ''}
                </span>
              </div>
              <Sparkline
                data={
                  pingHistory.length > 1
                    ? pingHistory
                    : [0, ...(pingHistory.length ? pingHistory : [0])]
                }
                height={54}
              />
            </div>
          </Card>

          <Card className="overflow-hidden">
            {!latencyResult ? (
              <div className="py-12 text-center text-sm text-[var(--text-secondary)]">
                {pingTesting
                  ? 'Mierzenie opóźnień do serwerów EU…'
                  : 'Kliknij „Testuj ping”, aby sprawdzić stabilność połączenia.'}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[var(--border-subtle,rgba(255,255,255,0.07))] text-xs uppercase tracking-wider text-[var(--text-muted)]">
                      <th className="py-3.5 px-5 font-medium">Serwer</th>
                      <th className="py-3.5 px-4 font-medium">Region</th>
                      <th className="py-3.5 px-4 font-medium text-right">Ping</th>
                      <th className="py-3.5 px-4 font-medium text-right">Jitter</th>
                      <th className="py-3.5 px-4 font-medium text-right">Strata</th>
                      <th className="py-3.5 px-5 font-medium text-right">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle,rgba(255,255,255,0.05))] text-sm">
                    {latencyResult.targets.map((target) => {
                      const statusMeta = getTargetStatusMeta(target.status);
                      return (
                        <tr
                          key={target.id}
                          className="hover:bg-white/[0.02] transition-colors"
                          title={`${target.host}${
                            target.minMs !== null && target.maxMs !== null
                              ? ` • min ${Math.round(target.minMs)} ms / max ${Math.round(target.maxMs)} ms`
                              : ''
                          }`}
                        >
                          <td className="py-3.5 px-5 font-medium text-[var(--text-primary)]">
                            {target.name}
                          </td>
                          <td className="py-3.5 px-4 text-[var(--text-secondary)]">
                            {target.region}
                          </td>
                          <td className="py-3.5 px-4 text-right font-mono font-semibold tabular-nums text-[var(--text-primary)]">
                            {target.pingMs !== null ? `${Math.round(target.pingMs)} ms` : '—'}
                          </td>
                          <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[var(--text-primary)]">
                            {target.jitterMs !== null ? `${target.jitterMs.toFixed(1)} ms` : '—'}
                          </td>
                          <td
                            className={cn(
                              'py-3.5 px-4 text-right font-mono tabular-nums',
                              target.packetLossPercent > 0 ? 'text-amber-400' : 'text-[var(--text-secondary)]'
                            )}
                          >
                            {target.packetLossPercent}%
                          </td>
                          <td className="py-3.5 px-5 text-right">
                            <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {/* Custom IP Ping & Optimal MTU Tester */}
          <Card className="p-6 space-y-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2.5">
                <Radio className="h-4 w-4 text-[var(--accent)]" />
                <h2 className="text-base font-semibold text-[var(--text-primary)]">
                  Własny test Ping i MTU
                </h2>
              </div>
              <p className="text-sm text-[var(--text-secondary)]">
                Sprawdź opóźnienie do dowolnego adresu IP / serwera gry oraz maksymalny rozmiar pakietu MTU bez fragmentacji.
              </p>
            </div>

            <form
              onSubmit={handleCustomPing}
              className="flex flex-col gap-3 sm:flex-row sm:items-center"
            >
              <input
                type="text"
                value={customHost}
                onChange={(e) => setCustomHost(e.target.value)}
                placeholder="1.1.1.1 lub adres serwera gry…"
                className="h-10 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 font-mono text-sm text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:border-[rgba(var(--accent-rgb),0.55)] focus:outline-none"
              />
              <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  loading={customPingLoading}
                >
                  <Gauge className="h-4 w-4" />
                  Pinguj
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  loading={mtuLoading}
                  onClick={handleTestMtu}
                >
                  Znajdź optymalne MTU
                </Button>
              </div>
            </form>

            {(customPingResult || mtuResult) && (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 pt-1">
                {customPingResult && (
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-sm font-medium text-[var(--text-primary)] truncate">
                        Ping: {customPingResult.host}
                      </span>
                      <Badge tone={customPingResult.reachable ? 'accent' : 'danger'}>
                        {customPingResult.reachable ? 'Osiągalny' : 'Brak odpowiedzi'}
                      </Badge>
                    </div>
                    <div className="grid grid-cols-3 gap-3 text-sm">
                      <div>
                        <div className="text-xs text-[var(--text-muted)]">Średni</div>
                        <div className="font-mono text-base font-semibold tabular-nums text-[var(--text-primary)] mt-0.5">
                          {customPingResult.avgMs !== null
                            ? `${Math.round(customPingResult.avgMs)} ms`
                            : '—'}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-[var(--text-muted)]">Jitter</div>
                        <div className="font-mono text-base font-semibold tabular-nums text-[var(--text-primary)] mt-0.5">
                          {customPingResult.jitterMs !== null
                            ? `${customPingResult.jitterMs.toFixed(1)} ms`
                            : '—'}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-[var(--text-muted)]">Strata</div>
                        <div
                          className={cn(
                            'font-mono text-base font-semibold tabular-nums mt-0.5',
                            customPingResult.packetLoss > 0
                              ? 'text-amber-400'
                              : 'text-[var(--text-primary)]'
                          )}
                        >
                          {customPingResult.packetLoss}%
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {mtuResult && (
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium text-[var(--text-primary)]">
                        Zalecane MTU
                      </span>
                      <Badge
                        tone={
                          mtuResult.status === 'optimal'
                            ? 'accent'
                            : mtuResult.status === 'suboptimal'
                              ? 'warning'
                              : 'danger'
                        }
                      >
                        {mtuResult.optimalMtu ? `MTU ${mtuResult.optimalMtu}` : 'Błąd'}
                      </Badge>
                    </div>
                    <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
                      {mtuResult.message}
                    </p>
                  </div>
                )}
              </div>
            )}
          </Card>
        </div>
      )}

      {/* TAB 2: DNS SWITCHER */}
      {activeTab === 'dns' && (
        <div className="space-y-5">
          {/* Smart DNS Recommendation Card */}
          <Card
            className={cn(
              'p-6',
              fastestDns &&
                'border-[rgba(var(--accent-rgb),0.45)] bg-[rgba(var(--accent-rgb),0.06)]'
            )}
          >
            {fastestDns ? (
              <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <ListChecks className="h-4 w-4 text-[var(--accent)]" />
                    <span className="text-sm font-medium text-[var(--accent)]">
                      Rekomendacja najszybszego DNS
                    </span>
                  </div>
                  <h2 className="text-lg font-semibold text-[var(--text-primary)]">
                    {fastestDns.name}{' '}
                    {fastestDns.pingMs !== null && (
                      <span className="font-mono tabular-nums text-[var(--accent)]">
                        ({Math.round(fastestDns.pingMs)} ms)
                      </span>
                    )}
                  </h2>
                  <p className="text-sm text-[var(--text-primary)]">
                    {activeAdapter?.activeDnsPreset === fastestDns.presetId
                      ? 'Twój obecny serwer DNS jest już najszybszy dla tego łącza.'
                      : currentDnsBench?.pingMs != null &&
                          fastestDns.pingMs != null &&
                          currentDnsBench.pingMs > fastestDns.pingMs
                        ? `Szybszy o ${Math.round(currentDnsBench.pingMs - fastestDns.pingMs)} ms od obecnego DNS (${currentDnsBench.name}).`
                        : `Najniższy zmierzony czas odpowiedzi dla karty ${activeAdapter?.name ?? 'sieciowej'}.`}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                  <Button
                    variant="ghost"
                    size="md"
                    onClick={handleBenchmarkDns}
                    loading={benchmarkingDns}
                  >
                    <RefreshCw className="h-4 w-4" />
                    Zmierz ponownie
                  </Button>
                  {activeAdapter?.activeDnsPreset !== fastestDns.presetId && (
                    <Button
                      variant="primary"
                      size="lg"
                      loading={applyingDnsId === fastestDns.presetId}
                      disabled={!activeAdapter}
                      onClick={() => handleApplyDns(fastestDns.presetId)}
                    >
                      Przełącz na {fastestDns.name}
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold text-[var(--text-primary)]">
                    Znajdź najszybszy serwer DNS dla Twojego łącza
                  </h2>
                  <p className="text-sm text-[var(--text-secondary)]">
                    Przetestuje rzeczywisty czas odpowiedzi Cloudflare, Google, Quad9, AdGuard i OpenDNS dla karty{' '}
                    <strong className="text-[var(--text-primary)]">{activeAdapter?.name ?? 'sieciowej'}</strong>.
                  </p>
                </div>
                <Button
                  variant="primary"
                  size="lg"
                  className="shrink-0"
                  onClick={handleBenchmarkDns}
                  loading={benchmarkingDns}
                >
                  <Gauge className="h-4 w-4" />
                  Znajdź najszybszy DNS
                </Button>
              </div>
            )}
          </Card>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            {DNS_PRESETS.map((preset) => {
              const isActive = activeAdapter?.activeDnsPreset === preset.id;
              const bench = dnsBenchmarkMap.get(preset.id);
              const isFastest = Boolean(bench?.fastest);

              return (
                <Card
                  key={preset.id}
                  className={cn(
                    'p-5 flex flex-col justify-between gap-5 transition-colors',
                    isFastest
                      ? 'border-[rgba(var(--accent-rgb),0.55)] bg-[rgba(var(--accent-rgb),0.06)]'
                      : isActive
                        ? 'border-white/20 bg-white/[0.03]'
                        : ''
                  )}
                >
                  <div className="space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="space-y-1">
                        <h3 className="text-base font-semibold text-[var(--text-primary)]">
                          {preset.name}
                        </h3>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {isFastest && <Badge tone="accent">Najszybszy</Badge>}
                          {isActive && <Badge tone="info">Aktywny</Badge>}
                        </div>
                      </div>

                      {bench && (
                        <div className="font-mono text-base font-semibold tabular-nums text-[var(--accent)]">
                          {bench.pingMs !== null ? `${Math.round(bench.pingMs)} ms` : '—'}
                        </div>
                      )}
                    </div>

                    <p className="text-[13.5px] text-[var(--text-secondary)] leading-relaxed">
                      {preset.description}
                    </p>

                    <div className="font-mono text-sm tabular-nums text-[var(--text-primary)]">
                      {preset.primary
                        ? `${preset.primary}${preset.secondary ? ` • ${preset.secondary}` : ''}`
                        : 'Automatyczny (DHCP)'}
                    </div>
                  </div>

                  <Button
                    variant={isActive ? 'secondary' : isFastest ? 'primary' : 'secondary'}
                    size="md"
                    className="w-full justify-center"
                    loading={applyingDnsId === preset.id}
                    disabled={!activeAdapter}
                    onClick={() => handleApplyDns(preset.id)}
                  >
                    {isActive ? (
                      <>
                        <Check className="h-4 w-4 text-[var(--accent)]" />
                        Aktywny
                      </>
                    ) : (
                      'Zastosuj'
                    )}
                  </Button>
                </Card>
              );
            })}
          </div>
        </div>
      )}

      {/* TAB 3: TCP TWEAKS, HOSTS BLOCKER & QOS */}
      {activeTab === 'tweaks' && (
        <div className="space-y-6">
          {/* Hosts Telemetry Blocker Card */}
          <Card className="p-6">
            <div className="flex items-center justify-between gap-5">
              <div className="flex items-start gap-3.5 min-w-0">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)]">
                  <ShieldCheck className="h-5 w-5" />
                </div>
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h2 className="text-base font-semibold text-[var(--text-primary)]">
                      Blokada telemetrii (plik Hosts)
                    </h2>
                    {hostsStatus && hostsStatus.blockedDomainsCount > 0 && (
                      <Badge tone={hostsStatus.enabled ? 'accent' : 'neutral'}>
                        {hostsStatus.blockedDomainsCount} domen
                      </Badge>
                    )}
                    {!isAdmin && <Badge tone="warning">Admin</Badge>}
                  </div>
                  <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
                    Blokuje domeny telemetryczne i śledzące Windows w pliku Hosts bez wpływu na Windows Update, gry ani Microsoft Store.
                  </p>
                </div>
              </div>
              <div className="shrink-0">
                <Switch
                  checked={Boolean(hostsStatus?.enabled)}
                  loading={togglingHosts}
                  onChange={(next) => void handleToggleHostsBlocker(next)}
                />
              </div>
            </div>
          </Card>

          <Card className="divide-y divide-[var(--border-subtle)]">
            {tweaks.map((tweak) => {
              const isExpanded = expandedTweakIds.includes(tweak.id);
              return (
                <div key={tweak.id} className="p-5 space-y-3">
                  <div className="flex items-center justify-between gap-5">
                    <div className="space-y-1 min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[15px] font-medium text-[var(--text-primary)]">
                          {tweak.name}
                        </span>
                        {tweak.requiresAdmin && !isAdmin && (
                          <Badge tone="warning">Admin</Badge>
                        )}
                        {tweak.technicalDetails && (
                          <button
                            type="button"
                            onClick={() => toggleExpandTweak(tweak.id)}
                            className={cn(
                              'inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors',
                              isExpanded
                                ? 'bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent)]'
                                : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                            )}
                            title="Pokaż szczegóły techniczne"
                            aria-label={`Szczegóły techniczne: ${tweak.name}`}
                          >
                            <Info className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                      <p className="text-[13.5px] text-[var(--text-secondary)] leading-relaxed">
                        {tweak.description}
                      </p>
                    </div>
                    <div className="shrink-0">
                      <Switch
                        checked={tweak.enabled}
                        loading={togglingTweakId === tweak.id}
                        disabled={!tweak.supported}
                        onChange={(next) => void handleToggleTweak(tweak, next)}
                      />
                    </div>
                  </div>

                  {isExpanded && tweak.technicalDetails && (
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 py-3 text-sm space-y-1">
                      <p className="font-mono text-xs text-[var(--text-primary)] leading-relaxed">
                        {tweak.technicalDetails}
                      </p>
                      {tweak.sourceRef && (
                        <p className="text-xs text-[var(--text-muted)]">
                          Źródło: {tweak.sourceRef}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </Card>

          <Card className="p-6 space-y-5">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-[var(--text-primary)]">
                Priorytet pakietów gier (QoS DSCP 46)
              </h2>
              <p className="text-sm text-[var(--text-secondary)]">
                Nadaje najwyższy priorytet sieciowy pakietom wybranego pliku gry (.exe).
              </p>
            </div>

            <form
              onSubmit={handleAddQosRule}
              className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_1fr_auto]"
            >
              <input
                type="text"
                value={qosAppName}
                onChange={(e) => setQosAppName(e.target.value)}
                placeholder="Nazwa gry (np. Counter-Strike 2)"
                className="h-10 rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-black/25 px-3.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[rgba(var(--accent-rgb),0.55)] focus:outline-none"
              />
              <input
                type="text"
                value={qosExeName}
                onChange={(e) => setQosExeName(e.target.value)}
                placeholder="Plik gry (np. cs2.exe)"
                className="h-10 rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.08))] bg-black/25 px-3.5 font-mono text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[rgba(var(--accent-rgb),0.55)] focus:outline-none"
              />
              <Button type="submit" variant="primary" size="md" loading={addingQos}>
                <Plus className="h-4 w-4" />
                Dodaj regułę
              </Button>
            </form>

            {qosRules.length > 0 && (
              <div className="space-y-2.5">
                {qosRules.map((rule) => (
                  <div
                    key={rule.name}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle,rgba(255,255,255,0.07))] bg-white/[0.02] px-4 py-3 text-sm"
                  >
                    <div className="flex flex-wrap items-center gap-3 min-w-0">
                      <span className="font-medium text-[var(--text-primary)]">{rule.name}</span>
                      <span className="font-mono text-[var(--text-secondary)]">{rule.appPath}</span>
                      <Badge tone="accent">DSCP {rule.dscpValue}</Badge>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      loading={removingQosName === rule.name}
                      onClick={() => handleRemoveQosRule(rule.name)}
                    >
                      <Trash2 className="h-4 w-4 text-red-400" />
                      Usuń
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>
      )}

      {/* TAB 4: RESCUE TOOLS */}
      {activeTab === 'rescue' && (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
          <Card className="p-6 flex flex-col justify-between gap-6">
            <div className="space-y-2.5">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/[0.06] text-[var(--text-secondary)]">
                <Zap className="h-5 w-5" />
              </div>
              <h3 className="text-base font-semibold text-[var(--text-primary)]">
                Wyczyść pamięć DNS
              </h3>
              <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
                Usuwa nieaktualną pamięć podręczną domen i rozwiązuje problemy z łączeniem z serwerami gier.
              </p>
            </div>
            <Button
              variant="secondary"
              size="md"
              className="w-full justify-center"
              loading={flushingDns}
              onClick={handleFlushDns}
            >
              Wyczyść DNS
            </Button>
          </Card>

          <Card className="p-6 flex flex-col justify-between gap-6">
            <div className="space-y-2.5">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/[0.06] text-[var(--text-secondary)]">
                <RefreshCw className="h-5 w-5" />
              </div>
              <h3 className="text-base font-semibold text-[var(--text-primary)]">
                Odnów adres IP
              </h3>
              <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
                Odświeża dzierżawę DHCP karty sieciowej. Pomaga przy problemach z NAT lub brakiem sieci po uśpieniu.
              </p>
            </div>
            <Button
              variant="secondary"
              size="md"
              className="w-full justify-center"
              loading={renewingIp}
              onClick={handleRenewIp}
            >
              Odnów IP
            </Button>
          </Card>

          <Card className="p-6 flex flex-col justify-between gap-6">
            <div className="space-y-2.5">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400">
                <Wrench className="h-5 w-5" />
              </div>
              <h3 className="text-base font-semibold text-[var(--text-primary)]">
                Reset stosu sieci
              </h3>
              <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
                Przywraca domyślną konfigurację Winsock i TCP/IP Windows. Może wymagać restartu komputera.
              </p>
            </div>
            <Button
              variant="danger"
              size="md"
              className="w-full justify-center"
              loading={resettingStack}
              onClick={() => setConfirmStackReset(true)}
            >
              <RotateCcw className="h-4 w-4" />
              Resetuj sieć
            </Button>
          </Card>
        </div>
      )}

      <ConfirmModal
        open={confirmStackReset}
        title="Zresetować stos Winsock i TCP/IP?"
        description="Konfiguracja Winsock i TCP/IP zostanie przywrócona do wartości domyślnych Windows. Połączenie z internetem może zostać chwilowo przerwane."
        confirmLabel="Resetuj sieć"
        cancelLabel="Anuluj"
        danger
        onConfirm={handleResetStack}
        onCancel={() => setConfirmStackReset(false)}
      />
    </div>
  );
}

export default NetworkPage;
