import React, { memo, useId } from 'react';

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
  // Rev counter: 270° of ticks, open at the bottom
  const arc = circumference * 0.75;
  const tick = arc / 45;
  const maskId = useId();
  const ticks = { cx: size / 2, cy: size / 2, r: radius, fill: 'none', strokeWidth } as const;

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
        className="rotate-[135deg] overflow-visible"
      >
        <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width={size} height={size}>
          <circle {...ticks} stroke="#fff" strokeDasharray={`${tick * 0.55} ${tick * 0.45}`} />
        </mask>
        <g mask={`url(#${maskId})`}>
          <circle
            {...ticks}
            stroke="rgba(255,255,255,0.16)"
            strokeDasharray={`${arc} ${circumference}`}
          />
          <circle
            {...ticks}
            className="animate-gauge"
            stroke={strokeColor}
            strokeDasharray={`${arc} ${circumference * 2}`}
            strokeDashoffset={arc * (1 - clamped / 100)}
            style={{ '--arc': arc } as React.CSSProperties}
          />
        </g>
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
        <span className="font-display text-[42px] font-bold text-[var(--text-primary)] leading-none">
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
