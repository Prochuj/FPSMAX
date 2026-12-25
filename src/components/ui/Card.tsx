import React from 'react';
import { cn } from '../../lib/format';

export interface CardProps {
  children: React.ReactNode;
  className?: string;
  hover?: boolean;
  onClick?: () => void;
}

export function Card({ children, className, hover = false, onClick }: CardProps) {
  return (
    <div
      onClick={onClick}
      className={cn(
        'fpsmax-card glass rounded-2xl p-6',
        hover &&
          'transition-[border-color,background-color,transform] duration-200 ease-out hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]',
        onClick && 'cursor-pointer active:scale-[0.995]',
        className
      )}
    >
      {children}
    </div>
  );
}
