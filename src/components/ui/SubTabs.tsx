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

const TAB = 'inline-flex h-9 items-center gap-2 px-4 text-[13px] font-semibold';
/** Horizontal run of the brand mark's 15.6° lean over a 36 px tab. */
const LEAN_PX = 10;

function TabLabel({ tab, lit = false }: { tab: SubTabItem; lit?: boolean }) {
  return (
    <>
      <span>{tab.label}</span>
      {typeof tab.count === 'number' && (
        <span
          className={cn(
            'rounded px-1.5 py-0.5 text-xs font-mono-nums leading-none',
            lit ? 'bg-black/20' : 'bg-white/[0.1]'
          )}
        >
          {tab.count}
        </span>
      )}
    </>
  );
}

export function SubTabs({ tabs, active, onChange, className }: SubTabsProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const r = useActiveRect(listRef, [active, tabs]);
  const layout = 'flex flex-wrap items-center gap-1';

  return (
    <div className={cn('glass w-fit max-w-full rounded-xl p-1', className)}>
      <div ref={listRef} role="tablist" className={cn('relative', layout)}>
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
                TAB,
                'rounded-lg text-[var(--text-secondary)] transition-colors duration-150 ease-out hover:text-[var(--text-primary)]',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgba(var(--accent-rgb),0.6)]'
              )}
            >
              <TabLabel tab={tab} />
            </button>
          );
        })}

        {/* The same row in its lit state, seen only through a slanted window that slides to the active tab */}
        {r && (
          <div
            aria-hidden="true"
            className={cn('lit pointer-events-none absolute inset-0 transition-[clip-path] duration-[260ms] ease-[var(--ease-in-out)]', layout)}
            style={{
              clipPath: `polygon(${[
                [r.left + LEAN_PX, r.top],
                [r.left + r.width, r.top],
                [r.left + r.width - LEAN_PX, r.top + r.height],
                [r.left, r.top + r.height],
              ]
                .map(([x, y]) => `${x}px ${y}px`)
                .join(', ')})`,
            }}
          >
            {tabs.map((tab) => (
              <span key={tab.id} className={TAB}>
                <TabLabel tab={tab} lit />
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
