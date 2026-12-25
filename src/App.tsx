import React, { Suspense, lazy } from 'react';

const MainApp = lazy(() =>
  import('./MainApp').then((m) => ({ default: m.MainApp }))
);

export default function App() {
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
