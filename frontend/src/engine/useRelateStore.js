import { formatAuditedGuard, replayInputTrace, traceArchiveContext } from './traceEvidence.js';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  classifyEventDelta, fetchCaseDataWithDigest, fmt, hexv, isValidFullSha256, loadGeistFontsDeferred, loadRuntimeModules, normalizeAsm, plural, resolveAsset, sha256Hex, sha256HexSync, strip,
} from './runtime.js';
import { computeNamedQueryDigest, evidenceScopeKey } from './handoff.js';

const EMPTY_HANDOFF_NOTES = Object.freeze({
  disposition: 'needs_rtl_review',
  hypothesis: '',
  questionForRtl: '',
  checksPerformed: [],
  remainingAssumptions: [],
});

function baseRunKey(caseId, sha256) {
  const cid = String(caseId || '').trim();
  const sha = String(sha256 || '').trim().toLowerCase();
  if (!cid || !isValidFullSha256(sha)) return '';
  return `${cid}::${sha}`;
}

function pickEarliestFailRow(obsRows) {
  const failing = (obsRows || []).filter(r => !!r[12]);
  if (!failing.length) return null;
  // Chronological earliest edge first; stable tie-break by obs.n (follows comparator output declaration order)
  failing.sort((a, b) => (Number(a[6]) - Number(b[6])) || (Number(a[0]) - Number(b[0])));
  return failing[0];
}

function buildRunResultFromRecord(rec, { deduplicated = false } = {}) {
  const sum = rec?.summary || { total_obs: 0, fail_obs: 0, pass_obs: 0, passed: true, first_fail: null };
  return {
    ok: true,
    deduplicated,
    run_id: rec?.runId || sum.run_id || '',
    run_digest: rec?.runDigest || sum.run_digest || '',
    asm_sha256: rec?.asmSha256 || '',
    total_obs: sum.total_obs ?? 0,
    fail_obs: sum.fail_obs ?? 0,
    pass_obs: sum.pass_obs ?? 0,
    passed: (sum.fail_obs ?? 0) === 0,
    first_fail: sum.first_fail ?? null,
    summary: sum,
  };
}

function rankSuspects(rows) {
  const out = [];
  let i = 0;
  while (i < rows.length) {
    let j = i;
    const same = (a, b) => a.ef * a.ef * (b.ef + b.ep) === b.ef * b.ef * (a.ef + a.ep);
    while (j + 1 < rows.length && same(rows[i], rows[j + 1])) j++;
    for (let k = i; k <= j; k++) out.push({ ...rows[k], best: i + 1, worst: j + 1 });
    i = j + 1;
  }
  return out;
}

function groupSharedWrites(rows, fByN) {
  const map = new Map();
  for (const r of rows || []) {
    const obs = fByN.get(r.obs_n);
    if (!obs) continue;
    const key = `${r.line}:${r.signal}`;
    if (!map.has(key)) {
      map.set(key, {
        line: r.line,
        code: r.code,
        signal: r.signal,
        pass_reads: r.pass_reads ?? 0,
        total_fails: 0,
        diff_obs: new Set(),
        _progMap: new Map(),
      });
    }
    const g = map.get(key);
    if (r.delta === 'different') g.diff_obs.add(obs.n);
    let p = g._progMap.get(obs.test);
    if (!p) {
      p = {
        test: obs.test,
        fails: 0,
        rep_obs: obs.n,
        rep_event: r.rep_event,
        first_edge: obs.edge,
        _obsSet: new Set(),
      };
      g._progMap.set(obs.test, p);
    }
    if (!p._obsSet.has(obs.n)) {
      p._obsSet.add(obs.n);
      p.fails += 1;
      g.total_fails += 1;
      if (obs.edge < p.first_edge || (obs.edge === p.first_edge && obs.n < p.rep_obs)) {
        p.first_edge = obs.edge;
        p.rep_obs = obs.n;
        p.rep_event = r.rep_event;
      }
    }
  }
  return [...map.values()]
    .map(g => ({
      line: g.line,
      code: g.code,
      signal: g.signal,
      pass_reads: g.pass_reads,
      total_fails: g.total_fails,
      diff_fails: g.diff_obs.size,
      programs: [...g._progMap.values()]
        .map(({ _obsSet, ...rest }) => rest)
        .sort((a, b) => b.fails - a.fails || a.first_edge - b.first_edge || a.test.localeCompare(b.test)),
    }))
    .sort((a, b) => b.total_fails - a.total_fails || b.diff_fails - a.diff_fails || b.programs.length - a.programs.length || a.pass_reads - b.pass_reads || a.line - b.line);
}

export function useRelateStore(initialWorkflowRole = 'DV') {
  const modsRef = useRef(null);
  const dbRef = useRef(null);
  const runRef = useRef(null);
  const loadTokenRef = useRef(0);
  const qlogRef = useRef([]);
  const qbuildRef = useRef([]);
  const lineMetricsCacheRef = useRef(new Map());
  const graphCacheRef = useRef(null);
  const excludedLinesRef = useRef(new Set());
  const cfRawRef = useRef(null);
  const refRequestRef = useRef(null);
  const savedRunsByBaseRef = useRef(new Map());
  const hostedCaseShaCacheRef = useRef(new Map());
  const appliedRunIdsRef = useRef(new Set());
  const inFlightRunsRef = useRef(new Map());
  const exportSha256Ref = useRef('');
  const baseExportTextRef = useRef('');
  const serverOnlineRef = useRef(false);
  const workspaceCasesRef = useRef(new Set());

  const [ready, setReady] = useState(false);
  const [loader, setLoader] = useState(() => ({
    visible: !(typeof window !== 'undefined' && window.__rtlBoot?.preloadedDb),
    title: 'Starting Relate…',
    steps: [],
    error: null,
  }));
  const [cases, setCases] = useState([]);
  const [ci, setCi] = useState(-1);
  const [exportSha256, setExportSha256] = useState('');
  const [counts, setCounts] = useState({ nodes: 0, rels: 0 });
  const [buildMs, setBuildMs] = useState(0);
  const [queryBump, setQueryBump] = useState(0);

  // Active case graph projections
  const [data, setData] = useState(null);
  const [meta, setMeta] = useState(null);
  const [lines, setLines] = useState([]);
  const [textMap, setTextMap] = useState(() => new Map());
  const [testSummary, setTestSummary] = useState([]);
  const [fails, setFails] = useState([]);
  const [failByN, setFailByN] = useState(() => new Map());
  const [failById, setFailById] = useState(() => new Map());
  const [suspects, setSuspects] = useState([]);
  const [susByLine, setSusByLine] = useState(() => new Map());
  const [failLines, setFailLines] = useState(() => new Map());
  const [sharedWrites, setSharedWrites] = useState([]);
  const [sharedWritesRowCount, setSharedWritesRowCount] = useState(null);
  const [sharedWritesDigest, setSharedWritesDigest] = useState(null);
  const [sharedWritesQueryIndex, setSharedWritesQueryIndex] = useState(null);
  const [schema, setSchema] = useState({});
  const [rankQueryIndex, setRankQueryIndex] = useState(0);
  const [generatedTests, setGeneratedTests] = useState(() => new Map());

  // Selected observation & causal path state
  const [sel, setSel] = useState(null);
  const [chain, setChain] = useState([]);
  const [allObsCauses, setAllObsCauses] = useState([]);
  const [byN, setByN] = useState(() => new Map());
  const [kids, setKids] = useState(() => new Map());
  const [touchByLine, setTouchByLine] = useState(() => new Map());
  const [path, setPath] = useState([]);
  const [pathSource, setPathSource] = useState('auto_default'); // auto_default | user_selected | handoff_restored | omitted_by_handoff
  const [targetEvent, setTargetEvent] = useState(null);
  const [focus, setFocus] = useState(null);
  const [wave, setWave] = useState(() => new Map());
  const [waveWindow, setWaveWindowState] = useState(null); // { start, end }
  const [waveRangeRows, setWaveRangeRows] = useState([]);
  const [waveBounds, setWaveBounds] = useState(null);
  const [askedLines, setAskedLines] = useState(null);
  const [heroTrace, setHeroTrace] = useState(null);

  // Scoped investigator judgments & evidence-scoped DV->RTL handoff notes (strictly separated from immutable facts; empty until recorded!)
  const [ruledBranches, setRuledBranches] = useState([]);
  const [dvHandoffByScope, setDvHandoffByScope] = useState(() => ({}));
  const [importedWorkflowByScope, setImportedWorkflowByScope] = useState({});
  const [handoffBriefByScope, setHandoffBriefByScope] = useState({});
  const [handoffError, setHandoffError] = useState(null);
  const [sessionTainted, setSessionTainted] = useState(false);
  const [sessionTaintReason, setSessionTaintReason] = useState('');

  const taintSession = useCallback((reason) => {
    const msg = String(reason || 'In-tab graph was mutated directly.');
    snapRef.current.sessionTainted = true;
    snapRef.current.sessionTaintReason = msg;
    setSessionTainted(true);
    setSessionTaintReason(msg);
  }, []);

  const getHandoffNotes = useCallback((scopeKey) => {
    if (!scopeKey) return EMPTY_HANDOFF_NOTES;
    return dvHandoffByScope[scopeKey] || EMPTY_HANDOFF_NOTES;
  }, [dvHandoffByScope]);

  const setHandoffNotesForScope = useCallback((scopeKey, updater) => {
    if (!scopeKey) return;
    setDvHandoffByScope(prev => {
      const cur = prev[scopeKey] || EMPTY_HANDOFF_NOTES;
      const next = typeof updater === 'function' ? updater(cur) : { ...EMPTY_HANDOFF_NOTES, ...(updater || {}) };
      return { ...prev, [scopeKey]: next };
    });
  }, []);

  const currentScopeKey = evidenceScopeKey(
    cases[ci] || null,
    exportSha256,
    sel != null ? failByN.get(sel) || null : null,
    sel != null && failByN.get(sel) ? generatedTests.get(failByN.get(sel).test) || null : null
  );
  const activeHandoffBrief = handoffBriefByScope[currentScopeKey] || null;
  const setHandoffBriefForScope = useCallback((scope, brief) => {
    setHandoffBriefByScope(previous => ({ ...previous, [scope]: brief }));
  }, []);
  const dismissHandoffBrief = () => setHandoffBriefForScope(currentScopeKey, null);
  const dvHandoff = dvHandoffByScope[currentScopeKey] || EMPTY_HANDOFF_NOTES;
  const setDvHandoff = useCallback((updater) => {
    setHandoffNotesForScope(currentScopeKey, updater);
  }, [currentScopeKey, setHandoffNotesForScope]);

  // Reversible interactive analysis state
  const [pinnedWrite, setPinnedWrite] = useState(null);
  const [excludedLines, setExcludedLines] = useState([]);
  const [suiteRevision, setSuiteRevision] = useState(0);

  // Explicit opt-in verification receipt & sealed diff state (NEVER fetched on boot!)
  const [cfReceipt, setCfReceipt] = useState(null);
  const [cfStatus, setCfStatus] = useState('idle'); // idle | loading | matched | none | error
  const [cfSessionViewed, setCfSessionViewed] = useState(false);

  const [reveal, setRevealState] = useState(false);
  const [revealedInAttempt, setRevealedInAttempt] = useState(false);
  const [reference, setReference] = useState(null);
  const [referenceStatus, setReferenceStatus] = useState('');

  // Day-2 Relate-backed workflow & DV-safe query projections (E2.1, E3.1, E3.2, E4.1, E4.4)
  const [workflowState, setWorkflowState] = useState(null);
  const [workflowStateRole, setWorkflowStateRole] = useState(null);
  const [workflowLoading, setWorkflowLoading] = useState(false);
  const workflowRoleRef = useRef(initialWorkflowRole);
  const workflowProjectionRoleRef = useRef(null);
  const workflowFetchSeqRef = useRef(0);
  const pendingWorkflowRef = useRef(null);
  const [workflowRevision, setWorkflowRevision] = useState(0);
  const [dvClusters, setDvClusters] = useState([]);
  const [dvSuiteRows, setDvSuiteRows] = useState([]);
  const [dvFailingObsRows, setDvFailingObsRows] = useState([]);
  const [workflowRevisionRows, setWorkflowRevisionRows] = useState([]);
  const [workflowInboxRows, setWorkflowInboxRows] = useState([]);
  const [workflowBoardRows, setWorkflowBoardRows] = useState([]);
  const [workflowReportRows, setWorkflowReportRows] = useState([]);
  const lastWorkflowSigRef = useRef('');

  // Local server / agent capabilities
  const [agent, setAgent] = useState({
    on: false, busy: false, model: null, runner: false, draft: false,
    local: false, sources: {}, supportedCases: [], customStore: null, selftest: null,
    keySource: null, suggestedModels: [],
  });
  // Model fields from /api/status or a /api/model/* reply. The key itself never reaches the page.
  const applyModelStatus = useCallback(info => {
    if (!info) return;
    setAgent(prev => ({
      ...prev,
      on: !!info.agent,
      draft: !!info.draft,
      model: info.model || null,
      keySource: info.key_source || null,
      suggestedModels: Array.isArray(info.suggested_models) ? info.suggested_models : prev.suggestedModels,
    }));
  }, []);

  // Refs mirroring key state for synchronous callbacks (explorer.js, tour, keyboard)
  const snapRef = useRef({});
  snapRef.current = {
    cases, ci, exportSha256, data, meta, lines, textMap, testSummary, fails, failByN, failById,
    suspects, susByLine, failLines, sharedWrites, sharedWritesRowCount, sharedWritesDigest,
    sel, chain, allObsCauses, byN, kids, touchByLine,
    path, pathSource, focus, wave, waveWindow, waveBounds, ruledBranches, dvHandoff, dvHandoffByScope,
    generatedTests, agent, ready, sessionTainted, sessionTaintReason,
    workflowState, dvClusters, workflowInboxRows, workflowBoardRows, workflowReportRows,
  };

  const logQuery = useCallback((name, cypher, ms, rows, params = null, sampleRows = [], scope = 'In-tab Relate WASM') => {
    const s = snapRef.current;
    // Workflow receipts inherit the role of the rows loaded into WASM.
    const dvView = String(name || '').startsWith('DV:') || (
      String(name || '').startsWith('Workflow:') && name !== 'Workflow: RTL Bug Inbox' &&
      workflowProjectionRoleRef.current === 'DV'
    );
    const isDvSafe = dvView
      && !/\b(Line|Event|WaveSample|CAUSED_BY|TOUCHES|AT|ROOT_EVENT)\b/.test(String(cypher || ''));
    qlogRef.current = [
      ...qlogRef.current,
      {
        name, cypher, ms, rows, params, sampleRows, scope,
        roleScope: isDvSafe ? 'dv' : 'rtl',
        caseId: s.cases[s.ci]?.id || '',
        obsN: s.sel,
      },
    ];
    setQueryBump(n => n + 1);
  }, []);

  const runQuery = useCallback((name, cypher, params) => {
    if (!runRef.current) return [];
    return runRef.current(name, cypher, params);
  }, []);

  // Pure read-only lookup of a single observation's causal chain without mutating active selection or query log spam
  const peekObsChain = useCallback((obsN) => {
    const mods = modsRef.current;
    if (!dbRef.current || !mods?.Q?.chain || obsN == null) return null;
    try {
      const parsed = JSON.parse(dbRef.current.execute(mods.Q.chain, JSON.stringify({ n: obsN })));
      if (parsed?.error) return null;
      return parsed.rows || [];
    } catch {
      return null;
    }
  }, []);

  const restoreCaseList = useCallback((prevCases) => {
    if (!Array.isArray(prevCases)) return;
    const copy = [...prevCases];
    snapRef.current.cases = copy;
    setCases(copy);
  }, []);

  const spanOf = useCallback(no => {
    const lineObj = snapRef.current.lines.find(l => l.no === no);
    if (!lineObj || lineObj.block_start == null || lineObj.block_end == null) return [no];
    const out = [];
    for (let x = lineObj.block_start; x <= lineObj.block_end; x++) out.push(x);
    return out.length ? out : [no];
  }, []);

  const stmtStats = useCallback(no => {
    let best = null;
    for (const l of spanOf(no)) {
      const s = snapRef.current.susByLine.get(l);
      if (s && (!best || s.best < best.best)) best = s;
    }
    return best;
  }, [spanOf]);

  const computePathFrom = useCallback((targetN, byNMap, chainRows) => {
    const root = chainRows.find(e => e.step === 0);
    if (!root) return [];
    let end = targetN != null && byNMap.has(targetN) ? byNMap.get(targetN) : null;
    if (!end) {
      // Prefer the earliest recorded divergent event (respecting masked bit overlap when known)
      const writes = chainRows.filter(e => e.step > 0 && e.line != null);
      const trueDiffs = writes.filter(e => {
        const cls = classifyEventDelta(e);
        return cls.kind === 'bit_diff' || cls.kind === 'word_diff';
      });
      if (trueDiffs.length) {
        // Walk to deepest / earliest edge divergent event on the recorded cone
        const sortedDiffs = [...trueDiffs].sort((a, b) => a.edge - b.edge || b.step - a.step);
        end = sortedDiffs[0];
      } else {
        // No earlier divergent internal write is recorded (e.g. m22 where all upstream inputs match reference).
        // Stay at the differing output assignment (root) so matching immediate inputs are shown beside it!
        end = root;
      }
    }
    const rev = [];
    const seen = new Set();
    let cur = end;
    while (cur && !seen.has(cur.n)) {
      rev.push(cur);
      seen.add(cur.n);
      cur = cur.parent != null ? byNMap.get(cur.parent) : null;
    }
    rev.reverse();
    return rev;
  }, [stmtStats]);

  const loadWaveWindow = useCallback((obsObj, startEdge, endEdge) => {
    const mods = modsRef.current;
    if (!obsObj || !mods || !runRef.current) return { rows: [], bounds: null, window: null };
    const bRow = runRef.current(`Wave bounds for ${obsObj.test}`, mods.Q.waveBounds, { test: obsObj.test })[0] || null;
    const minE = bRow?.min_edge ?? 1;
    const maxE = bRow?.max_edge ?? Math.max(obsObj.edge || 1, 1);
    const s = Math.max(minE, Math.min(maxE, Number(startEdge)));
    const e = Math.max(s, Math.min(maxE, Number(endEdge)));
    const rows = runRef.current(`Wave samples E${s}–E${e} (${obsObj.test})`, mods.Q.waveRange, {
      test: obsObj.test,
      start: s,
      end: e,
    }).map(r => r.w);
    const win = { start: s, end: e };
    setWaveBounds(bRow);
    setWaveWindowState(win);
    setWaveRangeRows(rows);
    return { rows, bounds: bRow, window: win };
  }, []);

  const setWaveWindow = useCallback((startEdge, endEdge) => {
    const s = snapRef.current;
    const f = s.failByN.get(s.sel);
    if (!f) return null;
    return loadWaveWindow(f, startEdge, endEdge);
  }, [loadWaveWindow]);

  const loadWaveForPath = useCallback((obsObj, pathArr) => {
    const wMap = new Map();
    const mods = modsRef.current;
    if (!obsObj || !mods || !runRef.current) return wMap;
    const edges = [...new Set(pathArr.map(e => e.edge).filter(e => e != null))];
    if (!edges.length) return wMap;
    for (const r of runRef.current('Wave samples at the path edges', mods.Q.wave, { test: obsObj.test, edges })) {
      wMap.set(r.w.edge, r.w);
    }
    return wMap;
  }, []);

  const computeInputTrace = useCallback((obsN, byNOverride = null) => {
    const mods = modsRef.current;
    if (!mods || !runRef.current || obsN == null) {
      return { evIds: [], originEv: null, inputs: [], dataInputs: [], ctrlInputs: [], rejectedSameInputs: [], singleEvent: true, latestCause: null, queryIndices: [] };
    }
    const lookup = byNOverride || snapRef.current.byN;
    const queryIndices = [];
    const read = (label, query, n) => {
      queryIndices.push(qlogRef.current.length);
      return runRef.current(label, query, { n });
    };
    return { ...replayInputTrace(mods.Q, read, lookup, obsN, snapRef.current.textMap,
      traceArchiveContext(snapRef.current, snapRef.current.failByN.get(obsN))), queryIndices };
  }, []);

  const peekInputTrace = useCallback(obsN => {
    const chain = peekObsChain(obsN);
    const mods = modsRef.current;
    if (!chain || !mods || !dbRef.current) return null;
    const read = (_label, query, n) => {
      const parsed = JSON.parse(dbRef.current.execute(query, JSON.stringify({ n })));
      if (parsed?.error) throw new Error(parsed.error);
      return parsed.rows || [];
    };
    return replayInputTrace(mods.Q, read, new Map(chain.map(e => [e.n, e])), obsN, snapRef.current.textMap,
      traceArchiveContext(snapRef.current, snapRef.current.failByN.get(obsN)));
  }, [peekObsChain]);

  const selectObs = useCallback((obsN, { targetEventN = null, focusEventN = null, windowRange = null, omitInternalPath = false } = {}) => {
    const mods = modsRef.current;
    const f = snapRef.current.failByN.get(obsN);
    if (!mods || !runRef.current || !f) return null;

    const rows = runRef.current(`Causal chain for ${f.id}`, mods.Q.chain, { n: obsN });
    const allCauses = runRef.current(`All recorded causes for ${f.id}`, mods.Q.obsAllCauses, { n: obsN });
    const touches = runRef.current(`Slice touches for ${f.id}`, mods.Q.touches, { n: obsN });
    const bMap = new Map(rows.map(r => [r.n, r]));
    const kMap = new Map();
    for (const r of rows) {
      if (r.parent != null) {
        if (!kMap.has(r.parent)) kMap.set(r.parent, []);
        kMap.get(r.parent).push(r);
      }
    }
    const tMap = new Map();
    for (const t of touches) {
      if (!tMap.has(t.line)) tMap.set(t.line, t);
    }

    const rootEv = rows.find(e => e.step === 0) || null;
    let pArr = omitInternalPath
      ? (rootEv ? [rootEv] : [])
      : computePathFrom(targetEventN, bMap, rows);
    const end = pArr.at(-1);
    if (!omitInternalPath && targetEventN == null && focusEventN == null && !windowRange && end?.line != null &&
        rows.some(e => e.n !== end.n && e.line === end.line && e.signal === end.signal)) {
      const [origin] = runRef.current('Resolve same-line timed writes', mods.Q.divergenceOrigin, { n: obsN });
      if (origin?.line === end.line && origin.signal === end.signal && bMap.has(origin.n)) {
        pArr = computePathFrom(origin.n, bMap, rows);
      }
    }
    const nextPathSource = omitInternalPath
      ? 'omitted_by_handoff'
      : (targetEventN != null ? 'user_selected' : 'auto_default');
    const wMap = loadWaveForPath(f, pArr);
    const pathEdges = pArr.map(e => e.edge).filter(e => e != null);
    const defStart = windowRange?.start ?? Math.max(1, Math.min(...pathEdges, f.edge) - 2);
    const defEnd = windowRange?.end ?? (Math.max(...pathEdges, f.edge) + 1);
    const winRes = loadWaveWindow(f, defStart, defEnd);
    const focusEv = omitInternalPath
      ? null
      : ((focusEventN != null && bMap.has(focusEventN))
        ? focusEventN
        : (pArr.at(-1)?.n ?? pArr[0]?.n ?? null));

    setSel(obsN);
    setChain(rows);
    setAllObsCauses(allCauses);
    setByN(bMap);
    setKids(kMap);
    setTouchByLine(tMap);
    setPath(pArr);
    setPathSource(nextPathSource);
    setTargetEvent(omitInternalPath ? null : targetEventN);
    setFocus(focusEv);
    setWave(wMap);
    setAskedLines(null);

    // Synchronously update snapRef so immediate follow-up showEventPath() in the same tick sees the new observation's byN & chain!
    snapRef.current = {
      ...snapRef.current,
      sel: obsN,
      chain: rows,
      allObsCauses: allCauses,
      byN: bMap,
      kids: kMap,
      touchByLine: tMap,
      path: pArr,
      pathSource: nextPathSource,
      focus: focusEv,
      wave: wMap,
      waveWindow: winRes.window,
    };

    return { rows, allCauses, byN: bMap, kids: kMap, path: pArr, focus: focusEv, wave: wMap, waveWindow: winRes.window };
  }, [computePathFrom, loadWaveForPath, loadWaveWindow]);

  const showEventPath = useCallback((eventN, focusN = eventN, { source = 'user_selected' } = {}) => {
    const s = snapRef.current;
    if (!s.byN.has(eventN)) return null;
    const pArr = computePathFrom(eventN, s.byN, s.chain);
    const f = s.failByN.get(s.sel);
    const wMap = loadWaveForPath(f, pArr);
    const nextFocus = s.byN.has(focusN) ? focusN : (pArr.at(-1)?.n ?? null);
    setTargetEvent(eventN);
    setPath(pArr);
    setPathSource(source);
    setWave(wMap);
    setFocus(nextFocus);
    setAskedLines(null);
    snapRef.current = {
      ...snapRef.current,
      path: pArr,
      pathSource: source,
      focus: nextFocus,
      wave: wMap,
    };
    return { path: pArr, focus: nextFocus };
  }, [computePathFrom, loadWaveForPath]);

  const resetPath = useCallback(() => {
    const s = snapRef.current;
    const f = s.failByN.get(s.sel);
    const pArr = computePathFrom(null, s.byN, s.chain);
    const wMap = loadWaveForPath(f, pArr);
    const nextFocus = pArr.at(-1)?.n ?? null;
    setTargetEvent(null);
    setPath(pArr);
    setPathSource('auto_default');
    setWave(wMap);
    setFocus(nextFocus);
    setAskedLines(null);
    snapRef.current = {
      ...snapRef.current,
      path: pArr,
      pathSource: 'auto_default',
      focus: nextFocus,
      wave: wMap,
    };
  }, [computePathFrom, loadWaveForPath]);

  const getLineFourMetrics = useCallback(line => {
    const mods = modsRef.current;
    if (line == null || !mods || !runRef.current) return null;
    if (lineMetricsCacheRef.current.has(line)) return lineMetricsCacheRef.current.get(line);
    const row = runRef.current(`Unified 4-metric line evidence (L${line})`, mods.Q.lineFourMetrics, { line })[0] || null;
    lineMetricsCacheRef.current.set(line, row);
    return row;
  }, []);

  const pinWriteImpact = useCallback((line, signal) => {
    const mods = modsRef.current;
    if (line == null || !mods || !runRef.current) return;
    setPinnedWrite(prev => {
      if (prev && prev.line === line && prev.signal === signal) return null;
      const receiptIndex = qlogRef.current.length;
      const rows = runRef.current(`Pin write impact: ${signal} @ L${line}`, mods.Q.pinnedWriteImpact, { line, signal: signal || null });
      return { line, signal, rows, receiptIndex };
    });
  }, []);

  const toggleExcludeLine = useCallback(line => {
    if (line == null) return;
    const next = new Set(excludedLinesRef.current);
    if (next.has(line)) next.delete(line);
    else next.add(line);
    excludedLinesRef.current = next;
    graphCacheRef.current = null;
    setExcludedLines([...next].sort((a, b) => a - b));
    setSuiteRevision(r => r + 1);
  }, []);

  const clearExcludedLines = useCallback(() => {
    excludedLinesRef.current = new Set();
    graphCacheRef.current = null;
    setExcludedLines([]);
    setSuiteRevision(r => r + 1);
  }, []);

  const getSuite = useCallback(() => {
    if (graphCacheRef.current) return graphCacheRef.current;
    const mods = modsRef.current;
    if (!mods || !runRef.current) return null;
    const suite = { receipts: {} };
    const excl = [...excludedLinesRef.current].sort((a, b) => a - b);
    const specs = [
      ['groups', 'Failing tests and output pins', mods.Q.graphPinGroups],
      ['roots', 'Direct drivers of failing pins', mods.Q.graphRootFlows],
      ['flows', 'Causal flows across failing checks', mods.Q.graphSignalFlows],
      excl.length
        ? ['lines', `Suite convergence (excluding ${excl.map(l => 'L' + l).join(', ')})`, mods.Q.graphConvergentLinesFiltered, { excluded: excl }]
        : ['lines', 'Suite signal-to-line convergence', mods.Q.graphConvergentLines],
      ['signals', 'Failing checks by signal', mods.Q.graphSignals],
    ];
    for (const [key, title, query, params] of specs) {
      suite[key] = runRef.current(title, query, params);
      suite.receipts[key] = qlogRef.current.length - 1;
    }
    graphCacheRef.current = suite;
    return suite;
  }, []);

  const refreshGraphFromDb = useCallback((rawData) => {
    const mods = modsRef.current;
    graphCacheRef.current = null;
    lineMetricsCacheRef.current = new Map();
    const metaRow = runRef.current('Case summary', mods.Q.caseMeta)[0] || {};
    const storedLines = runRef.current('Source lines', mods.Q.source);
    // The exporter splits on newline, leaving one empty row after a final newline.
    const lineRows = storedLines.at(-1)?.text === '' ? storedLines.slice(0, -1) : storedLines;
    const tMap = new Map(lineRows.map(l => [l.no, l.text]));
    const summaryRows = runRef.current('Per-testcase pass/fail summary', mods.Q.testcaseSummary);
    const failRows = runRef.current('Failing observations', mods.Q.failures);
    const fByN = new Map(failRows.map(f => [f.n, f]));
    const fById = new Map(failRows.map(f => [f.id, f]));
    const rIdx = qlogRef.current.length;
    const susRows = rankSuspects(runRef.current('Suspicious lines (Ochiai)', mods.Q.suspects));
    const sByLine = new Map(susRows.map(r => [r.line, r]));
    const trailRows = runRef.current("Lines on each failure's trail", mods.Q.failLines);
    const fLines = new Map(trailRows.map(r => [r.n, r.lines]));
    const swIdx = qlogRef.current.length;
    const rawSwRows = runRef.current('Shared RTL write sites across failing checks', mods.Q.sharedWriteBreakdown);
    const swDigest = computeNamedQueryDigest('sharedWriteBreakdown', rawSwRows, fByN);
    const swRows = groupSharedWrites(rawSwRows, fByN);
    const schemaRows = runRef.current('Graph schema counts', mods.Q.schemaCounts);
    const schemaObj = Object.fromEntries(schemaRows.map(r => [r.kind, r.total]));

    setData(rawData);
    setMeta(metaRow);
    setLines(lineRows);
    setTextMap(tMap);
    setTestSummary(summaryRows);
    setFails(failRows);
    setFailByN(fByN);
    setFailById(fById);
    setRankQueryIndex(rIdx);
    setSuspects(susRows);
    setSusByLine(sByLine);
    setFailLines(fLines);
    setSharedWrites(swRows);
    setSharedWritesRowCount(rawSwRows.length);
    setSharedWritesDigest(swDigest);
    setSharedWritesQueryIndex(swIdx);
    setSchema(schemaObj);
    setSuiteRevision(r => r + 1);

    // Update snapRef immediately so selectObs / computeInputTrace see fresh state synchronously
    snapRef.current = {
      ...snapRef.current,
      data: rawData, meta: metaRow, lines: lineRows, textMap: tMap,
      testSummary: summaryRows, fails: failRows, failByN: fByN, failById: fById,
      suspects: susRows, susByLine: sByLine, failLines: fLines, sharedWrites: swRows,
      sharedWritesRowCount: rawSwRows.length, sharedWritesDigest: swDigest,
    };

    return { failRows, fByN, fById, summaryRows };
  }, []);

  const validateWorkflowClaim = useCallback(async (claim) => {
    const s = snapRef.current;
    const r = await fetch(resolveAsset('api/workflow/claim/validate'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ case: s.cases[s.ci]?.id, claim }),
    });
    const res = await r.json();
    if (!r.ok) throw new Error(res.reason || `Citation check failed (${r.status})`);
    return res;
  }, []);

  // Explicit opt-in loader for recorded Icarus verification receipts (matched strictly by obs_id + signal + edge; NEVER on custom stores!)
  const loadRecordedVerification = useCallback(async () => {
    const s = snapRef.current;
    const activeCase = s.cases[s.ci];
    if (activeCase?.custom || s.agent?.customStore) {
      setCfStatus('none');
      setCfReceipt(null);
      return null;
    }
    const f = s.failByN.get(s.sel) || s.fails[0];
    if (!f) {
      setCfStatus('none');
      setCfReceipt(null);
      return null;
    }
    setCfStatus('loading');
    try {
      if (!cfRawRef.current) {
        const res = await fetch(resolveAsset('data/counterfactual_receipts.json'), { cache: 'no-store' });
        if (res.status === 404) {
          cfRawRef.current = {};
        } else if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        } else {
          cfRawRef.current = await res.json();
        }
      }
      // Require the archived receipt's case, observation and exact event.
      const entry = cfRawRef.current?.[activeCase.id];
      let matchedEvent = null;
      if (entry?.obs_id === f.id) {
        if (Array.isArray(entry.arms)) {
          matchedEvent = s.chain.find(e => e.signal === entry.signal && e.edge === entry.write_edge
            && e.time_ns === entry.write_ns && e.line === entry.line
            && e.value === entry.actual_addr && e.ref_value === entry.expected_addr);
        } else if (entry.rejected_line != null && entry.verified_line != null) {
          const hitV = s.chain.find(e => e.signal === entry.verified_signal && e.line === entry.verified_line);
          const hitR = s.chain.find(e => e.signal === entry.rejected_signal && e.line === entry.rejected_line && e.delta === 'same');
          if (hitR) matchedEvent = hitV;
        }
      }
      if (!matchedEvent) {
        setCfReceipt(null);
        setCfStatus('none');
        return null;
      }

      const serverCheck = serverOnlineRef.current && !activeCase.embedded;
      if (serverCheck) {
        const receipt = await validateWorkflowClaim({
          kind: 'event_value',
          case_id: activeCase.id,
          revision_sha: s.workflowState?.default_revision?.rtl_sha,
          run_id: s.workflowState?.default_archived_run?.id,
          obs_id: f.id,
          event_n: matchedEvent.n,
          field: 'value',
          value: matchedEvent.value,
        });
        if (receipt.status !== 'supported') throw new Error(receipt.reason);
      }

      const current = snapRef.current;
      if (current.cases[current.ci]?.id !== activeCase.id || current.sel !== s.sel) {
        setCfStatus('idle');
        return null;
      }
      const matched = { ...entry, citationSource: serverCheck ? 'server' : 'wasm' };
      setCfReceipt(matched);
      setCfStatus('matched');
      setCfSessionViewed(true);
      return matched;
    } catch {
      setCfReceipt(null);
      setCfStatus('error');
      return null;
    }
  }, [validateWorkflowClaim]);

  // Explicit opt-in loader for sealed reference diff (.reveal.json)
  const setReveal = useCallback(async (enabled) => {
    const token = loadTokenRef.current;
    setRevealState(enabled);
    if (!enabled) return;
    setRevealedInAttempt(true);
    const activeCase = snapRef.current.cases[snapRef.current.ci];
    if (!activeCase) return;
    if (activeCase.custom || !activeCase.file) {
      setReference(null);
      setReferenceStatus('No reference diff is available for this store.');
      return;
    }
    if (!refRequestRef.current) {
      setReferenceStatus('Loading reference diff…');
      const url = resolveAsset(activeCase.file.replace(/\.json$/, '.reveal.json'));
      refRequestRef.current = fetch(url, { cache: 'no-store' }).then(r => {
        if (r.status === 404) return null;
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      });
    }
    try {
      const ann = await refRequestRef.current;
      if (token !== loadTokenRef.current) return;
      setReference(ann);
      setReferenceStatus(ann ? '' : 'No reference diff is available for this store.');
    } catch {
      if (token !== loadTokenRef.current) return;
      refRequestRef.current = null;
      setReferenceStatus('Could not load the reference diff.');
    }
  }, []);

  const getDbSnapshot = useCallback(() => {
    const mods = modsRef.current;
    if (!dbRef.current || !mods) return null;
    const q = cy => {
      const r = JSON.parse(dbRef.current.execute(cy, null));
      if (r?.error) throw new Error(r.error);
      return r.rows || [];
    };
    return {
      nodes: q(mods.Q.totalNodes)[0]?.total ?? 0,
      rels: q(mods.Q.totalRels)[0]?.total ?? 0,
      passReads: q(mods.Q.totalPassingReads)[0]?.total ?? 0,
      meta: q(mods.Q.caseMeta)[0] || null,
      maxObsN: q(mods.Q.maxObsN)[0]?.max_n ?? -1,
      maxEventN: q(mods.Q.maxEventN)[0]?.max_n ?? -1,
      testCount: q(mods.Q.testcaseSummary).length,
    };
  }, []);

  const commitDeltaToLiveDb = useCallback((delta, runRecord, { testOpts = null, baseData = null, preserveCanonicalIds = false } = {}) => {
    const mods = modsRef.current;
    if (!dbRef.current || !mods) throw new Error('Relate WASM database is not ready');
    const cleanTestName = delta?.test || runRecord?.name || '';
    if (runRecord?.runId && appliedRunIdsRef.current.has(runRecord.runId)) {
      const existing = snapRef.current.generatedTests?.get(cleanTestName);
      return {
        deduplicated: true,
        data: baseData || snapRef.current.data,
        delta: existing?.delta || delta,
        summary: existing?.summary || runRecord?.summary || null,
        rollbackHandle: null,
      };
    }
    if (cleanTestName && snapRef.current.generatedTests?.has(cleanTestName)) {
      const existing = snapRef.current.generatedTests.get(cleanTestName);
      return {
        deduplicated: true,
        data: baseData || snapRef.current.data,
        delta: existing?.delta || delta,
        summary: existing?.summary || runRecord?.summary || null,
        rollbackHandle: null,
      };
    }
    const snap = getDbSnapshot();
    const prevData = baseData || snapRef.current.data;
    const prevGeneratedTests = new Map(snapRef.current.generatedTests || []);
    const activeCaseId = snapRef.current.cases[snapRef.current.ci]?.id || '';
    const activeBaseSha = snapRef.current.exportSha256 || exportSha256Ref.current || '';
    const activeBaseKey = baseRunKey(activeCaseId, activeBaseSha);
    const safeDelta = (preserveCanonicalIds && typeof mods.validateCanonicalDelta === 'function')
      ? mods.validateCanonicalDelta(delta, snap?.maxObsN ?? -1, snap?.maxEventN ?? -1)
      : mods.reindexTestcaseDelta(delta, (snap?.maxObsN ?? -1) + 1, (snap?.maxEventN ?? -1) + 1);
    const stagedLogs = [];
    // Atomic append with schema column whitelist + pre-validation + count checks + compensating rollback on any error.
    const appendOpts = {
      ...(testOpts || {}),
      allowedWaveCols: testOpts?.allowedWaveCols || prevData?.wave?.cols || null,
    };
    const appendRes = mods.appendTestcaseToGraph(dbRef.current, safeDelta, (...args) => stagedLogs.push(args), appendOpts);

    // Commit to JS state ONLY after Relate WASM append + post-append refresh succeed; roll back DB if refresh throws.
    const effectiveRunId = runRecord?.runId || safeDelta.run_id || `probe-${safeDelta.test}`;
    let refreshed;
    let post;
    const updatedData = prevData ? {
      ...prevData,
      obs: { ...prevData.obs, rows: [...prevData.obs.rows, ...(safeDelta.obs || [])] },
      events: { ...prevData.events, rows: [...prevData.events.rows, ...(safeDelta.events || [])] },
    } : prevData;
    try {
      post = getDbSnapshot();
      refreshed = refreshGraphFromDb(updatedData);
    } catch (refreshErr) {
      if (appendRes?.rollbackInfo && typeof mods.rollbackTestcaseFromGraph === 'function') {
        try { mods.rollbackTestcaseFromGraph(dbRef.current, appendRes.rollbackInfo); } catch {}
      }
      throw refreshErr;
    }

    appliedRunIdsRef.current.add(effectiveRunId);
    for (const [name, cypher, ms, rows] of stagedLogs) {
      logQuery(name, cypher, ms, rows);
    }
    if (post) setCounts({ nodes: post.nodes, rels: post.rels });

    // ALWAYS pick the chronological EARLIEST failing observation from post-reindex safeDelta (start_edge ASC, obs.n ASC)!
    const firstFailRow = pickEarliestFailRow(safeDelta.obs);
    const reindexedFirstFail = firstFailRow
      ? {
          obs: firstFailRow[0],
          id: firstFailRow[1],
          out: firstFailRow[4],
          edge: firstFailRow[6],
          actual: firstFailRow[11],
          expected: firstFailRow[10],
        }
      : null;
    const totalObs = safeDelta.obs?.length || 0;
    const failObs = safeDelta.fail_count ?? (safeDelta.obs || []).filter(r => !!r[12]).length;
    const passObs = safeDelta.pass_count ?? (totalObs - failObs);
    const summaryObj = {
      ...(runRecord?.summary || {}),
      total_obs: totalObs,
      fail_obs: failObs,
      pass_obs: passObs,
      passed: failObs === 0,
      first_fail: reindexedFirstFail,
      run_id: effectiveRunId,
      run_digest: runRecord?.runDigest || safeDelta.run_digest || '',
    };

    const nextEntry = {
      name: safeDelta.test,
      description: runRecord?.desc || safeDelta.description || '',
      asm: runRecord?.asm || '',
      runId: effectiveRunId,
      runDigest: runRecord?.runDigest || safeDelta.run_digest || '',
      asmSha256: runRecord?.asmSha256 || safeDelta.asm_sha256 || (runRecord?.asm ? sha256HexSync(normalizeAsm(runRecord.asm)) : ''),
      qualifiers: runRecord?.qualifiers || safeDelta.qualifiers || null,
      summary: summaryObj,
      delta: safeDelta,
    };
    const nextGenMap = new Map(prevGeneratedTests);
    nextGenMap.set(safeDelta.test, nextEntry);
    snapRef.current.generatedTests = nextGenMap;
    setGeneratedTests(nextGenMap);

    return {
      deduplicated: false,
      data: updatedData,
      delta: safeDelta,
      summary: summaryObj,
      entry: nextEntry,
      refreshed,
      rollbackHandle: {
        runId: effectiveRunId,
        baseKey: activeBaseKey,
        caseId: activeCaseId,
        baseSha: activeBaseSha,
        testName: safeDelta.test,
        prevData,
        prevGeneratedTests,
        rollbackInfo: appendRes?.rollbackInfo || null,
      },
    };
  }, [getDbSnapshot, logQuery, refreshGraphFromDb]);

  const rollbackProbeCommit = useCallback((rollbackHandle) => {
    const mods = modsRef.current;
    if (!rollbackHandle || !dbRef.current || !mods) return;
    if (rollbackHandle.rollbackInfo && typeof mods.rollbackTestcaseFromGraph === 'function') {
      mods.rollbackTestcaseFromGraph(dbRef.current, rollbackHandle.rollbackInfo);
    }
    if (rollbackHandle.runId) {
      appliedRunIdsRef.current.delete(rollbackHandle.runId);
      const baseMap = rollbackHandle.baseKey ? savedRunsByBaseRef.current.get(rollbackHandle.baseKey) : null;
      if (baseMap) baseMap.delete(rollbackHandle.runId);
    }
    const restoredGen = new Map(rollbackHandle.prevGeneratedTests || []);
    snapRef.current.generatedTests = restoredGen;
    setGeneratedTests(restoredGen);
    const post = getDbSnapshot();
    if (post) setCounts({ nodes: post.nodes, rels: post.rels });
    refreshGraphFromDb(rollbackHandle.prevData);
  }, [getDbSnapshot, refreshGraphFromDb]);

  const computeLocalDvClusters = useCallback(() => {
    // Offline/static fallback: group failing Obs by shared upstream cause site without logging internal Line/Event queries into DV log.
    if (!dbRef.current) return [];
    try {
      const raw = dbRef.current.execute(`
        MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY]->*(e:Event {kind: 'assign'})-[:AT]->(l:Line)
        WHERE e.delta = 'different'
        WITH l.no AS site_no,
             count(DISTINCT o) AS fail_count,
             min(o.start_edge) AS first_edge,
             collect(DISTINCT o.id) AS obs_ids,
             collect(DISTINCT o.test) AS programs,
             collect(DISTINCT o.out) AS pins
        ORDER BY fail_count DESC, first_edge ASC, site_no ASC
        RETURN obs_ids, programs, pins, fail_count, first_edge
      `, null);
      const parsed = JSON.parse(raw);
      const rows = Array.isArray(parsed) ? parsed : (parsed?.rows || []);
      const seen = new Set();
      const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      const out = [];
      const fById = snapRef.current.failById || new Map();
      for (const r of rows) {
        const obsIds = [...new Set((r.obs_ids || []).filter(Boolean))].sort();
        if (!obsIds.length) continue;
        const sig = obsIds.join('|');
        if (seen.has(sig)) continue;
        seen.add(sig);
        const idx = out.length;
        const code = idx < letters.length ? letters[idx] : String(idx + 1);
        const sortedObs = obsIds.map(id => fById.get(id)).filter(Boolean).sort((a, b) => a.edge - b.edge || a.n - b.n);
        const rep = sortedObs[0] || null;
        const shortId = String(snapRef.current.cases[snapRef.current.ci]?.id || '').replace(/^picorv32-/, '');
        const isBundled = Boolean(snapRef.current.cases[snapRef.current.ci] && !snapRef.current.cases[snapRef.current.ci].custom);
        const repProg = rep?.test || (r.programs || [])[0] || '';
        out.push({
          cluster_id: `cluster-${code}`,
          label: `Shared upstream cause site ${code}`,
          fail_count: obsIds.length,
          first_edge: rep?.edge ?? Number(r.first_edge || 0),
          programs: [...new Set((r.programs || []).filter(Boolean))].sort(),
          pins: [...new Set((r.pins || []).filter(Boolean))].sort(),
          obs_ids: obsIds,
          sample_obs_id: rep?.id || obsIds[0],
          sample_obs_n: rep?.n ?? null,
          sample_out: rep?.out || (r.pins || [])[0] || '',
          sample_actual: rep?.actual ?? null,
          sample_expected: rep?.expected ?? null,
          replay_command: isBundled && repProg ? `cd examples/picorv32/cases/${shortId}/${repProg} && yosys -q -s run.ys` : '',
        });
        if (out.length >= 8) break;
      }
      if (!out.length) {
        const byGroup = new Map();
        for (const obs of (snapRef.current.fails || [])) {
          const key = `${obs.test}::${obs.out}`;
          if (!byGroup.has(key)) byGroup.set(key, []);
          byGroup.get(key).push(obs);
        }
        const sortedGroups = [...byGroup.values()].sort((a, b) => b.length - a.length || a[0].edge - b[0].edge);
        sortedGroups.slice(0, 8).forEach((grp, idx) => {
          const code = idx < letters.length ? letters[idx] : String(idx + 1);
          const sortedObs = [...grp].sort((a, b) => a.edge - b.edge || a.n - b.n);
          const rep = sortedObs[0];
          const shortId = String(snapRef.current.cases[snapRef.current.ci]?.id || '').replace(/^picorv32-/, '');
          const isBundled = Boolean(snapRef.current.cases[snapRef.current.ci] && !snapRef.current.cases[snapRef.current.ci].custom);
          out.push({
            cluster_id: `cluster-${code}`,
            label: `Output mismatch group ${code}`,
            fail_count: sortedObs.length,
            first_edge: rep.edge,
            programs: [rep.test],
            pins: [rep.out],
            obs_ids: sortedObs.map(o => o.id).sort(),
            sample_obs_id: rep.id,
            sample_obs_n: rep.n,
            sample_out: rep.out,
            sample_actual: rep.actual,
            sample_expected: rep.expected,
            replay_command: isBundled && rep.test ? `cd examples/picorv32/cases/${shortId}/${rep.test} && yosys -q -s run.ys` : '',
          });
        });
      }
      return out;
    } catch {
      return [];
    }
  }, []);

  const runNamedWorkflowQueries = useCallback(({ logViews = true } = {}) => {
    const mods = modsRef.current;
    if (!dbRef.current || !mods?.Q) return;
    const execView = (name, cypher) => {
      if (logViews && runRef.current) return runRef.current(name, cypher);
      const parsed = JSON.parse(dbRef.current.execute(cypher, null));
      if (parsed?.error) throw new Error(parsed.error);
      return Array.isArray(parsed) ? parsed : (parsed?.rows || []);
    };
    try {
      setDvSuiteRows(execView('DV: Suite pass/fail summary', mods.Q.dvSuiteSummary));
      setDvFailingObsRows(execView('DV: Failing pin observations', mods.Q.dvFailingObservations));
      setWorkflowRevisionRows(execView('Workflow: DUT Revision & Runs', mods.Q.workflowRevision));
      setWorkflowInboxRows(execView('Workflow: RTL Bug Inbox', mods.Q.workflowInbox));
      setWorkflowBoardRows(execView('Workflow: Bug & Verdict Status Board', mods.Q.workflowStatusBoard));
      setWorkflowReportRows(execView('Workflow: Upstream Evidence Report', mods.Q.workflowUpstreamReport));
    } catch (err) {
      console.warn('Workflow Cypher view query warning:', err);
    }
  }, []);

  const queryWorkflowView = useCallback((kind) => {
    const mods = modsRef.current;
    if (!runRef.current || !mods?.Q) return [];
    if (kind === 'inbox') {
      const rows = runRef.current('Workflow: RTL Bug Inbox', mods.Q.workflowInbox);
      setWorkflowInboxRows(rows);
      return rows;
    }
    if (kind === 'board') {
      const rows = runRef.current('Workflow: Bug & Verdict Status Board', mods.Q.workflowStatusBoard);
      setWorkflowBoardRows(rows);
      return rows;
    }
    if (kind === 'report') {
      const rows = runRef.current('Workflow: Upstream Evidence Report', mods.Q.workflowUpstreamReport);
      setWorkflowReportRows(rows);
      return rows;
    }
    if (kind === 'revision') {
      const rows = runRef.current('Workflow: DUT Revision & Runs', mods.Q.workflowRevision);
      setWorkflowRevisionRows(rows);
      return rows;
    }
    if (kind === 'dv_suite') {
      const rows = runRef.current('DV: Suite pass/fail summary', mods.Q.dvSuiteSummary);
      setDvSuiteRows(rows);
      return rows;
    }
    if (kind === 'dv_fails') {
      const rows = runRef.current('DV: Failing pin observations', mods.Q.dvFailingObservations);
      setDvFailingObsRows(rows);
      return rows;
    }
    return [];
  }, []);

  const applyWorkflowStateToWasm = useCallback((wsState, {
    logViews = true, force = false, role = workflowRoleRef.current,
  } = {}) => {
    const mods = modsRef.current;
    if (!dbRef.current || !mods?.syncWorkflowNodesToWasm || !wsState) return false;
    const sig = JSON.stringify({
      revisions: wsState.revisions || [],
      bugs: wsState.bugs || [],
      verdicts: wsState.verdicts || [],
      counterfactuals: wsState.counterfactuals || [],
      fixes: wsState.fixes || [],
      runs: wsState.runs || [],
      default_revision: wsState.default_revision || null,
      dv_clusters_len: (wsState.dv_clusters || []).length,
    });
    if (!force && sig === lastWorkflowSigRef.current && workflowProjectionRoleRef.current === role) return false;
    mods.syncWorkflowNodesToWasm(dbRef.current, wsState);
    lastWorkflowSigRef.current = sig;
    workflowProjectionRoleRef.current = role;
    setWorkflowState(wsState);
    if (Array.isArray(wsState.dv_clusters) && wsState.dv_clusters.length) {
      setDvClusters(wsState.dv_clusters);
    } else {
      setDvClusters(computeLocalDvClusters());
    }
    runNamedWorkflowQueries({ logViews });
    setWorkflowRevision(v => v + 1);
    return true;
  }, [computeLocalDvClusters, runNamedWorkflowQueries]);

  const refreshWorkflowState = useCallback(async ({ silent = false, force = false, role: roleOverride } = {}) => {
    const desired = roleOverride || workflowRoleRef.current;
    const role = snapRef.current.agent?.workflowRole === 'DV' ? 'DV' : desired;
    if (role !== workflowRoleRef.current) {
      workflowRoleRef.current = role;
      ++workflowFetchSeqRef.current;
      pendingWorkflowRef.current = null;
      setWorkflowLoading(false);
      setWorkflowStateRole(null);
      setWorkflowState(null);
      setDvClusters([]);
      setWorkflowInboxRows([]);
      setWorkflowBoardRows([]);
      setWorkflowReportRows([]);
      setWorkflowRevisionRows([]);
      if (role === 'DV' && workflowProjectionRoleRef.current === 'RTL' && dbRef.current) {
        // Clear just the workflow nodes while waiting for the server's DV projection.
        modsRef.current?.syncWorkflowNodesToWasm?.(dbRef.current, {});
      }
      workflowProjectionRoleRef.current = null;
    }
    const curCase = snapRef.current.cases[snapRef.current.ci];
    const cid = curCase?.id;
    const startToken = loadTokenRef.current;
    if (!cid || !dbRef.current) return null;
    if (!serverOnlineRef.current || curCase?.embedded) {
      // E4.1: Use actual DUT RTL SHA-256 from cases.json when known; NEVER mislabel export JSON digest as RTL SHA!
      const dutSha = curCase?.dut_rtl_sha256 || '';
      const localClusters = computeLocalDvClusters();
      const firstProg = localClusters[0]?.programs?.[0] || snapRef.current.fails?.[0]?.test || '';
      const shortId = String(cid).replace(/^picorv32-/, '');
      const localRev = {
        id: dutSha ? `rev-${cid}-${dutSha.slice(0, 12)}` : `rev-${cid}-unavailable`,
        case_id: cid,
        rtl_sha: dutSha,
        rtl_path: '',
        label: `${cid} DUT revision`,
        oracle: curCase?.custom ? 'Custom .rl store evidence' : 'Differential golden RTL (open-loop Yosys pin replay for archived programs)',
        sample_phase: curCase?.custom ? 'recorded sample phase' : 'pre-posedge (edge_ns + 9.999 ns)',
        replay_command: (!curCase?.custom && firstProg)
          ? `cd examples/picorv32/cases/${shortId}/${firstProg} && yosys -q -s run.ys`
          : 'python3 agent/server.py',
        created_at: '',
      };
      const localState = {
        case_id: cid,
        workspace_exists: false,
        default_revision: localRev,
        default_archived_run: {
          id: `run-archived-${cid}`, kind: 'archived_suite', test: 'archived_suite',
          total_obs: snapRef.current.meta?.total_obs || 0,
          fail_obs: snapRef.current.meta?.fail_obs || 0,
          pass_obs: snapRef.current.meta?.pass_obs || 0,
          passed: (snapRef.current.meta?.fail_obs || 0) === 0,
          asm_sha256: '', rtl_sha: dutSha, actor: 'dv_regression', role: 'DV',
          created_at: '', revision_id: localRev.id, fix_id: null, bug_id: null,
        },
        dv_clusters: localClusters,
        revisions: [], bugs: [], verdicts: [], counterfactuals: [], fixes: [], runs: [],
      };
      applyWorkflowStateToWasm(localState, { logViews: !silent, force, role });
      setWorkflowStateRole(role);
      return localState;
    }
    const pending = pendingWorkflowRef.current;
    if (!force && pending?.cid === cid && pending.role === role && pending.startToken === startToken) return null;
    const seq = ++workflowFetchSeqRef.current;
    pendingWorkflowRef.current = { cid, role, startToken };
    setWorkflowLoading(true);
    try {
      const r = await fetch(resolveAsset(`api/workflow/state?case=${encodeURIComponent(cid)}&role=${role}`), { cache: 'no-store' });
      if (!r.ok) return null;
      const st = await r.json();
      if (seq !== workflowFetchSeqRef.current || loadTokenRef.current !== startToken
          || snapRef.current.cases[snapRef.current.ci]?.id !== cid) return null;
      if (st?.workspace_exists) workspaceCasesRef.current.add(cid);
      applyWorkflowStateToWasm(st, { logViews: !silent, force, role });
      setWorkflowStateRole(role);
      return st;
    } catch {
      return null;
    } finally {
      if (seq === workflowFetchSeqRef.current) {
        pendingWorkflowRef.current = null;
        setWorkflowLoading(false);
      }
    }
  }, [applyWorkflowStateToWasm, computeLocalDvClusters]);

  const checkDuplicateBugs = useCallback(async (obsIds, signal) => {
    if (!Array.isArray(obsIds) || !obsIds.length) return [];
    const mods = modsRef.current;
    const merged = new Map();
    if (runRef.current && mods?.Q?.workflowDuplicateByObservations) {
      try {
        const localRows = runRef.current('Workflow: Duplicate Bug Check', mods.Q.workflowDuplicateByObservations, { obs_ids: obsIds });
        for (const r of localRows || []) {
          if (r.bug_id) merged.set(r.bug_id, r);
        }
      } catch {}
    }
    const curCase = snapRef.current.cases[snapRef.current.ci];
    if (serverOnlineRef.current && curCase?.id) {
      try {
        const qs = `case=${encodeURIComponent(curCase.id)}&obs_ids=${encodeURIComponent(obsIds.join(','))}`;
        const r = await fetch(resolveAsset(`api/workflow/duplicates?${qs}`), { cache: 'no-store', signal });
        if (r.ok) {
          const data = await r.json();
          for (const d of data.possible_duplicates || []) {
            if (!d.bug_id) continue;
            const localKinds = merged.get(d.bug_id)?.match_kinds || [];
            const match_kinds = [...new Set([...localKinds, ...(d.match_kinds || [])])].sort();
            merged.set(d.bug_id, { ...d, match_kinds });
          }
        }
      } catch {}
    }
    return [...merged.values()];
  }, []);

  const fileWorkflowBug = useCallback(async (payload) => {
    const curCase = snapRef.current.cases[snapRef.current.ci];
    if (!curCase?.id) throw new Error('No active case.');
    if (!serverOnlineRef.current) throw new Error('Live server is required to persist workflow Bugs.');
    const r = await fetch(resolveAsset('api/workflow/bug'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, case: curCase.id }),
    });
    const res = await r.json();
    if (!r.ok) throw new Error(res.error || `Bug filing failed (${r.status})`);
    workspaceCasesRef.current.add(curCase.id);
    await refreshWorkflowState({ force: true });
    return res;
  }, [refreshWorkflowState]);

  const recordWorkflowVerdict = useCallback(async (payload) => {
    const curCase = snapRef.current.cases[snapRef.current.ci];
    if (!curCase?.id) throw new Error('No active case.');
    if (!serverOnlineRef.current) throw new Error('Live server is required to persist Verdicts.');
    const r = await fetch(resolveAsset('api/workflow/verdict'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, case: curCase.id }),
    });
    const res = await r.json();
    if (!r.ok) throw new Error(res.reason || res.error || `Verdict recording failed (${r.status})`);
    workspaceCasesRef.current.add(curCase.id);
    await refreshWorkflowState({ force: true });
    return res;
  }, [refreshWorkflowState]);

  const seedDemoWorkflowBug = useCallback(async () => {
    const curCase = snapRef.current.cases[snapRef.current.ci];
    if (!curCase?.id) throw new Error('No active case.');
    if (!serverOnlineRef.current) throw new Error('Live server is required to seed a demo bug.');
    const r = await fetch(resolveAsset('api/workflow/seed_demo'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ case: curCase.id }),
    });
    const res = await r.json();
    if (!r.ok) throw new Error(res.error || `Could not seed demo bug (${r.status})`);
    workspaceCasesRef.current.add(curCase.id);
    await refreshWorkflowState({ force: true });
    return res;
  }, [refreshWorkflowState]);

  // M7.1: Rehydrate all previously persisted server workspace probes in canonical obs.n / event.n order.
  // Strictly bound to (caseId, originSha, startToken) so a case switch during fetch NEVER mutates a foreign graph!
  const syncWorkspaceProbesFromServer = useCallback(async (caseId, { baseData = null, token = null, expectedBaseSha = null } = {}) => {
    const startToken = token ?? loadTokenRef.current;
    const curCase = snapRef.current.cases[snapRef.current.ci];
    const originSha = String(expectedBaseSha || snapRef.current.exportSha256 || exportSha256Ref.current || '').toLowerCase();
    const isStillTarget = () => (
      loadTokenRef.current === startToken
      && (snapRef.current.cases[snapRef.current.ci]?.id || '') === caseId
      && (!originSha || (snapRef.current.exportSha256 || exportSha256Ref.current || '').toLowerCase() === originSha)
      && dbRef.current != null
    );
    if (!caseId || !serverOnlineRef.current || !dbRef.current || curCase?.custom || curCase?.embedded || !isStillTarget()) {
      return { syncedCount: 0, workingData: baseData || snapRef.current.data, refreshed: null, aborted: true };
    }
    let st;
    try {
      const role = snapRef.current.agent?.workflowRole === 'DV' ? 'DV' : workflowRoleRef.current;
      const r = await fetch(resolveAsset(`api/workflow/state?case=${encodeURIComponent(caseId)}&include_probes=1&role=${role}`), { cache: 'no-store' });
      if (!r.ok) return { syncedCount: 0, workingData: baseData || snapRef.current.data, refreshed: null };
      st = await r.json();
    } catch {
      return { syncedCount: 0, workingData: baseData || snapRef.current.data, refreshed: null };
    }
    if (st?.workspace_exists) workspaceCasesRef.current.add(caseId);
    if (!isStillTarget()) {
      return { syncedCount: 0, workingData: baseData || snapRef.current.data, refreshed: null, aborted: true };
    }
    const probes = Array.isArray(st?.probes) ? [...st.probes] : [];
    probes.sort((a, b) => (Number(a.min_obs_n ?? 1e9) - Number(b.min_obs_n ?? 1e9)));

    let workingData = baseData || snapRef.current.data;
    let lastRefreshed = null;
    let syncedCount = 0;
    const activeBaseKey = baseRunKey(caseId, originSha || snapRef.current.exportSha256 || exportSha256Ref.current);

    for (const p of probes) {
      if (!isStillTarget()) return { syncedCount, workingData, refreshed: lastRefreshed, aborted: true };
      const delta = p?.delta;
      const tname = p?.test || delta?.test;
      const runId = p?.run_id || delta?.run_id || `run-probe-${tname}`;
      if (!delta || !tname) continue;
      if (appliedRunIdsRef.current.has(runId) || snapRef.current.generatedTests?.has(tname)) continue;
      const rec = {
        runId,
        runDigest: p.run_digest || delta.run_digest || '',
        asmSha256: p.asm_sha256 || delta.asm_sha256 || '',
        name: tname,
        desc: p.description || delta.description || 'Persisted workspace probe',
        asm: p.asm || '',
        qualifiers: p.qualifiers || delta.qualifiers || null,
        summary: p.summary || null,
        delta,
      };
      const committed = commitDeltaToLiveDb(delta, rec, { baseData: workingData, preserveCanonicalIds: true });
      if (committed.data) workingData = committed.data;
      if (committed.refreshed) lastRefreshed = committed.refreshed;
      if (!committed.deduplicated) syncedCount += 1;
      if (activeBaseKey && committed.entry) {
        if (!savedRunsByBaseRef.current.has(activeBaseKey)) {
          savedRunsByBaseRef.current.set(activeBaseKey, new Map());
        }
        savedRunsByBaseRef.current.get(activeBaseKey).set(runId, {
          ...committed.entry,
          res: buildRunResultFromRecord(committed.entry, { deduplicated: false }),
        });
      }
    }
    return { syncedCount, workingData, refreshed: lastRefreshed, workflowState: st };
  }, [commitDeltaToLiveDb]);

  const openCase = useCallback(async (index, { initialObs = null, initialObsId = null, caseList = null, expectedSha = null, preserveHandoff = false, preloaded = null, gzipRequest = null, checkWorkspace = true } = {}) => {
    const list = caseList || snapRef.current.cases;
    const c = list[index];
    if (!c || !modsRef.current) return null;
    const mods = modsRef.current;
    const token = ++loadTokenRef.current;

    ++workflowFetchSeqRef.current;
    pendingWorkflowRef.current = null;
    workflowProjectionRoleRef.current = null;
    setWorkflowStateRole(null);
    setWorkflowLoading(false);
    setReady(false);
    snapRef.current.ready = false;
    setCi(index);
    snapRef.current.ci = index;
    setExportSha256('');
    exportSha256Ref.current = '';
    baseExportTextRef.current = '';
    setRevealState(false);
    setRevealedInAttempt(false);
    setReference(null);
    setReferenceStatus('');
    refRequestRef.current = null;
    setCfReceipt(null);
    setCfStatus('idle');
    setCfSessionViewed(false);
    setPinnedWrite(null);
    excludedLinesRef.current = new Set();
    setExcludedLines([]);
    setGeneratedTests(new Map());
    appliedRunIdsRef.current = new Set();
    setAskedLines(null);
    setHeroTrace(null);
    if (!preserveHandoff) {
      setRuledBranches([]);
      setHandoffError(null);
    }

    if (dbRef.current) {
      dbRef.current.free();
      dbRef.current = null;
      runRef.current = null;
    }

    const stepList = [];
    const pushStep = (n, label) => {
      if (token !== loadTokenRef.current) return;
      stepList.push({ n, label });
      setLoader({ visible: true, title: `Loading ${c.name} into Relate WASM…`, steps: [...stepList], error: null });
    };
    setLoader({ visible: true, title: `Loading ${c.name} into Relate WASM…`, steps: [], error: null });

    let db = null;
    try {
      const usePreloaded = Boolean(
        preloaded
        && preloaded.caseId === c.id
        && preloaded.db
        && !c.custom
        && !c.embedded
        && expectedSha == null
      );
      let raw;
      let rawText;
      let digest;
      let cnt;
      let buildLog;
      let totalBuildMs;

      if (usePreloaded) {
        raw = preloaded.raw;
        rawText = preloaded.rawText;
        digest = preloaded.exportSha256;
        db = preloaded.db;
        preloaded.db = null;
        cnt = preloaded.counts;
        buildLog = preloaded.buildLog;
        totalBuildMs = preloaded.buildMs;
        baseExportTextRef.current = rawText;
        setExportSha256(digest);
        exportSha256Ref.current = digest;
        if (isValidFullSha256(digest)) {
          hostedCaseShaCacheRef.current.set(c.id, digest.toLowerCase());
        }
      } else {
        const fetched = await fetchCaseDataWithDigest(c, gzipRequest);
        if (token !== loadTokenRef.current) return null;
        raw = fetched.raw;
        rawText = fetched.rawText;
        digest = fetched.exportSha256;
        baseExportTextRef.current = rawText;
        setExportSha256(digest);
        exportSha256Ref.current = digest;
        if (!c.custom && !c.embedded && isValidFullSha256(digest)) {
          hostedCaseShaCacheRef.current.set(c.id, digest.toLowerCase());
        }
      }

      // Strict full 64-hex SHA-256 equality check when opening a fingerprinted handoff link: NEVER prefix-match or silently fall back!
      const expectedShaNorm = expectedSha != null ? String(expectedSha).trim() : null;
      const shaMismatch = expectedShaNorm != null && (
        !isValidFullSha256(expectedShaNorm)
        || digest.toLowerCase() !== expectedShaNorm.toLowerCase()
      );
      if (shaMismatch) {
        setHandoffError({
          code: 'SHA_MISMATCH',
          title: 'Investigation artifact digest mismatch',
          detail: !isValidFullSha256(expectedShaNorm)
            ? `This handoff link supplied an invalid or truncated SHA-256 digest ("${expectedShaNorm}"); full 64-character hex equality is required. Loaded store "${c.id}" has digest ${digest}. Refusing to verify or select a default failure.`
            : `This handoff link targets export digest ${expectedShaNorm}, but loaded store "${c.id}" has digest ${digest}. Refusing to select a default failure from a different version.`,
          expectedSha: expectedShaNorm,
          actualSha: digest,
        });
      }

      if (!usePreloaded) {
        pushStep(raw.lines.rows.length, 'source graph rows read');
        db = new mods.RelateDb();
        cnt = { nodes: 1, rels: 0 };
        const count = (n, label) => {
          pushStep(n, label);
          if (label.endsWith('nodes')) cnt.nodes += n;
          else cnt.rels += n;
        };
        buildLog = [];
        const logB = (name, cypher, ms, rows) => buildLog.push({ name, cypher, ms, rows });
        const fastNoYield = (raw.obs?.rows?.length || 0) <= 1500;
        const coreMs = await mods.loadCore(db, raw, count, logB, { noYield: fastNoYield });
        if (token !== loadTokenRef.current) return null;
        const restMs = await mods.loadRest(db, raw, count, logB, { noYield: fastNoYield });
        if (token !== loadTokenRef.current) return null;
        totalBuildMs = coreMs + restMs;
      }

      dbRef.current = db;
      db = null; // owned by dbRef now
      qbuildRef.current = buildLog;
      qlogRef.current = [];
      runRef.current = mods.makeRunner(dbRef.current, logQuery);
      setCounts(cnt);
      setBuildMs(totalBuildMs);
      if (caseList) snapRef.current.cases = list;
      snapRef.current.ci = index;
      snapRef.current.exportSha256 = digest;

      let workingData = raw;
      let { failRows, fByN, fById } = refreshGraphFromDb(workingData);

      // M7.1 & E3.1/E3.2: Rehydrate server workspace probes & workflow nodes BEFORE local replay or selection!
      if (!c.custom && !c.embedded && serverOnlineRef.current && (checkWorkspace || workspaceCasesRef.current.has(c.id))) {
        const wsSync = await syncWorkspaceProbesFromServer(c.id, { baseData: workingData, token, expectedBaseSha: digest });
        if (token !== loadTokenRef.current) return null;
        if (wsSync.workingData) workingData = wsSync.workingData;
        if (wsSync.refreshed) {
          failRows = wsSync.refreshed.failRows;
          fByN = wsSync.refreshed.fByN;
          fById = wsSync.refreshed.fById;
        }
      }

      // Replay any saved/deferred custom probe runs belonging strictly to this (caseId, fullBaseSha256)
      const curBaseKey = baseRunKey(c.id, digest);
      const drainSavedForCase = () => {
        if (!curBaseKey) return;
        const savedMap = savedRunsByBaseRef.current.get(curBaseKey);
        if (!savedMap || savedMap.size === 0) return;
        for (const rec of [...savedMap.values()]) {
          if (token !== loadTokenRef.current) return;
          if (appliedRunIdsRef.current.has(rec.runId)) continue;
          try {
            const committed = commitDeltaToLiveDb(rec.delta, rec, { baseData: workingData });
            if (committed.data) workingData = committed.data;
            if (committed.refreshed) {
              failRows = committed.refreshed.failRows;
              fByN = committed.refreshed.fByN;
              fById = committed.refreshed.fById;
            }
            if (committed.summary) {
              savedMap.set(rec.runId, { ...rec, delta: committed.delta || rec.delta, summary: committed.summary });
            }
          } catch (replayErr) {
            console.warn('Could not replay saved custom run:', replayErr);
          }
        }
      };
      drainSavedForCase();

      let firstObsN = null;
      if (shaMismatch) {
        firstObsN = null;
      } else if (initialObsId != null) {
        const hit = fById.get(initialObsId);
        if (hit) firstObsN = hit.n;
        else {
          setHandoffError({
            code: 'OBS_NOT_FOUND',
            title: 'Target observation not found in this store',
            detail: `Observation "${initialObsId}" does not exist in "${c.id}" (${digest.slice(0, 12)}). If this came from a generated probe, import the full Investigation JSON packet.`,
          });
        }
      } else if (initialObs != null) {
        if (fByN.has(initialObs)) firstObsN = initialObs;
        else {
          setHandoffError({
            code: 'OBS_NOT_FOUND',
            title: 'Target observation ID not found',
            detail: `Observation #${initialObs} does not exist in "${c.id}". Refusing to fall back to the default failure.`,
          });
        }
      } else {
        firstObsN = failRows[0]?.n ?? null;
      }

      if (firstObsN != null) {
        const selected = selectObs(firstObsN);
        if (selected) {
          const trace = computeInputTrace(firstObsN, selected.byN);
          const obsObj = fByN.get(firstObsN);
          const rootEv = selected.byN.get(trace.evIds[0]) || selected.rows.find(e => e.step === 0) || null;
          const originEv = trace.latestCause ? selected.byN.get(trace.latestCause.event) : trace.originEv;
          const waveEdges = [...new Set([
            rootEv?.edge,
            originEv?.edge,
            ...trace.inputs.map(x => x.edge),
          ].filter(e => e != null))];
          const heroWave = waveEdges.length
            ? runRef.current('Hero oscilloscope waveform samples', mods.Q.wave, { test: obsObj.test, edges: waveEdges }).map(r => r.w)
            : [];
          setHeroTrace({ obs: obsObj, rootEv, originEv, trace, waveSamples: heroWave });
        }
      } else {
        setSel(null);
        setChain([]);
        setAllObsCauses([]);
        setByN(new Map());
        setKids(new Map());
        setPath([]);
        setFocus(null);
        setWave(new Map());
        setWaveRangeRows([]);
        setWaveWindowState(null);
        setHeroTrace({ obs: null, rootEv: null, originEv: null, trace: null, waveSamples: [] });
      }

      // Final drain in case an in-flight probe completed while openCase was selecting initial observation
      drainSavedForCase();
      lastWorkflowSigRef.current = '';
      {
        // Synthesize immediate local Revision + DV clusters synchronously (0ms network wait for E1.4), then refresh live server workflow state right after ready!
        // E4.1: Always use actual DUT RTL SHA-256 (never neutral export JSON digest!).
        const dutSha = c.dut_rtl_sha256 || '';
        const localClusters = computeLocalDvClusters();
        const firstProg = localClusters[0]?.programs?.[0] || failRows?.[0]?.test || '';
        const shortId = String(c.id).replace(/^picorv32-/, '');
        const localRev = {
          id: dutSha ? `rev-${c.id}-${dutSha.slice(0, 12)}` : `rev-${c.id}-unavailable`,
          case_id: c.id,
          rtl_sha: dutSha,
          rtl_path: '',
          label: `${c.id} DUT revision`,
          oracle: c.custom ? 'Custom .rl store evidence' : 'Differential golden RTL (open-loop Yosys pin replay for archived programs)',
          sample_phase: c.custom ? 'recorded sample phase' : 'pre-posedge (edge_ns + 9.999 ns)',
          replay_command: (!c.custom && firstProg)
            ? `cd examples/picorv32/cases/${shortId}/${firstProg} && yosys -q -s run.ys`
            : 'python3 agent/server.py',
          created_at: '',
        };
        const seeded = applyWorkflowStateToWasm({
          case_id: c.id,
          workspace_exists: false,
          default_revision: localRev,
          default_archived_run: {
            id: `run-archived-${c.id}`, kind: 'archived_suite', test: 'archived_suite',
            total_obs: raw?.case?.total_obs || 0, fail_obs: raw?.case?.fail_obs || 0, pass_obs: raw?.case?.pass_obs || 0,
            passed: (raw?.case?.fail_obs || 0) === 0, asm_sha256: '', rtl_sha: dutSha,
            actor: 'dv_regression', role: 'DV', created_at: '', revision_id: localRev.id, fix_id: null, bug_id: null,
          },
          dv_clusters: localClusters,
          revisions: [], bugs: [], verdicts: [], counterfactuals: [], fixes: [], runs: [],
        }, { logViews: true, force: true });
        // Static cases use this empty-workspace projection as their final DV/RTL view.
        if (seeded && (c.embedded || !serverOnlineRef.current)) {
          setWorkflowStateRole(workflowProjectionRoleRef.current);
        }
      }
      snapRef.current.ready = true;
      setReady(true);
      setLoader({ visible: false, title: '', steps: [], error: null });
      loadGeistFontsDeferred();
      if (!c.embedded && serverOnlineRef.current) {
        refreshWorkflowState({ silent: true, force: true });
      }
      return { exportSha256: digest, failRows, fByN, fById };
    } catch (err) {
      if (token !== loadTokenRef.current) return null;
      setLoader({
        visible: true,
        title: `Could not load ${c.name}`,
        steps: stepList,
        error: String(err?.message || err),
      });
      return null;
    } finally {
      if (db) db.free();
    }
  }, [applyWorkflowStateToWasm, commitDeltaToLiveDb, computeInputTrace, computeLocalDvClusters, logQuery, refreshGraphFromDb, refreshWorkflowState, selectObs, syncWorkspaceProbesFromServer]);

  // Boot WASM + manifest in parallel (consuming window.__rtlBoot preloaded promises/DB when available for E1.4)
  const boot = useCallback(async () => {
    const pre = typeof window !== 'undefined' ? window.__rtlBoot : null;
    if (!pre?.preloadedDb) {
      setLoader({ visible: true, title: 'Starting Relate WASM…', steps: [], error: null });
    }
    try {
      const [mods, casesBundle] = await Promise.all([
        loadRuntimeModules(),
        pre?.casesData || window.__rtlReadCaseManifest?.() ||
          fetch(resolveAsset('cases.json'), { cache: 'no-store' }).then(async r => {
              if (!r.ok) throw new Error(`Case manifest unavailable (${r.status})`);
              return {
                list: await r.json(),
                noStore: /(?:^|,)\s*no-store\s*(?:,|$)/i.test(r.headers.get('Cache-Control') || ''),
              };
            }),
      ]);
      modsRef.current = mods;
      const initialGzip = casesBundle?.initialGzip;
      if (initialGzip) delete casesBundle.initialGzip;
      const list = casesBundle?.list;
      if (!Array.isArray(list) || !list.length) throw new Error('Case manifest is empty');
      setCases(list);
      snapRef.current.cases = list;

      let wsCases = new Set();
      if (casesBundle?.noStore) {
        try {
          const info = pre?.statusData
            ? await pre.statusData
            : await fetch(resolveAsset('api/status'), { cache: 'no-store' }).then(r => (r.ok ? r.json() : null));
          if (info) {
            serverOnlineRef.current = true;
            wsCases = new Set(Array.isArray(info.workspace_cases) ? info.workspace_cases : []);
            workspaceCasesRef.current = wsCases;
            setAgent({
              on: !!info.agent,
              busy: false,
              model: info.model || null,
              runner: !!info.runner,
              draft: !!info.draft,
              local: true,
              workflowRole: info.workflow_role,
              sources: info.local_sources || {},
              supportedCases: info.supported_runner_cases || [],
              customStore: info.custom_store || null,
              selftest: info.selftest || null,
              keySource: info.key_source || null,
              suggestedModels: Array.isArray(info.suggested_models) ? info.suggested_models : [],
            });
          }
        } catch { /* static hosting */ }
      }

      const params = new URLSearchParams(location.search);
      const wantCase = params.get('case');
      const wantObs = params.get('obs');
      const wantObsId = params.get('obsId');
      let idx = 0;
      if (wantCase) {
        const found = list.findIndex(x => x.id === wantCase);
        if (found < 0) {
          setHandoffError({
            code: 'CASE_NOT_FOUND',
            title: `Case "${wantCase}" is not available on this host`,
            detail: `The requested store "${wantCase}" is not in this server's manifest (${list.map(x => x.id).join(', ')}). Import the full Investigation JSON packet with its matching base or run against the matching store.`,
          });
          setReady(true);
          setLoader({ visible: false, title: '', steps: [], error: null });
          return;
        }
        idx = found;
      }
      const targetCase = list[idx];
      let preloaded = null;
      if (pre?.preloadedDb && targetCase && !targetCase.custom && !params.has('sha')) {
        try {
          const built = await pre.preloadedDb;
          if (built && built.caseId === targetCase.id) preloaded = built;
        } catch {}
      }
      await openCase(idx, {
        initialObs: wantObs != null && wantObs !== '' ? Number(wantObs) : null,
        initialObsId: wantObsId || null,
        expectedSha: params.has('sha') ? params.get('sha') : null,
        caseList: list,
        preloaded,
        gzipRequest: initialGzip && initialGzip.entry === targetCase && !params.has('sha') ? initialGzip.request : null,
        checkWorkspace: wsCases.has(targetCase?.id),
      });
    } catch (err) {
      setLoader({
        visible: true,
        title: 'Relate initialization failed',
        steps: [],
        error: String(err?.message || err),
      });
    }
  }, [openCase]);

  useLayoutEffect(() => {
    boot();
    return () => {
      loadTokenRef.current++;
      if (dbRef.current) {
        dbRef.current.free();
        dbRef.current = null;
      }
    };
  }, [boot]);

  // Poll /api/status while background container self-tests are running (stops once passed/failed)
  useEffect(() => {
    if (!agent.local || agent.selftest?.state !== 'running') return;
    let active = true;
    const timer = setInterval(async () => {
      try {
        const st = await fetch(resolveAsset('api/status'), { cache: 'no-store' });
        if (!st.ok || !active) return;
        const info = await st.json();
        setAgent(prev => ({ ...prev, selftest: info.selftest || null }));
      } catch {}
    }, 4000);
    return () => { active = false; clearInterval(timer); };
  }, [agent.local, agent.selftest?.state]);

  const runLocalGuidedQuestion = useCallback((question) => {
    const mods = modsRef.current;
    const s = snapRef.current;
    const qLow = String(question || '').toLowerCase();
    const lineMatch = question.match(/\b(?:line\s*|L)(\d{2,5})\b/i);
    const askedLine = lineMatch ? Number(lineMatch[1]) : null;

    if (!askedLine && /(pass|diverge|first|compare|which tests|which outputs)/i.test(qLow)) {
      const summary = runRef.current('Summarize all testcases', mods.Q.testcaseSummary);
      const failing = summary.filter(r => r.fail_obs > 0).map(r =>
        `- \`${r.test}\` has ${plural(r.fail_obs, 'failing check', 'failing checks')}. First mismatch on \`${r.first_out}\` at edge ${r.first_edge}, actual \`${hexv(r.first_actual)}\`, expected \`${hexv(r.first_expected)}\`.`);
      const passing = summary.filter(r => r.fail_obs === 0).map(r =>
        `- \`${r.test}\` passed all ${plural(r.total_obs, 'check', 'checks')}.`);
      return {
        answer: [`${plural(failing.length, 'program diverges', 'programs diverge')} from reference. ${plural(passing.length, 'program passes', 'programs pass')} every check.`, ...failing, ...passing].join('\n'),
        actions: [],
      };
    }

    if (!askedLine && /(most failure|register writes|across all|shared writes)/i.test(qLow)) {
      const rows = runRef.current('Count failures by register write', mods.Q.sharedWrites);
      if (!rows.length) return { answer: 'No register writes appear on the failing cause chains.', actions: [] };
      return {
        answer: [
          `The write to \`${rows[0].signal}\` on **L${rows[0].line}** appears on ${plural(rows[0].failures, 'failing trail', 'failing trails')}, the highest count in the suite.`,
          ...rows.map(r => `- **${plural(r.failures, 'failing check', 'failing checks')}** at \`L${r.line}\` for \`${r.signal}\` (\`${strip(r.code)}\`).`),
        ].join('\n'),
        actions: [],
      };
    }

    const f = s.failByN.get(s.sel) || s.fails[0];
    if (!f) return { answer: 'All testcases passed. There are no failing observations to trace.', actions: [] };

    if (askedLine) {
      const shared = runRef.current(`Failures sharing L${askedLine}`, mods.Q.failuresSharingLine, { line: askedLine });
      const total = shared.reduce((a, r) => a + r.failures, 0);
      const pathRow = runRef.current(`Find path to L${askedLine}`, mods.Q.findPathToLine, { n: f.n, line: askedLine })[0];
      const actions = [{ type: 'select', obs: f.n }];
      if (pathRow?.events?.length) actions.push({ type: 'path', obs: f.n, events: pathRow.events });
      actions.push({ type: 'lines', lines: [askedLine], label: `on ${total}/${s.meta.fail_obs} failing trails` });
      return {
        answer: [
          `Line **L${askedLine}** (\`${strip(s.textMap.get(askedLine) || '')}\`) sits on **${total} of ${s.meta.fail_obs}** failing observation trails across **${shared.length}** failing test(s).`,
          pathRow ? `Found a **${pathRow.steps}-step** \`CAUSED_BY\` path directly to \`L${askedLine}\`.` : '',
        ].filter(Boolean).join('\n\n'),
        actions,
      };
    }

    const { evIds, originEv, inputs, rejectedSameInputs, latestCause, verdict, referenceMode, audited_guard_receipt, note, input_ports } = computeInputTrace(f.n);
    const shared = originEv?.line != null
      ? runRef.current(`Count failures sharing L${originEv.line}`, mods.Q.failuresSharingLine, { line: originEv.line })
      : [];
    const totalShared = shared.reduce((a, r) => a + r.failures, 0);

    const bullets = evIds.map((id, idx) => {
      const e = s.byN.get(id);
      if (!e) return '';
      if (idx === 0) return `- **Failure (Edge ${e.edge})**: \`${e.signal}\` = \`${hexv(e.value)}\` (expected \`${hexv(e.expected_value)}\`) in \`${f.test}\``;
      return `- **Step ${idx} (Edge ${e.edge})**: \`${e.signal}\` = \`${hexv(e.value)}\`${e.line ? ` at **L${e.line}** (\`${strip(s.textMap.get(e.line))}\`)` : ''}`;
    }).filter(Boolean);

    const sameNote = rejectedSameInputs.length
      ? `Soundness guard: equal-valued input ${rejectedSameInputs.map(x => `\`${x.signal} = ${hexv(x.value)}\` at ${x.line != null ? `**L${x.line}**` : `Edge ${x.edge}`}`).join(', ')} matched the reference run (\`delta = same\`) and remains a recorded dependency.`
      : '';
    const inputSummary = ['data', 'control'].map(rel => {
      const list = inputs.filter(x => x.relation === rel);
      if (!list.length) return '';
      return `Direct ${rel} causes: ${list.map(x => `\`${x.signal} = ${hexv(x.value)}\` (Edge ${x.edge}${x.line != null ? `, L${x.line}` : ''}${x.guard != null ? `, via L${x.guard}` : ''}${x.delta ? `, delta = ${x.delta}` : ''})`).join(', ')}.`;
    }).filter(Boolean).join('\n');

    const actions = [{ type: 'select', obs: f.n }];
    if (latestCause) actions.push({ type: 'path', obs: f.n, events: [originEv.n, latestCause.event] });
    else if (evIds.length > 1) actions.push({ type: 'path', obs: f.n, events: evIds });
    if (originEv?.line != null) actions.push({ type: 'lines', lines: [originEv.line], label: `trace endpoint (${totalShared}/${s.meta.fail_obs} fails)` });

    return {
      answer: [
        referenceMode === 'internal_reference'
          ? 'Diagnostic mode uses internal reference values and delta.'
          : 'No internal reference comparison is available for this trace.',
        originEv ? `**${verdict.replaceAll('_', ' ')}** at \`${originEv.signal}\` E${originEv.edge}${originEv.line != null ? ` (L${originEv.line})` : ''}.`
          : 'No recorded input for this check.',
        note,
        input_ports?.length ? `Input ports ${input_ports.join(', ')}.` : '',
        audited_guard_receipt ? formatAuditedGuard(audited_guard_receipt) : '',
        bullets.join('\n'),
        sameNote,
        inputSummary,
        originEv?.line != null ? `Line **L${originEv.line}** appears on **${totalShared} of ${s.meta.fail_obs}** failing trails across ${plural(shared.length, 'test', 'tests')}.` : '',
      ].filter(Boolean).join('\n\n'),
      actions,
    };
  }, [computeInputTrace]);

  const askQuestion = useCallback(async (question) => {
    const q = String(question || '').trim();
    if (!q || !runRef.current) return null;
    const s = snapRef.current;
    const reqCase = s.cases[s.ci] || null;
    const reqCaseId = reqCase?.id || '';
    const reqBaseSha = (s.exportSha256 || exportSha256Ref.current || '').toLowerCase();
    const reqBaseKey = baseRunKey(reqCaseId, reqBaseSha);
    const reqLoadToken = loadTokenRef.current;

    const isOriginStillActive = () => (
      loadTokenRef.current === reqLoadToken
      && (snapRef.current.cases[snapRef.current.ci]?.id || '') === reqCaseId
      && (snapRef.current.exportSha256 || exportSha256Ref.current || '').toLowerCase() === reqBaseSha
      && dbRef.current != null
      && snapRef.current.ready === true
    );

    const firstIdx = qlogRef.current.length;
    setAgent(a => ({ ...a, busy: true }));
    try {
      let res;
      if (s.agent.on) {
        const f = s.failByN.get(s.sel);
        const r = await fetch(resolveAsset('api/ask'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            case: reqCaseId,
            question: q,
            page: {
              obs: s.sel,
              path_events: s.path.map(e => e.n),
              focus_event: s.focus,
              failure: f ? { test: f.test, output: f.out, edge: f.edge, got: f.actual, expected: f.expected } : null,
            },
          }),
        });
        res = await r.json();
        if (!r.ok) throw new Error(res.error || `Server error ${r.status}`);
        if (!isOriginStillActive()) {
          // User switched cases or reloaded while /api/ask was in flight:
          // NEVER mutate the active foreign graph or UI selection; defer any probe strictly under originating (reqCaseId, reqBaseSha).
          for (const a of res.actions || []) {
            if (a.type === 'add_testcase' && a.result?.delta) {
              const ar = a.result;
              const delta = ar.delta;
              const cleanName = ar.test || delta.test;
              const asmText = ar.asm || '';
              const asmSha = ar.asm_sha256 || delta.asm_sha256 || (asmText ? sha256HexSync(normalizeAsm(asmText)) : '');
              const runId = ar.run_id || delta.run_id || `probe-${cleanName}`;
              const runDigest = ar.run_digest || delta.run_digest || '';
              if (reqCaseId && ar.workspace_counts) workspaceCasesRef.current.add(reqCaseId);
              if (reqBaseKey) {
                if (!savedRunsByBaseRef.current.has(reqBaseKey)) savedRunsByBaseRef.current.set(reqBaseKey, new Map());
                const rec = {
                  runId,
                  runDigest,
                  asmSha256: asmSha,
                  name: cleanName,
                  desc: ar.description || delta.description || 'Agent-generated probe',
                  asm: asmText,
                  qualifiers: ar.qualifiers || delta.qualifiers || null,
                  summary: {
                    total_obs: ar.total_obs ?? delta.obs?.length ?? 0,
                    fail_obs: ar.fail_obs ?? delta.fail_count ?? 0,
                    pass_obs: ar.pass_obs ?? delta.pass_count ?? 0,
                    passed: Boolean(ar.passed),
                    first_fail: ar.first_fail ?? null,
                    elapsed_s: ar.elapsed_s ?? null,
                    run_id: runId,
                    run_digest: runDigest,
                  },
                  delta,
                };
                savedRunsByBaseRef.current.get(reqBaseKey).set(runId, {
                  ...rec,
                  res: buildRunResultFromRecord(rec, { deduplicated: false }),
                });
              }
            }
          }
          return { question: q, deferredToCase: reqCaseId, stale: true };
        }
        for (const step of res.steps || []) {
          for (const qr of step.queries || []) {
            logQuery(`Agent: ${qr.name}`, qr.cypher, qr.ms, qr.rows, qr.params, qr.sampleRows || [], 'Local native snapshot');
          }
        }
      } else {
        res = runLocalGuidedQuestion(q);
      }

      // Apply resulting UI navigation & testcase actions strictly bound to (reqCaseId, reqBaseSha, reqLoadToken)
      for (const a of res.actions || []) {
        if (!isOriginStillActive()) {
          if (a.type === 'add_testcase' && a.result?.delta && reqCaseId && a.result.workspace_counts) {
            workspaceCasesRef.current.add(reqCaseId);
          }
          return { question: q, deferredToCase: reqCaseId, stale: true };
        }
        if (a.type === 'add_testcase' && a.result?.delta) {
          const r = a.result;
          const delta = r.delta;
          const cleanName = r.test || delta.test;
          const asmText = r.asm || '';
          const asmSha = r.asm_sha256 || delta.asm_sha256 || (asmText ? sha256HexSync(normalizeAsm(asmText)) : '');
          const runId = r.run_id || delta.run_id || `probe-${cleanName}`;
          const runDigest = r.run_digest || delta.run_digest || '';
          if (reqCaseId && r.workspace_counts) workspaceCasesRef.current.add(reqCaseId);

          // If another tab persisted earlier probes into workspace/<case>.rl before this probe, sync them in canonical order first!
          const firstDeltaObsN = Array.isArray(delta.obs) && delta.obs.length ? Number(delta.obs[0][0]) : null;
          const localMaxObsN = getDbSnapshot()?.maxObsN ?? -1;
          const missingPriorProbes = Boolean(
            serverOnlineRef.current
            && reqCaseId
            && !reqCase?.custom
            && !reqCase?.embedded
            && (
              (firstDeltaObsN != null && firstDeltaObsN > localMaxObsN + 1)
              || (r.workspace_counts?.total_tests != null && Number(r.workspace_counts.total_tests) > (snapRef.current.testSummary?.length || 0) + 1)
            )
          );
          if (missingPriorProbes) {
            await syncWorkspaceProbesFromServer(reqCaseId, { token: reqLoadToken });
            if (!isOriginStillActive()) return { question: q, deferredToCase: reqCaseId, stale: true };
          }

          if (!appliedRunIdsRef.current.has(runId) && !snapRef.current.generatedTests?.has(cleanName)) {
            const canPreserve = Boolean(r.workspace_counts && firstDeltaObsN != null && firstDeltaObsN > (getDbSnapshot()?.maxObsN ?? -1));
            const committed = commitDeltaToLiveDb(delta, {
              runId,
              runDigest,
              asmSha256: asmSha,
              name: cleanName,
              desc: r.description || delta.description || 'Agent-generated probe',
              asm: asmText,
              qualifiers: r.qualifiers || delta.qualifiers || null,
              summary: {
                total_obs: r.total_obs ?? delta.obs?.length ?? 0,
                fail_obs: r.fail_obs ?? delta.fail_count ?? 0,
                pass_obs: r.pass_obs ?? delta.pass_count ?? 0,
                passed: Boolean(r.passed),
                first_fail: r.first_fail ?? null,
                elapsed_s: r.elapsed_s ?? null,
                run_id: runId,
                run_digest: runDigest,
              },
              delta,
            }, { preserveCanonicalIds: canPreserve });
            if (reqBaseKey && committed.entry) {
              if (!savedRunsByBaseRef.current.has(reqBaseKey)) savedRunsByBaseRef.current.set(reqBaseKey, new Map());
              savedRunsByBaseRef.current.get(reqBaseKey).set(runId, {
                ...committed.entry,
                res: buildRunResultFromRecord(committed.entry, { deduplicated: false }),
              });
            }
          }
        } else if (a.type === 'select') {
          let targetN = null;
          if (a.obs_id) targetN = snapRef.current.failById.get(a.obs_id)?.n ?? null;
          if (targetN == null && a.obs != null && snapRef.current.failByN.has(Number(a.obs))) {
            targetN = Number(a.obs);
          }
          if (targetN == null && serverOnlineRef.current && reqCaseId && !reqCase?.custom && !reqCase?.embedded) {
            await syncWorkspaceProbesFromServer(reqCaseId, { token: reqLoadToken });
            if (!isOriginStillActive()) return { question: q, deferredToCase: reqCaseId, stale: true };
            if (a.obs_id) targetN = snapRef.current.failById.get(a.obs_id)?.n ?? null;
            if (targetN == null && a.obs != null && snapRef.current.failByN.has(Number(a.obs))) {
              targetN = Number(a.obs);
            }
          }
          if (targetN != null && isOriginStillActive()) selectObs(targetN);
        } else if (a.type === 'path' && a.events?.length) {
          if (a.obs != null && snapRef.current.sel !== Number(a.obs) && snapRef.current.failByN.has(Number(a.obs))) {
            selectObs(Number(a.obs));
          }
          const last = a.events.at(-1);
          if (snapRef.current.byN.has(last)) showEventPath(last);
        } else if (a.type === 'lines' && a.lines?.length) {
          setAskedLines({ lines: a.lines.filter(l => snapRef.current.textMap.has(l)), label: a.label });
        }
      }

      const reads = qlogRef.current.slice(firstIdx);
      const ms = reads.reduce((acc, x) => acc + x.ms, 0);
      return {
        question: q,
        answer: res.answer || 'No finding returned.',
        proposedClaim: res.proposed_claim,
        claimValidation: res.claim_validation,
        queryCount: reads.length,
        ms,
        firstQueryIndex: firstIdx,
        engine: s.agent.on ? 'Relate server' : 'Relate WASM',
      };
    } finally {
      setAgent(a => ({ ...a, busy: false }));
    }
  }, [commitDeltaToLiveDb, getDbSnapshot, logQuery, runLocalGuidedQuestion, selectObs, showEventPath, syncWorkspaceProbesFromServer]);

  const runCustomQuery = useCallback((cypher) => {
    const q = String(cypher || '').trim();
    const mods = modsRef.current;
    if (!q || !dbRef.current || !mods) return { ok: false, error: 'Engine not ready' };
    const params = /\$n\b/.test(q) ? { n: snapRef.current.sel } : undefined;
    const started = performance.now();

    // M4.2: Strictly reject write clauses (mixed case, after // or /* */ comments) before execution.
    if (typeof mods.detectCypherWriteClause === 'function') {
      const check = mods.detectCypherWriteClause(q);
      if (check?.blocked) {
        const errMsg = `READ_ONLY_CONSOLE: ${check.reason}`;
        logQuery('Your query (blocked)', q, performance.now() - started, 0, params);
        qlogRef.current[qlogRef.current.length - 1].error = errMsg;
        setQueryBump(n => n + 1);
        return { ok: false, blocked: true, error: errMsg };
      }
    }

    try {
      const raw = dbRef.current.execute(q, params ? JSON.stringify(params) : null);
      const ms = performance.now() - started;
      const parsed = JSON.parse(raw);
      // Defense-in-depth: if Relate result stats ever report a write (even alongside an error), taint the session and block export until reload!
      if (typeof mods.hasWriteStats === 'function' && mods.hasWriteStats(parsed?.stats)) {
        const msg = 'SESSION_TAINTED: Query result stats reported a graph write; handoff export is blocked until reload.';
        taintSession(msg);
        const rows = Array.isArray(parsed) ? parsed : (parsed?.rows || []);
        logQuery('Your query (write detected)', q, ms, rows.length, params, rows.slice(0, 25));
        qlogRef.current[qlogRef.current.length - 1].error = msg;
        setQueryBump(n => n + 1);
        return { ok: false, tainted: true, error: msg, stats: parsed.stats };
      }
      if (parsed?.error) throw new Error(parsed.error);
      const rows = Array.isArray(parsed) ? parsed : (parsed?.rows || []);
      logQuery('Your query', q, ms, rows.length, params, rows.slice(0, 25));
      const last = qlogRef.current[qlogRef.current.length - 1];
      if (last && last.cypher === q) last.table = rows.slice(0, 25);
      setQueryBump(n => n + 1);
      return { ok: true, rows, receipt: last };
    } catch (err) {
      const errMsg = String(err?.message || err);
      logQuery('Your query', q, performance.now() - started, 0, params);
      qlogRef.current[qlogRef.current.length - 1].error = errMsg;
      setQueryBump(n => n + 1);
      return { ok: false, error: errMsg };
    }
  }, [logQuery, taintSession]);

  const runGeneratedTestcase = useCallback(async ({ name, desc, asm, _testOpts = null }) => {
    const s = snapRef.current;
    const mods = modsRef.current;
    const activeCase = s.cases[s.ci];
    if (!activeCase || !dbRef.current || !mods) throw new Error('Engine not ready');
    if (activeCase.custom) {
      throw new Error('Live PicoRV32 probe simulation is disabled for custom .rl stores.');
    }

    const cleanName = String(name || '').trim().replace(/[^A-Za-z0-9_]/g, '_');
    if (!cleanName) throw new Error('Testcase name is required.');
    const normAsm = normalizeAsm(asm);
    if (!normAsm) throw new Error('RV32I assembly program cannot be empty.');

    const reqCaseId = activeCase.id;
    const reqBaseSha = s.exportSha256 || exportSha256Ref.current || '';
    const reqBaseKey = baseRunKey(reqCaseId, reqBaseSha);
    const dedupKey = `${reqBaseKey || reqCaseId}::${cleanName}::${normAsm}`;

    if (inFlightRunsRef.current.has(dedupKey)) {
      return inFlightRunsRef.current.get(dedupKey);
    }

    // Check if this exact (caseId, fullBaseSha256, name, asm) was already simulated or imported: idempotent retry!
    // ALWAYS return the live post-reindex summary (NEVER stale pre-reindex rec.res)!
    const caseSaved = reqBaseKey ? savedRunsByBaseRef.current.get(reqBaseKey) : null;
    if (caseSaved) {
      for (const rec of caseSaved.values()) {
        if (rec.name === cleanName && normalizeAsm(rec.asm) === normAsm) {
          let liveRec = snapRef.current.generatedTests?.get(cleanName) || rec;
          if (!appliedRunIdsRef.current.has(rec.runId)) {
            const committed = commitDeltaToLiveDb(rec.delta, rec, { testOpts: _testOpts });
            liveRec = committed.entry || { ...rec, delta: committed.delta || rec.delta, summary: committed.summary || rec.summary };
            caseSaved.set(rec.runId, liveRec);
          }
          return buildRunResultFromRecord(liveRec, { deduplicated: true });
        }
        if (rec.name === cleanName) {
          throw new Error(`Probe "${cleanName}" already exists in ${activeCase.name} with different assembly. Choose a new name.`);
        }
      }
    }
    const liveExisting = snapRef.current.generatedTests?.get(cleanName);
    if (liveExisting) {
      if (normalizeAsm(liveExisting.asm) === normAsm) {
        return buildRunResultFromRecord(liveExisting, { deduplicated: true });
      }
      throw new Error(`Probe "${cleanName}" already exists in ${activeCase.name} with different assembly. Choose a new name.`);
    }
    if (s.testSummary.some(t => t.test === cleanName)) {
      throw new Error(`Test "${cleanName}" already exists in ${activeCase.name}. Choose a distinct probe name.`);
    }

    const dbSnap = getDbSnapshot();
    const nextObsN = (dbSnap?.maxObsN ?? -1) + 1;
    const nextEventN = (dbSnap?.maxEventN ?? -1) + 1;

    const work = (async () => {
      const r = await fetch(resolveAsset('api/testcase/run'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          case: reqCaseId,
          name: cleanName,
          description: desc,
          asm,
          next_obs_n: nextObsN,
          next_event_n: nextEventN,
        }),
      });
      const res = await r.json();
      if (!r.ok) throw new Error(res.error || `Simulation failed (${r.status})`);

      const totalObs = res.total_obs ?? res.summary?.total_obs ?? res.delta?.obs?.length ?? 0;
      const failObs = res.fail_obs ?? res.summary?.fail_obs ?? res.delta?.fail_count ?? 0;
      const passObs = res.pass_obs ?? res.summary?.pass_obs ?? res.delta?.pass_count ?? (totalObs - failObs);
      const runId = res.run_id || res.delta?.run_id || `probe-${cleanName}-${(await sha256Hex(dedupKey)).slice(0, 12)}`;
      const runDigest = res.run_digest || res.delta?.run_digest || await sha256Hex(dedupKey);
      const normalizedSummary = {
        total_obs: totalObs,
        fail_obs: failObs,
        pass_obs: passObs,
        passed: failObs === 0,
        first_fail: res.first_fail ?? res.summary?.first_fail ?? null,
        elapsed_s: res.elapsed_s ?? res.summary?.elapsed_s ?? null,
        run_id: runId,
        run_digest: runDigest,
      };
      const normalizedRes = {
        ...res,
        run_id: runId,
        run_digest: runDigest,
        total_obs: totalObs,
        fail_obs: failObs,
        pass_obs: passObs,
        summary: normalizedSummary,
      };
      const runRecord = {
        runId,
        runDigest,
        asmSha256: res.asm_sha256 || await sha256Hex(normAsm),
        name: cleanName,
        desc: desc || '',
        asm,
        qualifiers: res.qualifiers || res.delta?.qualifiers || null,
        summary: normalizedSummary,
        delta: { ...res.delta, run_id: runId, run_digest: runDigest, description: desc || '' },
        res: normalizedRes,
      };

      // Case-switch race guard scoped strictly by (caseId, fullBaseSha256):
      // 1) If the user switched to another case or a colliding-ID custom base with a different SHA,
      //    NEVER touch the other graph; defer into savedRunsByBaseRef under reqBaseKey.
      // 2) If the user switched away and ALREADY returned to the exact same (reqCaseId, reqBaseSha)
      //    and it is active & ready, hydrate immediately into the active live DB!
      const targetCaseActiveAndReady = (
        snapRef.current.cases[snapRef.current.ci]?.id === reqCaseId
        && (snapRef.current.exportSha256 || '').toLowerCase() === reqBaseSha.toLowerCase()
        && dbRef.current != null
        && snapRef.current.ready === true
      );
      if (!targetCaseActiveAndReady) {
        if (reqBaseKey) {
          if (!savedRunsByBaseRef.current.has(reqBaseKey)) {
            savedRunsByBaseRef.current.set(reqBaseKey, new Map());
          }
          savedRunsByBaseRef.current.get(reqBaseKey).set(runId, runRecord);
        }
        return { ...normalizedRes, deferredToCase: reqCaseId };
      }

      if (res.workspace_counts) workspaceCasesRef.current.add(reqCaseId);
      const firstDeltaObsN = Array.isArray(runRecord.delta?.obs) && runRecord.delta.obs.length ? Number(runRecord.delta.obs[0][0]) : null;
      const curMaxObsN = getDbSnapshot()?.maxObsN ?? -1;
      if (!_testOpts && serverOnlineRef.current && firstDeltaObsN != null && firstDeltaObsN > curMaxObsN + 1) {
        const syncToken = loadTokenRef.current;
        const syncRes = await syncWorkspaceProbesFromServer(reqCaseId, { token: syncToken, expectedBaseSha: reqBaseSha });
        const stillTarget = (
          !syncRes?.aborted
          && loadTokenRef.current === syncToken
          && snapRef.current.cases[snapRef.current.ci]?.id === reqCaseId
          && (snapRef.current.exportSha256 || '').toLowerCase() === reqBaseSha.toLowerCase()
          && dbRef.current != null
          && snapRef.current.ready === true
        );
        if (!stillTarget) {
          if (reqBaseKey) {
            if (!savedRunsByBaseRef.current.has(reqBaseKey)) savedRunsByBaseRef.current.set(reqBaseKey, new Map());
            savedRunsByBaseRef.current.get(reqBaseKey).set(runId, runRecord);
          }
          return { ...normalizedRes, deferredToCase: reqCaseId };
        }
      }

      // Atomic append on active intended case: if this throws (e.g. injected failure), DB rolls back & savedRuns is NOT populated.
      const canPreserve = Boolean(!_testOpts && res.workspace_counts && firstDeltaObsN != null && firstDeltaObsN > (getDbSnapshot()?.maxObsN ?? -1));
      const committed = commitDeltaToLiveDb(runRecord.delta, runRecord, { testOpts: _testOpts, preserveCanonicalIds: canPreserve });
      const finalEntry = committed.entry || {
        ...runRecord,
        summary: committed.summary || normalizedSummary,
        delta: committed.delta || runRecord.delta,
      };
      const finalResult = buildRunResultFromRecord(finalEntry, { deduplicated: committed.deduplicated });
      if (reqBaseKey) {
        if (!savedRunsByBaseRef.current.has(reqBaseKey)) {
          savedRunsByBaseRef.current.set(reqBaseKey, new Map());
        }
        savedRunsByBaseRef.current.get(reqBaseKey).set(runId, {
          ...finalEntry,
          res: finalResult,
        });
      }
      return {
        ...normalizedRes,
        ...finalResult,
      };
    })();

    inFlightRunsRef.current.set(dedupKey, work);
    try {
      return await work;
    } finally {
      inFlightRunsRef.current.delete(dedupKey);
    }
  }, [commitDeltaToLiveDb, getDbSnapshot, syncWorkspaceProbesFromServer]);

  const importProbeDelta = useCallback((runRecord) => {
    const s = snapRef.current;
    const activeCase = s.cases[s.ci];
    if (!activeCase || !runRecord?.delta) throw new Error('No active case or probe delta to import.');
    const runId = runRecord.runId || runRecord.delta.run_id || `probe-${runRecord.delta.test}`;
    const asmSha256 = runRecord.asmSha256 || runRecord.delta.asm_sha256 || (runRecord.asm ? sha256HexSync(normalizeAsm(runRecord.asm)) : '');
    const committed = commitDeltaToLiveDb(runRecord.delta, { ...runRecord, runId, asmSha256 });
    const finalEntry = committed.entry || {
      ...runRecord,
      runId,
      asmSha256,
      summary: committed.summary || runRecord.summary,
      delta: committed.delta || runRecord.delta,
    };
    const finalResult = buildRunResultFromRecord(finalEntry, { deduplicated: false });
    const curBaseKey = baseRunKey(activeCase.id, s.exportSha256 || exportSha256Ref.current);
    if (curBaseKey) {
      if (!savedRunsByBaseRef.current.has(curBaseKey)) {
        savedRunsByBaseRef.current.set(curBaseKey, new Map());
      }
      savedRunsByBaseRef.current.get(curBaseKey).set(runId, {
        ...finalEntry,
        res: finalResult,
      });
    }
    return committed;
  }, [commitDeltaToLiveDb]);

  // Verify whether a non-custom hosted archived case matches (caseId, full 64-hex exportSha256) independently of transport.
  const findHostedArchivedMatch = useCallback(async (caseId, expectedSha) => {
    const shaNorm = String(expectedSha || '').trim().toLowerCase();
    if (!caseId || !isValidFullSha256(shaNorm)) {
      return { matched: false, hostedIdx: -1, hosted: null, hostedSha: null };
    }
    const s = snapRef.current;
    if (s.agent?.customStore) {
      return { matched: false, hostedIdx: -1, hosted: null, hostedSha: null };
    }
    const hostedIdx = s.cases.findIndex(c => c.id === caseId && !c.custom && !c.embedded && Boolean(c.file));
    if (hostedIdx < 0) {
      return { matched: false, hostedIdx: -1, hosted: null, hostedSha: null };
    }
    const hosted = s.cases[hostedIdx];
    let hostedSha = hostedCaseShaCacheRef.current.get(hosted.id) || null;
    if (!hostedSha && s.ci === hostedIdx && isValidFullSha256(s.exportSha256)) {
      hostedSha = s.exportSha256.toLowerCase();
      hostedCaseShaCacheRef.current.set(hosted.id, hostedSha);
    }
    if (!hostedSha) {
      try {
        const fetched = await fetchCaseDataWithDigest(hosted);
        if (isValidFullSha256(fetched?.exportSha256)) {
          hostedSha = fetched.exportSha256.toLowerCase();
          hostedCaseShaCacheRef.current.set(hosted.id, hostedSha);
        }
      } catch {
        return { matched: false, hostedIdx: -1, hosted: null, hostedSha: null };
      }
    }
    const matched = Boolean(hostedSha && hostedSha === shaNorm);
    return { matched, hostedIdx: matched ? hostedIdx : -1, hosted: matched ? hosted : null, hostedSha };
  }, []);

  const addRuledBranch = useCallback(item => {
    if (!item || !item.obsId || item.eventN == null) return;
    const id = `${item.obsId}::${item.eventN}::${item.line ?? ''}`;
    setRuledBranches(prev => {
      const filtered = prev.filter(x => x.id !== id);
      return [...filtered, { ...item, id, recordedAt: new Date().toISOString() }];
    });
  }, []);

  const clearSelection = useCallback(() => {
    setSel(null);
    setChain([]);
    setAllObsCauses([]);
    setByN(new Map());
    setKids(new Map());
    setPath([]);
    setPathSource('auto_default');
    setTargetEvent(null);
    setFocus(null);
    setWave(new Map());
    setWaveRangeRows([]);
    setWaveWindowState(null);
    setAskedLines(null);
    snapRef.current = {
      ...snapRef.current,
      sel: null, chain: [], allObsCauses: [], byN: new Map(), kids: new Map(),
      path: [], pathSource: 'auto_default', focus: null, wave: new Map(), waveWindow: null,
    };
  }, []);

  const loadEmbeddedBaseExport = useCallback(async (rawSource, caseMeta = {}, expectedSha = null, opts = {}) => {
    const mods = modsRef.current;
    if (!mods || !rawSource) {
      throw new Error('Embedded base export is missing.');
    }
    const text = typeof rawSource === 'string' ? rawSource : JSON.stringify(rawSource);
    const digest = await sha256Hex(text);
    const expectedNorm = expectedSha != null ? String(expectedSha).trim() : null;
    if (expectedNorm != null && (!isValidFullSha256(expectedNorm) || digest.toLowerCase() !== expectedNorm.toLowerCase())) {
      throw new Error(`Embedded base digest mismatch: expected ${expectedNorm}, got ${digest}.`);
    }
    const rawObj = typeof rawSource === 'string' ? JSON.parse(rawSource) : rawSource;
    if (!rawObj || !rawObj.lines || !rawObj.obs || !rawObj.events) {
      throw new Error('Embedded base export is missing required tables.');
    }
    const token = ++loadTokenRef.current;
    ++workflowFetchSeqRef.current;
    pendingWorkflowRef.current = null;
    workflowProjectionRoleRef.current = null;
    setWorkflowStateRole(null);
    setWorkflowLoading(false);
    setReady(false);
    snapRef.current.ready = false;
    setRevealState(false);
    setRevealedInAttempt(false);
    setReference(null);
    setReferenceStatus('');
    refRequestRef.current = null;
    setCfReceipt(null);
    setCfStatus('idle');
    setCfSessionViewed(false);
    setPinnedWrite(null);
    excludedLinesRef.current = new Set();
    setExcludedLines([]);
    setGeneratedTests(new Map());
    appliedRunIdsRef.current = new Set();

    if (dbRef.current) {
      dbRef.current.free();
      dbRef.current = null;
      runRef.current = null;
    }

    const db = new mods.RelateDb();
    const cnt = { nodes: 1, rels: 0 };
    const count = (n, label) => {
      if (label.endsWith('nodes')) cnt.nodes += n;
      else cnt.rels += n;
    };
    const buildLog = [];
    const logB = (name, cypher, ms, rows) => buildLog.push({ name, cypher, ms, rows });
    const coreMs = await mods.loadCore(db, rawObj, count, logB);
    const restMs = await mods.loadRest(db, rawObj, count, logB);
    if (token !== loadTokenRef.current) { db.free(); return null; }

    dbRef.current = db;
    qbuildRef.current = buildLog;
    qlogRef.current = [];
    runRef.current = mods.makeRunner(dbRef.current, logQuery);
    setCounts(cnt);
    setBuildMs(coreMs + restMs);
    baseExportTextRef.current = text;
    setExportSha256(digest);
    exportSha256Ref.current = digest;

    const customEntry = {
      id: caseMeta.case_id || rawObj.case?.id || 'imported-custom',
      name: caseMeta.case_name || rawObj.display_name || 'Imported custom store',
      design: caseMeta.design || rawObj.case?.design || 'Custom RTL',
      custom: true,
      embedded: true,
      export_sha256: digest,
      uiKey: `custom::${caseMeta.case_id || rawObj.case?.id || 'imported-custom'}::${digest}`,
      embeddedRawText: text,
      file: '',
    };
    let nextList;
    let nextIdx;
    if (Array.isArray(opts.restoreCases)) {
      nextList = [...opts.restoreCases];
      nextIdx = (opts.restoreIdx != null && opts.restoreIdx >= 0 && opts.restoreIdx < nextList.length)
        ? opts.restoreIdx
        : nextList.length - 1;
    } else {
      // Preserve ALL hosted cases intact even when a custom embedded store shares a case_id!
      // Only update in place if an embedded entry with the exact same (id, export_sha256) already exists.
      const existingEmbeddedIdx = snapRef.current.cases.findIndex(
        x => x.embedded && x.id === customEntry.id && String(x.export_sha256 || '').toLowerCase() === digest.toLowerCase()
      );
      if (existingEmbeddedIdx >= 0) {
        nextList = [...snapRef.current.cases];
        nextList[existingEmbeddedIdx] = customEntry;
        nextIdx = existingEmbeddedIdx;
      } else {
        nextList = [...snapRef.current.cases, customEntry];
        nextIdx = nextList.length - 1;
      }
    }
    setCases(nextList);
    setCi(nextIdx);
    snapRef.current.cases = nextList;
    snapRef.current.ci = nextIdx;
    snapRef.current.exportSha256 = digest;

    let workingData = rawObj;
    let refreshed = refreshGraphFromDb(workingData);
    // Replay any saved runs belonging strictly to this (caseId, fullBaseSha256)
    const curBaseKey = baseRunKey(customEntry.id, digest);
    const savedMap = curBaseKey ? savedRunsByBaseRef.current.get(curBaseKey) : null;
    if (savedMap && savedMap.size > 0) {
      for (const rec of [...savedMap.values()]) {
        if (appliedRunIdsRef.current.has(rec.runId)) continue;
        try {
          const committed = commitDeltaToLiveDb(rec.delta, rec, { baseData: workingData });
          if (committed.data) workingData = committed.data;
          if (committed.refreshed) refreshed = committed.refreshed;
          if (committed.summary) {
            savedMap.set(rec.runId, { ...rec, delta: committed.delta || rec.delta, summary: committed.summary });
          }
        } catch (replayErr) {
          console.warn('Could not replay saved custom run:', replayErr);
        }
      }
    }
    snapRef.current.ready = true;
    setReady(true);
    setLoader({ visible: false, title: '', steps: [], error: null });
    return { exportSha256: digest, ...refreshed };
  }, [commitDeltaToLiveDb, logQuery, refreshGraphFromDb]);

  const removeRuledBranch = useCallback(id => {
    setRuledBranches(prev => prev.filter(x => x.id !== id));
  }, []);

  return {
    modsRef,
    ready,
    loader,
    boot,
    cases,
    ci,
    activeCase: cases[ci] || null,
    exportSha256,
    baseExportTextRef,
    openCase,
    counts,
    buildMs,
    queryBump,
    qlog: qlogRef.current,
    qbuild: qbuildRef.current,
    totalQueries: qbuildRef.current.length + qlogRef.current.length,
    data,
    meta,
    lines,
    textMap,
    testSummary,
    fails,
    failByN,
    failById,
    suspects,
    susByLine,
    failLines,
    sharedWrites,
    sharedWritesRowCount,
    sharedWritesDigest,
    sharedWritesQueryIndex,
    schema,
    rankQueryIndex,
    generatedTests,
    sel,
    chain,
    allObsCauses,
    byN,
    kids,
    touchByLine,
    path,
    pathSource,
    targetEvent,
    focus,
    setFocus,
    wave,
    waveWindow,
    waveRangeRows,
    waveBounds,
    setWaveWindow,
    askedLines,
    setAskedLines,
    heroTrace,
    selectObs,
    showEventPath,
    resetPath,
    spanOf,
    stmtStats,
    computeInputTrace,
    getLineFourMetrics,
    pinnedWrite,
    setPinnedWrite,
    pinWriteImpact,
    excludedLines,
    toggleExcludeLine,
    clearExcludedLines,
    getSuite,
    suiteRevision,
    cfReceipt,
    cfStatus,
    cfSessionViewed,
    loadRecordedVerification,
    reveal,
    revealedInAttempt,
    reference,
    referenceStatus,
    setReveal,
    ruledBranches,
    addRuledBranch,
    removeRuledBranch,
    setRuledBranches,
    dvHandoff,
    setDvHandoff,
    getHandoffNotes,
    setHandoffNotesForScope,
    currentScopeKey,
    importedWorkflowByScope,
    setImportedWorkflowByScope,
    activeHandoffBrief,
    setHandoffBriefForScope,
    dismissHandoffBrief,
    handoffError,
    setHandoffError,
    sessionTainted,
    sessionTaintReason,
    taintSession,
    agent,
    applyModelStatus,
    askQuestion,
    runQuery,
    peekObsChain,
    peekInputTrace,
    restoreCaseList,
    runCustomQuery,
    runGeneratedTestcase,
    importProbeDelta,
    findHostedArchivedMatch,
    rollbackProbeCommit,
    workflowState,
    workflowStateRole,
    workflowLoading,
    workflowRevision,
    dvClusters,
    dvSuiteRows,
    dvFailingObsRows,
    workflowRevisionRows,
    workflowInboxRows,
    workflowBoardRows,
    workflowReportRows,
    refreshWorkflowState,
    queryWorkflowView,
    checkDuplicateBugs,
    fileWorkflowBug,
    recordWorkflowVerdict,
    validateWorkflowClaim,
    seedDemoWorkflowBug,
    loadEmbeddedBaseExport,
    clearSelection,
    getDbSnapshot,
    snapRef,
  };
}
