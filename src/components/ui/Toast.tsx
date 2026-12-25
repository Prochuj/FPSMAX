import React, { memo } from 'react';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { cn } from '../../lib/format';

export type ToastTone = 'success' | 'warning' | 'error' | 'info';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastItem {
  id: string;
  message: string;
  tone: ToastTone;
  action?: ToastAction;
}

export interface ToastContainerProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

const TONE_META: Record<
  ToastTone,
  { icon: React.ComponentType<{ className?: string }>; classes: string }
> = {
  success: {
    icon: CheckCircle2,
    classes: 'text-[var(--accent)]',
  },
  warning: {
    icon: AlertTriangle,
    classes: 'text-amber-300',
  },
  error: {
    icon: XCircle,
    classes: 'text-rose-300',
  },
  info: {
    icon: Info,
    classes: 'text-[var(--text-secondary)]',
  },
};

export const ToastContainer = memo(function ToastContainer({ toasts, onDismiss }: ToastContainerProps) {
  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed bottom-[var(--dock-space)] right-5 z-50 flex w-full max-w-md flex-col gap-2.5"
    >
      {toasts.map((toast) => {
        const meta = TONE_META[toast.tone];
        const Icon = meta.icon;
        return (
          <div
            key={toast.id}
            className={cn(
              'animate-toast-enter pointer-events-auto flex items-center gap-3 glass-strong rounded-xl px-4 py-3',
              meta.classes
            )}
          >
            <Icon className="h-4 w-4 shrink-0" />
            <p className="flex-1 text-sm leading-snug text-[var(--text-primary)]">
              {toast.message}
            </p>
            {toast.action && (
              <button
                type="button"
                onClick={() => {
                  toast.action?.onClick();
                  onDismiss(toast.id);
                }}
                className="shrink-0 rounded-lg bg-white/[0.08] px-3 py-1 text-xs font-medium text-[var(--text-primary)] transition-colors duration-150 hover:bg-white/[0.14]"
              >
                {toast.action.label}
              </button>
            )}
            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              aria-label="Zamknij powiadomienie"
              className="rounded-lg p-1 text-[var(--text-muted)] transition-colors duration-150 hover:bg-white/[0.06] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        );
      })}
    </div>
  );
});
