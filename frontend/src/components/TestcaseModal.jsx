import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Play, X } from 'lucide-react';
import { TESTCASE_PRESETS } from '../engine/runtime.js';

export function TestcaseModal({ open, onClose, store, onOpenFailure = null, initialPreset = null }) {
  const [name, setName] = useState(TESTCASE_PRESETS[0].name);
  const [desc, setDesc] = useState(TESTCASE_PRESETS[0].desc);
  const [asm, setAsm] = useState(TESTCASE_PRESETS[0].asm);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState({ kind: '', text: '', firstFailObs: null, firstFailId: null });
  const dialogRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const supported = !store.activeCase?.custom && store.agent.supportedCases?.includes(store.activeCase?.id);
  const canRun = store.agent.runner && supported;

  useEffect(() => {
    if (!open) return;
    if (initialPreset) {
      if (initialPreset.name) setName(initialPreset.name);
      if (initialPreset.desc) setDesc(initialPreset.desc);
      if (initialPreset.asm) setAsm(initialPreset.asm);
    }
    setStatus({ kind: '', text: '', firstFailObs: null, firstFailId: null });
  }, [open, initialPreset]);

  useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement;
    const dlg = dialogRef.current;
    requestAnimationFrame(() => {
      const first = dlg?.querySelector('input, textarea, button:not([disabled])');
      first?.focus();
    });
    const onKey = e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current?.();
      } else if (e.key === 'Tab' && dlg) {
        const focusables = [...dlg.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')];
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

  const handleSubmit = async e => {
    e.preventDefault();
    if (!canRun || busy) return;
    setBusy(true);
    setStatus({ kind: 'info', text: 'Assembling RV32I program, running Icarus Verilog + Yosys against reference RTL…', firstFailObs: null, firstFailId: null });
    try {
      const res = await store.runGeneratedTestcase({ name: name.trim(), desc: desc.trim(), asm });
      const total = res.total_obs ?? res.summary?.total_obs ?? 0;
      const fail = res.fail_obs ?? res.summary?.fail_obs ?? 0;
      const pass = res.pass_obs ?? res.summary?.pass_obs ?? 0;
      const ff = res.summary?.first_fail ?? res.first_fail ?? null;
      if (res.deferredToCase) {
        setStatus({
          kind: 'ok',
          text: `Saved ${name.trim()} for ${res.deferredToCase} (${total} checks: ${fail} mismatched, ${pass} matched). Switch back to ${res.deferredToCase} to inspect it.`,
          firstFailObs: null,
          firstFailId: null,
        });
      } else {
        const suffix = res.deduplicated ? ' (identical run already recorded — deduplicated)' : '';
        const ffText = ff ? ` First mismatch: ${ff.out} @ E${ff.edge} (${ff.actual} vs exp ${ff.expected}).` : '';
        setStatus({
          kind: 'ok',
          text: `Recorded ${name.trim()}${suffix}: ${total} checks (${fail} mismatched, ${pass} matched).${ffText}`,
          firstFailObs: ff?.obs ?? null,
          firstFailId: ff?.id ?? null,
        });
      }
    } catch (err) {
      setStatus({ kind: 'err', text: String(err?.message || err), firstFailObs: null, firstFailId: null });
    } finally {
      setBusy(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="modal-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          onClick={e => { if (e.target === e.currentTarget) onClose(); }}
        >
          <motion.div
            ref={dialogRef}
            id="tc-dialog"
            className="tc-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="tc-dialog-title"
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 6 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
          >
            <div className="tc-modal-head">
              <div>
                <h2 id="tc-dialog-title">Fork as a new RV32I probe</h2>
                <p style={{ margin: '4px 0 0', fontSize: 12, color: 'var(--ink-3)' }}>
                  {!store.agent.local
                    ? 'Static demo — run via Docker or local server for live Icarus Verilog + Yosys simulation.'
                    : canRun
                      ? 'Runs in dedicated probe testbench (picorv32_tb.v) against unmodified PicoRV32 RTL. Edge numbers differ from frozen-pin archived runs; live probes record word-level deltas without internal bit masks and primary-parent edges only.'
                      : 'This store does not have a verified PicoRV32 simulation fixture.'}
                </p>
              </div>
              <button type="button" className="btn xs" onClick={onClose}><X size={14} /> Close</button>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {TESTCASE_PRESETS.map(p => (
                <button
                  key={p.name}
                  type="button"
                  className="btn xs"
                  onClick={() => { setName(p.name); setDesc(p.desc); setAsm(p.asm); setStatus({ kind: '', text: '' }); }}
                >
                  {p.label}
                </button>
              ))}
            </div>

            <form className="tc-form" onSubmit={handleSubmit}>
              <div className="tc-row">
                <label>
                  Testcase name
                  <input type="text" required pattern="[A-Za-z0-9_]+" value={name} onChange={e => setName(e.target.value)} />
                </label>
                <label>
                  Description
                  <input type="text" value={desc} onChange={e => setDesc(e.target.value)} />
                </label>
              </div>
              <label>
                RV32I assembly
                <textarea rows={7} spellCheck={false} value={asm} onChange={e => setAsm(e.target.value)} />
              </label>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="btn sm" onClick={onClose}>Cancel</button>
                <button type="submit" className="btn sm primary" disabled={!canRun || busy}>
                  <Play size={13} /> {busy ? 'Simulating…' : 'Simulate and add test'}
                </button>
              </div>
            </form>

            {status.text && (
              <div style={{
                padding: '8px 10px', borderRadius: 6, fontSize: 12,
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap',
                background: status.kind === 'err' ? 'var(--wrong-tint)' : status.kind === 'ok' ? 'var(--expected-tint)' : 'var(--path-tint)',
                color: status.kind === 'err' ? 'var(--wrong-ink)' : status.kind === 'ok' ? 'var(--expected-ink)' : 'var(--path-ink)',
              }}>
                <span>{status.text}</span>
                {(status.firstFailId != null || status.firstFailObs != null) && onOpenFailure && (
                  <button
                    type="button"
                    className="btn xs primary"
                    onClick={() => { onClose(); onOpenFailure({ obsId: status.firstFailId, obsN: status.firstFailObs }); }}
                  >
                    Inspect first mismatch
                  </button>
                )}
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
