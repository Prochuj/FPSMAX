import React, { memo } from 'react';
import { cn } from '../../lib/format';

export interface ProgressBarProps {
  value: number;
  max?: number;
  tone?: 'accent' | 'warning' | 'danger';
  className?: string;
}

const TONE_FILL: Record<NonNullable<ProgressBarProps['tone']>, string> = {
  accent: 'bg-[var(--accent)]',
  warning: 'bg-amber-400',
  danger: 'bg-rose-500',
};

export const ProgressBar = memo(function ProgressBar({
  value,
  max = 100,
  tone = 'accent',
  className,
}: ProgressBarProps) {
  const safeMax = max <= 0 ? 100 : max;
  const pct = Math.max(0, Math.min(100, (value / safeMax) * 100));

  return (
    <div
      className={cn(
        'h-1.5 w-full overflow-hidden rounded-full bg-white/[0.14]',
        className
      )}
    >
      <div
        className={cn(
          'h-full w-full origin-left rounded-full transition-transform duration-500 ease-[var(--ease-out)]',
          TONE_FILL[tone]
        )}
        style={{ transform: `scaleX(${pct / 100})` }}
      />
    </div>
  );
});
