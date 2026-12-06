import React, { useState } from 'react';
import { motion } from 'framer-motion';
import { Check, ChevronDown, Copy, Plus, TerminalSquare } from 'lucide-react';
import { HeroOscilloscope } from './HeroOscilloscope.jsx';
import { copyToClipboard, fmt, hexv, plural, PROMPT_LABELS } from '../engine/runtime.js';

const CLI_CARDS = [
  { label: 'One-command Docker (EDA + Relate + auto-test)', cmd: 'docker compose up' },
  { label: 'Launch Docker via npm CLI', cmd: 'npx rtl-causal-graph docker' },
  { label: 'Draft a configuration for your Verilog repo', cmd: 'npx rtl-causal-graph init ./your-verilog-repo' },
  { label: 'Read-only Relate stdio MCP server', cmd: 'npx rtl-causal-graph mcp stores/picorv32-m06.rl' },
];

export function OverviewView({
  store,
  onStartTour,
  onOpenRtl,
  onOpenDebug,
  onOpenFailure,
  onAskFromOverview,
  onInspectSchema,
  onOpenTestModal,
}) {
  const [copiedCmd, setCopiedCmd] = useState(null);
  const {
    activeCase, meta, lines, testSummary, schema, counts,
    reveal, revealedInAttempt, reference, referenceStatus, setReveal,
    generatedTests, heroTrace, cfReceipt, cfStatus, cfSessionViewed, loadRecordedVerification,
  } = store;

  const totalTests = testSummary.length;
  const failTests = testSummary.filter(t => t.fail_obs > 0).length;
  const questions = activeCase?.suggested_questions || [...PROMPT_LABELS.keys()];
  const descs = activeCase?.test_descriptions || {};

  const handleCopy = async cmd => {
    const ok = await copyToClipboard(cmd);
    if (ok) {
      setCopiedCmd(cmd);
      setTimeout(() => setCopiedCmd(prev => (prev === cmd ? null : prev)), 1600);
    }
  };

  return (
    <div id="overview-view" className="overview-view" tabIndex={-1}>
      <div className="ov-container">
        <HeroOscilloscope
          activeCase={activeCase}
          meta={meta}
          counts={counts}
          testSummary={testSummary}
          heroTrace={heroTrace}
          cfReceipt={cfReceipt}
          cfStatus={cfStatus}
          cfSessionViewed={cfSessionViewed}
          onLoadVerification={loadRecordedVerification}
          onStartTour={onStartTour}
          onOpenRtl={onOpenRtl}
          onOpenDebug={onOpenDebug}
        />

        {/* Case Context, Sealed Diff Reveal & Live Schema Ribbon */}
        <section className="ov-panel" aria-label="Design context and graph schema">
          <div className="ov-split-info">
            <div className="ov-info-col">
              <h3>Design under test</h3>
              <p>
                Module <code className="mono">{meta?.top || 'top'}</code> ({fmt(lines.length)} Verilog lines).{' '}
                {plural(totalTests, 'test program', 'test programs')}, {fmt(meta?.total_obs || 0)} pin checks (
                {fmt(meta?.pass_obs || 0)} pass, {fmt(meta?.fail_obs || 0)} fail).
              </p>
              <div className="diff-box">
                {!reveal ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', color: 'var(--ink-3)', fontFamily: 'var(--ui)' }}>
                    <span>Planted change sealed for blind inspection.</span>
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
                    Reference diff revealed — this session is no longer blind. Switch cases to reset.
                  </p>
                )}
              </div>
            </div>

            <div className="ov-info-col">
              <h3>Tracing strategy</h3>
              <p>
                {activeCase?.why_relate || 'Query CAUSED_BY edges in Relate to walk backward from any wrong output pin through register writes and control guards.'}
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 14px', marginTop: 10 }}>
                {questions.map(q => (
                  <button
                    key={q}
                    type="button"
                    className="link-btn"
                    title={q}
                    onClick={() => onAskFromOverview(q)}
                  >
                    {PROMPT_LABELS.get(q) || q}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <button
            type="button"
            id="ov-schema-ribbon"
            className="schema-ribbon"
            onClick={onInspectSchema}
            title="Inspect the live causal-edge Cypher query"
          >
            <b>Obs ({fmt(schema.Obs)})</b>
            <span className="edge-lbl">─ROOT_EVENT ({fmt(schema.ROOT_EVENT)})→</span>
            <b>Event ({fmt(schema.Event)})</b>
            <span className="edge-lbl">↺ CAUSED_BY ({fmt(schema.CAUSED_BY)})</span>
            <span className="edge-lbl">─AT ({fmt(schema.AT)})→</span>
            <b>Line ({fmt(schema.Line)})</b>
            <span className="cue">Inspect Cypher →</span>
          </button>

          <details className="ov-glossary">
            <summary>Plain-English hardware glossary (RTL, clock edge, pin, reference delta, counterfactual)</summary>
            <dl className="ov-glossary-grid">
              <div className="glossary-item">
                <dt>RTL / Verilog</dt>
                <dd>Hardware source describing how CPU registers update on every clock tick. Open <strong>RTL Source</strong> to browse all {fmt(lines.length)} lines.</dd>
              </div>
              <div className="glossary-item">
                <dt>Clock edge</dt>
                <dd>A numbered rising clock tick (for example <code>Edge 121</code> at <code>1,200 ns</code>) when flip-flops latch new values.</dd>
              </div>
              <div className="glossary-item">
                <dt>Output pin (Obs)</dt>
                <dd>An externally visible bus wire checked against the unmodified CPU, such as <code>mem_addr</code>, <code>mem_instr</code>, or <code>trap</code>.</dd>
              </div>
              <div className="glossary-item">
                <dt>Reference delta</dt>
                <dd>Marks whether an internal write <code>differs</code> from or is the <code>same</code> as reference. Matching inputs cannot originate the bug.</dd>
              </div>
              <div className="glossary-item">
                <dt>Counterfactual proof</dt>
                <dd>An independent Icarus Verilog run flipping one bit at one clock edge to test whether that write restores the broken pin.</dd>
              </div>
            </dl>
          </details>
        </section>

        {/* Testcase Matrix */}
        <section className="ov-panel" data-tour="tc-table" aria-labelledby="ov-tc-caption">
          <div className="ov-panel-head">
            <div>
              <h2 id="ov-tc-caption">Testcases</h2>
              <p className="ov-panel-sub">
                {failTests === totalTests && totalTests > 0
                  ? 'Every test program failed — compare earliest failing edges across programs.'
                  : 'Every count is queried live from Relate WASM. Open any failing test to trace its first mismatch.'}
              </p>
            </div>
            <button type="button" className="btn sm" id="ov-tcgen-btn2" onClick={onOpenTestModal}>
              <Plus size={14} aria-hidden="true" />
              <span>Add RV32I test</span>
            </button>
          </div>
          <div className="tc-table-wrap">
            <table className="tc-table">
              <thead>
                <tr>
                  <th scope="col">Testcase</th>
                  <th scope="col">Status</th>
                  <th scope="col">Checks</th>
                  <th scope="col">First mismatch</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {testSummary.map((row, idx) => {
                  const failed = row.fail_obs > 0;
                  const genInfo = generatedTests.get(row.test);
                  const desc = genInfo?.description || descs[row.test] || (failed ? 'Simulation program with pin mismatches' : 'Simulation program matching reference');
                  return (
                    <motion.tr
                      key={row.test}
                      initial={{ opacity: 0, y: 4 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.16, delay: Math.min(idx * 0.025, 0.15) }}
                    >
                      <th scope="row">
                        <span className="tc-name">
                          {row.test} {genInfo ? <span style={{ color: 'var(--path-ink)', fontWeight: 500 }}>(generated)</span> : null}
                        </span>
                        <span className="tc-desc">{desc}</span>
                      </th>
                      <td>
                        <span className={`status-pill ${failed ? 'fail' : 'pass'}`}>
                          {failed ? `${fmt(row.fail_obs)} failing` : 'pass'}
                        </span>
                      </td>
                      <td className="mono">{fmt(row.total_obs)}</td>
                      <td>
                        {failed ? (
                          <span className="mono" style={{ fontSize: 12 }}>
                            {row.first_out} @ Edge {row.first_edge}: <span className="val-bad">{hexv(row.first_actual)}</span> vs <span className="val-exp">{hexv(row.first_expected)}</span>
                          </span>
                        ) : (
                          <span style={{ color: 'var(--ink-3)', fontSize: 12 }}>All {fmt(row.total_obs)} checks matched reference</span>
                        )}
                      </td>
                      <td>
                        {failed ? (
                          <button type="button" className="btn xs primary" onClick={() => onOpenFailure(row.first_obs_n)}>
                            Trace failure →
                          </button>
                        ) : (
                          <span style={{ color: 'var(--ink-4)' }}>—</span>
                        )}
                      </td>
                    </motion.tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>

        {/* Docker & CLI */}
        <section className="ov-panel" aria-label="Docker and CLI commands">
          <details>
            <summary className="ov-panel-head" style={{ cursor: 'pointer', listStyle: 'none' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <TerminalSquare size={16} color="var(--path)" aria-hidden="true" />
                <div>
                  <h2 style={{ fontSize: 14 }}>Docker, CLI &amp; read-only MCP</h2>
                  <p className="ov-panel-sub">Run the full Icarus Verilog + Yosys + Relate v1.5.0 stack locally with zero host setup.</p>
                </div>
              </div>
              <span className="cli-summary-cta">Commands <ChevronDown className="cli-toggle-chevron" size={14} strokeWidth={1.75} aria-hidden="true" /></span>
            </summary>
            <div className="cli-grid">
              {CLI_CARDS.map(item => (
                <div key={item.cmd} className="cli-card">
                  <div className="cli-card-head">
                    <span>{item.label}</span>
                    <button type="button" className="link-btn" onClick={() => handleCopy(item.cmd)}>
                      {copiedCmd === item.cmd ? <><Check size={12} /> Copied</> : <><Copy size={12} /> Copy</>}
                    </button>
                  </div>
                  <pre><code>{item.cmd}</code></pre>
                </div>
              ))}
            </div>
          </details>
        </section>
      </div>
    </div>
  );
}
