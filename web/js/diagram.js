// Timing diagram with cause arrows: the signature view, drawn like a logic-analyzer capture.
// Rows are signals, columns are the clock edges where something on the trail happened; a clock trace runs
// along the top, and gaps between non-adjacent edges get the timing-diagram break mark. Each event is a bus
// transition (value before the edge, crossing, value after). Cyan arrows carry data from a cause to the value
// it produced; violet dashed arrows are control dependences and carry the decision that was taken.

const NS = 'http://www.w3.org/2000/svg';
const LEFT = 124, GAP = 24, AXIS_H = 68, ROW_H = 66, BUS_H = 24, CTX_H = 19, RIGHT = 26;
const CLK_HI = 41, CLK_LO = 53;

function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}
function text(parent, x, y, s, cls, extra = {}) {
  const t = el('text', { x, y, class: cls, ...extra }, parent);
  t.textContent = s;
  return t;
}
const short = (v, max) => {
  if (v == null) return '';
  let s = String(v);
  if (s.startsWith('0x')) s = s.slice(2);
  if (/^[xz]+$/i.test(s)) return 'X';
  return s.length > max ? s.slice(0, Math.max(1, max - 1)) + '…' : s;
};
const unknown = v => v == null || /^(0x)?[xz]+$/i.test(String(v));
function value(parent, x, y, v, room, cls) {
  const s = short(v, 64);
  const fits = Math.floor(room / 7.2), fitsSmall = Math.floor(room / 6.2);
  if (s.length <= fits) return text(parent, x, y, s, cls);
  if (s.length <= fitsSmall) return text(parent, x, y, s, cls + ' small');
  return text(parent, x, y, short(v, fitsSmall), cls + ' small');
}

// the step number of the path, drawn above the transition it belongs to
function badge(parent, x, y, label) {
  const b = el('g', { class: 'dg-badge' }, parent);
  el('circle', { cx: x, cy: y, r: 7.5 }, b);
  text(b, x, y + 0.5, label, '', { 'text-anchor': 'middle', 'dominant-baseline': 'central' });
}

export function renderDiagram(host, model, {
  onPick, onPickControl, showCtx = false, preserveScrollLeft = null, animate = false, rovingFocus = false,
} = {}) {
  const hadFocus = Boolean(rovingFocus && host.contains(document.activeElement));
  host.textContent = '';
  // columns share the visible width (within limits); a long trail scrolls, and opens at its right end
  const avail = Math.max(480, host.clientWidth);
  if (!model || !model.frags.length) {
    const p = document.createElement('p'); p.className = 'empty';
    p.textContent = 'Pick a failure on the left to draw its path.';
    host.appendChild(p); return;
  }
  // ---- column positions with breaks
  const cols = model.columns, cx = new Map(), breaks = [];
  const nbreaks = cols.filter((e, i) => i > 0 && e !== cols[i - 1] + 1).length;
  // An unchanged label needs the post-edge half of its last column to itself.
  const hasUnchanged = model.frags.some(f => !f.heldKind && f.pre != null && f.pre === f.post);
  const minCol = hasUnchanged ? 140 : 80;
  const COLW = Math.round(Math.max(minCol, Math.min(150, (avail - LEFT - RIGHT - nbreaks * GAP) / Math.max(1, cols.length))));
  const HALF = COLW / 2 - 7;
  let x = LEFT + COLW / 2;
  cols.forEach((e, i) => {
    if (i > 0) {
      if (e === cols[i - 1] + 1) x += COLW;
      else { breaks.push(x + COLW / 2 + GAP / 2); x += COLW + GAP; }
    }
    cx.set(e, x);
  });
  const width = x + COLW / 2 + RIGHT;
  const rowsH = model.rows.length * ROW_H;
  const ctx = showCtx ? model.ctx : [];
  const ctxH = ctx.length ? 18 + ctx.length * CTX_H : 0;
  const height = AXIS_H + rowsH + ctxH + 8;
  const row = document.createElement('div'); row.className = 'dg-row';
  if (rovingFocus) {
    row.setAttribute('tabindex', '0');
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', model.aria || 'Timing diagram of the cause trail');
  }
  host.appendChild(row);
  const names = el('svg', { width: LEFT, height, viewBox: `0 0 ${LEFT} ${height}`, class: 'dg-names', 'aria-hidden': 'true' }, row);
  const svg = el('svg', { width: width - LEFT, height, viewBox: `${LEFT} 0 ${width - LEFT} ${height}`,
    role: rovingFocus ? 'presentation' : 'group',
    ...(rovingFocus ? {} : { 'aria-label': model.aria || 'Timing diagram of the cause trail' }) }, row);
  const defs = el('defs', {}, svg);
  const hatch = el('pattern', { id: 'hatch', width: 6, height: 6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, defs);
  el('line', { x1: 0, y1: 0, x2: 0, y2: 6, class: 'dg-hatch' }, hatch);
  for (const [id, cls] of [['ah-data', 'dg-head'], ['ah-ctrl', 'dg-head ctrl']]) {
    const m = el('marker', { id, viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 6.5, markerHeight: 6.5, orient: 'auto-start-reverse' }, defs);
    el('path', { d: 'M0 0.6 L8 4 L0 7.4 Z', class: cls }, m);
  }
  const rowY = i => AXIS_H + i * ROW_H + ROW_H / 2 + 2;

  // ---- axis, clock trace, grid
  const axis = el('g', { class: 'dg-axis' }, svg);
  let clock = '';
  for (const e of cols) {
    const X = cx.get(e);
    el('line', { x1: X, y1: CLK_LO + 5, x2: X, y2: AXIS_H + rowsH, class: 'dg-grid' }, svg);
    text(axis, X, 16, `Edge ${e}`, 'e', { 'text-anchor': 'middle' });
    if (model.times[e] != null) text(axis, X, 30, `${model.times[e]} ns`, '', { 'text-anchor': 'middle' });
    clock += `M${X - COLW / 2} ${CLK_LO} H${X} V${CLK_HI} H${X + COLW / 2} V${CLK_LO} `;
  }
  el('path', { d: clock, class: 'dg-clock' }, svg);
  text(names, 14, (CLK_HI + CLK_LO) / 2, 'clk', 'dg-name clk', { 'dominant-baseline': 'central' });

  // ---- row names
  model.rows.forEach((r, i) => {
    const y = rowY(i);
    text(names, 14, y + 1, r.name.length > 14 ? r.name.slice(0, 13) + '…' : r.name, 'dg-name', { 'dominant-baseline': 'central' });
    if (r.tag) text(names, 14, y + 18, r.tag, 'dg-tag');
  });

  // ---- buses: per row, merge fragments at consecutive edges into one continuous bus
  const anchor = new Map();      // event n -> {x, y, top, bot, mid}
  const byRow = new Map();
  for (const f of model.frags) { if (!byRow.has(f.row)) byRow.set(f.row, []); byRow.get(f.row).push(f); }
  const fragLayer = el('g', {}, svg);
  for (const [r, frs] of byRow) {
    frs.sort((a, b) => a.edge - b.edge);
    const y = rowY(r), top = y - BUS_H / 2, bot = y + BUS_H / 2;
    frs.forEach((f, i) => {
      const X = cx.get(f.edge), prev = frs[i - 1], next = frs[i + 1];
      const joinPrev = prev && prev.edge === f.edge - 1;
      const joinNext = next && next.edge === f.edge + 1;
      const preStart = X - HALF, postEnd = joinNext ? cx.get(next.edge) : X + HALF;
      const held = f.pre != null && f.pre === f.post;
      const ids = f.ids || [f.n];
      const g = el('g', {
        class: 'dg-frag' + (f.focus ? ' focus' : '') + (f.pin ? ' pin' : ''),
        'data-n': f.n,
        'data-ids': ids.join(' '),
        role: rovingFocus ? 'graphics-symbol' : 'button',
        ...(rovingFocus ? {} : { tabindex: 0 }),
        'aria-label': f.title,
      }, fragLayer);
      el('title', {}, g).textContent = f.title;

      const x0 = held ? (joinPrev ? X - 4 : preStart) : X + 5;
      const x1 = joinNext ? postEnd - 5 : postEnd;
      const midPost = ((held ? X : x0) + x1) / 2;
      if (held) {
        el('rect', { x: x0, y: top, width: x1 - x0, height: BUS_H, class: 'dg-fill post' }, g);
        el('path', { d: `M${x0} ${top} H${x1} M${x0} ${bot} H${x1}`, class: 'dg-bus post' }, g);
      } else {
        if (!joinPrev) {
          const pts = `${preStart},${top} ${X - 5},${top} ${X},${y} ${X - 5},${bot} ${preStart},${bot}`;
          el('polygon', { points: pts, class: 'dg-fill pre' + (unknown(f.pre) ? ' unk' : '') }, g);
          el('path', { d: `M${preStart} ${top} L${X - 5} ${top} L${X} ${y} L${X - 5} ${bot} L${preStart} ${bot}`, class: 'dg-bus pre' }, g);
          if (!unknown(f.pre)) value(g, (preStart + X - 5) / 2, y, f.pre, HALF - 7, 'dg-val pre');
        }
        const tip = joinNext ? `L${postEnd} ${y} L${x1} ${bot}` : `V${bot}`;
        const d = `M${X} ${y} L${x0} ${top} H${x1} ${tip} H${x0} Z`;
        el('path', { d, class: 'dg-fill post' + (unknown(f.post) ? ' unk' : '') }, g);
        el('path', { d, class: 'dg-bus post' }, g);
      }
      const badgeX = held ? x0 + 11 : X;
      const hasExpected = f.pin && f.expected != null;
      let valLeft = f.badge ? badgeX + 10 : x0 + (held ? 4 : 0);
      if (hasExpected) valLeft = Math.max(X, valLeft);
      const valMid = (valLeft + x1) / 2;
      if (held || !unknown(f.post)) value(g, valMid, y, f.post, x1 - valLeft - 4, 'dg-val post');
      if (f.badge) badge(g, badgeX, y, f.badge);

      const expectedLabel = hasExpected ? text(g, valMid, top - 7, `expected ${short(f.expected, 8)}`, 'dg-exp') : null;
      if (f.line != null) text(g, joinNext ? x1 - 4 : x1, bot + 12, `L${f.line}`, 'dg-line', { 'text-anchor': 'end' });
      if (held) text(g, joinPrev ? (X + x1) / 2 : midPost, bot + 23, f.heldKind ? 'held' : 'unchanged', 'dg-held', { 'text-anchor': 'middle' });
      const cell = { x: X, y, top, bot, mid: midPost, expectedLabel };
      for (const id of ids) anchor.set(id, cell);
    });
  }

  // ---- break marks across the clock and every row
  for (const bx of breaks) {
    el('rect', { x: bx - 7, y: CLK_HI - 5, width: 14, height: AXIS_H + rowsH - CLK_HI + 9, class: 'dg-break' }, svg);
    const ys = [(CLK_HI + CLK_LO) / 2, ...model.rows.map((_, i) => rowY(i))];
    for (const y of ys) for (const dx of [-3.5, 3.5]) {
      el('line', { x1: bx + dx - 4, y1: y + 9, x2: bx + dx + 4, y2: y - 9, class: 'dg-slash' }, svg);
    }
  }

  // ---- arrows: cause -> the value it produced. Arrows into one event fan out across its crossing,
  // ordered by where they come from, so they do not pile onto a single point.
  const groups = new Map();
  model.arrows.forEach((a, order) => {
    const s = anchor.get(a.from), t = anchor.get(a.to);
    if (!s || !t || s === t) return;
    const side = Math.abs(s.y - t.y) < 1 ? 'same' : s.y > t.y ? 'below' : 'above';
    const key = `${a.to}:${side}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ a, s, t, side, order });
  });
  const plans = [];
  for (const list of groups.values()) {
    list.sort((p, q) => p.s.mid - q.s.mid || q.s.y - p.s.y);
    // Fan entries leftward. At a pin, keep the same-row arc and its arrowhead clear of the expected label.
    const { t, side } = list[0];
    const rightmost = side === 'same' && t.expectedLabel
      ? Math.min(-4, t.expectedLabel.getBBox().x - t.x - 6) : 3;
    const n = list.length, step = n > 1 ? Math.min(8, 30 / (n - 1)) : 0;
    list.forEach((p, i) => { p.dx = rightmost - (n - 1 - i) * step; plans.push(p); });
  }
  plans.sort((p, q) => p.order - q.order);
  const arrowLayer = el('g', {}, svg);
  const drawn = [];
  for (const { a, s, t, side, dx } of plans) {
    const sx = s.mid, tx = t.x + dx;
    let d;
    if (side === 'same') {
      const sy = s.top, ty = t.top - 3, lift = 30 + Math.abs(dx);
      d = `M${sx} ${sy} C${sx} ${sy - lift}, ${tx} ${ty - lift}, ${tx} ${ty}`;
    } else {
      const sy = side === 'below' ? s.top : s.bot, ty = side === 'below' ? t.bot + 3 : t.top - 3, my = (sy + ty) / 2;
      d = `M${sx} ${sy} C${sx} ${my}, ${tx} ${my}, ${tx} ${ty}`;
    }
    const ctrl = a.kind === 'control';
    // In rovingFocus mode (RTL Desk), control arrows remain visual dashed links with tooltips because
    // clicking the source event .dg-frag already selects the identical event (avoids duplicate hit targets).
    const interactiveCtrl = ctrl && !rovingFocus;
    const target = interactiveCtrl ? el('g', {
      class: 'dg-control',
      role: 'button',
      tabindex: 0,
      'data-from': a.from, 'data-to': a.to, 'data-guard': a.guard,
      'aria-label': 'Inspect control guard: ' + a.title,
    }, arrowLayer) : arrowLayer;
    // Broaden the hit area without changing the visual weight of the dashed arrow.
    if (interactiveCtrl) el('path', { d, fill: 'none', stroke: 'transparent', 'stroke-width': 12 }, target);
    const p = el('path', { d, class: `dg-arrow${ctrl ? ' control' : ''}${a.on ? '' : ' off'}`,
                           'data-from': a.from, 'data-to': a.to, 'marker-end': `url(#${ctrl ? 'ah-ctrl' : 'ah-data'})` }, target);
    if (ctrl) p.setAttribute('stroke-dasharray', '5 4');
    el('title', {}, p).textContent = a.title || '';
    drawn.push(p);
  }

  // ---- context rows: watched registers before each edge
  if (ctx.length) {
    const y0 = AXIS_H + rowsH + 8;
    el('line', { x1: LEFT, y1: y0, x2: width - 12, y2: y0, class: 'dg-sep' }, svg);
    el('line', { x1: 12, y1: y0, x2: LEFT, y2: y0, class: 'dg-sep' }, names);
    ctx.forEach((c, i) => {
      const y = y0 + 12 + i * CTX_H + CTX_H / 2;
      text(names, 14, y, c.name, 'dg-ctxname', { 'dominant-baseline': 'central' });
      for (const e of cols) {
        const v = c.values[e];
        if (v != null) text(svg, cx.get(e), y, short(v, 9), 'dg-ctx', { 'dominant-baseline': 'central' });
      }
    });
  }

  if (preserveScrollLeft != null) row.scrollLeft = preserveScrollLeft;
  else if (row.scrollWidth > row.clientWidth) row.scrollLeft = row.scrollWidth;

  if (hadFocus) {
    (rovingFocus ? row : svg).focus({ preventScroll: true });
  }

  // ---- interaction
  function pick(target) {
    const ctrl = target.closest('.dg-control');
    if (ctrl) onPickControl?.(Number(ctrl.dataset.from));
    else {
      const frag = target.closest('.dg-frag');
      if (frag) onPick?.(Number(frag.dataset.n), frag.dataset.ids.split(' ').map(Number));
    }
  }
  svg.addEventListener('click', ev => pick(ev.target));
  const keyHost = rovingFocus ? row : svg;
  keyHost.addEventListener('keydown', ev => {
    if (rovingFocus && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
      const frags = Array.from(svg.querySelectorAll('.dg-frag'));
      if (!frags.length) return;
      ev.preventDefault();
      const curIdx = Math.max(0, frags.findIndex(el => el.classList.contains('focus')));
      const nextIdx = (curIdx + (ev.key === 'ArrowRight' ? 1 : -1) + frags.length) % frags.length;
      pick(frags[nextIdx]);
      return;
    }
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.closest('[role="button"], .dg-frag, .dg-control')) {
      ev.preventDefault();
      pick(ev.target);
    }
  });

  // ---- one reveal: arrows draw from the cause toward the value it produced
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (animate && !reduce) {
    drawn.forEach((p, i) => {
      if (p.classList.contains('control')) {
        p.style.opacity = 0; p.style.transition = 'opacity var(--dur-mid) var(--ease-out)';
        setTimeout(() => { p.style.opacity = ''; }, 80 + i * 90);
      } else {
        const len = p.getTotalLength();
        p.style.strokeDasharray = `${len}`; p.style.strokeDashoffset = len;
        p.classList.add('draw');
        setTimeout(() => { p.style.strokeDashoffset = 0; }, 80 + i * 90);
      }
    });
  }
}
