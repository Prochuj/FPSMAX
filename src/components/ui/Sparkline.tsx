import React, { memo, useId, useMemo } from 'react';
import { cn } from '../../lib/format';

export interface SparklineProps {
  data: number[];
  height?: number;
  color?: string;
  className?: string;
}

const WIDTH = 160;
const PAD_Y = 3;

export const Sparkline = memo(function Sparkline({
  data,
  height = 36,
  color = 'var(--accent)',
  className,
}: SparklineProps) {
  const gradientId = useId();

  const { linePath, areaPath } = useMemo(() => {
    const pointsData =
      data.length >= 2 ? data : [0, ...(data.length === 1 ? data : [0])];

    let min = pointsData[0];
    let max = pointsData[0];
    for (let i = 1; i < pointsData.length; i += 1) {
      const v = pointsData[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const range = max - min || 1;
    const denom = pointsData.length - 1;
    const innerH = height - PAD_Y * 2;

    const parts = new Array<string>(pointsData.length);
    for (let i = 0; i < pointsData.length; i += 1) {
      const x = (i / denom) * WIDTH;
      const y = height - PAD_Y - ((pointsData[i] - min) / range) * innerH;
      parts[i] = `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`;
    }

    const line = parts.join(' ');
    return {
      linePath: line,
      areaPath: `${line} L ${WIDTH} ${height} L 0 ${height} Z`,
    };
  }, [data, height]);

  return (
    <svg
      viewBox={`0 0 ${WIDTH} ${height}`}
      preserveAspectRatio="none"
      className={cn('w-full overflow-visible', className)}
      style={{ height }}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.12" />
          <stop offset="100%" stopColor={color} stopOpacity="0.0" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradientId})`} />
      <path
        d={linePath}
        fill="none"
        stroke={color}
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
});
