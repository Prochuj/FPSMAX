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
        'inline-flex w-fit max-w-full flex-wrap items-center gap-0.5 rounded-xl border border-[var(--border-subtle)] bg-white/[0.035] p-1',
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
              'relative inline-flex h-8 items-center gap-2 rounded-lg px-3.5 text-[13px] font-medium transition-colors duration-150 ease-out',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgba(var(--accent-rgb),0.6)]',
              isActive
                ? 'bg-white/[0.09] text-[var(--text-primary)]'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            )}
          >
            <span>{tab.label}</span>
            {typeof tab.count === 'number' && (
              <span
                className={cn(
                  'rounded-full px-2 py-0.5 text-xs font-mono-nums leading-none',
                  isActive
                    ? 'bg-[rgba(var(--accent-rgb),0.18)] text-[var(--accent-soft)]'
                    : 'bg-white/[0.06] text-[var(--text-muted)]'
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
