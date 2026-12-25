import React from 'react';
import { Loader2 } from 'lucide-react';
import { cn } from '../../lib/format';

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  loading?: boolean;
  label?: string;
}

export function Switch({
  checked,
  onChange,
  disabled = false,
  loading = false,
  label,
}: SwitchProps) {
  const isDisabled = disabled || loading;

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={isDisabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border p-0.5',
        'transition-colors duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgba(var(--accent-rgb),0.6)]',
        'disabled:opacity-45 disabled:cursor-not-allowed',
        checked
          ? 'bg-[var(--accent)] border-transparent'
          : 'bg-white/[0.1] border-transparent hover:bg-white/[0.14]'
      )}
    >
      <span
        className={cn(
          'pointer-events-none flex h-4 w-4 items-center justify-center rounded-full shadow-sm',
          'transition-transform duration-200 ease-[var(--ease-out)]',
          checked
            ? 'translate-x-5 bg-[var(--accent-fg)]'
            : 'translate-x-0.5 bg-[var(--text-secondary)]'
        )}
      >
        {loading && (
          <Loader2
            className={cn(
              'h-2.5 w-2.5 animate-spin',
              checked ? 'text-[var(--accent)]' : 'text-zinc-900'
            )}
          />
        )}
      </span>
    </button>
  );
}
