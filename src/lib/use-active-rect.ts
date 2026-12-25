import { useLayoutEffect, useState, type RefObject } from 'react';

export interface ActiveRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Where the `data-active="true"` element sits inside `container`, so one highlight can slide between items. */
export function useActiveRect(
  container: RefObject<HTMLElement>,
  deps: readonly unknown[]
): ActiveRect | null {
  const [rect, setRect] = useState<ActiveRect | null>(null);

  useLayoutEffect(() => {
    const root = container.current;
    if (!root) return;
    const measure = () => {
      const el = root.querySelector('[data-active="true"]');
      if (!el) return setRect(null);
      const a = root.getBoundingClientRect();
      const b = el.getBoundingClientRect();
      setRect({ left: b.left - a.left, top: b.top - a.top, width: b.width, height: b.height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    // Capture: scroll events of the inner list do not bubble
    root.addEventListener('scroll', measure, true);
    return () => {
      observer.disconnect();
      root.removeEventListener('scroll', measure, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return rect;
}
