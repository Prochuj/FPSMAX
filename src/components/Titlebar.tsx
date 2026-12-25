import React, { memo } from 'react';
import { Download, Search, ShieldAlert } from 'lucide-react';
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

const CONTROL =
  'group/control flex h-8 w-10 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgba(var(--accent-rgb),0.6)]';
const CONTROL_ACCENT = 'hover:bg-[rgba(var(--accent-rgb),0.28)] hover:text-[var(--text-primary)]';
const GLYPH_PART = 'transition-transform duration-200 ease-[var(--ease-out)]';

/** Window glyphs drawn like parts of a crosshair, on a 16x16 grid. */
function Glyph({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      className={cn('h-4 w-4 overflow-visible', className)}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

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
        className="app-no-drag flex h-10 w-full items-center gap-3 rounded-xl border border-[var(--border-strong)] bg-black/25 px-4 text-sm text-[var(--text-secondary)] transition-colors duration-150 hover:bg-black/35 hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgba(var(--accent-rgb),0.6)]"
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
            className="app-no-drag cta mr-2 rounded-lg inline-flex h-9 items-center gap-2 whitespace-nowrap px-4 text-[13px] font-semibold"
          >
            <Download className="h-4 w-4" />
            <span>Zaktualizuj do {update.version}</span>
          </button>
        )}
        <div className="app-no-drag flex items-center gap-0.5 rounded-xl border border-[var(--border-subtle)] bg-white/[0.06] p-[3px]">
          <button type="button" onClick={onMinimize} aria-label="Minimalizuj" title="Minimalizuj" className={cn(CONTROL, CONTROL_ACCENT)}>
            <Glyph>
              <path d="M4.5 4.5L8 8L11.5 4.5" className={cn(GLYPH_PART, 'group-hover/control:translate-y-[1.5px]')} />
              <path d="M3.5 12.5H12.5" />
            </Glyph>
          </button>
          <button
            type="button"
            onClick={onMaximize}
            aria-label={isMaximized ? 'Przywróć okno' : 'Maksymalizuj'}
            title={isMaximized ? 'Przywróć okno' : 'Maksymalizuj'}
            className={cn(CONTROL, CONTROL_ACCENT)}
          >
            {isMaximized ? (
              <Glyph>
                <path d="M9.5 2.5V6.5H13.5" className={cn(GLYPH_PART, 'group-hover/control:-translate-x-px group-hover/control:translate-y-px')} />
                <path d="M6.5 13.5V9.5H2.5" className={cn(GLYPH_PART, 'group-hover/control:-translate-y-px group-hover/control:translate-x-px')} />
              </Glyph>
            ) : (
              <Glyph>
                <path d="M9 3H11.5A1.5 1.5 0 0 1 13 4.5V7" className={cn(GLYPH_PART, 'group-hover/control:-translate-y-px group-hover/control:translate-x-px')} />
                <path d="M7 13H4.5A1.5 1.5 0 0 1 3 11.5V9" className={cn(GLYPH_PART, 'group-hover/control:-translate-x-px group-hover/control:translate-y-px')} />
                <circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none" />
              </Glyph>
            )}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Zamknij"
            title="Zamknij"
            className={cn(CONTROL, 'hover:bg-rose-500/80 hover:text-white')}
          >
            <Glyph className={cn(GLYPH_PART, 'group-hover/control:rotate-90')}>
              <path d="M3.5 3.5L6.3 6.3M9.7 9.7L12.5 12.5M12.5 3.5L9.7 6.3M6.3 9.7L3.5 12.5" />
              <circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none" />
            </Glyph>
          </button>
        </div>
      </div>
    </header>
  );
});
