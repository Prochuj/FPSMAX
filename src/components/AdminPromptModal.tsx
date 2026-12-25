import React, { useEffect, useState } from 'react';
import { ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { Button } from './ui';

export interface AdminPromptModalProps {
  open: boolean;
  featureName: string | null;
  onConfirm: () => Promise<void> | void;
  onClose: () => void;
}

export function AdminPromptModal({
  open,
  featureName,
  onConfirm,
  onClose,
}: AdminPromptModalProps) {
  const [launching, setLaunching] = useState(false);

  useEffect(() => {
    if (!open) {
      setLaunching(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const handleProceed = async () => {
    setLaunching(true);
    try {
      await onConfirm();
    } finally {
      setLaunching(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-modal-title"
    >
      <div
        className="animate-modal-enter w-full max-w-md rounded-2xl glass-strong p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3.5">
            <div className="mt-0.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-300">
              <ShieldAlert className="h-5 w-5" />
            </div>
            <div>
              <h3
                id="admin-modal-title"
                className="text-base font-semibold text-[var(--text-primary)]"
              >
                Ta funkcja wymaga uprawnień Administratora Windows
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
                {featureName
                  ? `Aby zastosować „${featureName}”, system Windows wymaga jednorazowego podniesienia uprawnień (UAC).`
                  : 'Zmiana ustawień systemowych, sieciowych i planu zasilania wymaga uruchomienia aplikacji jako Administrator.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Zamknij"
            className="rounded-lg p-1.5 text-[var(--text-muted)] transition-colors duration-150 hover:bg-white/[0.06] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 flex items-center gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 py-3 text-sm text-[var(--text-secondary)]">
          <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--accent-soft)]" />
          <span>Wszystkie zmiany tworzą kopię zapasową i są w 100% odwracalne.</span>
        </div>

        <div className="mt-6 flex items-center justify-end gap-2.5">
          <Button variant="ghost" size="md" onClick={onClose}>
            Później
          </Button>
          <Button
            variant="primary"
            size="md"
            loading={launching}
            onClick={handleProceed}
          >
            Uruchom ponownie jako Administrator
          </Button>
        </div>
      </div>
    </div>
  );
}
