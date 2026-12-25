import React, { useRef } from 'react';
import { cn } from '../../lib/format';
import { useActiveRect } from '../../lib/use-active-rect';

export interface SubTabItem {
  id: string;
  label: string;
  count?: number;
}

export interface SubTabsProps {
  tabs: SubTabItem[];
  active: string;
  onChange: (id: string) => void;
  className?: string;
}

export function SubTabs({ tabs, active, onChange, className }: SubTabsProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const highlight = useActiveRect(listRef, [active, tabs]);

  return (
    <div className={cn('glass w-fit max-w-full rounded-[14px] p-1', className)}>
      <div ref={listRef} role="tablist" className="relative isolate flex flex-wrap items-center gap-1">
        {highlight && (
          <div
            aria-hidden="true"
            className="glass-active absolute left-0 top-0 -z-10 rounded-[10px] transition-[transform,width] duration-[260ms] ease-[var(--ease-in-out)]"
            style={{
              width: highlight.width,
              height: highlight.height,
              transform: `translate(${highlight.left}px, ${highlight.top}px)`,
            }}
          />
        )}
        {tabs.map((tab) => {
          const isActive = tab.id === active;
          return (
            <button
              key={tab.id}
              role="tab"
              type="button"
              aria-selected={isActive}
              data-active={isActive}
              onClick={() => onChange(tab.id)}
              className={cn(
                'inline-flex h-9 items-center gap-2 rounded-[10px] px-4 text-[13px] font-semibold transition-colors duration-200 ease-out',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgba(var(--accent-rgb),0.6)]',
                isActive
                  ? 'text-[var(--text-primary)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              )}
            >
              <span>{tab.label}</span>
              {typeof tab.count === 'number' && (
                <span className="rounded-full bg-white/[0.14] px-2 py-0.5 text-xs font-mono-nums leading-none">
                  {tab.count}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
