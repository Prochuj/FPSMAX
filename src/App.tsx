import React, { Suspense, lazy } from 'react';

const OverlayView = lazy(() =>
  import('./components/OverlayView').then((m) => ({ default: m.OverlayView }))
);

const MainApp = lazy(() =>
  import('./MainApp').then((m) => ({ default: m.MainApp }))
);

export default function App() {
  const isOverlayMode =
    typeof window !== 'undefined' &&
    window.location.search.includes('mode=overlay');

  if (isOverlayMode) {
    return (
      <Suspense fallback={null}>
        <OverlayView />
      </Suspense>
    );
  }

  return (
    <Suspense
      fallback={
        <div className="h-screen w-screen bg-[var(--bg-base)]" aria-busy="true" />
      }
    >
      <MainApp />
    </Suspense>
  );
}
