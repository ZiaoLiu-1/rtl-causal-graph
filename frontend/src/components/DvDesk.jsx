import { DeskStepHelp } from './DeskStepHelp.jsx';
import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowLeft, ArrowRight, CheckCircle2, Play, RefreshCw } from 'lucide-react';
import { bare, fmt, hexv, plural } from '../engine/runtime.js';

export const DV_STEPS = [
  { id: 'run', num: 1, label: 'Run & Revision' },
  { id: 'triage', num: 2, label: 'Triage Clusters' },
  { id: 'probe', num: 3, label: 'Targeted Probe' },
  { id: 'file', num: 4, label: 'File Bug' },
  { id: 'board', num: 5, label: 'Board & Report' },
];

const DEFAULT_PROBE_ASM = `addi x1, x0, 1
addi x2, x0, 2
blt  x1, x2, 8
addi x3, x0, 1
ebreak`;

function DuplicateMatches({ matches }) {
  return <>
    <strong>Possible duplicates from read-only Relate graph queries:</strong>{' '}
    {matches.map(d => {
      const reasons = [];
      if (d.match_kinds?.includes('same_observations')) {
        reasons.push(`cites ${fmt(d.overlap_count)} of the same observations`);
      }
      if (d.match_kinds?.includes('shared_upstream_site')) {
        reasons.push('shares a divergent upstream write site');
      }
      return `${d.bug_id} [${d.status}] "${d.title}" — ${reasons.join('; ')}.`;
    }).join(' ')}
  </>;
}

export function DvDesk({
  store,
  step,
  onSetStep,
  boardView = 'board',
  onSetBoardView,
  selectedClusterId,
  onSelectClusterId,
  actor,
  onSetActor,
  onBackRoles,
  onSwitchDesk,
}) {
  const {
    activeCase, meta, dvClusters, dvSuiteRows, dvFailingObsRows,
    workflowRevisionRows, workflowBoardRows, workflowReportRows,
    workflowState, agent,
  } = store;

  // Step 3 probe state (local inputs)
  const [probeName, setProbeName] = useState('dv_blt_probe');
  const [probeAsm, setProbeAsm] = useState(DEFAULT_PROBE_ASM);
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeError, setProbeError] = useState('');
  const [probeResult, setProbeResult] = useState(null);

  // Step 4 bug filing state
  const [bugTitle, setBugTitle] = useState('');
  const [bugQuestion, setBugQuestion] = useState('');
  const [duplicates, setDuplicates] = useState([]);
  const [filingBusy, setFilingBusy] = useState(false);
  const [filingError, setFilingError] = useState('');
  const [filedNotice, setFiledNotice] = useState(null);

  // Step 5 board/report refresh busy state
  const [refreshBusy, setRefreshBusy] = useState(false);

  const stepIdx = Math.max(0, DV_STEPS.findIndex(s => s.id === step));
  const activeStep = DV_STEPS[stepIdx] || DV_STEPS[0];
  const verifyRunsByBug = useMemo(
    () => new Map((workflowBoardRows || []).map(row => [row.id, row.verify_runs])),
    [workflowBoardRows],
  );

  const activeCluster = useMemo(() => {
    if (!dvClusters?.length) return null;
    return dvClusters.find(c => c.cluster_id === selectedClusterId) || dvClusters[0];
  }, [dvClusters, selectedClusterId]);

  useEffect(() => {
    if (activeCluster && activeCluster.cluster_id !== selectedClusterId) {
      onSelectClusterId?.(activeCluster.cluster_id);
    }
  }, [activeCluster, selectedClusterId, onSelectClusterId]);

  // Pre-fill DV-only title & question when cluster changes (strictly zero RTL lines or internal signals!)
  useEffect(() => {
    if (!activeCluster) return;
    const pinStr = (activeCluster.pins || []).slice(0, 3).join(', ') || 'output pin';
    const progStr = (activeCluster.programs || []).slice(0, 2).join(', ') || 'regression';
    setBugTitle(`Output mismatch on ${pinStr} (${activeCluster.fail_count} checks in ${progStr})`);
    setBugQuestion(
      `Why does ${activeCluster.sample_out || pinStr} diverge from the golden reference starting at Edge ${activeCluster.first_edge} during ${progStr}?`
    );
  }, [activeCluster?.cluster_id, activeCase?.id]);

  // Run Relate graph duplicate check whenever entering Step 4 (File Bug)
  useEffect(() => {
    if (step !== 'file' || !activeCluster?.obs_ids?.length) return;
    const controller = new AbortController();
    store.checkDuplicateBugs(activeCluster.obs_ids, controller.signal).then(dups => {
      if (!controller.signal.aborted) setDuplicates(dups || []);
    });
    return () => controller.abort();
  }, [step, activeCluster?.cluster_id, store.workflowRevision]);

  // Run named Cypher query on Step 5 and poll live server workspace every 3s so RTL verdicts arrive automatically (E2.4, E3.2)
  useEffect(() => {
    if (step !== 'board') return;
    store.queryWorkflowView(boardView === 'report' ? 'report' : 'board');
    if (!agent?.local) return;
    const timer = setInterval(() => {
      store.refreshWorkflowState({ silent: true });
    }, 3000);
    return () => clearInterval(timer);
  }, [step, boardView, agent?.local]);

  // Ensure Step 1 & Step 2 log their named DV Cypher queries on entry
  useEffect(() => {
    if (!store.ready) return;
    if (step === 'run') {
      store.queryWorkflowView('revision');
      store.queryWorkflowView('dv_suite');
    } else if (step === 'triage') {
      store.queryWorkflowView('dv_fails');
    }
  }, [step, store.ready, activeCase?.id]);

  const clusterObservations = useMemo(() => {
    if (!activeCluster?.obs_ids?.length) return (dvFailingObsRows || []).slice(0, 20);
    const set = new Set(activeCluster.obs_ids);
    return (dvFailingObsRows || []).filter(r => set.has(r.id)).slice(0, 20);
  }, [activeCluster, dvFailingObsRows]);

  const dutRev = workflowRevisionRows?.[0] || workflowState?.default_revision || null;
  const dutMeta = workflowState?.default_revision || {};
  const failPrograms = (dvSuiteRows || []).filter(r => Number(r.mismatches) > 0).length;
  const totalPrograms = (dvSuiteRows || []).length;
  const totalMismatches = (dvSuiteRows || []).reduce((acc, r) => acc + Number(r.mismatches || 0), 0);
  const totalChecks = (dvSuiteRows || []).reduce((acc, r) => acc + Number(r.checks || 0), 0);

  const handleRunProbe = async () => {
    setProbeError('');
    setProbeResult(null);
    const clean = String(probeName || '').trim();
    if (!clean) { setProbeError('Enter a probe name.'); return; }
    setProbeBusy(true);
    try {
      const res = await store.runGeneratedTestcase({
        name: clean,
        desc: `DV targeted probe (${actor || 'dv_engineer'})`,
        asm: probeAsm,
      });
      setProbeResult(res);
      await store.refreshWorkflowState({ force: true });
    } catch (err) {
      setProbeError(String(err?.message || err));
    } finally {
      setProbeBusy(false);
    }
  };

  const handleFileBug = async () => {
    if (!activeCluster?.obs_ids?.length) {
      setFilingError('No failing cluster observations available to file.');
      return;
    }
    const cleanActor = String(actor || '').trim();
    if (!cleanActor) {
      setFilingError('Enter your DV actor name before filing.');
      return;
    }
    setFilingError('');
    setFilingBusy(true);
    try {
      const res = await store.fileWorkflowBug({
        title: String(bugTitle || '').trim() || `Mismatch in ${activeCluster.label}`,
        obs_ids: activeCluster.obs_ids,
        cluster_id: activeCluster.cluster_id,
        cluster_label: activeCluster.label,
        question: String(bugQuestion || '').trim(),
        hypothesis: `Clustered ${activeCluster.fail_count} failing checks under ${activeCluster.label}.`,
        oracle: activeCluster.oracle || dutMeta.oracle || activeCase?.oracle || 'Differential golden RTL (open-loop Yosys pin replay for archived programs)',
        sample_phase: activeCluster.sample_phase || dutMeta.sample_phase || activeCase?.sample_phase || 'pre-posedge',
        replay_command: activeCluster.replay_command || dutMeta.replay_command || '',
        actor: cleanActor,
        role: 'DV',
      });
      setFiledNotice({
        bugId: res.bug?.id,
        obsCount: res.bug?.obs_ids?.length || activeCluster.obs_ids.length,
        duplicates: res.possible_duplicates || [],
      });
      onSetBoardView?.('board');
      onSetStep('board');
    } catch (err) {
      setFilingError(String(err?.message || err));
    } finally {
      setFilingBusy(false);
    }
  };

  const handleRefreshBoard = async () => {
    setRefreshBusy(true);
    try {
      await store.refreshWorkflowState({ force: true });
      store.queryWorkflowView(boardView === 'report' ? 'report' : 'board');
    } finally {
      setRefreshBusy(false);
    }
  };

  const handleBack = () => {
    if (stepIdx <= 0) onBackRoles?.();
    else onSetStep(DV_STEPS[stepIdx - 1].id);
  };

  const renderPrimaryAction = () => {
    if (step === 'run') {
      return (
        <button type="button" id="dv-step-primary" className="btn sm primary" onClick={() => onSetStep('triage')}>
          <span>Next: Triage Clusters</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      );
    }
    if (step === 'triage') {
      return (
        <button type="button" id="dv-step-primary" className="btn sm primary" onClick={() => onSetStep('probe')}>
          <span>Next: Targeted Probe</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      );
    }
    if (step === 'probe') {
      return (
        <button type="button" id="dv-step-primary" className="btn sm primary" onClick={() => onSetStep('file')}>
          <span>Next: File Bug</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      );
    }
    if (step === 'file') {
      return (
        <button
          type="button"
          id="dv-file-bug-submit"
          className="btn sm primary"
          disabled={filingBusy || !activeCluster?.obs_ids?.length || !agent?.local}
          onClick={handleFileBug}
        >
          <span>{filingBusy ? 'Filing to Relate…' : 'File Bug to RTL Inbox'}</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      );
    }
    return (
      <button type="button" id="dv-step-primary" className="btn sm primary" onClick={() => onSetStep('triage')}>
        <span>File Another Bug</span>
        <ArrowRight size={14} aria-hidden="true" />
      </button>
    );
  };

  return (
    <div id="dv-desk" className="desk-shell" data-desk="dv" data-step={step} tabIndex={-1}>
      {/* Non-interactive step progress indicator (keeps control budget <= 12 per E1.2) */}
      <div className="desk-stepper" role="region" aria-label="DV workflow progress">
        <div className="desk-stepper-role">
          <span className="desk-pill dv">DV Desk</span>
          <span className="desk-stepper-title">Step {activeStep.num} of {DV_STEPS.length} · {activeStep.label}</span>
          <DeskStepHelp key={step} step={step} label={activeStep.label} local={Boolean(agent?.local)} />
        </div>
        <ol className="stepper-track" aria-label="DV steps">
          {DV_STEPS.map((s, idx) => (
            <li
              key={s.id}
              title={s.label}
              className={`stepper-node${idx === stepIdx ? ' is-current' : idx < stepIdx ? ' is-done' : ''}`}
              aria-current={idx === stepIdx ? 'step' : undefined}
            >
              <span className="stepper-num">{s.num}</span>
              <span className="stepper-lbl">{s.label}</span>
            </li>
          ))}
        </ol>
      </div>

      <div className="desk-body" key={step}>
        {/* STEP 1: RUN & REVISION INTAKE */}
        {step === 'run' && (
          <section className="desk-panel" aria-labelledby="dv-run-heading">
            <div className="desk-panel-head">
              <div>
                <h1 id="dv-run-heading" className="desk-h1">
                  {failPrograms} of {totalPrograms} programs failed · {fmt(totalMismatches)} of {fmt(totalChecks)} recorded checks mismatched
                </h1>
                <p className="desk-lead">{activeCase?.tagline || 'Output pin regression triage against the golden reference.'}</p>
              </div>
            </div>

            <div className="desk-meta-strip">
              <div className="desk-meta-item">
                <span className="desk-meta-k">DUT Revision</span>
                <code className="mono">{dutRev?.id || 'rev-unavailable'}</code>
              </div>
              <div className="desk-meta-item">
                <span className="desk-meta-k">RTL SHA-256</span>
                <code className="mono">{dutRev?.rtl_sha ? String(dutRev.rtl_sha).slice(0, 16) : 'Unavailable (custom store)'}</code>
              </div>
              <div className="desk-meta-item">
                <span className="desk-meta-k">Oracle</span>
                <span>{dutMeta.oracle || 'Differential golden reference'}</span>
              </div>
              <div className="desk-meta-item">
                <span className="desk-meta-k">Linked Runs</span>
                <span>{fmt(dutRev?.run_count ?? 1)}</span>
              </div>
            </div>

            <div className="desk-table-wrap">
              <table className="desk-table">
                <thead>
                  <tr>
                    <th>Program</th>
                    <th>Status</th>
                    <th>Checks</th>
                    <th>Mismatches</th>
                    <th>First Failing Edge</th>
                  </tr>
                </thead>
                <tbody>
                  {(dvSuiteRows || []).map(row => {
                    const failsN = Number(row.mismatches || 0);
                    return (
                      <tr key={row.program}>
                        <td className="mono">{row.program}</td>
                        <td>
                          <span className={`status-pill ${failsN > 0 ? 'fail' : 'pass'}`}>
                            {failsN > 0 ? 'FAIL' : 'PASS'}
                          </span>
                        </td>
                        <td className="mono">{fmt(row.checks)}</td>
                        <td className="mono">{fmt(failsN)}</td>
                        <td className="mono">{row.first_edge != null ? `Edge ${row.first_edge}` : '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* STEP 2: TRIAGE CLUSTERS (ZERO RTL INTERNALS!) */}
        {step === 'triage' && (
          <section className="desk-panel" aria-labelledby="dv-triage-heading">
            <div className="desk-panel-head">
              <div>
                <h1 id="dv-triage-heading" className="desk-h1">Output Failure Clusters</h1>
                <p className="desk-lead">
                  Relate groups failing pin checks that share an upstream cause site without exposing internal RTL implementation details.
                </p>
              </div>
            </div>

            <div className="desk-control-row">
              <label htmlFor="dv-cluster-select" className="desk-field-label">Select failure cluster</label>
              <select
                id="dv-cluster-select"
                className="desk-select"
                value={activeCluster?.cluster_id || ''}
                onChange={e => onSelectClusterId?.(e.target.value)}
              >
                {(dvClusters || []).map(cl => (
                  <option key={cl.cluster_id} value={cl.cluster_id}>
                    {cl.label} — {fmt(cl.fail_count)} failing checks ({(cl.programs || []).join(', ')})
                  </option>
                ))}
              </select>
            </div>

            {activeCluster && (
              <div className="desk-meta-strip">
                <div className="desk-meta-item">
                  <span className="desk-meta-k">Cluster ID</span>
                  <strong className="mono">{activeCluster.cluster_id}</strong>
                </div>
                <div className="desk-meta-item">
                  <span className="desk-meta-k">Cause Group</span>
                  <span>{activeCluster.label}</span>
                </div>
                <div className="desk-meta-item">
                  <span className="desk-meta-k">Affected Pins</span>
                  <code className="mono">{(activeCluster.pins || []).join(', ')}</code>
                </div>
                <div className="desk-meta-item">
                  <span className="desk-meta-k">Earliest Mismatch</span>
                  <code className="mono">Edge {activeCluster.first_edge}</code>
                </div>
              </div>
            )}

            <div className="desk-table-wrap">
              <table className="desk-table">
                <thead>
                  <tr>
                    <th>Observation ID</th>
                    <th>Program</th>
                    <th>Output Pin</th>
                    <th>Edge</th>
                    <th>Actual</th>
                    <th>Expected</th>
                  </tr>
                </thead>
                <tbody>
                  {clusterObservations.map(obs => (
                    <tr key={obs.id}>
                      <td className="mono">{obs.id}</td>
                      <td className="mono">{obs.program}</td>
                      <td className="mono">{obs.output_pin}</td>
                      <td className="mono">{obs.edge}</td>
                      <td className="mono val-bad">{bare(obs.actual)}</td>
                      <td className="mono val-exp">{bare(obs.expected)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* STEP 3: TARGETED RV32I PROBE */}
        {step === 'probe' && (
          <section className="desk-panel" aria-labelledby="dv-probe-heading">
            <div className="desk-panel-head">
              <div>
                <h1 id="dv-probe-heading" className="desk-h1">Optional Targeted RV32I Probe</h1>
                <p className="desk-lead">
                  Simulate a short RV32I instruction sequence against the DUT and golden reference to isolate the failing branch or pin behavior, or proceed directly to filing the cluster bug.
                </p>
              </div>
            </div>

            <div className="desk-notice info" id="dv-probe-limits">
              <strong>Probe limits:</strong> max 110 clock cycles, 1 KB program image, RV32I subset (ADDI, ADD, SUB, AND, OR, XOR, LW, SW, BEQ, BNE, BLT, BGE, JAL, EBREAK).
            </div>

            <div className="desk-form-grid">
              <div className="desk-field">
                <label htmlFor="dv-probe-name" className="desk-field-label">Probe name</label>
                <input
                  id="dv-probe-name"
                  type="text"
                  className="desk-input"
                  value={probeName}
                  onChange={e => setProbeName(e.target.value)}
                  placeholder="dv_blt_probe"
                />
              </div>
              <div className="desk-field">
                <label htmlFor="dv-probe-asm" className="desk-field-label">RV32I assembly</label>
                <textarea
                  id="dv-probe-asm"
                  className="desk-textarea mono"
                  rows={4}
                  value={probeAsm}
                  onChange={e => setProbeAsm(e.target.value)}
                />
              </div>
              <div className="desk-inline-actions">
                <button
                  type="button"
                  id="dv-probe-run"
                  className="btn sm"
                  disabled={probeBusy || !agent?.runner}
                  onClick={handleRunProbe}
                >
                  <Play size={13} aria-hidden="true" />
                  <span>{probeBusy ? 'Simulating…' : 'Simulate Probe'}</span>
                </button>
                {!agent?.runner && (
                  <span className="desk-hint">Live probe simulation requires the local server with Icarus Verilog and Yosys.</span>
                )}
              </div>
            </div>

            {probeError && <div className="desk-notice warn" role="alert">{probeError}</div>}
            {probeResult && (
              <div className="desk-notice ok" id="dv-probe-result" role="status">
                <strong>Probe {probeResult.test || probeName} finished:</strong>{' '}
                {fmt(probeResult.fail_obs ?? 0)} mismatches out of {fmt(probeResult.total_obs ?? 0)} output pin checks
                {probeResult.first_fail ? ` (earliest mismatch: ${probeResult.first_fail.out} at Edge ${probeResult.first_fail.edge}, actual ${hexv(probeResult.first_fail.actual)} vs expected ${hexv(probeResult.first_fail.expected)}).` : ' (all checks matched).'}
              </div>
            )}
          </section>
        )}

        {/* STEP 4: FILE CLUSTER BUG WITH CYPHER DUPLICATE CHECK */}
        {step === 'file' && (
          <section className="desk-panel" aria-labelledby="dv-file-heading">
            <div className="desk-panel-head">
              <div>
                <h1 id="dv-file-heading" className="desk-h1">File Bug to RTL Inbox</h1>
                <p className="desk-lead">
                  Links all {fmt(activeCluster?.fail_count || 0)} failing observations in {activeCluster?.label || 'the selected cluster'} directly inside Relate so the RTL owner opens directly on this evidence.
                </p>
              </div>
            </div>

            {duplicates.length > 0 && (
              <div className="desk-notice warn" id="dv-duplicate-warning" role="alert">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>
                  <DuplicateMatches matches={duplicates} />{' '}
                  You can still file a separate bug if this represents a distinct failure symptom.
                </span>
              </div>
            )}

            <div className="desk-meta-strip">
              <div className="desk-meta-item">
                <span className="desk-meta-k">Cluster</span>
                <span>{activeCluster?.label || 'None'}</span>
              </div>
              <div className="desk-meta-item">
                <span className="desk-meta-k">Evidenced Checks</span>
                <strong className="mono">{fmt(activeCluster?.fail_count || 0)} observations</strong>
              </div>
              <div className="desk-meta-item">
                <span className="desk-meta-k">Revision</span>
                <code className="mono">{dutRev?.rtl_sha ? String(dutRev.rtl_sha).slice(0, 12) : 'Unavailable'}</code>
              </div>
            </div>

            <div className="desk-form-grid">
              <div className="desk-form-row">
                <div className="desk-field">
                  <label htmlFor="dv-actor-input" className="desk-field-label">DV Actor (recorded on Bug node)</label>
                  <input
                    id="dv-actor-input"
                    type="text"
                    className="desk-input"
                    value={actor}
                    onChange={e => onSetActor(e.target.value)}
                    placeholder="dv_engineer"
                  />
                </div>
                <div className="desk-field">
                  <label htmlFor="dv-bug-title" className="desk-field-label">Bug title</label>
                  <input
                    id="dv-bug-title"
                    type="text"
                    className="desk-input"
                    value={bugTitle}
                    onChange={e => setBugTitle(e.target.value)}
                  />
                </div>
              </div>
              <div className="desk-field">
                <label htmlFor="dv-bug-question" className="desk-field-label">Question for RTL owner</label>
                <textarea
                  id="dv-bug-question"
                  className="desk-textarea"
                  rows={2}
                  value={bugQuestion}
                  onChange={e => setBugQuestion(e.target.value)}
                />
              </div>
              {!agent?.local && <p className="desk-hint" id="dv-file-static-hint">Filing a bug writes to the workspace Relate graph and requires the local server or Docker. This static site is read-only.</p>}
            </div>

            {filingError && <div className="desk-notice warn" role="alert">{filingError}</div>}
          </section>
        )}

        {/* STEP 5: CYPHER-DRIVEN STATUS BOARD & UPSTREAM REPORT */}
        {step === 'board' && (
          <section className="desk-panel" aria-labelledby="dv-board-heading">
            <div className="desk-panel-head">
              <div>
                <h1 id="dv-board-heading" className="desk-h1">
                  {boardView === 'report' ? 'Upstream Evidence Report' : 'Bug & Verdict Status Board'}
                </h1>
                <p className="desk-lead">
                  Rendered directly from live Relate Cypher query{' '}
                  <code className="mono">{boardView === 'report' ? 'Workflow: Upstream Evidence Report' : 'Workflow: Bug & Verdict Status Board'}</code>.{' '}RTL explanations and supporting citations are available in the RTL verdict report.
                </p>
              </div>
            </div>

            {filedNotice && (
              <div className="desk-notice ok" id="dv-filed-banner" role="status">
                <CheckCircle2 size={15} aria-hidden="true" />
                <span>
                  Filed <strong>{filedNotice.bugId}</strong> linked to {fmt(filedNotice.obsCount)} cluster observations.
                  {filedNotice.duplicates?.length > 0 && (
                    <>{' '}<DuplicateMatches matches={filedNotice.duplicates} /></>
                  )}
                </span>
              </div>
            )}

            <div className="desk-control-row">
              <label htmlFor="dv-board-mode" className="desk-field-label">Relate view</label>
              <select
                id="dv-board-mode"
                className="desk-select"
                value={boardView}
                onChange={e => {
                  const next = e.target.value;
                  onSetBoardView?.(next);
                  store.queryWorkflowView(next === 'report' ? 'report' : 'board');
                }}
              >
                <option value="board">Status Board (Workflow: Bug &amp; Verdict Status Board)</option>
                <option value="report">Upstream Report (Workflow: Upstream Evidence Report)</option>
              </select>
              <button
                type="button"
                id="dv-board-refresh"
                className="btn sm"
                disabled={refreshBusy}
                onClick={handleRefreshBoard}
              >
                <RefreshCw size={13} aria-hidden="true" />
                <span>{refreshBusy ? 'Refreshing…' : 'Refresh'}</span>
              </button>
            </div>

            {boardView === 'board' ? (
              <div className="desk-table-wrap" id="workflow-status-board">
                {(workflowBoardRows || []).length === 0 ? (
                  <p className="desk-empty">
                    No bugs filed yet on {activeCase?.name}. {agent?.local
                      ? 'Complete Step 4 to file a cluster bug into Relate.'
                      : 'Filing bugs requires the local server or Docker; this static site is read-only.'}
                  </p>
                ) : (
                  <table className="desk-table">
                    <thead>
                      <tr>
                        <th>Bug</th>
                        <th>Status</th>
                        <th>Filed By</th>
                        <th>Checks</th>
                        <th>RTL Verdict</th>
                      </tr>
                    </thead>
                    <tbody>
                      {workflowBoardRows.map(row => {
                        const verdicts = (row.verdicts || []).filter(Boolean);
                        const vActors = (row.verdict_actors || []).filter(Boolean);
                        const vRoles = (row.verdict_roles || []).filter(Boolean);
                        return (
                          <tr key={row.id} data-bug-id={row.id}>
                            <td className="mono">
                              <strong>{row.id}</strong>
                              <div className="desk-cell-sub">{row.title}</div>
                            </td>
                            <td>
                              <span className={`status-pill ${row.status === 'verified' ? 'pass' : row.status === 'confirmed' ? 'info' : 'fail'}`}>
                                {row.status}
                              </span>
                            </td>
                            <td className="mono">{row.filed_by} ({row.filed_role})</td>
                            <td className="mono">{fmt(row.obs_count)}</td>
                            <td className="mono">
                              {verdicts.length ? `${verdicts.join(', ')} by ${vActors.join(', ')} (${vRoles.join(', ')})` : 'Pending RTL'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            ) : (
              <div className="desk-table-wrap" id="workflow-upstream-report">
                {(workflowReportRows || []).length === 0 ? (
                  <p className="desk-empty">No workflow report entries recorded yet on {activeCase?.name}.</p>
                ) : (
                  <table className="desk-table">
                    <thead>
                      <tr>
                        <th>Bug &amp; Revision</th>
                        <th>Status</th>
                        <th>Actor / Role</th>
                        <th>Oracle &amp; Sampling Phase</th>
                        <th>Evidenced Checks</th>
                        <th>Verdicts &amp; Verify Runs</th>
                      </tr>
                    </thead>
                    <tbody>
                      {workflowReportRows.map(row => {
                        const vKinds = (row.verdict_kinds || []).filter(Boolean);
                        const vActors = (row.verdict_actors || []).filter(Boolean);
                        const vRoles = (row.verdict_roles || []).filter(Boolean);
                        const verifyRuns = verifyRunsByBug.get(row.bug_id);
                        return (
                          <tr key={row.bug_id} data-bug-id={row.bug_id}>
                            <td className="mono">
                              <strong>{row.bug_id}</strong>
                              <div className="desk-cell-sub">{String(row.rtl_sha || '').slice(0, 12)}</div>
                            </td>
                            <td><span className="status-pill info">{row.status}</span></td>
                            <td className="mono">{row.filed_by} ({row.filed_role})</td>
                            <td>
                              <div>{row.oracle || 'Golden reference'}</div>
                              {row.sample_phase && <span className="desk-cell-sub">{row.sample_phase}</span>}
                            </td>
                            <td className="mono">{fmt(row.evidenced_obs)} ({(row.failing_pins || []).filter(Boolean).join(', ')})</td>
                            <td className="mono">
                              {vKinds.length ? `${vKinds.join(', ')} [${vActors.join(', ')}/${vRoles.join(', ')}]` : 'Pending'}
                              {verifyRuns > 0 && ` · ${plural(verifyRuns, 'verification run', 'verification runs')}`}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )}
          </section>
        )}
      </div>

      {/* Stepper Footer: strictly 1 secondary Back button + 1 Primary CTA (E1.2) */}
      <footer className="desk-footer">
        <button type="button" id="dv-step-back" className="btn sm" onClick={handleBack}>
          <ArrowLeft size={14} aria-hidden="true" />
          <span>{stepIdx <= 0 ? 'Role Choice' : `Back: ${DV_STEPS[stepIdx - 1].label}`}</span>
        </button>
        <div className="desk-footer-meta">
          <span>{plural(store.workflowBoardRows?.length || 0, 'bug', 'bugs')} in workspace graph</span>
        </div>
        {renderPrimaryAction()}
      </footer>
    </div>
  );
}
