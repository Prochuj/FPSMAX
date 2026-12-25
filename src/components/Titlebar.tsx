import React, { memo } from 'react';
import {
  Copy,
  Crosshair,
  Download,
  Minus,
  Search,
  ShieldAlert,
  Square,
  X,
} from 'lucide-react';
import { cn } from '../lib/format';
import { useUpdateState } from '../lib/use-update-state';
import { BrandMark, BrandWordmark } from './BrandMark';

export interface TitlebarProps {
  isAdmin: boolean;
  isMaximized: boolean;
  overlayVisible: boolean;
  overlayHotkey?: string;
  onMinimize: () => void;
  onMaximize: () => void;
  onClose: () => void;
  onRequestAdmin: () => void;
  onToggleOverlay: () => void;
  onOpenPalette?: () => void;
}

export const Titlebar = memo(function Titlebar({
  isAdmin,
  isMaximized,
  overlayVisible,
  overlayHotkey = 'Alt+I',
  onMinimize,
  onMaximize,
  onClose,
  onRequestAdmin,
  onToggleOverlay,
  onOpenPalette,
}: TitlebarProps) {
  const update = useUpdateState();
  return (
    <header className="app-drag flex h-12 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-4">
      {/* Left: Brand + Admin + Command Palette trigger */}
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2.5">
          <BrandMark size={24} />
          <BrandWordmark height={12} />
        </div>

        {isAdmin ? (
          <div className="app-no-drag inline-flex items-center gap-1.5 pl-1 text-xs font-medium text-[var(--text-muted)]">
            <span className="h-2 w-2 rounded-full bg-[var(--accent)]" />
            <span>Admin</span>
          </div>
        ) : (
          <button
            type="button"
            onClick={onRequestAdmin}
            className="app-no-drag inline-flex items-center gap-1.5 h-7 rounded-lg bg-amber-500/10 px-2.5 text-xs font-medium text-amber-300 transition-colors duration-150 hover:bg-amber-500/20 hover:text-amber-200"
            title="Uruchom ponownie z pełnymi uprawnieniami Administratora"
          >
            <ShieldAlert className="h-3.5 w-3.5" />
            <span>Uruchom jako Admin</span>
          </button>
        )}

        {onOpenPalette && (
          <button
            type="button"
            onClick={onOpenPalette}
            title="Otwórz szybkie wyszukiwanie (Ctrl+K)"
            className="app-no-drag ml-2 hidden h-8 items-center gap-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 text-xs text-[var(--text-muted)] transition-colors duration-150 hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] sm:inline-flex"
          >
            <Search className="h-3.5 w-3.5" />
            <span>Szukaj…</span>
            <kbd className="font-mono-nums text-xs text-[var(--text-muted)]">
              Ctrl+K
            </kbd>
          </button>
        )}
      </div>

      {/* Right: Overlay Toggle & Window Controls */}
      <div className="app-no-drag flex items-center gap-1.5">
        {update.status === 'ready' && (
          <button
            type="button"
            onClick={() => void window.fpsmax.installUpdate()}
            title={`Zamknij, zainstaluj wersję ${update.version} i uruchom ponownie`}
            className="mr-1 inline-flex h-8 items-center gap-2 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[#0a0c12] transition-opacity duration-150 hover:opacity-90"
          >
            <Download className="h-4 w-4" />
            <span>Zaktualizuj do {update.version}</span>
          </button>
        )}
        <button
          type="button"
          onClick={onToggleOverlay}
          title={`Nakładka w grach (${overlayHotkey})`}
          className={cn(
            'mr-2 inline-flex h-8 items-center gap-2 rounded-lg border px-3 text-xs font-medium transition-colors duration-150',
            overlayVisible
              ? 'border-[var(--border-strong)] bg-white/[0.07] text-[var(--text-primary)]'
              : 'border-transparent text-[var(--text-secondary)] hover:bg-white/[0.05] hover:text-[var(--text-primary)]'
          )}
        >
          <Crosshair className={cn('h-4 w-4', overlayVisible && 'text-[var(--accent)]')} />
          <span>Nakładka</span>
        </button>

        <button
          type="button"
          onClick={onMinimize}
          aria-label="Minimalizuj"
          className="flex h-8 w-9 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors duration-150 hover:bg-white/[0.06] hover:text-[var(--text-primary)]"
        >
          <Minus className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={onMaximize}
          aria-label={isMaximized ? 'Przywróć okno' : 'Maksymalizuj'}
          className="flex h-8 w-9 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors duration-150 hover:bg-white/[0.06] hover:text-[var(--text-primary)]"
        >
          {isMaximized ? (
            <Copy className="h-3.5 w-3.5" />
          ) : (
            <Square className="h-3.5 w-3.5" />
          )}
        </button>

        <button
          type="button"
          onClick={onClose}
          aria-label="Zamknij"
          className="flex h-8 w-9 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors duration-150 hover:bg-rose-500/85 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </header>
  );
});
