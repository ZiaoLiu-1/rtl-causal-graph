import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowRight, CheckCircle2, Compass, FileCode2, FlaskConical, ShieldAlert } from 'lucide-react';
import { bare, fmt, hexv, maskedDiffBits, plural } from '../engine/runtime.js';

const SPRING_TAB = { type: 'spring', stiffness: 420, damping: 36, mass: 0.85 };

export function HeroOscilloscope({
  activeCase,
  meta,
  counts,
  testSummary,
  heroTrace,
  cfReceipt,
  cfStatus,
  cfSessionViewed,
  onLoadVerification,
  onStartTour,
  onOpenRtl,
  onOpenDebug,
}) {
  const [probeMode, setProbeMode] = useState('buggy'); // buggy | fix | decoy (for recorded m06 arms)
  const [pulseSeq, setPulseSeq] = useState(0);
  const [hasInteracted, setHasInteracted] = useState(false);

  // Reset probe mode cleanly when case or receipt changes
  useEffect(() => {
    setProbeMode('buggy');
    setPulseSeq(s => s + 1);
    setHasInteracted(false);
  }, [activeCase?.id, cfReceipt]);

  const hasArms = Boolean(cfReceipt && Array.isArray(cfReceipt.arms) && cfReceipt.arms.length >= 3);
  const hasFalsified = Boolean(cfReceipt && cfReceipt.rejected_line != null);

  // Keyboard shortcuts 1 / 2 / 3 when counterfactual probe is unlocked
  useEffect(() => {
    if (!hasArms) return;
    const onKey = e => {
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '1') { setProbeMode('buggy'); setPulseSeq(s => s + 1); setHasInteracted(true); }
      else if (e.key === '2') { setProbeMode('fix'); setPulseSeq(s => s + 1); setHasInteracted(true); }
      else if (e.key === '3') { setProbeMode('decoy'); setPulseSeq(s => s + 1); setHasInteracted(true); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hasArms]);

  const selectProbe = mode => {
    setProbeMode(mode);
    setPulseSeq(s => s + 1);
    setHasInteracted(true);
  };

  const failTests = testSummary.filter(t => t.fail_obs > 0).length;
  const totalTests = testSummary.length;
  const obs = heroTrace?.obs || null;
  const originEv = heroTrace?.originEv || null;
  const rootEv = heroTrace?.rootEv || null;
  const trace = heroTrace?.trace || null;
  const rejectedSame = trace?.rejectedSameInputs || [];

  // Bit-level diff strictly intersected with tracked bit_mask
  const originDiffBits = originEv
    ? maskedDiffBits(originEv.value, originEv.ref_value ?? obs?.expected, originEv.bit_mask)
    : [];

  // Verdict lamp state & label
  let lampClass = 'fault';
  let lampText = obs ? `${hexv(obs.actual)} MISMATCH (exp ${hexv(obs.expected)})` : 'ALL CHECKS MATCHED';
  if (!obs) {
    lampClass = 'restored';
  } else if (hasArms) {
    if (probeMode === 'fix') {
      lampClass = 'restored';
      lampText = `${cfReceipt.expected_addr} RESTORED · Causal witness verified`;
    } else if (probeMode === 'decoy') {
      lampClass = 'warn';
      lampText = `${cfReceipt.actual_addr} NO EFFECT · Overwritten decoy`;
    } else {
      lampClass = 'fault';
      lampText = `${cfReceipt.actual_addr} MISMATCH (exp ${cfReceipt.expected_addr})`;
    }
  } else if (hasFalsified || rejectedSame.length > 0) {
    lampClass = 'warn';
    const rejLine = cfReceipt?.rejected_line ?? rejectedSame[0]?.line;
    const verLine = cfReceipt?.verified_line ?? originEv?.line;
    lampText = `REJECTED L${rejLine} (delta=same) · Origin L${verLine}`;
  }

  // Channel waveform labels from live Relate trace OR verified experiment
  const t0 = hasArms ? `${cfReceipt.decoy_ns} ns` : (trace?.inputs?.[0]?.edge != null ? `Edge ${trace.inputs[0].edge}` : 'Prev');
  const t1 = hasArms ? `${cfReceipt.write_ns} ns` : (originEv?.time_ns != null ? `${fmt(originEv.time_ns)} ns` : (originEv ? `Edge ${originEv.edge}` : 'Driver'));
  const t2 = hasArms ? `${Math.round(cfReceipt.sample_ns)} ns` : (obs?.time_ns != null ? `${fmt(obs.time_ns)} ns` : (obs ? `Edge ${obs.edge}` : 'Check'));

  const ch1Name = hasArms ? cfReceipt.signal : (originEv?.signal || 'driver');
  const ch1Loc = hasArms ? `L${cfReceipt.line}` : (originEv?.line != null ? `L${originEv.line}` : 'trace');
  const ch1ValBefore = hasArms ? bare(cfReceipt.actual_addr) : bare(originEv?.pre_value ?? originEv?.value);
  const ch1ValAfter = hasArms
    ? (probeMode === 'fix' ? bare(cfReceipt.expected_addr) : bare(cfReceipt.actual_addr))
    : bare(originEv?.value);

  const ch2Name = hasArms
    ? 'decoy write'
    : (rejectedSame[0]?.signal || trace?.inputs?.[0]?.signal || 'upstream');
  const ch2Loc = hasArms
    ? `Edge ${cfReceipt.decoy_edge} · ${cfReceipt.signal}`
    : (rejectedSame[0]?.line != null ? `L${rejectedSame[0].line} · same` : (trace?.inputs?.[0]?.line != null ? `L${trace.inputs[0].line}` : 'input'));
  const ch2Val = hasArms
    ? (probeMode === 'decoy' ? 'FORCED b4=1' : bare(cfReceipt.actual_addr))
    : bare(rejectedSame[0]?.value ?? trace?.inputs?.[0]?.value ?? '—');

  const ch3Name = obs?.out || 'output_pin';
  const ch3Val = hasArms
    ? (probeMode === 'fix' ? bare(cfReceipt.expected_addr) : bare(cfReceipt.actual_addr))
    : bare(obs?.actual);

  const arcStroke = hasArms
    ? (probeMode === 'fix' ? 'var(--expected)' : probeMode === 'decoy' ? 'var(--decision)' : 'var(--wrong)')
    : (rejectedSame.length ? 'var(--decision)' : 'var(--path)');

  return (
    <section className="hero-frame" aria-labelledby="hero-heading">
      <div className="hero-left">
        <div>
          <span className="hero-eyebrow">
            <span className="eyebrow-dot" aria-hidden="true" />
            <span>{activeCase?.name || 'PicoRV32'} · In-browser Relate WASM</span>
          </span>
          <h1 id="hero-heading" className="hero-title" style={{ marginTop: 14 }}>
            Trace broken silicon pins to the exact Verilog write.
          </h1>
          <p className="hero-sub">
            {activeCase?.tagline || 'Every pin mismatch, register write, control guard, and reference delta lives inside an in-browser Relate causal DAG.'}
            {' '}Follow live dataflow from failing output pin to source line, then compare independent Icarus Verilog counterfactual proofs.
          </p>
          <div className="hero-actions">
            <button type="button" className="btn primary lg" id="ov-launch-tour" onClick={onStartTour}>
              <Compass size={15} strokeWidth={1.75} aria-hidden="true" />
              <span>Start 6-step tour</span>
            </button>
            <button type="button" className="btn lg" id="ov-open-debug" onClick={onOpenDebug}>
              <span>Open debugger</span>
              <ArrowRight size={15} strokeWidth={1.75} aria-hidden="true" />
            </button>
            <button type="button" className="btn ghost lg" id="ov-open-rtl" onClick={onOpenRtl}>
              <FileCode2 size={15} strokeWidth={1.75} aria-hidden="true" />
              <span>Browse RTL</span>
            </button>
          </div>
        </div>

        <div className="hero-telemetry">
          <span className="tele-item"><strong>{fmt(counts.nodes)}</strong> nodes</span>
          <span className="tele-item"><strong>{fmt(counts.rels)}</strong> edges</span>
          <span className="tele-item"><strong>{failTests}/{totalTests}</strong> tests failing</span>
          <span className="tele-item"><strong>{fmt(meta?.fail_obs || 0)}</strong> failing checks</span>
          <span className="tele-item"><strong>0</strong> external DB</span>
        </div>
      </div>

      {/* Right 58%: Live Oscilloscope & Opt-In Counterfactual Stage */}
      <div className="scope-stage" data-tour="hero-stage">
        <div className="scope-head">
          <div className="scope-meta">
            <span className="scope-kicker">
              {hasArms
                ? 'Recorded Icarus Experiment · 4/4 Arms Verified'
                : hasFalsified
                  ? 'Recorded Soundness Check · Equal-Value Guard'
                  : 'Live Trace · Relate WASM Query'}
            </span>
            <span className="scope-id">
              {obs ? `${obs.test} · ${obs.out} @ Edge ${obs.edge} (${fmt(obs.time_ns)} ns)` : 'All observations matched reference'}
            </span>
          </div>

          <div className={`verdict-lamp ${lampClass}`} role="status" aria-live="polite">
            <span className="lamp-dot" aria-hidden="true" />
            <AnimatePresence mode="wait" initial={false}>
              <motion.span
                key={lampText}
                initial={{ opacity: 0, y: -7 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 7 }}
                transition={{ duration: 0.17, ease: [0.22, 1, 0.36, 1] }}
              >
                {lampText}
              </motion.span>
            </AnimatePresence>
          </div>
        </div>

        <div className="scope-svg-wrap">
          <svg
            viewBox="0 0 640 218"
            className="scope-svg"
            role="img"
            aria-label="3-channel causal oscilloscope showing upstream write, decoy or guard, and failing output pin"
          >
            {/* Precision vertical time grid */}
            {[224, 368, 524].map((x, idx) => (
              <g key={x}>
                <line x1={x} y1={24} x2={x} y2={206} stroke="var(--wave-grid)" strokeWidth="1" strokeDasharray={idx === 0 ? '3 3' : undefined} />
                <text x={x} y={16} textAnchor="middle" fill="var(--ink-3)" fontFamily="var(--mono)" fontSize="10.5" fontWeight="600">
                  {idx === 0 ? t0 : idx === 1 ? t1 : t2}
                </text>
              </g>
            ))}

            {/* Probe vertical hairline marker when counterfactual arm is active */}
            {hasArms && probeMode === 'fix' && (
              <motion.line
                key="probe-fix"
                x1={368} y1={24} x2={368} y2={206}
                stroke="var(--expected)" strokeWidth="1.6" strokeDasharray="4 3"
                initial={{ opacity: 0 }} animate={{ opacity: 0.9 }} transition={{ duration: 0.2 }}
              />
            )}
            {hasArms && probeMode === 'decoy' && (
              <motion.line
                key="probe-decoy"
                x1={224} y1={24} x2={224} y2={206}
                stroke="var(--decision)" strokeWidth="1.6" strokeDasharray="4 3"
                initial={{ opacity: 0 }} animate={{ opacity: 0.9 }} transition={{ duration: 0.2 }}
              />
            )}

            {/* CH1: Traced Driver / Register Write */}
            <g transform="translate(0, 36)">
              <text x="12" y="15" fill="var(--path-ink)" fontFamily="var(--mono)" fontSize="10.8" fontWeight="600">CH1 · {ch1Name}</text>
              <text x="12" y="30" fill="var(--ink-3)" fontFamily="var(--mono)" fontSize="9.8">{ch1Loc}</text>
              {/* Pre-edge bus */}
              <polygon points="164,18 172,6 360,6 368,18 360,30 172,30" fill="var(--surface)" stroke="var(--wave-bus-pre)" strokeWidth="1.2" />
              <text x="266" y="22" textAnchor="middle" fill="var(--ink-3)" fontFamily="var(--mono)" fontSize="10.5">{ch1ValBefore}</text>
              {/* Active write bus at t1 */}
              <polygon
                points="368,18 376,6 616,6 624,18 616,30 376,30"
                fill={hasArms && probeMode === 'fix' ? 'var(--expected-tint)' : 'var(--path-tint)'}
                stroke={hasArms && probeMode === 'fix' ? 'var(--expected)' : 'var(--path)'}
                strokeWidth="1.6"
              />
              <text
                x="496" y="22" textAnchor="middle"
                fill={hasArms && probeMode === 'fix' ? 'var(--expected-ink)' : 'var(--path-ink)'}
                fontFamily="var(--mono)" fontSize="11.2" fontWeight="600"
              >
                {ch1ValAfter}{originDiffBits.length === 1 && !hasArms ? ` (bit ${originDiffBits[0]})` : ''}
              </text>
            </g>

            {/* CH2: Decoy overwritten write OR Rejected equal-value input */}
            <g transform="translate(0, 96)">
              <text x="12" y="15" fill="var(--decision-ink)" fontFamily="var(--mono)" fontSize="10.8" fontWeight="600">CH2 · {ch2Name}</text>
              <text x="12" y="30" fill="var(--ink-3)" fontFamily="var(--mono)" fontSize="9.8">{ch2Loc}</text>
              <polygon
                points="164,18 172,6 360,6 368,18 360,30 172,30"
                fill={hasArms && probeMode === 'decoy' ? 'var(--decision-tint)' : 'var(--surface)'}
                stroke={hasArms && probeMode === 'decoy' ? 'var(--decision)' : 'var(--wave-bus)'}
                strokeWidth={hasArms && probeMode === 'decoy' ? '1.6' : '1.15'}
                strokeDasharray={rejectedSame.length ? '4 2' : undefined}
              />
              <text
                x="266" y="22" textAnchor="middle"
                fill={hasArms && probeMode === 'decoy' ? 'var(--decision-ink)' : 'var(--ink-3)'}
                fontFamily="var(--mono)" fontSize="10.5" fontWeight={hasArms && probeMode === 'decoy' ? '600' : '400'}
              >
                {ch2Val}
              </text>
              {/* Overwritten / Blocked badge (kept cleanly left of x=552 so causal arc never crosses text) */}
              <rect x="378" y="8" width="170" height="20" rx="5" fill="var(--surface)" stroke="var(--rule-strong)" strokeDasharray="3 3" />
              <text x="463" y="21.5" textAnchor="middle" fill="var(--ink-3)" fontFamily="var(--mono)" fontSize="9.5">
                {hasArms && probeMode === 'decoy'
                  ? 'overwritten @ 1200 ns'
                  : (hasFalsified || rejectedSame.length)
                    ? 'delta = same (rejected)'
                    : 'earlier · non-divergent'}
              </text>
            </g>

            {/* CH3: Output Pin Check */}
            <g transform="translate(0, 156)">
              <text x="12" y="15" fill={lampClass === 'restored' ? 'var(--expected-ink)' : 'var(--wrong-ink)'} fontFamily="var(--mono)" fontSize="10.8" fontWeight="600">
                CH3 · {ch3Name}
              </text>
              <text x="12" y="30" fill="var(--ink-3)" fontFamily="var(--mono)" fontSize="9.8">output pin</text>
              <polygon points="164,18 172,6 516,6 524,18 516,30 172,30" fill="var(--surface)" stroke="var(--wave-bus-pre)" strokeWidth="1.15" />
              <text x="344" y="22" textAnchor="middle" fill="var(--ink-4)" fontFamily="var(--mono)" fontSize="10">awaiting bus sample</text>
              <polygon
                points="524,18 532,6 618,6 626,18 618,30 532,30"
                fill={lampClass === 'restored' ? 'var(--expected-tint)' : 'var(--wrong-tint)'}
                stroke={lampClass === 'restored' ? 'var(--expected)' : 'var(--wrong)'}
                strokeWidth="1.7"
              />
              <text
                x="575" y="22" textAnchor="middle"
                fill={lampClass === 'restored' ? 'var(--expected-ink)' : 'var(--wrong-ink)'}
                fontFamily="var(--mono)" fontSize="11.2" fontWeight="600"
              >
                {ch3Val || 'OK'}
              </text>
            </g>

            {/* Causal Arc + Single-Shot 450ms pathLength Signal Pulse (routed cleanly in open right corridor!) */}
            {obs && (
              <>
                {hasArms && probeMode === 'decoy' ? (
                  <g>
                    <path d="M 272 114 C 318 114, 332 114, 362 114" fill="none" stroke="var(--decision)" strokeWidth="2" strokeDasharray="4 3" />
                    <motion.path
                      key={`decoy-${pulseSeq}`}
                      d="M 272 114 C 318 114, 332 114, 362 114"
                      fill="none"
                      stroke="var(--decision)"
                      strokeWidth="3"
                      initial={{ pathLength: 0, opacity: 1 }}
                      animate={{ pathLength: 1, opacity: [1, 1, 0.35] }}
                      transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
                    />
                    <line x1="360" y1="106" x2="372" y2="122" stroke="var(--wrong)" strokeWidth="2.2" />
                    <line x1="372" y1="106" x2="360" y2="122" stroke="var(--wrong)" strokeWidth="2.2" />
                  </g>
                ) : (
                  <g>
                    <path
                      d="M 575 66 C 575 100, 575 128, 575 159"
                      fill="none"
                      stroke={arcStroke}
                      strokeOpacity="0.28"
                      strokeWidth="1.8"
                    />
                    <motion.path
                      key={`arc-${probeMode}-${pulseSeq}`}
                      d="M 575 66 C 575 100, 575 128, 575 159"
                      fill="none"
                      stroke={arcStroke}
                      strokeWidth="2.3"
                      strokeLinecap="round"
                      initial={{ pathLength: 0, opacity: 0.95 }}
                      animate={{ pathLength: 1, opacity: 1 }}
                      transition={{ duration: 0.42, ease: [0.22, 1, 0.36, 1] }}
                    />
                    <polygon points="575,161 570,153 580,153" fill={arcStroke} />
                  </g>
                )}
              </>
            )}
          </svg>
        </div>

        {/* Bottom Controls: Opt-in Verification OR 3-State Physical Probe Toggle */}
        <div className="scope-controls">
          {hasArms ? (
            <div className="probe-tabs" role="group" aria-label="Recorded Icarus counterfactual intervention arms">
              {[
                { id: 'buggy', label: '1 · Buggy (0x04)' },
                { id: 'fix', label: `2 · Flip ${cfReceipt.signal}[${cfReceipt.bit}] @ ${cfReceipt.write_ns}ns` },
                { id: 'decoy', label: `3 · Decoy @ ${cfReceipt.decoy_ns}ns` },
              ].map(tab => {
                const active = probeMode === tab.id;
                const hint = !hasInteracted && tab.id === 'fix';
                return (
                  <button
                    key={tab.id}
                    type="button"
                    className={`probe-tab${hint ? ' is-hint' : ''}`}
                    aria-pressed={active}
                    onClick={() => selectProbe(tab.id)}
                  >
                    {active && <motion.span layoutId="hero-probe-tab" className="probe-pill" transition={SPRING_TAB} />}
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <button
                type="button"
                id="hero-load-cf"
                className="btn sm"
                disabled={!obs || cfStatus === 'loading'}
                onClick={onLoadVerification}
              >
                <FlaskConical size={14} aria-hidden="true" />
                <span>
                  {cfStatus === 'loading'
                    ? 'Checking recorded receipts…'
                    : hasFalsified
                      ? 'Soundness receipt verified'
                      : 'Compare recorded Icarus experiment'}
                </span>
              </button>
              {cfStatus === 'none' && (
                <span style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                  No pre-recorded counterfactual receipt matches this observation — trace live in Debugger or run + Test.
                </span>
              )}
              {cfStatus === 'error' && (
                <span style={{ fontSize: 12, color: 'var(--wrong-ink)' }}>
                  Could not load optional verification receipts.
                </span>
              )}
            </div>
          )}

          {cfSessionViewed && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: 'var(--expected-ink)' }}>
              {hasArms ? <CheckCircle2 size={13} /> : <ShieldAlert size={13} />}
              <span>Verification receipt loaded (opt-in)</span>
            </span>
          )}
        </div>

        <div className="scope-caption">
          <span>
            {hasArms
              ? (probeMode === 'fix'
                  ? `Flipping ${cfReceipt.signal}[${cfReceipt.bit}] = 1 at ${cfReceipt.write_ns}.001 ns restores mem_addr to ${cfReceipt.expected_addr} in independent Icarus Verilog.`
                  : probeMode === 'decoy'
                    ? `Forcing the earlier overwritten write at ${cfReceipt.decoy_ns}.001 ns leaves mem_addr stuck at ${cfReceipt.actual_addr} (non-causal decoy).`
                    : `Press 2 or click "Flip ${cfReceipt.signal}[${cfReceipt.bit}]" to replay the verified Icarus Verilog counterfactual intervention.`)
              : (rejectedSame.length
                  ? `Live Relate delta guard rejected equal-value input ${rejectedSame[0].signal} (L${rejectedSame[0].line}) because it matched reference (delta = same).`
                  : obs
                    ? `Live Relate query traced ${obs.out} @ Edge ${obs.edge} → ${originEv ? `${originEv.signal} @ Edge ${originEv.edge}${originEv.line ? ` (L${originEv.line})` : ''}` : 'root event'}.`
                    : `Zero failing checks recorded in ${plural(totalTests, 'test', 'tests')}.`)}
          </span>
        </div>
      </div>
    </section>
  );
}
