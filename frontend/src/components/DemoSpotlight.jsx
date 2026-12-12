import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, ArrowRight, X } from 'lucide-react';
import '../styles/demo-spotlight.css';

const clips = /^(auto|scroll|hidden|clip)$/;
const scrolls = /^(auto|scroll)$/;
const interactive = 'button,a[href],input,textarea,select,[contenteditable="true"],[role="button"]';
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function measureTarget(el, width, height, reveal) {
  // Reveal only inside the workbench's scroll panes. Leave the document and
  // the user's scroll position alone once the step has become visible.
  let bounds = { left: 0, top: 0, right: width, bottom: height };
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const style = getComputedStyle(p);
    const cx = clips.test(style.overflowX);
    const cy = clips.test(style.overflowY);
    if (!cx && !cy) continue;
    const box = p.getBoundingClientRect();
    const l = box.left + p.clientLeft, t = box.top + p.clientTop;
    const r = l + p.clientWidth, b = t + p.clientHeight;
    if (reveal) {
      const rect = el.getBoundingClientRect();
      if (scrolls.test(style.overflowY) && p.scrollHeight > p.clientHeight) {
        if (rect.top < t || rect.height > b - t) p.scrollTop += rect.top - t - 6;
        else if (rect.bottom > b) p.scrollTop += rect.bottom - b + 6;
      }
      if (scrolls.test(style.overflowX) && p.scrollWidth > p.clientWidth) {
        if (rect.left < l) p.scrollLeft += rect.left - l - 6;
        else if (rect.right > r) p.scrollLeft += rect.right - r + 6;
      }
    }
    if (cx) { bounds.left = Math.max(bounds.left, l); bounds.right = Math.min(bounds.right, r); }
    if (cy) { bounds.top = Math.max(bounds.top, t); bounds.bottom = Math.min(bounds.bottom, b); }
  }
  // The outer pane may have shifted the inner pane during reveal.
  if (reveal) return measureTarget(el, width, height, false);
  const rect = el.getBoundingClientRect();
  const left = Math.round(Math.max(bounds.left, rect.left - 5));
  const top = Math.round(Math.max(bounds.top, rect.top - 5));
  const right = Math.round(Math.min(bounds.right, rect.right + 5));
  const bottom = Math.round(Math.min(bounds.bottom, rect.bottom + 5));
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}

function placeCard(target, width, height, naturalHeight) {
  const margin = width < 540 ? 9 : 15;
  const gap = width < 540 ? 10 : 15;
  const fullWidth = Math.min(354, width - 2 * margin);
  const fullHeight = Math.max(65, height - 2 * margin);
  if (!target) return { left: width - fullWidth - margin, top: margin, width: fullWidth, maxHeight: fullHeight };
  const { left, top, right, bottom } = target;
  const spaces = [
    { side: 'right', x: right + gap, y: margin, w: width - margin - right - gap, h: fullHeight },
    { side: 'left', x: margin, y: margin, w: left - gap - margin, h: fullHeight },
    { side: 'below', x: margin, y: bottom + gap, w: width - 2 * margin, h: height - margin - bottom - gap },
    { side: 'above', x: margin, y: margin, w: width - 2 * margin, h: top - gap - margin },
  ];
  const usable = spaces.filter(s => s.w >= Math.min(234, fullWidth) && s.h >= 85);
  if (!usable.length) {
    // A full-height and full-width target leaves no gutter. Dock the compact
    // coach at the nearer outside edge and keep its own contents scrollable.
    const maxHeight = Math.min(fullHeight, Math.max(125, Math.round(height * 0.30)));
    const dockTop = top > height - bottom ? margin : height - margin - Math.min(naturalHeight, maxHeight);
    return { left: width - fullWidth - margin, top: dockTop, width: fullWidth, maxHeight };
  }
  const score = s => Math.min(1, s.w / fullWidth) * Math.min(1, s.h / naturalHeight);
  usable.sort((a, b) => score(b) - score(a));
  const s = usable[0];
  const w = Math.min(fullWidth, s.w), h = Math.min(naturalHeight, s.h);
  const horizontal = s.side === 'right' || s.side === 'left';
  const x = horizontal ? (s.side === 'right' ? s.x : left - gap - w)
    : clamp((left + right - w) / 2, s.x, s.x + s.w - w);
  const y = horizontal ? clamp((top + bottom - h) / 2, s.y, s.y + s.h - h)
    : (s.side === 'above' ? top - gap - h : s.y);
  return { left: Math.round(x), top: Math.round(y), width: Math.floor(w), maxHeight: Math.floor(s.h) };
}

export function DemoSpotlight({
  selector, step, total, label, title, children, onBack, onNext, nextLabel, onClose, extra, onTargetClick,
}) {
  const coach = useRef(null);
  const latest = useRef(null);
  latest.current = { onClose, onTargetClick };
  const headingId = useId();
  const [layout, setLayout] = useState(null);
  const clickEnabled = Boolean(onTargetClick);

  useEffect(() => {
    const previous = document.activeElement;
    const card = coach.current;
    const focusFrame = requestAnimationFrame(() => {
      if (document.activeElement === previous && card?.checkVisibility?.() !== false) {
        card?.focus({ preventScroll: true });
      }
    });
    const handleEscape = event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      latest.current.onClose?.();
    };
    window.addEventListener('keydown', handleEscape, true);
    return () => {
      cancelAnimationFrame(focusFrame);
      window.removeEventListener('keydown', handleEscape, true);
      const restoreFocus = document.activeElement === document.body || card?.contains(document.activeElement);
      if (previous instanceof HTMLElement && previous.isConnected && restoreFocus) {
        previous.focus({ preventScroll: true });
      }
    };
  }, []);

  useLayoutEffect(() => {
    let frame = 0, target = null, revealed = false, unbind = () => {};
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const resize = new ResizeObserver(schedule);
    resize.observe(coach.current);
    function bind(el) {
      unbind();
      if (target) resize.unobserve(target);
      target = el;
      revealed = false;
      if (!el) return;
      resize.observe(el);
      if (!clickEnabled) { unbind = () => {}; return; }
      const needsKeyboard = !el.matches(interactive);
      const addedTabStop = needsKeyboard && !el.hasAttribute('tabindex');
      if (addedTabStop) el.tabIndex = 0;
      const clicked = event => latest.current.onTargetClick?.(event);
      const key = event => {
        if (needsKeyboard && event.target === el && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          el.click();
        }
      };
      el.addEventListener('click', clicked);
      el.addEventListener('keydown', key);
      unbind = () => {
        el.removeEventListener('click', clicked);
        el.removeEventListener('keydown', key);
        if (addedTabStop) el.removeAttribute('tabindex');
      };
    }
    function update() {
      frame = 0;
      if (!coach.current) return;
      if (!target?.isConnected || !target.getClientRects().length) {
        const matches = selector ? document.querySelectorAll(selector) : [];
        const el = Array.from(matches).find(node => node.getClientRects().length);
        if ((el || null) !== target) bind(el || null);
      }
      const w = document.documentElement.clientWidth, h = window.innerHeight;
      const rect = target ? measureTarget(target, w, h, !revealed) : null;
      if (rect) revealed = true;
      const naturalHeight = Math.max(100, coach.current.scrollHeight + 2);
      const card = placeCard(rect, w, h, naturalHeight);
      const next = { rect, card, selector, step };
      setLayout(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    }
    update();
    const observer = new MutationObserver(records => {
      if (!target?.isConnected || records.some(record => target.contains(record.target))) schedule();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    return () => {
      cancelAnimationFrame(frame);
      unbind();
      resize.disconnect();
      observer.disconnect();
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
    };
  }, [selector, step, clickEnabled]);

  const active = layout?.selector === selector && layout?.step === step;
  const box = active && layout.rect;
  const ring = box && { left: box.left, top: box.top, width: box.right - box.left, height: box.bottom - box.top };
  const shades = box ? [
    { left: 0, right: 0, top: 0, height: box.top },
    { left: 0, width: box.left, top: box.top, height: ring.height },
    { left: box.right, right: 0, top: box.top, height: ring.height },
    { left: 0, right: 0, top: box.bottom, bottom: 0 },
  ] : [];
  return createPortal(
    <div className="demo-walk-layer">
      {shades.map((style, i) => <div key={i} aria-hidden="true" className="demo-walk-glass" style={style} />)}
      {box && <div aria-hidden="true" className="demo-walk-ring" style={ring} />}
      <aside ref={coach} data-demo-coach="" data-testid="demo-spotlight" className="demo-walk-card"
        tabIndex={-1} aria-labelledby={headingId} style={{ ...layout?.card, visibility: active ? 'visible' : 'hidden' }}>
        <div className="demo-walk-meta">
          <span className="demo-walk-label">{label}</span>
          <span className="demo-walk-step">Step {step} of {total}</span>
          <button type="button" className="demo-walk-exit" onClick={onClose}
            aria-label="Exit walkthrough" title="Exit walkthrough (Esc)"><X size={16} /></button>
        </div>
        <h2 id={headingId} aria-live="polite">{title}</h2>
        <div className="demo-walk-copy">{children}</div>
        {extra && <div className="demo-walk-extra">{extra}</div>}
        {(onBack || onNext) && <div className="demo-walk-actions">
          {onBack && <button type="button" className="demo-walk-back" onClick={onBack}>
            <ArrowLeft size={14} /> Back
          </button>}
          {onNext && <button type="button" className="demo-walk-next" onClick={onNext}>
            {nextLabel || 'Next'} <ArrowRight size={14} />
          </button>}
        </div>}
      </aside>
    </div>, document.body,
  );
}
