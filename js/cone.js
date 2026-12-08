// The captured rows describe events and individual relationships. A disclosure changes
// which events are visible. It never substitutes a group for an endpoint of an arrow.
function svg(tag, attrs, text) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (text != null) el.textContent = text;
  return el;
}

export function coneModel(rows, pathIds, expanded, { maxInitialNodes = 15, singleDisclosure = false, pageIndex = -1 } = {}) {
  const events = new Map(), links = new Map();
  for (const r of rows.slice(0, 128)) {
    if (!events.has(r.event)) events.set(r.event, r);
    if (r.rid != null && r.effect != null) links.set(r.rid, r);
  }
  const visible = new Set([...pathIds].filter(id => events.has(id)));
  const candidates = new Map();
  for (const r of events.values()) {
    if (r.effect == null || !events.has(r.effect)) visible.add(r.event);
  }
  for (const r of links.values()) {
    const key = JSON.stringify([r.effect, r.kind, r.guard ?? null]);
    if (!candidates.has(key)) candidates.set(key, { key, row: r, ids: new Set() });
    candidates.get(key).ids.add(r.event);
  }
  const groups = [...candidates.values()].sort((a, b) =>
    (a.row.depth ?? 0) - (b.row.depth ?? 0) || a.ids.size - b.ids.size || a.row.event - b.row.event);
  // Select whole sibling sets so a large fan-in becomes one disclosure.
  const effectiveCap = singleDisclosure
    ? (events.size <= 4 ? 4 : Math.min(3, maxInitialNodes))
    : maxInitialNodes;
  for (const group of groups) {
    if (!visible.has(group.row.effect)) continue;
    const missing = [...group.ids].filter(id => !visible.has(id));
    if (visible.size + missing.length <= effectiveCap) missing.forEach(id => visible.add(id));
  }
  const disclosures = [];
  let pages = [];
  if (singleDisclosure) {
    // Build deterministic 2-driver-per-page slices grouped by effect so every rendered page has <= 3 nodes
    // (1 effect + 1..2 causes), keeping total visible hit targets <= 12 and 0 off-screen boxes even when expanded!
    const byEffect = new Map();
    const allHidden = new Set();
    let sampleRow = null;
    for (const r of links.values()) {
      if (!events.has(r.effect) || !events.has(r.event)) continue;
      if (!visible.has(r.event)) {
        allHidden.add(r.event);
        if (!sampleRow) sampleRow = r;
      }
      if (!byEffect.has(r.effect)) byEffect.set(r.effect, new Set());
      byEffect.get(r.effect).add(r.event);
    }
    if (allHidden.size > 0 && sampleRow) {
      const effectIds = [...byEffect.keys()].sort((a, b) => (events.get(a)?.depth ?? 0) - (events.get(b)?.depth ?? 0) || a - b);
      for (const eff of effectIds) {
        const drivers = [...byEffect.get(eff)].sort((a, b) => a - b);
        for (let i = 0; i < drivers.length; i += 2) {
          pages.push({ effect: eff, drivers: drivers.slice(i, i + 2) });
        }
      }
      const hidden = [...allHidden];
      const key = '__all__';
      disclosures.push({ key, row: sampleRow, ids: allHidden, hidden, pageCount: pages.length, pageIndex });
      if (pageIndex >= 0 && pages.length > 0) {
        const activePage = pages[pageIndex % pages.length];
        visible.clear();
        visible.add(activePage.effect);
        for (const d of activePage.drivers) visible.add(d);
      }
    }
  } else {
    for (const group of groups) {
      if (!visible.has(group.row.effect)) continue;
      const hidden = [...group.ids].filter(id => !visible.has(id));
      if (!hidden.length) continue;
      disclosures.push({ ...group, hidden });
      if (expanded.has(group.key)) hidden.forEach(id => visible.add(id));
    }
  }
  return { events, visible, disclosures, pages, links: [...links.values()].filter(r => visible.has(r.event) && visible.has(r.effect)) };
}

function disclosureLabel(group, events, expanded) {
  const { row, hidden } = group;
  const edges = hidden.map(id => events.get(id).edge);
  const a = Math.min(...edges), b = Math.max(...edges);
  if (group.key === '__all__') {
    if (group.pageIndex != null && group.pageIndex >= 0 && group.pageCount > 0) {
      return `Next causes (page ${group.pageIndex + 1}/${group.pageCount} · ${events.size} events)`;
    }
    return '+' + hidden.length + ' additional causes · ' + (a === b ? 'Edge ' + a : 'Edges ' + a + '–' + b);
  }
  return (expanded ? '−' : '+') + hidden.length + ' ' + (row.kind === 'control' ? 'ctrl' : row.kind) +
    (row.guard != null ? ' @ L' + row.guard : '') + ' · ' + (a === b ? 'Edge ' + a : 'Edges ' + a + '–' + b);
}

export function renderCone(host, rows, { pathIds, focus, expanded, caption, onSelect, onExpand, canSelect, rovingFocus = false, pageIndex = -1, onPageChange = null } = {}) {
  const oldScroll = host.querySelector('.cone-scroll');
  const pathKey = [...pathIds].join(',');
  const sameView = oldScroll?.dataset.path === pathKey && oldScroll?.dataset.page === String(pageIndex);
  const scrollLeft = sameView ? oldScroll?.scrollLeft : undefined;
  const scrollTop = sameView ? oldScroll.scrollTop : 0;
  const previous = host.contains(document.activeElement) ? document.activeElement.dataset : null;
  const scrollerHadFocus = Boolean(
    rovingFocus
    && host.contains(document.activeElement)
    && (document.activeElement?.classList?.contains('cone-scroll') || String(document.activeElement?.tagName || '').toLowerCase() === 'svg')
  );
  host.replaceChildren();
  const heading = document.createElement('div');
  heading.className = 'cone-caption';
  heading.textContent = caption;
  host.append(heading);
  if (rows.length > 128) {
    const status = document.createElement('small');
    status.textContent = 'Showing first 128 rows of recorded cone';
    heading.append(status);
  }
  if (!rows.length) {
    heading.append(document.createTextNode(' · No recorded dependencies'));
    return;
  }

  const { events, visible, links, disclosures, pages } = coneModel(
    rows,
    pathIds,
    expanded,
    rovingFocus ? { maxInitialNodes: 4, singleDisclosure: true, pageIndex } : {}
  );
  const nodes = [...visible].map(id => events.get(id));
  const columns = [...new Set(nodes.map(r => r.edge))].sort((a, b) => a - b);
  // Keep each signal in a lane. Stack distinct events sharing its edge within the lane.
  const lanes = new Map();
  for (const r of nodes) {
    if (!lanes.has(r.signal)) lanes.set(r.signal, new Map());
    const cells = lanes.get(r.signal);
    if (!cells.has(r.edge)) cells.set(r.edge, []);
    cells.get(r.edge).push(r);
  }
  const availW = rovingFocus ? (host.clientWidth || 0) : 0;
  const compactFit = Boolean(rovingFocus && availW >= 360 && columns.length > 0 && columns.length <= 4 && (columns.length * 188 > availW - 8));
  const padX = compactFit ? 8 : 14;
  const pitch = compactFit ? Math.max(128, Math.floor((availW - padX * 2) / columns.length)) : 188;
  const width = compactFit ? Math.max(106, pitch - 22) : 148;
  const cardH = 49;
  const positions = new Map();
  let y = 9;
  // The first occurrence of each path signal sets its lane, from root to driver.
  const pathRank = new Map([...pathIds].map((id, i) => [id, i]));
  const signals = new Set();
  for (const id of pathRank.keys()) {
    if (visible.has(id)) signals.add(events.get(id).signal);
  }
  const laneDepth = new Map();
  for (const r of events.values()) {
    laneDepth.set(r.signal, Math.min(r.depth ?? Infinity, laneDepth.get(r.signal) ?? Infinity));
  }
  const branches = [...lanes.keys()].filter(signal => !signals.has(signal))
    .sort((a, b) => laneDepth.get(a) - laneDepth.get(b) || a.localeCompare(b));
  for (const signal of branches) signals.add(signal);
  for (const signal of signals) {
    const cells = lanes.get(signal);
    if (!cells) continue;
    for (const [edge, bucket] of cells) {
      bucket.sort((a, b) => (pathRank.get(a.event) ?? Infinity) - (pathRank.get(b.event) ?? Infinity) ||
        a.event - b.event).forEach((r, i) =>
        positions.set(r.event, { x: padX + columns.indexOf(edge) * pitch, y: y + i * (cardH + 7) }));
    }
    y += Math.max(...[...cells.values()].map(list => list.length)) * (cardH + 7) + 8;
  }

  const scroller = document.createElement('div');
  scroller.className = 'cone-scroll';
  scroller.dataset.path = pathKey;
  scroller.dataset.page = String(pageIndex);
  if (rovingFocus) {
    scroller.setAttribute('tabindex', '0');
    scroller.setAttribute('role', 'group');
    scroller.setAttribute('aria-label', caption || 'Causal cone');
  }
  const canvas = svg('svg', { width: columns.length * pitch, height: y, role: 'presentation', ...(rovingFocus ? {} : { role: 'group', 'aria-label': caption }) });
  const defs = svg('defs', {});
  for (const kind of ['control', 'data']) {
    const marker = svg('marker', { id: 'cone-tip-' + kind, markerWidth: 7, markerHeight: 7,
      refX: 6, refY: 3.5, orient: 'auto', markerUnits: 'userSpaceOnUse' });
    marker.append(svg('path', { d: 'M0 0 L7 3.5 L0 7 Z', class: kind === 'control' ? 'dg-head ctrl' : 'dg-head' }));
    defs.append(marker);
  }
  canvas.append(defs);
  const axis = svg('svg', { width: columns.length * pitch, height: 24, class: 'cone-axis', 'aria-hidden': true });
  columns.forEach((edge, i) => {
    const x = padX + i * pitch + width / 2;
    canvas.append(svg('line', { x1: x, y1: 0, x2: x, y2: y - 8, class: 'dg-grid' }));
    axis.append(svg('text', { x, y: 17, 'text-anchor': 'middle', class: 'dg-axis' }, 'Edge ' + edge));
  });

  const offsets = new Map();
  for (const link of links) {
    const a = positions.get(link.event), b = positions.get(link.effect);
    const key = link.event + ':' + link.effect;
    const index = offsets.get(key) || 0;
    offsets.set(key, index + 1);
    const spread = index % 2 ? -Math.ceil(index / 2) : index / 2;
    const ay = a.y + cardH / 2 + spread * 4, by = b.y + cardH / 2 + spread * 4;
    const ax = a.x + width, bx = b.x === a.x ? b.x + width : b.x;
    const bend = b.x === a.x ? ax + 17 + index * 3 : (ax + bx) / 2 + spread * 5;
    const arc = svg('path', { d: 'M' + ax + ' ' + ay + ' C' + bend + ' ' + ay + ' ' + bend + ' ' + by + ' ' + bx + ' ' + by,
      class: 'dg-arrow ' + link.kind, 'data-rid': link.rid,
      'marker-end': 'url(#cone-tip-' + (link.kind === 'control' ? 'control' : 'data') + ')' });
    arc.append(svg('title', {}, link.kind + ' · ' + link.signal + ' → ' + events.get(link.effect).signal +
      (link.guard == null ? '' : ' · L' + link.guard)));
    canvas.append(arc);
  }

  for (const r of nodes) {
    const { x, y } = positions.get(r.event);
    const source = r.line == null ? 'No recorded source line' : 'L' + r.line;
    const value = r.value ?? '?';
    const title = r.signal + ' = ' + value + ' · Edge ' + r.edge + ' · ' + source + ' · Event ' + r.event +
      (r.event_kind ? ' · ' + r.event_kind : '') + (r.expected == null ? '' : ' · Expected ' + r.expected);
    const interactive = canSelect(r.event);
    const node = svg('g', { class: 'cone-node' + (r.event_kind === 'pin_mismatch' ? ' pin' : '') +
      (focus === r.event ? ' focus' : ''), 'data-event': r.event, 'aria-label': title,
      role: interactive ? (rovingFocus ? 'graphics-symbol' : 'button') : 'group',
      ...(interactive && !rovingFocus ? { tabindex: 0 } : {}) });
    node.append(svg('title', {}, title), svg('rect', { x, y, width, height: cardH, rx: 5 }));
    const textLimit = Math.floor((width - 18) / 7);
    const short = s => String(s).length > textLimit ? String(s).slice(0, textLimit - 1) + '…' : s;
    node.append(svg('text', { x: x + 9, y: y + 14, class: 'cone-signal' }, short(r.signal)),
      svg('text', { x: x + 9, y: y + 29 }, short(value)),
      svg('text', { x: x + width - 7, y: y + 42, class: 'cone-edge', 'text-anchor': 'end' },
        r.line == null ? '' : 'Edge ' + r.edge),
      svg('text', { x: x + 9, y: y + 42, class: 'cone-source' }, source));
    if (interactive) {
      node.addEventListener('click', () => onSelect(r.event));
      node.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(r.event); }
      });
    }
    canvas.append(node);
  }

  if (rovingFocus) {
    scroller.addEventListener('keydown', e => {
      if (e.key === 'PageDown' && pages.length > 0 && onPageChange) {
        e.preventDefault();
        onPageChange(pageIndex + 1 >= pages.length ? -1 : pageIndex + 1);
        return;
      }
      if (e.key === 'PageUp' && pages.length > 0 && onPageChange) {
        e.preventDefault();
        onPageChange(pageIndex <= 0 ? (pageIndex < 0 ? pages.length - 1 : -1) : pageIndex - 1);
        return;
      }
      if (e.key === 'Escape' && pageIndex >= 0 && onPageChange) {
        e.preventDefault();
        onPageChange(-1);
        return;
      }
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const selectable = nodes.filter(r => canSelect(r.event)).sort((a, b) => a.event - b.event);
      if (!selectable.length) return;
      e.preventDefault();
      const found = selectable.findIndex(r => r.event === focus);
      const next = found < 0
        ? (e.key === 'ArrowRight' ? selectable[0] : selectable[selectable.length - 1])
        : selectable[(found + (e.key === 'ArrowRight' ? 1 : -1) + selectable.length) % selectable.length];
      if (next) onSelect(next.event);
    });
  }

  if (disclosures.length) {
    const strip = document.createElement('div');
    strip.className = 'cone-disclosures';
    const list = rovingFocus ? disclosures.slice(0, 1) : disclosures;
    for (const g of list) {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'btn xs'; btn.dataset.group = g.key;
      btn.textContent = disclosureLabel(g, events, expanded.has(g.key));
      btn.title = g.key === '__all__'
        ? 'Cycle paginated additional causes (PageUp/PageDown or click; Escape returns to path)'
        : 'Drivers of ' + events.get(g.row.effect).signal + ' at Edge ' + events.get(g.row.effect).edge;
      btn.setAttribute('aria-label', btn.title + ', ' + btn.textContent);
      btn.setAttribute('aria-expanded', String(g.key === '__all__' ? pageIndex >= 0 : expanded.has(g.key)));
      btn.onclick = () => {
        if (g.key === '__all__' && onPageChange) {
          onPageChange(pageIndex + 1 >= (g.pageCount || 1) ? -1 : pageIndex + 1);
        } else {
          onExpand(g.key);
        }
      };
      strip.append(btn);
    }
    host.append(strip);
  }
  host.append(scroller); scroller.append(axis, canvas);
  const selected = positions.get(nodes.find(r => r.event_kind === 'pin_mismatch')?.event) || positions.get(focus);
  scroller.scrollLeft = scrollLeft ?? (selected ? selected.x - (scroller.clientWidth - width) / 2 : 0);
  scroller.scrollTop = scrollTop;
  if (scrollerHadFocus) scroller.focus({ preventScroll: true });
  else if (previous?.event != null) canvas.querySelector('[data-event="' + CSS.escape(previous.event) + '"]')?.focus({ preventScroll: true });
  else if (previous?.group != null) host.querySelector('[data-group="' + CSS.escape(previous.group) + '"]')?.focus({ preventScroll: true });
}
