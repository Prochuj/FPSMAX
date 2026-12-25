import React, { Suspense, lazy } from 'react';

const MainApp = lazy(() =>
  import('./MainApp').then((m) => ({ default: m.MainApp }))
);

export default function App() {
  return (
    <Suspense
      fallback={
        <div className="ambient h-screen w-screen" aria-busy="true" />
      }
    >
      <MainApp />
    </Suspense>
  );
}
