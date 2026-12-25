import React, { memo } from 'react';

export interface RingGaugeProps {
  value: number;
  size?: number;
  strokeWidth?: number;
  label?: string;
  sublabel?: string;
}

export const RingGauge = memo(function RingGauge({
  value,
  size = 136,
  strokeWidth = 9,
  label,
  sublabel,
}: RingGaugeProps) {
  const clamped = Math.max(0, Math.min(100, Math.round(value)));
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (clamped / 100) * circumference;

  const strokeColor =
    clamped >= 75
      ? 'var(--accent)'
      : clamped >= 50
        ? '#f59e0b'
        : '#f43f5e';

  return (
    <div
      className="relative inline-flex items-center justify-center shrink-0"
      style={{ width: size, height: size }}
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className="-rotate-90"
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="rgba(255,255,255,0.08)"
          strokeWidth={strokeWidth}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={strokeColor}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          style={{
            transition:
              'stroke-dashoffset 220ms cubic-bezier(0.22, 1, 0.36, 1), stroke 200ms ease-out',
          }}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
        <span className="font-mono-nums text-[34px] font-medium tracking-[-0.03em] text-[var(--text-primary)] leading-none">
          {label ?? clamped}
        </span>
        {sublabel && (
          <span className="mt-1.5 text-xs font-medium text-[var(--text-muted)]">
            {sublabel}
          </span>
        )}
      </div>
    </div>
  );
});
