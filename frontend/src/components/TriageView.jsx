import React, { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Check, ChevronDown, ChevronRight, Copy, FileCode2, FileJson, FlaskConical,
  GitBranch, Plus, Send, ShieldAlert, Terminal, TerminalSquare, X,
} from 'lucide-react';
import {
  copyToClipboard, fmt, formatSamplePhase, hexv, plural, resolveAsset, strip,
} from '../engine/runtime.js';
import { buildOracleMetadata } from '../engine/handoff.js';

const CLI_CARDS = [
  { label: 'One-command Docker (EDA + Relate + self-test)', cmd: 'docker compose up' },
  { label: 'Open a compatible existing .rl store', cmd: 'python3 agent/server.py --store stores/picorv32-m01.rl' },
  { label: 'Read-only Relate stdio MCP server (run inside the checkout)', cmd: 'npx rtl-causal-graph mcp stores/picorv32-m01.rl' },
];

function StimulusInspectModal({ open, onClose, data, loading, error, onForkProbe, canRun }) {
  const [copiedKey, setCopiedKey] = useState(null);
  const dialogRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement;
    const dlg = dialogRef.current;
    requestAnimationFrame(() => {
      const first = dlg?.querySelector('button:not([disabled]), summary, a[href], [tabindex]:not([tabindex="-1"])');
      first?.focus();
    });
    const onKey = e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current?.();
      } else if (e.key === 'Tab' && dlg) {
        const focusables = [...dlg.querySelectorAll('button:not([disabled]), summary, input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')];
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && (document.activeElement === first || !dlg.contains(document.activeElement))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && (document.activeElement === last || !dlg.contains(document.activeElement))) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (prevFocus && typeof prevFocus.focus === 'function') prevFocus.focus();
    };
  }, [open]);

  if (!open) return null;

  const copy = async (text, key) => {
    if (await copyToClipboard(text)) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(prev => (prev === key ? null : prev)), 1500);
    }
  };

  return (
    <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={dialogRef} id="stimulus-dialog" className="tc-modal" role="dialog" aria-modal="true" aria-labelledby="stim-modal-title" tabIndex={-1} style={{ maxWidth: 680 }}>
        <div className="tc-modal-head">
          <div>
            <h2 id="stim-modal-title">
              {data?.kind === 'probe' ? `Generated Probe Stimulus · ${data.name}` : `Archived Stimulus & Replay · ${data?.test || ''}`}
            </h2>
            <p style={{ margin: '4px 0 0', fontSize: 12, color: 'var(--ink-3)' }}>
              {data?.kind === 'probe'
                ? 'Live RV32I probe executed on dedicated testbench examples/picorv32/tb/picorv32_tb.v.'
                : 'Archived mutant tests replay frozen input pins (pins.fst). Forking a new RV32I probe runs a separate testbench and produces different edge numbers.'}
            </p>
          </div>
          <button type="button" className="btn xs" onClick={onClose}><X size={14} /> Close</button>
        </div>

        {loading && <p style={{ fontSize: 12.5, color: 'var(--ink-3)' }}>Loading stimulus provenance…</p>}
        {error && (
          <div className="callout-warn" style={{ fontSize: 12.5 }}>
            {error}
          </div>
        )}

        {data?.kind === 'probe' && (
          <div style={{ display: 'grid', gap: 10 }}>
            <div className="prov-grid">
              <div><span className="prov-k">Run ID</span><code className="mono">{data.runId}</code></div>
              <div><span className="prov-k">Run digest</span><code className="mono">{(data.runDigest || '').slice(0, 16)}…</code></div>
              <div><span className="prov-k">Checks</span><span>{data.summary?.total_obs ?? 0} ({data.summary?.fail_obs ?? 0} mismatched, {data.summary?.pass_obs ?? 0} matched)</span></div>
              <div><span className="prov-k">Qualifications</span><span>Word-level deltas (no internal bit masks); primary-parent edges only</span></div>
            </div>
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                <strong style={{ fontSize: 12 }}>RV32I Assembly</strong>
                <button type="button" className="link-btn" onClick={() => copy(data.asm || '', 'asm')}>
                  {copiedKey === 'asm' ? 'Copied' : 'Copy assembly'}
                </button>
              </div>
              <pre className="origin-code" style={{ maxHeight: 220, overflow: 'auto' }}><code>{data.asm}</code></pre>
            </div>
          </div>
        )}

        {data?.kind === 'archived' && data.info && (
          <div style={{ display: 'grid', gap: 12 }}>
            <div className="prov-grid">
              <div><span className="prov-k">Replay mode</span><span>Frozen input pins (<code>pins.fst</code>)</span></div>
              <div>
                <span className="prov-k">pins.fst</span>
                {data.info.stimulus?.pins_fst_sha256 ? (
                  <code className="mono" title={data.info.stimulus.pins_fst_sha256}>
                    {data.info.stimulus.pins_fst_sha256.slice(0, 16)}… ({fmt(data.info.stimulus.pins_fst_bytes)} B)
                  </code>
                ) : <span>Not bundled</span>}
              </div>
              <div>
                <span className="prov-k">Reference RTL</span>
                <code className="mono" title={data.info.oracle?.reference_rtl_sha256 || ''}>
                  {data.info.oracle?.reference_rtl} ({(data.info.oracle?.reference_rtl_sha256 || '').slice(0, 12)}…)
                </code>
              </div>
              <div>
                <span className="prov-k">DUT RTL</span>
                <code className="mono" title={data.info.oracle?.dut_rtl_sha256 || ''}>
                  {data.info.oracle?.dut_rtl} ({(data.info.oracle?.dut_rtl_sha256 || '').slice(0, 12)}…)
                </code>
              </div>
              <div>
                <span className="prov-k">Config</span>
                <code className="mono">{data.info.oracle?.config_path} ({(data.info.oracle?.config_sha256 || '').slice(0, 12)}…)</code>
              </div>
              <div>
                <span className="prov-k">Sampling phase</span>
                <span>{data.info.oracle?.sample_phase}</span>
              </div>
              {data.info.oracle?.valid_gated?.length > 0 && (
                <div>
                  <span className="prov-k">Gated outputs</span>
                  <code className="mono">{data.info.oracle.valid_gated.join(', ')} (by ref {data.info.oracle.valid_signal})</code>
                </div>
              )}
            </div>

            {data.info.stimulus?.replay_command && (
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                  <strong style={{ fontSize: 12 }}>Reproduce this exact archived run (Yosys replay)</strong>
                  <button type="button" className="link-btn" onClick={() => copy(data.info.stimulus.replay_command, 'cmd')}>
                    {copiedKey === 'cmd' ? <><Check size={12} /> Copied</> : <><Copy size={12} /> Copy command</>}
                  </button>
                </div>
                <pre className="origin-code"><code>{data.info.stimulus.replay_command}</code></pre>
              </div>
            )}

            {data.info.stimulus?.run_ys_text && (
              <details>
                <summary style={{ cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>View archived run.ys</summary>
                <pre className="origin-code" style={{ marginTop: 6 }}><code>{data.info.stimulus.run_ys_text}</code></pre>
              </details>
            )}

            {data.info.stimulus?.hex_text ? (
              <details>
                <summary style={{ cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
                  View bundled program image ({data.info.stimulus.hex_path} · SHA {(data.info.stimulus.hex_sha256 || '').slice(0, 12)}…)
                </summary>
                <pre className="origin-code" style={{ marginTop: 6, maxHeight: 180, overflow: 'auto' }}><code>{data.info.stimulus.hex_text}</code></pre>
              </details>
            ) : (
              <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-3)' }}>
                No standalone <code>.hex</code> image is bundled for <code>{data.test}</code>; archived reproduction uses <code>pins.fst</code> and <code>run.ys</code>.
              </p>
            )}

            {canRun && onForkProbe && (
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 4, borderTop: '1px solid var(--rule)' }}>
                <button type="button" className="btn sm primary" onClick={() => { onClose(); onForkProbe(); }}>
                  <Plus size={13} /> Fork as a new RV32I probe (separate run)
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function TriageView({
  store,
  onOpenRtl,
  onOpenDebug,
  onOpenFailure,
  onOpenWriteOccurrence,
  onOpenGraph,
  onInspectQuery,
  onOpenTestModal,
  onOpenHandoffForObs,
  onOpenImportPacket,
}) {
  const {
    activeCase, exportSha256, meta, lines, testSummary, fails, failByN,
    sharedWrites, sharedWritesQueryIndex, schema, generatedTests,
    reveal, revealedInAttempt, reference, referenceStatus, setReveal, agent,
    handoffError, setHandoffError,
  } = store;

  const [showPassing, setShowPassing] = useState(false);
  const [copiedKey, setCopiedKey] = useState(null);
  const [stimModal, setStimModal] = useState({ open: false, loading: false, error: '', data: null });

  const failingTests = useMemo(
    () => [...testSummary].filter(t => t.fail_obs > 0).sort((a, b) => (a.first_edge ?? 1e9) - (b.first_edge ?? 1e9) || b.fail_obs - a.fail_obs),
    [testSummary]
  );
  const passingTests = useMemo(
    () => [...testSummary].filter(t => t.fail_obs === 0).sort((a, b) => a.test.localeCompare(b.test)),
    [testSummary]
  );

  const totalPrograms = testSummary.length;
  const failPrograms = failingTests.length;
  const totalChecks = meta?.total_obs ?? testSummary.reduce((a, r) => a + r.total_obs, 0);
  const failChecks = meta?.fail_obs ?? fails.length;
  const passChecks = meta?.pass_obs ?? (totalChecks - failChecks);
  const descs = activeCase?.test_descriptions || {};
  const supported = !activeCase?.custom && agent.supportedCases?.includes(activeCase?.id);
  const canRun = Boolean(agent.runner && supported);
  const oracle = useMemo(() => buildOracleMetadata(activeCase), [activeCase]);
  const topSharedWrites = useMemo(() => (sharedWrites || []).slice(0, 6), [sharedWrites]);
  const fullCoverageCount = useMemo(
    () => (sharedWrites || []).filter(w => failChecks > 0 && w.total_fails === failChecks).length,
    [sharedWrites, failChecks]
  );

  const handleCopy = async (text, key) => {
    if (await copyToClipboard(text)) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(prev => (prev === key ? null : prev)), 1500);
    }
  };

  const inspectStimulus = async (row) => {
    const genInfo = generatedTests.get(row.test);
    if (genInfo) {
      setStimModal({ open: true, loading: false, error: '', data: { kind: 'probe', ...genInfo } });
      return;
    }
    if (activeCase?.custom) {
      setStimModal({
        open: true,
        loading: false,
        error: 'Custom .rl store: archived stimulus files are not bundled on this server. Consult your local build directory for pins.fst / VCD inputs.',
        data: { kind: 'archived', test: row.test, info: null },
      });
      return;
    }
    if (!agent.local) {
      setStimModal({
        open: true,
        loading: false,
        error: 'Static hosting mode: archived pins.fst and run.ys files are available when running via local server or Docker (docker compose up).',
        data: { kind: 'archived', test: row.test, info: null },
      });
      return;
    }
    setStimModal({ open: true, loading: true, error: '', data: { kind: 'archived', test: row.test, info: null } });
    try {
      const r = await fetch(resolveAsset(`api/stimulus?case=${encodeURIComponent(activeCase.id)}&test=${encodeURIComponent(row.test)}`), { cache: 'no-store' });
      const body = await r.json();
      if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
      setStimModal({ open: true, loading: false, error: '', data: { kind: 'archived', test: row.test, info: body } });
    } catch (err) {
      setStimModal({ open: true, loading: false, error: String(err?.message || err), data: { kind: 'archived', test: row.test, info: null } });
    }
  };

  const repFail = fails[0] || null;
  const boundGroupCypher = store.modsRef?.current?.Q?.sharedWriteBreakdown || '';

  return (
    <div id="overview-view" className="overview-view triage-view" tabIndex={-1}>
      <div className="ov-container triage-container">
        {handoffError && (
          <div className="handoff-error-banner" role="alert">
            <ShieldAlert size={18} />
            <div style={{ flex: 1 }}>
              <strong>{handoffError.title}</strong>
              <p style={{ margin: '3px 0 0', fontSize: 12.5 }}>{handoffError.detail}</p>
            </div>
            <button type="button" className="btn xs" onClick={() => setHandoffError(null)}>Dismiss</button>
          </div>
        )}

        {/* Top Regression Triage Header — Two First-Class Entry Actions (DV + RTL Source) */}
        <section className="triage-head-card" data-tour="hero-stage" aria-label="Regression triage summary">
          <div className="triage-head-top">
            <div>
              <div className="triage-kicker">
                <span>DV Regression Triage</span>
                <span>·</span>
                <span className="mono">{activeCase?.id}</span>
                {exportSha256 && (
                  <>
                    <span>·</span>
                    <button
                      type="button"
                      className="link-btn mono"
                      title={`Full export SHA-256: ${exportSha256}`}
                      onClick={() => handleCopy(exportSha256, 'sha')}
                    >
                      SHA {exportSha256.slice(0, 12)}… {copiedKey === 'sha' ? '(copied)' : ''}
                    </button>
                  </>
                )}
              </div>
              <h1 className="triage-title">
                {failPrograms > 0
                  ? <>
                      <span className="triage-stat"><strong>{failPrograms} <small>of {totalPrograms}</small></strong>{' '}programs failed</span>
                      <span className="sr-only"> · </span>
                      <span className="triage-stat"><strong>{fmt(failChecks)} <small>of {fmt(totalChecks)}</small></strong>{' '}recorded checks mismatched</span>
                    </>
                  : `0 of ${totalPrograms} programs failed · all ${fmt(totalChecks)} recorded checks matched`}
              </h1>
              <p className="triage-sub">
                {failPrograms === totalPrograms && totalPrograms > 0
                  ? `${fmt(passChecks)} matching checks recorded across 0 entirely passing programs. Inspect any failing program below or browse RTL directly.`
                  : activeCase?.tagline || 'Inspect failing programs, verify the comparison oracle, group shared RTL write sites in Relate, or hand off an evidence packet to RTL.'}
              </p>
            </div>

            <div className="triage-entry-actions">
              <button
                type="button"
                className="btn primary"
                disabled={!repFail}
                onClick={() => repFail && onOpenFailure({ obsId: repFail.id, obsN: repFail.n })}
              >
                <Terminal size={14} aria-hidden="true" />
                <span>Investigate failure</span>
              </button>
              <button
                type="button"
                className="btn"
                id="triage-browse-rtl"
                onClick={onOpenRtl}
              >
                <FileCode2 size={14} aria-hidden="true" />
                <span>Browse RTL</span>
              </button>
              {canRun && (
                <button
                  type="button"
                  className="btn"
                  id="ov-tcgen-btn2"
                  onClick={onOpenTestModal}
                >
                  <Plus size={14} aria-hidden="true" />
                  <span>Fork as new probe</span>
                </button>
              )}
              <button
                type="button"
                className="btn"
                id="triage-import-btn"
                onClick={onOpenImportPacket}
              >
                <FileJson size={14} aria-hidden="true" />
                <span>Import packet</span>
              </button>
            </div>
          </div>

          {/* Oracle & Design Intake Provenance Strip */}
          <div className="oracle-strip" aria-label="Comparison oracle and provenance">
            <div className="oracle-item">
              <span className="oracle-k">Oracle</span>
              <span className="oracle-v">{oracle.label}</span>
            </div>
            {oracle.valid_gated?.length > 0 && (
              <div className="oracle-item">
                <span className="oracle-k">Gated outputs</span>
                <span className="oracle-v mono">{oracle.valid_gated.join(', ')} (by ref {oracle.valid_signal})</span>
              </div>
            )}
            <div className="oracle-item">
              <span className="oracle-k">Sampling phase</span>
              <span className="oracle-v">{oracle.sample_phase}</span>
            </div>
            <div className="oracle-item">
              <span className="oracle-k">Spec / SVA link</span>
              <span className="oracle-v">
                {oracle.spec_clause_linked ? 'Linked' : 'None linked (reference RTL assumed compliant)'}
              </span>
            </div>
            <div className="oracle-item">
              <span className="oracle-k">Design</span>
              <span className="oracle-v">
                <code className="mono">{meta?.top || 'top'}</code> ({fmt(lines.length)} Verilog lines)
              </span>
            </div>
          </div>
        </section>

        {/* Main 2-Column Triage Grid: Left = Failing-First Regression Table, Right = Relate Causal Grouping */}
        <div className="triage-grid">
          {/* LEFT: Failing-First Testcase Matrix */}
          <section className="ov-panel triage-matrix-panel" data-tour="tc-table" aria-labelledby="ov-tc-caption">
            <div className="ov-panel-head">
              <div>
                <h2 id="ov-tc-caption">Test programs (failing pinned first)</h2>
                <p className="ov-panel-sub">
                  DV can verify the stimulus and oracle and file an evidence-backed report directly from any failing row without selecting internal RTL signals.
                </p>
              </div>
              {!canRun && (
                <span className="pill-muted" title="Run locally with Icarus + Yosys or via Docker to fork live RV32I probes">
                  {activeCase?.custom ? 'Custom store · read-only' : 'Static view · archived runs'}
                </span>
              )}
            </div>

            <div className="tc-table-wrap">
              <table className="tc-table">
                <thead>
                  <tr>
                    <th scope="col">Program & stimulus</th>
                    <th scope="col">Checks</th>
                    <th scope="col">First mismatch & phase</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {failingTests.map((row, idx) => {
                    const genInfo = generatedTests.get(row.test);
                    const firstObs = row.first_obs_n != null ? failByN.get(row.first_obs_n) : null;
                    const desc = genInfo?.description || descs[row.test] || 'Program with recorded output mismatches';
                    return (
                      <motion.tr
                        key={row.test}
                        className="tc-row-fail"
                        initial={{ opacity: 0, y: 3 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.14, delay: Math.min(idx * 0.02, 0.12) }}
                      >
                        <th scope="row">
                          <span className="tc-name">
                            {row.test}
                            {genInfo ? (
                              <span className="tc-badge-probe">Live RV32I probe</span>
                            ) : (
                              <span className="tc-badge-arch">Archived pins</span>
                            )}
                          </span>
                          <span className="tc-desc">{desc}</span>
                          {genInfo && (
                            <span className="tc-qual">
                              Dedicated probe TB · word-level deltas (no internal bit masks), primary edges only
                            </span>
                          )}
                        </th>
                        <td>
                          <span className="status-pill fail">{fmt(row.fail_obs)} / {fmt(row.total_obs)} fail</span>
                          <div className="tc-sub-num">{fmt(row.pass_obs)} matched</div>
                        </td>
                        <td>
                          {row.first_out ? (
                            <div className="tc-first-cell">
                              <div className="mono" style={{ fontSize: 12 }}>
                                <strong>{row.first_out}</strong> @ E{row.first_edge}:{' '}
                                <span className="val-bad">{hexv(row.first_actual)}</span> vs{' '}
                                <span className="val-exp">{hexv(row.first_expected)}</span>
                              </div>
                              <div className="tc-phase-note">
                                {formatSamplePhase(firstObs?.time_ns)}
                              </div>
                            </div>
                          ) : <span className="tc-desc">—</span>}
                        </td>
                        <td>
                          <div className="tc-actions-cell">
                            <button
                              type="button"
                              className="btn xs primary"
                              onClick={() => onOpenFailure({ obsId: firstObs?.id, obsN: row.first_obs_n })}
                            >
                              Investigate
                            </button>
                            <button
                              type="button"
                              className="btn xs"
                              title="File an evidence-backed DV handoff report without selecting internal RTL signals"
                              onClick={() => firstObs && onOpenHandoffForObs(firstObs, { includeInternalPath: false })}
                            >
                              <Send size={11} /> File report
                            </button>
                            <button
                              type="button"
                              className="link-btn"
                              onClick={() => inspectStimulus(row)}
                            >
                              Stimulus
                            </button>
                          </div>
                        </td>
                      </motion.tr>
                    );
                  })}

                  {(showPassing || failPrograms === 0) && passingTests.map(row => {
                    const genInfo = generatedTests.get(row.test);
                    const desc = genInfo?.description || descs[row.test] || 'All recorded output checks matched reference';
                    return (
                      <tr key={row.test} className="tc-row-pass">
                        <th scope="row">
                          <span className="tc-name">
                            {row.test}
                            {genInfo && <span className="tc-badge-probe">Live RV32I probe</span>}
                          </span>
                          <span className="tc-desc">{desc}</span>
                        </th>
                        <td>
                          <span className="status-pill pass">{fmt(row.pass_obs)} / {fmt(row.total_obs)} pass</span>
                        </td>
                        <td><span className="tc-desc">All recorded checks matched reference</span></td>
                        <td>
                          <button type="button" className="link-btn" onClick={() => inspectStimulus(row)}>
                            Stimulus
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {passingTests.length > 0 && failPrograms > 0 && (
              <div style={{ marginTop: 10, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => setShowPassing(v => !v)}
                >
                  {showPassing ? <ChevronDown size={13} /> : <ChevronRight size={13} />}{' '}
                  {showPassing ? 'Hide' : 'Show'} {plural(passingTests.length, 'passing program', 'passing programs')} ({fmt(passingTests.reduce((a, r) => a + r.pass_obs, 0))} matched checks)
                </button>
              </div>
            )}
          </section>

          {/* RIGHT: Relate Causal Grouping Panel — Central Differentiator */}
          <section className="ov-panel triage-relate-panel" data-tour="relate-grouping" aria-labelledby="relate-group-h">
            <div className="ov-panel-head">
              <div>
                <h2 id="relate-group-h">Relate causal grouping</h2>
                <p className="ov-panel-sub">
                  Which failing checks traverse the same RTL write site, and what happens when you open a representative occurrence from each program?
                </p>
              </div>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="btn xs"
                  onClick={() => onInspectQuery(sharedWritesQueryIndex)}
                >
                  Inspect Cypher
                </button>
                <button type="button" className="btn xs" onClick={onOpenGraph}>
                  <GitBranch size={12} /> Graph
                </button>
              </div>
            </div>

            {fullCoverageCount > 1 && (
              <div className="triage-honesty-note">
                {fullCoverageCount} distinct write sites cover all {fmt(failChecks)} failing checks. Shared coverage justifies grouping symptoms for investigation; open a specific timed occurrence to distinguish writes.
              </div>
            )}

            {topSharedWrites.length === 0 ? (
              <p className="ov-panel-sub" style={{ marginTop: 8 }}>
                No failing assignment write sites are recorded in this store.
              </p>
            ) : (
              <div className="shared-writes-list">
                {topSharedWrites.map(w => (
                  <div key={`${w.line}:${w.signal}`} className="sw-card">
                    <div className="sw-head">
                      <span className="mono">
                        <strong>L{w.line}</strong> · {w.signal}
                      </span>
                      <div style={{ display: 'flex', gap: 5, alignItems: 'center', flexWrap: 'wrap' }}>
                        <span className="status-pill fail">{fmt(w.total_fails)} / {fmt(failChecks)} failing checks</span>
                        {w.diff_fails > 0 && (
                          <span className="delta-chip delta-bit_diff">{fmt(w.diff_fails)} diff at write</span>
                        )}
                      </div>
                    </div>
                    <code className="sw-code mono">{strip(w.code)}</code>
                    <div className="sw-programs">
                      {w.programs.map(pr => (
                        <button
                          key={pr.test}
                          type="button"
                          className="sw-prog-btn"
                          title={`Open representative occurrence ${pr.test} @ E${pr.first_edge} targeting L${w.line}`}
                          onClick={() => onOpenWriteOccurrence({ obs: pr.rep_obs, event: pr.rep_event, line: w.line })}
                        >
                          <span className="mono">{pr.test}</span>
                          <b>{fmt(pr.fails)} fails</b>
                          <span className="sw-prog-go">Open E{pr.first_edge} →</span>
                        </button>
                      ))}
                    </div>
                    <div className="sw-foot">
                      <span>
                        {fmt(w.pass_reads)} matching observations whose slices touched L{w.line}
                        <span className="sw-foot-dim"> (line-level count; per-observation passing links omitted in web export)</span>
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {boundGroupCypher && (
              <details className="sw-cypher-details">
                <summary>Live Relate Cypher backing this grouping ({fmt(schema.Obs)} Obs · {fmt(schema.Event)} Event · {fmt(schema.CAUSED_BY)} CAUSED_BY)</summary>
                <pre className="origin-code" style={{ marginTop: 6, fontSize: 11 }}><code>{boundGroupCypher}</code></pre>
              </details>
            )}
          </section>
        </div>

        {/* Bottom Compact Row: Opt-in Sealed Benchmark Reference Reveal + Intake Contract / CLI */}
        <div className="triage-bottom-grid">
          <section className="ov-panel">
            <h3 style={{ margin: '0 0 8px', fontSize: 14 }}>Benchmark reference diff (opt-in)</h3>
            <div className="diff-box">
              {!reveal ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', color: 'var(--ink-3)', fontFamily: 'var(--ui)' }}>
                  <span>The planted reference change is not loaded until you open it.</span>
                  <button type="button" className="btn xs" onClick={() => setReveal(true)}>
                    Show planted change
                  </button>
                </div>
              ) : reference?.mutant_note ? (
                <div>
                  <span style={{ display: 'block', marginBottom: 4, color: 'var(--ink-3)', fontFamily: 'var(--ui)' }}>
                    Reference change in project.v at {reference.mutated_lines?.length > 1
                      ? `L${reference.mutated_lines[0]}–${reference.mutated_lines[reference.mutated_lines.length - 1]}`
                      : `L${reference.mutated_lines?.[0]}`}:
                  </span>
                  {reference.mutant_note.split(/\s*->\s*/).length === 2 ? (
                    <>
                      <span className="diff-line del">- {reference.mutant_note.split(/\s*->\s*/)[0].trim()}</span>
                      <span className="diff-line add">+ {reference.mutant_note.split(/\s*->\s*/)[1].trim()}</span>
                    </>
                  ) : (
                    <span className="diff-line add">{reference.mutant_note}</span>
                  )}
                </div>
              ) : (
                <span style={{ color: 'var(--ink-3)', fontFamily: 'var(--ui)' }}>
                  {referenceStatus || 'No reference diff is available for this store.'}
                </span>
              )}
              {revealedInAttempt && (
                <p className="blind-notice">
                  Reference diff revealed in this session. Switch cases to reset.
                </p>
              )}
            </div>
          </section>

          <section className="ov-panel">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <h3 style={{ margin: 0, fontSize: 14 }}>Design intake contract & CLI</h3>
              <TerminalSquare size={14} style={{ color: 'var(--ink-3)' }} />
            </div>
            <p className="ov-panel-sub" style={{ margin: '0 0 10px' }}>
              Open a compatible existing <code>.rl</code> store directly, or build one from a reviewed config, the DUT Verilog source, per-test <code>word.json</code> / <code>full.vcd</code> for DUT and reference, and the DUT <code>pre.il</code>. Building from these needs Python and <code>relate-db</code>, not Icarus or Yosys.
            </p>
            <div className="cli-mini-list">
              {CLI_CARDS.map(card => (
                <div key={card.cmd} className="cli-mini-row">
                  <div>
                    <div style={{ fontSize: 11, color: 'var(--ink-3)' }}>{card.label}</div>
                    <code className="mono" style={{ fontSize: 11.5 }}>{card.cmd}</code>
                  </div>
                  <button type="button" className="btn xs" onClick={() => handleCopy(card.cmd, card.cmd)}>
                    {copiedKey === card.cmd ? <Check size={12} /> : <Copy size={12} />}
                  </button>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>

      <StimulusInspectModal
        open={stimModal.open}
        onClose={() => setStimModal({ open: false, loading: false, error: '', data: null })}
        data={stimModal.data}
        loading={stimModal.loading}
        error={stimModal.error}
        canRun={canRun}
        onForkProbe={onOpenTestModal}
      />
    </div>
  );
}
