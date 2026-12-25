import React from 'react';
import { cn } from '../../lib/format';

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
  return (
    <div
      role="tablist"
      className={cn(
        'inline-flex w-fit max-w-full flex-wrap items-center gap-2',
        className
      )}
    >
      {tabs.map((tab) => {
        const isActive = tab.id === active;
        return (
          <button
            key={tab.id}
            role="tab"
            type="button"
            aria-selected={isActive}
            onClick={() => onChange(tab.id)}
            className={cn(
              'relative inline-flex h-9 items-center gap-2 rounded-full border px-4 text-[13px] font-medium transition-colors duration-150 ease-out',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgba(var(--accent-rgb),0.6)]',
              isActive
                ? 'lit border-transparent'
                : 'border-[var(--border-subtle)] bg-white/[0.07] text-[var(--text-primary)] hover:bg-white/[0.13]'
            )}
          >
            <span>{tab.label}</span>
            {typeof tab.count === 'number' && (
              <span
                className={cn(
                  'rounded-full px-2 py-0.5 text-xs font-mono-nums leading-none',
                  isActive
                    ? 'bg-black/15 text-[var(--accent-fg)]'
                    : 'bg-white/[0.1] text-[var(--text-secondary)]'
                )}
              >
                {tab.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
