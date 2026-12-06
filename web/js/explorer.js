// The canvas projects live Relate query rows. IDs are scoped to a column so an
// output and a testcase with the same name can never share a selection.
import { coneModel } from './cone.js';

const columns = ['1. Failing tests', '2. Output pins', '3. Causal signals', '4. RTL statements'];
const signalId = signal => 'signal:' + signal;
const key = (a, b, c) => JSON.stringify([a, b, c]);
const sumFails = rows => rows.reduce((sum, row) => sum + row.fails, 0);
const distinct = values => [...new Set(values)];
const shorten = (text, limit) => text.length > limit ? text.slice(0, limit - 1) + '…' : text;
const causal = edge => edge.kind !== 'AT' && edge.kind !== 'ROOT_EVENT';

function edge(src, dst, kind, row, receipt) {
  return { ...row, type: 'edge', id: key(src.id, dst.id, row.rid ?? kind),
    src: src.id, dst: dst.id, kind, receipt, signal: src.signal,
    title: src.title + ' → ' + dst.title };
}

// Find a route to the current frontier, favoring the path supported by the
// most failures at its weakest link. Shorter paths break ties.
function route(start, frontier, flows) {
  const queue = [{ signal: start, path: [], support: Infinity }], visited = new Set();
  while (queue.length) {
    queue.sort((a, b) => b.support - a.support || a.path.length - b.path.length);
    const { signal, path, support } = queue.shift();
    if (frontier.has(signal)) return path;
    if (visited.has(signal)) continue;
    visited.add(signal);
    for (const flow of flows) {
      if (flow.src_signal === signal && !visited.has(flow.dst_signal)) {
        queue.push({ signal: flow.dst_signal, path: [...path, flow], support: Math.min(support, flow.fails) });
      }
    }
  }
  return null;
}

export function suiteModel(suite, focus) {
  const { groups, roots, flows, lines, signals, receipts } = suite;
  const nodes = [], edges = [];
  const pins = new Set(groups.map(r => r.pin)), visible = new Set(pins);
  const support = new Map(signals.map(r => [r.signal, r]));
  const byKey = new Map();
  for (const [list, receipt] of [[roots, receipts.roots], [flows, receipts.flows]]) {
    for (const r of list) byKey.set(key(r.src_signal, r.dst_signal, r.kind), { ...r, receipt });
  }
  const allFlows = [...byKey.values()];
  const addRoute = signal => {
    const path = route(signal, visible, allFlows);
    if (!path || visible.size + path.length > pins.size + 8) return false;
    for (const row of path.toReversed()) visible.add(row.src_signal);
    return true;
  };
  if (focus?.signal) addRoute(focus.signal);

  // Reserve room for the strongest converging data operands and their route
  // to a pin before filling the remaining slots with direct drivers.
  const inputs = new Map();
  for (const row of allFlows.filter(r => r.kind === 'data').sort((a, b) => b.fails - a.fails)) {
    if (!inputs.has(row.dst_signal)) inputs.set(row.dst_signal, []);
    inputs.get(row.dst_signal).push(row);
  }
  const sumDiff = rows => rows.reduce((sum, row) => sum + (row.diff_fails || 0), 0);
  const bridges = [...inputs].filter(([s, list]) => !pins.has(s) && list.length >= 2)
    .sort((a, b) => sumDiff(b[1].slice(0, 2)) - sumDiff(a[1].slice(0, 2)) || sumFails(b[1].slice(0, 2)) - sumFails(a[1].slice(0, 2)));
  for (const [signal, operands] of bridges) {
    if (!addRoute(signal)) continue;
    operands.slice(0, 2).forEach(row => addRoute(row.src_signal));
    break;
  }
  const guard = roots.find(row => row.kind === 'control');
  if (guard) addRoute(guard.src_signal);
  for (const row of roots) addRoute(row.src_signal);
  for (const row of flows) addRoute(row.src_signal);

  const idNodes = new Map();
  for (const signal of visible) {
    const pin = pins.has(signal), pinGroups = groups.filter(r => r.pin === signal);
    const first = pinGroups[0], row = support.get(signal);
    const test_list = pin ? distinct(pinGroups.map(r => r.test)) : row.test_list;
    const fails = pin ? sumFails(pinGroups) : row.fails;
    const node = { ...row, id: signalId(signal), title: signal, signal, type: pin ? 'pin' : 'signal',
      col: pin ? 1 : 2, fails, test_list, tests: test_list.length,
      sample_obs: pin ? first.first_obs : row.sample_obs, sample_event: pin ? first.sample_root : row.sample_event,
      receipt: pin ? receipts.groups : receipts.signals,
      sub: fails + (fails === 1 ? ' failing check' : ' failing checks') };
    nodes.push(node);
    idNodes.set(signal, node);
  }
  for (const row of groups) {
    const node = { ...row, id: key('group', row.test, row.pin), type: 'group', col: 0, title: row.test,
      signal: row.pin, tests: 1, test_list: [row.test], sample_obs: row.first_obs,
      sample_event: row.sample_root, receipt: receipts.groups, sub: row.pin,
      metric: row.fails + ' failing · Edge ' + row.first_edge };
    nodes.push(node);
    edges.push(edge(node, idNodes.get(row.pin), 'ROOT_EVENT', node, receipts.groups));
  }
  // An aggregated signal graph can contain feedback across clock edges.
  // Keep its best-supported links without drawing cycles or a dense mesh.
  const ranked = allFlows.filter(r => visible.has(r.src_signal) && visible.has(r.dst_signal))
    .sort((a, b) => b.fails - a.fails || Number(b.kind === 'data') - Number(a.kind === 'data'));
  const kept = new Map();
  function keep(row) {
    if (!row || kept.has(key(row.src_signal, row.dst_signal, row.kind))) return;
    if (route(row.dst_signal, new Set([row.src_signal]), [...kept.values()])) return;
    kept.set(key(row.src_signal, row.dst_signal, row.kind), row);
  }
  // Preserve a route from every driver to an output, including the direct
  // root links that may have fallen below the suite-wide top-48 cutoff.
  const connected = new Set(pins);
  for (const signal of visible) {
    const path = route(signal, connected, ranked);
    if (path) for (const row of path.toReversed()) { keep(row); connected.add(row.src_signal); }
  }
  for (const r of roots) keep(ranked.find(f => f.src_signal === r.src_signal && f.dst_signal === r.dst_signal && f.kind === r.kind));
  for (const row of ranked) {
    if (kept.size >= visible.size + 3) break;
    keep(row);
  }
  for (const row of kept.values()) {
    edges.push(edge(idNodes.get(row.src_signal), idNodes.get(row.dst_signal), row.kind, row, row.receipt));
  }

  const linked = lines.filter(r => visible.has(r.signal));
  const firstPerSignal = [...new Map(linked.toReversed().map(r => [r.signal, r])).values()];
  const priority = new Set(firstPerSignal);
  const candidates = [...linked].sort((a, b) => Number(b.line === focus?.line) - Number(a.line === focus?.line) ||
    Number(priority.has(b)) - Number(priority.has(a)));
  const lineNodes = new Map();
  for (const row of candidates) {
    // A signal/line row is the unit of measured support in this query.
    const id = key('line', row.signal, row.line);
    if (lineNodes.size >= 8 || lineNodes.has(id)) continue;
    const node = { ...row, id, type: 'line', col: 3, title: 'L' + row.line,
      sub: row.code.trim(), metric: row.fails + ' fail · ' + row.pass_reads + ' pass', receipt: receipts.lines };
    nodes.push(node);
    lineNodes.set(id, node);
    edges.push(edge(idNodes.get(row.signal), node, 'AT', row, receipts.lines));
  }
  return { nodes, edges, columns, disclosures: [], totalFails: sumFails(groups) };
}

export function eventModel(cone, obs, path, expanded) {
  const { rows, receipt } = cone;
  const { events, visible, disclosures, links } = coneModel(rows, path, expanded);
  const ticks = distinct([...visible].map(id => events.get(id).edge)).sort((a, b) => a - b);
  const nodes = [], byId = new Map();
  for (const id of visible) {
    const row = events.get(id);
    const node = { ...row, id: 'event:' + id, type: 'event', title: row.signal,
      receipt: row.receipt ?? receipt, fails: 1, tests: 1, test_list: [obs.test], sample_obs: obs.n, sample_event: id,
      sub: row.value ?? '?', metric: 'Edge ' + row.edge + (row.line == null ? '' : ' · L' + row.line) };
    nodes.push(node);
    byId.set(id, node);
  }
  const edges = links.map(row => {
    const src = byId.get(row.event), dst = byId.get(row.effect);
    return edge(src, dst, row.kind, { ...src, ...row, line: src.line }, row.receipt ?? receipt);
  });
  // Keep simultaneous events in adjacent columns. A taller column for an
  // expanded guard set uses the canvas height without spreading the check
  // across dozens of narrow clock columns at Fit.
  const rowsPerColumn = 14;
  const headers = [];
  for (const t of ticks) {
    const atTick = nodes.filter(n => n.edge === t).sort((a, b) => b.depth - a.depth || a.event - b.event);
    for (let i = 0; i < atTick.length; i += rowsPerColumn) {
      atTick.slice(i, i + rowsPerColumn).forEach(node => { node.col = headers.length; });
      headers.push('Edge ' + t);
    }
  }
  return { nodes, edges, disclosures, totalFails: 1, columns: headers };
}

const suiteWidths = [153, 146, 160, 199];
const cardWidth = (mode, col) => mode === 'suite' ? suiteWidths[col] : 158;
const cardHeight = node => node.metric ? 57 : 43;
const fitPadding = 56;
const trackPitch = 10;

const riserOffset = (lane, pitch) => 18 + lane * pitch;

function placeCards(model, mode, faces, gutters, lanePitch) {
  const cols = model.columns.map((_, i) => model.nodes.filter(n => n.col === i));
  const widths = cols.map((_, col) => cardWidth(mode, col));
  if (mode === 'suite') {
    const owners = [...cols[1], ...cols[2]].map(n => n.signal);
    cols[3].sort((a, b) => owners.indexOf(a.signal) - owners.indexOf(b.signal));
  }
  for (const n of model.nodes) n.h = cardHeight(n);
  if (mode === 'event') {
    for (const face of faces.values()) {
      const { node } = face[0];
      node.h = Math.max(node.h, 10 + (face.length - 1) * lanePitch);
    }
  }
  const occupied = cols.map(col => col.reduce((total, n) => total + n.h, 0));
  const height = Math.max(343, ...occupied.map((used, i) => used + 13 * cols[i].length));
  const bankWidth = bank => bank.length ? riserOffset(bank.length - 1, lanePitch) : 0;
  let x = 0;
  const headers = cols.map((col, i) => {
    const header = { x, w: widths[i], title: model.columns[i] };
    const gap = Math.min(27, (height - occupied[i]) / Math.max(1, col.length));
    let y = (height - occupied[i] - gap * (col.length - 1)) / 2;
    for (const node of col) {
      Object.assign(node, { x, y, w: widths[i] });
      y += node.h + gap;
    }
    const { left, right } = gutters[i];
    x += widths[i] + Math.max(i === 2 ? 82 : 44, bankWidth(left) + bankWidth(right) + Math.max(16, lanePitch));
    return header;
  });
  const last = headers.at(-1);
  return { height, headers, w: last ? last.x + last.w + 10 : 170 };
}

export function layout(model, mode, viewport) {
  const byId = new Map(model.nodes.map(n => [n.id, n]));
  const faces = new Map(), gutters = model.columns.map(() => ({ left: [], right: [] }));
  const longEdges = [];
  for (const e of model.edges) {
    const a = byId.get(e.src), b = byId.get(e.dst);
    const skipsColumn = Math.abs(a.col - b.col) > 1;
    if (skipsColumn) longEdges.push(e);
    for (const [node, other, end] of [[a, b, 'start'], [b, a, 'end']]) {
      const right = node.col <= other.col;
      const face = key(node.id, right, 'face');
      const port = { node, other, e, end };
      if (!faces.has(face)) faces.set(face, []);
      faces.get(face).push(port);
      if (skipsColumn) {
        const bank = right ? gutters[node.col].left : gutters[node.col - 1].right;
        bank.push(port);
      }
    }
  }
  // Reserve ten screen pixels per horizontal track at Fit. Keep space
  // for the cards even when the viewport cannot fit every track at that pitch.
  const natural = placeCards(model, mode, faces, gutters, 8);
  const availableWidth = Math.max(1, viewport.width - fitPadding);
  const availableHeight = Math.max(1, viewport.height - fitPadding);
  const fixedHeight = 21 + 16 + natural.height + 16;
  const scale = Math.min(1, availableWidth / natural.w,
    Math.max(availableHeight / 5, availableHeight - longEdges.length * trackPitch) / fixedHeight);
  // At low Fit scales a pair of non-scaling strokes can fill a whole
  // gutter lane. Widen the banks and card faces together to keep them distinct.
  const lanePitch = longEdges.length ? Math.max(8, 3.5 / scale) : 8;
  const { height, headers, w } = lanePitch > 8 ? placeCards(model, mode, faces, gutters, lanePitch) : natural;
  const pitch = trackPitch / Math.min(scale, availableWidth / w);
  const top = [], bottom = [];
  for (const e of longEdges) {
    const a = byId.get(e.src), b = byId.get(e.dst);
    const midpoint = (a.y + a.h / 2 + b.y + b.h / 2) / 2;
    const above = mode === 'suite' || midpoint <= height / 2;
    const span = a.col < b.col ? b.x - a.x - a.w : a.x - b.x - b.w;
    e.track = { above, span, midpoint };
    (above ? top : bottom).push(e.track);
  }

  const topBand = 16 + top.length * pitch, botBand = 16 + bottom.length * pitch;
  const cardTop = 21 + topBand;
  model.nodes.forEach(n => { n.y += cardTop; });
  for (const corridor of [top, bottom]) {
    corridor.sort((a, b) => a.span - b.span ||
      (a.midpoint - b.midpoint) * (a.above ? -1 : 1));
    corridor.forEach((track, i) => {
      track.y = track.above ? cardTop - (i + 1) * pitch : cardTop + height + (i + 1) * pitch;
    });
  }

  // Give every endpoint in a gutter its own riser. The outer tracks take
  // the risers nearest a shared card, so their bends nest in port order.
  for (const { left, right } of gutters) {
    for (const bank of [left, right]) {
      bank.sort((a, b) => Number(b.e.track.above) - Number(a.e.track.above) ||
        ((a.node.y - b.node.y) || (a.e.track.y - b.e.track.y)) * (a.e.track.above ? 1 : -1));
      bank.forEach(({ e, end }, lane) => { e.track[end] = riserOffset(lane, lanePitch); });
    }
  }

  // Place above/below ports at the corresponding ends of a face. The
  // outermost track gets the outermost port even when arrows share a card.
  const portOrder = ({ e, other }) => e.track?.y ?? other.y + other.h / 2;
  for (const face of faces.values()) {
    face.sort((a, b) => portOrder(a) - portOrder(b) || a.other.x - b.other.x);
    face.forEach(({ e, node, end }, i) => {
      e[end] = node.y + (face.length === 1 ? node.h / 2 : 5 + (node.h - 10) * i / (face.length - 1));
    });
  }
  return { headers, w, h: cardTop + height + botBand };
}

function trackPath(track, ax, ay, bx, by) {
  const dir = Math.sign(bx - ax), dy = track.above ? -1 : 1;
  const sx = ax + dir * track.start, tx = bx - dir * track.end, y = track.y;
  const r = Math.min(18, Math.abs(y - ay) / 2, Math.abs(y - by) / 2);
  return `M ${ax} ${ay} H ${sx - dir * r} Q ${sx} ${ay} ${sx} ${ay + dy * r}
    V ${y - dy * r} Q ${sx} ${y} ${sx + dir * r} ${y} H ${tx - dir * r}
    Q ${tx} ${y} ${tx} ${y - dy * r} V ${by + dy * r}
    Q ${tx} ${by} ${tx + dir * r} ${by} H ${bx}`;
}

let dagreModule, elkInstance;

// Vendor engines receive independent card geometry. The semantic model remains
// available for selection while an asynchronous layout is in flight.
function sizedCards(model, mode) {
  return model.nodes.map(n => ({ ...n, w: n.w ?? cardWidth(mode, n.col), h: n.h ?? cardHeight(n) }));
}

function customLayout(model, mode, viewport, visibleEdges) {
  const nodes = model.nodes.map(n => ({ ...n }));
  const edges = model.edges.map(e => ({ ...e }));
  const bounds = layout({ ...model, nodes, edges }, mode, viewport);
  const byId = new Map(nodes.map(n => [n.id, n]));
  const drawn = new Set(visibleEdges.map(e => e.id));
  const edgePaths = new Map();
  let sideLane = 0;
  for (const e of edges) {
    if (!drawn.has(e.id)) continue;
    const a = byId.get(e.src), b = byId.get(e.dst);
    const ax = a.x + (a.x > b.x ? 0 : a.w), bx = b.x + (a.x >= b.x ? b.w : 0);
    const bend = a.col === b.col ? ax + 18 + 6 * (sideLane++ % 5) : (ax + bx) / 2;
    const d = e.track ? trackPath(e.track, ax, e.start, bx, e.end) :
      `M${ax} ${e.start} C${bend} ${e.start} ${bend} ${e.end} ${bx} ${e.end}`;
    edgePaths.set(e.id, d);
  }
  return { ...bounds, nodes, edgePaths, badgePoints: new Map() };
}

const distance = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
const lerp = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const xy = p => `${p.x} ${p.y}`;

function roundedPolyline(points, radius) {
  // Degenerate waypoints can occur where an ELK port meets a bend.
  const path = points.filter((p, i) => !i || distance(p, points[i - 1]) > 0);
  let d = 'M' + xy(path[0]);
  for (let i = 1; i < path.length - 1; i++) {
    const prev = path[i - 1], corner = path[i], next = path[i + 1];
    const before = distance(prev, corner), after = distance(next, corner);
    const r = Math.min(radius, before / 2, after / 2);
    d += ' L' + xy(lerp(corner, prev, r / before)) +
      ' Q' + xy(corner) + ' ' + xy(lerp(corner, next, r / after));
  }
  return d + ' L' + xy(path.at(-1));
}

// Prefer the middle of the longest straight run, moving along it or to the
// next run when a card or another badge occupies that spot. Reserve short
// routes first because their labels have the fewest alternative positions.
function routeBadges(nodes, edges, routes) {
  const occupied = [...nodes], badgePoints = new Map();
  const candidates = edges.map(edge => {
    const runs = routes.get(edge.id).flatMap(points => points.slice(1).map((b, i) =>
      ({ a: points[i], b, length: distance(points[i], b) }))).sort((a, b) => b.length - a.length);
    return { edge, runs };
  }).sort((a, b) => a.runs[0].length - b.runs[0].length);
  for (const { edge, runs } of candidates) {
    const w = (String(edge.fails).length + 1) * 7 + 8;
    let placed = false;
    for (const run of runs) {
      const steps = Math.max(1, Math.ceil(run.length / 4));
      for (let i = 0; i < steps; i++) {
        const t = .5 + Math.ceil(i / 2) * (i % 2 ? -1 : 1) / steps;
        const p = lerp(run.a, run.b, t), x = p.x - w / 2, y = p.y - 8.5;
        if (occupied.some(b => x < b.x + b.w && x + w > b.x && y < b.y + b.h && y + 17 > b.y)) continue;
        badgePoints.set(edge.id, p);
        occupied.push({ x, y, w, h: 17 });
        placed = true;
        break;
      }
      if (placed) break;
    }
  }
  return badgePoints;
}

function routedLayout(model, nodes, routes, radius, headers, w, h) {
  const edgePaths = new Map();
  for (const [id, sections] of routes) {
    edgePaths.set(id, sections.map(points => roundedPolyline(points, radius)).join(' '));
  }
  return { nodes, edgePaths, badgePoints: routeBadges(nodes, model.edges, routes), headers, w, h };
}

async function dagreLayout(model, mode) {
  dagreModule ??= import('../vendor/dagre/dagre.mjs');
  const dagre = await dagreModule;
  const graph = new dagre.graphlib.Graph({ multigraph: true });
  graph.setGraph({ rankdir: 'LR', ranksep: mode === 'suite' ? 68 : 54, nodesep: 24, edgesep: 16,
    marginx: 24, marginy: 28, ranker: 'network-simplex' });
  const nodes = sizedCards(model, mode);
  for (const n of nodes) graph.setNode(n.id, { width: n.w, height: n.h });
  for (const e of model.edges) graph.setEdge(e.src, e.dst, {}, e.id);
  dagre.layout(graph);
  for (const n of nodes) {
    const pos = graph.node(n.id);
    n.x = pos.x - n.w / 2;
    n.y = pos.y - n.h / 2;
  }
  const routes = new Map(model.edges.map(e => [e.id, [graph.edge(e.src, e.dst, e.id).points]]));
  return routedLayout(model, nodes, routes, 10, [], graph.graph().width, graph.graph().height);
}

async function elkLayout(model, mode) {
  elkInstance ??= import('../vendor/elk/elk.mjs').then(({ default: ELK }) => new ELK());
  const elk = await elkInstance;
  const nodes = sizedCards(model, mode);
  // Custom can split a tall clock edge into several adjacent columns. In
  // ELK each clock edge is one partition, including after a disclosure opens.
  const titles = mode === 'event' ? distinct(model.columns) : model.columns;
  if (titles.length !== model.columns.length) {
    const byTitle = new Map(titles.map((title, i) => [title, i]));
    for (const n of nodes) n.col = byTitle.get(model.columns[n.col]);
  }
  // Seed distinct, nonoverlapping x ranges for interactive layer assignment.
  // ELK still computes the final coordinates, node order, ports and all bends.
  const stride = Math.max(...nodes.map(n => n.w)) + 1;
  const children = nodes.map(n => ({ id: n.id, x: 2 * n.col * stride, width: n.w, height: n.h,
    layoutOptions: { 'elk.partitioning.partition': String(n.col) } }));
  const columnsById = new Map(nodes.map(n => [n.id, n.col]));
  const edges = [], returnLegs = new Map();
  for (const e of model.edges) {
    const col = columnsById.get(e.src);
    if (col !== columnsById.get(e.dst)) {
      edges.push({ id: e.id, sources: [e.src], targets: [e.dst] });
      continue;
    }
    // A direct link within a tier forces ELK Layered to create another
    // layer. Route both ends via a zero-size junction in the gutter so the
    // cards stay aligned. Its opposite ports meet at exactly one point.
    const joint = 'junction:' + e.id, leg = 'return:' + e.id;
    children.push({ id: joint, x: (2 * col + 1) * stride, width: 0, height: 0,
      layoutOptions: { 'elk.partitioning.partition': String(col), 'elk.portConstraints': 'FIXED_SIDE' },
      ports: ['NORTH', 'SOUTH'].map(side => ({ id: joint + side, layoutOptions: { 'elk.port.side': side } })) });
    edges.push({ id: e.id, sources: [e.src], targets: [joint + 'NORTH'] },
      { id: leg, sources: [e.dst], targets: [joint + 'SOUTH'] });
    returnLegs.set(e.id, leg);
  }
  const result = await elk.layout({
    id: 'graph',
    layoutOptions: {
      'elk.algorithm': 'layered', 'elk.direction': 'RIGHT', 'elk.edgeRouting': 'ORTHOGONAL',
      'elk.layered.spacing.nodeNodeBetweenLayers': mode === 'suite' ? '64' : '52',
      'elk.layered.layering.strategy': 'INTERACTIVE',
      'elk.spacing.nodeNode': '24', 'elk.spacing.edgeEdge': '12', 'elk.spacing.edgeNode': '16',
      'elk.layered.spacing.edgeEdgeBetweenLayers': '12', 'elk.layered.spacing.edgeNodeBetweenLayers': '16',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
      'elk.partitioning.activate': 'true', 'elk.separateConnectedComponents': 'false',
      'elk.padding': '[top=38,left=12,bottom=12,right=12]',
    },
    children, edges,
  });
  const positions = new Map(result.children.map(n => [n.id, n]));
  for (const n of nodes) {
    const { x, y } = positions.get(n.id);
    Object.assign(n, { x, y });
  }
  const headers = titles.flatMap((title, col) => {
    const cards = nodes.filter(n => n.col === col);
    if (!cards.length) return [];
    const x = Math.min(...cards.map(n => n.x));
    return [{ title, x, w: Math.max(...cards.map(n => n.x + n.w)) - x }];
  });
  const routes = new Map(result.edges.map(e => [e.id,
    e.sections.map(s => [s.startPoint, ...(s.bendPoints || []), s.endPoint])]));
  for (const [id, leg] of returnLegs) {
    const outward = routes.get(id)[0], returning = routes.get(leg)[0].toReversed();
    // The common junction is collinear with its two opposing port leads.
    routes.set(id, [[...outward.slice(0, -1), ...returning.slice(1)]]);
    routes.delete(leg);
  }
  return routedLayout(model, nodes, routes, 6, headers, result.width, result.height);
}

export function computeLayout(model, mode, engine, viewport = { width: 900, height: 600 }, visibleEdges = model.edges) {
  if (engine === 'custom') return customLayout(model, mode, viewport, visibleEdges);
  if (!model.nodes.length) return { nodes: [], edgePaths: new Map(), badgePoints: new Map(), headers: [], w: 170, h: 100 };
  if (engine === 'dagre') return dagreLayout(model, mode);
  if (engine === 'elk') return elkLayout(model, mode);
  throw new Error('Unknown graph layout: ' + engine);
}

// Compute directed reachability separately in each direction. Source-line
// and testcase attachments anchor a traversal but never bridge two otherwise
// unrelated branches through a common pin.
export function neighborhood(model, selection) {
  const nodes = new Set(), edges = new Set();
  if (!selection) return { nodes, edges };
  const byId = new Map(model.nodes.map(n => [n.id, n]));
  const causalEdges = model.edges.filter(causal);
  const addEdge = e => { edges.add(e.id); nodes.add(e.src); nodes.add(e.dst); };
  function walk(ids, forward) {
    const pending = [...ids], seen = new Set(pending);
    while (pending.length) {
      const id = pending.pop();
      nodes.add(id);
      for (const e of causalEdges) {
        const [from, to] = forward ? [e.src, e.dst] : [e.dst, e.src];
        if (from !== id) continue;
        addEdge(e);
        if (!seen.has(to)) { seen.add(to); pending.push(to); }
      }
    }
  }
  const picked = selection.type === 'edge' ? selection : null;
  if (picked && causal(picked)) {
    addEdge(picked); walk([picked.src], false); walk([picked.dst], true);
  } else {
    const anchor = picked ? byId.get(picked.kind === 'AT' ? picked.dst : picked.src) : selection;
    nodes.add(anchor.id);
    const ids = [anchor.id];
    for (const e of model.edges) {
      if (e.kind === 'AT' && e.dst === anchor.id) { addEdge(e); ids.push(e.src); }
      if (e.kind === 'ROOT_EVENT' && e.src === anchor.id) { addEdge(e); ids.push(e.dst); }
    }
    walk(ids, true); walk(ids, false);
  }
  for (const e of model.edges) {
    if (e.kind === 'AT' && nodes.has(e.src) && selection.type !== 'line' && picked?.kind !== 'AT') addEdge(e);
    if (e.kind === 'ROOT_EVENT' && nodes.has(e.dst) && selection.type !== 'group' && picked?.kind !== 'ROOT_EVENT') addEdge(e);
  }
  return { nodes, edges };
}

function svg(name, attrs, text) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  if (text != null) el.textContent = text;
  return el;
}

function drawGraph(canvas, model, bounds, mode, select) {
  const items = new Map();
  const defs = svg('defs', {});
  canvas.replaceChildren(defs);
  for (const kind of distinct(model.edges.map(e => e.kind))) {
    const marker = svg('marker', { id: 'gx-tip-' + kind, viewBox: '0 0 8 8', markerWidth: 8,
      markerHeight: mode === 'event' ? 5 : 8, preserveAspectRatio: 'none', refX: 7.5, refY: 4, orient: 'auto', markerUnits: 'userSpaceOnUse' });
    marker.append(svg('path', { d: 'M0 0 L8 4 L0 8 Z', class: 'gx-tip', 'data-kind': kind }));
    defs.append(marker);
  }
  for (const col of bounds.headers) {
    canvas.append(svg('text', { x: col.x, y: 13, class: 'gx-column' }, col.title),
      svg('line', { x1: col.x, y1: 21, x2: col.x + col.w, y2: 21, class: 'gx-rule' }));
  }
  function interactive(item, cls, label) {
    const g = svg('g', { role: 'button', tabindex: 0, class: cls, 'data-id': item.id,
      'aria-pressed': false, 'aria-label': label });
    g.append(svg('title', {}, label));
    g.addEventListener('click', () => select(item));
    g.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(item); }
    });
    items.set(item.id, g);
    return g;
  }
  const badges = [];
  const weights = svg('g', { 'aria-hidden': true });
  const intersects = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
  for (const e of model.edges) {
    const label = e.fails + 'f';
    const g = interactive(e, 'gx-edge', e.title + ' · ' + e.kind + ' · ' + label + ', ' + e.fails +
      (e.fails === 1 ? ' failing check' : ' failing checks'));
    g.dataset.kind = e.kind;
    if (mode === 'suite') g.style.setProperty('--gx-stroke', (1.4 + 2.8 * e.fails / model.totalFails) + 'px');
    const d = bounds.edgePaths.get(e.id);
    const path = svg('path', { d, class: 'gx-link', 'marker-end': 'url(#gx-tip-' + e.kind + ')' });
    g.append(path, svg('path', { d, class: 'gx-flow' }), svg('path', { d, class: 'gx-hit' }));
    canvas.append(g);
    const w = label.length * 7 + 6;
    let mid = bounds.badgePoints.get(e.id);
    if (!mid) {
      const length = path.getTotalLength();
      mid = path.getPointAtLength(length / 2);
      for (const fraction of [.5, .42, .58, .32, .68, .23, .77]) {
        const point = path.getPointAtLength(length * fraction);
        const box = { x: point.x - w / 2 - 1, y: point.y - 8, w: w + 2, h: 16 };
        if (badges.some(prev => intersects(box, prev)) || bounds.nodes.some(n => intersects(n, box))) continue;
        badges.push(box);
        mid = point;
        break;
      }
    }
    g.append(svg('circle', { class: 'gx-target', cx: mid.x, cy: mid.y, r: 12.5, fill: 'transparent' }));
    const badge = svg('g', { class: 'gx-weight', 'data-id': e.id, 'data-kind': e.kind,
      transform: 'translate(' + mid.x + ',' + mid.y + ')' });
    badge.append(svg('rect', { x: -w / 2, y: -7.5, width: w, height: 15, rx: 4 }),
      svg('text', { x: 0, y: 3.5, 'text-anchor': 'middle' }, label));
    weights.append(badge);
  }
  // Paint the labels above every curve, including those that cross a badge.
  canvas.append(weights);
  for (const n of bounds.nodes) {
    const title = shorten(n.title, Math.floor((n.w - 17) / 8));
    const subtitle = shorten(String(n.sub ?? ''), Math.floor((n.w - 17) / 7.2));
    const fullLabel = [n.title, n.sub, n.metric].filter(Boolean).join(', ');
    const g = interactive(n, 'gx-node', fullLabel);
    g.setAttribute('aria-label', [title, subtitle, n.metric].filter(Boolean).join(', '));
    if (title !== n.title || subtitle !== String(n.sub ?? '')) g.setAttribute('aria-description', fullLabel);
    g.dataset.type = n.type;
    g.dataset.signal = n.signal;
    if (n.line != null) g.dataset.line = n.line;
    g.setAttribute('transform', 'translate(' + n.x + ',' + n.y + ')');
    g.append(svg('circle', { class: 'gx-target', cx: n.w / 2, cy: n.h / 2, r: 12.5, fill: 'transparent' }),
      svg('rect', { width: n.w, height: n.h, class: 'gx-card' }));
    if (n.type === 'group') g.append(svg('rect', { x: 0, y: 3, width: 3, height: n.h - 6, class: 'gx-accent' }));
    // Keep word boundaries between the individually positioned SVG text rows.
    const inset = (n.h - (n.metric ? 57 : 43)) / 2;
    g.append(svg('text', { x: 9, y: inset + 17, class: 'gx-title' }, title), ' ',
      svg('text', { x: 9, y: inset + 35, class: 'gx-sub' }, subtitle));
    if (n.metric) g.append(' ', svg('text', { x: 9, y: inset + 50, class: 'gx-metric' }, n.metric));
    canvas.append(g);
  }
  if (!model.nodes.length) canvas.append(svg('text', { x: 0, y: 75, class: 'gx-title' }, 'No recorded failing checks'));
  return items;
}

function camera(canvas, clear) {
  let bounds = { w: 1, h: 1 }, cx = .5, cy = .5, zoom = 1, scale = 1, drag = null;
  function apply(nextBounds) {
    if (nextBounds) {
      cx += (nextBounds.w - bounds.w) / 2;
      cy += (nextBounds.h - bounds.h) / 2;
      bounds = nextBounds;
    }
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const fit = Math.min(Math.max(1, width - fitPadding) / bounds.w, Math.max(1, height - fitPadding) / bounds.h);
    const nextScale = fit * zoom;
    // Keep the physical pointer target usable even for densely packed event
    // columns. The additional midpoint target supplements the link hit path.
    if (nextScale !== scale || canvas.querySelector('.gx-target:not([data-sized])')) {
      for (const target of canvas.querySelectorAll('.gx-target')) {
        target.setAttribute('r', 12.5 / nextScale);
        target.dataset.sized = '';
      }
    }
    scale = nextScale;
    const w = width / scale, h = height / scale;
    canvas.setAttribute('viewBox', [cx - w / 2, cy - h / 2, w, h].join(' '));
  }
  function fit(nextBounds) {
    if (nextBounds) bounds = nextBounds;
    cx = bounds.w / 2; cy = bounds.h / 2; zoom = 1;
    apply();
  }
  function magnify(factor, x = 0, y = 0) {
    const old = zoom;
    zoom = Math.min(2.2, Math.max(.45, zoom * factor));
    cx += x / scale * (1 - old / zoom);
    cy += y / scale * (1 - old / zoom);
    apply();
  }
  canvas.addEventListener('focusin', e => {
    if (!e.target.matches('[role="button"]:focus-visible')) return;
    const target = e.target.querySelector('.gx-target')?.getBoundingClientRect();
    if (!target) return;
    const viewport = canvas.getBoundingClientRect();
    // Long links can span more than one viewport. Reveal their selectable
    // midpoint, or the node center, whenever keyboard focus leaves the frame.
    if (target.left < viewport.left + 4 || target.right > viewport.right - 4 ||
        target.top < viewport.top + 4 || target.bottom > viewport.bottom - 4) {
      cx += (target.x + target.width / 2 - viewport.x - viewport.width / 2) / scale;
      cy += (target.y + target.height / 2 - viewport.y - viewport.height / 2) / scale;
      apply();
    }
  });
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1);
    magnify(Math.exp(-delta * .0015), e.clientX - rect.x - rect.width / 2, e.clientY - rect.y - rect.height / 2);
  }, { passive: false });
  canvas.addEventListener('pointerdown', e => {
    if (e.button !== 0 || e.target.closest('[role="button"]')) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, cx, cy, moved: false };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', e => {
    if (e.pointerId !== drag?.id) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    cx = drag.cx - dx / scale; cy = drag.cy - dy / scale;
    apply();
  });
  canvas.addEventListener('pointerup', e => {
    if (e.pointerId !== drag?.id) return;
    if (!drag.moved) clear();
    drag = null;
  });
  canvas.addEventListener('lostpointercapture', () => { drag = null; });
  return { fit, magnify, apply };
}

export function createExplorer({ state, getSuite, getCone, getFocusedCone, selectObs, inspect, renderInspector }) {
  const stage = document.querySelector('.gx-stage');
  const find = selector => stage.querySelector(selector);
  const canvas = find('#gx-canvas'), chooser = find('#gx-obs-select'), more = find('#gx-disclosures');
  const lens = camera(canvas, () => select(null));
  let mode, filter, suite, model, visible, items, selected, cases, cone, focusedCone, focusHint;
  let engine = 'custom', renderToken = 0, viewport;
  const expanded = new Set();
  function reset() {
    ++renderToken;
    canvas.removeAttribute('aria-busy');
    canvas.replaceChildren();
    mode = 'suite'; filter = 'all'; suite = model = visible = items = selected = cases = cone = focusedCone = focusHint = null;
    expanded.clear();
  }
  reset();
  function spotlight(item) {
    if (!items) return;
    const active = neighborhood(visible, item);
    for (const badge of canvas.querySelectorAll('.gx-weight')) {
      badge.classList.toggle('is-active', active.edges.has(badge.dataset.id));
    }
    for (const [id, g] of items) {
      const lit = active.nodes.has(id) || active.edges.has(id);
      g.classList.toggle('is-active', !!item && lit);
      g.classList.toggle('is-dim', !!item && !lit);
      g.classList.toggle('is-selected', item?.id === id);
      g.setAttribute('aria-pressed', String(item?.id === id));
    }
  }
  function select(item) {
    selected = item;
    spotlight(item);
    renderInspector({ nodes: visible.nodes, edges: visible.edges, selection: item, select, mode,
      inspect: () => inspect(item?.receipt ?? receipt(), document.activeElement) });
  }
  function receipt() {
    if (mode === 'suite') return filter === 'all' ? suite.receipts.lines : suite.receipts.flows;
    return focusedCone?.receipt ?? cone?.receipt;
  }
  function populate() {
    const byTest = new Map();
    for (const f of state.fails) {
      if (!byTest.has(f.test)) byTest.set(f.test, []);
      byTest.get(f.test).push(f);
    }
    chooser.replaceChildren();
    if (!byTest.size) return;
    const group = label => {
      const el = document.createElement('optgroup');
      el.label = label;
      chooser.append(el);
      return el;
    };
    const firsts = group('First mismatch per test (start here)');
    const label = f => f.test + ' · ' + f.out + ' @ Edge ' + f.edge;
    for (const { test, first_obs_n } of state.testSummary) {
      const checks = byTest.get(test);
      if (!checks) continue;
      const first = state.failByN.get(first_obs_n);
      firsts.append(new Option(label(first) + ' (first of ' + checks.length + ')', first.n));
      if (checks.length === 1) continue;
      const later = group('Later cascading checks — ' + test);
      for (const f of checks) {
        if (f.n !== first.n) later.append(new Option(label(f), f.n));
      }
    }
  }
  function redraw(fit = true) {
    more.replaceChildren();
    if (mode === 'suite') model = suiteModel(suite, focusHint);
    else {
      const obs = state.failByN.get(state.sel) || state.fails[0];
      if (obs && cone?.obs !== obs.n) {
        cone = { ...getCone(obs.n), obs: obs.n };
        expanded.clear();
        if (focusedCone?.obs !== obs.n) focusedCone = null;
        selected = null;
      }
      const activeCone = focusedCone || cone;
      const path = state.path.map(event => event.n);
      model = obs ? eventModel(activeCone, obs, path, expanded) :
        { nodes: [], edges: [], columns: [], disclosures: [], totalFails: 1 };
      chooser.value = String(obs?.n ?? '');
      for (const group of model.disclosures) {
        const btn = document.createElement('button'), open = expanded.has(group.key);
        btn.type = 'button'; btn.className = 'btn xs';
        btn.setAttribute('aria-expanded', String(open));
        btn.textContent = (open ? '−' : '+') + group.hidden.length + ' ' + group.row.kind +
          (group.row.guard == null ? ' inputs' : ' at L' + group.row.guard);
        btn.dataset.group = group.key;
        btn.onclick = () => {
          if (open) expanded.delete(group.key); else expanded.add(group.key);
          redraw(); [...more.children].find(el => el.dataset.group === group.key)?.focus();
        };
        more.append(btn);
      }
    }
    stage.dataset.mode = mode;
    chooser.hidden = mode !== 'event';
    visible = { ...model, edges: model.edges.filter(e => filter === 'all' || !causal(e) || e.kind === filter) };
    find('#gx-suite').setAttribute('aria-pressed', String(mode === 'suite'));
    find('#gx-event').setAttribute('aria-pressed', String(mode === 'event'));
    for (const btn of stage.querySelectorAll('[data-gx-filter]')) btn.setAttribute('aria-pressed', String(btn.dataset.gxFilter === filter));
    items = null;
    select([...visible.nodes, ...visible.edges].find(item => item.id === selected?.id) || null);
    paint(fit);
  }
  function paint(fit) {
    const token = ++renderToken, caseToken = state.loadToken;
    viewport = canvas.getBoundingClientRect();
    const focused = document.activeElement.closest('.gx-node, .gx-edge')?.dataset.id;
    const current = () => token === renderToken && caseToken === state.loadToken;
    function commit(bounds) {
      if (!current()) return;
      items = drawGraph(canvas, visible, bounds, mode, select);
      canvas.removeAttribute('aria-busy');
      if (fit) lens.fit(bounds); else lens.apply(bounds);
      spotlight(selected);
      items.get(focused)?.focus({ preventScroll: true });
    }
    if (engine === 'custom') {
      commit(computeLayout(model, mode, engine, viewport, visible.edges));
      return;
    }
    items = null;
    canvas.replaceChildren();
    canvas.setAttribute('aria-busy', 'true');
    Promise.resolve(computeLayout(visible, mode, engine)).then(commit).catch(() => {
      if (!current()) return;
      canvas.removeAttribute('aria-busy');
      canvas.replaceChildren(svg('text', { x: 12, y: 32, class: 'gx-title' },
        'Layout unavailable. Select another layout to continue.'));
      lens.fit({ w: 440, h: 56 });
    });
  }
  new ResizeObserver(() => {
    const next = canvas.getBoundingClientRect();
    if (!model || !next.width || !next.height || (next.width === viewport.width && next.height === viewport.height)) return;
    if (engine === 'custom') paint(false);
    else {
      viewport = next;
      lens.apply();
    }
  }).observe(canvas);
  function setLayout(next) {
    if (engine === next) return;
    engine = next;
    if (model) paint(true);
  }
  function show(focus) {
    suite = getSuite();
    if (!focus && model && cases === suite && (mode === 'suite' || cone?.obs === state.sel)) {
      // A pending layout can finish while the canvas is hidden in another view.
      lens.apply();
      return;
    }
    if (cases !== suite) { cases = suite; populate(); }
    if (focus) {
      focusHint = focus; selected = null; filter = 'all'; mode = 'suite';
    }
    redraw();
    if (focus) {
      const line = model.nodes.find(n => n.type === 'line' && n.line === focus.line && n.signal === focus.signal);
      const sig = model.nodes.find(n => n.id === signalId(focus.signal));
      if (line || (sig && focus.line == null)) select(line || sig);
      else {
        mode = 'event';
        // Preserve the exact tour path even if the two-step query stops
        // earlier. Keep receipt indices on rows from both live queries.
        if (cone?.obs !== state.sel) cone = { ...getCone(state.sel), obs: state.sel };
        const focused = getFocusedCone(focus);
        const unique = new Map();
        for (const result of [focused, cone]) {
          for (const r of result.rows) {
            const id = key(r.event, r.effect, r.rid);
            if (!unique.has(id)) unique.set(id, { ...r, receipt: result.receipt });
          }
        }
        focusedCone = { rows: [...unique.values()], receipt: focused.receipt, obs: state.sel };
        redraw();
        select(model.nodes.find(n => n.sample_event === focus.n) || null);
      }
    }
  }
  for (const name of ['suite', 'event']) find('#gx-' + name).onclick = () => {
    if (mode === name) return;
    mode = name; selected = focusedCone = focusHint = null;
    redraw();
  };
  chooser.onchange = () => {
    selected = focusedCone = null; selectObs(Number(chooser.value)); redraw();
  };
  for (const btn of stage.querySelectorAll('[data-gx-filter]')) btn.onclick = () => {
    filter = btn.dataset.gxFilter; redraw(false);
  };
  find('#gx-query').onclick = e => inspect(receipt(), e.currentTarget);
  find('#gx-in').onclick = () => lens.magnify(1.2);
  find('#gx-out').onclick = () => lens.magnify(1 / 1.2);
  find('#gx-fit').onclick = () => lens.fit();
  function clear() {
    if (!selected) return;
    const restore = document.activeElement.closest('#gx-inspector');
    select(null);
    if (restore) canvas.querySelector('.gx-node')?.focus({ preventScroll: true });
  }
  return { show, reset, clear, setLayout };
}
