import React, { memo } from 'react';
import type { CrosshairConfig } from '../shared/types';

export const CrosshairGraphic = memo(function CrosshairGraphic({
  config,
  canvasSize = 84,
}: {
  config: CrosshairConfig;
  canvasSize?: number;
}) {
  const c = canvasSize / 2;
  const s = Math.max(2, config.size);
  const t = Math.max(1, config.thickness);
  const g = Math.max(0, config.gap);
  const outlineStroke = config.outline ? 'rgba(0,0,0,0.9)' : 'none';
  const outlineWidth = t + 2;

  return (
    <svg
      width={canvasSize}
      height={canvasSize}
      viewBox={`0 0 ${canvasSize} ${canvasSize}`}
      style={{ opacity: config.opacity }}
      aria-hidden="true"
    >
      {config.style === 'cross' && (
        <>
          {config.outline && (
            <g stroke={outlineStroke} strokeWidth={outlineWidth} strokeLinecap="square">
              <line x1={c} y1={c - g - s} x2={c} y2={c - g} />
              <line x1={c} y1={c + g} x2={c} y2={c + g + s} />
              <line x1={c - g - s} y1={c} x2={c - g} y2={c} />
              <line x1={c + g} y1={c} x2={c + g + s} y2={c} />
            </g>
          )}
          <g stroke={config.color} strokeWidth={t} strokeLinecap="square">
            <line x1={c} y1={c - g - s} x2={c} y2={c - g} />
            <line x1={c} y1={c + g} x2={c} y2={c + g + s} />
            <line x1={c - g - s} y1={c} x2={c - g} y2={c} />
            <line x1={c + g} y1={c} x2={c + g + s} y2={c} />
          </g>
        </>
      )}

      {config.style === 't-shape' && (
        <>
          {config.outline && (
            <g stroke={outlineStroke} strokeWidth={outlineWidth} strokeLinecap="square">
              <line x1={c} y1={c + g} x2={c} y2={c + g + s} />
              <line x1={c - g - s} y1={c} x2={c - g} y2={c} />
              <line x1={c + g} y1={c} x2={c + g + s} y2={c} />
            </g>
          )}
          <g stroke={config.color} strokeWidth={t} strokeLinecap="square">
            <line x1={c} y1={c + g} x2={c} y2={c + g + s} />
            <line x1={c - g - s} y1={c} x2={c - g} y2={c} />
            <line x1={c + g} y1={c} x2={c + g + s} y2={c} />
          </g>
        </>
      )}

      {config.style === 'dot' && (
        <>
          {config.outline && (
            <circle cx={c} cy={c} r={Math.max(2, t + 1)} fill="rgba(0,0,0,0.9)" />
          )}
          <circle cx={c} cy={c} r={Math.max(1.5, t)} fill={config.color} />
        </>
      )}

      {config.style === 'circle' && (
        <>
          {config.outline && (
            <circle
              cx={c}
              cy={c}
              r={g + s * 0.6}
              fill="none"
              stroke={outlineStroke}
              strokeWidth={outlineWidth}
            />
          )}
          <circle
            cx={c}
            cy={c}
            r={g + s * 0.6}
            fill="none"
            stroke={config.color}
            strokeWidth={t}
          />
          <circle cx={c} cy={c} r={Math.max(1.2, t * 0.7)} fill={config.color} />
        </>
      )}

      {config.style === 'chevron' && (
        <>
          {config.outline && (
            <polyline
              points={`${c - s},${c + s * 0.65} ${c},${c - s * 0.35} ${c + s},${c + s * 0.65}`}
              fill="none"
              stroke={outlineStroke}
              strokeWidth={outlineWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
          <polyline
            points={`${c - s},${c + s * 0.65} ${c},${c - s * 0.35} ${c + s},${c + s * 0.65}`}
            fill="none"
            stroke={config.color}
            strokeWidth={t}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}
    </svg>
  );
});
