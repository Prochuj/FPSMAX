import React, {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  AdminStatus,
  OverlayConfig,
  ProfileId,
  QuickBoostState,
  ThemeId,
} from './shared/types';
import { formatBytes } from './lib/format';
import { DEFAULT_OVERLAY_CONFIG } from './lib/overlay-defaults';
import { refreshTelemetry, subscribeBoostActive } from './lib/telemetry-store';
import {
  loadImpactStats,
  recordImpactDelta,
  updateImpactMeta,
  type ImpactDelta,
  type ImpactStats,
  type SetupGoalId,
} from './lib/impact-store';
import { Dock, type DockBusy, type QuickActionId } from './components/Dock';
import { Titlebar } from './components/Titlebar';
import { NAV_ORDER, Sidebar, type NavSectionId } from './components/Sidebar';
import type { PaletteActionId } from './components/CommandPalette';
import {
  ToastContainer,
  type ModulePageProps,
  type ToastAction,
  type ToastItem,
  type ToastTone,
} from './components/ui';
import { DashboardPage } from './pages/DashboardPage';

const GamingPage = lazy(() =>
  import('./pages/GamingPage').then((m) => ({ default: m.GamingPage }))
);
const FpsPage = lazy(() =>
  import('./pages/FpsPage').then((m) => ({ default: m.FpsPage }))
);
const StoragePage = lazy(() =>
  import('./pages/StoragePage').then((m) => ({ default: m.StoragePage }))
);
const NetworkPage = lazy(() =>
  import('./pages/NetworkPage').then((m) => ({ default: m.NetworkPage }))
);
const SystemPage = lazy(() =>
  import('./pages/SystemPage').then((m) => ({ default: m.SystemPage }))
);
const SafetyPage = lazy(() =>
  import('./pages/SafetyPage').then((m) => ({ default: m.SafetyPage }))
);
const SettingsPage = lazy(() =>
  import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage }))
);
const CommandPalette = lazy(() =>
  import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette }))
);
const AdminPromptModal = lazy(() =>
  import('./components/AdminPromptModal').then((m) => ({
    default: m.AdminPromptModal,
  }))
);
const SetupWizardModal = lazy(() =>
  import('./components/SetupWizardModal').then((m) => ({
    default: m.SetupWizardModal,
  }))
);

function PageFallback() {
  return (
    <div
      className="frames-loader"
      role="status"
      aria-label="Wczytywanie"
    >
      <i />
      <i />
      <i />
    </div>
  );
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

export function MainApp() {
  const [activeNav, setActiveNav] = useState<NavSectionId>('dashboard');
  const [subTabByPage, setSubTabByPage] = useState<
    Partial<Record<NavSectionId, string>>
  >({});
  const [gamingSearchHint, setGamingSearchHint] = useState<string | undefined>(
    undefined
  );
  const [smartScanTrigger, setSmartScanTrigger] = useState(0);

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  const [themeId, setThemeId] = useState<ThemeId>(
    // Set by index.html from the last session, so startup doesn't flash the default theme
    () => (document.documentElement.dataset.theme as ThemeId) || 'emerald-obsidian'
  );
  const [glassEnabled, setGlassEnabled] = useState(false);
  const [animationsEnabled, setAnimationsEnabled] = useState(true);
  const [overlayHotkey, setOverlayHotkey] = useState('Alt+I');

  const [isMaximized, setIsMaximized] = useState(false);
  const [adminStatus, setAdminStatus] = useState<AdminStatus | null>(null);
  const [overlayConfig, setOverlayConfig] = useState<OverlayConfig>(
    DEFAULT_OVERLAY_CONFIG
  );

  const [boostState, setBoostState] = useState<QuickBoostState>({ active: false });
  const [dockBusy, setDockBusy] = useState<DockBusy | null>(null);
  const [activeProfile, setActiveProfile] = useState<ProfileId>('balanced');

  const [impactStats, setImpactStats] = useState<ImpactStats>(() =>
    loadImpactStats()
  );

  // Modals & Palette
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [adminModalFeature, setAdminModalFeature] = useState<string | null>(null);

  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastTimersRef = useRef<Map<string, number>>(new Map());

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
    const timer = toastTimersRef.current.get(id);
    if (timer) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
  }, []);

  const notify = useCallback(
    (message: string, tone: ToastTone = 'info', action?: ToastAction) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [
        ...prev.filter((t) => t.message !== message).slice(-2),
        { id, message, tone, action },
      ]);
      const durationMs = action ? 6200 : 4200;
      const timer = window.setTimeout(() => {
        dismissToast(id);
      }, durationMs);
      toastTimersRef.current.set(id, timer);
    },
    [dismissToast]
  );

  const handleRecordImpact = useCallback((delta: ImpactDelta) => {
    setImpactStats((prev) =>
      recordImpactDelta(prev, {
        ...delta,
        lastSmartScanAt:
          delta.scansRun && delta.scansRun > 0
            ? new Date().toISOString()
            : undefined,
      })
    );
  }, []);

  const handleNavigate = useCallback(
    (page: NavSectionId, subTab?: string, searchHint?: string) => {
      setActiveNav(page);
      if (subTab) {
        setSubTabByPage((prev) => ({ ...prev, [page]: subTab }));
      }
      if (page === 'gaming') {
        setGamingSearchHint(searchHint);
      }
    },
    []
  );

  // Sync theme & glass classes to <html>
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', themeId);
    try {
      window.localStorage.setItem('fpsmax-theme', themeId);
    } catch {
      // ignore
    }
  }, [themeId]);

  useEffect(() => {
    document.documentElement.classList.toggle('glass-mode', glassEnabled);
  }, [glassEnabled]);

  useEffect(() => {
    document.documentElement.classList.toggle('reduce-motion', !animationsEnabled);
  }, [animationsEnabled]);

  // Global keyboard shortcuts: Ctrl+K (Command Palette) & Ctrl+1..9 (Navigation)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((prev) => !prev);
        return;
      }

      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        !isEditableElement(e.target)
      ) {
        const digit = Number.parseInt(e.key, 10);
        if (digit >= 1 && digit <= NAV_ORDER.length) {
          const targetPage = NAV_ORDER[digit - 1];
          if (targetPage) {
            e.preventDefault();
            setPaletteOpen(false);
            setActiveNav(targetPage);
          }
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    let mounted = true;
    const api = window.fpsmax;

    const bootstrap = async () => {
      if (!api) return;
      try {
        const [settings, admin, maxState, boost, profile, overlay] =
          await Promise.all([
            api.getAppSettings().catch(() => null),
            api.getAdminStatus().catch(() => null),
            api.isMaximized().catch(() => false),
            api.getQuickBoostState().catch(() => ({ active: false })),
            api.getActiveProfile().catch(() => 'balanced' as ProfileId),
            api.getOverlayConfig().catch(() => null),
          ]);

        if (!mounted) return;
        if (settings) {
          setThemeId(settings.theme || 'emerald-obsidian');
          setGlassEnabled(Boolean(settings.glassMode));
          setAnimationsEnabled(settings.animations !== false);
          setSidebarCollapsed(Boolean(settings.sidebarCollapsed));
          setOverlayHotkey(settings.overlayHotkey || 'Alt+I');
        }
        if (admin) setAdminStatus(admin);
        setIsMaximized(Boolean(maxState));
        if (boost) setBoostState(boost);
        if (profile) setActiveProfile(profile);
        if (overlay) setOverlayConfig(overlay);
      } catch {
        // ignore
      }
    };

    // Lets the startup splash hand over to the app (see index.html)
    void bootstrap().finally(() => {
      if (mounted) window.dispatchEvent(new Event('fpsmax:ready'));
    });

    const unsubMax = api?.onMaximizeChange?.((maximized) => {
      if (mounted) setIsMaximized(Boolean(maximized));
    });
    const unsubOverlay = api?.onOverlayConfigChange?.((cfg) => {
      if (mounted && cfg) setOverlayConfig(cfg);
    });

    return () => {
      mounted = false;
      unsubMax?.();
      unsubOverlay?.();
      toastTimersRef.current.forEach((timer) => window.clearTimeout(timer));
      toastTimersRef.current.clear();
    };
  }, []);

  const handleRequestAdmin = useCallback(async () => {
    if (!window.fpsmax?.relaunchAsAdmin) {
      notify(
        'Uruchom FPSMAX jako Administrator z menu kontekstowego Windows.',
        'warning'
      );
      return;
    }
    try {
      const res = await window.fpsmax.relaunchAsAdmin();
      if (!res.success) {
        notify(res.message || 'Nie udało się podnieść uprawnień.', 'warning');
      }
    } catch (err) {
      notify(
        `Błąd ponownego uruchomienia jako Admin: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    }
  }, [notify]);

  const handleRequireAdmin = useCallback(
    (featureName: string) => {
      if (adminStatus?.isAdmin) return;
      setAdminModalFeature(featureName);
    },
    [adminStatus?.isAdmin]
  );

  const handleToggleOverlay = useCallback(async () => {
    const nextVisible = !overlayConfig.visible;
    if (!window.fpsmax?.toggleOverlay) {
      setOverlayConfig((prev) => ({ ...prev, visible: nextVisible }));
      return;
    }
    try {
      const updated = await window.fpsmax.toggleOverlay(nextVisible);
      if (updated) setOverlayConfig(updated);
      notify(
        nextVisible ? `Nakładka włączona (${overlayHotkey}).` : 'Nakładka ukryta.',
        'info'
      );
    } catch (err) {
      notify(
        `Nie udało się przełączyć nakładki: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    }
  }, [overlayConfig.visible, overlayHotkey, notify]);

  const handleThemeChange = useCallback(async (nextTheme: ThemeId) => {
    setThemeId(nextTheme);
    try {
      await window.fpsmax?.updateAppSettings({ theme: nextTheme });
    } catch {
      // ignore
    }
  }, []);

  const handleGlassChange = useCallback(async (nextGlass: boolean) => {
    setGlassEnabled(nextGlass);
    try {
      await window.fpsmax?.updateAppSettings({ glassMode: nextGlass });
    } catch {
      // ignore
    }
  }, []);

  const handleAnimationsChange = useCallback(async (next: boolean) => {
    setAnimationsEnabled(next);
    try {
      await window.fpsmax?.updateAppSettings({ animations: next });
    } catch {
      // ignore
    }
  }, []);

  const handleToggleSidebar = useCallback(async () => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      window.fpsmax?.updateAppSettings({ sidebarCollapsed: next }).catch(() => {});
      return next;
    });
  }, []);

  useEffect(
    () =>
      subscribeBoostActive((active) =>
        setBoostState((prev) => (prev.active !== active ? { ...prev, active } : prev))
      ),
    []
  );

  const handleRevertBoost = useCallback(async () => {
    if (!window.fpsmax?.revertQuickBoost) return;
    setDockBusy('revert');
    try {
      const res = await window.fpsmax.revertQuickBoost();
      if (res.success) {
        setBoostState((prev) => ({ active: false, lastResult: prev.lastResult }));
      }
      notify(
        res.message || 'Cofnięto zmiany optymalizacji.',
        res.success ? 'success' : 'warning'
      );
      refreshTelemetry();
    } catch (err) {
      notify(
        `Nie udało się cofnąć optymalizacji: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setDockBusy(null);
    }
  }, [notify]);

  const handleQuickBoost = useCallback(async () => {
    if (!window.fpsmax?.runQuickBoost) return;
    setDockBusy('boost');
    try {
      const res = await window.fpsmax.runQuickBoost();
      setBoostState({
        active: res.success,
        activatedAt: new Date().toISOString(),
        lastResult: res,
      });
      if (res.success) {
        handleRecordImpact({
          freedBytes: res.cleanedJunkBytes,
          ramFreedMb: Math.round(res.freedRamMb),
          tweaksApplied: res.tweaksApplied,
        });
      }
      notify(
        res.summary ||
          `Optymalizacja zakończona: zwolniono ${Math.round(res.freedRamMb)} MB RAM.`,
        res.success ? 'success' : 'warning',
        res.success ? { label: 'Cofnij', onClick: () => void handleRevertBoost() } : undefined
      );
      refreshTelemetry();
    } catch (err) {
      notify(
        `Błąd podczas optymalizacji: ${err instanceof Error ? err.message : 'Nieznany błąd'}`,
        'error'
      );
    } finally {
      setDockBusy(null);
    }
  }, [handleRecordImpact, handleRevertBoost, notify]);

  const handleQuickAction = useCallback(
    async (id: QuickActionId) => {
      const api = window.fpsmax;
      if (!api) return;
      setDockBusy(id);
      try {
        if (id === 'ram') {
          const res = await api.boostRam();
          if (res.success && res.freedBytes > 0) {
            handleRecordImpact({ ramFreedMb: Math.round(res.freedBytes / (1024 * 1024)) });
          }
          notify(
            res.message || `Zwolniono ${formatBytes(res.freedBytes)} pamięci RAM.`,
            res.success ? 'success' : 'warning'
          );
        } else if (id === 'dns') {
          const res = await api.flushDns();
          notify(
            res.message || 'Pamięć podręczna DNS została odświeżona.',
            res.success ? 'success' : 'warning'
          );
        } else {
          const res =
            id === 'temp'
              ? await api.cleanJunk(['user-temp', 'windows-temp'])
              : await api.cleanShaderCache();
          if (res.freedBytes > 0) handleRecordImpact({ freedBytes: res.freedBytes });
          notify(
            res.message ||
              (id === 'temp'
                ? `Usunięto ${formatBytes(res.freedBytes)} plików tymczasowych.`
                : `Wyczyszczono ${formatBytes(res.freedBytes)} cache shaderów GPU.`),
            'success'
          );
        }
        refreshTelemetry();
      } catch (err) {
        notify(
          `Operacja nie powiodła się: ${err instanceof Error ? err.message : 'Błąd'}`,
          'error'
        );
      } finally {
        setDockBusy(null);
      }
    },
    [handleRecordImpact, notify]
  );

  const handleRunPaletteAction = useCallback(
    async (actionId: PaletteActionId) => {
      if (actionId === 'smart-scan') {
        setActiveNav('dashboard');
        setSmartScanTrigger((n) => n + 1);
        return;
      }
      if (actionId === 'open-wizard') {
        setWizardOpen(true);
        return;
      }
      if (actionId === 'toggle-overlay') {
        handleToggleOverlay();
        return;
      }
      if (actionId === 'benchmark-dns') {
        handleNavigate('network', 'dns');
        return;
      }
      if (actionId === 'boost-ram' || actionId === 'clean-shaders') {
        // One system operation at a time, same as the dock buttons
        if (!dockBusy) await handleQuickAction(actionId === 'boost-ram' ? 'ram' : 'shaders');
        return;
      }
      if (actionId === 'restore-point') {
        if (!adminStatus?.isAdmin) {
          handleRequireAdmin('Punkt przywracania Windows');
          return;
        }
        try {
          notify('Tworzenie punktu przywracania Windows…', 'info');
          const res = await window.fpsmax?.createRestorePoint('FPSMAX Punkt Szybki');
          notify(
            res?.message || 'Utworzono punkt przywracania Windows.',
            res?.success ? 'success' : 'warning'
          );
        } catch (err) {
          notify(
            `Błąd tworzenia punktu: ${err instanceof Error ? err.message : 'Błąd'}`,
            'error'
          );
        }
        return;
      }
      if (actionId === 'restart-explorer') {
        try {
          const res = await window.fpsmax?.restartExplorer();
          notify(
            res?.message || 'Zrestartowano Eksplorator Windows.',
            res?.success ? 'success' : 'warning'
          );
        } catch (err) {
          notify(
            `Błąd restartu Eksploratora: ${err instanceof Error ? err.message : 'Błąd'}`,
            'error'
          );
        }
      }
    },
    [
      adminStatus?.isAdmin,
      dockBusy,
      handleNavigate,
      handleQuickAction,
      handleRequireAdmin,
      handleToggleOverlay,
      notify,
    ]
  );

  const handleWizardComplete = useCallback(
    async ({
      goal,
      createRestorePoint,
    }: {
      goal: SetupGoalId;
      createRestorePoint: boolean;
    }) => {
      setImpactStats((prev) =>
        updateImpactMeta(prev, {
          preferredGoal: goal,
          wizardCompleted: true,
          wizardDismissed: true,
        })
      );

      if (createRestorePoint && adminStatus?.isAdmin) {
        try {
          await window.fpsmax?.createRestorePoint('FPSMAX Kreator Konfiguracji');
          notify('Utworzono punkt przywracania Windows.', 'success');
        } catch {
          // non-blocking
        }
      }

      setWizardOpen(false);

      if (goal === 'complete') {
        setActiveNav('dashboard');
        setSmartScanTrigger((n) => n + 1);
      } else if (goal === 'gaming') {
        handleNavigate('gaming', 'tweaks');
        notify(
          'Przejdź do zalecanych optymalizacji FPS lub kliknij „Zastosuj zalecane”.',
          'info'
        );
      } else if (goal === 'cleanup') {
        handleNavigate('storage', 'clean');
        notify('Wybierz preset czyszczenia dysku i zwolnij miejsce.', 'info');
      } else if (goal === 'network') {
        handleNavigate('network', 'dns');
        notify('Zmierz najszybszy serwer DNS i sprawdź opóźnienia.', 'info');
      }
    },
    [adminStatus?.isAdmin, handleNavigate, notify]
  );

  const handleDismissWelcome = useCallback(() => {
    setImpactStats((prev) => updateImpactMeta(prev, { wizardDismissed: true }));
  }, []);

  const handleMinimize = useCallback(() => {
    window.fpsmax?.minimize?.();
  }, []);

  const handleMaximize = useCallback(() => {
    window.fpsmax?.maximize?.();
  }, []);

  const handleClose = useCallback(() => {
    window.fpsmax?.close?.();
  }, []);

  const handleOpenPalette = useCallback(() => setPaletteOpen(true), []);
  const handleClosePalette = useCallback(() => setPaletteOpen(false), []);
  const handleOpenWizard = useCallback(() => setWizardOpen(true), []);
  const handleCloseWizard = useCallback(() => setWizardOpen(false), []);
  const handleCloseAdminModal = useCallback(() => setAdminModalFeature(null), []);
  const handleConfirmAdminModal = useCallback(async () => {
    setAdminModalFeature(null);
    await handleRequestAdmin();
  }, [handleRequestAdmin]);

  const handlePaletteThemeChange = useCallback(
    (nextTheme: ThemeId) => {
      void handleThemeChange(nextTheme);
      notify('Zmieniono motyw wyglądu.', 'success');
    },
    [handleThemeChange, notify]
  );

  const isAdmin = Boolean(adminStatus?.isAdmin);

  const sharedPageProps = useMemo<ModulePageProps>(
    () => ({
      isAdmin,
      onNotify: notify,
      onRequestAdmin: handleRequestAdmin,
      onRefreshTelemetry: refreshTelemetry,
      onNavigate: handleNavigate,
      onRecordImpact: handleRecordImpact,
      onRequireAdmin: handleRequireAdmin,
      onOpenWizard: handleOpenWizard,
    }),
    [
      isAdmin,
      notify,
      handleRequestAdmin,
      handleNavigate,
      handleRecordImpact,
      handleRequireAdmin,
      handleOpenWizard,
    ]
  );

  return (
    <div data-boost={boostState.active || dockBusy === 'boost'} className="ambient relative flex h-screen w-screen flex-col overflow-hidden text-[var(--text-primary)]">
      <Titlebar
        isAdmin={isAdmin || !adminStatus}
        isMaximized={isMaximized}
        onMinimize={handleMinimize}
        onMaximize={handleMaximize}
        onClose={handleClose}
        onRequestAdmin={handleRequestAdmin}
        onOpenPalette={handleOpenPalette}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <Sidebar
          active={activeNav}
          onSelect={setActiveNav}
          collapsed={sidebarCollapsed}
          onToggleCollapse={handleToggleSidebar}
        />

        <main className="min-w-0 flex-1 overflow-y-auto px-8 [mask-image:linear-gradient(transparent,black_16px,black_calc(100%-72px),transparent_calc(100%-24px))] pb-[calc(var(--dock-space)+16px)] pt-4">
          <div className="mx-auto max-w-[1140px]">
            {activeNav === 'dashboard' && (
              <DashboardPage
                {...sharedPageProps}
                boostState={boostState}
                activeProfile={activeProfile}
                impactStats={impactStats}
                smartScanTrigger={smartScanTrigger}
                onDismissWelcome={handleDismissWelcome}
                onProfileChange={setActiveProfile}
                onNavigate={handleNavigate}
              />
            )}

            {activeNav !== 'dashboard' && (
              <Suspense fallback={<PageFallback />}>
                {activeNav === 'gaming' && (
                  <GamingPage
                    {...sharedPageProps}
                    initialSubTab={subTabByPage.gaming}
                    initialSearchHint={gamingSearchHint}
                    overlayConfig={overlayConfig}
                    onOverlayConfigChange={setOverlayConfig}
                  />
                )}

                {activeNav === 'fps' && (
                  <FpsPage {...sharedPageProps} initialSubTab={subTabByPage.fps} />
                )}

                {activeNav === 'storage' && (
                  <StoragePage
                    key="storage"
                    {...sharedPageProps}
                    initialSubTab={subTabByPage.storage}
                  />
                )}

                {activeNav === 'network' && (
                  <NetworkPage
                    {...sharedPageProps}
                    initialSubTab={subTabByPage.network}
                  />
                )}

                {activeNav === 'system' && (
                  <SystemPage
                    {...sharedPageProps}
                    initialSubTab={subTabByPage.system}
                  />
                )}

                {activeNav === 'safety' && (
                  <SafetyPage
                    {...sharedPageProps}
                    initialSubTab={subTabByPage.safety}
                  />
                )}

                {activeNav === 'apps' && (
                  <StoragePage
                    key="apps"
                    {...sharedPageProps}
                    section="programs"
                    initialSubTab={subTabByPage.apps}
                  />
                )}

                {activeNav === 'settings' && (
                  <SettingsPage
                    {...sharedPageProps}
                    initialSubTab={subTabByPage.settings}
                    overlayHotkey={overlayHotkey}
                    onOverlayHotkeyChange={setOverlayHotkey}
                    themeId={themeId}
                    onThemeChange={handleThemeChange}
                    glassEnabled={glassEnabled}
                    onGlassChange={handleGlassChange}
                    animationsEnabled={animationsEnabled}
                    onAnimationsChange={handleAnimationsChange}
                  />
                )}
              </Suspense>
            )}
          </div>
        </main>
      </div>

      <Dock
        boostState={boostState}
        busy={dockBusy}
        overlayVisible={overlayConfig.visible}
        overlayHotkey={overlayHotkey}
        onBoost={handleQuickBoost}
        onRevertBoost={handleRevertBoost}
        onQuickAction={handleQuickAction}
        onToggleOverlay={handleToggleOverlay}
      />

      {/* Global Overlays & Modals (mounted & loaded on demand only) */}
      {paletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={paletteOpen}
            onClose={handleClosePalette}
            activeTheme={themeId}
            overlayVisible={overlayConfig.visible}
            onNavigate={handleNavigate}
            onRunAction={handleRunPaletteAction}
            onThemeChange={handlePaletteThemeChange}
          />
        </Suspense>
      )}

      {adminModalFeature !== null && (
        <Suspense fallback={null}>
          <AdminPromptModal
            open={true}
            featureName={adminModalFeature}
            onConfirm={handleConfirmAdminModal}
            onClose={handleCloseAdminModal}
          />
        </Suspense>
      )}

      {wizardOpen && (
        <Suspense fallback={null}>
          <SetupWizardModal
            open={wizardOpen}
            isAdmin={isAdmin}
            initialGoal={impactStats.preferredGoal}
            onClose={handleCloseWizard}
            onComplete={handleWizardComplete}
          />
        </Suspense>
      )}

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

export default MainApp;
