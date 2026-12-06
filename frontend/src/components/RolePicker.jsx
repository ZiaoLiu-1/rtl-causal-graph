import React from 'react';
import { ArrowRight, Cpu, ShieldCheck } from 'lucide-react';
import { fmt, plural } from '../engine/runtime.js';

export function RolePicker({ store, onSelectRole }) {
  const { activeCase, testSummary, fails, meta, workflowInboxRows, workflowRevisionRows } = store;
  const failPrograms = (testSummary || []).filter(t => t.fail_obs > 0).length;
  const totalPrograms = (testSummary || []).length;
  const totalObs = meta?.total_obs || 0;
  const openBugs = (workflowInboxRows || []).filter(b => b.status !== 'verified').length;
  const rev = (workflowRevisionRows || [])[0] || store.workflowState?.default_revision || null;

  return (
    <div id="role-picker" className="role-picker-view" tabIndex={-1}>
      <div className="role-picker-inner">
        <div className="role-picker-head">
          <div className="role-picker-kicker">
            <span>{activeCase?.name || 'PicoRV32'}</span>
            {rev?.rtl_sha && (
              <>
                <span aria-hidden="true">·</span>
                <code className="mono">Revision {String(rev.rtl_sha).slice(0, 12)}</code>
              </>
            )}
          </div>
          <h1 className="role-picker-title">Choose your desk</h1>
          <p className="role-picker-sub" data-testid="role-suite-summary">
            {failPrograms} of {totalPrograms} programs failed · {fmt(fails.length)} of {fmt(totalObs)} recorded checks mismatched
            {openBugs > 0 ? ` · ${plural(openBugs, 'open bug', 'open bugs')} in RTL Inbox` : ''}
          </p>
        </div>

        <div className="role-cards-grid">
          <section className="role-card" aria-labelledby="role-dv-heading">
            <div className="role-card-icon dv" aria-hidden="true">
              <ShieldCheck size={20} strokeWidth={1.8} />
            </div>
            <h2 id="role-dv-heading">DV Engineer</h2>
            <p className="role-card-desc">
              Review failing test programs and output pin clusters, run targeted RV32I probes, file evidence-backed bugs to the RTL Inbox, and track verdict and fix status.
            </p>
            <ul className="role-card-steps">
              <li>1. Suite &amp; revision intake</li>
              <li>2. Output-level failure clusters (no RTL internals)</li>
              <li>3. Targeted RV32I probe</li>
              <li>4. File cluster bug (with Relate duplicate check)</li>
              <li>5. Live Cypher status board &amp; upstream report</li>
            </ul>
            <button
              type="button"
              id="enter-dv-desk"
              className="btn primary role-enter-btn"
              disabled={!store.ready}
              onClick={() => onSelectRole('dv')}
            >
              <span>Enter DV Desk</span>
              <ArrowRight size={15} aria-hidden="true" />
            </button>
          </section>

          <section className="role-card" aria-labelledby="role-rtl-heading">
            <div className="role-card-icon rtl" aria-hidden="true">
              <Cpu size={20} strokeWidth={1.8} />
            </div>
            <h2 id="role-rtl-heading">RTL Designer</h2>
            <p className="role-card-desc">
              Open filed DV bugs from the Relate Inbox, inspect synced causal waveforms and Verilog source, run counterfactual checks, and record an RTL verdict.
            </p>
            <ul className="role-card-steps">
              <li>1. Bug Inbox (live Relate Cypher query)</li>
              <li>2. Causal waveform &amp; synced Verilog trace</li>
              <li>3. Prove-it counterfactual verification</li>
              <li>4. Record RTL verdict &amp; upstream report</li>
            </ul>
            <button
              type="button"
              id="enter-rtl-desk"
              className="btn role-enter-btn"
              disabled={!store.ready}
              onClick={() => onSelectRole('rtl')}
            >
              <span>Enter RTL Desk</span>
              <ArrowRight size={15} aria-hidden="true" />
            </button>
          </section>
        </div>
      </div>
    </div>
  );
}
