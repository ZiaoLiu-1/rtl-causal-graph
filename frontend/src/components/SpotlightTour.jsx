import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowLeft, ArrowRight, X } from 'lucide-react';
import { fmt, hexv } from '../engine/runtime.js';

const RING_SPRING = { type: 'spring', stiffness: 340, damping: 34, mass: 0.9 };
const PAD = 6;
const HEADER_H = 62;

function findScrollParent(el) {
  let cur = el?.parentElement;
  while (cur && cur !== document.body) {
    const s = getComputedStyle(cur);
    if (/(auto|scroll|clip|hidden)/.test(s.overflowY) && cur.clientHeight < window.innerHeight - 20) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

function measureClippedRect(selector) {
  const el = selector ? document.querySelector(selector) : null;
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;

  let left = r.left - PAD;
  let top = r.top - PAD;
  let right = r.right + PAD;
  let bottom = r.bottom + PAD;

  // Clip against nearest scrollable container so spotlight never covers sticky header or sibling rails
  const sp = findScrollParent(el);
  if (sp) {
    const sr = sp.getBoundingClientRect();
    left = Math.max(left, sr.left + 2);
    top = Math.max(top, sr.top + 2);
    right = Math.min(right, sr.right - 2);
    bottom = Math.min(bottom, sr.bottom - 2);
  }

  // Clamp to visible viewport below header
  left = Math.max(8, left);
  top = Math.max(HEADER_H + 6, top);
  right = Math.min(window.innerWidth - 8, right);
  bottom = Math.min(window.innerHeight - 8, bottom);

  const width = Math.max(40, right - left);
  const height = Math.max(40, bottom - top);
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function computeCardPosition(rect, measuredH = 310) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const cardW = Math.min(392, vw - 32);
  const cardH = Math.min(Math.max(measuredH, 280), vh - HEADER_H - 32);
  const gap = 14;
  const clampX = x => Math.max(16, Math.min(x, vw - cardW - 16));
  const clampY = y => Math.max(HEADER_H + 12, Math.min(y, vh - cardH - 16));

  if (!rect) {
    return { left: clampX(vw - cardW - 24), top: clampY(vh - cardH - 24) };
  }
  // Prefer: right -> left -> bottom -> top -> bottom-right safe dock
  if (rect.right + gap + cardW <= vw - 16) {
    return { left: rect.right + gap, top: clampY(rect.top) };
  }
  if (rect.left - gap - cardW >= 16) {
    return { left: rect.left - gap - cardW, top: clampY(rect.top) };
  }
  if (rect.bottom + gap + cardH <= vh - 16) {
    return { left: clampX(rect.left), top: rect.bottom + gap };
  }
  if (rect.top - gap - cardH >= HEADER_H + 12) {
    return { left: clampX(rect.left), top: rect.top - gap - cardH };
  }
  return { left: clampX(vw - cardW - 20), top: clampY(vh - cardH - 20) };
}

export function SpotlightTour({
  open,
  onClose,
  store,
  onSetView,
  onJumpRtlLine,
}) {
  const [stepIdx, setStepIdx] = useState(0);
  const [rect, setRect] = useState(null);
  const [vp, setVp] = useState({ w: window.innerWidth, h: window.innerHeight });
  const prevFocusRef = useRef(null);
  const nextBtnRef = useRef(null);
  const cardRef = useRef(null);

  const obs = store.heroTrace?.obs || store.fails[0] || null;
  const originEv = store.heroTrace?.originEv || null;
  const failTests = store.testSummary.filter(t => t.fail_obs > 0);

  // Strictly blind-honest 6 steps driven ONLY by live Relate query results
  const steps = [
    {
      id: 'hero',
      view: 'overview',
      selector: '[data-tour="hero-stage"]',
      title: '1. DV regression triage & oracle',
      body: 'Start with a failing-first summary of the regression suite, the exact comparison oracle, and direct entries to investigate a failure or browse the full Verilog source.',
      callout: obs
        ? `Live query: ${obs.test} · ${obs.out} @ Edge ${obs.edge} read ${hexv(obs.actual)} (expected ${hexv(obs.expected)}).`
        : 'All recorded checks in this store matched reference.',
    },
    {
      id: 'table',
      view: 'overview',
      selector: '[data-tour="tc-table"]',
      title: '2. Compare passing & failing programs',
      body: 'Every row is aggregated live in Relate WASM across all simulated pin checks. Start from the earliest failing test — later failures are often downstream cascades of the first divergence.',
      callout: failTests.length
        ? `${failTests.length} of ${store.testSummary.length} programs fail (${fmt(store.fails.length)} total failing pin checks).`
        : `${store.testSummary.length} of ${store.testSummary.length} programs passed every check.`,
    },
    {
      id: 'rtl',
      view: 'rtl',
      selector: '[data-tour="rtl-stage"]',
      title: '3. Inspect the complete original Verilog',
      body: 'Browse all lines of the real hardware design organized into clickable subsystems, or search any signal name. Click any line to query its live Relate coverage (write fails, slice touches, control guards, passing reads).',
      callout: originEv?.line != null
        ? `Scrolled to L${originEv.line} from live causal trace. Blue highlights mark lines sitting on failing trails.`
        : `Showing ${fmt(store.lines.length)} lines of unmodified Verilog source.`,
      prepare() {
        const ln = originEv?.line ?? store.lines[0]?.no ?? 1;
        onJumpRtlLine(ln);
      },
    },
    {
      id: 'graph',
      view: 'graph',
      selector: '[data-tour="graph-stage"]',
      title: '4. Suite convergence in Relate Graph',
      body: 'Relate projects every failing check into one connected causal DAG (Obs → Event → CAUSED_BY → Line). Switch Custom / Dagre / ELK layouts, click any node to spotlight its chain, or click Exclude to re-rank hubs in memory.',
      callout: 'Tip: Clicking any Verilog hub in the right inspector jumps directly to that write in the Debugger.',
    },
    {
      id: 'path',
      view: 'debug',
      selector: '[data-tour="debug-path"]',
      title: '5. Walk the causal datapath & waveform',
      body: 'Step backward from the failing output pin through each register write and control decision. The waveform above and Verilog editor on the right stay locked in sync on every step.',
      callout: obs
        ? `Active failure: ${obs.out} @ Edge ${obs.edge}${originEv ? ` → ${originEv.signal} @ Edge ${originEv.edge}${originEv.line ? ` (L${originEv.line})` : ''}` : ''}.`
        : 'No failing checks to step through in this store.',
      prepare() {
        if (obs) {
          if (store.sel !== obs.n) store.selectObs(obs.n);
          const target = originEv || store.path.at(-1);
          if (target) store.showEventPath(target.n);
        }
      },
    },
    {
      id: 'origin',
      view: 'debug',
      selector: '[data-tour="debug-origin"]',
      title: '6. Inspect recorded evidence, pin impact & review Cypher',
      body: 'Review the reference-delta verdict and unified 4-metric line evidence. "Pin write impact" runs a reversible parameterized Relate query across every failing test — and "Queries" in the top bar shows every live Cypher statement.',
      callout: `${fmt(store.totalQueries)} live Relate queries executed in this tab. Zero black-box heuristics.`,
      prepare() {
        const tgt = store.path.at(-1);
        if (tgt?.line != null && (!store.pinnedWrite || store.pinnedWrite.line !== tgt.line)) {
          store.pinWriteImpact(tgt.line, tgt.signal);
        }
      },
    },
  ];

  const activeStep = steps[stepIdx] || steps[0];

  const syncRect = useCallback(() => {
    setVp({ w: window.innerWidth, h: window.innerHeight });
    setRect(measureClippedRect(activeStep?.selector));
  }, [activeStep?.selector]);

  // Save & restore focus on open/close
  useEffect(() => {
    if (open) {
      prevFocusRef.current = document.activeElement;
      setStepIdx(0);
    } else if (prevFocusRef.current?.isConnected) {
      prevFocusRef.current.focus({ preventScroll: true });
      prevFocusRef.current = null;
    }
  }, [open]);

  // Switch view -> prepare -> nextFrame -> instant scrollIntoView -> measureRect
  useEffect(() => {
    if (!open || !activeStep) return;
    onSetView(activeStep.view);
    activeStep.prepare?.();

    let cancelled = false;
    let ro = null;
    const raf1 = requestAnimationFrame(() => {
      const raf2 = requestAnimationFrame(() => {
        if (cancelled) return;
        const el = document.querySelector(activeStep.selector);
        if (el) {
          el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
          ro = new ResizeObserver(syncRect);
          ro.observe(el);
        }
        syncRect();
        setTimeout(() => { if (!cancelled) syncRect(); }, 220);
      });
      return () => cancelAnimationFrame(raf2);
    });

    window.addEventListener('resize', syncRect);
    window.addEventListener('scroll', syncRect, true);

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf1);
      ro?.disconnect();
      window.removeEventListener('resize', syncRect);
      window.removeEventListener('scroll', syncRect, true);
    };
  }, [open, stepIdx, syncRect]);

  // Keyboard navigation: Right / Left / Escape
  useEffect(() => {
    if (!open) return;
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); onClose(); }
      else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (stepIdx >= steps.length - 1) onClose();
        else setStepIdx(s => s + 1);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (stepIdx > 0) setStepIdx(s => s - 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, stepIdx, steps.length, onClose]);

  const cardPos = computeCardPosition(rect, cardRef.current?.offsetHeight || 315);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          id="spotlight-tour"
          className="spotlight-root"
          role="dialog"
          aria-modal="false"
          aria-labelledby="spotlight-title"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
        >
          {/* SVG cutout mask — purely visual (pointer-events: none!) */}
          <svg className="spotlight-svg" width={vp.w} height={vp.h} aria-hidden="true">
            <defs>
              <mask id="rtl-spotlight-mask">
                <rect x="0" y="0" width={vp.w} height={vp.h} fill="white" />
                {rect && (
                  <motion.rect
                    rx="14"
                    ry="14"
                    fill="black"
                    initial={false}
                    animate={{ x: rect.left, y: rect.top, width: rect.width, height: rect.height }}
                    transition={RING_SPRING}
                  />
                )}
              </mask>
            </defs>
            <rect
              x="0" y="0" width={vp.w} height={vp.h}
              fill="var(--scrim)"
              mask="url(#rtl-spotlight-mask)"
            />
          </svg>

          {/* 4 outer edge scrim blockers so clicks outside never misfire while spotlighted center stays 100% interactive */}
          {rect && (
            <>
              <div className="spotlight-edge" style={{ top: 0, left: 0, right: 0, height: Math.max(0, rect.top) }} />
              <div className="spotlight-edge" style={{ top: rect.bottom, left: 0, right: 0, bottom: 0 }} />
              <div className="spotlight-edge" style={{ top: rect.top, left: 0, width: Math.max(0, rect.left), height: rect.height }} />
              <div className="spotlight-edge" style={{ top: rect.top, left: rect.right, right: 0, height: rect.height }} />
            </>
          )}

          {/* Critically damped spring focus ring */}
          {rect && (
            <motion.div
              className="spotlight-ring"
              aria-hidden="true"
              initial={false}
              animate={{
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
              }}
              transition={RING_SPRING}
            />
          )}

          {/* Anchored coach card — glides smoothly, content fades 60ms after ring */}
          <motion.div
            ref={cardRef}
            className="spotlight-card"
            initial={false}
            animate={{ left: cardPos.left, top: cardPos.top }}
            transition={RING_SPRING}
          >
            <div className="spotlight-top">
              <span className="spotlight-badge" id="coach-step-label">
                Step {stepIdx + 1} of {steps.length}
              </span>
              <div className="spotlight-dots" aria-hidden="true">
                {steps.map((s, i) => (
                  <span key={s.id} className={`spotlight-dot${i === stepIdx ? ' cur' : i < stepIdx ? ' done' : ''}`} />
                ))}
              </div>
              <button type="button" className="btn xs ghost" id="coach-close" onClick={onClose} aria-label="Close spotlight tour">
                <X size={14} strokeWidth={1.75} />
              </button>
            </div>

            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={activeStep.id}
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -3 }}
                transition={{ duration: 0.14, delay: 0.05, ease: [0.22, 1, 0.36, 1] }}
                style={{ display: 'grid', gap: 8 }}
              >
                <h2 id="spotlight-title" className="spotlight-title">{activeStep.title}</h2>
                <p className="spotlight-body">{activeStep.body}</p>
                {activeStep.callout && <div className="spotlight-callout">{activeStep.callout}</div>}
              </motion.div>
            </AnimatePresence>

            <div className="spotlight-foot">
              <button
                type="button"
                id="coach-back"
                className="btn sm"
                disabled={stepIdx === 0}
                onClick={() => setStepIdx(s => Math.max(0, s - 1))}
              >
                <ArrowLeft size={13} strokeWidth={1.75} /> Back
              </button>
              <button type="button" id="coach-skip" className="link-btn" onClick={onClose}>
                Skip tour
              </button>
              <button
                ref={nextBtnRef}
                type="button"
                id="coach-next"
                className="btn sm primary"
                onClick={() => {
                  if (stepIdx >= steps.length - 1) onClose();
                  else setStepIdx(s => s + 1);
                }}
              >
                {stepIdx >= steps.length - 1 ? 'Finish tour' : <>Next <ArrowRight size={13} strokeWidth={1.75} /></>}
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
