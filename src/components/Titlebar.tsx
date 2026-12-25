import React, { memo } from 'react';
import { Download, Minus, Plus, Search, ShieldAlert, X } from 'lucide-react';
import { cn } from '../lib/format';
import { useUpdateState } from '../lib/use-update-state';

export interface TitlebarProps {
  isAdmin: boolean;
  isMaximized: boolean;
  onMinimize: () => void;
  onMaximize: () => void;
  onClose: () => void;
  onRequestAdmin: () => void;
  onOpenPalette?: () => void;
}

const CONTROL_DOT =
  'flex h-4 w-4 items-center justify-center rounded-full text-black/70 [&>svg]:opacity-0 group-hover/controls:[&>svg]:opacity-100 group-focus-within/controls:[&>svg]:opacity-100';
const CONTROL_BUTTON =
  'flex h-8 w-8 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgba(var(--accent-rgb),0.6)]';

export const Titlebar = memo(function Titlebar({
  isAdmin,
  isMaximized,
  onMinimize,
  onMaximize,
  onClose,
  onRequestAdmin,
  onOpenPalette,
}: TitlebarProps) {
  const update = useUpdateState();
  return (
    <header className="app-drag grid h-16 shrink-0 grid-cols-[1fr_minmax(0,480px)_1fr] items-center gap-4 px-5">
      <div className="flex items-center">
        {!isAdmin && (
          <button
            type="button"
            onClick={onRequestAdmin}
            className="app-no-drag inline-flex h-9 items-center gap-2 rounded-full bg-amber-500/15 px-4 text-[13px] font-medium text-amber-200 transition-colors duration-150 hover:bg-amber-500/25"
            title="Uruchom ponownie z pełnymi uprawnieniami Administratora"
          >
            <ShieldAlert className="h-4 w-4" />
            <span>Uruchom jako Admin</span>
          </button>
        )}
      </div>

      <button
        type="button"
        onClick={onOpenPalette}
        title="Otwórz szybkie wyszukiwanie (Ctrl+K)"
        className="app-no-drag flex h-10 w-full items-center gap-3 rounded-full border border-[var(--border-strong)] bg-black/25 px-4 text-sm text-[var(--text-secondary)] transition-colors duration-150 hover:bg-black/35 hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgba(var(--accent-rgb),0.6)]"
      >
        <Search className="h-4 w-4 shrink-0" />
        <span className="flex-1 truncate text-left">Szukaj funkcji, optymalizacji lub motywu</span>
        <kbd className="font-sans text-xs text-[var(--text-muted)]">Ctrl+K</kbd>
      </button>

      <div className="flex items-center justify-end gap-3">
        {update.status === 'ready' && (
          <button
            type="button"
            onClick={() => void window.fpsmax.installUpdate()}
            title={`Zamknij, zainstaluj wersję ${update.version} i uruchom ponownie`}
            className="app-no-drag lit inline-flex h-9 items-center gap-2 whitespace-nowrap rounded-full px-4 text-[13px] font-semibold transition-[filter] duration-150 hover:brightness-110"
          >
            <Download className="h-4 w-4" />
            <span>Zaktualizuj do {update.version}</span>
          </button>
        )}
        <div className="app-no-drag group/controls -mr-2 flex items-center">
          <button type="button" onClick={onMinimize} aria-label="Minimalizuj" title="Minimalizuj" className={CONTROL_BUTTON}>
            <span className={cn(CONTROL_DOT, 'bg-[#fdbc40]')}>
              <Minus className="h-3 w-3" strokeWidth={3} />
            </span>
          </button>
          <button
            type="button"
            onClick={onMaximize}
            aria-label={isMaximized ? 'Przywróć okno' : 'Maksymalizuj'}
            title={isMaximized ? 'Przywróć okno' : 'Maksymalizuj'}
            className={CONTROL_BUTTON}
          >
            <span className={cn(CONTROL_DOT, 'bg-[#4ade80]')}>
              {isMaximized ? <Minus className="h-3 w-3 rotate-45" strokeWidth={3} /> : <Plus className="h-3 w-3" strokeWidth={3} />}
            </span>
          </button>
          <button type="button" onClick={onClose} aria-label="Zamknij" title="Zamknij" className={CONTROL_BUTTON}>
            <span className={cn(CONTROL_DOT, 'bg-[#ff6159]')}>
              <X className="h-3 w-3" strokeWidth={3} />
            </span>
          </button>
        </div>
      </div>
    </header>
  );
});
