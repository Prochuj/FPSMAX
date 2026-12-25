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
          'transition-[border-color,transform] duration-200 ease-[var(--ease-out)] hover:-translate-y-0.5 hover:border-[rgba(var(--accent-rgb),0.55)]',
        onClick && 'cursor-pointer active:scale-[0.995]',
        className
      )}
    >
      {children}
    </div>
  );
}
