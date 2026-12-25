import React, { memo, useRef } from 'react';
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Gamepad2,
  Gauge,
  HardDrive,
  Package,
  Settings,
  Shield,
  Wifi,
} from 'lucide-react';
import { cn } from '../lib/format';
import { useActiveRect } from '../lib/use-active-rect';
import { BrandMark, BrandWordmark } from './BrandMark';

export type NavSectionId =
  | 'dashboard'
  | 'gaming'
  | 'fps'
  | 'storage'
  | 'network'
  | 'system'
  | 'apps'
  | 'safety'
  | 'settings';

export interface SidebarProps {
  active: NavSectionId;
  onSelect: (id: NavSectionId) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  boostActive?: boolean;
  healthScore?: number;
}

interface NavItem {
  id: NavSectionId;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

const NAV_GROUPS: { label?: string; items: NavItem[] }[] = [
  { items: [{ id: 'dashboard', label: 'Pulpit', icon: Gauge }] },
  {
    label: 'Optymalizacja',
    items: [
      { id: 'fps', label: 'Płynność', icon: Activity },
      { id: 'gaming', label: 'Gry i FPS', icon: Gamepad2 },
      { id: 'network', label: 'Internet', icon: Wifi },
      { id: 'system', label: 'System', icon: Cpu },
    ],
  },
  {
    label: 'Porządki',
    items: [
      { id: 'storage', label: 'Dysk', icon: HardDrive },
      { id: 'apps', label: 'Programy', icon: Package },
      { id: 'safety', label: 'Bezpieczeństwo', icon: Shield },
    ],
  },
];

const SETTINGS_ITEM: NavItem = { id: 'settings', label: 'Ustawienia', icon: Settings };

/** Menu order; also drives Ctrl+1..9. */
export const NAV_ORDER: NavSectionId[] = [
  ...NAV_GROUPS.flatMap((g) => g.items.map((i) => i.id)),
  SETTINGS_ITEM.id,
];

export const Sidebar = memo(function Sidebar({
  active,
  onSelect,
  collapsed,
  onToggleCollapse,
}: SidebarProps) {
  const navRef = useRef<HTMLElement>(null);
  const highlight = useActiveRect(navRef, [active, collapsed]);
  const renderItem = (item: NavItem) => {
    const Icon = item.icon;
    const isActive = active === item.id;
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => onSelect(item.id)}
        title={`${item.label} (Ctrl+${NAV_ORDER.indexOf(item.id) + 1})`}
        data-active={isActive}
        aria-current={isActive ? 'page' : undefined}
        className={cn(
          'group flex items-center gap-3 h-9 rounded-lg px-3 text-left transition-colors duration-150 ease-out',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgba(var(--accent-rgb),0.6)]',
          collapsed && 'justify-center px-0',
          isActive
            ? 'text-[var(--text-primary)]'
            : 'text-[var(--text-secondary)] hover:bg-white/[0.07] hover:text-[var(--text-primary)]'
        )}
      >
        <Icon
          className={cn(
            'h-[18px] w-[18px] shrink-0 transition-colors duration-150',
            isActive
              ? 'text-[var(--accent-soft)]'
              : 'text-[var(--text-secondary)] group-hover:text-[var(--text-primary)]'
          )}
        />
        {!collapsed && (
          <span className="truncate text-sm font-medium">{item.label}</span>
        )}
      </button>
    );
  };

  return (
    <aside
      className={cn(
        'glass mb-[var(--dock-space)] ml-3 flex shrink-0 flex-col rounded-2xl py-3 transition-[width] duration-200 ease-out',
        collapsed ? 'w-[68px] px-2.5' : 'w-[224px] px-3'
      )}
    >
      <div className={cn('mb-3 flex items-center', collapsed ? 'justify-center' : 'justify-between pl-2')}>
        {!collapsed && (
          <div className="flex items-center gap-2.5">
            <BrandMark size={28} />
            <BrandWordmark height={13} />
          </div>
        )}
        <button
          type="button"
          onClick={onToggleCollapse}
          aria-label={collapsed ? 'Rozwiń menu' : 'Zwiń menu'}
          title={collapsed ? 'Rozwiń menu' : 'Zwiń menu'}
          className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors duration-150 hover:bg-white/[0.08] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[rgba(var(--accent-rgb),0.6)]"
        >
          {collapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
        </button>
      </div>

      <nav ref={navRef} aria-label="Nawigacja główna" className="relative isolate flex min-h-0 flex-1 flex-col">
        {highlight && (
          <div
            aria-hidden="true"
            className="absolute inset-x-0 top-0 -z-10 overflow-hidden rounded-lg border border-[rgba(var(--accent-rgb),0.4)] bg-gradient-to-r from-[rgba(var(--accent-rgb),0.42)] to-[rgba(var(--accent-rgb),0.08)] transition-transform duration-[260ms] ease-[var(--ease-in-out)]"
            style={{ height: highlight.height, transform: `translateY(${highlight.top}px)` }}
          >
            <span className="absolute -left-1 inset-y-0 w-2.5 -skew-x-[15.6deg] bg-[var(--accent)]" />
          </div>
        )}
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
          {NAV_GROUPS.map((group, idx) => (
            <div key={group.label ?? idx} className="flex flex-col gap-0.5">
              {group.label &&
                (collapsed ? (
                  <div className="mx-3 mb-2 h-px bg-[var(--border-subtle)]" />
                ) : (
                  <div className="px-3 pb-1 text-xs text-[var(--text-muted)]">{group.label}</div>
                ))}
              {group.items.map(renderItem)}
            </div>
          ))}
        </div>
        <div className="mt-3 flex flex-col border-t border-[var(--border-subtle)] pt-3">
          {renderItem(SETTINGS_ITEM)}
        </div>
      </nav>
    </aside>
  );
});
