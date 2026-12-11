/* Zero-reload bridge between the Hero Landing Page and the React + Relate WASM Workbench.
   Loads zero React/WASM bytes during initial landing render; dynamically imports ./app-bundle/workbench.js on intent. */

let mounted = false;
let wbModule = null;
let wbStyleEl = null;
let rootEl = null;
let savedTheme = null;

const LANDING_SELECTORS = '.nav, #top, .closing, .actionbar, .nav__sheet, [data-landing-only]';
const detachedLandingNodes = [];

function setLandingDomHidden(hidden) {
  if (hidden) {
    // E2.1: Physically detach landing DOM (including illustrative Hero mock cards) while workspace is mounted
    // so full-document DOM scans on DV Desk never encounter hidden Hero artwork, while Home re-attaches cleanly.
    const nodes = Array.from(document.querySelectorAll(LANDING_SELECTORS));
    const topNodes = nodes.filter(el => !nodes.some(other => other !== el && other.contains(el)));
    for (const el of topNodes) {
      if (!el.parentNode) continue;
      const placeholder = document.createComment('rtl-landing-detached');
      el.parentNode.insertBefore(placeholder, el);
      el.remove();
      detachedLandingNodes.push({ el, placeholder });
    }
  } else {
    while (detachedLandingNodes.length) {
      const { el, placeholder } = detachedLandingNodes.pop();
      el.hidden = false;
      el.style.removeProperty('display');
      if (placeholder.parentNode) {
        placeholder.parentNode.insertBefore(el, placeholder);
        placeholder.remove();
      }
    }
    document.querySelectorAll(LANDING_SELECTORS).forEach(el => {
      el.hidden = false;
      el.style.removeProperty('display');
    });
  }
}

function setLandingSheetsDisabled(disabled) {
  document.querySelectorAll('[data-landing-css]').forEach(el => {
    if (el.id === 'surface-switch-rules') return;
    el.disabled = disabled;
    if (el.sheet) el.sheet.disabled = disabled;
  });
  // Also disable dynamically injected moment CSS (e.g. pinned-chapters/moment.css) when in workspace
  document.querySelectorAll('link[rel="stylesheet"]').forEach(link => {
    const href = link.getAttribute('href') || '';
    if (href.includes('assets/moments/') || href.includes('assets/')) {
      link.disabled = disabled;
      if (link.sheet) link.sheet.disabled = disabled;
    }
  });
}

function ensureWorkbenchStyle() {
  if (!wbStyleEl) {
    wbStyleEl = document.querySelector('link[data-workbench-css="1"]');
  }
  if (!wbStyleEl) {
    wbStyleEl = document.createElement('link');
    wbStyleEl.rel = 'stylesheet';
    wbStyleEl.href = new URL('./app-bundle/workbench.css', document.baseURI).href;
    wbStyleEl.dataset.workbenchCss = '1';
    document.head.appendChild(wbStyleEl);
  }
  wbStyleEl.disabled = false;
  if (wbStyleEl.sheet) wbStyleEl.sheet.disabled = false;
}

function normalizeTargetView(target) {
  if (target === 'role') return 'role';
  if (target === 'dv') return 'dv';
  if (target === 'rtl-desk') return 'rtl-desk';
  if (target === 'tour') return 'overview';
  if (target === 'triage') return 'overview';
  if (['overview', 'rtl', 'graph', 'debug'].includes(target)) return target;
  return 'role';
}

function hasWorkspaceDeepLink(params) {
  return (
    params.get('app') === '1'
    || params.has('role')
    || params.has('view')
    || params.has('obs')
    || params.has('obsId')
    || params.has('handoff')
    || params.has('case')
    || window.location.hash === '#workspace'
  );
}

function resolveDeepLinkTarget(params) {
  if (params.get('role') === 'dv') return 'dv';
  if (params.get('role') === 'rtl') return 'rtl-desk';
  if (params.get('tour') === '1') return 'tour';
  if (params.has('view')) return params.get('view');
  if (params.has('obs') || params.has('obsId') || params.has('handoff') || params.has('sha')) return 'debug';
  return 'debug';
}

function returnToLanding({ push = true } = {}) {
  if (typeof window.__rtlEnsureLandingAssets === 'function') window.__rtlEnsureLandingAssets();
  document.documentElement.dataset.surface = 'landing';
  if (savedTheme !== null) {
    const tc = document.querySelector('meta[name="theme-color"]');
    if (tc) tc.content = '#ffffff';
  }
  if (wbStyleEl) {
    wbStyleEl.disabled = true;
    if (wbStyleEl.sheet) wbStyleEl.sheet.disabled = true;
  }
  setLandingSheetsDisabled(false);
  setLandingDomHidden(false);
  if (typeof window.__rtlInitLandingSystem === 'function') window.__rtlInitLandingSystem();
  if (rootEl) rootEl.style.display = 'none';
  if (push) {
    const url = new URL(window.location.href);
    ['app', 'role', 'step', 'sub', 'diagram', 'branch', 'ev', 'cluster', 'bug', 'view', 'tour', 'case', 'obs', 'obsId', 'sha', 'focus', 'path', 'ruled', 'win', 'mode', 'ctx', 'handoff', 'line'].forEach(k => url.searchParams.delete(k));
    history.pushState({ surface: 'landing' }, '', url.pathname + url.search);
  }
  window.scrollTo({ top: 0, behavior: 'instant' });
}

async function openWorkbench(target = 'role', { push = true } = {}) {
  const startTour = target === 'tour';
  const initialView = normalizeTargetView(target);

  try {
    savedTheme = localStorage.getItem('rtl-theme-v2') || 'light';
  } catch {
    savedTheme = 'light';
  }
  document.documentElement.dataset.theme = savedTheme;

  ensureWorkbenchStyle();
  setLandingDomHidden(true);
  setLandingSheetsDisabled(true);
  document.documentElement.dataset.surface = 'workspace';

  if (!rootEl) {
    rootEl = document.createElement('div');
    rootEl.id = 'root';
    document.body.appendChild(rootEl);
  }
  rootEl.style.display = 'block';
  window.scrollTo({ top: 0, behavior: 'instant' });

  if (!wbModule) {
    const pre = window.__rtlBoot;
    if (pre?.workbenchMod) {
      wbModule = await pre.workbenchMod;
    } else {
      const entryUrl = new URL('./app-bundle/workbench.js', document.baseURI).href;
      wbModule = await import(entryUrl);
    }
  }

  // E1.4: When prebuilding default m01 in <head>, wait for preloadedDb BEFORE mounting text into DOM
  // so Relate WASM + m01 graph finish while zero text layout has triggered font subsystem locks.
  if (!mounted && window.__rtlBoot?.preloadedDb) {
    try { await window.__rtlBoot.preloadedDb; } catch {}
  }

  if (!mounted) {
    wbModule.mountWorkbench(rootEl, {
      initialView,
      startTour,
      onBackHome: () => returnToLanding({ push: true }),
    });
    mounted = true;
  } else if (typeof wbModule.navigateWorkbench === 'function') {
    if (initialView === 'dv') wbModule.navigateWorkbench({ role: 'dv', startTour });
    else if (initialView === 'rtl-desk') wbModule.navigateWorkbench({ role: 'rtl', startTour });
    else wbModule.navigateWorkbench({ view: initialView, startTour });
  }

  if (push) {
    const url = new URL(window.location.href);
    url.searchParams.set('app', '1');
    if (initialView === 'role') {
      ['view', 'role', 'step', 'cluster', 'bug'].forEach(k => url.searchParams.delete(k));
    } else if (initialView === 'dv') {
      url.searchParams.set('role', 'dv');
      url.searchParams.delete('view');
    } else if (initialView === 'rtl-desk') {
      url.searchParams.set('role', 'rtl');
      url.searchParams.delete('view');
    } else {
      url.searchParams.set('view', initialView);
      url.searchParams.delete('role');
    }
    if (startTour) url.searchParams.set('tour', '1');
    else url.searchParams.delete('tour');
    history.pushState({ surface: 'workspace', target }, '', url.pathname + url.search);
  }
  window.scrollTo({ top: 0, behavior: 'instant' });
}

// Intercept clicks on any [data-launch] link or button for zero-reload transition
document.addEventListener('click', e => {
  const trigger = e.target.closest?.('[data-launch]');
  if (!trigger) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  e.preventDefault();
  const target = trigger.getAttribute('data-launch') || 'role';
  openWorkbench(target, { push: true });
});

// Handle browser Back / Forward seamlessly between landing and workspace
window.addEventListener('popstate', () => {
  const params = new URLSearchParams(window.location.search);
  if (hasWorkspaceDeepLink(params)) {
    openWorkbench(resolveDeepLinkTarget(params), { push: false });
  } else if (document.documentElement.dataset.surface === 'workspace') {
    returnToLanding({ push: false });
  }
});

// Support direct deep links like /?app=1, /?role=dv, /?view=debug, /?case=picorv32-m01&obs=...
const initParams = new URLSearchParams(window.location.search);
if (hasWorkspaceDeepLink(initParams)) {
  openWorkbench(resolveDeepLinkTarget(initParams), { push: false });
}

window.__rtlLaunchWorkbench = openWorkbench;
window.__rtlReturnLanding = returnToLanding;
