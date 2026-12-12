import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, MotionConfig, motion } from 'framer-motion';
import { useRelateStore } from './engine/useRelateStore.js';
import { classifyEventDelta, fmt, isValidFullSha256, normalizeAsm, resolveAsset, sha256Hex, sha256HexSync } from './engine/runtime.js';
import { b64urlDecode, computeNamedQueryDigest, evidenceScopeKey, HANDOFF_SCHEMA_VERSION } from './engine/handoff.js';
import { restoreWorkflowProvenance } from './engine/portableVerdict.js';
import { Header } from './components/Header.jsx';
import { ModelPanel } from './components/ModelPanel.jsx';
import { RolePicker } from './components/RolePicker.jsx';
import { DvDesk, DV_STEPS } from './components/DvDesk.jsx';
import { RtlDesk, RTL_STEPS } from './components/RtlDesk.jsx';
import { TriageView } from './components/TriageView.jsx';
import { RtlSourceView } from './components/RtlSourceView.jsx';
import { GraphHost } from './components/GraphHost.jsx';
import { DebuggerView } from './components/DebuggerView.jsx';
import { QueriesDrawer } from './components/QueriesDrawer.jsx';
import { TestcaseModal } from './components/TestcaseModal.jsx';
import { HandoffModal } from './components/HandoffModal.jsx';
import { CaseWalkthrough } from './components/CaseWalkthrough.jsx';
import { SpotlightTour } from './components/SpotlightTour.jsx';

const DEMO_OBSERVATION = 'p03_branches:mem_addr:122';
function requestedDemo() {
  const params = new URLSearchParams(location.search);
  return params.get('demo') === '1' && !params.has('tour') && !params.has('role') &&
    !params.has('handoff') && !params.has('sha') &&
    params.get('case') === 'picorv32-m06' && params.get('view') === 'debug' && params.get('obsId') === DEMO_OBSERVATION;
}

const VIEW_TRANSITION = { duration: 0.16, ease: [0.22, 1, 0.36, 1] };
const HANDOFF_ONLY_PARAMS = ['handoff', 'sha', 'path', 'focus', 'judgments', 'note', 'mode', 'ctx'];
const DV_STEP_IDS = new Set(DV_STEPS.map(s => s.id));
const RTL_STEP_IDS = new Set(RTL_STEPS.map(s => s.id));

function initialDeskFromUrl(initialView) {
  const params = new URLSearchParams(location.search);
  const role = params.get('role');
  if (role === 'dv' || role === 'rtl') return role;
  if (initialView === 'dv') return 'dv';
  if (initialView === 'rtl-desk') return 'rtl';
  if (
    params.has('view')
    || params.has('obs')
    || params.has('obsId')
    || params.has('handoff')
    || params.has('sha')
    || params.get('tour') === '1'
    || params.get('tour') === 'coach'
    || ['overview', 'debug', 'rtl', 'graph'].includes(initialView)
  ) {
    return 'classic';
  }
  return 'role';
}

function initialStepFromUrl(roleKind) {
  const params = new URLSearchParams(location.search);
  const raw = params.get('step');
  if (roleKind === 'dv') return DV_STEP_IDS.has(raw) ? raw : 'run';
  return RTL_STEP_IDS.has(raw) ? raw : 'inbox';
}

function readStoredActor(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v && v.trim() ? v.trim() : fallback;
  } catch {
    return fallback;
  }
}

function initialNumParamFromUrl(name) {
  const raw = new URLSearchParams(location.search).get(name);
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function initialViewFromUrl() {
  const params = new URLSearchParams(location.search);
  const v = params.get('view');
  if (v === 'rtl' || v === 'graph' || v === 'debug') return v;
  if (v === 'triage' || v === 'overview') return 'overview';
  if (params.get('obs') != null || params.get('obsId') != null) return 'debug';
  return 'overview';
}

function normGraphVal(v) {
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  if (/^0x[0-9a-f]+$/.test(s)) {
    try { return '0x' + BigInt(s).toString(16); } catch { return s; }
  }
  if (/^[0-9]+$/.test(s)) {
    try { return '0x' + BigInt(s).toString(16); } catch { return s; }
  }
  return s;
}

function validateJudgmentInGraph(store, j, { isReindexedProbe = false } = {}) {
  if (!j || !j.obs_id) return { ok: false, reason: 'Scoped judgment is missing obs_id.' };
  const obsObj = store.snapRef.current.failById.get(j.obs_id);
  if (!obsObj) return { ok: false, reason: `Observation "${j.obs_id}" referenced by judgment not found in store.` };
  const mods = store.modsRef.current;
  if (!mods?.Q?.obsAllCauses) return { ok: false, reason: 'obsAllCauses query is unavailable to verify judgment.' };
  const causes = store.runQuery(`Validate judgment on ${j.obs_id}`, mods.Q.obsAllCauses, { n: obsObj.n }) || [];

  const matchesIdentity = (c) => {
    if (j.edge_uid != null && String(j.edge_uid).trim() !== '' && String(c.edge_uid || '') !== String(j.edge_uid)) return false;
    if (j.signal != null && c.signal !== j.signal) return false;
    if (j.edge != null && c.edge !== j.edge) return false;
    if (j.line != null && c.line !== j.line) return false;
    if (j.via_kind != null && c.via_kind !== j.via_kind) return false;
    if (j.via_line != null && c.via_line !== j.via_line) return false;
    if (j.effect_signal != null && c.effect_signal !== j.effect_signal) return false;
    if (j.effect_edge != null && c.effect_edge !== j.effect_edge) return false;
    if (!isReindexedProbe && j.effect_event_n != null && c.effect !== j.effect_event_n) return false;
    if (!isReindexedProbe && j.event_n != null && c.event !== j.event_n) return false;
    return true;
  };

  const candidates = causes.filter(matchesIdentity);
  const hit = (j.event_n != null ? candidates.find(c => c.event === j.event_n) : null) || candidates[0] || null;
  if (!hit) {
    return {
      ok: false,
      reason: `Scoped judgment relationship "${j.signal || '?'} @ E${j.edge ?? '?'}${j.line != null ? ` L${j.line}` : ''}${j.effect_event_n != null ? ` -> effect ${j.effect_event_n}` : ''}${j.edge_uid ? ` [edge_uid=${j.edge_uid}]` : ''}" does not exist on observation "${j.obs_id}".`,
    };
  }

  // Strictly verify any claimed immutable simulation values against the restored Relate graph!
  if (j.actual != null && normGraphVal(j.actual) !== normGraphVal(hit.value)) {
    return {
      ok: false,
      reason: `Immutable value mismatch on scoped judgment "${j.obs_id}" (${hit.signal} @ E${hit.edge}${hit.line != null ? ` L${hit.line}` : ''}): packet claims actual=${j.actual}, but restored graph records ${hit.value}.`,
    };
  }
  if (j.ref_value != null && normGraphVal(j.ref_value) !== normGraphVal(hit.ref_value)) {
    return {
      ok: false,
      reason: `Immutable reference mismatch on scoped judgment "${j.obs_id}" (${hit.signal} @ E${hit.edge}${hit.line != null ? ` L${hit.line}` : ''}): packet claims ref_value=${j.ref_value}, but restored graph records ${hit.ref_value}.`,
    };
  }
  if (j.bit_mask != null && normGraphVal(j.bit_mask) !== normGraphVal(hit.bit_mask)) {
    return {
      ok: false,
      reason: `Immutable bit_mask mismatch on scoped judgment "${j.obs_id}" (${hit.signal} @ E${hit.edge}): packet claims bit_mask=${j.bit_mask}, but restored graph records ${hit.bit_mask}.`,
    };
  }
  return { ok: true, obsN: obsObj.n, hit };
}

function buildVerifiedJudgmentRecord(j, obsN, hit) {
  const cls = classifyEventDelta({ value: hit.value, ref_value: hit.ref_value, bit_mask: hit.bit_mask, delta: hit.delta });
  return {
    id: `${j.obs_id}::${hit.event}::${hit.line ?? ''}::${hit.edge_uid ?? ''}`,
    obsId: j.obs_id,
    obsN,
    eventN: hit.event,
    effectEventN: hit.effect ?? null,
    effectSignal: hit.effect_signal ?? null,
    effectEdge: hit.effect_edge ?? null,
    edge: hit.edge,
    signal: hit.signal,
    line: hit.line ?? null,
    viaKind: hit.via_kind ?? null,
    viaLine: hit.via_line ?? null,
    edgeUid: hit.edge_uid ?? null,
    actual: hit.value ?? null,
    refValue: hit.ref_value ?? null,
    bitMask: hit.bit_mask ?? null,
    deltaClass: cls.kind,
    verdict: j.verdict || 'matched_reference_ruled_out',
    scope: `Observation ${j.obs_id} (${hit.via_kind || 'cause'} input to ${hit.effect_signal || '?'} @ E${hit.effect_edge ?? '?'})`,
    reason: j.reason || '',
  };
}

export function App({ initialView = null, startTour = false, onBackHome = null, registerNavigator = null } = {}) {
  const store = useRelateStore(initialDeskFromUrl(initialView) === 'rtl' ? 'RTL' : 'DV');
  const [verdictModelClaim, setVerdictModelClaim] = useState(null);
  const returnToVerdict = useRef(null);
  // Observation-scoped drafts live only in this app instance. RTL and signed
  // evidence stay out of browser storage when the user moves between desks.
  const verdictDrafts = useRef(new Map());
  useEffect(() => {
    const warnOnReload = event => {
      if (![...verdictDrafts.current.values()].some(draft => draft.drafted)) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnOnReload);
    return () => window.removeEventListener('beforeunload', warnOnReload);
  }, []);
  const [desk, setDesk] = useState(() => initialDeskFromUrl(initialView));
  const [dvStep, setDvStep] = useState(() => initialStepFromUrl('dv'));
  const [dvBoardView, setDvBoardView] = useState(() => (new URLSearchParams(location.search).get('sub') === 'report' ? 'report' : 'board'));
  const [rtlStep, setRtlStep] = useState(() => initialStepFromUrl('rtl'));
  const [rtlDiagramMode, setRtlDiagramMode] = useState(() => (new URLSearchParams(location.search).get('diagram') === 'cone' ? 'cone' : 'wave'));
  const [actingRole, setActingRole] = useState(() => (initialDeskFromUrl(initialView) === 'rtl' ? 'RTL' : 'DV'));
  const [selectedClusterId, setSelectedClusterId] = useState(() => new URLSearchParams(location.search).get('cluster') || '');
  const [selectedBugId, setSelectedBugId] = useState(() => new URLSearchParams(location.search).get('bug') || '');
  const [dvActor, setDvActorState] = useState(() => readStoredActor('rtl-actor-dv', 'dv_engineer'));
  const [rtlActor, setRtlActorState] = useState(() => readStoredActor('rtl-actor-rtl', 'rtl_designer'));
  const [view, setViewState] = useState(() => (['overview', 'debug', 'rtl', 'graph'].includes(initialView) ? initialView : initialViewFromUrl()));
  const [theme, setTheme] = useState(() => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
  const [modelPanelOpen, setModelPanelOpen] = useState(false);
  const [queryPresetKey, setQueryPresetKey] = useState(0);
  const [queriesOpen, setQueriesOpen] = useState(false);
  const [highlightQueryIdx, setHighlightQueryIdx] = useState(null);
  const [testModalOpen, setTestModalOpen] = useState(false);
  const [handoffModal, setHandoffModal] = useState({ open: false, mode: 'export', obs: null, includeInternalPath: true });
  const [tourOpen, setTourOpen] = useState(false);
  const [demoRequested, setDemoRequested] = useState(requestedDemo);
  const [demoFromAnswer, setDemoFromAnswer] = useState(false);
  const demoOwns = useRef({ queries: false, handoff: false });
  const demoObservation = store.failByN.get(store.sel);
  const demoAvailable = store.ready && desk === 'classic' && view === 'debug' && !store.handoffError &&
    store.activeCase?.id === 'picorv32-m06' && !store.activeCase.custom && !store.activeCase.embedded &&
    demoObservation?.id === DEMO_OBSERVATION;
  const demoOpen = demoRequested && demoAvailable;
  const startDemoFromAnswer = fromAnswer => {
    // Preserve the in-memory answer, and opt in through the same URL as the landing link.
    const url = new URL(location.href);
    url.searchParams.delete('tour');
    url.searchParams.set('demo', '1');
    history.replaceState(history.state, '', url);
    setDemoFromAnswer(fromAnswer);
    setDemoRequested(requestedDemo());
  };
  const closeDemo = useCallback((restoreFocus = true) => {
    setDemoRequested(false);
    setDemoFromAnswer(false);
    if (demoOwns.current.queries) setQueriesOpen(false);
    if (demoOwns.current.handoff) setHandoffModal(previous => ({ ...previous, open: false }));
    demoOwns.current = { queries: false, handoff: false };
    const url = new URL(location.href);
    if (url.searchParams.get('demo') === '1') {
      url.searchParams.delete('demo');
      history.replaceState(history.state, '', url);
    }
    if (restoreFocus) requestAnimationFrame(() => document.getElementById('open-guide')?.focus({ preventScroll: true }));
  }, []);
  useEffect(() => {
    if (store.ready && demoRequested && !demoAvailable) closeDemo(false);
  }, [store.ready, demoAvailable, demoRequested, closeDemo]);
  useEffect(() => {
    // The landing page hides the mounted workbench. A portal must close on Back, too.
    const syncDemo = () => {
      if (requestedDemo()) setDemoRequested(true);
      else if (demoRequested) closeDemo(false);
    };
    window.addEventListener('popstate', syncDemo);
    return () => window.removeEventListener('popstate', syncDemo);
  }, [demoRequested, closeDemo]);
  const [pendingTourOpen, setPendingTourOpen] = useState(Boolean(startTour));
  const [rtlJumpLine, setRtlJumpLine] = useState(null);
  const [rtlSavedLine, setRtlSavedLine] = useState(null);
  const [graphFocus, setGraphFocus] = useState(null);
  const [pendingQuestion, setPendingQuestion] = useState(null);
  const [autoGuidedTrace, setAutoGuidedTrace] = useState(false);
  const [timingMode, setTimingMode] = useState('wave');
  const [showCtx, setShowCtx] = useState(false);
  const urlHydratedRef = useRef(false);
  const hydratedHandoffRef = useRef({ active: false, caseId: null, obsId: null });
  const pendingRtlBranchRef = useRef(initialNumParamFromUrl('branch'));
  const pendingRtlEventRef = useRef(initialNumParamFromUrl('ev'));

  const setDvActor = useCallback(val => {
    setDvActorState(val);
    try { localStorage.setItem('rtl-actor-dv', val); } catch {}
  }, []);

  const setRtlActor = useCallback(val => {
    setRtlActorState(val);
    try { localStorage.setItem('rtl-actor-rtl', val); } catch {}
  }, []);

  const setView = useCallback(next => {
    setDesk('classic');
    setViewState(next === 'triage' ? 'overview' : next);
  }, []);

  const handleSelectRole = useCallback(nextRole => {
    setQueriesOpen(false);
    if (nextRole === 'dv') {
      setActingRole('DV');
      setDesk('dv');
      setDvStep('run');
      store.refreshWorkflowState({ role: 'DV', force: true });
    } else if (nextRole === 'rtl') {
      setActingRole('RTL');
      setDesk('rtl');
      setRtlStep('inbox');
      store.refreshWorkflowState({ role: 'RTL', force: true });
    } else {
      setDesk('role');
    }
  }, [store]);

  const handleSwitchDesk = useCallback(nextRole => {
    setQueriesOpen(false);
    if (nextRole === 'dv') {
      setActingRole('DV');
      setDesk('dv');
      store.refreshWorkflowState({ role: 'DV', force: true });
    } else if (nextRole === 'rtl') {
      setActingRole('RTL');
      setDesk('rtl');
      const target = returnToVerdict.current;
      const obs = target?.caseKey === (store.activeCase?.uiKey || store.activeCase?.id) && store.failById.get(target.obsId);
      if (obs) store.selectObs(obs.n);
      setRtlStep(obs ? 'verdict' : 'inbox');
      returnToVerdict.current = null;
      store.refreshWorkflowState({ role: 'RTL', force: true });
    } else {
      setDesk('role');
    }
  }, [store]);

  const closeTestModal = useCallback(() => setTestModalOpen(false), []);
  const closeHandoffModal = () => {
    setHandoffModal(prev => ({ ...prev, open: false }));
    store.refreshWorkflowState({ role: desk === 'rtl' ? 'RTL' : desk === 'dv' ? 'DV' : actingRole, silent: true });
  };
  const closeQueries = useCallback(() => setQueriesOpen(false), []);
  const closeTour = useCallback(() => setTourOpen(false), []);

  // Expose live imperative navigation for zero-reload switches from the Hero Landing Page
  useEffect(() => {
    if (typeof registerNavigator !== 'function') return;
    registerNavigator(({ view: nextView, role: nextRole, startTour: nextTour } = {}) => {
      setQueriesOpen(false);
      if (nextRole === 'dv' || nextRole === 'rtl') {
        setActingRole(nextRole === 'rtl' ? 'RTL' : 'DV');
        setDesk(nextRole);
        store.refreshWorkflowState({ role: nextRole === 'rtl' ? 'RTL' : 'DV', force: true });
      } else if (nextView === 'role') {
        setDesk('role');
      } else if (nextView) {
        setDesk('classic');
        setViewState(nextView === 'triage' ? 'overview' : nextView);
      }
      if (nextTour) {
        setDesk('classic');
        if (store.ready) setTourOpen(true);
        else setPendingTourOpen(true);
      }
    });
  }, [registerNavigator, store.ready, store]);

  // One-shot strict URL handoff hydration once initial store is ready.
  // M5.1: Only treat a URL as a handoff when it carries an explicit handoff marker (handoff=1 or sha/path/judgments/note).
  // Plain navigation URLs (?app=1&case=...&view=debug&obsId=...&win=...) restore view & window cleanly with NO phantom banner!
  useEffect(() => {
    if (!store.ready || urlHydratedRef.current) return;
    urlHydratedRef.current = true;
    const p = new URLSearchParams(location.search);
    const winParam = p.get('win');
    let parsedWin = null;
    if (winParam && /^\d+:\d+$/.test(winParam)) {
      const [ws, we] = winParam.split(':').map(Number);
      parsedWin = { start: ws, end: we };
    }

    const isExplicitHandoff = (
      p.get('handoff') === '1'
      || p.has('sha')
      || p.has('path')
      || p.has('judgments')
      || p.has('note')
    );

    if (!isExplicitHandoff) {
      if (parsedWin && store.sel != null && !store.handoffError) {
        store.setWaveWindow(parsedWin.start, parsedWin.end);
      }
      return;
    }

    // If openCase already raised a SHA_MISMATCH / CASE_NOT_FOUND / OBS_NOT_FOUND error, never touch selection!
    if (store.handoffError) {
      store.clearSelection();
      setViewState('debug');
      return;
    }

    // Double-check full 64-hex SHA equality on URL links (never accept prefix/truncated digests)
    const shaParam = p.has('sha') ? String(p.get('sha') || '').trim() : null;
    const shaVerified = Boolean(
      shaParam != null
      && isValidFullSha256(shaParam)
      && store.exportSha256
      && store.exportSha256.toLowerCase() === shaParam.toLowerCase()
    );
    if (shaParam != null && !shaVerified) {
      store.clearSelection();
      store.setHandoffError({
        code: 'SHA_MISMATCH',
        title: 'Investigation artifact digest mismatch',
        detail: !isValidFullSha256(shaParam)
          ? `URL supplied invalid or truncated SHA-256 "${shaParam}". Full 64-hex digest equality is required.`
          : `URL digest ${shaParam} does not match loaded export ${store.exportSha256}.`,
      });
      setViewState('debug');
      return;
    }

    const modeParam = p.get('mode');
    if (modeParam === 'wave' || modeParam === 'cone') setTimingMode(modeParam);
    if (p.get('ctx') === '1') setShowCtx(true);

    // Validate & apply ordered relationship path if provided
    const pathParam = p.get('path');
    const focusParam = p.get('focus');

    if (pathParam && store.sel != null) {
      const evIds = pathParam.split(',').map(x => Number(x)).filter(Number.isFinite);
      const bMap = store.snapRef.current.byN;
      const missing = evIds.filter(id => !bMap.has(id));
      if (missing.length) {
        store.clearSelection();
        store.setHandoffError({
          code: 'RELATIONSHIP_MISSING',
          title: 'Cited causal path event missing from store',
          detail: `Handoff link references event ID(s) [${missing.join(', ')}] not present on observation "${store.failByN.get(store.sel)?.id}". Refusing to fall back to the default path.`,
        });
        setViewState('debug');
        return;
      }
      // Verify consecutive parent relationships along the ordered path (root -> ... -> target)
      for (let i = 1; i < evIds.length; i++) {
        const child = bMap.get(evIds[i]);
        if (child?.parent !== evIds[i - 1]) {
          store.clearSelection();
          store.setHandoffError({
            code: 'RELATIONSHIP_MISSING',
            title: 'Cited causal relationship missing from store',
            detail: `Expected recorded CAUSED_BY edge from event ${evIds[i - 1]} to ${evIds[i]}, which does not match this artifact. Refusing to select a fallback path.`,
          });
          setViewState('debug');
          return;
        }
      }
      const targetEv = evIds[evIds.length - 1];
      const focusEv = focusParam != null && bMap.has(Number(focusParam)) ? Number(focusParam) : targetEv;
      store.showEventPath(targetEv, focusEv, { source: 'handoff_restored' });
    } else if (focusParam != null && store.snapRef.current.byN.has(Number(focusParam))) {
      store.setFocus(Number(focusParam));
    } else if (!pathParam && !focusParam && store.sel != null && (p.has('sha') || p.has('note') || p.get('handoff') === '1')) {
      // DV intentionally omitted an internal RTL path in this handoff link: keep output-only state until recipient selects a cause!
      store.selectObs(store.sel, { windowRange: parsedWin, omitInternalPath: true });
    }

    if (parsedWin && store.sel != null) {
      store.setWaveWindow(parsedWin.start, parsedWin.end);
    }

    // Validate and restore observation-scoped judgments (e.g. L1086 scoped to trap@172 even when viewing mem_addr@174!)
    const jRaw = p.get('judgments');
    if (jRaw) {
      try {
        const decoded = b64urlDecode(jRaw);
        if (Array.isArray(decoded)) {
          const validJudgments = [];
          for (const j of decoded) {
            const check = validateJudgmentInGraph(store, j);
            if (!check.ok) {
              store.clearSelection();
              store.setHandoffError({
                code: 'RELATIONSHIP_MISSING',
                title: 'Scoped judgment relationship not found',
                detail: check.reason,
              });
              setViewState('debug');
              return;
            }
            validJudgments.push(buildVerifiedJudgmentRecord(j, check.obsN, check.hit));
          }
          store.setRuledBranches(validJudgments);
        }
      } catch (err) {
        store.clearSelection();
        store.setHandoffError({
          code: 'INVALID_HANDOFF_PARAM',
          title: 'Could not decode scoped judgments from handoff link',
          detail: String(err?.message || err),
        });
        setViewState('debug');
        return;
      }
    }

    // Restore DV note / brief banner strictly for explicit handoff URLs
    const noteRaw = p.get('note');
    let parsedNote = null;
    if (noteRaw) {
      try { parsedNote = b64urlDecode(noteRaw); } catch {}
    }
    const curObs = store.snapRef.current.sel != null ? store.snapRef.current.failByN.get(store.snapRef.current.sel) : null;
    const curProbe = curObs ? store.snapRef.current.generatedTests?.get(curObs.test) : null;
    const urlScopeKey = evidenceScopeKey(store.activeCase, store.exportSha256, curObs, curProbe);
    if (parsedNote) {
      store.setHandoffNotesForScope(urlScopeKey, {
        disposition: parsedNote.d || 'needs_rtl_review',
        hypothesis: parsedNote.h || '',
        questionForRtl: parsedNote.q || '',
        checksPerformed: Array.isArray(parsedNote.c) ? parsedNote.c : [],
        remainingAssumptions: Array.isArray(parsedNote.a) ? parsedNote.a : [],
      });
    }
    hydratedHandoffRef.current = {
      active: true,
      caseId: store.activeCase?.id || null,
      obsId: curObs?.id || null,
    };
    store.setHandoffBriefForScope(urlScopeKey, {
      sha: shaVerified ? store.exportSha256 : null,
      shaVerified,
      pathSuppliedBySender: Boolean(pathParam),
      disposition: parsedNote?.d || 'needs_rtl_review',
      hypothesis: parsedNote?.h || '',
      questionForRtl: parsedNote?.q || '',
      checksPerformed: parsedNote?.c || [],
      remainingAssumptions: parsedNote?.a || [],
      oracleLabel: store.activeCase?.custom
        ? 'Custom .rl store'
        : 'Differential golden RTL (unmodified examples/picorv32/src/picorv32.v)',
    });
  }, [store.ready]);

  // E1.5: Restore selected causal route (?branch=<tailEventN>) and focused event (?ev=<focusEventN>) on hard reload in RTL Trace.
  useEffect(() => {
    const wantBranch = pendingRtlBranchRef.current;
    const wantEv = pendingRtlEventRef.current;
    if ((wantBranch == null && wantEv == null) || !store.ready || desk !== 'rtl' || rtlStep !== 'trace' || store.sel == null) return;
    if (!store.byN || store.byN.size === 0) return;
    pendingRtlBranchRef.current = null;
    pendingRtlEventRef.current = null;
    if (wantBranch != null && store.byN.has(wantBranch)) {
      const targetFocus = (wantEv != null && store.byN.has(wantEv)) ? wantEv : wantBranch;
      store.showEventPath(wantBranch, targetFocus);
    } else if (wantEv != null && store.byN.has(wantEv)) {
      if (Array.isArray(store.path) && store.path.some(e => e.n === wantEv)) {
        store.setFocus(wantEv);
      } else {
        store.showEventPath(wantEv);
      }
    }
  }, [store.ready, desk, rtlStep, store.sel, store.byN, store.path, store.setFocus, store.showEventPath]);

  // M5.2: Sync clean navigation URL params and clear stale handoff params on first user navigation away from handoff target!
  useEffect(() => {
    if (!store.activeCase || !store.ready) return;
    if (document.documentElement.dataset.surface === 'landing') return;
    const curCaseId = store.activeCase.id;
    const curObs = store.sel != null ? store.failByN.get(store.sel) : null;
    const curObsId = curObs?.id || null;

    if (hydratedHandoffRef.current.active) {
      const movedCase = curCaseId !== hydratedHandoffRef.current.caseId;
      const movedObs = Boolean(hydratedHandoffRef.current.obsId && curObsId && curObsId !== hydratedHandoffRef.current.obsId);
      if (movedCase || movedObs) {
        hydratedHandoffRef.current = { active: false, caseId: null, obsId: null };
      }
    }

    const p = new URLSearchParams(location.search);
    if (!hydratedHandoffRef.current.active) {
      for (const k of HANDOFF_ONLY_PARAMS) p.delete(k);
      p.delete('obs');
    }
    p.set('app', '1');
    p.set('case', curCaseId);

    const tailEventN = (Array.isArray(store.path) && store.path.length)
      ? store.path[store.path.length - 1]?.n ?? null
      : null;

    if (desk === 'role') {
      p.delete('role');
      p.delete('step');
      p.delete('sub');
      p.delete('diagram');
      p.delete('branch');
      p.delete('ev');
      p.delete('cluster');
      p.delete('bug');
      p.delete('view');
      p.delete('obsId');
      p.delete('win');
    } else if (desk === 'dv') {
      p.set('role', 'dv');
      p.set('step', dvStep);
      if (dvStep === 'board' && dvBoardView === 'report') p.set('sub', 'report');
      else p.delete('sub');
      p.delete('diagram');
      p.delete('branch');
      p.delete('ev');
      if (selectedClusterId) p.set('cluster', selectedClusterId);
      else p.delete('cluster');
      p.delete('bug');
      p.delete('view');
      p.delete('obsId');
      p.delete('win');
    } else if (desk === 'rtl') {
      p.set('role', 'rtl');
      p.set('step', rtlStep);
      p.delete('sub');
      if (rtlStep === 'trace' && rtlDiagramMode === 'cone') p.set('diagram', 'cone');
      else p.delete('diagram');
      if (selectedBugId) p.set('bug', selectedBugId);
      else p.delete('bug');
      p.delete('cluster');
      p.delete('view');
      if (rtlStep !== 'inbox' && curObs && !store.handoffError) {
        p.set('obsId', curObs.id);
        if (rtlStep === 'trace') {
          if (pendingRtlBranchRef.current != null) p.set('branch', String(pendingRtlBranchRef.current));
          else if (tailEventN != null) p.set('branch', String(tailEventN));
          else p.delete('branch');
          if (pendingRtlEventRef.current != null) p.set('ev', String(pendingRtlEventRef.current));
          else if (store.focus != null) p.set('ev', String(store.focus));
          else p.delete('ev');
        } else {
          p.delete('branch');
          p.delete('ev');
        }
      } else {
        p.delete('obsId');
        p.delete('branch');
        p.delete('ev');
      }
      p.delete('win');
    } else {
      p.delete('role');
      p.delete('step');
      p.delete('sub');
      p.delete('diagram');
      p.delete('branch');
      p.delete('ev');
      p.delete('cluster');
      p.delete('bug');
      if (view !== 'overview') p.set('view', view);
      else p.delete('view');

      if (view === 'debug' && curObs && !store.handoffError) {
        p.set('obsId', curObs.id);
        if (store.waveWindow) p.set('win', `${store.waveWindow.start}:${store.waveWindow.end}`);
        else p.delete('win');
      } else if (!hydratedHandoffRef.current.active) {
        p.delete('obsId');
        p.delete('win');
      }
    }
    history.replaceState(null, '', `?${p.toString()}`);
  }, [
    store.activeCase?.id, store.ready, desk, dvStep, dvBoardView, rtlStep, rtlDiagramMode, selectedClusterId, selectedBugId,
    view, store.sel, store.focus, store.path, store.waveWindow?.start, store.waveWindow?.end, store.handoffError,
  ]);

  // Honor startTour prop or ?tour=1 / ?tour=coach once WASM store is ready
  useEffect(() => {
    if (!store.ready) return;
    if (pendingTourOpen) {
      setPendingTourOpen(false);
      setTourOpen(true);
      return;
    }
    const t = new URLSearchParams(location.search).get('tour');
    if (t === 'coach' || t === '1') setTourOpen(true);
  }, [store.ready, pendingTourOpen]);

  const toggleTheme = useCallback(() => {
    setTheme(prev => {
      const next = prev === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      const metaTheme = document.querySelector('meta[name="theme-color"]');
      if (metaTheme) metaTheme.content = next === 'dark' ? '#0B0D10' : '#FFFFFF';
      try { localStorage.setItem('rtl-theme-v2', next); } catch {}
      return next;
    });
  }, []);

  const openQueriesAt = useCallback((idx = null) => {
    if (demoOpen && !queriesOpen) demoOwns.current.queries = true;
    setHighlightQueryIdx(idx);
    setQueriesOpen(true);
  }, [demoOpen, queriesOpen]);

  const openDemoQueries = () => {
    demoOwns.current.queries = demoOwns.current.queries || !queriesOpen;
    setQueryPresetKey(key => key + 1);
    openQueriesAt();
  };
  const openDemoHandoff = () => {
    demoOwns.current.handoff = demoOwns.current.handoff || !handoffModal.open;
    setHandoffModal({ open: true, mode: 'export', obs: demoObservation, includeInternalPath: true });
  };

  const openFailureInDebugger = useCallback((target) => {
    store.setHandoffError(null);
    let resolvedN = null;
    if (typeof target === 'string') {
      resolvedN = store.snapRef.current.failById.get(target)?.n ?? null;
    } else if (target && typeof target === 'object') {
      if (target.obsId) resolvedN = store.snapRef.current.failById.get(target.obsId)?.n ?? null;
      if (resolvedN == null && target.obsN != null) resolvedN = target.obsN;
    } else if (target != null) {
      resolvedN = target;
    }
    if (resolvedN != null) store.selectObs(resolvedN);
    setView('debug');
  }, [store, setView]);

  const openRtlAtLine = useCallback((lineNo = null) => {
    if (lineNo != null) {
      setRtlSavedLine(lineNo);
      setRtlJumpLine(lineNo);
    }
    setView('rtl');
  }, [setView]);

  const openRtlLineInDebugger = useCallback(lineNo => {
    setRtlSavedLine(lineNo);
    const matchObs = store.fails.find(f => store.failLines.get(f.n)?.includes(lineNo)) || store.fails[0];
    setView('debug');
    if (matchObs) {
      const res = store.selectObs(matchObs.n);
      const ev = res?.rows?.find(e => e.line === lineNo);
      if (ev) store.showEventPath(ev.n);
      else store.setAskedLines({ lines: [lineNo], label: 'selected from Browse RTL' });
    }
  }, [store, setView]);

  const openGraphTargetInDebugger = useCallback(({ obs, event, line }) => {
    store.setHandoffError(null);
    setView('debug');
    if (obs != null) {
      const res = store.selectObs(obs);
      if (event != null && res?.byN?.has(event)) store.showEventPath(event);
      else if (line != null) {
        const ev = res?.rows?.find(e => e.line === line);
        if (ev) store.showEventPath(ev.n);
      }
    }
  }, [store, setView]);

  // Offline / Cross-Context Investigation JSON Packet Importer
  // Strictly transactional: ANY validation failure rolls back newly appended probes & base switches so live graph & run registry stay 100% intact!
  const handleImportPacket = useCallback(async (packet) => {
    if (!packet || packet.schema_version !== HANDOFF_SCHEMA_VERSION) {
      return { error: `Unsupported packet schema_version (expected ${HANDOFF_SCHEMA_VERSION}).` };
    }
    if (packet.query_contract_version != null && Number(packet.query_contract_version) > 2) {
      return { error: `Unsupported query_contract_version (${packet.query_contract_version}; max supported is 2).` };
    }
    const art = packet.artifact || {};
    const expectedSha = String(art.export_sha256 || '').trim();
    if (!isValidFullSha256(expectedSha)) {
      return { error: `Packet artifact.export_sha256 must be a full 64-character hex SHA-256 digest (got "${expectedSha || 'empty'}").` };
    }

    store.setHandoffError(null);

    const prevCases = [...store.snapRef.current.cases];
    const prevCi = store.snapRef.current.ci;
    const prevCase = prevCases[prevCi] || null;
    const prevCaseId = prevCase?.id || null;
    const prevCaseSha = store.snapRef.current.exportSha256 || '';
    const prevCaseCustom = Boolean(prevCase?.custom);
    const prevCaseEmbedded = Boolean(prevCase?.embedded);
    const prevBaseRaw = store.baseExportTextRef?.current || '';
    let baseSwitched = false;
    let probeRollbackHandle = null;

    const abortImport = async (code, title, detail, extra = {}) => {
      try {
        if (probeRollbackHandle) {
          store.rollbackProbeCommit(probeRollbackHandle);
          probeRollbackHandle = null;
        }
        if (baseSwitched && prevCaseId) {
          // ALWAYS restore the exact original manifest & order first, then re-open the previous case by stable index & full SHA!
          store.restoreCaseList(prevCases);
          if ((prevCaseEmbedded || (prevCaseCustom && !prevCase?.file)) && prevBaseRaw) {
            await store.loadEmbeddedBaseExport(prevBaseRaw, {
              case_id: prevCase.id,
              case_name: prevCase.name,
              design: prevCase.design,
            }, prevCaseSha || null, { restoreCases: prevCases, restoreIdx: prevCi });
          } else if (prevCi >= 0 && prevCi < prevCases.length) {
            await store.openCase(prevCi, {
              caseList: prevCases,
              expectedSha: prevCaseSha || null,
              preserveHandoff: true,
            });
          }
          baseSwitched = false;
        }
      } catch (rbErr) {
        console.warn('Import rollback warning:', rbErr);
      }
      store.clearSelection();
      store.setHandoffError({ code, title, detail });
      return { error: detail, ...extra };
    };

    // 0. Pre-validate generated_probe schema columns (M4.1), assembly SHA-256 & internal consistency BEFORE any base switch or DB mutation!
    const isProbePacket = Boolean(packet.generated_probe?.delta);
    if (isProbePacket) {
      const gp = packet.generated_probe;
      const validateCols = store.modsRef.current?.validateIdentifierList;
      if (validateCols && (gp.delta?.wave?.cols?.length || gp.delta?.wave?.rows?.length)) {
        try {
          validateCols(gp.delta?.wave?.cols, { context: 'generated_probe.delta.wave.cols' });
        } catch (colErr) {
          return await abortImport('INVALID_SCHEMA_COLUMN', 'Rejected unsafe waveform column identifier', String(colErr?.message || colErr));
        }
      }
      const normAsm = normalizeAsm(gp.asm);
      if (!normAsm) {
        return await abortImport('PROBE_SOURCE_MISMATCH', 'Generated probe is missing RV32I assembly source', 'Packet carries a generated_probe delta without RV32I assembly source.');
      }
      const computedAsmSha = sha256HexSync(normAsm);
      const declaredAsms = [
        ['generated_probe.asm_sha256', gp.asm_sha256],
        ['generated_probe.delta.asm_sha256', gp.delta?.asm_sha256],
        ['reproduction.stimulus_hashes.asm_sha256', packet.reproduction?.stimulus_hashes?.asm_sha256],
      ].filter(([, v]) => v != null && String(v).trim() !== '');
      if (!declaredAsms.length) {
        return await abortImport('PROBE_SOURCE_MISMATCH', 'Generated probe is missing asm_sha256 digest', 'Cannot verify attached probe assembly without a declared 64-hex asm_sha256 digest.');
      }
      for (const [field, val] of declaredAsms) {
        if (!isValidFullSha256(val) || String(val).trim().toLowerCase() !== computedAsmSha.toLowerCase()) {
          const msg = `Generated probe assembly digest mismatch on ${field}: attached normalized assembly hashes to ${computedAsmSha}, but packet claims "${val}". Refusing to install unverified probe delta.`;
          return await abortImport('PROBE_SOURCE_MISMATCH', 'Generated probe assembly source disagrees with claimed digest', msg);
        }
      }
      if (gp.name && gp.delta?.test && gp.name !== gp.delta.test) {
        const msg = `Generated probe name mismatch: generated_probe.name="${gp.name}" vs delta.test="${gp.delta.test}".`;
        return await abortImport('PROBE_SOURCE_MISMATCH', 'Generated probe metadata mismatch', msg);
      }
      const declaredRunIds = [gp.run_id, gp.delta?.run_id, gp.summary?.run_id].filter(Boolean);
      if (declaredRunIds.length > 1 && new Set(declaredRunIds).size > 1) {
        const msg = `Conflicting generated probe run_id values across packet (${declaredRunIds.join(' vs ')}).`;
        return await abortImport('PROBE_SOURCE_MISMATCH', 'Generated probe run_id mismatch', msg);
      }
      const declaredRunDigests = [gp.run_digest, gp.delta?.run_digest, packet.reproduction?.stimulus_hashes?.run_digest].filter(Boolean);
      if (declaredRunDigests.length > 1 && new Set(declaredRunDigests.map(x => String(x).toLowerCase())).size > 1) {
        const msg = `Conflicting generated probe run_digest values across packet.`;
        return await abortImport('PROBE_SOURCE_MISMATCH', 'Generated probe run_digest mismatch', msg);
      }
      if (gp.summary && Array.isArray(gp.delta?.obs)) {
        const dTot = gp.delta.obs.length;
        const dFail = gp.delta.obs.filter(r => !!r[12]).length;
        const dPass = dTot - dFail;
        if (
          (gp.summary.total_obs != null && Number(gp.summary.total_obs) !== dTot)
          || (gp.summary.fail_obs != null && Number(gp.summary.fail_obs) !== dFail)
          || (gp.summary.pass_obs != null && Number(gp.summary.pass_obs) !== dPass)
        ) {
          const msg = `Generated probe summary (${gp.summary.total_obs}/${gp.summary.fail_obs}/${gp.summary.pass_obs}) disagrees with delta.obs (${dTot}/${dFail}/${dPass}).`;
          return await abortImport('PROBE_SOURCE_MISMATCH', 'Generated probe summary disagrees with delta', msg);
        }
      }
    }

    // 1. Resolve matching neutral base export:
    //    - Always validate embedded bytes SHA-256 first when embeddedSource is present.
    //    - Separate store origin (archived_bundled vs custom_store) from transport (embedded vs hosted):
    //      if an archived packet matches a hosted non-custom archive by ID AND verified full 64-hex SHA-256,
    //      bind to that hosted archived case so local provenance verification & forwarding stay intact!
    //    - Genuine custom or unmatched embedded bases stay isolated as custom entries without erasing hosted cases.
    const embeddedSource = (typeof art.base_export_raw_json === 'string' && art.base_export_raw_json.length > 0)
      ? art.base_export_raw_json
      : (art.base_export_embedded || null);
    const packetDeclaredCustom = art.base_origin === 'custom_store' || Boolean(art.is_custom_store);

    if (embeddedSource) {
      const embText = typeof embeddedSource === 'string' ? embeddedSource : JSON.stringify(embeddedSource);
      const embDigest = await sha256Hex(embText);
      if (embDigest.toLowerCase() !== expectedSha.toLowerCase()) {
        return await abortImport(
          'BASE_MISMATCH',
          'Embedded base export failed digest verification',
          `Embedded base digest mismatch: expected ${expectedSha}, got ${embDigest}.`
        );
      }
      let embObj = null;
      try {
        embObj = typeof embeddedSource === 'string' ? JSON.parse(embeddedSource) : embeddedSource;
      } catch (err) {
        return await abortImport('BASE_MISMATCH', 'Embedded base export is not valid JSON', String(err?.message || err));
      }
      if (!embObj || !embObj.lines || !embObj.obs || !embObj.events) {
        return await abortImport('BASE_MISMATCH', 'Embedded base export is missing required tables', 'Embedded base export is missing required tables.');
      }
      const validateCols = store.modsRef.current?.validateIdentifierList;
      if (validateCols) {
        for (const tbl of ['wave', 'lines', 'obs', 'events', 'stmts']) {
          if (embObj[tbl]?.cols) {
            try {
              validateCols(embObj[tbl].cols, { context: `embedded base ${tbl}.cols` });
            } catch (colErr) {
              return await abortImport('INVALID_SCHEMA_COLUMN', 'Rejected unsafe embedded base schema column identifier', String(colErr?.message || colErr));
            }
          }
        }
      }
    }

    const hostedMatch = !packetDeclaredCustom
      ? await store.findHostedArchivedMatch(art.case_id, expectedSha)
      : { matched: false, hostedIdx: -1, hosted: null, hostedSha: null };
    const matchedHostedArchived = Boolean(hostedMatch?.matched);

    if (matchedHostedArchived) {
      const curCi = store.snapRef.current.ci;
      const curCase = store.snapRef.current.cases[curCi];
      const curSha = store.snapRef.current.exportSha256 || '';
      const alreadyOnMatchedHosted = (
        curCi === hostedMatch.hostedIdx
        && curCase
        && !curCase.custom
        && !curCase.embedded
        && curSha.toLowerCase() === expectedSha.toLowerCase()
      );
      if (!alreadyOnMatchedHosted) {
        const opened = await store.openCase(hostedMatch.hostedIdx, { expectedSha, preserveHandoff: true });
        baseSwitched = true;
        if (!opened || opened.exportSha256.toLowerCase() !== expectedSha.toLowerCase()) {
          const msg = `Digest mismatch: packet requires export SHA-256 ${expectedSha}, but loaded "${art.case_id}" has ${opened?.exportSha256 || 'unknown'}. Refusing to select default failure.`;
          return await abortImport('SHA_MISMATCH', 'Investigation artifact digest mismatch', msg);
        }
      }
    } else if (embeddedSource) {
      try {
        await store.loadEmbeddedBaseExport(embeddedSource, art, expectedSha);
        baseSwitched = true;
      } catch (err) {
        return await abortImport('BASE_MISMATCH', 'Embedded base export failed digest verification', String(err?.message || err));
      }
    } else {
      const curCases = store.snapRef.current.cases;
      const shaLow = expectedSha.toLowerCase();
      let caseIdx = curCases.findIndex(c => c.id === art.case_id && c.export_sha256 && c.export_sha256.toLowerCase() === shaLow);
      if (caseIdx < 0 && !packetDeclaredCustom) {
        caseIdx = curCases.findIndex(c => c.id === art.case_id && !c.custom && !c.embedded);
      }
      if (caseIdx < 0) {
        caseIdx = curCases.findIndex(c => c.id === art.case_id);
      }
      if (caseIdx >= 0) {
        const curCi = store.snapRef.current.ci;
        const curSha = store.snapRef.current.exportSha256 || '';
        const needSwitch = caseIdx !== curCi;
        if (needSwitch) {
          const opened = await store.openCase(caseIdx, { expectedSha, preserveHandoff: true });
          baseSwitched = true;
          if (!opened || opened.exportSha256.toLowerCase() !== expectedSha.toLowerCase()) {
            const msg = `Digest mismatch: packet requires export SHA-256 ${expectedSha}, but loaded "${art.case_id}" has ${opened?.exportSha256 || 'unknown'}. Refusing to select default failure.`;
            return await abortImport('SHA_MISMATCH', 'Investigation artifact digest mismatch', msg);
          }
        } else if (curSha.toLowerCase() !== expectedSha.toLowerCase()) {
          const msg = `Digest mismatch: packet requires export SHA-256 ${expectedSha}, but active "${art.case_id}" has ${curSha}. Refusing to select default failure.`;
          return await abortImport('SHA_MISMATCH', 'Investigation artifact digest mismatch', msg);
        }
      } else {
        const msg = `Base store "${art.case_id}" (SHA ${expectedSha.slice(0, 12)}…) is not hosted on this server and no embedded neutral base export was packaged in the JSON. Export with "Embed neutral base export" or open against a matching host.`;
        return await abortImport('BASE_MISSING', 'Matching base store unavailable', msg);
      }
    }

    // 2. If packet carries a generated RV32I probe delta, stage & import it atomically with full rollback handle!
    if (isProbePacket) {
      try {
        const committed = store.importProbeDelta({
          runId: packet.generated_probe.run_id,
          runDigest: packet.generated_probe.run_digest,
          asmSha256: packet.generated_probe.asm_sha256,
          name: packet.generated_probe.name,
          desc: packet.generated_probe.description,
          asm: packet.generated_probe.asm,
          qualifiers: packet.generated_probe.qualifiers,
          summary: packet.generated_probe.summary,
          delta: packet.generated_probe.delta,
        });
        if (!committed.deduplicated && committed.rollbackHandle) {
          probeRollbackHandle = committed.rollbackHandle;
        }
      } catch (err) {
        const msg = `Failed to hydrate generated probe "${packet.generated_probe.name}": ${err?.message || err}`;
        return await abortImport('PROBE_IMPORT_FAILED', 'Generated probe delta validation failed', msg);
      }
    }

    const ev = packet.immutable_evidence || {};

    // 3a. Verify claimed suite_summary counters against live restored graph when present!
    if (ev.suite_summary) {
      const ss = ev.suite_summary;
      const liveSummary = store.snapRef.current.testSummary || [];
      const liveMeta = store.snapRef.current.meta || {};
      const liveFailProgs = liveSummary.filter(t => t.fail_obs > 0).length;
      const liveTotalChecks = Number(liveMeta.total_obs ?? 0);
      const liveFailChecks = Number(liveMeta.fail_obs ?? 0);
      const livePassChecks = Number(liveMeta.pass_obs ?? 0);
      if (
        (ss.total_programs != null && Number(ss.total_programs) !== liveSummary.length)
        || (ss.failing_programs != null && Number(ss.failing_programs) !== liveFailProgs)
        || (ss.total_checks != null && Number(ss.total_checks) !== liveTotalChecks)
        || (ss.failing_checks != null && Number(ss.failing_checks) !== liveFailChecks)
        || (ss.passing_checks != null && Number(ss.passing_checks) !== livePassChecks)
      ) {
        const msg = `Suite summary mismatch: packet claims ${ss.failing_programs}/${ss.total_programs} failing programs and ${ss.failing_checks}/${ss.total_checks} failing checks (${ss.passing_checks} passed), but restored graph records ${liveFailProgs}/${liveSummary.length} failing programs and ${liveFailChecks}/${liveTotalChecks} failing checks (${livePassChecks} passed).`;
        return await abortImport('IMMUTABLE_FACT_MISMATCH', 'Claimed suite summary disagrees with restored graph', msg);
      }
    }

    // 3b. Resolve target observation semantically by obs_id and verify claimed immutable pin facts!
    const targetObsMeta = ev.observation;
    let selectedObs = null;
    const hasSenderPath = Array.isArray(ev.active_path) && ev.active_path.length > 1;
    if (targetObsMeta?.obs_id) {
      const hitObs = store.snapRef.current.failById.get(targetObsMeta.obs_id);
      if (!hitObs) {
        const msg = `Target observation "${targetObsMeta.obs_id}" does not exist in the restored graph. Refusing to fall back to default failure.`;
        return await abortImport('OBS_NOT_FOUND', 'Target observation missing', msg);
      }
      if (
        (targetObsMeta.out != null && hitObs.out !== targetObsMeta.out)
        || (targetObsMeta.edge != null && hitObs.edge !== targetObsMeta.edge)
        || (targetObsMeta.time_ns !== undefined && targetObsMeta.time_ns != null && Number(targetObsMeta.time_ns) !== Number(hitObs.time_ns))
        || (targetObsMeta.actual != null && normGraphVal(targetObsMeta.actual) !== normGraphVal(hitObs.actual))
        || (targetObsMeta.expected != null && normGraphVal(targetObsMeta.expected) !== normGraphVal(hitObs.expected))
        || (targetObsMeta.diff_mask !== undefined && normGraphVal(targetObsMeta.diff_mask) !== normGraphVal(hitObs.diff_mask))
      ) {
        const msg = `Immutable observation mismatch on "${targetObsMeta.obs_id}": packet claims ${targetObsMeta.out}@E${targetObsMeta.edge} (${targetObsMeta.time_ns ?? '?'} ns, ${targetObsMeta.actual} vs ${targetObsMeta.expected}), but restored graph records ${hitObs.out}@E${hitObs.edge} (${hitObs.time_ns ?? '?'} ns, ${hitObs.actual} vs ${hitObs.expected}).`;
        return await abortImport('IMMUTABLE_FACT_MISMATCH', 'Claimed observation values disagree with restored graph', msg);
      }
      const winRange = ev.window ? { start: ev.window.start_edge, end: ev.window.end_edge } : null;
      const selRes = store.selectObs(hitObs.n, { windowRange: winRange, omitInternalPath: !hasSenderPath });
      selectedObs = hitObs;

      // 4. Validate ordered relationship path, EVERY node property (line, mask, value, ref) & EVERY edge (via_kind, via_line, edge_uid, adjacency)
      if (hasSenderPath && selRes) {
        const bMap = selRes.byN;
        const resolvedIds = [];
        for (let idx = 0; idx < ev.active_path.length; idx++) {
          const step = ev.active_path[idx];
          let found = null;
          if (!isProbePacket && step.event_n != null) {
            const direct = bMap.get(step.event_n);
            if (direct && direct.signal === step.signal && direct.edge === step.edge) found = direct;
          } else {
            found = (step.event_n != null && bMap.has(step.event_n) && bMap.get(step.event_n).signal === step.signal && bMap.get(step.event_n).edge === step.edge)
              ? bMap.get(step.event_n)
              : selRes.rows.find(r => r.signal === step.signal && r.edge === step.edge && (step.kind == null || r.kind === step.kind));
          }
          if (!found) {
            const msg = `Cited path event "${step.signal} @ E${step.edge}${step.line != null ? ` L${step.line}` : ''}" does not exist on "${targetObsMeta.obs_id}".`;
            return await abortImport('RELATIONSHIP_MISSING', 'Cited causal relationship missing', msg);
          }
          if (step.kind != null && step.kind !== found.kind) {
            const msg = `Immutable path event kind mismatch on ${found.signal}@E${found.edge}: packet claims "${step.kind}", restored graph records "${found.kind}".`;
            return await abortImport('IMMUTABLE_FACT_MISMATCH', 'Claimed causal event kind disagrees with restored graph', msg);
          }
          if (step.line !== undefined && (step.line ?? null) !== (found.line ?? null)) {
            const msg = `Immutable source line mismatch on ${found.signal}@E${found.edge}: packet claims L${step.line}, restored graph records L${found.line}.`;
            return await abortImport('IMMUTABLE_FACT_MISMATCH', 'Claimed causal source line disagrees with restored graph', msg);
          }
          const graphRef = found.kind === 'pin_mismatch' ? (found.expected_value ?? found.ref_value) : found.ref_value;
          if (step.value !== undefined && normGraphVal(step.value) !== normGraphVal(found.value)) {
            const msg = `Immutable path value mismatch on ${found.signal}@E${found.edge}: packet claims ${step.value}, restored graph records ${found.value}.`;
            return await abortImport('IMMUTABLE_FACT_MISMATCH', 'Claimed causal event values disagree with restored graph', msg);
          }
          if (step.pre_value !== undefined && step.pre_value != null && normGraphVal(step.pre_value) !== normGraphVal(found.pre_value)) {
            const msg = `Immutable path pre_value mismatch on ${found.signal}@E${found.edge}: packet claims ${step.pre_value}, restored graph records ${found.pre_value}.`;
            return await abortImport('IMMUTABLE_FACT_MISMATCH', 'Claimed causal pre-value disagrees with restored graph', msg);
          }
          if (step.ref_value !== undefined && normGraphVal(step.ref_value) !== normGraphVal(graphRef)) {
            const msg = `Immutable path reference mismatch on ${found.signal}@E${found.edge}: packet claims ref=${step.ref_value}, restored graph records ${graphRef}.`;
            return await abortImport('IMMUTABLE_FACT_MISMATCH', 'Claimed causal event reference disagrees with restored graph', msg);
          }
          if (step.time_ns !== undefined && step.time_ns != null && Number(step.time_ns) !== Number(found.time_ns)) {
            const msg = `Immutable event timestamp mismatch on ${found.signal}@E${found.edge}: packet claims ${step.time_ns} ns, restored graph records ${found.time_ns} ns.`;
            return await abortImport('IMMUTABLE_FACT_MISMATCH', 'Claimed causal event timestamp disagrees with restored graph', msg);
          }
          if (step.bit_mask !== undefined && normGraphVal(step.bit_mask) !== normGraphVal(found.bit_mask)) {
            const msg = `Immutable bit_mask mismatch on ${found.signal}@E${found.edge}: packet claims ${step.bit_mask}, restored graph records ${found.bit_mask}.`;
            return await abortImport('IMMUTABLE_FACT_MISMATCH', 'Claimed causal bit mask disagrees with restored graph', msg);
          }
          if (idx === 0 && step.parent_n !== undefined && step.parent_n != null) {
            const msg = `Root event ${found.signal}@E${found.edge} cannot declare non-null parent_n=${step.parent_n}.`;
            return await abortImport('IMMUTABLE_FACT_MISMATCH', 'Claimed root event parent disagrees with restored graph', msg);
          }
          if (idx >= 1) {
            if (found.parent !== resolvedIds[idx - 1]) {
              const msg = `Cited CAUSED_BY link between ${ev.active_path[idx - 1].signal}@E${ev.active_path[idx - 1].edge} and ${step.signal}@E${step.edge} is missing in this store.`;
              return await abortImport('RELATIONSHIP_MISSING', 'Cited causal relationship missing', msg);
            }
            if (!isProbePacket && step.parent_n !== undefined && step.parent_n !== resolvedIds[idx - 1]) {
              const msg = `Claimed parent_n=${step.parent_n} on ${found.signal}@E${found.edge} disagrees with recorded parent ${resolvedIds[idx - 1]}.`;
              return await abortImport('IMMUTABLE_FACT_MISMATCH', 'Claimed causal parent ID disagrees with restored graph', msg);
            }
            if (step.via_kind !== undefined && (step.via_kind ?? null) !== (found.via_kind ?? null)) {
              const msg = `Causal edge kind mismatch on ${found.signal}@E${found.edge}: packet claims via_kind="${step.via_kind}", restored graph records "${found.via_kind}".`;
              return await abortImport('IMMUTABLE_FACT_MISMATCH', 'Claimed causal relationship type disagrees with restored graph', msg);
            }
            if (step.via_line !== undefined && (step.via_line ?? null) !== (found.via_line ?? null)) {
              const msg = `Causal guard line mismatch on ${found.signal}@E${found.edge}: packet claims via_line=L${step.via_line}, restored graph records L${found.via_line}.`;
              return await abortImport('IMMUTABLE_FACT_MISMATCH', 'Claimed causal guard line disagrees with restored graph', msg);
            }
            if (step.edge_uid != null && String(step.edge_uid) !== String(found.edge_uid || '')) {
              const msg = `Causal edge_uid mismatch on ${found.signal}@E${found.edge}: packet claims "${step.edge_uid}", restored graph records "${found.edge_uid}".`;
              return await abortImport('RELATIONSHIP_MISSING', 'Claimed causal edge UID disagrees with restored graph', msg);
            }
          }
          resolvedIds.push(found.n);
        }

        const tailId = resolvedIds[resolvedIds.length - 1];
        let expectedFocusId = tailId;
        if (ev.focus_event_n != null) {
          const focusStep = ev.active_path.findIndex(x => x.event_n === ev.focus_event_n);
          if (focusStep < 0) {
            const msg = `Claimed focus_event_n=${ev.focus_event_n} does not match any event in the declared active_path.`;
            return await abortImport('IMMUTABLE_FACT_MISMATCH', 'Claimed focus event missing from causal path', msg);
          }
          expectedFocusId = resolvedIds[focusStep];
        }
        if (ev.focus_line != null && (bMap.get(expectedFocusId)?.line ?? null) !== ev.focus_line) {
          const msg = `Claimed focus_line L${ev.focus_line} disagrees with restored focus event line L${bMap.get(expectedFocusId)?.line}.`;
          return await abortImport('IMMUTABLE_FACT_MISMATCH', 'Claimed focus line disagrees with restored graph', msg);
        }

        // Apply exact alternate/non-default branch to synchronously updated observation state AND verify it stuck!
        const applied = store.showEventPath(tailId, expectedFocusId, { source: 'handoff_restored' });
        const appliedIds = (applied?.path || []).map(e => e.n);
        const idsMatch = appliedIds.length === resolvedIds.length && appliedIds.every((id, i) => id === resolvedIds[i]);
        if (!idsMatch || applied?.focus !== expectedFocusId) {
          const msg = `Restored path [${appliedIds.join(',')}] / focus ${applied?.focus} did not match requested path [${resolvedIds.join(',')}] / focus ${expectedFocusId}.`;
          return await abortImport('PATH_RESTORE_MISMATCH', 'Could not restore sender causal branch', msg);
        }
      }

      if (winRange) store.setWaveWindow(winRange.start, winRange.end);
      if (ev.display_mode === 'wave' || ev.display_mode === 'cone') setTimingMode(ev.display_mode);
      setShowCtx(Boolean(ev.show_edge_context));
    }

    // 5. Independently validate oracle & replay stimulus file hashes against local host files (NEVER mark incomplete or 503 as verified!)
    let fileHashesNote = isProbePacket
      ? 'generated probe assembly SHA-256 verified'
      : 'source/stimulus file hashes not independently checked on static/custom host';
    const claimedOracle = packet.oracle || {};
    const claimedStim = packet.reproduction?.stimulus_hashes || {};
    if (store.agent?.local && !packetDeclaredCustom && matchedHostedArchived && !isProbePacket && targetObsMeta?.test) {
      try {
        const sr = await fetch(resolveAsset(`api/stimulus?case=${encodeURIComponent(art.case_id)}&test=${encodeURIComponent(targetObsMeta.test)}`), { cache: 'no-store' });
        if (!sr.ok) {
          fileHashesNote = `local provenance endpoint unavailable (HTTP ${sr.status}; host file digests not verified)`;
        } else {
          const hostStim = await sr.json();
          const pairs = [
            ['oracle.reference_rtl_sha256', claimedOracle.reference_rtl_sha256, hostStim.oracle?.reference_rtl_sha256],
            ['oracle.dut_rtl_sha256', claimedOracle.dut_rtl_sha256, hostStim.oracle?.dut_rtl_sha256],
            ['oracle.config_sha256', claimedOracle.config_sha256, hostStim.oracle?.config_sha256],
            ['oracle.probe_tb_sha256', claimedOracle.probe_tb_sha256, hostStim.oracle?.probe_tb_sha256],
            ['reproduction.stimulus_hashes.pins_fst_sha256', claimedStim.pins_fst_sha256, hostStim.stimulus?.pins_fst_sha256],
            ['reproduction.stimulus_hashes.run_ys_sha256', claimedStim.run_ys_sha256, hostStim.stimulus?.run_ys_sha256],
            ['reproduction.stimulus_hashes.hex_sha256', claimedStim.hex_sha256, hostStim.stimulus?.hex_sha256],
          ];
          for (const [label, want, got] of pairs) {
            if (!want) continue;
            if (!isValidFullSha256(want) || !got || String(want).toLowerCase() !== String(got).toLowerCase()) {
              const msg = `Provenance hash mismatch for ${label}: packet claims "${want}", but host file digest is "${got || 'unavailable'}".`;
              return await abortImport('PROVENANCE_MISMATCH', 'Claimed oracle/stimulus file digest mismatch', msg);
            }
          }
          const missingOracle = [];
          for (const [k, want, got] of [
            ['reference_rtl_sha256', claimedOracle.reference_rtl_sha256, hostStim.oracle?.reference_rtl_sha256],
            ['dut_rtl_sha256', claimedOracle.dut_rtl_sha256, hostStim.oracle?.dut_rtl_sha256],
            ['config_sha256', claimedOracle.config_sha256, hostStim.oracle?.config_sha256],
          ]) {
            if (!isValidFullSha256(want) || !isValidFullSha256(got)) missingOracle.push(k);
          }
          const missingReplay = [];
          for (const [k, want, got] of [
            ['pins_fst_sha256', claimedStim.pins_fst_sha256, hostStim.stimulus?.pins_fst_sha256],
            ['run_ys_sha256', claimedStim.run_ys_sha256, hostStim.stimulus?.run_ys_sha256],
          ]) {
            if (!isValidFullSha256(want) || !isValidFullSha256(got)) missingReplay.push(k);
          }
          if (missingOracle.length === 0 && missingReplay.length === 0) {
            fileHashesNote = 'host oracle & stimulus file SHA-256 verified';
          } else if (missingOracle.length === 0 && missingReplay.length > 0) {
            fileHashesNote = `host oracle file SHA-256 verified; archived replay incomplete (missing ${missingReplay.join(', ')})`;
          } else {
            fileHashesNote = `incomplete local file provenance (missing ${[...missingOracle, ...missingReplay].join(', ')})`;
          }
        }
      } catch {
        fileHashesNote = 'local provenance endpoint unavailable (host file digests could not be fetched)';
      }
    }

    // 6. Validate all observation-scoped judgments (binding edge_uid, effect_event_n, scope, and graph-authoritative values!)
    const notes = packet.investigator_notes || {};
    const restoredJudgments = [];
    for (const j of notes.scoped_judgments || []) {
      const check = validateJudgmentInGraph(store, j, { isReindexedProbe: isProbePacket });
      if (!check.ok) {
        return await abortImport('RELATIONSHIP_MISSING', 'Scoped judgment validation failed', check.reason);
      }
      restoredJudgments.push(buildVerifiedJudgmentRecord(j, check.obsN, check.hit));
    }

    // 7. Re-execute canonical named read-only Relate Cypher queries:
    //    - Bind query text strictly to mods.Q[query_key] (rejects unrelated read-only substitutions!)
    //    - Resolve semantic obs_id strictly (NEVER fall back to numeric n on unresolved obs_id!)
    //    - Compare BOTH row count AND projected content digest (result_sha256)!
    const mods = store.modsRef.current;
    const queryResults = [];
    for (const nq of ev.named_queries || []) {
      const cy = String(nq.cypher || '').trim();
      const writeCheck = mods?.detectCypherWriteClause ? mods.detectCypherWriteClause(cy) : null;
      if (!cy || writeCheck?.blocked || /\b(CREATE|MERGE|SET|DELETE|DETACH|REMOVE|DROP|FOREACH)\b/i.test(cy)) {
        queryResults.push({ name: nq.name, ok: false, error: writeCheck?.reason || 'Rejected non-read-only or empty query' });
        continue;
      }
      const canonicalCypher = (nq.query_key && mods?.Q?.[nq.query_key]) ? String(mods.Q[nq.query_key]).trim() : null;
      if (!canonicalCypher || cy !== canonicalCypher) {
        queryResults.push({
          name: nq.name,
          ok: false,
          error: !canonicalCypher
            ? `Unrecognized named query_key "${nq.query_key || 'none'}"; refusing to credit ad-hoc query as verified receipt`
            : `Query Cypher text does not match canonical "${nq.query_key}" definition`,
        });
        continue;
      }
      const boundParams = { ...(nq.params || {}) };
      if (boundParams.obs_id != null) {
        const resolvedObs = store.snapRef.current.failById.get(boundParams.obs_id);
        if (!resolvedObs) {
          queryResults.push({
            name: nq.name,
            ok: false,
            error: `Unresolved semantic parameter obs_id "${boundParams.obs_id}" (refusing numeric fallback)`,
          });
          continue;
        }
        boundParams.n = resolvedObs.n;
      }
      const t0 = performance.now();
      try {
        const rows = store.runQuery(`Handoff query: ${nq.name}`, canonicalCypher, Object.keys(boundParams).length ? boundParams : undefined);
        const claimedCount = nq.expected_rows ?? nq.row_count ?? null;
        if (claimedCount != null && Number(claimedCount) !== rows.length) {
          queryResults.push({
            name: nq.name,
            ok: false,
            rows: rows.length,
            expectedRows: Number(claimedCount),
            error: `Row count mismatch: packet claimed ${claimedCount}, live graph returned ${rows.length}`,
            ms: performance.now() - t0,
          });
          continue;
        }
        if (nq.result_sha256 != null) {
          const gotDigest = computeNamedQueryDigest(nq.query_key, rows, store.snapRef.current.failByN);
          if (!gotDigest || gotDigest.toLowerCase() !== String(nq.result_sha256).toLowerCase()) {
            queryResults.push({
              name: nq.name,
              ok: false,
              rows: rows.length,
              error: `Projected result content digest mismatch (expected ${String(nq.result_sha256).slice(0, 12)}…, got ${String(gotDigest || 'none').slice(0, 12)}…)`,
              ms: performance.now() - t0,
            });
            continue;
          }
        }
        const hasExpectation = claimedCount != null || nq.result_sha256 != null;
        queryResults.push({
          name: nq.name,
          ok: true,
          checkedExpectation: hasExpectation,
          rows: rows.length,
          expectedRows: claimedCount,
          ms: performance.now() - t0,
        });
      } catch (err) {
        queryResults.push({ name: nq.name, ok: false, checkedExpectation: true, error: String(err?.message || err), ms: performance.now() - t0 });
      }
    }

    const failedQueries = queryResults.filter(x => !x.ok);
    if (failedQueries.length > 0) {
      const detail = failedQueries.map(q => `${q.name}: ${q.error}`).join('; ');
      return await abortImport(
        'CYPHER_CHECK_MISMATCH',
        'Bound Relate Cypher verification failed',
        `Cypher verification failed (${failedQueries.length}/${queryResults.length} failed): ${detail}`,
        { queryResults }
      );
    }

    const verifiedQueries = queryResults.filter(x => x.ok && x.checkedExpectation);
    const uncheckedQueries = queryResults.filter(x => x.ok && !x.checkedExpectation);
    const cypherSummary = uncheckedQueries.length > 0
      ? `${verifiedQueries.length}/${verifiedQueries.length} Cypher expectations matched (+${uncheckedQueries.length} executed without sender expectation)`
      : `${verifiedQueries.length}/${queryResults.length} Cypher checks matched`;

    // 8. All checks passed! Commit investigator notes under exact evidence scope key.
    const activeCaseNow = store.snapRef.current.cases[store.snapRef.current.ci];
    const probeRecNow = selectedObs ? store.snapRef.current.generatedTests?.get(selectedObs.test) : null;
    const scopeKey = evidenceScopeKey(activeCaseNow, expectedSha, selectedObs, probeRecNow);
    const archiveOnly = !store.snapRef.current.sessionTainted && !store.snapRef.current.generatedTests?.size;
    const restoredWorkflow = restoreWorkflowProvenance(
      packet.workflow_provenance, activeCaseNow, archiveOnly ? expectedSha : null,
      (query, params) => store.runQuery('Receiver local citation check', query, params),
      store.agent?.workflowRole !== 'DV',
    );
    store.setImportedWorkflowByScope(previous => ({ ...previous, [scopeKey]: restoredWorkflow }));
    store.setRuledBranches(restoredJudgments);
    store.setHandoffNotesForScope(scopeKey, {
      disposition: notes.disposition || 'needs_rtl_review',
      hypothesis: notes.hypothesis || '',
      questionForRtl: notes.question_for_rtl || '',
      checksPerformed: Array.isArray(notes.checks_performed) ? notes.checks_performed : [],
      remainingAssumptions: Array.isArray(notes.remaining_assumptions) ? notes.remaining_assumptions : [],
    });
    store.setHandoffBriefForScope(scopeKey, {
      sha: expectedSha,
      shaVerified: true,
      fileHashesNote,
      pathSuppliedBySender: hasSenderPath,
      disposition: notes.disposition || 'needs_rtl_review',
      hypothesis: notes.hypothesis || '',
      questionForRtl: notes.question_for_rtl || '',
      checksPerformed: notes.checks_performed || [],
      remainingAssumptions: notes.remaining_assumptions || [],
      oracleLabel: packet.oracle?.label || packet.oracle?.type || '',
      replayCommand: packet.reproduction?.replay_command || '',
    });

    if (selectedObs) {
      setDesk('classic');
      setViewState('debug');
    } else {
      setDesk('classic');
      setViewState('overview');
    }

    return {
      ok: true,
      queryResults,
      message: `Verified full SHA ${expectedSha.slice(0, 12)}… and restored ${selectedObs ? selectedObs.id : art.case_id}${packet.generated_probe ? ` + probe ${packet.generated_probe.name}` : ''} (${restoredJudgments.length} scoped judgment(s), ${cypherSummary}; ${fileHashesNote}).`,
    };
  }, [store]);

  const dvStateReady = store.workflowState?.case_id === store.activeCase?.id && store.workflowStateRole === 'DV';
  const dvQueryCount = store.qlog.filter(q => q.roleScope === 'dv').length;

  return (
    <MotionConfig reducedMotion="user">
      <div className="app-shell">
        <Header
          deskMode={desk}
          onSwitchDesk={handleSwitchDesk}
          onExportHandoff={() => setHandoffModal({ open: true, mode: 'export', obs: null, includeInternalPath: desk === 'rtl' })}
          dvQueryCount={dvQueryCount}
          view={view}
          onSetView={setView}
          cases={store.cases}
          ci={store.ci}
          onSelectCase={idx => {
            hydratedHandoffRef.current = { active: false, caseId: null, obsId: null };
            pendingRtlBranchRef.current = null;
            pendingRtlEventRef.current = null;
            setSelectedClusterId('');
            setSelectedBugId('');
            const p = new URLSearchParams(location.search);
            for (const k of HANDOFF_ONLY_PARAMS) p.delete(k);
            p.delete('obs');
            p.delete('obsId');
            p.delete('branch');
            p.delete('ev');
            p.delete('win');
            p.delete('cluster');
            p.delete('bug');
            const nextCase = store.cases[idx];
            if (nextCase?.id) p.set('case', nextCase.id);
            history.replaceState(null, '', `?${p.toString()}`);
            store.setHandoffError(null);
            store.openCase(idx);
          }}
          reveal={store.reveal}
          onToggleReveal={store.setReveal}
          totalQueries={store.totalQueries}
          queryBump={store.queryBump}
          queriesOpen={queriesOpen}
          onToggleQueries={() => {
            if (demoOpen && !queriesOpen) return openDemoQueries();
            if (desk !== 'dv' || dvStateReady) setQueriesOpen(v => !v);
          }}
          onStartTour={() => { if (demoOpen) closeDemo(false); setDesk('classic'); setTourOpen(true); }}
          ready={store.ready}
          activeCase={store.activeCase}
          onBackHome={demoRequested && onBackHome ? () => { closeDemo(false); onBackHome(); } : onBackHome}
          onOpenImportPacket={() => setHandoffModal({ open: true, mode: 'import', obs: null, includeInternalPath: true })}
          modelControl={store.ready ? <ModelPanel open={modelPanelOpen} setOpen={setModelPanelOpen} agent={store.agent} onStatus={store.applyModelStatus} /> : null}
        />

        {store.agent?.selftest && (store.agent.selftest.state === 'running' || store.agent.selftest.state === 'failed') && (
          <div
            id="selftest-status-banner"
            role={store.agent.selftest.state === 'failed' ? 'alert' : 'status'}
            style={{
              padding: '6px 16px',
              fontSize: 12,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              background: store.agent.selftest.state === 'failed' ? 'var(--wrong-tint)' : 'var(--path-tint)',
              color: store.agent.selftest.state === 'failed' ? 'var(--wrong-ink)' : 'var(--path-ink)',
              borderBottom: '1px solid var(--rule)',
            }}
          >
            <span>
              {store.agent.selftest.state === 'running'
                ? `Background container self-test running${store.agent.selftest.current_step ? ` (${store.agent.selftest.current_step})` : ''}… UI is ready to use.`
                : `Container self-test failed (${store.agent.selftest.failed_step || 'check'}): ${store.agent.selftest.error || 'see container logs'}. UI remains available.`}
            </span>
          </div>
        )}

        <main className="app-main">
          {/* Persistent single-instance GraphHost — NEVER unmounted on view switch so explorer.js stays clean */}
          <GraphHost
            visible={store.ready && desk === 'classic' && view === 'graph'}
            store={store}
            focusRequest={graphFocus}
            onFocusHandled={() => setGraphFocus(null)}
            onOpenInDebugger={openGraphTargetInDebugger}
            onInspectQuery={idx => openQueriesAt(idx)}
          />

          {store.ready && desk === 'role' && (
            <div className="view-frame">
              <RolePicker store={store} onSelectRole={handleSelectRole} />
            </div>
          )}

          {store.ready && desk === 'dv' && !dvStateReady && (
            <div className="desk-body" role="status">
              <p>{store.workflowLoading ? 'Loading the DV workspace for this case…' : 'The DV workspace for this case is unavailable. Reload it to continue.'}</p>
              {!store.workflowLoading && <button type="button" className="btn sm"
                onClick={() => store.refreshWorkflowState({ role: 'DV', force: true })}>Reload DV workspace</button>}
            </div>
          )}
          {store.ready && desk === 'dv' && dvStateReady && (
            <div className="view-frame">
              <DvDesk
                store={store}
                step={dvStep}
                onSetStep={setDvStep}
                boardView={dvBoardView}
                onSetBoardView={setDvBoardView}
                selectedClusterId={selectedClusterId}
                onSelectClusterId={setSelectedClusterId}
                actor={dvActor}
                onSetActor={setDvActor}
                onBackRoles={() => setDesk('role')}
                onSwitchDesk={handleSwitchDesk}
              />
            </div>
          )}

          {store.ready && desk === 'rtl' && (
            <div className="view-frame">
              <RtlDesk
                key={JSON.stringify([store.activeCase?.uiKey || store.activeCase?.id, store.exportSha256, store.failByN.get(store.sel)?.id])}
                store={store}
                drafts={verdictDrafts.current}
                onBackDebug={store.agent?.workflowRole === 'DV' ? undefined : () => setView('debug')}
                onFileForObservation={(clusterId, obsId) => {
                  const cluster = store.dvClusters.find(row => row.cluster_id === clusterId && row.obs_ids?.includes(obsId));
                  if (!cluster) return;
                  returnToVerdict.current = { caseKey: store.activeCase?.uiKey || store.activeCase?.id, obsId };
                  setSelectedClusterId(cluster.cluster_id);
                  setDvStep('file');
                  setActingRole('DV');
                  setDesk('dv');
                  store.refreshWorkflowState({ role: 'DV', force: true });
                }}
                incomingModelClaim={verdictModelClaim}
                onConsumeModelClaim={() => setVerdictModelClaim(null)}
                step={rtlStep}
                onSetStep={setRtlStep}
                timingMode={rtlDiagramMode}
                onSetTimingMode={setRtlDiagramMode}
                selectedBugId={selectedBugId}
                onSelectBugId={setSelectedBugId}
                actor={rtlActor}
                onSetActor={setRtlActor}
                onBackRoles={() => setDesk('role')}
              />
            </div>
          )}

          {store.ready && desk === 'classic' && view !== 'graph' && (
            <AnimatePresence mode="wait">
              {view === 'overview' && (
                <motion.div
                  key="overview"
                  className="view-frame"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={VIEW_TRANSITION}
                >
                  <TriageView
                    store={store}
                    onOpenRtl={() => openRtlAtLine(rtlSavedLine)}
                    onOpenDebug={() => setView('debug')}
                    onOpenFailure={openFailureInDebugger}
                    onOpenWriteOccurrence={openGraphTargetInDebugger}
                    onOpenGraph={() => setView('graph')}
                    onInspectQuery={idx => openQueriesAt(idx)}
                    onOpenTestModal={() => setTestModalOpen(true)}
                    onOpenHandoffForObs={(obsObj, opts = {}) => setHandoffModal({
                      open: true,
                      mode: 'export',
                      obs: obsObj,
                      includeInternalPath: opts.includeInternalPath ?? false,
                    })}
                    onOpenImportPacket={() => setHandoffModal({ open: true, mode: 'import', obs: null, includeInternalPath: true })}
                  />
                </motion.div>
              )}

              {view === 'rtl' && (
                <motion.div
                  key="rtl"
                  className="view-frame"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={VIEW_TRANSITION}
                >
                  <RtlSourceView
                    store={store}
                    jumpTargetLine={rtlJumpLine}
                    savedLine={rtlSavedLine}
                    onRememberLine={ln => setRtlSavedLine(ln)}
                    onJumpHandled={() => setRtlJumpLine(null)}
                    onInspectLineInDebugger={openRtlLineInDebugger}
                    onOpenDebug={() => setView('debug')}
                    onOpenGraph={() => setView('graph')}
                  />
                </motion.div>
              )}

              {view === 'debug' && (
                <motion.div
                  key="debug"
                  className="view-frame"
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={VIEW_TRANSITION}
                >
                  <DebuggerView
                    store={store}
                    onLoadModelClaim={(proposal, validation, hypothesis) => {
                      setVerdictModelClaim({ proposal, validation, hypothesis, caseId: store.activeCase?.id, obsId: store.failByN.get(store.sel)?.id });
                      setActingRole('RTL');
                      setSelectedBugId('');
                      setQueriesOpen(false);
                      store.refreshWorkflowState({ role: 'RTL', force: true });
                      setDesk('rtl');
                      setRtlStep('verdict');
                    }}
                    onBackOverview={() => setView('overview')}
                    onOpenRtlAtLine={openRtlAtLine}
                    onOpenGraphFocus={ev => { setGraphFocus(ev); setView('graph'); }}
                    onInspectQuery={idx => openQueriesAt(idx)}
                    walkthroughActive={demoOpen}
                    onStartDemo={demoAvailable && !demoOpen && !store.activeHandoffBrief ? startDemoFromAnswer : undefined}
                    onOpenOriginQuery={() => {
                      if (demoOpen) return openDemoQueries();
                      setQueryPresetKey(key => key + 1);
                      openQueriesAt();
                    }}
                    onOpenModel={() => setModelPanelOpen(true)}
                    onOpenTestModal={() => setTestModalOpen(true)}
                    onOpenHandoff={(obsObj, opts = {}) => demoOpen ? openDemoHandoff() : setHandoffModal({
                      open: true,
                      mode: 'export',
                      obs: obsObj,
                      includeInternalPath: opts.includeInternalPath ?? true,
                    })}
                    timingMode={timingMode}
                    onSetTimingMode={setTimingMode}
                    showCtx={showCtx}
                    onSetShowCtx={setShowCtx}
                    pendingQuestion={pendingQuestion}
                    onPendingQuestionConsumed={() => setPendingQuestion(null)}
                    autoGuidedTrace={autoGuidedTrace}
                    onAutoGuidedConsumed={() => setAutoGuidedTrace(false)}
                  />
                </motion.div>
              )}
            </AnimatePresence>
          )}
        </main>

        {/* Loading Overlay */}
        <AnimatePresence>
          {store.loader.visible && (
            <motion.div
              id="loader"
              className="loader-overlay"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.16 }}
            >
              <div className="loader-card">
                <p className="loader-title" role="status">{store.loader.title}</p>
                <ol className="loader-steps">
                  {store.loader.steps.map((s, i) => (
                    <li key={i}><b>{fmt(s.n)}</b><span>{s.label}</span></li>
                  ))}
                </ol>
                {store.loader.error && (
                  <div style={{ marginTop: 14, display: 'grid', gap: 10 }}>
                    <p style={{ margin: 0, fontSize: 12.5, color: 'var(--wrong-ink)' }}>{store.loader.error}</p>
                    <button type="button" className="btn sm primary" onClick={store.boot}>Retry</button>
                  </div>
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        <QueriesDrawer
          key={queryPresetKey}
          open={queriesOpen}
          onClose={closeQueries}
          store={store}
          highlightIndex={highlightQueryIdx}
          desk={desk === 'dv' ? 'dv' : desk === 'rtl' ? 'rtl' : 'classic'}
          onOpenRtl={desk === 'rtl' ? () => openRtlAtLine(rtlSavedLine) : undefined}
          onOpenGraph={desk === 'rtl' ? () => setView('graph') : undefined}
          onOpenClassicDebug={desk === 'rtl' ? () => setView('debug') : undefined}
          onOpenImportPacket={desk === 'rtl' ? () => setHandoffModal({ open: true, mode: 'import', obs: null, includeInternalPath: true }) : undefined}
          reveal={store.reveal}
          onToggleReveal={desk === 'rtl' ? store.setReveal : undefined}
          theme={theme}
          onToggleTheme={desk === 'rtl' ? toggleTheme : undefined}
          onStartTour={desk === 'rtl' ? () => { setDesk('classic'); setTourOpen(true); } : undefined}
        />

        <TestcaseModal
          open={testModalOpen}
          onClose={closeTestModal}
          store={store}
          onOpenFailure={openFailureInDebugger}
        />

        <HandoffModal
          walkthroughActive={demoOpen}
          open={handoffModal.open}
          mode={handoffModal.mode}
          onClose={closeHandoffModal}
          store={store}
          targetObs={handoffModal.obs}
          includeInternalPathDefault={handoffModal.includeInternalPath}
          displayMode={timingMode}
          showEdgeContext={showCtx}
          onImportedPacket={handleImportPacket}
          actingRole={desk === 'rtl' ? 'RTL' : desk === 'dv' ? 'DV' : actingRole}
          actingActor={(desk === 'rtl' || (desk === 'classic' && actingRole === 'RTL')) ? rtlActor : dvActor}
          selectedBugId={selectedBugId}
          restrictToDv={desk === 'dv' || store.agent?.workflowRole === 'DV'}
        />

        {demoOpen && <CaseWalkthrough store={store} onClose={closeDemo} startAtAnswer={demoFromAnswer}
          onOpenQueries={openDemoQueries} onCloseQueries={closeQueries} queriesOpen={queriesOpen}
          onOpenHandoff={openDemoHandoff} onCloseHandoff={closeHandoffModal} handoffOpen={handoffModal.open}
          onReveal={(enabled = true) => store.setReveal(enabled)} />}
        <SpotlightTour
          open={tourOpen}
          onClose={closeTour}
          store={store}
          onSetView={setView}
          onJumpRtlLine={ln => setRtlJumpLine(ln)}
        />
      </div>
    </MotionConfig>
  );
}
