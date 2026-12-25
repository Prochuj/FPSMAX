import type { OverlayConfig, SystemTelemetry } from '../../src/shared/types';
import { engine } from './engine';
import { getFpsStatus } from './fps-monitor';
import { getTelemetry } from './telemetry';

interface Row {
  label: string;
  value: string;
  tone?: 'ok' | 'warn' | 'bad';
}

const clock = new Intl.DateTimeFormat('pl-PL', { hour: '2-digit', minute: '2-digit' });
let timer: NodeJS.Timeout | null = null;
let shown = false;

export function overlayRows(cfg: OverlayConfig, t: SystemTelemetry, now = new Date()): Row[] {
  const rows: Row[] = [];
  const gpu = t.gpus[0];
  if (cfg.showGpu && gpu) {
    const temp = gpu.temperatureC;
    rows.push({
      label: 'GPU',
      value: [gpu.utilizationPercent !== null && `${gpu.utilizationPercent}%`, temp !== null && `${temp}°C`]
        .filter(Boolean)
        .join('  '),
      tone: temp !== null && temp >= 85 ? 'bad' : undefined,
    });
  }
  if (cfg.showCpu) rows.push({ label: 'CPU', value: `${Math.round(t.cpuPercent)}%` });
  if (cfg.showRam) {
    rows.push({ label: 'RAM', value: `${Math.round(t.ramPercent)}%`, tone: t.ramPercent >= 90 ? 'warn' : undefined });
  }
  if (cfg.showPing) {
    const ms = t.pingMs;
    rows.push({
      label: 'Ping',
      value: ms === null ? '–' : `${Math.round(ms)} ms`,
      tone: ms === null ? undefined : ms <= 35 ? 'ok' : ms <= 70 ? 'warn' : 'bad',
    });
  }
  if (cfg.showClock) rows.push({ label: 'Godzina', value: clock.format(now) });
  const capture = getFpsStatus().capture;
  if (capture) {
    rows.push({ label: 'Test', value: `${Math.max(0, Math.ceil((capture.endsAt - now.getTime()) / 1000))} s`, tone: 'warn' });
  }
  return rows;
}

/** Shows, updates or hides the native overlay. `accent` follows the app theme. */
export function syncOverlay(cfg: OverlayConfig, accent: string): void {
  if (timer) clearInterval(timer);
  timer = null;
  const send = (): void => void engine.call('overlay', { config: { ...cfg, accent } }).catch(() => undefined);
  if (!cfg.visible) {
    // Hidden is the engine's default state, so do not start it just to say so
    if (shown) send();
    shown = false;
    return;
  }
  shown = true;
  send();
  const tick = async (): Promise<void> => {
    try {
      await engine.call('overlay_rows', { rows: overlayRows(cfg, await getTelemetry()) });
    } catch {
      send(); // the engine restarted and lost the configuration
    }
  };
  void tick();
  timer = setInterval(() => void tick(), 1000);
}
