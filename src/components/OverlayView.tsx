import React, { useEffect, useState } from 'react';
import type {
  HudPosition,
  OverlayConfig,
  SystemTelemetry,
} from '../shared/types';
import { DEFAULT_OVERLAY_CONFIG } from '../lib/overlay-defaults';
import { CrosshairGraphic } from './CrosshairGraphic';

export { CrosshairGraphic, DEFAULT_OVERLAY_CONFIG };

const CLOCK_FORMATTER = new Intl.DateTimeFormat('pl-PL', {
  hour: '2-digit',
  minute: '2-digit',
});

const HUD_POSITION_CLASS: Record<HudPosition, string> = {
  'top-left': 'top-4 left-4',
  'top-right': 'top-4 right-4',
  'bottom-left': 'bottom-4 left-4',
  'bottom-right': 'bottom-4 right-4',
};

export function OverlayView() {
  const [config, setConfig] = useState<OverlayConfig>(DEFAULT_OVERLAY_CONFIG);
  const [telemetry, setTelemetry] = useState<SystemTelemetry | null>(null);
  const [clock, setClock] = useState<string>('');

  useEffect(() => {
    document.documentElement.classList.add('overlay-mode');
    return () => {
      document.documentElement.classList.remove('overlay-mode');
    };
  }, []);

  const needsTelemetry =
    config.showHud &&
    (config.showCpu || config.showGpu || config.showRam || config.showPing);
  const needsClock = config.showHud && config.showClock;

  useEffect(() => {
    let active = true;
    const api = window.fpsmax;

    const loadInitial = async () => {
      if (!api) return;
      try {
        const cfg = await api.getOverlayConfig();
        if (active && cfg) setConfig(cfg);
      } catch {
        // ignore in fallback mode
      }
    };
    loadInitial();

    const unsubscribe = api?.onOverlayConfigChange?.((next) => {
      if (active && next) setConfig(next);
    });

    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    if (!needsTelemetry) return;
    let active = true;
    let inFlight = false;
    let tInterval: number | null = null;
    const api = window.fpsmax;

    const pollTelemetry = async () => {
      if (!api || !active || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const data = await api.getTelemetry();
        if (active && data) setTelemetry(data);
      } catch {
        // ignore transient errors
      } finally {
        inFlight = false;
      }
    };

    const start = () => {
      if (document.hidden) return;
      void pollTelemetry();
      if (tInterval === null) {
        tInterval = window.setInterval(() => {
          void pollTelemetry();
        }, 1600);
      }
    };

    const stop = () => {
      if (tInterval !== null) {
        window.clearInterval(tInterval);
        tInterval = null;
      }
    };

    const onVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        start();
      }
    };

    document.addEventListener('visibilitychange', onVisibility);
    start();

    return () => {
      active = false;
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [needsTelemetry]);

  useEffect(() => {
    if (!needsClock) return;
    let cInterval: number | null = null;

    const updateClock = () => {
      if (document.hidden) return;
      const next = CLOCK_FORMATTER.format(new Date());
      setClock((prev) => (prev === next ? prev : next));
    };

    const start = () => {
      if (document.hidden) return;
      updateClock();
      if (cInterval === null) {
        cInterval = window.setInterval(updateClock, 15000);
      }
    };

    const stop = () => {
      if (cInterval !== null) {
        window.clearInterval(cInterval);
        cInterval = null;
      }
    };

    const onVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        start();
      }
    };

    document.addEventListener('visibilitychange', onVisibility);
    start();

    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [needsClock]);

  const primaryGpu = telemetry?.gpus?.[0];

  return (
    <div className="pointer-events-none fixed inset-0 overflow-hidden bg-transparent select-none">
      {/* Compact Live Gaming HUD Pill */}
      {config.showHud && (
        <div
          className={`fixed flex items-center gap-3.5 rounded-full border border-white/15 bg-[#0A0C12]/92 px-4 py-2 shadow-2xl ${HUD_POSITION_CLASS[config.hudPosition]}`}
          style={{ opacity: config.hudOpacity }}
        >
          <span className="flex items-center gap-1.5 pr-1 text-xs font-bold tracking-[0.12em] text-[var(--accent)]">
            <span className="h-2 w-2 rounded-full bg-[var(--accent)]" />
            FPSMAX
          </span>

          {config.showCpu && (
            <div className="flex items-baseline gap-1.5 font-mono-nums text-xs">
              <span className="text-zinc-400">CPU</span>
              <span className="font-semibold text-zinc-100">
                {telemetry ? `${Math.round(telemetry.cpuPercent)}%` : '--'}
              </span>
            </div>
          )}

          {config.showGpu && (
            <div className="flex items-baseline gap-1.5 font-mono-nums text-xs">
              <span className="text-zinc-400">GPU</span>
              <span className="font-semibold text-zinc-100">
                {primaryGpu?.utilizationPercent != null
                  ? `${Math.round(primaryGpu.utilizationPercent)}%`
                  : '--'}
              </span>
              {primaryGpu?.temperatureC != null && (
                <span className="text-amber-300">
                  {Math.round(primaryGpu.temperatureC)}°C
                </span>
              )}
            </div>
          )}

          {config.showRam && (
            <div className="flex items-baseline gap-1.5 font-mono-nums text-xs">
              <span className="text-zinc-400">RAM</span>
              <span className="font-semibold text-zinc-100">
                {telemetry ? `${Math.round(telemetry.ramPercent)}%` : '--'}
              </span>
            </div>
          )}

          {config.showPing && (
            <div className="flex items-baseline gap-1.5 font-mono-nums text-xs">
              <span className="text-zinc-400">PING</span>
              <span
                className={`font-semibold ${
                  telemetry?.pingMs == null
                    ? 'text-zinc-400'
                    : telemetry.pingMs <= 35
                      ? 'text-emerald-400'
                      : telemetry.pingMs <= 70
                        ? 'text-amber-300'
                        : 'text-rose-400'
                }`}
              >
                {telemetry?.pingMs != null ? `${Math.round(telemetry.pingMs)}ms` : '--'}
              </span>
            </div>
          )}

          {config.showClock && clock && (
            <span className="border-l border-white/15 pl-3 font-mono-nums text-xs text-zinc-300">
              {clock}
            </span>
          )}
        </div>
      )}

      {/* Center Geometric Crosshair */}
      {config.crosshair.enabled && (
        <div className="fixed inset-0 flex items-center justify-center">
          <CrosshairGraphic config={config.crosshair} canvasSize={96} />
        </div>
      )}
    </div>
  );
}

export default OverlayView;
