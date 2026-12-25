import React from 'react';
import { cn } from '../../lib/format';

export interface BadgeProps {
  children: React.ReactNode;
  tone?: 'accent' | 'neutral' | 'warning' | 'danger' | 'info';
  className?: string;
}

const TONE_CLASSES: Record<NonNullable<BadgeProps['tone']>, string> = {
  accent:
    'bg-[rgba(var(--accent-rgb),0.12)] text-[var(--accent-soft)] border-[rgba(var(--accent-rgb),0.24)]',
  neutral: 'bg-white/[0.05] text-[var(--text-secondary)] border-[var(--border-subtle)]',
  warning: 'bg-amber-500/10 text-amber-300 border-amber-500/25',
  danger: 'bg-rose-500/10 text-rose-300 border-rose-500/25',
  info: 'bg-white/[0.05] text-[var(--text-primary)] border-[var(--border-strong)]',
};

export function Badge({ children, tone = 'neutral', className }: BadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-medium leading-snug',
        TONE_CLASSES[tone],
        className
      )}
    >
      {children}
    </span>
  );
}
