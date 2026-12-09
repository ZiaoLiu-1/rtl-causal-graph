import { formatAuditedGuard } from '../engine/traceEvidence.js';
import { ModelClaim } from './ModelClaim.jsx';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, CheckCircle2, FlaskConical, RefreshCw, Sparkles } from 'lucide-react';
import {
  bare, classifyEventDelta, fmt, formatSamplePhase, hexv, tokenizeVerilog,
} from '../engine/runtime.js';

export const RTL_STEPS = [
  { id: 'inbox', num: 1, label: 'Bug Inbox' },
  { id: 'trace', num: 2, label: 'Causal Trace' },
  { id: 'prove', num: 3, label: 'Prove-it' },
  { id: 'verdict', num: 4, label: 'Verdict & Report' },
];

const VERDICT_OPTIONS = [
  { value: 'confirmed_rtl_bug', label: 'Confirmed RTL bug' },
  { value: 'not_a_bug', label: 'Not an RTL bug' },
  { value: 'tb_oracle_bug', label: 'Testbench / oracle mismatch' },
  { value: 'spec_clarification', label: 'Spec clarification needed' },
];

const CompactSourceRow = React.memo(function CompactSourceRow({ line, onTrail, isOrigin, isFocus }) {
  const tokens = useMemo(() => tokenizeVerilog(line.text), [line.text]);
  const cls = 'ln'
    + (onTrail ? ' trail' : '')
    + (isOrigin ? ' is-origin' : '')
    + (isFocus ? ' focus' : '');
  return (
    <div className={cls} id={`L${line.no}`} data-no={line.no}>
      <span className="gut" />
      <span className="no">{line.no}</span>
      <span className="tx">
        {tokens.map((tok, i) => {
          if (tok.type === 'kw') return <span key={i} className="tok-k">{tok.value}</span>;
          if (tok.type === 'num') return <span key={i} className="tok-n">{tok.value}</span>;
          if (tok.type === 'comment') return <span key={i} className="tok-c">{tok.value}</span>;
          return tok.value;
        })}
      </span>
    </div>
  );
});

export function RtlDesk({
  store,
  step,
  onSetStep,
  timingMode = 'wave',
  onSetTimingMode,
  selectedBugId,
  onSelectBugId,
  actor,
  onSetActor,
  onBackRoles,
  incomingModelClaim,
  onConsumeModelClaim,
}) {
  const {
    activeCase, fails, failByN, failById, sel, selectObs, lines, path, byN, focus, setFocus,
    showEventPath, wave, spanOf, cfReceipt, cfStatus, loadRecordedVerification,
    workflowInboxRows, workflowReportRows, workflowState, agent,
  } = store;

  const [coneExpanded, setConeExpanded] = useState(() => new Set());
  const [conePage, setConePage] = useState(-1);
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [seedBusy, setSeedBusy] = useState(false);
  const [seedError, setSeedError] = useState('');

  // Verdict form state
  const [claimSource, setClaimSource] = useState({ input_source: 'manual_input' });
  const [modelResult, setModelResult] = useState(null);
  const [modelQuestion, setModelQuestion] = useState('Cite the recorded write for this observation.');
  const [verdictKind, setVerdictKind] = useState('confirmed_rtl_bug');
  const [verdictSummary, setVerdictSummary] = useState('');
  const [verdictBusy, setVerdictBusy] = useState(false);
  const [verdictError, setVerdictError] = useState('');
  const [verdictSaved, setVerdictSaved] = useState(null);
  const [claimText, setClaimText] = useState('');
  const [claimResult, setClaimResult] = useState(null);
  const [claimBusy, setClaimBusy] = useState(false);

  const diagramRef = useRef(null);
  const coneRef = useRef(null);
  const codeRef = useRef(null);

  const stepIdx = Math.max(0, RTL_STEPS.findIndex(s => s.id === step));
  const activeStep = RTL_STEPS[stepIdx] || RTL_STEPS[0];

  const activeBug = useMemo(() => {
    const list = workflowInboxRows || [];
    if (!list.length) return null;
    return list.find(b => b.id === selectedBugId) || list[0];
  }, [workflowInboxRows, selectedBugId]);

  useEffect(() => {
    if (activeBug && activeBug.id !== selectedBugId) {
      onSelectBugId?.(activeBug.id);
    }
  }, [activeBug, selectedBugId, onSelectBugId]);

  // Run named Cypher query on Inbox / Report and poll every 3s for cross-browser DV filings (E2.2, E2.4, E3.2)
  useEffect(() => {
    if (!store.ready) return;
    if (step === 'inbox') {
      store.queryWorkflowView('inbox');
      if (agent?.local) {
        const timer = setInterval(() => store.refreshWorkflowState({ silent: true }), 3000);
        return () => clearInterval(timer);
      }
    } else if (step === 'verdict') {
      store.queryWorkflowView('report');
    }
  }, [step, store.ready, agent?.local, activeCase?.id]);

  // Available observations for this bug (or all failing observations if tracing standalone)
  const bugObservations = useMemo(() => {
    const ids = (activeBug?.obs_ids || []).filter(Boolean);
    if (!ids.length) return fails || [];
    const matched = ids.map(id => failById.get(id)).filter(Boolean);
    matched.sort((a, b) => a.edge - b.edge || a.n - b.n);
    return matched.length ? matched : (fails || []);
  }, [activeBug, failById, fails]);

  // Ensure selecting a bug lands on one of its filed observations when entering Trace (E2.2)
  useEffect(() => {
    if (step !== 'trace' || !bugObservations.length) return;
    const cur = sel != null ? failByN.get(sel) : null;
    if (!cur || !bugObservations.some(o => o.n === cur.n)) {
      selectObs(bugObservations[0].n);
    }
  }, [step, activeBug?.id, bugObservations, sel, failByN, selectObs]);

  const f = sel != null ? failByN.get(sel) : null;
  const originTarget = path.length ? path[path.length - 1] : null;
  const focusEv = byN.get(focus) || originTarget || null;
  const [recordedTrace, setRecordedTrace] = useState(null);
  const computeInputTrace = store.computeInputTrace;
  useEffect(() => {
    if (step !== 'trace' || !f) return;
    setRecordedTrace({ obs: f, evidence: computeInputTrace(f.n, byN) });
  }, [step, f, byN, computeInputTrace]);
  const traceEvidence = recordedTrace && recordedTrace.obs === f ? recordedTrace.evidence : null;
  const traceEndpoint = traceEvidence?.originEv;
  const originDelta = traceEndpoint ? classifyEventDelta(traceEndpoint) : null;

  // The server sends the pinned claim scope (archived_suite or local_store) when one can validate this case.
  const revisionSha = workflowState?.citation_scope?.revision_sha ?? workflowState?.default_revision?.rtl_sha;
  const archivedRunId = workflowState?.citation_scope?.run_id ?? workflowState?.default_archived_run?.id;
  const valueClaim = (obsId, eventN, value) => ({
    kind: 'event_value',
    case_id: activeCase?.id,
    revision_sha: revisionSha,
    run_id: archivedRunId,
    obs_id: obsId,
    event_n: eventN,
    field: 'value',
    value,
  });

  useEffect(() => {
    setClaimText('');
    setClaimSource({ input_source: 'manual_input' });
    setModelResult(null);
    setClaimResult(null);
    setVerdictSaved(null);
  }, [activeCase?.id]);

  const loadModelClaim = (proposal, validation, hypothesis) => {
    const { claim, ...source } = proposal;
    setClaimText(JSON.stringify(claim, null, 2));
    setClaimSource(source);
    setClaimResult(validation);
    if (hypothesis) setVerdictSummary(summary => summary || hypothesis);
  };

  useEffect(() => {
    if (!incomingModelClaim) return;
    if (incomingModelClaim.caseId === activeCase?.id) {
      const { proposal, validation, hypothesis } = incomingModelClaim;
      loadModelClaim(proposal, validation, hypothesis);
    }
    onConsumeModelClaim();
  }, [incomingModelClaim, activeCase?.id, onConsumeModelClaim]);

  const askForClaim = async e => {
    e.preventDefault();
    setVerdictError('');
    try {
      const res = await store.askQuestion(modelQuestion);
      if (res && !res.stale) setModelResult(res);
    } catch (err) {
      setVerdictError(String(err?.message || err));
    }
  };

  const defaultClaim = f && focusEv ? valueClaim(f.id, focusEv.n, focusEv.value) : null;
  const editableClaim = claimText || (defaultClaim ? JSON.stringify(defaultClaim, null, 2) : '');

  const handleCheckClaim = async () => {
    setClaimBusy(true);
    setClaimResult(null);
    setVerdictError('');
    try {
      setClaimResult(await store.validateWorkflowClaim(JSON.parse(editableClaim)));
    } catch (err) {
      setVerdictError(String(err?.message || err));
    } finally {
      setClaimBusy(false);
    }
  };

  // Reset cone pagination when switching observation or case
  useEffect(() => {
    setConePage(-1);
  }, [sel, store.ci]);

  // Render unmodified diagram.js / cone.js into dedicated isolated DOM refs (zero new visualizations!)
  useEffect(() => {
    const mods = store.modsRef.current;
    if (step !== 'trace' || !mods || !f) return;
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
      path.forEach((event, idx) => {
        const key = `${rowOf.get(event.signal)}:${event.edge}`;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push({ event, step: idx });
      });
      const frags = Array.from(cells.values(), entries => {
        const events = entries.map(entry => entry.event);
        const first = events[0];
        const ids = events.map(e => e.n);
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
          title: `${first.signal} @ Edge ${first.edge}`,
        };
      });
      const arrows = path.slice(1).map(e => ({
        from: e.n,
        to: e.parent,
        kind: e.via_kind,
        on: true,
        guard: e.via_line,
        title: `${e.signal} @ E${e.edge}`,
      }));
      mods.renderDiagram(diagramRef.current, {
        columns,
        times,
        rows,
        frags,
        arrows,
        ctx: [],
        aria: `Causal waveform for ${f.out} at Edge ${f.edge}`,
      }, {
        onPick: (n, ids) => setFocus(ids.length > 1 ? ids[(ids.indexOf(focus) + 1) % ids.length] : n),
        onPickControl: setFocus,
        showCtx: false,
        rovingFocus: true,
      });
    } else if (timingMode === 'cone' && coneRef.current) {
      const rows = store.runQuery('Event cone (2 steps)', mods.Q.causalCone, { n: f.n });
      mods.renderCone(coneRef.current, rows, {
        pathIds: path.map(e => e.n),
        focus,
        expanded: coneExpanded,
        caption: `Relate CAUSED_BY cone (<= 2 steps) from ${f.out} @ Edge ${f.edge}`,
        onSelect: n => {
          if (!byN.has(n)) return;
          if (path.some(e => e.n === n)) setFocus(n);
          else showEventPath(n);
        },
        onExpand: key => setConeExpanded(prev => {
          const next = new Set(prev);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return next;
        }),
        canSelect: n => byN.has(n),
        rovingFocus: true,
        pageIndex: conePage,
        onPageChange: setConePage,
      });
    }
  }, [step, timingMode, path, f, wave, focus, coneExpanded, conePage, store.ci]);

  // Auto-scroll synced Verilog source pane to focused line
  useEffect(() => {
    if (step !== 'trace') return;
    const ln = focusEv?.line ?? originTarget?.line;
    if (ln == null) return;
    const scrollNow = () => {
      const box = codeRef.current;
      const row = box?.querySelector(`#L${ln}`);
      if (box && row) {
        const y = row.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
        box.scrollTo({ top: Math.max(0, y - box.clientHeight / 2 + row.offsetHeight / 2), behavior: 'auto' });
      }
    };
    const raf = requestAnimationFrame(scrollNow);
    return () => cancelAnimationFrame(raf);
  }, [step, focusEv?.line, originTarget?.line, sel]);

  const sourceMarks = useMemo(() => {
    const trail = new Set();
    for (const e of path) {
      if (e.line != null) for (const x of spanOf(e.line)) trail.add(x);
      if (e.via_kind === 'control' && e.via_line) trail.add(e.via_line);
    }
    const focusSet = new Set(focusEv?.line != null ? spanOf(focusEv.line) : []);
    const originSet = new Set(originTarget?.line != null && path.length > 1 ? spanOf(originTarget.line) : []);
    return { trail, focusSet, originSet };
  }, [path, focusEv, originTarget, spanOf]);

  // Slice rendered Verilog lines around the focused/trail region for crisp 1024x768 rendering while preserving full context
  const visibleLines = useMemo(() => {
    if (!lines?.length) return [];
    const center = focusEv?.line ?? originTarget?.line ?? 1;
    const lo = Math.max(1, center - 80);
    const hi = center + 80;
    return lines.filter(l => (l.no >= lo && l.no <= hi) || sourceMarks.trail.has(l.no));
  }, [lines, focusEv?.line, originTarget?.line, sourceMarks.trail]);

  const handleRefreshInbox = async () => {
    setRefreshBusy(true);
    try {
      await store.refreshWorkflowState({ force: true });
      store.queryWorkflowView('inbox');
    } finally {
      setRefreshBusy(false);
    }
  };

  const handleSeedDemo = async () => {
    setSeedError('');
    setSeedBusy(true);
    try {
      const res = await store.seedDemoWorkflowBug();
      if (res?.bug?.id) onSelectBugId?.(res.bug.id);
    } catch (err) {
      setSeedError(String(err?.message || err));
    } finally {
      setSeedBusy(false);
    }
  };

  const handleOpenBugInTrace = () => {
    if (bugObservations.length) selectObs(bugObservations[0].n);
    onSetStep('trace');
  };

  const handleSubmitVerdict = async () => {
    if (!activeBug?.id) {
      setVerdictError('Select a filed bug in the Inbox before recording a verdict.');
      return;
    }
    const cleanActor = String(actor || '').trim();
    if (!cleanActor) {
      setVerdictError('Enter your RTL actor name before recording a verdict.');
      return;
    }
    setVerdictError('');
    setVerdictBusy(true);
    try {
      const res = await store.recordWorkflowVerdict({
        bug_id: activeBug.id,
        kind: verdictKind,
        actor: cleanActor,
        claim: JSON.parse(editableClaim),
        ...claimSource,
        summary: String(verdictSummary || '').trim() || `RTL verdict (${verdictKind}) by ${cleanActor}.`,
      });
      setVerdictSaved(res);
      store.queryWorkflowView('report');
    } catch (err) {
      setVerdictError(String(err?.message || err));
    } finally {
      setVerdictBusy(false);
    }
  };

  const handleBack = () => {
    if (stepIdx <= 0) onBackRoles?.();
    else onSetStep(RTL_STEPS[stepIdx - 1].id);
  };

  const cfMatchesCurrent = Boolean(cfReceipt && f && cfReceipt.obs_id === f.id);

  const renderPrimaryAction = () => {
    if (step === 'inbox') {
      return (
        <button
          type="button"
          id="rtl-open-trace"
          className="btn sm primary"
          disabled={!activeBug && !fails.length}
          onClick={handleOpenBugInTrace}
        >
          <span>{activeBug ? `Open ${activeBug.id} in Trace` : 'Open Earliest Failure in Trace'}</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      );
    }
    if (step === 'trace') {
      return (
        <button type="button" id="rtl-step-primary" className="btn sm primary" onClick={() => onSetStep('prove')}>
          <span>Next: Prove-it Check</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      );
    }
    if (step === 'prove') {
      return (
        <button type="button" id="rtl-step-primary" className="btn sm primary" onClick={() => onSetStep('verdict')}>
          <span>Next: Record Verdict</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      );
    }
    return (
      <button
        type="button"
        id="rtl-submit-verdict"
        className="btn sm primary"
        disabled={verdictBusy || claimBusy || !editableClaim || !activeBug?.id || !agent?.local}
        onClick={handleSubmitVerdict}
      >
        <span>{verdictBusy ? 'Saving Verdict…' : 'Record RTL Verdict'}</span>
        <ArrowRight size={14} aria-hidden="true" />
      </button>
    );
  };

  const bugCounterfactuals = (workflowState?.counterfactuals || []).filter(c => !activeBug || c.bug_id === activeBug.id);

  return (
    <div id="rtl-desk" className="desk-shell" data-desk="rtl" data-step={step} tabIndex={-1}>
      <div className="desk-stepper" role="region" aria-label="RTL workflow progress">
        <div className="desk-stepper-role">
          <span className="desk-pill rtl">RTL Desk</span>
          <span className="desk-stepper-title">Step {activeStep.num} of {RTL_STEPS.length} · {activeStep.label}</span>
        </div>
        <ol className="stepper-track" aria-label="RTL steps">
          {RTL_STEPS.map((s, idx) => (
            <li
              key={s.id}
              className={`stepper-node${idx === stepIdx ? ' is-current' : idx < stepIdx ? ' is-done' : ''}`}
              aria-current={idx === stepIdx ? 'step' : undefined}
            >
              <span className="stepper-num">{s.num}</span>
              <span className="stepper-lbl">{s.label}</span>
            </li>
          ))}
        </ol>
      </div>

      <div className={`desk-body${step === 'trace' ? ' is-trace' : ''}`}>
        {/* STEP 1: RTL BUG INBOX (RENDERED FROM Q.workflowInbox!) */}
        {step === 'inbox' && (
          <section className="desk-panel" aria-labelledby="rtl-inbox-heading" id="rtl-inbox-panel">
            <div className="desk-panel-head">
              <div>
                <h1 id="rtl-inbox-heading" className="desk-h1">RTL Bug Inbox</h1>
                <p className="desk-lead">
                  Populated directly from Relate Cypher query <code className="mono">Workflow: RTL Bug Inbox</code>. Select a filed DV bug to open its causal trace directly.
                </p>
              </div>
            </div>

            <div className="desk-control-row">
              {(workflowInboxRows || []).length > 0 && (
                <>
                  <label htmlFor="rtl-bug-select" className="desk-field-label">Filed bug</label>
                  <select
                    id="rtl-bug-select"
                    className="desk-select"
                    value={activeBug?.id || ''}
                    onChange={e => onSelectBugId?.(e.target.value)}
                  >
                    {workflowInboxRows.map(b => (
                      <option key={b.id} value={b.id}>
                        {b.id} [{b.status}] — {b.title} ({fmt(b.obs_count)} checks)
                      </option>
                    ))}
                  </select>
                </>
              )}
              <button
                type="button"
                id="rtl-inbox-refresh"
                className="btn sm"
                disabled={refreshBusy}
                onClick={handleRefreshInbox}
              >
                <RefreshCw size={13} aria-hidden="true" />
                <span>{refreshBusy ? 'Refreshing…' : 'Refresh Inbox'}</span>
              </button>
              {(workflowInboxRows || []).length === 0 && agent?.local && (
                <button
                  type="button"
                  id="rtl-seed-demo"
                  className="btn sm"
                  disabled={seedBusy}
                  onClick={handleSeedDemo}
                >
                  <Sparkles size={13} aria-hidden="true" />
                  <span>{seedBusy ? 'Seeding…' : 'Seed Sample DV Bug'}</span>
                </button>
              )}
            </div>

            {seedError && <div className="desk-notice warn" role="alert">{seedError}</div>}

            {(workflowInboxRows || []).length === 0 ? (
              <div className="desk-notice info" id="rtl-inbox-empty">
                No DV bugs have been filed on {activeCase?.name} yet. {agent?.local ? (
                  <>Switch to the <strong>DV Desk</strong> to triage and file a cluster bug, or click <strong>Seed Sample DV Bug</strong> to populate one for a single-user walkthrough.</>
                ) : (
                  <>Filing and seeding bugs require the local server or Docker; this static site is read-only. Use <strong>Open Earliest Failure in Trace</strong> to follow the causal chain without a bug.</>
                )}
              </div>
            ) : (
              <>
                {activeBug && (
                  <div className="desk-brief-card" id="rtl-inbox-brief">
                    <div className="desk-brief-top">
                      <strong className="mono">{activeBug.id}</strong>
                      <span className={`status-pill ${activeBug.status === 'verified' ? 'pass' : activeBug.status === 'confirmed' ? 'info' : 'fail'}`}>
                        {activeBug.status}
                      </span>
                      <span className="desk-hint">Filed by <code className="mono">{activeBug.actor}</code> ({activeBug.role})</span>
                    </div>
                    <h2 className="desk-h2">{activeBug.title}</h2>
                    {activeBug.question && (
                      <p className="desk-brief-q"><strong>DV Question:</strong> {activeBug.question}</p>
                    )}
                    <div className="desk-meta-strip">
                      <div className="desk-meta-item">
                        <span className="desk-meta-k">Oracle</span>
                        <span>{activeBug.oracle || 'Differential golden RTL'}</span>
                      </div>
                      <div className="desk-meta-item">
                        <span className="desk-meta-k">Sampling Phase</span>
                        <span>{activeBug.sample_phase || 'pre-posedge'}</span>
                      </div>
                      <div className="desk-meta-item">
                        <span className="desk-meta-k">
                          {String(activeBug.replay_command || '').includes('--store') ? 'Reopen Evidence' : 'Replay Command'}
                        </span>
                        <code className="mono">{activeBug.replay_command || '—'}</code>
                      </div>
                      <div className="desk-meta-item">
                        <span className="desk-meta-k">Linked Checks</span>
                        <strong className="mono">{fmt(activeBug.obs_count)} (first @ Edge {activeBug.first_edge ?? '?'})</strong>
                      </div>
                    </div>
                  </div>
                )}

                <div className="desk-table-wrap">
                  <table className="desk-table">
                    <thead>
                      <tr>
                        <th>Bug</th>
                        <th>Status</th>
                        <th>Filed By</th>
                        <th>Checks</th>
                        <th>First Edge</th>
                        <th>Verdicts</th>
                      </tr>
                    </thead>
                    <tbody>
                      {workflowInboxRows.map(b => (
                        <tr key={b.id} className={b.id === activeBug?.id ? 'is-selected' : undefined}>
                          <td className="mono"><strong>{b.id}</strong> · {b.title}</td>
                          <td><span className={`status-pill ${b.status === 'verified' ? 'pass' : b.status === 'confirmed' ? 'info' : 'fail'}`}>{b.status}</span></td>
                          <td className="mono">{b.actor} ({b.role})</td>
                          <td className="mono">{fmt(b.obs_count)}</td>
                          <td className="mono">Edge {b.first_edge ?? '?'}</td>
                          <td className="mono">{(b.verdict_kinds || []).filter(Boolean).join(', ') || 'Pending'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        )}

        {/* STEP 2: CAUSAL TRACE (REUSING diagram.js + cone.js + SYNCED VERILOG SOURCE, ZERO OVERLAP AT 1024x768!) */}
        {step === 'trace' && (
          <section className="rtl-trace-wrap" aria-label="RTL causal trace">
            {activeBug && (
              <div className="rtl-bug-strip" id="rtl-active-bug-brief">
                <span className="mono"><strong>{activeBug.id}</strong></span>
                <span className="status-pill info">{activeBug.status}</span>
                <span className="rtl-bug-q" title={activeBug.question}><strong>DV ({activeBug.actor}):</strong> {activeBug.question || activeBug.title}</span>
                <span className="rtl-bug-meta">Oracle: {activeBug.oracle || 'Golden RTL'} · Phase: {activeBug.sample_phase || 'pre-posedge'}</span>
                {activeBug.replay_command && <code className="mono rtl-bug-replay">{activeBug.replay_command}</code>}
              </div>
            )}

            <div className="desk-control-row compact">
              <label htmlFor="rtl-obs-select" className="desk-field-label">Observation</label>
              <select
                id="rtl-obs-select"
                className="desk-select"
                value={f?.n ?? ''}
                onChange={e => selectObs(Number(e.target.value))}
              >
                {bugObservations.map(o => (
                  <option key={o.n} value={o.n}>
                    {o.id} — got {bare(o.actual)} vs exp {bare(o.expected)}
                  </option>
                ))}
              </select>

              <label htmlFor="rtl-timing-select" className="desk-field-label">Diagram</label>
              <select
                id="rtl-timing-select"
                className="desk-select narrow"
                value={timingMode}
                onChange={e => onSetTimingMode?.(e.target.value)}
              >
                <option value="wave">Causal waveform</option>
                <option value="cone">2-hop cone</option>
              </select>
            </div>

            <div className="rtl-split-grid">
              <div id="rtl-wave-pane" className="rtl-pane">
                {f && (
                  <div id="failure" className="rtl-fail-bar">
                    <strong><code className="mono">{f.out}</code> = <span className="val-bad">{hexv(f.actual)}</span></strong>
                    {' '}at Edge {f.edge} (exp <span className="val-exp">{hexv(f.expected)}</span>) · {formatSamplePhase(f.time_ns)}
                  </div>
                )}
                <div className="rtl-diagram-box">
                  {timingMode === 'wave' ? (
                    <div ref={diagramRef} id="diagram-host" />
                  ) : (
                    <div ref={coneRef} id="cone-host" />
                  )}
                </div>
                {traceEndpoint && (
                  <div className="rtl-origin-strip" id="rtl-origin-summary">
                    <span>
                      <strong>{traceEvidence.verdict.replaceAll('_', ' ')}</strong>{' '}
                      <code className="mono">{traceEndpoint.signal}</code> at Edge {traceEndpoint.edge}
                      {traceEndpoint.line != null && <> · <strong className="mono">L{traceEndpoint.line}</strong></>}
                    </span>
                    <span className="desk-hint">
                      {traceEvidence.referenceMode === 'internal_reference'
                        ? 'Diagnostic mode uses internal reference values and delta.'
                        : 'No internal reference comparison is available for this trace.'}
                    </span>
                    {traceEvidence.note && <span className="desk-hint">{traceEvidence.note}</span>}
                    {traceEvidence.input_ports?.length > 0 && (
                      <span className="desk-hint">Input ports {traceEvidence.input_ports.join(', ')}</span>
                    )}
                    {originDelta && <span className="desk-hint">{originDelta.label}</span>}
                    {traceEvidence.audited_guard_receipt && (
                      <span className="desk-hint">{formatAuditedGuard(traceEvidence.audited_guard_receipt)}</span>
                    )}
                    {traceEvidence.ctrlInputs.map(input => (
                      <span key={`${input.event}:${input.guard}`} className="desk-hint">
                        Control input {input.signal} at E{input.edge}{input.guard != null && ` via L${input.guard}`}
                        {' '}({input.delta || 'no reference'}).
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div id="rtl-source-pane" className="rtl-pane">
                <div className="rtl-pane-head">
                  <span className="mono">project.v</span>
                  {focusEv?.line != null && <span className="mono">Focused: L{focusEv.line}</span>}
                </div>
                <div ref={codeRef} id="code" className="code-scroll">
                  {visibleLines.map(l => (
                    <CompactSourceRow
                      key={l.no}
                      line={l}
                      onTrail={sourceMarks.trail.has(l.no)}
                      isOrigin={sourceMarks.originSet.has(l.no)}
                      isFocus={sourceMarks.focusSet.has(l.no)}
                    />
                  ))}
                </div>
              </div>
            </div>
          </section>
        )}

        {/* STEP 3: PROVE-IT COUNTERFACTUAL CHECK */}
        {step === 'prove' && (
          <section className="desk-panel" aria-labelledby="rtl-prove-heading">
            <div className="desk-panel-head">
              <div>
                <h1 id="rtl-prove-heading" className="desk-h1">Prove-it Counterfactual Check</h1>
                <p className="desk-lead">
                  Review the recorded intervention and controls for this observation.
                </p>
              </div>
            </div>

            {originTarget && (
              <div className="desk-meta-strip">
                <div className="desk-meta-item">
                  <span className="desk-meta-k">Trace Candidate Signal</span>
                  <code className="mono">{originTarget.signal}</code>
                </div>
                <div className="desk-meta-item">
                  <span className="desk-meta-k">Source Site</span>
                  <code className="mono">{originTarget.line != null ? `project.v:L${originTarget.line}` : '—'}</code>
                </div>
                <div className="desk-meta-item">
                  <span className="desk-meta-k">Candidate Write Edge / Time</span>
                  <code className="mono">Edge {originTarget.edge} ({originTarget.time_ns} ns)</code>
                </div>
                <div className="desk-meta-item">
                  <span className="desk-meta-k">Actual vs Reference</span>
                  <code className="mono">{hexv(originTarget.value)} vs {hexv(originTarget.ref_value)}</code>
                </div>
              </div>
            )}

            <div className="desk-inline-actions">
              <button
                type="button"
                id="rtl-load-cf"
                className="btn sm"
                disabled={cfStatus === 'loading'}
                onClick={loadRecordedVerification}
              >
                <FlaskConical size={13} aria-hidden="true" />
                <span>{cfStatus === 'loading' ? 'Checking receipts…' : 'Compare Recorded Icarus Verification'}</span>
              </button>
              {cfStatus === 'none' && (
                <span className="desk-hint">No recorded receipt matches this observation and its evidence.</span>
              )}
              {cfStatus === 'error' && (
                <span className="desk-hint" role="alert">Could not load the archive or validate its citation.</span>
              )}
            </div>

            {cfMatchesCurrent && Array.isArray(cfReceipt?.arms) && (
              <div className="desk-table-wrap">
                <p className="desk-hint">
                  Recorded archive from a prior Icarus run. {cfReceipt.citationSource === 'server'
                    ? 'Citation checked by the local server.'
                    : 'Citation checked locally against the browser WASM graph.'}
                </p>
                <p className="desk-hint">
                  Recovery arm tests {cfReceipt.signal}[{cfReceipt.bit}] at E{cfReceipt.write_edge} ({cfReceipt.write_ns} ns).
                  E{cfReceipt.earlier_write_negative_control_edge ?? cfReceipt.decoy_edge} ({cfReceipt.earlier_write_negative_control_ns ?? cfReceipt.decoy_ns} ns) is the earlier recorded write negative control in this observation slice and had no effect.
                </p>
                <table className="desk-table" aria-label="Recorded Icarus intervention arms">
                  <thead>
                    <tr><th>Intervention Arm</th><th>RTL</th><th>Observed Output</th><th>Verdict</th></tr>
                  </thead>
                  <tbody>
                    {cfReceipt.arms.map(arm => (
                      <tr key={arm.id}>
                        <td>{arm.label.replace('Earlier overwritten write', 'Earlier recorded write negative control')}</td>
                        <td className="mono">{arm.design}</td>
                        <td className="mono">{arm.result}</td>
                        <td><span className={`status-pill ${arm.verdict === 'no_effect' ? 'info' : 'pass'}`}>{arm.verdict}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {cfMatchesCurrent && cfReceipt?.rejected_line != null && (
              <div className="desk-notice ok">
                <strong>Structural pin driver:</strong> L{cfReceipt.verified_line} ({cfReceipt.verified_signal}). L{cfReceipt.rejected_line} ({cfReceipt.rejected_signal}) matched the internal reference.
              </div>
            )}

            {bugCounterfactuals.length > 0 && (
              <div className="desk-table-wrap">
                <table className="desk-table">
                  <thead>
                    <tr><th>Counterfactual</th><th>Signal / Edge</th><th>Target Recovered</th><th>Control Recovered</th><th>Status</th></tr>
                  </thead>
                  <tbody>
                    {bugCounterfactuals.map(c => (
                      <tr key={c.id}>
                        <td className="mono">{c.id}</td>
                        <td className="mono">{c.signal} @ E{c.edge} (L{c.line})</td>
                        <td>{c.target_recovered ? 'Yes' : 'No'}</td>
                        <td>{c.control_recovered ? 'Yes' : 'No (control)'}</td>
                        <td><span className="status-pill info">{c.status}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {/* STEP 4: RECORD RTL VERDICT & LIVE UPSTREAM REPORT */}
        {step === 'verdict' && (
          <section className="desk-panel" aria-labelledby="rtl-verdict-heading">
            <div className="desk-panel-head">
              <div>
                <h1 id="rtl-verdict-heading" className="desk-h1">Record RTL Verdict</h1>
                <p className="desk-lead">
                  Writes a <code className="mono">(:Verdict)-[:ON]-&gt;(:Bug)</code> node with your real RTL actor and role into the workspace Relate graph so DV sees it immediately.
                </p>
              </div>
            </div>

            {verdictSaved && (
              <div className="desk-notice ok" id="rtl-verdict-saved" role="status">
                <CheckCircle2 size={15} aria-hidden="true" />
                <span>
                  Recorded <strong>{verdictSaved.verdict?.id}</strong> ({verdictSaved.verdict?.kind}) by{' '}
                  <code className="mono">{verdictSaved.verdict?.actor}</code> ({verdictSaved.verdict?.role}) — Bug status is now{' '}
                  <strong>{verdictSaved.bug_status}</strong>.
                </span>
              </div>
            )}

            <div className="desk-form-grid">
              <div className="desk-form-row">
                <div className="desk-field">
                  <label htmlFor="rtl-actor-input" className="desk-field-label">RTL Actor (recorded on Verdict node)</label>
                  <input
                    id="rtl-actor-input"
                    type="text"
                    className="desk-input"
                    value={actor}
                    onChange={e => onSetActor(e.target.value)}
                    placeholder="rtl_designer"
                  />
                </div>
                <div className="desk-field">
                  <label htmlFor="rtl-verdict-kind" className="desk-field-label">Verdict classification</label>
                  <select
                    id="rtl-verdict-kind"
                    className="desk-select"
                    value={verdictKind}
                    onChange={e => setVerdictKind(e.target.value)}
                  >
                    {VERDICT_OPTIONS.map(opt => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="desk-field">
                <label htmlFor="rtl-verdict-summary" className="desk-field-label">Verdict hypothesis</label>
                <textarea
                  id="rtl-verdict-summary"
                  className="desk-textarea"
                  rows={2}
                  value={verdictSummary}
                  onChange={e => setVerdictSummary(e.target.value)}
                  placeholder="Describe your explanation and proposed next step…"
                />
              </div>
            </div>

            {agent?.on && (
              <form className="desk-inline-actions" onSubmit={askForClaim}>
                <input className="desk-input" aria-label="Ask for a model citation"
                  value={modelQuestion} onChange={e => setModelQuestion(e.target.value)} />
                <button className="btn sm" disabled={agent.busy || !modelQuestion.trim()}>Ask for citation</button>
              </form>
            )}
            {modelResult && <p><strong>Diagnostic hypothesis</strong> {modelResult.answer}</p>}
            <ModelClaim proposal={modelResult?.proposedClaim} validation={modelResult?.claimValidation}
              hypothesis={modelResult?.answer} onLoad={loadModelClaim} />
            {!agent?.local && (
              <p className="desk-hint">Checking a workflow citation and recording a verdict require the local server.</p>
            )}
            <div className="desk-field">
              <label htmlFor="rtl-claim" className="desk-field-label">Structured evidence citation · {claimSource.input_source}</label>
              <textarea
                id="rtl-claim"
                className="desk-textarea mono"
                rows={11}
                value={editableClaim}
                onChange={e => { setClaimText(e.target.value); setClaimSource({ input_source: 'manual_input' }); setClaimResult(null); }}
              />
            </div>
            <div className="desk-inline-actions">
              <button type="button" className="btn sm" onClick={handleCheckClaim}
                disabled={!agent?.local || !editableClaim || claimBusy || verdictBusy}>
                {claimBusy ? 'Checking citation…' : 'Check citation'}
              </button>
              {activeCase?.id === 'picorv32-m06' && (
                <button type="button" className="btn sm" disabled={!revisionSha || !archivedRunId || claimBusy}
                  onClick={() => {
                    setClaimText(JSON.stringify(valueClaim('p03_branches:mem_addr:122', 1, '0x00000014'), null, 2));
                    setClaimSource({ input_source: 'manual_negative_control' });
                    setClaimResult(null);
                  }}>
                  Manual edited negative control (0x00000014)
                </button>
              )}
            </div>
            {claimResult && <pre role="status" className="desk-notice">{JSON.stringify(claimResult, null, 2)}</pre>}

            {verdictError && <div className="desk-notice warn" role="alert">{verdictError}</div>}

            {workflowState?.verdicts?.filter(v => v.bug_id === activeBug?.id && v.claim_receipt).map(v => (
              <details key={v.id}>
                <summary>{v.id} validated citation</summary>
                <pre>{JSON.stringify(JSON.parse(v.claim_receipt), null, 2)}</pre>
              </details>
            ))}

            <div className="desk-table-wrap" id="rtl-upstream-report">
              <table className="desk-table">
                <thead>
                  <tr>
                    <th>Bug</th>
                    <th>Status</th>
                    <th>Filed By</th>
                    <th>Verdicts (Actor / Role)</th>
                    <th>Revision</th>
                  </tr>
                </thead>
                <tbody>
                  {(workflowReportRows || []).map(r => (
                    <tr key={r.bug_id}>
                      <td className="mono"><strong>{r.bug_id}</strong> · {r.title}</td>
                      <td><span className={`status-pill ${r.status === 'verified' ? 'pass' : r.status === 'confirmed' ? 'info' : 'fail'}`}>{r.status}</span></td>
                      <td className="mono">{r.filed_by} ({r.filed_role})</td>
                      <td className="mono">
                        {(r.verdict_kinds || []).filter(Boolean).length
                          ? `${(r.verdict_kinds || []).filter(Boolean).join(', ')} (${(r.verdict_actors || []).filter(Boolean).join(', ')} / ${(r.verdict_roles || []).filter(Boolean).join(', ')})`
                          : 'Pending'}
                      </td>
                      <td className="mono">{String(r.rtl_sha || '').slice(0, 12)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </div>

      <footer className="desk-footer">
        <button type="button" id="rtl-step-back" className="btn sm" onClick={handleBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          <span>{stepIdx <= 0 ? 'Role Choice' : `Back: ${RTL_STEPS[stepIdx - 1].label}`}</span>
        </button>
        <div className="desk-footer-meta">
          <span>{activeBug ? `Active: ${activeBug.id} (${activeBug.status})` : 'No bug selected'}</span>
        </div>
        {renderPrimaryAction()}
      </footer>
    </div>
  );
}
