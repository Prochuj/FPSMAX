import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { bridge } from './lib/bridge';
import './index.css';

// Outside the app (a plain browser) the pages show their empty states
if ('__TAURI_INTERNALS__' in window) window.fpsmax = bridge;

const rootEl = document.getElementById('root');
if (rootEl) {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}
