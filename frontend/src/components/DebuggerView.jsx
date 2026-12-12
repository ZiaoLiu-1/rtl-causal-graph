import { canConfigureModel } from './ModelPanel.jsx';
import { AnswerMarkdown, ModelClaim } from './ModelClaim.jsx';
import { auditedGuardReceipt, classifyTraceEndpoint, formatAuditedGuard, formatTraceUncertainty, traceArchiveContext } from '../engine/traceEvidence.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Activity, BookmarkCheck, Check, ChevronRight, Copy, FolderOpen, FileCode2, FlaskConical, Maximize2, Pin, Plus,
  RotateCcw, Search, Send, Share2, ShieldAlert, Sparkles, X,
} from 'lucide-react';
import {
  bare, classifyEventDelta, copyToClipboard, fmt, formatSamplePhase, hexv, maskedDiffBits,
  plainEnglishFailure, plural, PROMPT_LABELS, strip, tokenizeVerilog, verbFor, wrongBitList,
} from '../engine/runtime.js';

const SPRING_SNAPPY = { type: 'spring', stiffness: 420, damping: 36, mass: 0.85 };

// Only render calibrated ticks for an explicitly sized, literal packed output in
// the recorded top module. A hexadecimal digit alone gives no port width.
function declaredPackedWidth(lines, top, signal) {
  if (!top || !signal) return null;
  let inTop = false;
  for (const line of lines) {
    const text = strip(line.text);
    const module = /^module\s+(\w+)\b/.exec(text);
    if (module) inTop = module[1] === top;
    if (!inTop) continue;
    if (/^endmodule\b/.test(text)) break;
    const port = /^output\s+(?:(?:reg|wire|logic|signed|unsigned)\s+)*\[\s*(\d+)\s*:\s*0\s*\]\s*(\w+)\s*[,;)]$/.exec(text);
    if (port && port[2] === signal) return Number(port[1]) + 1;
  }
  return null;
}

function SignalWord({ value, reference, label, width, expected = false }) {
  const digits = bare(value);
  const comparable = /^0x[0-9a-f]+$/i.test(String(value)) && /^0x[0-9a-f]+$/i.test(String(reference))
    && digits.length === bare(reference).length && width === digits.length * 4 && width <= 64;
  const peer = comparable ? bare(reference) : '';
  return (
    <span className={expected ? 'observed-value expected-value' : 'observed-value'}>
      <span className="value-label">{label}</span>{' '}
      <span className={expected ? 'val-exp' : 'val-bad'}>{hexv(value)}</span>
      {comparable && (
        <span className="bit-rail" aria-hidden="true">
          {Array.from(digits, (digit, i) => {
            const nibble = parseInt(digit, 16);
            const delta = nibble ^ parseInt(peer[i], 16);
            return <span className="bit-nibble" key={i}>
              {[8, 4, 2, 1].map(mask => <i key={mask} className={[(nibble & mask) && 'high', (delta & mask) && 'different'].filter(Boolean).join(' ')} />)}
            </span>;
          })}
        </span>
      )}
    </span>
  );
}

const SourceLineRow = React.memo(function SourceLineRow({
  line, hot, heat, onTrail, isOrigin, isFocus, isPlanted, flashKey, notes,
}) {
  const tokens = useMemo(() => tokenizeVerilog(line.text), [line.text]);
  const cls = 'ln'
    + (hot ? ' hot' : '')
    + (onTrail ? ' trail' : '')
    + (isOrigin ? ' is-origin' : '')
    + (isFocus ? ' focus' : '')
    + (isPlanted ? ' planted' : '')
    + (isFocus && flashKey ? ' flash-focus' : '');
  return (
    <div key={isFocus ? `${line.no}-${flashKey}` : line.no} className={cls} id={`L${line.no}`} data-no={line.no}>
      <span className="gut">{hot ? <i className="heat" style={{ opacity: heat.toFixed(2) }} /> : null}</span>
      <span className="no">{line.no}</span>
      <span className="tx">
        {tokens.map((tok, i) => {
          if (tok.type === 'kw') return <span key={i} className="tok-k">{tok.value}</span>;
          if (tok.type === 'num') return <span key={i} className="tok-n">{tok.value}</span>;
          if (tok.type === 'comment') return <span key={i} className="tok-c">{tok.value}</span>;
          return tok.value;
        })}
      </span>
      {notes?.map((n, i) => (
        <span key={i} className={`ln-note ${n.kind || ''}`}>{n.text}</span>
      ))}
    </div>
  );
});

function AskControls({ active, sequence, children }) {
  // Only the walkthrough needs a single highlight target around both controls.
  if (!active) return children;
  return <div data-demo="ask-controls" data-demo-ask-seq={sequence}
    style={{ display: 'grid', gap: 'inherit', minWidth: 0 }}>{children}</div>;
}

function answerReading(result, chain) {
  const kind = PROMPT_LABELS.get(result.question);
  if (kind === 'Compare tests') {
    return 'A test is one program; it can contain several failing pin checks. Compare each program’s first mismatching pin, edge and values with its testcase-summary row.';
  }
  if (kind === 'Shared writes') {
    return 'The count ranks writes by how many failing checks contain them. Pick one check and follow its recorded inputs to see whether the shared write explains its mismatch.';
  }
  if (kind === 'Trace inputs') {
    const citesWrite = String(result.answer || '').replace(/[`*]/g, '').split(/\n\s*\n|[.!?]\s+/).some(part =>
      /\breg_out\b/i.test(part) && /\b(?:E|edge\s+)121\b/i.test(part) && /\b(?:L|line\s+)1806\b/i.test(part));
    const hasWrite = chain.some(event => event.signal === 'reg_out' && Number(event.edge) === 121 && Number(event.line) === 1806);
    if (result.answerContext?.shippedM06 && result.answerContext.observation === 'p03_branches:mem_addr:122' &&
        citesWrite && hasWrite && result.claimValidation?.status !== 'contradicted') {
      return 'The cited reg_out write at E121 comes one rising edge before mem_addr fails at E122. Compare both samples in the waveform, then inspect the assignment at L1806 in RTL.';
    }
    return 'Follow the named signal and edge in the waveform, then inspect the cited assignment and its recorded inputs in RTL.';
  }
  return result.queryCount > 0
    ? 'Choose a signal, edge or value named in the response and compare it with the rows returned by its queries.'
    : 'Choose a signal, edge or value named in the response and compare it with the active observation’s waveform and source.';
}

function citationReading(validation) {
  switch (validation?.status) {
    case 'supported': return 'The graph supports the submitted citation. Check the field or path named in Model citation against the evidence in Server validation.';
    case 'contradicted': return 'The recorded graph contradicts the submitted citation. Compare the claimed field or path with the evidence in Server validation.';
    case 'insufficient_evidence': return 'The server could not verify this citation. Read the reason below and inspect its evidence before using the claim.';
    default: return 'This model answer has no verified citation. Check the reported values or paths against the recording.';
  }
}

const explanationStyles = `
  dialog[data-demo="answer-explanation"] { box-sizing:border-box; width:min(470px,calc(100vw - 32px)); max-height:82vh; overflow:auto; padding:0; color:var(--ink); background:var(--surface); border:1px solid var(--rule-strong); border-radius:12px; box-shadow:0 18px 64px rgba(14,34,62,.22); overflow-wrap:anywhere; }
  dialog[data-demo="answer-explanation"]::backdrop { background:rgba(17,34,58,.29); backdrop-filter:blur(2px); }
  .answer-explain-body { display:grid; gap:15px; padding:20px 22px 18px; }
  .answer-explain-body h3 { margin:0 0 6px; color:var(--ink); font-size:19px; line-height:1.2; letter-spacing:-.025em; }
  .answer-explain-body h4 { margin:0 0 5px; color:var(--ink); font-size:12px; }
  .answer-explain-body p { margin:0; color:var(--ink-2); font-size:13px; line-height:1.55; }
  .answer-explain-question { min-width:0; margin:0; padding:8px 11px; border-left:2px solid var(--path); background:var(--path-tint); color:var(--ink); font-size:12.5px; line-height:1.5; white-space:pre-wrap; overflow-wrap:anywhere; }
  .answer-explain-body .answer-engine { color:var(--ink-3); font:500 11px/1.35 var(--mono); }
  .answer-explain-body .answer-validation { display:block; margin-top:5px; font:500 11px/1.45 var(--mono); color:var(--ink-3); }
  .answer-explain-actions { display:flex; justify-content:flex-end; align-items:center; flex-wrap:wrap; gap:7px; padding:12px 16px; background:var(--surface-2); border-top:1px solid var(--rule); }
  .answer-explain-actions .btn { max-width:100%; white-space:normal; text-align:center; }
`;

export function DebuggerView({
  store,
  onLoadModelClaim,
  onBackOverview,
  onOpenRtlAtLine,
  onOpenGraphFocus,
  onInspectQuery,
  onOpenOriginQuery,
  onStartDemo,
  walkthroughActive = false,
  onOpenModel,
  onOpenTestModal,
  onOpenHandoff,
  timingMode: externalTimingMode,
  onSetTimingMode,
  showCtx: externalShowCtx,
  onSetShowCtx,
  pendingQuestion,
  onPendingQuestionConsumed,
  autoGuidedTrace,
  onAutoGuidedConsumed,
}) {
  const {
    activeCase, exportSha256, meta, lines, textMap, testSummary, fails, failByN, failById,
    suspects, susByLine, sel, chain, allObsCauses, byN, kids, touchByLine, path,
    targetEvent, focus, setFocus, wave, waveWindow, waveRangeRows, waveBounds, setWaveWindow,
    askedLines, selectObs, showEventPath, resetPath, spanOf, stmtStats,
    computeInputTrace, getLineFourMetrics, pinnedWrite, setPinnedWrite,
    pinWriteImpact, cfReceipt, cfStatus, loadRecordedVerification,
    ruledBranches, addRuledBranch, removeRuledBranch,
    activeHandoffBrief, dismissHandoffBrief, handoffError, setHandoffError,
    reveal, reference, agent, askQuestion, runQuery, modsRef,
  } = store;

  const [groupBy, setGroupBy] = useState('test'); // test | origin | edge
  const [expandedGroups, setExpandedGroups] = useState(() => new Set());
  const [expandedAlts, setExpandedAlts] = useState(() => new Set());
  const [localTimingMode, setLocalTimingMode] = useState('wave');
  const [localShowCtx, setLocalShowCtx] = useState(false);
  const timingMode = externalTimingMode ?? localTimingMode;
  const setTimingMode = onSetTimingMode || setLocalTimingMode;
  const showCtx = externalShowCtx ?? localShowCtx;
  const setShowCtx = onSetShowCtx || setLocalShowCtx;

  const [coneExpanded, setConeExpanded] = useState(() => new Set());
  const [wrapSource, setWrapSource] = useState(false);
  const [flashKey, setFlashKey] = useState(0);
  const [copiedId, setCopiedId] = useState(null);
  const [flowOrder, setFlowOrder] = useState('forward'); // forward (chronological) | reverse (backward)
  const [causeSearch, setCauseSearch] = useState('');
  const [causeFilter, setCauseFilter] = useState('all'); // all | diff | outside | same | unknown | control | data
  const [showAllCauses, setShowAllCauses] = useState(false);
  const [winStartInput, setWinStartInput] = useState('');
  const [winEndInput, setWinEndInput] = useState('');
  const [judgmentDraft, setJudgmentDraft] = useState(null); // { cause, verdict, reason }

  // Guided 3-step trace panel inside Debugger
  const [guidedStep, setGuidedStep] = useState(0); // 0 = closed, 1..3
  const [guidedTrace, setGuidedTrace] = useState(null);
  const [askInput, setAskInput] = useState('');
  const [askResult, setAskResult] = useState(null);
  const answerSequence = useRef(0);
  const [askSequence, setAskSequence] = useState(0);
  const explanationRef = useRef(null);

  const askInputRef = useRef(null);
  const answerRef = useRef(null);
  const diagramRef = useRef(null);
  const coneRef = useRef(null);
  const codeRef = useRef(null);

  const f = failByN.get(sel) || null;
  const packedWidth = useMemo(
    () => declaredPackedWidth(lines, meta?.top, f?.out),
    [lines, meta?.top, f?.out],
  );
  const originTarget = path.length ? path[path.length - 1] : null;
  const focusEv = byN.get(focus) || null;

  useEffect(() => {
    if (waveWindow) {
      setWinStartInput(String(waveWindow.start));
      setWinEndInput(String(waveWindow.end));
    }
  }, [waveWindow?.start, waveWindow?.end]);

  useEffect(() => {
    if (askResult) answerRef.current?.scrollIntoView({ block: 'start' });
  }, [askResult]);

  // Reset per-case transient UI state
  useEffect(() => {
    setGuidedStep(0);
    setGuidedTrace(null);
    setAskResult(null);
    setExpandedGroups(new Set());
    setExpandedAlts(new Set());
    setConeExpanded(new Set());
    setCauseSearch('');
    setCauseFilter('all');
    setJudgmentDraft(null);
  }, [activeCase?.id]);

  // Run pending question sent from Overview quick-prompt click
  useEffect(() => {
    if (pendingQuestion && store.ready) {
      setAskInput(pendingQuestion);
      handleAsk(pendingQuestion);
      onPendingQuestionConsumed?.();
    }
  }, [pendingQuestion, store.ready]);

  useEffect(() => {
    if (autoGuidedTrace && store.ready && f) {
      startGuidedTrace();
      onAutoGuidedConsumed?.();
    }
  }, [autoGuidedTrace, store.ready, f]);

  // Trigger single-shot highlight flash and scroll Verilog source to focused line (immediate + post-transition)
  useEffect(() => {
    const ln = focusEv?.line ?? focusEv?.via_line ?? askedLines?.lines?.[0];
    if (ln == null) return;
    setFlashKey(k => k + 1);
    const scrollNow = () => {
      const box = codeRef.current;
      const row = box?.querySelector(`#L${ln}`);
      if (box && row) {
        const y = row.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
        box.scrollTo({ top: Math.max(0, y - box.clientHeight / 2 + row.offsetHeight / 2), behavior: 'auto' });
      }
    };
    const raf = requestAnimationFrame(scrollNow);
    const t = setTimeout(scrollNow, 210);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(t);
    };
  }, [focus, sel, askedLines]);

  // Keyboard shortcuts j / k / ↑ / ↓ inside Debugger
  useEffect(() => {
    const onKey = e => {
      if (e.defaultPrevented || document.querySelector('[data-demo-coach]') || document.activeElement?.closest('[role="dialog"], dialog') ||
          /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'j' || e.key === 'k') {
        const idx = fails.findIndex(x => x.n === sel);
        if (idx < 0) return;
        const next = fails[idx + (e.key === 'j' ? 1 : -1)];
        if (next) { e.preventDefault(); selectObs(next.n); }
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!document.activeElement?.closest('.path-list')) return;
        const idx = path.findIndex(x => x.n === focus);
        const next = path[idx + (e.key === 'ArrowDown' ? 1 : -1)];
        if (next) { e.preventDefault(); setFocus(next.n); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fails, sel, path, focus, selectObs, setFocus]);

  // Mount unmodified diagram.js / cone.js into dedicated isolated DOM refs!
  useEffect(() => {
    const mods = store.modsRef.current;
    if (!mods || !f) return;
    if (timingMode === 'wave' && diagramRef.current) {
      if (!path.length) {
        mods.renderDiagram(diagramRef.current, null);
        return;
      }
      const rowOf = new Map();
      const rows = [];
      for (const e of path) {
        if (!rowOf.has(e.signal)) {
          rowOf.set(e.signal, rows.length);
          rows.push({
            name: e.signal,
            tag: e.kind === 'pin_mismatch' ? 'output pin' : e.kind === 'mem_write' ? 'memory word' : null,
          });
        }
      }
      const columns = [...new Set(path.map(e => e.edge))].sort((a, b) => a - b);
      const times = {};
      for (const e of path) if (e.time_ns != null) times[e.edge] = e.time_ns;
      const cells = new Map();
      path.forEach((event, step) => {
        const key = `${rowOf.get(event.signal)}:${event.edge}`;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push({ event, step });
      });
      const frags = Array.from(cells.values(), entries => {
        const events = entries.map(entry => entry.event);
        const first = events[0];
        const ids = events.map(e => e.n);
        const title = events.map(e => [
          `Event ${e.n} · ${e.kind} · ${e.signal} at Edge ${e.edge}`,
          `before ${hexv(e.pre_value)}, after ${hexv(e.value)}`,
          e.expected_value != null ? `expected ${hexv(e.expected_value)}` : null,
          e.line != null ? `L${e.line}` : null,
        ].filter(Boolean).join(' · ')).join('\n');
        return {
          n: first.n,
          ids,
          row: rowOf.get(first.signal),
          edge: first.edge,
          pre: first.pre_value,
          post: first.value,
          focus: ids.includes(focus),
          pin: events.some(e => e.kind === 'pin_mismatch'),
          heldKind: events.some(e => e.kind === 'hold'),
          expected: events.find(e => e.expected_value != null)?.expected_value,
          line: events.find(e => e.line != null)?.line,
          badge: entries.find(entry => entry.step > 0)?.step ?? null,
          title,
        };
      });
      const evTitle = e => (e ? `${e.signal} @ Edge ${e.edge}` : '');
      const arrows = path.slice(1).map(e => ({
        from: e.n,
        to: e.parent,
        kind: e.via_kind,
        on: true,
        guard: e.via_line,
        title: `${evTitle(e)} → ${evTitle(byN.get(e.parent))}`,
      }));
      const ctx = [];
      if (showCtx && wave.size && store.data?.watch) {
        for (const w of store.data.watch) {
          const key = `pre_${w}`;
          const values = {};
          for (const e of columns) {
            const s = wave.get(e);
            if (s && s[key] != null) values[e] = s[key];
          }
          if (Object.keys(values).length) ctx.push({ name: `${w} before`, values });
        }
      }
      mods.renderDiagram(diagramRef.current, {
        columns,
        times,
        rows,
        frags,
        arrows,
        ctx,
        aria: `Waveform of the path from ${path[0].signal} at Edge ${path[0].edge} back to ${path[path.length - 1].signal} at Edge ${path[path.length - 1].edge}`,
      }, {
        onPick: (n, ids) => setFocus(ids.length > 1 ? ids[(ids.indexOf(focus) + 1) % ids.length] : n),
        onPickControl: setFocus,
        showCtx,
      });
    } else if (timingMode === 'cone' && coneRef.current) {
      const rows = store.runQuery('Event cone (2 steps)', mods.Q.causalCone, { n: f.n });
      mods.renderCone(coneRef.current, rows, {
        pathIds: path.map(e => e.n),
        focus,
        expanded: coneExpanded,
        caption: `Live Relate CAUSED_BY cone (≤ 2 steps) from ${f.out} @ Edge ${f.edge}`,
        onSelect: n => { if (byN.has(n)) showEventPath(n); },
        onExpand: key => setConeExpanded(prev => {
          const next = new Set(prev);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        }),
        canSelect: n => byN.has(n),
      });
    }
  }, [timingMode, path, f, wave, showCtx, focus, reveal, reference, coneExpanded, store.ci]);

  const startGuidedTrace = () => {
    if (!f) return;
    setAskResult(null);
    setGuidedStep(1);
    const root = chain.find(e => e.step === 0);
    if (root) {
      const causes = kids.get(root.n) || [];
      const matches = causes.filter(e => e.via_kind === 'data' && e.value === root.value && e.delta !== 'same');
      const drv = matches.length === 1 ? matches[0] : causes.length === 1 ? causes[0] : root;
      showEventPath(drv.n, root.n);
    }
  };

  const goGuidedStep = step => {
    if (!f) return;
    setGuidedStep(step);
    if (step === 1) {
      startGuidedTrace();
    } else if (step === 2) {
      const tr = computeInputTrace(f.n);
      setGuidedTrace(tr);
      const target = byN.get(tr.latestCause?.event) || tr.originEv;
      if (target) showEventPath(target.n);
    } else if (step === 3) {
      if (!guidedTrace) setGuidedTrace(computeInputTrace(f.n));
    }
  };

  const handleAsk = async q => {
    const query = String(q ?? askInput).trim();
    if (!query || agent.busy) return;
    const originCaseId = activeCase?.id || null;
    const answerContext = {
      sequence: ++answerSequence.current, observation: f?.id,
      shippedM06: originCaseId === 'picorv32-m06' && !activeCase?.custom && !activeCase?.embedded,
      engine: agent.on ? (agent.model === 'scripted test sequence' ? 'scripted' : 'model') : 'guided',
    };
    setAskSequence(answerContext.sequence);
    setAskResult(null);
    setGuidedStep(0);
    try {
      const res = await askQuestion(query);
      if (res?.stale || res?.deferredToCase) return;
      if (originCaseId && store.snapRef?.current?.cases?.[store.snapRef.current.ci]?.id !== originCaseId) return;
      if (res && answerSequence.current === answerContext.sequence) setAskResult({ ...res, answerContext });
    } catch (err) {
      if (originCaseId && store.snapRef?.current?.cases?.[store.snapRef.current.ci]?.id !== originCaseId) return;
      if (answerSequence.current === answerContext.sequence) setAskResult({ question: query, answer: String(err?.message || err), error: true, answerContext });
    }
  };

  const handleCopy = async (text, id) => {
    if (await copyToClipboard(text)) {
      setCopiedId(id);
      setTimeout(() => setCopiedId(prev => (prev === id ? null : prev)), 1500);
    }
  };

  // Group failing checks for the left rail
  const railGroups = useMemo(() => {
    if (groupBy === 'edge') {
      const sorted = [...fails].sort((a, b) => a.edge - b.edge || a.n - b.n);
      return [{ key: 'All checks by clock edge', items: sorted }];
    }
    if (groupBy === 'origin') {
      const byTest = new Map();
      for (const item of fails) {
        const linesOn = store.failLines.get(item.n) || [];
        let bestLine = null;
        let bestRank = Infinity;
        for (const ln of linesOn) {
          const r = susByLine.get(ln)?.best ?? Infinity;
          if (r < bestRank) { bestRank = r; bestLine = ln; }
        }
        const label = bestLine != null ? `L${bestLine} (rank #${bestRank})` : 'Unranked trail';
        if (!byTest.has(label)) byTest.set(label, []);
        byTest.get(label).push(item);
      }
      return [...byTest.entries()].map(([key, items]) => ({ key, items }));
    }
    const byTest = new Map();
    for (const item of fails) {
      if (!byTest.has(item.test)) byTest.set(item.test, []);
      byTest.get(item.test).push(item);
    }
    return [...byTest.entries()].map(([key, items]) => ({ key, items }));
  }, [groupBy, fails, store.failLines, susByLine]);

  // Line evidence + Verdict for originTarget
  const originMetrics = useMemo(() => {
    if (!originTarget?.line) return null;
    return getLineFourMetrics(originTarget.line);
  }, [originTarget?.line, store.ci]);

  // Immediate recorded inputs for the focused/origin assignment (critical for m22 L585 matching operands!)
  const originInputs = useMemo(() => {
    const target = (focusEv && focusEv.line != null) ? focusEv : originTarget;
    if (!target || !modsRef.current?.Q?.writeInputs) return [];
    try {
      return runQuery(`Immediate inputs to ${target.signal} @ E${target.edge}`, modsRef.current.Q.writeInputs, { n: target.n }) || [];
    } catch {
      return [];
    }
  }, [focusEv?.n, originTarget?.n, sel, store.ci]);

  // Same-line timed divergent occurrences in this cone (critical for m06 E120 vs E121 at L1806!)
  const sameLineTimedWrites = useMemo(() => {
    if (!originTarget || originTarget.line == null) return [];
    const seen = new Set();
    const out = [];
    for (const ev of chain) {
      if (ev.line === originTarget.line && ev.signal === originTarget.signal && !seen.has(ev.n)) {
        seen.add(ev.n);
        out.push({ ...ev, deltaInfo: classifyEventDelta(ev) });
      }
    }
    return out.sort((a, b) => a.edge - b.edge);
  }, [chain, originTarget?.line, originTarget?.signal]);

  // Filtered all-causes list (NEVER truncated to 12!)
  const filteredCauses = useMemo(() => {
    const q = causeSearch.trim().toLowerCase();
    const enriched = (allObsCauses || []).map(c => ({
      ...c,
      deltaInfo: classifyEventDelta(c),
    }));
    const filtered = enriched.filter(c => {
      if (causeFilter === 'diff' && !(c.deltaInfo.kind === 'bit_diff' || c.deltaInfo.kind === 'word_diff')) return false;
      if (causeFilter === 'outside' && c.deltaInfo.kind !== 'outside_mask_diff') return false;
      if (causeFilter === 'same' && c.deltaInfo.kind !== 'same') return false;
      if (causeFilter === 'unknown' && !(c.deltaInfo.kind === 'unknown' || c.deltaInfo.kind === 'no_ref')) return false;
      if (causeFilter === 'control' && c.via_kind !== 'control') return false;
      if (causeFilter === 'data' && c.via_kind !== 'data') return false;
      if (q) {
        const hay = `${c.signal} e${c.edge} l${c.line ?? ''} ${c.code || ''} ${c.via_kind || ''} ${c.deltaInfo.label}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const rankOrder = { bit_diff: 0, word_diff: 1, outside_mask_diff: 2, unknown: 3, same: 4, no_ref: 5 };
    return filtered.sort((a, b) => (rankOrder[a.deltaInfo.kind] ?? 9) - (rankOrder[b.deltaInfo.kind] ?? 9) || a.edge - b.edge || a.event - b.event);
  }, [allObsCauses, causeSearch, causeFilter]);

  const originVerdict = useMemo(() => {
    if (!originTarget) return null;
    const target = focusEv?.line != null ? focusEv : originTarget;
    const context = traceArchiveContext(store.snapRef.current, f);
    const targetIndex = path.findIndex(e => e.n === target.n);
    const trail = targetIndex < 0 ? [target] : path.slice(0, targetIndex + 1);
    const uncertainty = [...new Set(trail.flatMap(e => e.uncertainty ?? []))].sort();
    const verdict = uncertainty.length ? 'uncertain_dependency'
      : classifyTraceEndpoint(target, originInputs, textMap, context);
    const audit = verdict === 'reference_divergence_candidate'
      ? auditedGuardReceipt(target, originInputs, textMap, context) : null;
    const usesInternalReference = (target.kind !== 'pin_mismatch' && target.ref_value != null)
      || originInputs.some(input => input.ref_value != null || ['same', 'different'].includes(input.delta));
    return {
      cls: 'info',
      audit,
      label: verdict.replaceAll('_', ' '),
      detail: uncertainty.length ? formatTraceUncertainty(uncertainty) : usesInternalReference
        ? 'Diagnostic mode uses internal reference values and delta for recorded samples.'
        : 'No internal reference comparison is available for this trace.',
    };
  }, [focusEv, originTarget, originInputs, path, textMap, f, store.exportSha256, store.sessionTainted]);

  // Build source annotations map for right-hand Verilog editor
  const sourceMarks = useMemo(() => {
    const trail = new Set();
    const notes = new Map();
    const addNote = (ln, text, kind = '') => {
      if (!notes.has(ln)) notes.set(ln, []);
      notes.get(ln).push({ text, kind });
    };
    for (const e of path) {
      if (e.line != null) {
        for (const x of spanOf(e.line)) trail.add(x);
        const dCls = classifyEventDelta(e);
        if (e.step === 0) addNote(e.line, `${e.signal} = ${bare(e.value)} (exp ${bare(e.expected_value)}) @ E${e.edge}`, 'pin');
        else addNote(e.line, `${e.signal} = ${bare(e.value)}${e.ref_value != null ? ` [ref ${bare(e.ref_value)} · ${dCls.short}]` : ''} @ E${e.edge}`);
      }
      if (e.via_kind === 'control' && e.via_line) {
        trail.add(e.via_line);
        const t = touchByLine.get(e.via_line);
        addNote(e.via_line, t ? `guard: ${t.sig || 'cond'} = ${t.post} at Edge ${t.edge}` : 'control guard', 'ctrl');
      }
    }
    const focusSet = new Set(focusEv?.line != null ? spanOf(focusEv.line) : []);
    const originSet = new Set(originTarget?.line != null && path.length > 1 ? spanOf(originTarget.line) : []);
    const plantedSet = new Set(reveal ? (reference?.mutated_lines || []) : []);
    return { trail, notes, focusSet, originSet, plantedSet };
  }, [path, focusEv, originTarget, touchByLine, reveal, reference, spanOf]);

  const widthBits = f ? (bare(f.expected).length * 4) : 32;
  const failBits = f ? wrongBitList(f.diff_mask, widthBits) : [];
  const topSus = suspects[0];
  const failTestCount = testSummary.filter(t => t.fail_obs > 0).length;
  const passingTests = testSummary.filter(t => t.fail_obs === 0);
  const isPinned = Boolean(originTarget?.line != null && pinnedWrite?.line === originTarget.line && pinnedWrite?.signal === originTarget.signal);

  const cfMatchesCurrent = Boolean(cfReceipt && f && cfReceipt.obs_id === f.id);

  return (
    <div id="workbench-view" className="debug-view" tabIndex={-1}>
      {/* LEFT RAIL: Testcases / Ranked Hints / By Edge */}
      <aside className="debug-rail" aria-label="Testcases and failures">
        <div className="rail-head">
          <div className="rail-top-row">
            <p className="rail-sum" id="fail-summary">
              {failTestCount} of {testSummary.length} tests fail <span className="rail-summary-count">({fmt(fails.length)} checks)</span>
            </p>
            <button type="button" className="btn xs" onClick={onOpenTestModal} title="Add an RV32I test">
              <Plus size={12} /> Test
            </button>
          </div>
          <div className="seg-tabs" role="tablist" aria-label="Browse failures by">
            {[
              { id: 'test', label: 'Testcases' },
              { id: 'origin', label: 'Hints' },
              { id: 'edge', label: 'By edge' },
            ].map(tab => {
              const active = groupBy === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  className="seg-tab"
                  aria-selected={active}
                  onClick={() => setGroupBy(tab.id)}
                >
                  {active && <motion.span layoutId="rail-seg-pill" className="seg-pill" transition={SPRING_SNAPPY} />}
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="rail-pane" id="failures">
          {railGroups.map(g => {
            const openAll = expandedGroups.has(g.key);
            const shown = openAll ? g.items : g.items.slice(0, 4);
            return (
              <div key={g.key} className="rail-group">
                <div className="rail-group-head">
                  <span className="tree-group-name"><FolderOpen size={14} aria-hidden="true" />{g.key}</span>
                  <span className="rail-group-cnt">{fmt(g.items.length)} failing</span>
                </div>
                {shown.map(item => (
                  <button
                    key={item.n}
                    type="button"
                    className={`frow${item.n === sel ? ' is-selected' : ''}`}
                    onClick={event => {
                      selectObs(item.n);
                      if (window.matchMedia('(max-width: 1119px)').matches) {
                        event.currentTarget.closest('.debug-view')?.scrollTo({ top: 0 });
                      }
                    }}
                  >
                    <span className="frow-pin"><ChevronRight size={11} aria-hidden="true" />{item.out}</span>
                    <span className="frow-edge">Edge {item.edge}</span>
                    <span className="frow-vals">
                      got <span className="val-bad">{bare(item.actual)}</span>, exp <span className="val-exp">{bare(item.expected)}</span>
                    </span>
                  </button>
                ))}
                {g.items.length > 4 && (
                  <button
                    type="button"
                    className="btn xs ghost"
                    onClick={() => setExpandedGroups(prev => {
                      const next = new Set(prev);
                      if (next.has(g.key)) next.delete(g.key);
                      else next.add(g.key);
                      return next;
                    })}
                  >
                    {openAll ? 'Show fewer' : `Show ${fmt(g.items.length - 4)} more rows…`}
                  </button>
                )}
              </div>
            );
          })}

          {passingTests.length > 0 && (
            <div className="rail-group" style={{ marginTop: 6, paddingTop: 8, borderTop: '1px solid var(--rule)' }}>
              <div className="rail-group-head" style={{ color: 'var(--ink-3)' }}>
                <span>Passing testcases ({passingTests.length})</span>
              </div>
              {passingTests.map(t => (
                <div key={t.test} className="pass-row">
                  <span>{t.test}</span>
                  <span className="ok">pass</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </aside>

      {/* CENTER STORY: Failure, Waveform/Cone, Causal Datapath, Origin + Counterfactual, Ask */}
      <section className="debug-story" aria-label="Causal trace analysis">
        <div className="story-crumb">
          <button type="button" className="link-btn" onClick={onBackOverview}>Triage</button>
          <span>/</span>
          <span>{activeCase?.name}</span>
          {f && (
            <>
              <span>/</span>
              <span className="mono">{f.id}</span>
            </>
          )}
          <div className="right-action" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            {onOpenHandoff && (
              <button
                type="button"
                id="debug-open-handoff"
                className="btn xs primary"
                disabled={!f}
                onClick={() => f && onOpenHandoff(f, { includeInternalPath: true })}
              >
                <Share2 size={12} /> Copy investigation
              </button>
            )}
            <button type="button" id="crumb-tour" className="btn xs" disabled={!f} onClick={startGuidedTrace}>
              <Sparkles size={12} /> Guided trace
            </button>
          </div>
        </div>

        {/* Strict Handoff Validation Error Banner — NEVER silent fallback */}
        {handoffError && (
          <div className="handoff-error-banner" id="handoff-error-banner" role="alert">
            <ShieldAlert size={18} />
            <div style={{ flex: 1 }}>
              <strong>{handoffError.title}</strong>
              <p style={{ margin: '3px 0 0', fontSize: 12.5 }}>{handoffError.detail}</p>
            </div>
            <button type="button" className="btn xs" onClick={() => setHandoffError(null)}>Dismiss</button>
          </div>
        )}

        {/* Active DV Handoff Brief (when opened via link or JSON packet) */}
        {activeHandoffBrief && (
          <section className="handoff-brief-card" id="dv-handoff-brief" aria-label="Received DV handoff brief">
            <div className="handoff-brief-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className="status-pill pass">DV Handoff Restored</span>
                {activeHandoffBrief.shaVerified ? (
                  <code className="mono" style={{ fontSize: 11.5 }}>
                    SHA {(activeHandoffBrief.sha || exportSha256 || '').slice(0, 12)}… verified (64-hex exact)
                  </code>
                ) : (
                  <span className="pill-amber">Unpinned link (no export SHA in URL)</span>
                )}
                <span className="pill-amber">Disposition: {activeHandoffBrief.disposition || 'needs_rtl_review'}</span>
                {activeHandoffBrief.pathSuppliedBySender === false && (
                  <span className="pill-muted">Output-only handoff (no internal RTL path supplied by DV)</span>
                )}
              </div>
              <button type="button" className="link-btn" onClick={dismissHandoffBrief}>Dismiss brief</button>
            </div>
            {activeHandoffBrief.questionForRtl && (
              <p style={{ margin: '6px 0 0', fontSize: 13 }}>
                <strong>DV Question for RTL:</strong> {activeHandoffBrief.questionForRtl}
              </p>
            )}
            {activeHandoffBrief.hypothesis && (
              <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--ink-2)' }}>
                <strong>DV Working Hypothesis (editable / unverified):</strong> {activeHandoffBrief.hypothesis}
              </p>
            )}
            {store.importedWorkflowByScope?.[store.currentScopeKey]?.verdicts.map((verdict, index) => (
              <div key={`${verdict.id}:${index}`} className="desk-notice" style={{ display: 'grid' }}>
                <strong>Sender-declared verdict {verdict.id}</strong>
                {verdict.claim_receipt && (
                  <span>Sender claim receipt {verdict.claim_receipt.status} / {verdict.claim_receipt.reason}
                    {' · '}{verdict.claim_receipt.input_source}{verdict.claim_receipt.model && ` · ${verdict.claim_receipt.model}`}
                    {verdict.claim_receipt.scope?.kind && ` · scope ${verdict.claim_receipt.scope.kind}`}
                  </span>
                )}
                {verdict.local_recheck && (
                  <span>Receiver local re-check {verdict.local_recheck.status} / {verdict.local_recheck.reason}
                    {' · obs '}{verdict.local_recheck.obs_id ?? 'unknown'}{' · event #'}{verdict.local_recheck.event_n ?? '?'}
                    {verdict.local_recheck.obs_id && f?.id && verdict.local_recheck.obs_id !== f.id
                      ? ' (different observation from current view)' : ''}
                    {' · '}{verdict.local_recheck.query_id}
                  </span>
                )}
              </div>
            ))}
            <details style={{ marginTop: 6, fontSize: 12 }}>
              <summary style={{ cursor: 'pointer', color: 'var(--ink-3)', fontWeight: 500 }}>
                Expand harness, oracle &amp; checks performed
              </summary>
              <div style={{ marginTop: 6, display: 'grid', gap: 4, color: 'var(--ink-2)' }}>
                {activeHandoffBrief.oracleLabel && <div><strong>Oracle:</strong> {activeHandoffBrief.oracleLabel}</div>}
                {activeHandoffBrief.fileHashesNote && <div><strong>File digest check:</strong> {activeHandoffBrief.fileHashesNote}</div>}
                {activeHandoffBrief.replayCommand && <div><strong>Replay:</strong> <code className="mono">{activeHandoffBrief.replayCommand}</code></div>}
                {activeHandoffBrief.checksPerformed?.length > 0 && (
                  <div><strong>Checks performed:</strong> {activeHandoffBrief.checksPerformed.join(' · ')}</div>
                )}
                {activeHandoffBrief.remainingAssumptions?.length > 0 && (
                  <div><strong>Remaining assumptions:</strong> {activeHandoffBrief.remainingAssumptions.join(' · ')}</div>
                )}
              </div>
            </details>
          </section>
        )}

        {!f ? (
          <div className="failure-card">
            <h2>{handoffError ? 'No observation selected — handoff validation failed.' : 'Every observation matched the reference testbench.'}</h2>
            <p className="facts">
              {handoffError
                ? 'Resolve the artifact digest, missing relationship, or observation mismatch above, or pick an observation manually from the left rail.'
                : 'Zero failing pin checks recorded in this store. Use Browse RTL to inspect the design source directly.'}
            </p>
          </div>
        ) : (
          <>
            <div id="failure" className="failure-card">
              <h2 className="observed-mismatch">
                <span className="observed-pin"><Activity size={20} aria-hidden="true" /> <span className="mono">{f.out}</span></span>
                <SignalWord width={packedWidth} value={f.actual} reference={f.expected} label="read" />
                <span className="observed-edge">Edge {f.edge}</span>{' '}
                <SignalWord width={packedWidth} value={f.expected} reference={f.actual} label="expected" expected />
              </h2>
              <p className="facts">
                Test <code className="mono">{f.test}</code>
                {f.rel_edge != null ? `, ${f.rel_edge} edges into ${f.subcase}` : ''} ·{' '}
                <strong>{formatSamplePhase(f.time_ns)}</strong>.{' '}
                {failBits.length
                  ? `${failBits.length === 1 ? `Bit ${failBits[0]} differs` : `Bits ${failBits.join(', ')} differ`} (mask ${hexv(f.diff_mask)}).`
                  : ''}
              </p>
              <p data-testid="debug-explainer" className="debug-explainer">
                A test failed: this output differs from a known-good reference run. The highlighted line on the right is the write the Relate graph traces the wrong value back to.
              </p>
              {sameLineTimedWrites.length > 1 && focusEv?.n === originTarget?.n && focusEv.delta === 'different' &&
                originInputs.length > 0 && originInputs.every(input => classifyEventDelta(input).kind === 'same') && (
                  <p className="debug-explainer">
                    <strong>{focusEv.signal} · E{focusEv.edge} · L{focusEv.line}</strong> — All recorded immediate inputs matched reference at their respective samples.
                  </p>
                )}
              <div data-testid="next-steps" className="debug-next-steps">
                {activeCase?.has_planted_diff && !activeCase.custom && !activeCase.embedded && (
                  <button type="button" className="btn xs" aria-pressed={reveal}
                    onClick={() => store.setReveal(!reveal)}>
                    <span className="step-index">1</span> Show the planted bug
                  </button>
                )}
                <button type="button" className="btn xs" onClick={onOpenOriginQuery}><span className="step-index">2</span> Run the Cypher behind this</button>
                <button type="button" className="btn xs" onClick={() => {
                  if (!agent.local) {
                    onOpenModel();
                    return;
                  }
                  askInputRef.current?.scrollIntoView({ block: 'center' });
                  askInputRef.current?.focus({ preventScroll: true });
                }}><span className="step-index">3</span> Ask the AI agent</button>
              </div>
              <section className="ask-bar" aria-label="Ask the graph agent">
                <AskControls active={walkthroughActive} sequence={askSequence}>
                <div className="ask-top">
                  <span className={`agent-badge${agent.on ? ' live' : ''}`}>
                    {agent.model === 'scripted test sequence' ? 'Scripted model' : agent.on ? `Live LLM (${agent.model})` : 'Relate Guided Mode'}
                  </span>
                  {(activeCase?.suggested_questions || [...PROMPT_LABELS.keys()]).map(q => (
                    <button
                      key={q}
                      data-demo={walkthroughActive && PROMPT_LABELS.get(q) === 'Trace inputs' ? 'trace-inputs' : undefined}
                      type="button"
                      className="btn xs ghost"
                      onClick={() => { setAskInput(q); handleAsk(q); }}
                    >
                      {PROMPT_LABELS.get(q) || q}
                    </button>
                  ))}
                </div>
                <form className="ask-form" onSubmit={e => { e.preventDefault(); handleAsk(askInput); }}>
                  <input
                    ref={askInputRef}
                    data-testid="ask-input"
                    type="text"
                    value={askInput}
                    onChange={e => setAskInput(e.target.value)}
                    placeholder="Ask about this run, e.g. What is the data path of this error?"
                    aria-label="Ask the graph agent about this run"
                  />
                  <button type="submit" className="btn sm primary" disabled={agent.busy}>
                    <Send size={13} /> {agent.busy ? 'Running…' : 'Ask'}
                  </button>
                </form>
                </AskControls>
                {canConfigureModel(agent) && !agent.keySource && (
                  <div className="ask-key-note">
                    <span>Guided answers work now. For free-form answers from the AI agent, add your OpenAI key.</span>
                    <button type="button" className="btn sm primary" onClick={onOpenModel}>Add OpenAI key</button>
                  </div>
                )}
                {askResult && guidedStep === 0 && (
                  <div className="ask-answer-card ask-result" id="tour-panel" ref={answerRef}
                    data-demo-answer-seq={askResult.answerContext?.sequence} data-demo-answer-state={askResult.error ? 'error' : 'ok'}
                    data-demo-answer-engine={askResult.answerContext?.engine} data-demo-answer-obs={askResult.answerContext?.observation}>
                    <div>
                      <div className="ask-result-heading">
                        <strong>{askResult.error ? 'Agent error' : 'Diagnostic hypothesis'}</strong>
                        <button type="button" className="link-btn" onClick={() => setAskResult(null)}>Hide</button>
                      </div>
                      <p className="ask-result-question">{askResult.question}</p>
                      {!askResult.error && (
                        <div className="ask-result-meta">
                          <button type="button" className="link-btn" data-demo="explain-answer" aria-haspopup="dialog"
                            onClick={() => explanationRef.current?.showModal()}>Explain this answer</button>
                          <span>See where this answer came from and how to check it.</span>
                        </div>
                      )}
                      {!askResult.error && (
                        <div className="ask-result-meta">
                          <span>{plural(askResult.queryCount, 'query', 'queries')} ({askResult.engine}) in {askResult.ms.toFixed(1)} ms</span>
                          <button type="button" className="link-btn" data-demo="inspect-answer-queries" onClick={() => onInspectQuery(askResult.firstQueryIndex)}>Inspect queries</button>
                        </div>
                      )}
                    </div>
                    <ModelClaim proposal={askResult.proposedClaim} validation={askResult.claimValidation}
                      hypothesis={askResult.answer} onLoad={onLoadModelClaim} />
                    <AnswerMarkdown text={askResult.answer} />
                    {!askResult.error && <dialog ref={explanationRef} aria-label="Explain this answer" data-demo="answer-explanation">
                      <style>{explanationStyles}</style>
                      <div className="answer-explain-body">
                        <header>
                          <h3>Explain this answer</h3>
                          <p className="answer-engine">{askResult.answerContext?.engine === 'guided'
                            ? 'Guided mode · Recorded graph in this browser'
                            : askResult.answerContext?.engine === 'scripted' ? 'Scripted model · Local server' : 'Model response · Local server'}</p>
                        </header>
                        <blockquote className="answer-explain-question">{askResult.question}</blockquote>
                        <section><h4>What to check</h4><p>{answerReading(askResult, chain)}</p></section>
                        {askResult.answerContext?.engine !== 'guided' &&
                          <section><h4>Citation check</h4><p>{citationReading(askResult.claimValidation)}</p>
                            {askResult.claimValidation?.status && <code className="answer-validation">
                              {[askResult.claimValidation.status, askResult.claimValidation.reason].filter(Boolean).join(' · ')}</code>}
                          </section>}
                      </div>
                      <div className="answer-explain-actions">
                        <button type="button" className="btn sm" onClick={() => explanationRef.current?.close()}>Close</button>
                        {askResult.queryCount > 0 && <button type="button" className="btn sm"
                          onClick={() => { explanationRef.current?.close(); onInspectQuery(askResult.firstQueryIndex); }}>Inspect answer queries</button>}
                        {onStartDemo && askResult.answerContext?.observation === f?.id && <button type="button" className="btn sm primary"
                          onClick={() => { explanationRef.current?.close(); onStartDemo(PROMPT_LABELS.get(askResult.question) === 'Trace inputs'); }}>
                          {PROMPT_LABELS.get(askResult.question) === 'Trace inputs' ? 'Continue with this answer in the demo' : 'Start m06 guided demo'}</button>}
                      </div>
                    </dialog>}
                  </div>
                )}
              </section>

              <p className="plain-summary">{plainEnglishFailure(f, failBits)}</p>
            </div>

            {reveal && reference?.mutated_lines?.length > 0 && (
              <div className="reveal-note">
                <strong>Planted modification (L{reference.mutated_lines.join('–')}): </strong>
                {reference.mutant_note ? <code className="mono">{reference.mutant_note}</code> : null}
              </div>
            )}

            {guidedStep > 0 && (
              <div className="ask-answer-card" id="tour-panel">
                <div className="tour-steps-row">
                  <div className="tour-pills">
                    {['1 Mismatch & rank', '2 Follow input', '3 Cross-failure support'].map((lbl, idx) => (
                      <button
                        key={lbl}
                        type="button"
                        className="tour-pill-btn"
                        aria-current={guidedStep === idx + 1 ? 'step' : undefined}
                        onClick={() => goGuidedStep(idx + 1)}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button type="button" className="link-btn" disabled={guidedStep === 1} onClick={() => goGuidedStep(guidedStep - 1)}>Back</button>
                    <button type="button" className="link-btn" disabled={guidedStep === 3} onClick={() => goGuidedStep(guidedStep + 1)}>Next</button>
                    <button type="button" className="link-btn" onClick={() => setGuidedStep(0)}>Exit</button>
                  </div>
                </div>
                <p className="tour-finding">
                  {guidedStep === 1 && (
                    `${f.out} read ${hexv(f.actual)} at Edge ${f.edge}, expected ${hexv(f.expected)}. Spectrum hints show statistical correlation; follow CAUSED_BY edges in Step 2 to verify exact value flow.`
                  )}
                  {guidedStep === 2 && guidedTrace && (
                    guidedTrace.rejectedSameInputs?.length
                      ? `Stopped at ${guidedTrace.originEv?.signal} ${guidedTrace.originEv?.line != null ? `(L${guidedTrace.originEv.line})` : '(no source line recorded)'} = ${hexv(guidedTrace.originEv?.value)} (differs from reference ${hexv(guidedTrace.originEv?.ref_value ?? f.expected)}). Rejected equal-value input ${guidedTrace.rejectedSameInputs.map(i => `${i.signal} = ${hexv(i.value)}${i.line != null ? ` at L${i.line}` : ''}`).join(', ')} because it matched the reference run (delta = same), so it remains a matching recorded dependency.`
                      : guidedTrace.latestCause
                        ? `Direct ${guidedTrace.latestCause.relation} cause: ${guidedTrace.latestCause.signal} = ${hexv(guidedTrace.latestCause.value)} entering Edge ${guidedTrace.originEv?.edge}.`
                        : `The recorded value on ${f.out} traces to ${guidedTrace.originEv?.signal} = ${hexv(guidedTrace.originEv?.value)} at Edge ${guidedTrace.originEv?.edge}${guidedTrace.originEv?.line ? ` (L${guidedTrace.originEv.line})` : ''}.`
                  )}
                  {guidedStep === 3 && (
                    originMetrics && originTarget?.line != null
                      ? `L${originTarget.line}: ${fmt(originMetrics.write_failures)} of ${fmt(meta?.fail_obs || 0)} failing checks (${originMetrics.write_tests} tests) write here, ${fmt(originMetrics.slice_touches)} slice touches, ${fmt(originMetrics.pass_reads)} passing reads.`
                      : 'Select any write event on the path to inspect its cross-failure metrics.'
                  )}
                </p>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button type="button" className="btn xs" onClick={() => onInspectQuery(guidedStep === 1 ? store.rankQueryIndex : store.qlog.length - 1)}>
                    Inspect Cypher
                  </button>
                  {focusEv && (
                    <button type="button" className="btn xs" onClick={() => onOpenGraphFocus(focusEv)}>
                      Graph view →
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Waveform / Live 2-hop Cone + Editable Cycle Window over WaveSample */}
            <section className="sec-card" aria-label="Waveform and causal cone">
              <div className="sec-head">
                <h2>Waveform &amp; cycle window</h2>
                <div className="timing-mode" role="group" aria-label="Timing view">
                  <button type="button" aria-pressed={timingMode === 'wave'} onClick={() => setTimingMode('wave')}>Waveform</button>
                  <button type="button" aria-pressed={timingMode === 'cone'} onClick={() => setTimingMode('cone')}>Causal cone</button>
                </div>
                {timingMode === 'wave' && (
                  <button type="button" className="btn xs" aria-pressed={showCtx} onClick={() => setShowCtx(v => !v)}>
                    Edge context
                  </button>
                )}
                <div className="wave-legend">
                  <span className="data-key">data flow</span>
                  <span className="control-key">control guard</span>
                </div>
              </div>
              <div ref={diagramRef} className="diagram-host" hidden={timingMode !== 'wave'} />
              <div ref={coneRef} className="diagram-host" hidden={timingMode !== 'cone'} />
              <p className="wave-phase-caption">
                Edge timestamps mark rising-edge start; offline output comparison samples 1 ps before the next rising edge (pre-posedge).
              </p>

              {/* Editable Cycle Window over existing WaveSample rows (e.g. E169–E174) */}
              <div className="wave-window-box" id="wave-window-box">
                <form
                  className="wave-win-controls"
                  onSubmit={ev => {
                    ev.preventDefault();
                    const s = parseInt(winStartInput, 10);
                    const e = parseInt(winEndInput, 10);
                    if (Number.isFinite(s) && Number.isFinite(e)) setWaveWindow(s, e);
                  }}
                >
                  <span className="wave-win-label">Cycle window</span>
                  <label className="wave-win-field">
                    <span>From E</span>
                    <input
                      type="number"
                      id="win-start-input"
                      value={winStartInput}
                      min={waveBounds?.min_edge ?? 1}
                      max={waveBounds?.max_edge ?? 9999}
                      onChange={e => setWinStartInput(e.target.value)}
                    />
                  </label>
                  <label className="wave-win-field">
                    <span>To E</span>
                    <input
                      type="number"
                      id="win-end-input"
                      value={winEndInput}
                      min={waveBounds?.min_edge ?? 1}
                      max={waveBounds?.max_edge ?? 9999}
                      onChange={e => setWinEndInput(e.target.value)}
                    />
                  </label>
                  <button type="submit" id="win-apply-btn" className="btn xs primary">Apply</button>
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() => waveWindow && setWaveWindow(waveWindow.start - 2, waveWindow.end)}
                  >
                    −2
                  </button>
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() => waveWindow && setWaveWindow(waveWindow.start, waveWindow.end + 2)}
                  >
                    +2
                  </button>
                  {waveBounds && (
                    <span className="wave-win-bounds mono">
                      Recorded WaveSample: E{waveBounds.min_edge}–E{waveBounds.max_edge}
                    </span>
                  )}
                </form>

                {waveWindow && (
                  <div className="wave-win-table-wrap">
                    <table className="wave-win-table mono" id="wave-window-table">
                      <thead>
                        <tr>
                          <th>Edge</th>
                          <th>Edge start / sample</th>
                          <th>{f.out} (actual / exp)</th>
                          {(store.data?.watch || []).slice(0, 4).map(w => (
                            <th key={w}>{w} (pre → post)</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {(() => {
                          const byEdge = new Map((waveRangeRows || []).map(r => [r.edge, r]));
                          const rowsOut = [];
                          const maxRows = Math.min(waveWindow.end, waveWindow.start + 24);
                          for (let ed = waveWindow.start; ed <= maxRows; ed++) {
                            const row = byEdge.get(ed);
                            const isObsEdge = ed === f.edge;
                            const onPathEdge = path.some(pe => pe.edge === ed);
                            rowsOut.push(
                              <tr key={ed} className={`${isObsEdge ? 'is-obs-edge' : ''}${onPathEdge ? ' is-path-edge' : ''}`}>
                                <td><strong>E{ed}</strong></td>
                                <td>
                                  {row ? `${fmt(row.time_ns)} ns / ${(Number(row.time_ns) + 9.999).toFixed(3)} ns` : <span className="gap-pill">no sample recorded</span>}
                                </td>
                                <td>
                                  {!row ? (
                                    <span className="gap-pill">— gap —</span>
                                  ) : row[f.out] == null ? (
                                    <span className="gap-pill">signal not sampled</span>
                                  ) : (
                                    <>
                                      <span className={row[`exp_${f.out}`] != null && row[f.out] !== row[`exp_${f.out}`] ? 'val-bad' : ''}>{bare(row[f.out])}</span>
                                      {' / '}
                                      <span className="val-exp">{row[`exp_${f.out}`] != null ? bare(row[`exp_${f.out}`]) : 'no ref'}</span>
                                    </>
                                  )}
                                </td>
                                {(store.data?.watch || []).slice(0, 4).map(w => (
                                  <td key={w}>
                                    {!row ? (
                                      <span className="gap-pill">—</span>
                                    ) : row[`pre_${w}`] == null && row[`post_${w}`] == null ? (
                                      <span className="gap-pill">not sampled</span>
                                    ) : (
                                      `${bare(row[`pre_${w}`])} → ${bare(row[`post_${w}`])}`
                                    )}
                                  </td>
                                ))}
                              </tr>
                            );
                          }
                          return rowsOut;
                        })()}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </section>

            {/* Chronological Temporal Causal Flow (Discover Backward, Present Forward) + All-Cause Search */}
            <section className="sec-card" data-tour="debug-path" aria-label="Causal temporal flow">
              <div className="sec-head">
                <h2>{flowOrder === 'forward' ? 'Causal flow (upstream → symptom)' : 'Causal path (symptom → upstream)'}</h2>
                <div className="timing-mode" role="group" aria-label="Reading order">
                  <button type="button" aria-pressed={flowOrder === 'forward'} onClick={() => setFlowOrder('forward')}>Forward story</button>
                  <button type="button" aria-pressed={flowOrder === 'reverse'} onClick={() => setFlowOrder('reverse')}>Backward trace</button>
                </div>
                <div style={{ marginLeft: 'auto', display: 'flex', gap: 10, alignItems: 'center', fontSize: 12, color: 'var(--ink-3)' }}>
                  {targetEvent != null && (
                    <button type="button" className="link-btn" onClick={resetPath}>
                      <RotateCcw size={12} /> Reset path
                    </button>
                  )}
                  <span>{plural(Math.max(path.length - 1, 0), 'hop', 'hops')}, {plural(allObsCauses.length, 'recorded cause', 'recorded causes')}</span>
                </div>
              </div>

              <ol className="path-list" id="path">
                {(flowOrder === 'forward' ? [...path].reverse() : path).map((e) => {
                  const origIdx = path.findIndex(x => x.n === e.n);
                  const isSymptom = origIdx === 0;
                  const isEarliestOnPath = origIdx === path.length - 1 && origIdx > 0;
                  const isFocus = e.n === focus;
                  const eff = e.parent != null ? byN.get(e.parent) : null;
                  const allKids = kids.get(e.n) || [];
                  const onPathSet = new Set(path.map(x => x.n));
                  const others = allKids
                    .filter(k => !onPathSet.has(k.n))
                    .sort((a, b) => {
                      const ca = classifyEventDelta(a).kind;
                      const cb = classifyEventDelta(b).kind;
                      const score = k => (k === 'bit_diff' || k === 'word_diff' ? 0 : k === 'outside_mask_diff' ? 1 : k === 'unknown' ? 2 : 3);
                      return score(ca) - score(cb) || a.edge - b.edge;
                    });
                  const altsOpen = expandedAlts.has(e.n);
                  const dInfo = classifyEventDelta(e);
                  return (
                    <li
                      key={e.n}
                      className={`path-step${isSymptom ? ' is-failure' : ''}${isEarliestOnPath ? ' is-origin' : ''}${isFocus ? ' is-focus' : ''}`}
                      tabIndex={isFocus ? 0 : -1}
                      onClick={() => setFocus(e.n)}
                    >
                      {isFocus && (
                        <motion.span layoutId="active-step" className="path-step-indicator" transition={SPRING_SNAPPY} />
                      )}
                      {origIdx > 0 && (
                        <p className={`path-why ${e.via_kind === 'control' ? 'ctrl' : ''}`}>
                          {e.via_kind === 'control'
                            ? `control guard → ${eff?.signal || 'next stage'} @ E${eff?.edge ?? '?'} (L${e.via_line ?? '?'} ${strip(textMap.get(e.via_line) || '')})`
                            : `data flow → ${eff?.signal || 'next stage'} @ E${eff?.edge ?? '?'}${e.via_line && e.via_line !== eff?.line ? ` via L${e.via_line}` : ''}`}
                        </p>
                      )}
                      <div className="erow">
                        <span className="enum">{isSymptom ? '!' : origIdx}</span>
                        <span className="eat">Edge {e.edge}</span>
                        <span className="esig">{e.signal}</span>
                        <span className="eval">
                          {e.kind === 'pin_mismatch'
                            ? <><span className="val-bad">{bare(e.value)}</span> exp <span className="val-exp">{bare(e.expected_value)}</span></>
                            : e.kind === 'hold'
                              ? <>kept {bare(e.value)}{e.ref_value != null ? <span className="ref-inline"> (ref {bare(e.ref_value)})</span> : null}</>
                              : <>{bare(e.pre_value)} → {bare(e.value)}{e.ref_value != null ? <span className="ref-inline"> (ref {bare(e.ref_value)})</span> : null}</>}
                        </span>
                        <span className={`delta-chip delta-${dInfo.kind}`} title={dInfo.label}>
                          {isSymptom ? 'External mismatch' : dInfo.short}
                        </span>
                        <span className="esrc">
                          {e.line != null ? (
                            <><span className="eline">L{e.line}</span><code>{strip(textMap.get(e.line) || '')}</code></>
                          ) : (
                            <span>{e.kind === 'pin_mismatch' ? 'Output checked by oracle' : e.kind === 'hold' ? 'Held register (no write this cycle)' : 'Input or constant'}</span>
                          )}
                        </span>
                      </div>

                      {others.length > 0 && (
                        <div className="alts-bar" onClick={ev => ev.stopPropagation()}>
                          <button
                            type="button"
                            className="link-btn"
                            onClick={() => setExpandedAlts(prev => {
                              const next = new Set(prev);
                              if (next.has(e.n)) next.delete(e.n);
                              else next.add(e.n);
                              return next;
                            })}
                          >
                            {altsOpen ? 'Hide other causes' : `+${others.length} other causes (all selectable)`}
                          </button>
                          {altsOpen && (
                            <div className="alts-wrap">
                              {others.map(alt => {
                                const ac = classifyEventDelta(alt);
                                return (
                                  <button
                                    key={alt.n}
                                    type="button"
                                    className={`btn xs alt-cause-btn delta-btn-${ac.kind}`}
                                    title={ac.label}
                                    onClick={() => showEventPath(alt.n)}
                                  >
                                    {alt.signal} @ E{alt.edge}{alt.line != null ? ` · L${alt.line}` : ''} ({alt.via_kind} · {ac.short})
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ol>

              {/* Full Searchable All-Causes Explorer (Zero truncation — surfaces E170 instr_blt, L1086, m06 E123 reg_next_pc!) */}
              <div className="all-causes-panel" id="all-causes-panel">
                <div className="all-causes-head">
                  <button
                    type="button"
                    id="toggle-all-causes"
                    className="link-btn"
                    onClick={() => setShowAllCauses(v => !v)}
                  >
                    <Search size={13} />{' '}
                    {showAllCauses ? 'Hide' : 'Search & filter'} all {fmt(allObsCauses.length)} recorded causes in this cone
                  </button>
                  <span style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                    {allObsCauses.filter(c => {
                      const k = classifyEventDelta(c).kind;
                      return k === 'bit_diff' || k === 'word_diff';
                    }).length} bit/word diff ·{' '}
                    {allObsCauses.filter(c => classifyEventDelta(c).kind === 'outside_mask_diff').length} outside mask ·{' '}
                    {allObsCauses.filter(c => classifyEventDelta(c).kind === 'same').length} matched ref
                  </span>
                </div>

                {showAllCauses && (
                  <div className="all-causes-body">
                    <div className="all-causes-controls">
                      <input
                        type="search"
                        id="cause-search-input"
                        value={causeSearch}
                        onChange={e => setCauseSearch(e.target.value)}
                        placeholder="Search signal, line, or edge (e.g. instr_blt, L1086, L1042, reg_next_pc)…"
                      />
                      <div className="cause-filter-pills">
                        {[
                          ['all', 'All'],
                          ['diff', 'Bit/word diff'],
                          ['outside', 'Outside mask'],
                          ['same', 'Matched ref'],
                          ['unknown', 'Unknown/No ref'],
                          ['control', 'Control'],
                          ['data', 'Data'],
                        ].map(([id, lbl]) => (
                          <button
                            key={id}
                            type="button"
                            className={`btn xs${causeFilter === id ? ' primary' : ''}`}
                            onClick={() => setCauseFilter(id)}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                    </div>

                    {judgmentDraft && (
                      <div className="judgment-draft-box" id="judgment-draft-box">
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <strong style={{ fontSize: 12 }}>
                            Record scoped judgment on {f.id} · {judgmentDraft.cause.signal} @ E{judgmentDraft.cause.edge}
                            {judgmentDraft.cause.line != null ? ` (L${judgmentDraft.cause.line})` : ''}
                          </strong>
                          <button type="button" className="link-btn" onClick={() => setJudgmentDraft(null)}><X size={13} /></button>
                        </div>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
                          <select
                            value={judgmentDraft.verdict}
                            onChange={e => setJudgmentDraft(prev => ({ ...prev, verdict: e.target.value }))}
                          >
                            <option value="matched_reference_ruled_out">Matched reference at sample — ruled out</option>
                            <option value="candidate_for_rtl">Candidate for RTL review</option>
                            <option value="needs_further_check">Needs further check</option>
                          </select>
                          <input
                            type="text"
                            style={{ flex: 1, minWidth: 220 }}
                            value={judgmentDraft.reason}
                            onChange={e => setJudgmentDraft(prev => ({ ...prev, reason: e.target.value }))}
                            placeholder="Reason & scope for this judgment…"
                          />
                          <button
                            type="button"
                            id="save-judgment-btn"
                            className="btn xs primary"
                            onClick={() => {
                              const c = judgmentDraft.cause;
                              addRuledBranch({
                                obsId: f.id,
                                obsN: f.n,
                                eventN: c.event,
                                effectEventN: c.effect ?? null,
                                effectSignal: c.effect_signal ?? null,
                                effectEdge: c.effect_edge ?? null,
                                edge: c.edge,
                                signal: c.signal,
                                line: c.line ?? null,
                                viaKind: c.via_kind,
                                viaLine: c.via_line ?? null,
                                edgeUid: c.edge_uid ?? null,
                                actual: c.value,
                                refValue: c.ref_value,
                                bitMask: c.bit_mask,
                                deltaClass: c.deltaInfo.kind,
                                verdict: judgmentDraft.verdict,
                                scope: `Observation ${f.id} (${c.via_kind} input to ${c.effect_signal} @ E${c.effect_edge})`,
                                reason: judgmentDraft.reason.trim() || c.deltaInfo.label,
                              });
                              setJudgmentDraft(null);
                            }}
                          >
                            Save judgment
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="all-causes-list" id="all-causes-list">
                      {filteredCauses.length === 0 ? (
                        <p style={{ margin: '6px 0', fontSize: 12, color: 'var(--ink-3)' }}>No recorded causes match this filter.</p>
                      ) : filteredCauses.map(c => (
                        <div key={`${c.effect}-${c.event}-${c.edge_uid}`} className="cause-search-row">
                          <div className="cause-search-main">
                            <span className="mono"><strong>E{c.edge}</strong> {c.signal}</span>
                            {c.line != null && <span className="eline">L{c.line}</span>}
                            <span className={`delta-chip delta-${c.deltaInfo.kind}`} title={c.deltaInfo.label}>{c.deltaInfo.short}</span>
                            <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-2)' }}>
                              {bare(c.value)}{c.ref_value != null ? ` / ref ${bare(c.ref_value)}` : ''}
                              {c.deltaInfo.xorHex && c.deltaInfo.maskHex ? ` · XOR ${c.deltaInfo.xorHex}, mask ${c.deltaInfo.maskHex}` : ''}
                            </span>
                            <span style={{ fontSize: 11, color: 'var(--ink-3)' }}>({c.via_kind} → {c.effect_signal} @ E{c.effect_edge})</span>
                          </div>
                          <div className="cause-search-acts">
                            {byN.has(c.event) && (
                              <button type="button" className="btn xs" onClick={() => showEventPath(c.event)}>
                                Trace path
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn xs"
                              onClick={() => setJudgmentDraft({
                                cause: c,
                                verdict: c.deltaInfo.kind === 'same' ? 'matched_reference_ruled_out' : 'candidate_for_rtl',
                                reason: c.deltaInfo.label,
                              })}
                            >
                              <BookmarkCheck size={11} /> Judge
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Scoped Investigator Judgments Tray (persists across observation switches!) */}
              {ruledBranches.length > 0 && (
                <div className="scoped-judgments-tray" id="scoped-judgments-tray">
                  <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                    Recorded investigator judgments ({ruledBranches.length} — scoped to their source observation):
                  </div>
                  {ruledBranches.map(j => {
                    const targetObsObj = failById.get(j.obsId);
                    return (
                      <div key={j.id} className="scoped-j-item">
                        <span className="mono scoped-j-obs">{j.obsId}</span>
                        <span>
                          <strong>{j.signal} @ E{j.edge}{j.line != null ? ` (L${j.line})` : ''}</strong> ·{' '}
                          {j.actual != null ? `${bare(j.actual)} / ref ${bare(j.refValue)}` : ''} ·{' '}
                          <em>{j.verdict}</em> — {j.reason}
                        </span>
                        <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                          {targetObsObj && targetObsObj.n !== f.n && (
                            <button type="button" className="link-btn" onClick={() => selectObs(targetObsObj.n)}>
                              Open {j.obsId}
                            </button>
                          )}
                          <button type="button" className="link-btn" onClick={() => removeRuledBranch(j.id)} aria-label="Remove judgment">
                            <X size={12} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Traced Origin, Verdict, Immediate Operands (m22!), Same-Line Timed Writes (m06!), 4-Metric Pills & Opt-In Counterfactual Card */}
            {originTarget && (
              <section id="origin" className="origin-card" data-tour="debug-origin" aria-label="Traced causal evidence">
                <div className="origin-head">
                  <h2>
                    <span>{targetEvent != null ? 'Selected event evidence' : 'Recorded trace endpoint'}</span>
                    {originTarget.line != null && <span className="oline">L{originTarget.line}</span>}
                  </h2>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {originTarget.line != null && (
                      <button
                        type="button"
                        id="pin-write-btn"
                        className={`btn sm${isPinned ? ' primary' : ''}`}
                        aria-pressed={isPinned}
                        onClick={() => pinWriteImpact(originTarget.line, originTarget.signal)}
                      >
                        <Pin size={13} /> {isPinned ? 'Unpin write' : 'Pin write impact'}
                      </button>
                    )}
                    {onOpenHandoff && (
                      <button
                        type="button"
                        className="btn sm primary"
                        onClick={() => onOpenHandoff(f, { includeInternalPath: true })}
                      >
                        <Share2 size={13} /> Copy investigation
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => handleCopy(`${f.id}: ${originTarget.signal} @ Edge ${originTarget.edge} L${originTarget.line ?? '?'} (${strip(textMap.get(originTarget.line) || '')})`, 'note')}
                    >
                      {copiedId === 'note' ? <><Check size={13} /> Copied</> : <><Copy size={13} /> Copy note</>}
                    </button>
                  </div>
                </div>

                {originVerdict && (
                  <div className={`verdict-row ${originVerdict.cls}`}>
                    <span className={`verdict-badge ${originVerdict.cls}`}>{originVerdict.label}</span>
                    <span style={{ color: 'var(--ink-2)', flex: '1 1 220px' }}>{originVerdict.detail}{originVerdict.audit && <> {formatAuditedGuard(originVerdict.audit)}</>}</span>
                  </div>
                )}

                {/* Multiple timed writes at the same RTL line (m06 E120 vs E121!) */}
                {sameLineTimedWrites.length > 1 && (
                  <div className="same-line-writes-box" id="same-line-writes-box">
                    <strong>Multiple timed writes at L{originTarget.line} ({originTarget.signal}) in this cone:</strong>
                    <div className="same-line-chips">
                      {sameLineTimedWrites.map(tw => (
                        <button
                          key={tw.n}
                          type="button"
                          className={`btn xs${tw.n === focusEv?.n ? ' primary' : ''}`}
                          onClick={() => showEventPath(tw.n)}
                        >
                          E{tw.edge}: {bare(tw.value)} / ref {bare(tw.ref_value)} ({tw.deltaInfo.short})
                        </button>
                      ))}
                    </div>
                    <p style={{ margin: '4px 0 0', fontSize: 11.5, color: 'var(--ink-3)' }}>
                      Chronology alone cannot establish which write caused the sampled output; inspect downstream hops or opt into fixed-stimulus Icarus intervention below.
                    </p>
                  </div>
                )}

                {originTarget.line != null && (
                  <pre className="origin-code">
                    <code>{spanOf(originTarget.line).map(ln => (textMap.get(ln) || '').replace(/^\s+/, '')).join('\n')}</code>
                  </pre>
                )}

                {/* Immediate Recorded Inputs beside the assignment (critical for m22 L585 matching operands!) */}
                {originInputs.length > 0 && (
                  <div className="immediate-inputs-box" id="immediate-inputs-box">
                    <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
                      Immediate recorded inputs to {(focusEv?.line != null ? focusEv : originTarget)?.signal} @ E{(focusEv?.line != null ? focusEv : originTarget)?.edge} ({originInputs.length}):
                    </div>
                    <div className="immediate-inputs-grid">
                      {originInputs.map(inp => {
                        const ic = classifyEventDelta(inp);
                        return (
                          <button
                            key={`${inp.event}-${inp.relation}`}
                            type="button"
                            className="imm-input-card"
                            onClick={() => byN.has(inp.event) && showEventPath(inp.event)}
                            title={ic.label}
                          >
                            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, alignItems: 'center' }}>
                              <strong className="mono">{inp.signal}</strong>
                              <span className={`delta-chip delta-${ic.kind}`}>{ic.short}</span>
                            </div>
                            <div className="mono" style={{ fontSize: 11.5, color: 'var(--ink-2)' }}>
                              E{inp.edge} · actual {bare(inp.value)} / ref {bare(inp.ref_value)}
                              {inp.line != null ? ` · L${inp.line}` : ''}
                            </div>
                            <div style={{ fontSize: 11, color: 'var(--ink-3)' }}>
                              {inp.relation}{inp.guard != null ? ` (guard L${inp.guard})` : ''}
                              {ic.xorHex && ic.maskHex ? ` · XOR ${ic.xorHex}, mask ${ic.maskHex}` : ''}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                    {originInputs.every(i => classifyEventDelta(i).kind === 'same') && (
                      <p style={{ margin: '6px 0 0', fontSize: 11.5, color: 'var(--ink-2)' }}>
                        All recorded immediate inputs matched reference at their respective samples.
                      </p>
                    )}
                  </div>
                )}

                <dl className="origin-facts">
                  <dt>Change</dt>
                  <dd>
                    <code className="mono">{originTarget.signal}</code> {verbFor(originTarget)} at Edge {originTarget.edge}
                    {originTarget.time_ns != null ? ` (${fmt(originTarget.time_ns)} ns)` : ''}, {plural(Math.max(path.length - 1, 0), 'step', 'steps')} before failure.
                  </dd>

                  {originMetrics && (
                    <>
                      <dt>Line metrics</dt>
                      <dd>
                        <div className="metric-pills">
                          <span className="metric-pill"><b>{fmt(originMetrics.write_failures)}</b> write fails ({plural(originMetrics.write_tests, 'test', 'tests')})</span>
                          <span className="metric-pill"><b>{fmt(originMetrics.slice_touches)}</b> slice touches</span>
                          <span className="metric-pill"><b>{fmt(originMetrics.control_guards)}</b> control guards</span>
                          <span className="metric-pill"><b>{fmt(originMetrics.pass_reads)}</b> passing reads</span>
                        </div>
                      </dd>
                    </>
                  )}

                  {originTarget.line != null && stmtStats(originTarget.line) && (
                    <>
                      <dt>Statistical rank</dt>
                      <dd>
                        Ochiai rank #{stmtStats(originTarget.line).best} of {suspects.length} ({fmt(stmtStats(originTarget.line).ef)} failing / {fmt(stmtStats(originTarget.line).ep)} passing reads).{' '}
                        <span style={{ color: 'var(--ink-3)' }}>Correlation only — rely on reference deltas and causal paths above.</span>
                      </dd>
                    </>
                  )}
                </dl>

                {/* Reversible In-Memory Pinned Write Banner */}
                {pinnedWrite && (
                  <div className="pin-banner" role="region" aria-label="Pinned write impact">
                    <div className="pin-banner-head">
                      <strong>
                        Pinned: {pinnedWrite.signal} @ L{pinnedWrite.line} impacts{' '}
                        {plural(pinnedWrite.rows.reduce((s, r) => s + r.fails, 0), 'failing check', 'failing checks')} across{' '}
                        {plural(pinnedWrite.rows.length, 'test/pin group', 'test/pin groups')}
                      </strong>
                      <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                        <button type="button" className="link-btn" onClick={() => onInspectQuery(pinnedWrite.receiptIndex)}>Inspect Cypher</button>
                        <button type="button" className="btn xs" onClick={() => setPinnedWrite(null)}>Unpin</button>
                      </div>
                    </div>
                    <div className="pin-chips">
                      {pinnedWrite.rows.map(r => (
                        <button key={`${r.test}:${r.pin}`} type="button" className="btn xs" onClick={() => selectObs(r.sample_obs)}>
                          {r.test} · {r.pin} ({fmt(r.fails)} fails, first @ Edge {r.first_edge})
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Opt-in Recorded Icarus Counterfactual Proof / Soundness Card */}
                {cfMatchesCurrent ? (
                  Array.isArray(cfReceipt.arms) ? (
                    <section className="cf-card" aria-label="Recorded Icarus intervention">
                      <div className="cf-head">
                        <div>
                          <h3>Recorded Icarus Verilog intervention</h3>
                          <p className="cf-sub">
                            Recorded archive from a prior Icarus run. {cfReceipt.citationSource === 'server'
                              ? 'Citation checked by the local server.'
                              : 'Citation checked locally against the browser WASM graph.'}{' '}
                            The recovery arm forces <code>{cfReceipt.signal}[{cfReceipt.bit}]</code> at E{cfReceipt.write_edge} ({cfReceipt.write_ns} ns, L{cfReceipt.line})
                            and recovers <code>{cfReceipt.expected_addr}</code> from <code>{cfReceipt.actual_addr}</code>.
                            E{cfReceipt.earlier_write_negative_control_edge ?? cfReceipt.decoy_edge} ({cfReceipt.earlier_write_negative_control_ns ?? cfReceipt.decoy_ns} ns) is the earlier recorded write negative control in this observation slice and had no effect.
                          </p>
                        </div>
                        <span className="status-pill pass">{cfReceipt.arms.length}/{cfReceipt.arms.length} recorded arms</span>
                      </div>
                      <table className="cf-table">
                        <thead>
                          <tr><th>Intervention arm</th><th>RTL</th><th>mem_addr</th><th>Verdict</th></tr>
                        </thead>
                        <tbody>
                          {cfReceipt.arms.map(arm => (
                            <tr key={arm.id}>
                              <td>{arm.label.replace('Earlier overwritten write', 'Earlier recorded write negative control')}</td>
                              <td className="mono">{arm.design}</td>
                              <td className="mono">{arm.result}</td>
                              <td>
                                <span className={`status-pill ${arm.verdict === 'no_effect' ? '' : 'pass'}`} style={arm.verdict === 'no_effect' ? { background: 'var(--surface-2)', color: 'var(--ink-3)' } : undefined}>
                                  {arm.verdict === 'recovered_expected' ? 'Recovered expected' : arm.verdict === 'reproduced_bug' ? 'Reproduced bug' : 'No effect (control)'}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11.5, color: 'var(--ink-3)' }}>
                        <span>Reproduce: <code className="mono">{cfReceipt.repro_cmd}</code></span>
                        <button type="button" className="link-btn" onClick={() => handleCopy(cfReceipt.repro_cmd, 'cfcmd')}>
                          {copiedId === 'cfcmd' ? 'Copied' : 'Copy command'}
                        </button>
                      </div>
                    </section>
                  ) : (
                    <section className="cf-card" aria-label="Equal-value soundness verification">
                      <div className="cf-head">
                        <div>
                          <h3>Soundness check: equal-value false attribution rejected</h3>
                          <p className="cf-sub">
                            A naive equal-value trace walks from <code>{cfReceipt.verified_signal} (L{cfReceipt.verified_line})</code> onto{' '}
                            <code>{cfReceipt.rejected_signal} (L{cfReceipt.rejected_line})</code>. It matched the internal reference. The structural pin driver is <strong>L{cfReceipt.verified_line}</strong>.
                          </p>
                        </div>
                        <span className="status-pill pass">Rejected L{cfReceipt.rejected_line} → L{cfReceipt.verified_line}</span>
                      </div>
                    </section>
                  )
                ) : (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', paddingTop: 4 }}>
                    <button
                      type="button"
                      id="debug-load-cf"
                      className="btn xs"
                      disabled={cfStatus === 'loading'}
                      onClick={loadRecordedVerification}
                    >
                      <FlaskConical size={13} />
                      <span>{cfStatus === 'loading' ? 'Checking receipts…' : 'Compare recorded Icarus verification'}</span>
                    </button>
                    {cfStatus === 'error' && (
                      <span role="alert">Could not load the archive or validate its citation.</span>
                    )}
                    {cfStatus === 'none' && (
                      <span style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                        No pre-recorded counterfactual receipt matches this observation.
                      </span>
                    )}
                  </div>
                )}
              </section>
            )}

          </>
        )}
      </section>

      {/* RIGHT PANE: Synced Verilog Source Viewer */}
      <section className="source-pane" aria-label="Synced Verilog source">
        <div className="source-head">
          <span className="source-file"><FileCode2 size={15} aria-hidden="true" /> project.v
            {focusEv?.line != null && <span className="source-location">L{focusEv.line}</span>}
          </span>
          <div className="source-controls">
            <span><span style={{ color: 'var(--path)' }}>■</span> on path</span>
            <span><span style={{ color: 'var(--decision)' }}>▮</span> top 10</span>
            {onOpenRtlAtLine && (
              <button
                type="button"
                className="btn xs"
                title="Open full-width Browse RTL preserving current line"
                onClick={() => onOpenRtlAtLine(focusEv?.line ?? originTarget?.line ?? null)}
              >
                <Maximize2 size={11} /> Full RTL
              </button>
            )}
            <button type="button" className="btn xs" aria-pressed={wrapSource} onClick={() => setWrapSource(w => !w)}>Wrap</button>
            <button
              type="button"
              className="btn xs"
              disabled={focusEv?.line == null}
              onClick={() => focusEv?.line != null && handleCopy(`project.v:${focusEv.line}`, 'loc')}
            >
              {copiedId === 'loc' ? 'Copied' : 'Copy loc'}
            </button>
          </div>
        </div>
        <div ref={codeRef} id="code" className={`code-scroll${wrapSource ? ' wrap' : ''}`} tabIndex={0}>
          {lines.map(l => {
            const s = susByLine.get(l.no);
            const hot = Boolean(s && s.best <= 10);
            const heat = hot && topSus ? Math.max(0.28, 1 - (s.best - 1) / 10) : 0;
            return (
              <SourceLineRow
                key={l.no}
                line={l}
                hot={hot}
                heat={heat}
                onTrail={sourceMarks.trail.has(l.no)}
                isOrigin={sourceMarks.originSet.has(l.no)}
                isFocus={sourceMarks.focusSet.has(l.no)}
                isPlanted={sourceMarks.plantedSet.has(l.no)}
                flashKey={flashKey}
                notes={sourceMarks.notes.get(l.no)}
              />
            );
          })}
        </div>
      </section>
    </div>
  );
}
