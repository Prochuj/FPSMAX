import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Crosshair,
  Gamepad2,
  Gauge,
  Info,
  Layers,
  MousePointer2,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  RotateCcw,
  Search,
  Sliders,
  ListChecks,
  Timer,
  X,
  Zap,
} from 'lucide-react';
import type {
  AutoBoostConfig,
  AutoBoostStatus,
  CpuAffinityProfile,
  CrosshairConfig,
  CrosshairStyle,
  DetectedGame,
  HudPosition,
  OverlayConfig,
  ProcessPriorityLevel,
  TweakCategory,
  TweakEvidence,
  TweakState,
} from '../shared/types';
import { cn } from '../lib/format';
import {
  Badge,
  Button,
  Card,
  ProgressBar,
  SubTabs,
  Switch,
  type ModulePageProps,
} from '../components/ui';
import { CrosshairGraphic } from '../components/CrosshairGraphic';
import { DEFAULT_OVERLAY_CONFIG } from '../lib/overlay-defaults';

export interface GamingPageProps extends ModulePageProps {
  overlayConfig: OverlayConfig;
  onOverlayConfigChange: (next: OverlayConfig) => void;
  initialSearchHint?: string;
}

type GamingTab = 'tweaks' | 'games' | 'autoboost' | 'overlay' | 'benchmark' | 'mouse';

const VALID_TABS: GamingTab[] = ['tweaks', 'games', 'autoboost', 'overlay', 'benchmark', 'mouse'];

const CATEGORY_FILTERS: { id: 'all' | TweakCategory; label: string }[] = [
  { id: 'all', label: 'Wszystkie' },
  { id: 'gaming', label: 'Gry i FPS' },
  { id: 'ai', label: 'Windows AI' },
  { id: 'power', label: 'Zasilanie' },
  { id: 'system', label: 'System' },
  { id: 'win11', label: 'Windows 11' },
  { id: 'privacy', label: 'Prywatność' },
  { id: 'update', label: 'Aktualizacje' },
  { id: 'visual', label: 'Wizualne' },
];

const LAUNCHER_LABELS: Record<DetectedGame['launcher'], string> = {
  steam: 'Steam',
  epic: 'Epic Games',
  gog: 'GOG',
  riot: 'Riot',
  battlenet: 'Battle.net',
  xbox: 'Xbox',
  custom: 'Własna',
};

const EVIDENCE_LABELS: Record<TweakEvidence, string> = {
  works: 'Działa',
  depends: 'Zależy od komputera',
  cosmetic: 'Bez wpływu na FPS',
};

const PRIORITY_OPTIONS: { value: ProcessPriorityLevel; label: string }[] = [
  { value: 'normal', label: 'Normalny' },
  { value: 'above_normal', label: 'Powyżej norm.' },
  { value: 'high', label: 'Wysoki' },
];

const AFFINITY_OPTIONS: { value: CpuAffinityProfile; label: string }[] = [
  { value: 'default', label: 'Wszystkie rdzenie' },
  { value: 'no-cpu0', label: 'Bez rdzenia 0' },
  { value: 'performance-cores', label: 'Tylko rdzenie P (Intel)' },
];

const CROSSHAIR_STYLES: { id: CrosshairStyle; label: string }[] = [
  { id: 'cross', label: 'Krzyżyk' },
  { id: 'dot', label: 'Kropka' },
  { id: 'circle', label: 'Okrąg' },
  { id: 't-shape', label: 'Litera T' },
  { id: 'chevron', label: 'Szewron' },
];

const CROSSHAIR_COLORS = ['#10B981', '#22D3EE', '#FACC15', '#FB7185', '#FFFFFF', '#A78BFA'];

const HUD_POSITIONS: { id: HudPosition; label: string }[] = [
  { id: 'top-left', label: 'Lewy górny' },
  { id: 'top-right', label: 'Prawy górny' },
  { id: 'bottom-left', label: 'Lewy dolny' },
  { id: 'bottom-right', label: 'Prawy dolny' },
];

interface SensGameDef {
  id: string;
  name: string;
  yaw: number;
  decimals: number;
  unit?: string;
}

const SENS_GAMES: SensGameDef[] = [
  { id: 'cs2', name: 'Counter-Strike 2', yaw: 0.022, decimals: 3 },
  { id: 'valorant', name: 'VALORANT', yaw: 0.07, decimals: 3 },
  { id: 'fortnite', name: 'Fortnite (%)', yaw: 0.005555, decimals: 2, unit: '%' },
  { id: 'apex', name: 'Apex Legends', yaw: 0.022, decimals: 3 },
  { id: 'overwatch2', name: 'Overwatch 2', yaw: 0.0066, decimals: 2 },
  { id: 'r6', name: 'Rainbow Six Siege', yaw: 0.00572957795, decimals: 2 },
  { id: 'cod', name: 'Call of Duty / Warzone', yaw: 0.0066, decimals: 2 },
];

interface BenchmarkRun {
  timestamp: string;
  cpuScore: number;
  ramScore: number;
  gpuScore: number;
  gpuFps: number;
  totalScore: number;
  renderer: 'WebGL 3D' | 'Canvas 3D';
}

const BENCH_STORAGE_KEY = 'fpsmax_benchmark_runs_v1';

function loadBenchmarkRuns(): BenchmarkRun[] {
  try {
    const raw = window.localStorage.getItem(BENCH_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 10) : [];
  } catch {
    return [];
  }
}

function saveBenchmarkRun(run: BenchmarkRun): BenchmarkRun[] {
  const existing = loadBenchmarkRuns();
  const next = [run, ...existing].slice(0, 10);
  try {
    window.localStorage.setItem(BENCH_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
  return next;
}

function drawStageVisual(
  ctx: CanvasRenderingContext2D | null,
  width: number,
  height: number,
  mode: 'cpu' | 'ram' | 'gpu',
  t: number,
  liveFps?: number
) {
  if (!ctx) return;
  ctx.fillStyle = '#080a0f';
  ctx.fillRect(0, 0, width, height);

  // Subtle grid
  ctx.strokeStyle = 'rgba(255,255,255,0.04)';
  ctx.lineWidth = 1;
  for (let x = 0; x < width; x += 32) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
  }
  for (let y = 0; y < height; y += 32) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  if (mode === 'cpu') {
    const bars = 28;
    const barW = (width - 64) / bars;
    for (let i = 0; i < bars; i += 1) {
      const wave = 0.25 + 0.75 * Math.abs(Math.sin(t * 5.2 + i * 0.42));
      const h = wave * (height * 0.56);
      ctx.fillStyle = i % 3 === 0 ? '#34d399' : '#10b981';
      ctx.globalAlpha = 0.35 + wave * 0.65;
      ctx.fillRect(32 + i * barW + 2, height * 0.72 - h, Math.max(4, barW - 4), h);
    }
    ctx.globalAlpha = 1;
  } else if (mode === 'ram') {
    const cols = 20;
    const rows = 5;
    const cellW = (width - 64) / cols;
    const cellH = (height - 76) / rows;
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        const idx = r * cols + c;
        const pulse = Math.sin(t * 8 - idx * 0.35);
        ctx.fillStyle = pulse > 0.2 ? '#38bdf8' : '#1e293b';
        ctx.globalAlpha = pulse > 0.2 ? 0.85 : 0.45;
        ctx.fillRect(32 + c * cellW + 2, 18 + r * cellH + 2, cellW - 4, cellH - 4);
      }
    }
    ctx.globalAlpha = 1;
  } else {
    // Live 3D perspective rotating cube + orbiting particles
    const cx = width / 2;
    const cy = height * 0.45;
    const scale = Math.min(width, height) * 0.36;

    // Orbiting particles
    for (let i = 0; i < 64; i += 1) {
      const a = t * 1.4 + i * 0.39;
      const rad = 36 + ((i * 19) % 130);
      const px = cx + Math.cos(a) * rad * 1.45;
      const py = cy + Math.sin(a * 1.3) * rad * 0.55;
      ctx.fillStyle = i % 2 === 0 ? '#34d399' : '#38bdf8';
      ctx.globalAlpha = 0.25 + 0.55 * Math.abs(Math.sin(t * 2 + i));
      ctx.fillRect(px, py, 2.5, 2.5);
    }
    ctx.globalAlpha = 1;

    const verts: [number, number, number][] = [
      [-1, -1, -1],
      [1, -1, -1],
      [1, 1, -1],
      [-1, 1, -1],
      [-1, -1, 1],
      [1, -1, 1],
      [1, 1, 1],
      [-1, 1, 1],
    ];
    const edges: [number, number][] = [
      [0, 1], [1, 2], [2, 3], [3, 0],
      [4, 5], [5, 6], [6, 7], [7, 4],
      [0, 4], [1, 5], [2, 6], [3, 7],
    ];
    const ax = t * 1.3;
    const ay = t * 1.9;
    const cosX = Math.cos(ax);
    const sinX = Math.sin(ax);
    const cosY = Math.cos(ay);
    const sinY = Math.sin(ay);

    const projected = verts.map(([x, y, z]) => {
      const y1 = y * cosX - z * sinX;
      const z1 = y * sinX + z * cosX;
      const x2 = x * cosY + z1 * sinY;
      const z2 = -x * sinY + z1 * cosY;
      const persp = 2.8 / (4.2 + z2);
      return [cx + x2 * scale * persp, cy + y1 * scale * persp] as const;
    });

    ctx.strokeStyle = '#10b981';
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (const [a, b] of edges) {
      ctx.moveTo(projected[a][0], projected[a][1]);
      ctx.lineTo(projected[b][0], projected[b][1]);
    }
    ctx.stroke();

    if (typeof liveFps === 'number' && liveFps > 0) {
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.font = '600 12px "JetBrains Mono", monospace';
      ctx.fillText(`${liveFps} FPS`, 14, 22);
    }
  }
}

async function measureCpuScore(
  ctx: CanvasRenderingContext2D | null,
  width: number,
  height: number,
  onProgress: (pct: number) => void
): Promise<number> {
  const chunks = 8;
  let ops = 0;
  let totalMs = 0;
  for (let chunk = 0; chunk < chunks; chunk += 1) {
    drawStageVisual(ctx, width, height, 'cpu', chunk * 0.35);
    const t0 = performance.now();
    let acc = 0;
    for (let n = 3; n < 34000; n += 2) {
      let prime = true;
      const limit = Math.sqrt(n);
      for (let d = 3; d <= limit; d += 2) {
        if (n % d === 0) {
          prime = false;
          break;
        }
      }
      if (prime) acc += Math.sin(n) * 0.5 + 1;
      ops += 1;
    }
    if (acc === -999999) ops += 0;
    totalMs += performance.now() - t0;
    onProgress(5 + Math.round(((chunk + 1) / chunks) * 30));
    await new Promise((r) => setTimeout(r, 32));
  }
  const opsPerMs = ops / Math.max(1, totalMs);
  return Math.max(100, Math.round(opsPerMs * 18));
}

async function measureRamScore(
  ctx: CanvasRenderingContext2D | null,
  width: number,
  height: number,
  onProgress: (pct: number) => void
): Promise<number> {
  const len = 3 * 1024 * 1024; // 24 MB per Float64Array
  const src = new Float64Array(len);
  const dst = new Float64Array(len);
  for (let i = 0; i < len; i += 64) {
    src[i] = i * 1.0001;
  }

  let totalMs = 0;
  const passes = 8;
  for (let p = 0; p < passes; p += 1) {
    drawStageVisual(ctx, width, height, 'ram', p * 0.45);
    const t0 = performance.now();
    for (let i = 0; i < len; i += 1) {
      dst[i] = src[i] * 1.000001 + 0.5;
    }
    totalMs += performance.now() - t0;
    onProgress(35 + Math.round(((p + 1) / passes) * 30));
    await new Promise((r) => setTimeout(r, 28));
  }
  const totalMb = (len * 8 * 2 * passes) / (1024 * 1024);
  const mbPerSec = totalMb / Math.max(0.01, totalMs / 1000);
  return Math.max(100, Math.round(mbPerSec * 1.4));
}

function createOffscreenWebGlStress(): {
  runFrame: (elapsedSec: number) => number;
  cleanup: () => void;
} | null {
  try {
    const offscreen = document.createElement('canvas');
    offscreen.width = 320;
    offscreen.height = 180;
    const gl =
      offscreen.getContext('webgl2', {
        antialias: false,
        powerPreference: 'high-performance',
      }) ||
      offscreen.getContext('webgl', {
        antialias: false,
        powerPreference: 'high-performance',
      });
    if (!gl) return null;

    const vsSrc = `
      attribute vec2 aPos;
      uniform float uTime;
      varying vec2 vUv;
      void main() {
        vUv = aPos * 0.5 + 0.5;
        float c = cos(uTime);
        float s = sin(uTime);
        vec2 p = vec2(aPos.x * c - aPos.y * s, aPos.x * s + aPos.y * c) * 0.85;
        gl_Position = vec4(p, 0.0, 1.0);
      }
    `;
    const fsSrc = `
      precision mediump float;
      uniform float uTime;
      varying vec2 vUv;
      void main() {
        float acc = 0.0;
        for (int i = 0; i < 20; i++) {
          float fi = float(i) * 0.27;
          acc += sin(vUv.x * 14.0 + uTime * 2.1 + fi) * cos(vUv.y * 14.0 - uTime * 1.7 + fi);
        }
        float g = clamp(acc * 0.08 + 0.45, 0.0, 1.0);
        gl_FragColor = vec4(0.04, g * 0.85, g * 0.58, 1.0);
      }
    `;

    const compile = (type: number, src: string): WebGLShader | null => {
      const sh = gl.createShader(type);
      if (!sh) return null;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        gl.deleteShader(sh);
        return null;
      }
      return sh;
    };

    const vs = compile(gl.VERTEX_SHADER, vsSrc);
    const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    if (!vs || !fs || !prog) return null;

    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return null;
    }

    gl.useProgram(prog);
    const verts = new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]);
    const buf = gl.createBuffer();
    if (!buf) return null;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);

    const loc = gl.getAttribLocation(prog, 'aPos');
    if (loc < 0) return null;
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const uTime = gl.getUniformLocation(prog, 'uTime');

    return {
      runFrame: (elapsedSec: number) => {
        gl.viewport(0, 0, offscreen.width, offscreen.height);
        gl.clearColor(0.035, 0.04, 0.055, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        const draws = 14;
        for (let k = 0; k < draws; k += 1) {
          if (uTime) gl.uniform1f(uTime, elapsedSec * 1.7 + k * 0.14);
          gl.drawArrays(gl.TRIANGLES, 0, 6);
        }
        return draws;
      },
      cleanup: () => {
        try {
          gl.deleteBuffer(buf);
          gl.deleteProgram(prog);
          gl.deleteShader(vs);
          gl.deleteShader(fs);
          const ext = gl.getExtension('WEBGL_lose_context');
          ext?.loseContext();
        } catch {
          // ignore cleanup errors
        }
      },
    };
  } catch {
    return null;
  }
}

async function measureGpuBenchmark(
  ctx: CanvasRenderingContext2D | null,
  width: number,
  height: number,
  onProgress: (pct: number) => void
): Promise<{ score: number; avgFps: number; renderer: 'WebGL 3D' | 'Canvas 3D' }> {
  const durationMs = 1500;
  const webglStress = createOffscreenWebGlStress();
  const renderer: 'WebGL 3D' | 'Canvas 3D' = webglStress ? 'WebGL 3D' : 'Canvas 3D';

  const start = performance.now();
  let frames = 0;
  let drawOps = 0;
  let finished = false;
  let rafId = 0;

  return new Promise((resolve) => {
    const finish = () => {
      if (finished) return;
      finished = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      webglStress?.cleanup();
      const secs = Math.max(0.2, (performance.now() - start) / 1000);
      const avgFps = Math.max(15, Math.round(frames / secs));
      const score = Math.max(
        200,
        Math.round(avgFps * 50 + (drawOps / secs) * (webglStress ? 1.8 : 1.1))
      );
      onProgress(100);
      resolve({ score, avgFps, renderer });
    };

    // Safety guard so benchmark never hangs even if rAF is throttled
    const safetyTimer = window.setTimeout(finish, durationMs + 900);

    const render = () => {
      if (finished) return;
      const now = performance.now();
      const elapsedMs = now - start;
      const elapsedSec = elapsedMs / 1000;

      try {
        if (webglStress) {
          drawOps += webglStress.runFrame(elapsedSec);
        } else {
          drawOps += 8;
        }
      } catch {
        // continue gracefully with Canvas 2D
      }

      frames += 1;
      const liveFps = elapsedSec > 0.12 ? Math.round(frames / elapsedSec) : 60;
      drawStageVisual(ctx, width, height, 'gpu', elapsedSec * 1.4, liveFps);

      const stageRatio = Math.min(1, elapsedMs / durationMs);
      onProgress(65 + Math.round(stageRatio * 35));

      if (elapsedMs < durationMs) {
        rafId = requestAnimationFrame(render);
      } else {
        window.clearTimeout(safetyTimer);
        finish();
      }
    };

    rafId = requestAnimationFrame(render);
  });
}

export function GamingPage({
  isAdmin,
  onNotify,
  onRequestAdmin,
  onRequireAdmin,
  onRefreshTelemetry,
  onRecordImpact,
  initialSubTab,
  initialSearchHint,
  overlayConfig,
  onOverlayConfigChange,
}: GamingPageProps) {
  const [activeTab, setActiveTab] = useState<GamingTab>(() =>
    initialSubTab && VALID_TABS.includes(initialSubTab as GamingTab)
      ? (initialSubTab as GamingTab)
      : 'tweaks'
  );

  const [tweaks, setTweaks] = useState<TweakState[]>([]);
  const [loadingTweaks, setLoadingTweaks] = useState(true);
  const [busyTweakId, setBusyTweakId] = useState<string | null>(null);
  const [applyingRec, setApplyingRec] = useState(false);
  const [applyingNvidia, setApplyingNvidia] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState<'all' | TweakCategory>(() =>
    initialSearchHint === '__cat:ai' ? 'ai' : 'all'
  );
  const [tweakSearch, setTweakSearch] = useState(
    initialSearchHint && !initialSearchHint.startsWith('__cat:')
      ? initialSearchHint
      : ''
  );
  const [expandedTweakDetails, setExpandedTweakDetails] = useState<
    Record<string, boolean>
  >({});

  const [games, setGames] = useState<DetectedGame[]>([]);
  const [scanningGames, setScanningGames] = useState(false);
  const [gameSearch, setGameSearch] = useState('');
  const [gameBusyId, setGameBusyId] = useState<string | null>(null);
  const [gameBusyStage, setGameBusyStage] = useState<string>('');
  const [expandedGameIds, setExpandedGameIds] = useState<Record<string, boolean>>({});
  const [copiedLaunchId, setCopiedLaunchId] = useState<string | null>(null);
  const [gameDrafts, setGameDrafts] = useState<
    Record<
      string,
      {
        launchOptions: string;
        priority: ProcessPriorityLevel;
        affinity: CpuAffinityProfile;
      }
    >
  >({});

  const [autoBoost, setAutoBoost] = useState<AutoBoostStatus | null>(null);
  const [autoBoostBusy, setAutoBoostBusy] = useState(false);
  const [timerBusy, setTimerBusy] = useState(false);
  const [newSuspendExe, setNewSuspendExe] = useState('');

  const [benchRuns, setBenchRuns] = useState<BenchmarkRun[]>(() => loadBenchmarkRuns());
  const [benchRunning, setBenchRunning] = useState(false);
  const [benchStage, setBenchStage] = useState<string>('');
  const [benchProgress, setBenchProgress] = useState(0);
  const benchCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [sourceGameId, setSourceGameId] = useState<string>('cs2');
  const [sourceSens, setSourceSens] = useState<string>('1.1');
  const [mouseDpi, setMouseDpi] = useState<string>('800');
  const [copiedGameId, setCopiedGameId] = useState<string | null>(null);
  const copiedLaunchTimerRef = useRef<number | null>(null);
  const copiedGameTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copiedLaunchTimerRef.current !== null) {
        window.clearTimeout(copiedLaunchTimerRef.current);
      }
      if (copiedGameTimerRef.current !== null) {
        window.clearTimeout(copiedGameTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (initialSubTab && VALID_TABS.includes(initialSubTab as GamingTab)) {
      setActiveTab(initialSubTab as GamingTab);
    }
  }, [initialSubTab]);

  useEffect(() => {
    if (initialSearchHint === undefined) return;
    if (initialSearchHint.startsWith('__cat:')) {
      const cat = initialSearchHint.slice(6) as TweakCategory;
      setCategoryFilter(cat);
      setTweakSearch('');
    } else {
      setTweakSearch(initialSearchHint);
      if (initialSearchHint) {
        setCategoryFilter('all');
      }
    }
  }, [initialSearchHint]);

  const loadTweaks = useCallback(async () => {
    if (!window.fpsmax?.getTweaks) {
      setLoadingTweaks(false);
      return;
    }
    setLoadingTweaks(true);
    try {
      const list = await window.fpsmax.getTweaks();
      setTweaks(Array.isArray(list) ? list : []);
    } catch (err) {
      onNotify(
        `Nie udało się odczytać optymalizacji: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setLoadingTweaks(false);
    }
  }, [onNotify]);

  const scanGames = useCallback(
    async (silent = false) => {
      if (!window.fpsmax?.scanInstalledGames) return;
      setScanningGames(true);
      try {
        const list = await window.fpsmax.scanInstalledGames();
        const safeList = Array.isArray(list) ? list : [];
        setGames(safeList);
        const nextDrafts: typeof gameDrafts = {};
        for (const g of safeList) {
          nextDrafts[g.id] = {
            launchOptions: g.appliedLaunchOptions ?? g.recommendedLaunchOptions ?? '',
            priority: g.priority ?? 'high',
            affinity: g.cpuAffinityProfile ?? 'default',
          };
        }
        setGameDrafts(nextDrafts);
        if (!silent) {
          onNotify(`Wykryto ${safeList.length} zainstalowanych gier.`, 'info');
        }
      } catch (err) {
        if (!silent) {
          onNotify(
            `Błąd skanowania gier: ${err instanceof Error ? err.message : 'Błąd'}`,
            'error'
          );
        }
      } finally {
        setScanningGames(false);
      }
    },
    [onNotify]
  );

  const loadAutoBoost = useCallback(async () => {
    if (!window.fpsmax?.getAutoBoostStatus) return;
    try {
      const status = await window.fpsmax.getAutoBoostStatus();
      setAutoBoost(status);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    loadTweaks();
    loadAutoBoost();
  }, [loadTweaks, loadAutoBoost]);

  useEffect(() => {
    if (activeTab === 'games' && games.length === 0 && !scanningGames) {
      scanGames(true);
    }
  }, [activeTab, games.length, scanningGames, scanGames]);

  const handleToggleTweak = useCallback(
    async (tweak: TweakState, nextEnabled: boolean, isUndo = false) => {
      if (!window.fpsmax?.setTweak) return;
      if (tweak.requiresAdmin && !isAdmin) {
        if (onRequireAdmin) {
          onRequireAdmin(tweak.name);
        } else {
          onNotify(`„${tweak.name}” wymaga uprawnień Administratora.`, 'warning');
          onRequestAdmin();
        }
        return;
      }
      setBusyTweakId(tweak.id);
      try {
        const res = await window.fpsmax.setTweak(tweak.id, nextEnabled);
        if (res.requiresAdmin && !isAdmin) {
          if (onRequireAdmin) {
            onRequireAdmin(tweak.name);
          } else {
            onNotify(res.message || 'Wymagane uprawnienia Administratora.', 'warning');
            onRequestAdmin();
          }
          return;
        }
        if (res.success) {
          setTweaks((prev) =>
            prev.map((item) =>
              item.id === tweak.id ? { ...item, enabled: res.enabled } : item
            )
          );
          if (res.enabled && !isUndo) {
            onRecordImpact?.({ tweaksApplied: 1 });
          }
          onNotify(
            res.requiresReboot
              ? `${res.message} (wymaga restartu PC)`
              : res.message,
            'success',
            !isUndo
              ? {
                  label: 'Cofnij',
                  onClick: () => {
                    handleToggleTweak(tweak, !nextEnabled, true);
                  },
                }
              : undefined
          );
          onRefreshTelemetry?.();
        } else {
          onNotify(res.message || 'Nie udało się zastosować ustawienia.', 'error');
        }
      } catch (err) {
        onNotify(
          `Błąd zmiany optymalizacji: ${err instanceof Error ? err.message : 'Błąd'}`,
          'error'
        );
      } finally {
        setBusyTweakId(null);
      }
    },
    [isAdmin, onNotify, onRecordImpact, onRefreshTelemetry, onRequestAdmin, onRequireAdmin]
  );

  const handleApplyRecommended = async () => {
    if (!window.fpsmax?.applyRecommendedTweaks) return;
    setApplyingRec(true);
    try {
      const res = await window.fpsmax.applyRecommendedTweaks();
      if (res.applied > 0) {
        onRecordImpact?.({ tweaksApplied: res.applied });
      }
      onNotify(
        res.message || `Zastosowano ${res.applied} zalecanych optymalizacji.`,
        res.applied > 0 ? 'success' : 'info'
      );
      await loadTweaks();
      onRefreshTelemetry?.();
    } catch (err) {
      onNotify(
        `Błąd stosowania zalecanych: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setApplyingRec(false);
    }
  };

  const handleNvidiaProfile = async () => {
    if (!window.fpsmax?.applyNvidiaGamingProfile) return;
    if (!isAdmin && onRequireAdmin) {
      onRequireAdmin('Profil NVIDIA Gaming');
      return;
    }
    setApplyingNvidia(true);
    try {
      const res = await window.fpsmax.applyNvidiaGamingProfile();
      if (res.requiresAdmin && !isAdmin) {
        if (onRequireAdmin) {
          onRequireAdmin('Profil NVIDIA Gaming');
        } else {
          onNotify(res.message || 'Profil NVIDIA wymaga uprawnień Administratora.', 'warning');
          onRequestAdmin();
        }
        return;
      }
      if (res.success) {
        onRecordImpact?.({ tweaksApplied: 1 });
      }
      onNotify(
        res.message || 'Zastosowano profil NVIDIA Gaming.',
        res.success ? 'success' : 'warning'
      );
    } catch (err) {
      onNotify(
        `Nie udało się zastosować profilu NVIDIA: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setApplyingNvidia(false);
    }
  };

  // Razer-Cortex-style 1-click Optimize & Launch
  const handleOptimizeAndLaunch = async (game: DetectedGame) => {
    if (!window.fpsmax) return;
    const draft = gameDrafts[game.id];
    setGameBusyId(game.id);
    try {
      setGameBusyStage('Czyszczenie RAM…');
      const ramRes = await window.fpsmax.boostRam().catch(() => null);
      const freedMb =
        ramRes && ramRes.freedBytes > 0
          ? Math.round(ramRes.freedBytes / (1024 * 1024))
          : 0;

      setGameBusyStage('Optymalizacja gry…');
      await window.fpsmax.optimizeGame(game.id, {
        applyLaunchOptions: Boolean(draft?.launchOptions?.trim()),
        launchOptions: draft?.launchOptions ?? '',
        priority: draft?.priority ?? game.priority,
        cpuAffinityProfile: draft?.affinity ?? game.cpuAffinityProfile,
        applyQoS: true,
      });

      setGameBusyStage('Uruchamianie…');
      const launchRes = await window.fpsmax.launchGame(game.id);

      onRecordImpact?.({
        ramFreedMb: freedMb,
        tweaksApplied: 1,
      });
      onRefreshTelemetry?.();
      await scanGames(true);

      onNotify(
        launchRes.success
          ? `Uruchamianie ${game.name}${freedMb > 0 ? ` (+${freedMb} MB RAM)` : ''}…`
          : launchRes.message || `Zoptymalizowano ${game.name}.`,
        launchRes.success ? 'success' : 'warning'
      );
    } catch (err) {
      onNotify(
        `Błąd uruchamiania gry: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setGameBusyId(null);
      setGameBusyStage('');
    }
  };

  const handleOptimizeGameOnly = async (game: DetectedGame) => {
    if (!window.fpsmax?.optimizeGame) return;
    const draft = gameDrafts[game.id];
    setGameBusyId(game.id);
    setGameBusyStage('Zapisywanie…');
    try {
      const res = await window.fpsmax.optimizeGame(game.id, {
        applyLaunchOptions: Boolean(draft?.launchOptions?.trim()),
        launchOptions: draft?.launchOptions ?? '',
        priority: draft?.priority ?? game.priority,
        cpuAffinityProfile: draft?.affinity ?? game.cpuAffinityProfile,
        applyQoS: true,
      });
      if (res.success) onRecordImpact?.({ tweaksApplied: 1 });
      onNotify(
        res.message || `Zoptymalizowano ${game.name}.`,
        res.success ? 'success' : 'warning',
        res.success
          ? {
              label: 'Cofnij',
              onClick: () => {
                handleRestoreGame(game);
              },
            }
          : undefined
      );
      await scanGames(true);
    } catch (err) {
      onNotify(
        `Błąd optymalizacji gry: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setGameBusyId(null);
      setGameBusyStage('');
    }
  };

  const handleRestoreGame = async (game: DetectedGame) => {
    if (!window.fpsmax?.restoreGameConfig) return;
    setGameBusyId(game.id);
    setGameBusyStage('Przywracanie…');
    try {
      const res = await window.fpsmax.restoreGameConfig(game.id);
      onNotify(
        res.message || `Przywrócono ustawienia ${game.name}.`,
        res.success ? 'success' : 'warning'
      );
      await scanGames(true);
    } catch (err) {
      onNotify(
        `Błąd przywracania gry: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setGameBusyId(null);
      setGameBusyStage('');
    }
  };

  const handleCopyLaunchOptions = async (gameId: string, opts: string) => {
    if (!opts.trim()) return;
    try {
      await navigator.clipboard.writeText(opts.trim());
      setCopiedLaunchId(gameId);
      if (copiedLaunchTimerRef.current !== null) {
        window.clearTimeout(copiedLaunchTimerRef.current);
      }
      copiedLaunchTimerRef.current = window.setTimeout(() => {
        copiedLaunchTimerRef.current = null;
        setCopiedLaunchId(null);
      }, 1500);
    } catch {
      onNotify(`Opcje uruchamiania: ${opts}`, 'info');
    }
  };

  const patchAutoBoost = async (patch: Partial<AutoBoostConfig>) => {
    if (!window.fpsmax?.updateAutoBoostConfig) return;
    setAutoBoostBusy(true);
    try {
      const updated = await window.fpsmax.updateAutoBoostConfig(patch);
      setAutoBoost(updated);
    } catch (err) {
      onNotify(
        `Błąd zapisu Auto-Boost: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setAutoBoostBusy(false);
    }
  };

  const handleKernelTimerToggle = async (enabled: boolean) => {
    if (!window.fpsmax?.setKernelTimerResolution) return;
    setTimerBusy(true);
    try {
      const res = await window.fpsmax.setKernelTimerResolution(enabled);
      await patchAutoBoost({ enableKernelTimer: enabled });
      onNotify(
        res.message ||
          (enabled ? 'Aktywowano zegar jądra 0.5 ms.' : 'Przywrócono domyślny zegar.'),
        res.success ? 'success' : 'warning'
      );
    } catch (err) {
      onNotify(
        `Błąd zegara jądra: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setTimerBusy(false);
    }
  };

  const handleAddSuspendApp = async () => {
    const exe = newSuspendExe.trim();
    if (!exe || !autoBoost) return;
    const normalized = exe.toLowerCase().endsWith('.exe') ? exe : `${exe}.exe`;
    const list = Array.from(new Set([...autoBoost.config.suspendList, normalized]));
    setNewSuspendExe('');
    await patchAutoBoost({ suspendList: list });
  };

  const handleRemoveSuspendApp = async (exe: string) => {
    if (!autoBoost) return;
    const list = autoBoost.config.suspendList.filter((item) => item !== exe);
    await patchAutoBoost({ suspendList: list });
  };

  const handleTestAutoBoost = async () => {
    if (!window.fpsmax?.testAutoBoost) return;
    setAutoBoostBusy(true);
    try {
      const res = await window.fpsmax.testAutoBoost();
      onNotify(res.message || 'Przetestowano Auto-Boost.', res.success ? 'success' : 'warning');
      await loadAutoBoost();
    } catch (err) {
      onNotify(`Błąd testu: ${err instanceof Error ? err.message : 'Błąd'}`, 'error');
    } finally {
      setAutoBoostBusy(false);
    }
  };

  const handleEmergencyRevert = async () => {
    if (!window.fpsmax?.emergencyRevertAutoBoost) return;
    setAutoBoostBusy(true);
    try {
      const res = await window.fpsmax.emergencyRevertAutoBoost();
      onNotify(res.message || 'Wznowiono wstrzymane procesy.', res.success ? 'success' : 'warning');
      await loadAutoBoost();
    } catch (err) {
      onNotify(`Błąd przywracania: ${err instanceof Error ? err.message : 'Błąd'}`, 'error');
    } finally {
      setAutoBoostBusy(false);
    }
  };

  const patchOverlay = async (patch: Partial<OverlayConfig>) => {
    const optimistic: OverlayConfig = {
      ...overlayConfig,
      ...patch,
      crosshair: patch.crosshair
        ? { ...overlayConfig.crosshair, ...patch.crosshair }
        : overlayConfig.crosshair,
    };
    onOverlayConfigChange(optimistic);
    if (!window.fpsmax?.updateOverlayConfig) return;
    try {
      const saved = await window.fpsmax.updateOverlayConfig(patch);
      if (saved) onOverlayConfigChange(saved);
    } catch {
      // keep local preview state
    }
  };

  const patchCrosshair = (patch: Partial<CrosshairConfig>) => {
    patchOverlay({
      crosshair: { ...overlayConfig.crosshair, ...patch },
    });
  };

  const handleToggleOverlayVisible = async (visible: boolean) => {
    if (!window.fpsmax?.toggleOverlay) {
      onOverlayConfigChange({ ...overlayConfig, visible });
      return;
    }
    try {
      const saved = await window.fpsmax.toggleOverlay(visible);
      if (saved) onOverlayConfigChange(saved);
      onNotify(visible ? 'Nakładka włączona.' : 'Nakładka ukryta.', 'info');
    } catch (err) {
      onNotify(`Błąd nakładki: ${err instanceof Error ? err.message : 'Błąd'}`, 'error');
    }
  };

  const handleRunBenchmark = async () => {
    if (benchRunning) return;
    setBenchRunning(true);
    setBenchProgress(4);
    try {
      const canvas = benchCanvasRef.current;
      const width = canvas?.width || 480;
      const height = canvas?.height || 168;
      const ctx = canvas ? canvas.getContext('2d') : null;

      setBenchStage('1/3 Test procesora (CPU)…');
      const cpuScore = await measureCpuScore(ctx, width, height, setBenchProgress);

      setBenchStage('2/3 Test pamięci RAM…');
      const ramScore = await measureRamScore(ctx, width, height, setBenchProgress);

      setBenchStage('3/3 Test grafiki 3D (GPU)…');
      const gpu = await measureGpuBenchmark(ctx, width, height, setBenchProgress);

      const totalScore = Math.round(cpuScore * 0.35 + ramScore * 0.25 + gpu.score * 0.4);
      const run: BenchmarkRun = {
        timestamp: new Date().toISOString(),
        cpuScore,
        ramScore,
        gpuScore: gpu.score,
        gpuFps: gpu.avgFps,
        totalScore,
        renderer: gpu.renderer,
      };
      const updated = saveBenchmarkRun(run);
      setBenchRuns(updated);
      setBenchStage('');
      onNotify(
        `Benchmark zakończony — wynik: ${totalScore.toLocaleString('pl-PL')} pkt (${gpu.avgFps} FPS).`,
        'success'
      );
    } catch (err) {
      onNotify(
        `Benchmark przerwany: ${err instanceof Error ? err.message : 'Błąd'}`,
        'error'
      );
    } finally {
      setBenchRunning(false);
    }
  };

  const filteredTweaks = useMemo(() => {
    const q = tweakSearch.trim().toLowerCase();
    return tweaks.filter((t) => {
      if (categoryFilter !== 'all' && t.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        t.name.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.benefitBadge.toLowerCase().includes(q) ||
        (t.technicalDetails?.toLowerCase().includes(q) ?? false) ||
        (t.sourceRef?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [tweaks, categoryFilter, tweakSearch]);

  const enabledTweaksCount = useMemo(
    () => tweaks.filter((t) => t.enabled).length,
    [tweaks]
  );

  const filteredGames = useMemo(() => {
    const q = gameSearch.trim().toLowerCase();
    if (!q) return games;
    return games.filter(
      (g) =>
        g.name.toLowerCase().includes(q) || g.launcher.toLowerCase().includes(q)
    );
  }, [games, gameSearch]);

  const sensCalc = useMemo(() => {
    const src = SENS_GAMES.find((g) => g.id === sourceGameId) ?? SENS_GAMES[0];
    const dpiNum = Math.max(100, Number.parseFloat(mouseDpi) || 800);
    const sensNum = Math.max(
      0.001,
      Number.parseFloat(sourceSens.replace(',', '.')) || 1
    );
    const degPerCount = sensNum * src.yaw;
    const countsPer360 = 360 / degPerCount;
    const inches360 = countsPer360 / dpiNum;
    const cm360 = inches360 * 2.54;
    const edpi = Math.round(dpiNum * sensNum);

    const conversions = SENS_GAMES.map((g) => {
      const converted = degPerCount / g.yaw;
      return {
        ...g,
        value: converted,
        formatted: `${converted.toFixed(g.decimals)}${g.unit ?? ''}`,
      };
    });

    return { cm360, inches360, edpi, countsPer360, conversions };
  }, [sourceGameId, sourceSens, mouseDpi]);

  const handleCopySens = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedGameId(id);
      if (copiedGameTimerRef.current !== null) {
        window.clearTimeout(copiedGameTimerRef.current);
      }
      copiedGameTimerRef.current = window.setTimeout(() => {
        copiedGameTimerRef.current = null;
        setCopiedGameId(null);
      }, 1500);
    } catch {
      onNotify(`Skopiuj wartość ręcznie: ${text}`, 'info');
    }
  };

  const latestBench = benchRuns[0] ?? null;
  const previousBench = benchRuns[1] ?? null;
  const benchDeltaPct =
    latestBench && previousBench && previousBench.totalScore > 0
      ? ((latestBench.totalScore - previousBench.totalScore) / previousBench.totalScore) * 100
      : null;

  const effectiveOverlay = overlayConfig ?? DEFAULT_OVERLAY_CONFIG;

  return (
    <div className="animate-view-enter flex flex-col gap-6 pb-8">
      {/* CLEAN BORDERLESS PAGE HEADER */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-[30px] font-bold leading-tight tracking-tight text-[var(--text-primary)]">
            Gry i FPS
          </h1>
          <p className="mt-1 text-sm text-[var(--text-secondary)]">
            Aktywne optymalizacje: {enabledTweaksCount} z {tweaks.length} · każda zmiana jest w pełni odwracalna.
          </p>
        </div>

        {activeTab === 'tweaks' && (
        <Button
          variant="primary"
          size="md"
          loading={applyingRec}
          onClick={handleApplyRecommended}
        >
          <ListChecks className="h-4 w-4" />
          Zastosuj zalecane
        </Button>
        )}
      </div>

      {/* CLEAN UNDERLINE SUBTABS */}
      <SubTabs
        active={activeTab}
        onChange={(id) => setActiveTab(id as GamingTab)}
        tabs={[
          { id: 'tweaks', label: 'Optymalizacje', count: enabledTweaksCount },
          { id: 'games', label: 'Biblioteka gier', count: games.length || undefined },
          { id: 'autoboost', label: 'Auto-Boost' },
          { id: 'overlay', label: 'Nakładka' },
          { id: 'benchmark', label: 'Benchmark' },
          { id: 'mouse', label: 'Czułość myszy' },
        ]}
      />

      {/* ==================== TAB 1: OPTYMALIZACJE ==================== */}
      {activeTab === 'tweaks' && (
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={tweakSearch}
                onChange={(e) => setTweakSearch(e.target.value)}
                placeholder="Szukaj ustawienia…"
                className="h-10 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] pl-10 pr-4 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <Button
              variant="secondary"
              size="sm"
              loading={applyingNvidia}
              onClick={handleNvidiaProfile}
              title="Ustawia tryb maksymalnej wydajności i niskie opóźnienia NVIDIA"
            >
              Profil NVIDIA Gaming
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {CATEGORY_FILTERS.map((cat) => {
              const active = categoryFilter === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setCategoryFilter(cat.id)}
                  className={cn(
                    'rounded-full border px-3.5 py-1.5 text-sm font-medium transition-colors duration-150',
                    active
                      ? 'border-[rgba(var(--accent-rgb),0.36)] bg-white/[0.09] text-[var(--text-primary)]'
                      : 'border-[var(--border-subtle)] bg-transparent text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                  )}
                >
                  {cat.label}
                </button>
              );
            })}
          </div>

          {loadingTweaks ? (
            <Card className="py-12 text-center text-sm text-[var(--text-muted)]">
              Wczytywanie ustawień systemu…
            </Card>
          ) : filteredTweaks.length === 0 ? (
            <Card className="py-12 text-center text-sm text-[var(--text-muted)]">
              Brak ustawień pasujących do wyszukiwania.
            </Card>
          ) : (
            <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
              {filteredTweaks.map((tweak) => {
                const isBusy = busyTweakId === tweak.id;
                const needsAdmin = tweak.requiresAdmin && !isAdmin;
                const detailsOpen = Boolean(expandedTweakDetails[tweak.id]);

                return (
                  <div
                    key={tweak.id}
                    className="flex flex-col px-6 py-4 transition-colors duration-150 hover:bg-white/[0.015]"
                  >
                    <div className="flex items-center justify-between gap-6">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2.5">
                          <h3 className="text-[15px] font-medium text-[var(--text-primary)]">
                            {tweak.name}
                          </h3>
                          {needsAdmin ? (
                            <Badge tone="warning">Admin</Badge>
                          ) : tweak.requiresReboot ? (
                            <Badge tone="info">Wymaga restartu</Badge>
                          ) : null}
                          <Badge tone={tweak.evidence === 'works' ? 'accent' : 'neutral'}>
                            {EVIDENCE_LABELS[tweak.evidence]}
                          </Badge>
                        </div>
                        <p className="mt-1 text-[13.5px] leading-relaxed text-[var(--text-secondary)]">
                          {tweak.description}
                        </p>
                        {tweak.warning && (
                          <p className="mt-1.5 flex items-center gap-1.5 text-xs text-amber-300/90">
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                            {tweak.warning}
                          </p>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-2.5">
                        {tweak.technicalDetails && (
                          <button
                            type="button"
                            aria-expanded={detailsOpen}
                            aria-label={`Szczegóły techniczne: ${tweak.name}`}
                            title="Szczegóły techniczne (rejestr / usługi)"
                            onClick={() =>
                              setExpandedTweakDetails((prev) => ({
                                ...prev,
                                [tweak.id]: !prev[tweak.id],
                              }))
                            }
                            className={cn(
                              'flex h-8 w-8 items-center justify-center rounded-lg border transition-colors duration-150',
                              detailsOpen
                                ? 'border-[rgba(var(--accent-rgb),0.4)] bg-[rgba(var(--accent-rgb),0.14)] text-[var(--accent-soft)]'
                                : 'border-transparent text-[var(--text-muted)] hover:bg-white/[0.05] hover:text-[var(--text-primary)]'
                            )}
                          >
                            <Info className="h-4 w-4" />
                          </button>
                        )}
                        <Switch
                          checked={tweak.enabled}
                          loading={isBusy}
                          disabled={!tweak.supported}
                          label={tweak.name}
                          onChange={(val) => handleToggleTweak(tweak, val)}
                        />
                      </div>
                    </div>

                    {detailsOpen && tweak.technicalDetails && (
                      <div className="mt-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 px-4 py-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-medium uppercase tracking-wider text-[var(--text-muted)]">
                            Szczegóły techniczne
                          </span>
                          {tweak.sourceRef && (
                            <span className="text-xs font-medium text-[var(--accent-soft)]">
                              Inspiracja: {tweak.sourceRef}
                            </span>
                          )}
                        </div>
                        <p className="mt-1.5 break-words font-mono text-xs leading-relaxed text-[var(--text-secondary)]">
                          {tweak.technicalDetails}
                        </p>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ==================== TAB 2: BIBLIOTEKA GIER (GAMING HUB) ==================== */}
      {activeTab === 'games' && (
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={gameSearch}
                onChange={(e) => setGameSearch(e.target.value)}
                placeholder="Szukaj zainstalowanej gry…"
                className="h-10 w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] pl-10 pr-4 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <Button
              variant="secondary"
              size="md"
              loading={scanningGames}
              onClick={() => scanGames(false)}
            >
              <RefreshCw className="h-4 w-4" />
              Skanuj gry
            </Button>
          </div>

          {scanningGames && games.length === 0 ? (
            <Card className="py-12 text-center text-sm text-[var(--text-muted)]">
              Skanowanie bibliotek Steam, Epic, GOG i Riot…
            </Card>
          ) : filteredGames.length === 0 ? (
            <Card className="flex flex-col items-center justify-center py-14 text-center">
              <Gamepad2 className="h-8 w-8 text-[var(--text-muted)]" />
              <div className="mt-3 text-base font-medium text-[var(--text-primary)]">
                Nie znaleziono gier
              </div>
              <p className="mt-1 text-sm text-[var(--text-muted)]">
                Kliknij „Skanuj gry”, aby wykryć zainstalowane tytuły.
              </p>
            </Card>
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {filteredGames.map((game) => {
                const draft = gameDrafts[game.id] ?? {
                  launchOptions:
                    game.appliedLaunchOptions ?? game.recommendedLaunchOptions ?? '',
                  priority: game.priority,
                  affinity: game.cpuAffinityProfile,
                };
                const busy = gameBusyId === game.id;
                const expanded = Boolean(expandedGameIds[game.id]);

                return (
                  <Card
                    key={game.id}
                    className={cn(
                      'flex flex-col gap-4 p-6 transition-colors duration-150',
                      game.optimized &&
                        'border-[rgba(var(--accent-rgb),0.36)] shadow-[0_0_24px_-12px_rgba(var(--accent-rgb),0.35)]'
                    )}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3
                            className="truncate text-base font-semibold text-[var(--text-primary)]"
                            title={game.installDir}
                          >
                            {game.name}
                          </h3>
                        </div>
                        <div className="mt-1 flex items-center gap-2 text-sm text-[var(--text-muted)]">
                          <span>{LAUNCHER_LABELS[game.launcher]}</span>
                          {game.hasPreset && (
                            <>
                              <span>·</span>
                              <span className="text-[var(--text-secondary)]">Preset FPS</span>
                            </>
                          )}
                        </div>
                      </div>

                      <Badge tone={game.optimized ? 'accent' : 'neutral'}>
                        <span
                          className={cn(
                            'h-1.5 w-1.5 rounded-full',
                            game.optimized ? 'bg-[var(--accent)]' : 'bg-zinc-500'
                          )}
                        />
                        {game.optimized ? 'Zoptymalizowana' : 'Gotowa'}
                      </Badge>
                    </div>

                    {game.presetSummary && (
                      <p className="text-[13.5px] leading-relaxed text-[var(--text-secondary)]">
                        {game.presetSummary}
                      </p>
                    )}

                    {/* Primary Gaming Hub Action Row */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <Button
                        variant="primary"
                        size="md"
                        loading={busy}
                        onClick={() => handleOptimizeAndLaunch(game)}
                        className="flex-1 sm:flex-none"
                      >
                        <Rocket className="h-4 w-4" />
                        {busy && gameBusyStage ? gameBusyStage : 'Optymalizuj i Uruchom'}
                      </Button>

                      <button
                        type="button"
                        onClick={() =>
                          setExpandedGameIds((prev) => ({
                            ...prev,
                            [game.id]: !prev[game.id],
                          }))
                        }
                        className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 text-sm font-medium text-[var(--text-secondary)] transition-colors duration-150 hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                      >
                        <Sliders className="h-4 w-4" />
                        <span>Konfiguracja</span>
                        {expanded ? (
                          <ChevronUp className="h-4 w-4" />
                        ) : (
                          <ChevronDown className="h-4 w-4" />
                        )}
                      </button>
                    </div>

                    {/* Collapsible Configuration Panel */}
                    {expanded && (
                      <div className="flex flex-col gap-3.5 border-t border-[var(--border-subtle)] pt-4">
                        <div className="flex flex-col gap-1.5">
                          <div className="flex items-center justify-between">
                            <span className="text-sm text-[var(--text-muted)]">
                              Opcje uruchamiania
                            </span>
                            {draft.launchOptions.trim() && (
                              <button
                                type="button"
                                onClick={() =>
                                  handleCopyLaunchOptions(game.id, draft.launchOptions)
                                }
                                className="inline-flex items-center gap-1 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                              >
                                {copiedLaunchId === game.id ? (
                                  <>
                                    <Check className="h-3.5 w-3.5 text-[var(--accent-soft)]" />
                                    Skopiowano
                                  </>
                                ) : (
                                  <>
                                    <Copy className="h-3.5 w-3.5" />
                                    Kopiuj
                                  </>
                                )}
                              </button>
                            )}
                          </div>
                          <input
                            type="text"
                            value={draft.launchOptions}
                            onChange={(e) =>
                              setGameDrafts((prev) => ({
                                ...prev,
                                [game.id]: { ...draft, launchOptions: e.target.value },
                              }))
                            }
                            placeholder="-high -novid"
                            className="h-10 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 font-mono text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                          />
                        </div>

                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <label className="flex flex-col gap-1.5">
                            <span className="text-sm text-[var(--text-muted)]">
                              Priorytet CPU
                            </span>
                            <select
                              value={draft.priority}
                              onChange={(e) =>
                                setGameDrafts((prev) => ({
                                  ...prev,
                                  [game.id]: {
                                    ...draft,
                                    priority: e.target.value as ProcessPriorityLevel,
                                  },
                                }))
                              }
                              className="h-10 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                            >
                              {PRIORITY_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </label>

                          <label className="flex flex-col gap-1.5">
                            <span className="text-sm text-[var(--text-muted)]">
                              Rdzenie CPU
                            </span>
                            <select
                              value={draft.affinity}
                              onChange={(e) =>
                                setGameDrafts((prev) => ({
                                  ...prev,
                                  [game.id]: {
                                    ...draft,
                                    affinity: e.target.value as CpuAffinityProfile,
                                  },
                                }))
                              }
                              className="h-10 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                            >
                              {AFFINITY_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>

                        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                          {(game.optimized || game.configBackupExists) && (
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={busy}
                              onClick={() => handleRestoreGame(game)}
                            >
                              <RotateCcw className="h-4 w-4" />
                              Przywróć kopię
                            </Button>
                          )}
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={busy}
                            onClick={() => handleOptimizeGameOnly(game)}
                          >
                            <Zap className="h-4 w-4 text-[var(--text-secondary)]" />
                            Zapisz optymalizację
                          </Button>
                        </div>
                      </div>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ==================== TAB 3: AUTO-BOOST I NAKŁADKA ==================== */}
      {(activeTab === 'autoboost' || activeTab === 'overlay') && (
        <div>
          {/* Auto-Game-Boost */}
          {activeTab === 'autoboost' && (
          <Card className="flex flex-col gap-5 p-6">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-base font-semibold text-[var(--text-primary)]">
                  Auto-Boost podczas gry
                </h2>
                <p className="mt-1 text-sm text-[var(--text-secondary)]">
                  Po wykryciu gry podnosi jej priorytet i, jeśli chcesz, wstrzymuje programy w tle. Po wyjściu z gry wszystko wraca.
                </p>
              </div>
              <Switch
                checked={Boolean(autoBoost?.config.enabled)}
                loading={autoBoostBusy}
                label="Włącz Auto-Boost"
                onChange={(enabled) => patchAutoBoost({ enabled })}
              />
            </div>

            {autoBoost?.activeGameName && (
              <div className="flex items-center justify-between rounded-xl border border-[rgba(var(--accent-rgb),0.3)] bg-[rgba(var(--accent-rgb),0.1)] px-4 py-3 text-sm">
                <span className="font-medium text-[var(--accent-soft)]">
                  Aktywna gra: {autoBoost.activeGameName}
                </span>
                <span className="font-mono-nums text-xs text-[var(--text-secondary)]">
                  Wstrzymane: {autoBoost.suspendedPids.length}
                </span>
              </div>
            )}

            <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <div className="flex items-start gap-3">
                  <Timer className="mt-0.5 h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                  <div>
                    <div className="text-sm font-medium text-[var(--text-primary)]">
                      Zegar jądra 0.5 ms
                    </div>
                    <div className="text-[13.5px] text-[var(--text-muted)]">
                      Pomaga grom z niedokładnym limiterem FPS
                      {autoBoost?.timerResolutionMs != null &&
                        ` (${autoBoost.timerResolutionMs.toFixed(2)} ms)`}
                    </div>
                  </div>
                </div>
                <Switch
                  checked={Boolean(autoBoost?.config.enableKernelTimer)}
                  loading={timerBusy}
                  label="Zegar jądra 0.5ms"
                  onChange={handleKernelTimerToggle}
                />
              </div>

              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <div>
                  <div className="text-sm font-medium text-[var(--text-primary)]">
                    Czyszczenie RAM przy starcie gry
                  </div>
                  <div className="text-[13.5px] text-[var(--text-muted)]">
                    Tylko gdy wolne jest mniej niż 15% pamięci
                  </div>
                </div>
                <Switch
                  checked={Boolean(autoBoost?.config.trimBackgroundRam)}
                  onChange={(trimBackgroundRam) => patchAutoBoost({ trimBackgroundRam })}
                  label="Czyszczenie RAM"
                />
              </div>

              <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                <div>
                  <div className="text-sm font-medium text-[var(--text-primary)]">
                    Wstrzymuj aplikacje w tle
                  </div>
                  <div className="text-[13.5px] text-[var(--text-muted)]">
                    Wznawia procesy automatycznie po wyjściu z gry
                  </div>
                </div>
                <Switch
                  checked={Boolean(autoBoost?.config.suspendBackgroundProcesses)}
                  onChange={(suspendBackgroundProcesses) =>
                    patchAutoBoost({ suspendBackgroundProcesses })
                  }
                  label="Wstrzymuj aplikacje w tle"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5">
                <span className="text-sm text-[var(--text-muted)]">Priorytet gry</span>
                <select
                  value={autoBoost?.config.gamePriority ?? 'high'}
                  onChange={(e) =>
                    patchAutoBoost({
                      gamePriority: e.target.value as ProcessPriorityLevel,
                    })
                  }
                  className="h-10 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                >
                  {PRIORITY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1.5">
                <span className="text-sm text-[var(--text-muted)]">Rdzenie CPU</span>
                <select
                  value={autoBoost?.config.cpuAffinityProfile ?? 'default'}
                  onChange={(e) =>
                    patchAutoBoost({
                      cpuAffinityProfile: e.target.value as CpuAffinityProfile,
                    })
                  }
                  className="h-10 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                >
                  {AFFINITY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="flex flex-col gap-2.5">
              <span className="text-sm text-[var(--text-muted)]">
                Lista aplikacji do wstrzymania
              </span>
              <div className="flex flex-wrap gap-2">
                {(autoBoost?.config.suspendList ?? []).map((exe) => (
                  <span
                    key={exe}
                    className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1 font-mono text-xs text-[var(--text-secondary)]"
                  >
                    {exe}
                    <button
                      type="button"
                      onClick={() => handleRemoveSuspendApp(exe)}
                      className="text-[var(--text-muted)] hover:text-rose-300"
                      aria-label={`Usuń ${exe}`}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </span>
                ))}
              </div>
              <div className="flex items-center gap-2 pt-1">
                <input
                  type="text"
                  value={newSuspendExe}
                  onChange={(e) => setNewSuspendExe(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleAddSuspendApp();
                  }}
                  placeholder="np. chrome.exe, spotify.exe"
                  className="h-10 flex-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 font-mono text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
                <Button variant="secondary" size="md" onClick={handleAddSuspendApp}>
                  <Plus className="h-4 w-4" />
                  Dodaj
                </Button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2">
              <Button
                variant="secondary"
                size="sm"
                loading={autoBoostBusy}
                onClick={handleTestAutoBoost}
              >
                <Play className="h-4 w-4 text-[var(--text-secondary)]" />
                Testuj Auto-Boost
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={autoBoostBusy}
                onClick={handleEmergencyRevert}
              >
                <RotateCcw className="h-4 w-4" />
                Wznów procesy
              </Button>
            </div>
          </Card>
          )}

          {/* Overlay Alt+I & Crosshair Studio */}
          {activeTab === 'overlay' && (
          <Card className="flex flex-col gap-5 p-6">
            <div className="flex items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2">
                  <Crosshair className="h-4 w-4 text-[var(--text-secondary)]" />
                  <h2 className="text-base font-semibold text-[var(--text-primary)]">
                    Nakładka HUD i Celownik
                  </h2>
                </div>
                <p className="mt-1 text-sm text-[var(--text-secondary)]">
                  FPS, czujniki i celownik nad grą. Działa w trybie okna bez ramek; w wyłącznym pełnym ekranie Windows jej nie pokaże.
                </p>
              </div>
              <Switch
                checked={effectiveOverlay.visible}
                label="Pokaż nakładkę"
                onChange={handleToggleOverlayVisible}
              />
            </div>

            <div className="flex flex-col gap-3.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-[var(--text-primary)]">
                  Pasek z danymi
                </span>
                <Switch
                  checked={effectiveOverlay.showHud}
                  label="Pokaż pasek HUD"
                  onChange={(showHud) => patchOverlay({ showHud })}
                />
              </div>

              <div className="flex flex-wrap gap-2">
                {(
                  [
                    ['showFps', 'FPS i 1% low'],
                    ['showGraph', 'Wykres klatek'],
                    ['showCpu', 'CPU'],
                    ['showGpu', 'GPU'],
                    ['showRam', 'RAM'],
                    ['showPing', 'Ping'],
                    ['showClock', 'Zegar'],
                  ] as const
                ).map(([key, label]) => {
                  const active = effectiveOverlay[key];
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => patchOverlay({ [key]: !active })}
                      className={cn(
                        'rounded-full border px-3 py-1 text-xs font-medium transition-colors duration-150',
                        active
                          ? 'border-[rgba(var(--accent-rgb),0.36)] bg-[rgba(var(--accent-rgb),0.15)] text-[var(--accent-soft)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)]'
                      )}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1.5">
                  <span className="text-sm text-[var(--text-muted)]">Pozycja</span>
                  <select
                    value={effectiveOverlay.hudPosition}
                    onChange={(e) =>
                      patchOverlay({ hudPosition: e.target.value as HudPosition })
                    }
                    className="h-10 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  >
                    {HUD_POSITIONS.map((pos) => (
                      <option key={pos.id} value={pos.id}>
                        {pos.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="flex flex-col gap-1.5">
                  <span className="flex justify-between text-sm text-[var(--text-muted)]">
                    <span>Krycie</span>
                    <span className="font-mono-nums text-[var(--text-secondary)]">
                      {Math.round(effectiveOverlay.hudOpacity * 100)}%
                    </span>
                  </span>
                  <input
                    type="range"
                    min={0.35}
                    max={1}
                    step={0.05}
                    value={effectiveOverlay.hudOpacity}
                    onChange={(e) =>
                      patchOverlay({ hudOpacity: Number.parseFloat(e.target.value) })
                    }
                    className="mt-2 w-full accent-[var(--accent)]"
                  />
                </label>
              </div>
            </div>

            <div className="flex flex-col gap-4 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-[var(--text-primary)]">
                  Celownik ekranowy
                </span>
                <Switch
                  checked={effectiveOverlay.crosshair.enabled}
                  label="Włącz celownik"
                  onChange={(enabled) => patchCrosshair({ enabled })}
                />
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-[136px_1fr]">
                <div
                  className="relative flex h-36 items-center justify-center overflow-hidden rounded-xl border border-[var(--border-strong)]"
                  style={{
                    backgroundImage:
                      'radial-gradient(circle at 50% 50%, #1c222e 0%, #0b0d12 75%)',
                  }}
                >
                  <CrosshairGraphic config={effectiveOverlay.crosshair} canvasSize={96} />
                </div>

                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap gap-1.5">
                    {CROSSHAIR_STYLES.map((st) => (
                      <button
                        key={st.id}
                        type="button"
                        onClick={() => patchCrosshair({ style: st.id })}
                        className={cn(
                          'rounded-full border px-3 py-1 text-xs font-medium transition-colors duration-150',
                          effectiveOverlay.crosshair.style === st.id
                            ? 'border-[rgba(var(--accent-rgb),0.4)] bg-[rgba(var(--accent-rgb),0.15)] text-[var(--accent-soft)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
                        )}
                      >
                        {st.label}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-2">
                    {CROSSHAIR_COLORS.map((hex) => (
                      <button
                        key={hex}
                        type="button"
                        onClick={() => patchCrosshair({ color: hex })}
                        aria-label={`Kolor ${hex}`}
                        className={cn(
                          'h-6 w-6 rounded-full border-2 transition-transform duration-150 hover:scale-110',
                          effectiveOverlay.crosshair.color.toLowerCase() ===
                            hex.toLowerCase()
                            ? 'border-white scale-110'
                            : 'border-transparent'
                        )}
                        style={{ backgroundColor: hex }}
                      />
                    ))}
                    <label className="ml-auto flex items-center gap-2 text-sm text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={effectiveOverlay.crosshair.outline}
                        onChange={(e) => patchCrosshair({ outline: e.target.checked })}
                        className="accent-[var(--accent)]"
                      />
                      Obrys
                    </label>
                  </div>

                  <div className="grid grid-cols-3 gap-3">
                    <label className="flex flex-col gap-1">
                      <span className="flex justify-between text-xs text-[var(--text-muted)]">
                        <span>Rozmiar</span>
                        <span className="font-mono-nums">
                          {effectiveOverlay.crosshair.size}
                        </span>
                      </span>
                      <input
                        type="range"
                        min={4}
                        max={24}
                        value={effectiveOverlay.crosshair.size}
                        onChange={(e) =>
                          patchCrosshair({ size: Number.parseInt(e.target.value, 10) })
                        }
                        className="accent-[var(--accent)]"
                      />
                    </label>

                    <label className="flex flex-col gap-1">
                      <span className="flex justify-between text-xs text-[var(--text-muted)]">
                        <span>Grubość</span>
                        <span className="font-mono-nums">
                          {effectiveOverlay.crosshair.thickness}
                        </span>
                      </span>
                      <input
                        type="range"
                        min={1}
                        max={6}
                        value={effectiveOverlay.crosshair.thickness}
                        onChange={(e) =>
                          patchCrosshair({
                            thickness: Number.parseInt(e.target.value, 10),
                          })
                        }
                        className="accent-[var(--accent)]"
                      />
                    </label>

                    <label className="flex flex-col gap-1">
                      <span className="flex justify-between text-xs text-[var(--text-muted)]">
                        <span>Przerwa</span>
                        <span className="font-mono-nums">
                          {effectiveOverlay.crosshair.gap}
                        </span>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={14}
                        value={effectiveOverlay.crosshair.gap}
                        onChange={(e) =>
                          patchCrosshair({ gap: Number.parseInt(e.target.value, 10) })
                        }
                        className="accent-[var(--accent)]"
                      />
                    </label>
                  </div>
                </div>
              </div>
            </div>
          </Card>
          )}
        </div>
      )}

      {/* ==================== TAB 4: BENCHMARK I CZUŁOŚĆ ==================== */}
      {(activeTab === 'benchmark' || activeTab === 'mouse') && (
        <div>
          {/* Quick PC Benchmark */}
          {activeTab === 'benchmark' && (
          <Card className="flex flex-col gap-5 p-6">
            <div className="flex items-start justify-between gap-4">
              <div>
                <div className="flex items-center gap-2">
                  <Gauge className="h-4 w-4 text-[var(--text-secondary)]" />
                  <h2 className="text-base font-semibold text-[var(--text-primary)]">
                    Szybki Benchmark PC
                  </h2>
                </div>
                <p className="mt-1 text-sm text-[var(--text-secondary)]">
                  Szybki test CPU, RAM i WebGL. Wpływ zmian na grę sprawdzisz w zakładce Płynność.
                </p>
              </div>
              <Button
                variant="primary"
                size="md"
                loading={benchRunning}
                onClick={handleRunBenchmark}
              >
                <Activity className="h-4 w-4" />
                {benchRunning ? 'Testowanie…' : 'Start testu'}
              </Button>
            </div>

            <div className="relative overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[#080a0f]">
              <canvas
                ref={benchCanvasRef}
                width={520}
                height={168}
                className="block h-[168px] w-full object-cover"
              />
              {!benchRunning && !latestBench && (
                <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/50 px-4 text-center">
                  <Layers className="h-5 w-5 text-[var(--text-muted)]" />
                  <span className="mt-2 text-sm text-[var(--text-secondary)]">
                    Uruchom krótki test (CPU, RAM, GPU 3D), aby zapisać wynik bazowy
                  </span>
                </div>
              )}
              {benchRunning && (
                <div className="absolute inset-x-4 bottom-3 rounded-xl border border-white/10 bg-black/75 px-4 py-2.5 backdrop-blur-sm">
                  <div className="mb-1.5 flex items-center justify-between text-xs">
                    <span className="font-medium text-[var(--text-primary)]">{benchStage}</span>
                    <span className="font-mono-nums text-[var(--accent-soft)]">
                      {benchProgress}%
                    </span>
                  </div>
                  <ProgressBar value={benchProgress} />
                </div>
              )}
            </div>

            {latestBench && (
              <div className="flex flex-col gap-4">
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[rgba(var(--accent-rgb),0.26)] bg-[rgba(var(--accent-rgb),0.08)] px-5 py-4">
                  <div>
                    <div className="text-sm text-[var(--text-secondary)]">
                      Wynik ogólny
                    </div>
                    <div className="mt-1 flex items-baseline gap-2.5">
                      <span className="font-mono-nums text-3xl font-semibold text-[var(--text-primary)]">
                        {latestBench.totalScore.toLocaleString('pl-PL')}
                      </span>
                      {benchDeltaPct != null && (
                        <Badge tone={benchDeltaPct >= 0 ? 'accent' : 'danger'}>
                          {benchDeltaPct >= 0 ? '+' : ''}
                          {benchDeltaPct.toFixed(1)}%
                        </Badge>
                      )}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="font-mono-nums text-2xl font-semibold text-[var(--accent-soft)]">
                      {latestBench.gpuFps} FPS
                    </div>
                    <div className="text-xs text-[var(--text-muted)]">
                      {latestBench.renderer || 'WebGL 3D'}
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                    <div className="text-xs text-[var(--text-muted)]">CPU</div>
                    <div className="mt-1 font-mono-nums text-lg font-semibold text-[var(--text-primary)]">
                      {latestBench.cpuScore}
                    </div>
                  </div>
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                    <div className="text-xs text-[var(--text-muted)]">RAM</div>
                    <div className="mt-1 font-mono-nums text-lg font-semibold text-[var(--text-primary)]">
                      {latestBench.ramScore}
                    </div>
                  </div>
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                    <div className="text-xs text-[var(--text-muted)]">GPU 3D</div>
                    <div className="mt-1 font-mono-nums text-lg font-semibold text-[var(--text-primary)]">
                      {latestBench.gpuScore}
                    </div>
                  </div>
                </div>

                {previousBench && (
                  <div className="flex items-center justify-between text-sm text-[var(--text-muted)]">
                    <span>Poprzedni pomiar</span>
                    <span className="font-mono-nums text-[var(--text-secondary)]">
                      {previousBench.totalScore.toLocaleString('pl-PL')} pkt ·{' '}
                      {previousBench.gpuFps} FPS
                    </span>
                  </div>
                )}
              </div>
            )}
          </Card>
          )}

          {/* Mouse Sensitivity Calculator */}
          {activeTab === 'mouse' && (
          <Card className="flex flex-col gap-5 p-6">
            <div>
              <div className="flex items-center gap-2">
                <MousePointer2 className="h-4 w-4 text-[var(--text-secondary)]" />
                <h2 className="text-base font-semibold text-[var(--text-primary)]">
                  Kalkulator czułości myszy
                </h2>
              </div>
              <p className="mt-1 text-sm text-[var(--text-secondary)]">
                Dokładne przeliczanie cm/360° i eDPI między najpopularniejszymi grami FPS.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className="flex flex-col gap-1.5">
                <span className="text-sm text-[var(--text-muted)]">Gra źródłowa</span>
                <select
                  value={sourceGameId}
                  onChange={(e) => setSourceGameId(e.target.value)}
                  className="h-10 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                >
                  {SENS_GAMES.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1.5">
                <span className="text-sm text-[var(--text-muted)]">Czułość</span>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={sourceSens}
                  onChange={(e) => setSourceSens(e.target.value)}
                  className="h-10 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 font-mono-nums text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </label>

              <label className="flex flex-col gap-1.5">
                <span className="text-sm text-[var(--text-muted)]">DPI myszy</span>
                <input
                  type="number"
                  step="50"
                  min="100"
                  max="32000"
                  value={mouseDpi}
                  onChange={(e) => setMouseDpi(e.target.value)}
                  className="h-10 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 font-mono-nums text-sm text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </label>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-xl border border-[rgba(var(--accent-rgb),0.26)] bg-[rgba(var(--accent-rgb),0.08)] p-3.5">
                <div className="text-xs text-[var(--text-muted)]">Obrót 360°</div>
                <div className="mt-1 font-mono-nums text-xl font-semibold text-[var(--accent-soft)]">
                  {sensCalc.cm360.toFixed(1)} cm
                </div>
              </div>
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                <div className="text-xs text-[var(--text-muted)]">Cale / 360°</div>
                <div className="mt-1 font-mono-nums text-xl font-semibold text-[var(--text-primary)]">
                  {sensCalc.inches360.toFixed(2)}″
                </div>
              </div>
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                <div className="text-xs text-[var(--text-muted)]">eDPI</div>
                <div className="mt-1 font-mono-nums text-xl font-semibold text-[var(--text-primary)]">
                  {sensCalc.edpi}
                </div>
              </div>
            </div>

            <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
              {sensCalc.conversions.map((item) => {
                const isSource = item.id === sourceGameId;
                const isCopied = copiedGameId === item.id;
                return (
                  <div
                    key={item.id}
                    className={cn(
                      'flex items-center justify-between px-4 py-3 text-sm',
                      isSource && 'bg-[rgba(var(--accent-rgb),0.08)]'
                    )}
                  >
                    <span className="font-medium text-[var(--text-primary)]">
                      {item.name}
                    </span>
                    <div className="flex items-center gap-2.5">
                      <span className="font-mono-nums font-semibold text-[var(--text-primary)]">
                        {item.formatted}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          handleCopySens(item.id, item.value.toFixed(item.decimals))
                        }
                        title="Kopiuj wartość"
                        className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors duration-150 hover:bg-white/[0.06] hover:text-[var(--text-primary)]"
                      >
                        {isCopied ? (
                          <Check className="h-4 w-4 text-[var(--text-secondary)]" />
                        ) : (
                          <Copy className="h-4 w-4" />
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </Card>
          )}
        </div>
      )}
    </div>
  );
}

export default GamingPage;
