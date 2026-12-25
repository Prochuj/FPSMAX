import type { OverlayConfig } from '../shared/types';

export const DEFAULT_OVERLAY_CONFIG: OverlayConfig = {
  visible: true,
  showHud: true,
  showFps: true,
  showGraph: true,
  showCpu: true,
  showGpu: true,
  showRam: true,
  showPing: true,
  showClock: true,
  hudPosition: 'top-left',
  hudOpacity: 0.88,
  crosshair: {
    enabled: false,
    style: 'cross',
    color: '#10B981',
    size: 12,
    thickness: 2,
    gap: 4,
    opacity: 0.95,
    outline: true,
  },
};
