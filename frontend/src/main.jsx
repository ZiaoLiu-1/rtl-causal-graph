import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles/theme.css';
import './styles/instrument.css';
import './styles/workbench.css';
import './styles/desks.css';
import { App } from './App.jsx';

let rootInstance = null;
let navigatorFn = null;

export function mountWorkbench(container, { initialView = 'role', startTour = false, onBackHome = null } = {}) {
  if (!container) return;
  if (!rootInstance) {
    rootInstance = createRoot(container);
  }
  rootInstance.render(
    <App
      initialView={initialView}
      startTour={startTour}
      onBackHome={onBackHome}
      registerNavigator={fn => { navigatorFn = fn; }}
    />
  );
}

export function navigateWorkbench(opts) {
  if (typeof navigatorFn === 'function') navigatorFn(opts);
}

// Standalone dev mode support (vite dev on frontend/index.html)
const devRoot = typeof document !== 'undefined' && document.documentElement.dataset.surface !== 'landing'
  ? document.getElementById('root')
  : null;
if (devRoot && !window.__rtlLaunchWorkbench) {
  mountWorkbench(devRoot, {});
}
