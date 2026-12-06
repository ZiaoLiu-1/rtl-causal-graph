// RTL causal graph: Example Overview + Interactive Causal Debugger + Testcase Generator.
// Every view runs real Cypher queries inside Relate (WebAssembly) in this tab; see the Queries drawer.

import init, { RelateDb } from '../vendor/relate/relate.js';
import { loadCore, loadRest, appendTestcaseToGraph, makeRunner, graphColumns, Q, EXAMPLES } from './graph.js';
import { renderDiagram } from './diagram.js';
import { renderCone } from './cone.js';
import { createExplorer } from './explorer.js';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const smooth = () => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');

function scrollWithin(box, row, where = 'center', behavior = 'auto') {
  if (!box || !row) return;
  const y = row.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
  const top = where === 'center' ? y - box.clientHeight / 2 + row.offsetHeight / 2 : y - 8;
  box.scrollTo({ top: Math.max(0, top), behavior });
}

function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else e.setAttribute(k, v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) e.append(k.nodeType ? k : document.createTextNode(String(k)));
  return e;
}

const fmt = n => Number(n).toLocaleString('en-US');
const hexv = v => (v == null ? '?' : String(v));
const bare = v => (v == null ? '?' : String(v).replace(/^0x/, ''));
const plural = (n, one, many) => `${fmt(n)} ${n === 1 ? one : many}`;
const strip = s => (s || '').replace(/\/\/.*$/, '').trim();

const state = {
  cases: [], ci: -1, view: 'overview', reveal: false, wrapSource: false, showCtx: false,
  db: null, run: null, data: null, meta: null, lines: [], text: new Map(),
  testSummary: [], fails: [], failByN: new Map(),
  suspects: [], susByLine: new Map(),
  groupOf: new Map(), groups: [], groupBy: 'test', order: [],
  sel: null, chain: [], byN: new Map(), kids: new Map(), depth: new Map(), best: new Map(), touchByLine: new Map(),
  path: [], via: null, target: null, asked: null, focus: null, wave: new Map(),
  timingMode: 'wave', coneReceipt: null, coneExpanded: new Set(),
  graphCache: null,
  cfReceipts: {}, lineMetricsCache: new Map(),
  pinnedWrite: null, excludedLines: new Set(),
  rtlRenderedCase: null, rtlSearchQuery: '', rtlMatches: [], rtlMatchIdx: -1, rtlSelectedLine: null, rtlWrap: false,
  coach: { open: false, step: 0 },
  qlog: [], qbuild: [], counts: { nodes: 0, rels: 0 },
  nextObsN: 0, nextEventN: 0, generatedTests: new Map(),
  loadToken: 0, agent: { on: false, busy: false, model: null, runner: false, draft: false },
};

// RV32I programs shared by all cases.
const TESTCASE_PRESETS = [
  {
    label: 'Forward branch (BNE +8)',
    name: 't_bne_offset',
    desc: 'Take a forward branch over one instruction and store the result.',
    asm: `addi x1, x0, 1
addi x2, x0, 2
bne  x1, x2, target
addi x1, x0, 9
target:
sw   x1, 0x100(x0)
ebreak`,
  },
  {
    label: 'Backward loop (BNE -4)',
    name: 't_back_loop',
    desc: 'Count down from two with a backward branch, then store the counter.',
    asm: `addi x1, x0, 2
loop:
addi x1, x1, -1
bne  x1, x0, loop
sw   x1, 0x100(x0)
ebreak`,
  },
  {
    label: 'Signed less-than branch (BLT)',
    name: 't_blt_signed',
    desc: 'Compare a negative operand with zero and store the branch result.',
    asm: `addi x1, x0, -1
addi x2, x0, 1
blt  x1, x0, less
addi x2, x0, 0
less:
sw   x2, 0x100(x0)
ebreak`,
  },
  {
    label: 'Straight-line ALU and store',
    name: 't_alu_store',
    desc: 'Add two register values, subtract one operand, and store the result.',
    asm: `addi x1, x0, 7
addi x2, x0, 5
add  x3, x1, x2
sub  x4, x3, x1
sw   x4, 0x100(x0)
ebreak`,
  },
];

// ------------------------------------------------------------------ boot
const styleSelect = $('#style-select');
styleSelect.value = document.documentElement.dataset.style;
styleSelect.addEventListener('change', () => {
  document.documentElement.dataset.style = styleSelect.value;
  try { localStorage.setItem('rtl-style', styleSelect.value); } catch { /* The selection still applies to this tab. */ }
});

boot();

async function boot() {
  showLoader('Starting Relate…');
  let probeAgent;
  try {
    await init({ module_or_path: new URL('../vendor/relate/relate_bg.wasm', import.meta.url) });
  } catch {
    loadFailed('Relate could not start. Check the connection to the graph server and retry.', boot);
    return;
  }
  try {
    const response = await fetch('cases.json', { cache: 'no-store' });
    if (!response.ok) throw new Error('Case list unavailable');
    const cases = await response.json();
    if (!Array.isArray(cases) || !cases.length) throw new Error('Case list is empty');
    state.cases = cases;
    // agent/server.py serves the case list with no-store, including custom store overlays.
    probeAgent = /(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get('Cache-Control') || '');
  } catch {
    loadFailed('The list of cases could not be loaded. Check the connection and retry.', boot);
    return;
  }
  try {
    const cfRes = await fetch('data/counterfactual_receipts.json', { cache: 'no-store' });
    if (cfRes.ok) state.cfReceipts = await cfRes.json();
  } catch { /* Optional independent verification receipts. */ }

  const params = new URLSearchParams(location.search);
  const wantView = params.get('view');
  const wantObs = params.get('obs');
  if (wantView === 'rtl') state.view = 'rtl';
  else if (wantView === 'graph') state.view = 'graph';
  else if (wantView === 'debug' || wantObs != null) state.view = 'debug';

  await initAgent(probeAgent);
  wireChrome();
  applyGuideVisibility();

  const want = params.get('case');
  const i = Math.max(0, state.cases.findIndex(c => c.id === want));
  const tourParam = params.get('tour');
  await openCase(i, { initialObs: wantObs != null ? Number(wantObs) : null, tour: tourParam === '1' });
  if (tourParam === 'coach' && state.run) openCoachTour(0);
}

function showLoader(title) {
  $('.loader-title').textContent = title;
  $('#loader-steps').replaceChildren();
  $('#loader-retry').hidden = true;
  $('#loader-retry').onclick = null;
  $('#loader').hidden = false;
}

function loadFailed(message, retry) {
  showLoader(message);
  setEngine('Load interrupted');
  delete $('#engine').dataset.ready;
  const button = $('#loader-retry');
  button.hidden = false;
  button.onclick = retry;
  button.focus();
}

function syncUrl() {
  const c = state.cases[state.ci];
  if (!c) return;
  const p = new URLSearchParams();
  p.set('case', c.id);
  if (state.view !== 'overview') p.set('view', state.view);
  history.replaceState(null, '', `?${p.toString()}`);
}

const explorer = createExplorer({
  state, getSuite, selectObs,
  getCone(n) {
    const rows = state.run('Event graph · recorded dependencies', Q.causalCone, { n });
    return { rows, receipt: state.qlog.length - 1 };
  },
  getFocusedCone(focus) {
    const path = pathTo(focus.n).map(event => event.n);
    const rows = state.run('Event graph · focused event path', Q.graphFocusPath, { n: state.sel, path });
    return { rows, receipt: state.qlog.length - 1 };
  },
  inspect(index, trigger) { openQueries({ highlightIndex: index, trigger }); },
  renderInspector: renderGraphInspector,
});

const layoutNames = { custom: 'Custom', dagre: 'Dagre (MIT)', elk: 'ELK Orthogonal (EPL-2.0)' };
const layoutButtons = $$('.gx-toolbar [data-layout]');
function setGraphLayout(engine) {
  if (!Object.hasOwn(layoutNames, engine)) return;
  explorer.setLayout(engine);
  for (const button of layoutButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.layout === engine));
  }
  $('#gx-layout-note').textContent = 'Layout: ' + layoutNames[engine];
}
for (const button of layoutButtons) button.addEventListener('click', () => {
  const engine = button.dataset.layout;
  setGraphLayout(engine);
  try { localStorage.setItem('rtl-gx-layout', engine); } catch { /* Keep the in-tab preference. */ }
});
try { setGraphLayout(localStorage.getItem('rtl-gx-layout')); } catch { /* Use the default layout. */ }

function getSuite() {
  if (state.graphCache) return state.graphCache;
  const suite = { receipts: {} };
  const excluded = [...state.excludedLines].sort((a, b) => a - b);
  for (const [key, title, query, params] of [
    ['groups', 'Failing tests and output pins', Q.graphPinGroups],
    ['roots', 'Direct drivers of failing pins', Q.graphRootFlows],
    ['flows', 'Causal flows across failing checks', Q.graphSignalFlows],
    excluded.length
      ? ['lines', `Suite convergence (excluding ${excluded.map(l => 'L' + l).join(', ')})`, Q.graphConvergentLinesFiltered, { excluded }]
      : ['lines', 'Suite signal-to-line convergence', Q.graphConvergentLines],
    ['signals', 'Failing checks by signal', Q.graphSignals],
  ]) {
    suite[key] = state.run(title, query, params);
    suite.receipts[key] = state.qlog.length - 1;
  }
  state.graphCache = suite;
  return suite;
}

function setView(v, { syncUrl: shouldSync = true, focus } = {}) {
  const views = { overview: '#overview-view', rtl: '#rtl-view', graph: '#graph-view', debug: '#workbench-view' };
  state.view = Object.hasOwn(views, v) ? v : 'overview';
  $('.skip-link').setAttribute('href', views[state.view]);
  for (const [name, selector] of Object.entries(views)) {
    const active = name === state.view;
    $(selector).hidden = !state.run || !active;
    const button = $('#nav-' + name);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  if (state.run && state.view === 'rtl') ensureRtlRendered();
  if (state.run && state.view === 'graph') explorer.show(focus);
  if (state.view === 'debug' && state.path.length) {
    drawTiming();
    markSource({ scroll: true });
  }
  if (shouldSync) syncUrl();
}

function renderCaseButtons() {
  const nav = $('#cases'); nav.textContent = '';
  state.cases.forEach((c, i) => nav.append(
    h('button', { type: 'button', 'aria-pressed': String(i === state.ci), onclick: () => {
      if (i === state.ci) return;
      openCase(i);
    } }, h('span', { class: 'nm' }, c.name))));
}

async function fetchCase(c) {
  if ('DecompressionStream' in window) {
    try {
      const r = await fetch(c.file + '.gz');
      if (r.ok) return await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).json();
    } catch (_) { /* fall back to plain JSON */ }
  }
  const response = await fetch(c.file);
  if (!response.ok) throw new Error('Case data unavailable');
  return response.json();
}

// ------------------------------------------------------------------ loading a case
async function openCase(i, { initialObs = null, tour = false } = {}) {
  const token = ++state.loadToken;
  try {
    await loadCase(i, token, initialObs);
    if (token === state.loadToken && tour) startTour(initialObs == null ? state.fails[0]?.n : state.sel);
  } catch {
    if (token !== state.loadToken) return;
    loadFailed(`The graph for ${state.cases[i].name} could not be loaded. Retry to reopen this case.`,
      () => openCase(i, { initialObs, tour }));
  }
}

async function loadCase(i, token, initialObs) {
  state.reveal = false;
  state.revealedInAttempt = false;
  state.reference = null;
  state.referenceRequest = null;
  state.referenceStatus = '';
  $('#reveal').checked = false;
  state.ci = i; renderCaseButtons();
  const c = state.cases[i];
  syncUrl();
  $('#design').textContent = c.design || '';
  Object.assign(state, {
    sel: null, chain: [], focus: null, via: null, target: null, asked: null,
    path: [], byN: new Map(), kids: new Map(), touchByLine: new Map(), wave: new Map(),
    generatedTests: new Map(), pendingRun: false,
    lineMetricsCache: new Map(), pinnedWrite: null, excludedLines: new Set(),
    rtlRenderedCase: null, rtlSearchQuery: '', rtlMatches: [], rtlMatchIdx: -1, rtlSelectedLine: null,
    timingMode: 'wave', coneReceipt: null, coneExpanded: new Set(),
  });
  if ($('#rtl-search')) $('#rtl-search').value = '';
  resetAnswer();
  $('#ask-input').value = '';
  if (!$('#queries').hidden) closeQueries();
  if ($('#tc-dialog').open) $('#tc-dialog').close();
  syncTimingMode();
  state.showCtx = false;
  $('#toggle-wave-ctx').setAttribute('aria-pressed', 'false');
  state.run = null;
  setView(state.view, { syncUrl: false });
  $('#reveal').disabled = true;
  $('#open-queries').disabled = true;
  state.db?.free();
  state.db = null;

  showLoader('Loading causal graph into Relate…');
  const steps = $('#loader-steps');
  const step = (n, label) => steps.append(h('li', {}, h('b', {}, fmt(n)), label));
  setEngine('Loading causal graph…'); delete $('#engine').dataset.ready;

  const data = await fetchCase(c);
  if (token !== state.loadToken) return;
  step(data.lines.rows.length, 'source lines read');
  const db = new RelateDb();
  const counts = { nodes: 1, rels: 0 }; // Includes the CaseMeta node.
  const count = (n, label) => {
    if (token === state.loadToken) step(n, label);
    if (label.endsWith('nodes')) counts.nodes += n;
    else counts.rels += n;
  };
  const buildLog = [];
  const log = (name, cypher, ms, rows) => buildLog.push({ name, cypher, ms, rows });
  // In-flight builds own their database until publication, even if another case starts.
  let coreMs, restMs;
  try {
    coreMs = await loadCore(db, data, count, log);
    if (token !== state.loadToken) return;
    restMs = await loadRest(db, data, count, log);
    if (token !== state.loadToken) return;
    state.db = db;
  } finally {
    if (state.db !== db) db.free();
  }
  state.data = data;
  state.eventObs = new Map(data.events.rows.map(([n, obs]) => [n, obs]));
  state.counts = counts;
  state.nextObsN = data.obs.rows.length;
  state.nextEventN = data.events.rows.length;
  state.qlog = []; state.qbuild = buildLog; updateQueryCount();
  state.run = makeRunner(db, logQuery);
  state.buildMs = coreMs + restMs;

  refreshGraphState();
  updateEngineLabel();
  renderSource();
  renderOverview();
  renderFailures();
  renderPromptChips();
  const targetObs = initialObs != null && state.failByN.has(initialObs) ? initialObs : state.order[0];
  if (targetObs != null) selectObs(targetObs);
  else renderEmpty();
  setView(state.view, { syncUrl: false });
  $('#open-queries').disabled = false;
  $('#reveal').disabled = false;
  $('#loader').hidden = true;
}

function refreshGraphState() {
  state.graphCache = null;
  explorer.reset();
  state.meta = state.run('Case summary', Q.caseMeta)[0];
  state.lines = state.run('Source lines', Q.source);
  state.text = new Map(state.lines.map(l => [l.no, l.text]));
  state.testSummary = state.run('Per-testcase pass/fail summary', Q.testcaseSummary);
  state.fails = state.run('Failing observations', Q.failures);
  state.failByN = new Map(state.fails.map(f => [f.n, f]));
  state.rankQueryIndex = state.qlog.length;
  state.suspects = rankSuspects(state.run('Suspicious lines (Ochiai)', Q.suspects));
  state.susByLine = new Map(state.suspects.map(r => [r.line, r]));
  const trails = state.run("Lines on each failure's trail", Q.failLines);
  state.failLines = new Map(trails.map(r => [r.n, r.lines]));
  groupFailures(trails);
  state.schema = Object.fromEntries(state.run('Graph schema counts', Q.schemaCounts).map(r => [r.kind, r.total]));
}

function updateEngineLabel() {
  setEngine('Relate WASM');
  $('#engine').title = `Relate in this tab: ${fmt(state.counts.nodes)} nodes, ${fmt(state.counts.rels)} relationships (built in ${(state.buildMs / 1000).toFixed(1)} s via Cypher UNWIND/CREATE)`;
  $('#engine').dataset.ready = '1';
}

function setEngine(s) { $('#engine').textContent = s; }

function renderEmpty() {
  renderReveal();
  markSource();
  renderGuardNote();
  renderCrumb();
  $('#failure').textContent = '';
  $('#failure').append(h('h2', {}, 'Every observation matched the testbench.'));
  for (const id of ['#origin', '#path', '#diagram', '#tree', '#path-tools']) $(id).textContent = '';
}

// ------------------------------------------------------------------ VIEW 1: OVERVIEW / EXAMPLE PAGE
function renderOverview() {
  const c = state.cases[state.ci];
  const m = state.meta;
  if (!c || !m) return;

  const totalTests = state.testSummary.length;
  const failTests = state.testSummary.filter(t => t.fail_obs > 0).length;

  $('#ov-start-walkthrough').disabled = failTests === 0;
  $('#crumb-tour').disabled = failTests === 0;
  $('#ov-graph-stats').textContent = `Failed pin → prior write/guard → source line, queried in Relate · ${fmt(state.counts.nodes)} nodes, ${fmt(state.counts.rels)} relationships, ${failTests} of ${totalTests} tests failing`;
  $('#ov-pass-contrast').hidden = !totalTests || failTests < totalTests;
  $('#ov-case-title').textContent = `${c.name} — ${c.design || m.design || m.id}`;
  $('#ov-case-tagline').textContent = c.tagline || c.summary || '';
  $('#ov-design-desc').textContent = `Module ${m.top || 'top'} (${fmt(state.lines.length)} Verilog lines). ${plural(totalTests, 'test program', 'test programs')}, ${fmt(m.total_obs)} pin checks (${fmt(m.pass_obs)} pass, ${fmt(m.fail_obs)} fail).`;

  const schema = $('#ov-schema-ribbon');
  const count = kind => fmt(state.schema[kind]);
  const node = kind => h('b', {}, `${kind} (${count(kind)})`);
  const edge = (kind, prefix, suffix) => h('span', {}, `${prefix}${kind} (${count(kind)})${suffix}`);
  schema.replaceChildren(node('Obs'), ' ', edge('ROOT_EVENT', '─', '→'), ' ', node('Event'),
    ' ', edge('CAUSED_BY', '↺ ', ''), ' ', edge('AT', '─', '→'), ' ', node('Line'),
    h('span', { class: 'schema-cue' }, 'Inspect query →'));

  renderOverviewDiff();

  $('#ov-why-relate').textContent = c.why_relate || 'Query CAUSED_BY edges in Relate to walk backward from any wrong output pin through registers and control decisions.';

  const qp = $('#ov-quick-prompts');
  qp.textContent = '';
  const questions = c.suggested_questions || [...promptLabels.keys()];
  for (const q of questions) {
    qp.append(h('button', {
      type: 'button', class: 'prompt-chip',
      title: q, onclick: () => { setView('debug'); ask(q); },
    }, promptLabel(q)));
  }

  // Per-testcase matrix queried live from Relate WASM
  const tbody = $('#ov-tc-body');
  tbody.textContent = '';
  const descs = c.test_descriptions || {};
  for (const row of state.testSummary) {
    const failed = row.fail_obs > 0;
    const genInfo = state.generatedTests.get(row.test);
    const desc = genInfo?.description || descs[row.test] || (failed ? 'Simulation program with pin mismatches' : 'Simulation program matching golden');

    const tr = h('tr', {},
      h('th', { scope: 'row' },
        h('span', { class: 'tc-name' }, row.test, genInfo ? h('span', { class: 'generated-label' }, ' (generated)') : null),
        h('span', { class: 'tc-desc' }, desc)),
      h('td', {}, failed
        ? h('span', { class: 'test-status fail' }, `${fmt(row.fail_obs)} failing`)
        : h('span', { class: 'test-status pass' }, 'pass')),
      h('td', { class: 'mono' }, fmt(row.total_obs)),
      h('td', {}, failed
        ? h('span', { class: 'tc-mismatch' },
            `${row.first_out} @ Edge ${row.first_edge}: `,
            h('span', { class: 'bad' }, hexv(row.first_actual)), ' vs ',
            h('span', { class: 'exp' }, hexv(row.first_expected)))
        : h('span', { class: 'count' }, `All ${fmt(row.total_obs)} checks matched golden`)),
      h('td', {}, failed
        ? h('button', {
            type: 'button', class: 'btn sm primary',
            onclick: () => {
              state.groupBy = 'test';
              renderFailures();
              setView('debug');
              selectObs(row.first_obs_n);
            },
          }, 'Open failure')
        : h('span', { class: 'count' }, '—')));
    tbody.append(tr);
  }
}

// ------------------------------------------------------------------ suspiciousness and statements
function rankSuspects(rows) {
  const out = []; let i = 0;
  while (i < rows.length) {
    let j = i;
    const same = (a, b) => a.ef * a.ef * (b.ef + b.ep) === b.ef * b.ef * (a.ef + a.ep);
    while (j + 1 < rows.length && same(rows[i], rows[j + 1])) j++;
    for (let k = i; k <= j; k++) out.push({ ...rows[k], best: i + 1, worst: j + 1 });
    i = j + 1;
  }
  return out;
}

const spanCache = new Map();
function span(no) {
  const key = `${state.ci}:${no}`;
  if (spanCache.has(key)) return spanCache.get(key);
  const out = [no];
  let j = no;
  while (j - no < 6 && state.text.has(j + 1) && !/[;:]$|\bbegin$|^end\b|\bend$/.test(strip(state.text.get(j)))) { j++; out.push(j); }
  spanCache.set(key, out);
  return out;
}
const lineLabel = no => { const s = span(no); return s.length > 1 ? `L${s[0]}–${s[s.length - 1]}` : `L${no}`; };
const stmtText = no => span(no).map(l => strip(state.text.get(l))).join(' ');

function stmtRank(no) {
  if (no == null) return Infinity;
  let r = Infinity;
  for (const l of span(no)) { const s = state.susByLine.get(l); if (s && s.best < r) r = s.best; }
  return r;
}
function stmtStats(no) {
  let best = null;
  for (const l of span(no)) { const s = state.susByLine.get(l); if (s && (!best || s.best < best.best)) best = s; }
  return best;
}

// ------------------------------------------------------------------ triage: group failures by likely origin
function groupFailures(rows) {
  state.groupOf = new Map();
  for (const r of rows) {
    let best = null;
    for (const l of r.lines) if (best == null || stmtRank(l) < stmtRank(best) || (stmtRank(l) === stmtRank(best) && l < best)) best = l;
    if (best != null && stmtRank(best) < Infinity) state.groupOf.set(r.n, span(best)[0]);
  }
  const by = new Map();
  for (const f of state.fails) {
    const g = state.groupOf.has(f.n) ? state.groupOf.get(f.n) : 'none';
    if (!by.has(g)) by.set(g, []);
    by.get(g).push(f);
  }
  state.groups = [...by.entries()].map(([line, items]) => {
    const tests = new Map();
    for (const f of items) { if (!tests.has(f.test)) tests.set(f.test, []); tests.get(f.test).push(f); }
    for (const list of tests.values()) list.sort((a, b) => a.edge - b.edge);
    return { line, items, tests: [...tests.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])) };
  }).sort((a, b) => (a.line === 'none') - (b.line === 'none') || b.items.length - a.items.length || stmtRank(a.line) - stmtRank(b.line));
}

// ------------------------------------------------------------------ failures rail (3 tabs: Testcases | Origin hints | By edge)
function renderFailures() {
  const pane = $('#failures'); pane.textContent = '';
  const totalTests = state.testSummary.length;
  const failTests = state.testSummary.filter(t => t.fail_obs > 0).length;
  $('#fail-summary').textContent = `${failTests} of ${plural(totalTests, 'test', 'tests')} fail (${fmt(state.fails.length)} checks)`;
  for (const [key, id] of [['test', 'by-test'], ['origin', 'by-origin'], ['edge', 'by-edge']]) {
    const active = state.groupBy === key;
    const btn = $(`#${id}`);
    btn.setAttribute('aria-selected', String(active));
    btn.tabIndex = active ? 0 : -1;
  }
  state.order = [];
  if (state.groupBy === 'test') renderByTest(pane);
  else if (state.groupBy === 'origin') renderByOrigin(pane);
  else renderByEdge(pane);
  markFailures(state.sel);
}

function renderByTest(pane) {
  pane.append(h('p', { class: 'note' }, 'Select a mismatch to trace its waveform and source.'));
  const byTest = new Map();
  for (const f of state.fails) { if (!byTest.has(f.test)) byTest.set(f.test, []); byTest.get(f.test).push(f); }

  // Failing tests first
  const failingSummary = state.testSummary.filter(t => t.fail_obs > 0);
  const passingSummary = state.testSummary.filter(t => t.fail_obs === 0);

  for (const ts of failingSummary) {
    const list = byTest.get(ts.test) || [];
    const genInfo = state.generatedTests.get(ts.test);
    const sec = h('section', { class: 'tgroup' },
      h('h3', { class: 'thead' },
        h('span', {}, h('code', {}, ts.test), genInfo ? ' ' : null, genInfo ? h('span', { class: 'generated-label' }, '(generated)') : null),
        h('span', { class: 'test-status fail' }, `${fmt(list.length)} failing`)));
    const groups = new Map();
    for (const f of list) {
      const k = `${f.out}|${f.actual}|${f.expected}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(f);
    }
    const groupItems = [...groups.values()];
    const ROW_LIMIT = 4;
    const renderGroup = items => {
      sec.append(failRow(items, { label: items[0].out, values: true }));
    };
    groupItems.slice(0, ROW_LIMIT).forEach(renderGroup);
    for (const items of groupItems) for (const f of items) state.order.push(f.n);
    if (groupItems.length > ROW_LIMIT) {
      const rest = groupItems.slice(ROW_LIMIT);
      const moreBtn = h('button', {
        type: 'button', class: 'rail-more',
        onclick: () => {
          moreBtn.replaceWith(...rest.map(items => failRow(items, { label: items[0].out, values: true })));
          markFailures(state.sel);
        },
      }, `Show ${rest.length} more failure rows in ${ts.test}…`);
      sec.append(moreBtn);
    }
    pane.append(sec);
  }

  // Passing tests list below so engineers see full suite context
  if (passingSummary.length) {
    const passWrap = h('section', { class: 'pass-list', 'aria-label': 'Passing testcases' },
      h('h3', { class: 'pass-title' }, `Passing testcases (${passingSummary.length})`));
    for (const ts of passingSummary) {
      const genInfo = state.generatedTests.get(ts.test);
      passWrap.append(h('div', { class: 'pass-row' },
        h('span', {}, h('code', {}, ts.test), genInfo ? ' ' : null, genInfo ? h('span', { class: 'generated-label' }, '(generated)') : null),
        h('span', { class: 'test-status pass', title: `${fmt(ts.total_obs)} checks passed` }, 'pass')));
    }
    pane.append(passWrap);
  }
}

function renderByOrigin(pane) {
  pane.append(h('p', { class: 'note' },
    "Grouped by the highest-ranked statement on each failure's trail (Ochiai hint only; verify along CAUSED_BY)."));
  for (const g of state.groups) {
    const sec = h('section', { class: 'ogroup' });
    if (g.line === 'none') {
      sec.append(h('h3', { class: 'ohead' }, h('span', { class: 'oline' }, 'No ranked statement'), h('span', { class: 'ocount' }, plural(g.items.length, 'failure', 'failures'))));
    } else {
      const st = stmtStats(g.line);
      sec.append(h('h3', { class: 'ohead', title: st ? `Read by ${st.ef} of ${state.meta.fail_obs} failing and ${st.ep} of ${state.meta.pass_obs} passing observations` : '' },
        h('span', { class: 'oline' }, lineLabel(g.line)),
        h('span', { class: 'ocount' }, `${plural(g.items.length, 'failure', 'failures')}, ${plural(g.tests.length, 'test', 'tests')}`),
        h('code', { class: 'ocode' }, stmtText(g.line))));
    }
    for (const [test, list] of g.tests) {
      sec.append(failRow(list, { label: test, sub: list[0].out }));
      for (const f of list) state.order.push(f.n);
    }
    pane.append(sec);
  }
}

function renderByEdge(pane) {
  pane.append(h('p', { class: 'note' }, 'Chronological order by first failing clock edge across all failing tests.'));
  const sorted = [...state.fails].sort((a, b) => a.edge - b.edge || a.test.localeCompare(b.test) || a.n - b.n);
  for (const f of sorted) {
    pane.append(failRow([f], { label: `${f.test} / ${f.out}`, values: true }));
    state.order.push(f.n);
  }
}

function failRow(items, { label, sub, values = false }) {
  const f = items[0], many = items.length > 1;
  const wrap = h('div', { class: 'frow-wrap', 'data-ns': items.map(x => x.n).join(',') });
  wrap.append(h('button', { type: 'button', class: 'frow', 'data-n': f.n, onclick: () => selectObs(f.n) },
    h('span', { class: 'flabel' }, label),
    h('span', { class: 'fedge' }, many ? `${items.length} fails, first Edge ${f.edge}` : `Edge ${f.edge}`),
    values ? h('span', { class: 'fvals' }, 'got ', h('span', { class: 'bad' }, bare(f.actual)), ', exp ', h('span', { class: 'exp' }, bare(f.expected)))
           : h('span', { class: 'fvals' }, `${sub} got `, h('span', { class: 'bad' }, bare(f.actual)), ', exp ', h('span', { class: 'exp' }, bare(f.expected)))));
  if (many) {
    const LIMIT = 15;
    const chips = h('div', { class: 'edges', role: 'group', 'aria-label': `All ${label} failures` });
    const chip = x => h('button', { type: 'button', class: 'chip', 'data-n': x.n, title: `${x.out} at Edge ${x.edge}: got ${bare(x.actual)}, expected ${bare(x.expected)}`,
                                    onclick: () => selectObs(x.n) }, x.edge);
    items.slice(0, LIMIT).forEach(x => chips.append(chip(x)));
    if (items.length > LIMIT) {
      const more = h('button', { type: 'button', class: 'chip more', onclick: () => { more.replaceWith(...items.slice(LIMIT).map(chip)); markFailures(state.sel); } },
        `${items.length - LIMIT} more`);
      chips.append(more);
    }
    wrap.append(chips);
  }
  return wrap;
}

function markFailures(n) {
  for (const w of $$('#failures .frow-wrap')) {
    const has = w.dataset.ns.split(',').map(Number).includes(n);
    w.classList.toggle('open', has);
    w.querySelector('.frow').setAttribute('aria-current', String(has));
    for (const c of w.querySelectorAll('.chip')) c.setAttribute('aria-current', String(Number(c.dataset.n) === n));
  }
}

function stepFailure(dir) {
  const i = state.order.indexOf(state.sel);
  const next = state.order[i + dir];
  if (next != null) { selectObs(next); scrollWithin($('#failures'), $(`#failures .frow-wrap.open`), 'center'); }
}

// ------------------------------------------------------------------ selecting a failure
function selectObs(n, { keepAnswer = false } = {}) {
  if (!state.run || !state.failByN.has(n)) return;
  if (!keepAnswer) resetAnswer();
  state.coneReceipt = null; state.coneExpanded.clear();
  $('#cone-diagram').replaceChildren();
  state.sel = n; state.via = null; state.target = null; state.asked = null;
  markFailures(n);
  const chain = state.run('Cause tree of this failure', Q.chain, { n });
  state.chain = chain;
  state.byN = new Map(chain.map(e => [e.n, e]));
  state.kids = new Map();
  for (const e of chain) if (e.parent != null && state.byN.has(e.parent)) {
    if (!state.kids.has(e.parent)) state.kids.set(e.parent, []);
    state.kids.get(e.parent).push(e);
  }
  for (const list of state.kids.values()) list.sort(byRecency);
  state.depth = new Map();
  const root = chain.find(e => e.step === 0) || chain[0];
  const walk = (e, d) => { state.depth.set(e.n, d); for (const k of state.kids.get(e.n) || []) walk(k, d + 1); };
  if (root) walk(root, 0);
  scoreSubtrees(root);
  state.touchByLine = new Map(state.run('Lines this failure read', Q.touches, { n }).map(t => [t.line, t]));
  buildPath();
  loadWave();
  renderAll({ scroll: true });
}

const byRecency = (a, b) => b.edge - a.edge || Number(b.kind === 'assign') - Number(a.kind === 'assign')
  || String(a.signal).localeCompare(b.signal) || a.n - b.n;

function scoreSubtrees(root) {
  state.best = new Map();
  const better = (a, b) => {
    if (!b) return true;
    const ra = stmtRank(a.line), rb = stmtRank(b.line);
    if (ra !== rb) return ra < rb;
    const da = state.depth.get(a.n), db = state.depth.get(b.n);
    if (da !== db) return da < db;
    return a.edge > b.edge;
  };
  const visit = e => {
    let best = e.line != null && stmtRank(e.line) < Infinity ? e : null;
    for (const k of state.kids.get(e.n) || []) { const kb = visit(k); if (kb && better(kb, best)) best = kb; }
    state.best.set(e.n, best);
    return best;
  };
  if (root) visit(root);
}

const pathTo = n => { const p = []; for (let e = state.byN.get(n); e; e = e.parent != null ? state.byN.get(e.parent) : null) p.unshift(e); return p; };

function buildPath() {
  const root = state.chain.find(e => e.step === 0) || state.chain[0];
  if (!root) { state.path = []; state.focus = null; return; }
  if (state.target != null && state.byN.has(state.target)) {
    state.path = pathTo(state.target);
    state.focus = state.target;
    return;
  }
  // A manually chosen branch constrains the statistical hint to that subtree.
  const start = state.via != null && state.byN.has(state.via) ? state.byN.get(state.via) : root;
  const target = state.best.get(start.n) || start;
  state.path = pathTo(target.n);
  if (!state.path.some(e => e.n === start.n)) state.path = pathTo(start.n);
  state.focus = state.path[state.path.length - 1].n;
}

function follow(n) {
  state.via = n; state.target = null;
  buildPath();
  loadWave();
  renderAll({ scroll: true });
}

function backToSuggested() {
  state.via = null; state.target = null;
  buildPath();
  loadWave();
  renderAll({ scroll: true });
}

function loadWave() {
  state.wave = new Map();
  const f = state.failByN.get(state.sel);
  if (!f) return;
  const edges = [...new Set(state.path.map(e => e.edge))];
  for (const r of state.run('Wave samples at the path edges', Q.wave, { test: f.test, edges })) state.wave.set(r.w.edge, r.w);
}

function setFocus(n, { scroll = true } = {}) {
  if (!state.byN.has(n)) return;
  const diagram = $('#diagram');
  const preserveScrollLeft = diagram.querySelector('.dg-row')?.scrollLeft;
  const hadFocus = diagram.contains(document.activeElement);
  state.focus = n;
  syncTourFocusButtons();
  markPath();
  drawTiming(preserveScrollLeft);
  if (hadFocus) diagram.querySelector(`.dg-frag[data-ids~="${n}"]`)?.focus({ preventScroll: true });
  markSource({ scroll });
  if (state.reveal) renderReveal();
  if (state.tour?.step === 3) renderTourStep(3, { focusPill: false });
}

function renderAll({ scroll = false } = {}) {
  renderCrumb();
  renderFailure();
  renderOrigin();
  renderPath();
  drawTiming();
  renderTree();
  markSource({ scroll });
  renderReveal();
  syncTourFocusButtons();
  if (state.tour?.step === 3) renderTourStep(3, { focusPill: false });
}

function renderCrumb() {
  const c = state.cases[state.ci];
  const f = state.failByN.get(state.sel);
  $('#crumb-case').textContent = c ? c.name : '';
  $('#crumb-test').textContent = f ? `${f.test} / ${f.out} @ Edge ${f.edge}` : '';
}

// ------------------------------------------------------------------ the failure
function plainEnglishFailure(f, bits) {
  const bitNote = bits.length === 1 ? ` (bit ${bits[0]} flipped)` : bits.length > 1 ? ` (${bits.length} bits differ)` : '';
  if (f.out === 'mem_addr') {
    return `In plain English: during ${f.test}, the CPU asked memory for address ${hexv(f.actual)} instead of ${hexv(f.expected)}${bitNote}. Walk down the causal path below to see which register write produced that wrong address.`;
  }
  if (f.out === 'mem_instr') {
    return `In plain English: during ${f.test}, the CPU's instruction-fetch flag (mem_instr) was ${hexv(f.actual)} when the reference CPU kept it ${hexv(f.expected)}. Watch reference deltas below so equal-value dependencies are not mistaken for the bug.`;
  }
  if (f.out === 'trap') {
    return `In plain English: during ${f.test}, the CPU raised its error trap pin (${hexv(f.actual)}) while the reference CPU kept running cleanly (${hexv(f.expected)}). Follow the control guards below to see which earlier decision triggered the trap.`;
  }
  return `In plain English: output pin ${f.out} disagreed with the reference run during ${f.test} (${hexv(f.actual)} vs ${hexv(f.expected)})${bitNote}.`;
}

function renderFailure() {
  const f = state.failByN.get(state.sel);
  const box = $('#failure'); box.textContent = '';
  if (!f) return;
  const width = (String(f.expected).replace(/^0x/, '').length) * 4;
  const bits = wrongBitList(f.diff_mask, width);
  box.append(
    h('h2', {}, h('span', { class: 'v' }, f.out), ' read ', h('span', { class: 'v bad' }, hexv(f.actual)), ` at Edge ${f.edge}, expected `,
      h('span', { class: 'v exp' }, hexv(f.expected))),
    h('p', { class: 'facts' }, `Test `, h('span', { class: 'mono' }, f.test),
      f.rel_edge != null ? `, ${f.rel_edge} edges into ${f.subcase}` : '', `, ${fmt(f.time_ns)} ns. `,
      bits.length ? `${bits.length === 1 ? `Bit ${bits[0]} differs` : `Bits ${bits.join(', ')} differ`} (mask ${hexv(f.diff_mask)}).` : ''),
    h('p', { class: 'plain-summary' }, plainEnglishFailure(f, bits)));
}

function wrongBitList(mask, width) {
  let m; try { m = BigInt(mask); } catch (_) { return []; }
  const out = [];
  for (let b = width - 1; b >= 0; b--) if ((m >> BigInt(b)) & 1n) out.push(b);
  return out;
}

// ------------------------------------------------------------------ the likely origin
function getLineFourMetrics(line) {
  if (line == null || !state.run) return null;
  if (state.lineMetricsCache.has(line)) return state.lineMetricsCache.get(line);
  const row = state.run(`Unified 4-metric line evidence (L${line})`, Q.lineFourMetrics, { line })[0] || null;
  state.lineMetricsCache.set(line, row);
  return row;
}

function pinWriteImpact(line, signal) {
  if (line == null || !state.run) return;
  const samePin = state.pinnedWrite && state.pinnedWrite.line === line && state.pinnedWrite.signal === signal;
  if (samePin) {
    state.pinnedWrite = null;
    renderOrigin();
    return;
  }
  const receiptIndex = state.qlog.length;
  const rows = state.run(`Pin write impact: ${signal} @ L${line}`, Q.pinnedWriteImpact, { line, signal: signal || null });
  state.pinnedWrite = { line, signal, rows, receiptIndex };
  renderOrigin();
}

function eventVerdict(target) {
  const delta = target?.delta || 'no_ref';
  const directData = (state.kids.get(target.n) || []).filter(k => k.via_kind === 'data');
  if (delta === 'same') {
    return {
      cls: 'warn',
      label: 'Matched reference — not divergence origin',
      detail: `At Edge ${target.edge}, ${target.signal} = ${hexv(target.value)} matched the unmodified reference (${hexv(target.ref_value)}). This event is a dependency boundary, not where the bug began.`,
    };
  }
  if (delta === 'different') {
    const hasDiffInput = directData.some(k => k.delta === 'different');
    return {
      cls: hasDiffInput ? 'info' : 'verified',
      label: hasDiffInput ? 'Propagated divergence (differs from reference)' : 'Divergence origin (differs from reference)',
      detail: `Actual ${hexv(target.value)} vs reference ${hexv(target.ref_value)}${target.bit_mask ? ` (bit mask ${hexv(target.bit_mask)})` : ''}.`,
    };
  }
  return {
    cls: 'neutral',
    label: 'Dependency boundary (no internal reference diff)',
    detail: 'Recorded in the backward slice without an internal reference mismatch comparison at this node.',
  };
}

function renderCounterfactualCard(f, target) {
  const caseId = state.cases[state.ci]?.id;
  const cf = state.cfReceipts?.[caseId];
  if (!cf) return null;

  // Case A: 4-arm independent Icarus Verilog counterfactual receipt (e.g. m06)
  if (Array.isArray(cf.arms) && cf.arms.length) {
    const relevant = f?.id === cf.obs_id || target?.line === cf.line;
    if (!relevant) return null;
    const verdictLabel = v => ({
      recovered_expected: 'Recovered expected',
      no_effect: 'No effect (control)',
      reproduced_bug: 'Reproduced bug',
    }[v] || v);
    const verdictClass = v => (v === 'recovered_expected' || v === 'reproduced_bug' ? 'pass' : 'neutral');
    const card = h('section', { class: 'cf-card', 'aria-label': 'Independent counterfactual verification' },
      h('div', { class: 'cf-head' },
        h('div', {},
          h('h3', {}, 'Independent Icarus Verilog counterfactual proof'),
          h('p', { class: 'cf-sub' },
            `Tested directly on unmodified vs. failing RTL in ${(cf.simulator || 'Icarus Verilog').replace(/\s*\(\)$/, '')}: forcing `,
            h('code', {}, `${cf.signal}[${cf.bit}]`),
            ` at Edge ${cf.write_edge} (${cf.write_ns} ns, L${cf.line}) fixes `,
            h('code', {}, cf.actual_addr), ' → ', h('code', {}, cf.expected_addr),
            `, whereas forcing the earlier overwritten write at Edge ${cf.decoy_edge} (${cf.decoy_ns} ns) has no effect.`)),
        h('span', { class: 'cf-badge verified' }, `${cf.arms.length}/${cf.arms.length} arms verified`)),
      h('table', { class: 'cf-table' },
        h('thead', {}, h('tr', {},
          h('th', { scope: 'col' }, 'Intervention arm'),
          h('th', { scope: 'col' }, 'RTL'),
          h('th', { scope: 'col' }, 'mem_addr'),
          h('th', { scope: 'col' }, 'Verdict'))),
        h('tbody', {}, cf.arms.map(arm => h('tr', {},
          h('td', {}, arm.label),
          h('td', { class: 'mono' }, arm.design),
          h('td', { class: 'mono' }, arm.result),
          h('td', {}, h('span', { class: `cf-pill ${verdictClass(arm.verdict)}` }, verdictLabel(arm.verdict))))))),
      h('div', { class: 'cf-foot' },
        h('span', {}, 'Reproduce locally: ', h('code', {}, cf.repro_cmd || 'python3 tests/witness_gate.py counterfactual')),
        h('button', { type: 'button', class: 'link', onclick: e => copyText(cf.repro_cmd || 'python3 tests/witness_gate.py counterfactual', e.currentTarget) }, 'Copy command')));
    return card;
  }

  // Case B: Equal-value false-attribution rejection receipt (e.g. m22)
  if (cf.rejected_line != null) {
    const relevant = f?.id === cf.obs_id || target?.line === cf.verified_line || target?.line === cf.rejected_line;
    if (!relevant) return null;
    return h('section', { class: 'cf-card is-falsified', 'aria-label': 'Equal-value soundness verification' },
      h('div', { class: 'cf-head' },
        h('div', {},
          h('h3', {}, 'Soundness check: equal-value false attribution rejected'),
          h('p', { class: 'cf-sub' },
            `A naive equal-value traversal walks from `, h('code', {}, `${cf.verified_signal} (L${cf.verified_line})`),
            ` onto `, h('code', {}, `${cf.rejected_signal} (L${cf.rejected_line})`),
            `. ${cf.rejected_reason} Relate stops at `, h('strong', {}, `L${cf.verified_line}`), '.')),
        h('span', { class: 'cf-badge verified' }, `Rejected L${cf.rejected_line} → L${cf.verified_line}`)),
      h('div', { class: 'cf-foot' },
        h('span', {}, 'Verify with gate: ', h('code', {}, cf.repro_cmd || 'python3 tests/witness_gate.py quick')),
        h('button', { type: 'button', class: 'link', onclick: e => copyText(cf.repro_cmd || 'python3 tests/witness_gate.py quick', e.currentTarget) }, 'Copy command')));
  }
  return null;
}

function renderOrigin() {
  const box = $('#origin'); box.textContent = '';
  const f = state.failByN.get(state.sel);
  const target = state.path[state.path.length - 1];
  if (!target) return;
  const st = target.line != null ? stmtStats(target.line) : null;
  const group = state.groups.find(g => g.line === state.groupOf.get(state.sel));
  const isPinned = target.line != null && state.pinnedWrite?.line === target.line && state.pinnedWrite?.signal === target.signal;

  box.append(h('div', { class: 'origin-head' },
    h('h2', {}, state.target != null ? 'Traced causal origin (Relate path)' : state.via != null ? 'Origin on chosen path' : 'Statistical hint on trail',
      target.line != null ? h('span', { class: 'oline' }, lineLabel(target.line)) : null),
    h('div', { class: 'origin-btns' },
      target.line != null ? h('button', {
        type: 'button',
        class: 'btn sm' + (isPinned ? ' primary' : ''),
        id: 'pin-write-btn',
        'aria-pressed': String(isPinned),
        onclick: () => pinWriteImpact(target.line, target.signal),
      }, isPinned ? 'Unpin write' : 'Pin write impact') : null,
      h('button', { type: 'button', class: 'btn sm', id: 'copy-note', onclick: copyNote }, 'Copy as bug note'))));

  if (target.line == null) {
    box.append(h('p', { class: 'origin-none' }, 'No statement on this trail is ranked. The trail ends at an input, a constant, or a reset value.'));
    return;
  }

  const verdict = eventVerdict(target);
  box.append(h('div', { class: `verdict-row ${verdict.cls}` },
    h('span', { class: `verdict-badge ${verdict.cls}` }, verdict.label),
    h('span', { class: 'verdict-detail' }, verdict.detail)));

  box.append(h('pre', { class: 'origin-code' }, h('code', {}, span(target.line).map(l => (state.text.get(l) || '').replace(/^\s+/, '')).join('\n'))));
  const dl = h('dl', { class: 'origin-facts' });
  const fact = (k, ...v) => dl.append(h('dt', {}, k), h('dd', {}, ...v));
  fact('Change', h('span', { class: 'mono' }, target.signal), ...monoValues(` ${verbFor(target)} at Edge ${target.edge}${target.time_ns != null ? ` (${fmt(target.time_ns)} ns)` : ''}, ${plural(state.path.length - 1, 'step', 'steps')} before the failure`));
  const w = state.wave.get(target.edge);
  if (w && state.data.watch) {
    const vals = state.data.watch.filter(k => w[`pre_${k}`] != null)
      .map(k => h('span', { class: 'iv-pair' }, h('span', { class: 'k' }, k), ' ', bare(w[`pre_${k}`])));
    if (vals.length) fact(`Inputs at Edge ${target.edge}`, vals);
  }
  const m4 = getLineFourMetrics(target.line);
  if (m4) {
    fact('Line metrics', h('div', { class: 'metric-pills' },
      h('span', { class: 'metric-pill', title: 'Failing checks whose causal graph writes at this line (AT)' },
        h('b', {}, fmt(m4.write_failures)), ` write fails (${plural(m4.write_tests, 'test', 'tests')})`),
      h('span', { class: 'metric-pill', title: 'Failing checks whose backward slice touched this line (TOUCHES)' },
        h('b', {}, fmt(m4.slice_touches)), ' slice touches'),
      h('span', { class: 'metric-pill', title: 'Failing checks gated by a control decision at this line' },
        h('b', {}, fmt(m4.control_guards)), ' control guards'),
      h('span', { class: 'metric-pill', title: 'Passing checks that read this line' },
        h('b', {}, fmt(m4.pass_reads)), ' passing reads')));
  }
  if (st) fact('Statistical rank', `Ochiai rank #${st.best} of ${state.suspects.length} (${fmt(st.ef)} failing / ${fmt(st.ep)} passing reads). `,
    h('span', { class: 'caveat' }, 'Correlation only — rely on reference deltas and causal paths above.'));
  if (group && group.line === span(target.line)[0]) fact('Group', `Top-ranked hint for ${plural(group.items.length, 'failure', 'failures')} in ${plural(group.tests.length, 'test', 'tests')}`);
  box.append(dl);

  if (state.pinnedWrite) {
    const pin = state.pinnedWrite;
    const totalPinFails = pin.rows.reduce((s, r) => s + r.fails, 0);
    box.append(h('div', { class: 'pin-banner', role: 'region', 'aria-label': 'Pinned write impact' },
      h('div', { class: 'pin-banner-head' },
        h('strong', {}, `Pinned: ${pin.signal} @ L${pin.line} impacts ${plural(totalPinFails, 'failing check', 'failing checks')} across ${plural(pin.rows.length, 'test/pin group', 'test/pin groups')}`),
        h('div', { class: 'pin-banner-actions' },
          h('button', { type: 'button', class: 'link', onclick: e => openQueries({ trigger: e.currentTarget, highlightIndex: pin.receiptIndex }) }, 'Inspect Cypher'),
          h('button', { type: 'button', class: 'btn xs', onclick: () => { state.pinnedWrite = null; renderOrigin(); } }, 'Unpin'))),
      h('div', { class: 'pin-chips' }, pin.rows.map(r => h('button', {
        type: 'button', class: 'btn xs',
        onclick: () => selectObs(r.sample_obs),
      }, `${r.test} · ${r.pin} (${fmt(r.fails)} fails, first @ Edge ${r.first_edge})`)) )));
  }

  const cfCard = renderCounterfactualCard(f, target);
  if (cfCard) box.append(cfCard);
}

const monoValues = s => s.split(/(\b0x[0-9a-fA-FxXzZ_]+)/).map((p, i) => i % 2 ? h('span', { class: 'mono' }, p) : p);

function verbFor(e) {
  if (e.kind === 'pin_mismatch') return `read ${hexv(e.value)} (expected ${hexv(e.expected_value)})`;
  if (e.kind === 'hold') return `kept ${hexv(e.value)}`;
  if (e.kind === 'mem_write') return `was written with ${hexv(e.value)}`;
  return `went from ${hexv(e.pre_value)} to ${hexv(e.value)}`;
}

// ------------------------------------------------------------------ the path
function decisionText(e) {
  if (!e.via_line) return null;
  const t = state.touchByLine.get(e.via_line), eff = state.byN.get(e.parent);
  if (t && eff && t.edge === eff.edge && t.sig && t.post != null && !t.sig.startsWith('$')) {
    const v = t.post === 'true' || t.post === 'false' ? `was ${t.post}` : `= ${t.post}`;
    return `L${e.via_line} ${t.sig} ${v}`;
  }
  return `L${e.via_line} ${strip(state.text.get(e.via_line))}`;
}

function relation(e) {
  const eff = state.byN.get(e.parent);
  if (!eff) return null;
  if (e.via_kind === 'control') return h('span', { class: 'rel ctrl' }, 'decided the branch: ', h('code', {}, decisionText(e)));
  return h('span', { class: 'rel data' }, `value flowed into ${eff.signal}`, e.via_line && e.via_line !== eff.line ? ` at L${e.via_line}` : '');
}

function valueText(e) {
  if (e.kind === 'pin_mismatch') return [h('span', { class: 'bad' }, bare(e.value)), ' expected ', h('span', { class: 'exp' }, bare(e.expected_value))];
  if (e.kind === 'hold') return `kept ${bare(e.value)}`;
  if (e.kind === 'mem_write') return `written ${bare(e.value)}`;
  return [bare(e.pre_value), h('span', { class: 'arrow', 'aria-label': 'to' }, ' → '), bare(e.value)];
}

function eventRow(e, { num, alt = false } = {}) {
  return h('div', { class: 'erow' },
    h('span', { class: 'enum' }, num ?? ''),
    h('span', { class: 'eat' }, `Edge ${e.edge}`),
    h('span', { class: 'esig' }, e.signal),
    h('span', { class: 'eval' }, valueText(e)),
    e.line != null ? h('span', { class: 'esrc' }, h('span', { class: 'eline' }, lineLabel(e.line)), h('code', {}, stmtText(e.line)))
                   : h('span', { class: 'esrc none' }, e.kind === 'hold' ? 'No assignment this cycle; it kept its value.' : e.kind === 'pin_mismatch' ? 'Output checked by the testbench.' : alt ? '' : 'Input or constant.'));
}

function renderPath() {
  const ol = $('#path'); ol.textContent = '';
  const tools = $('#path-tools'); tools.textContent = '';
  if (state.via != null || state.target != null) tools.append(h('button', { type: 'button', class: 'link', onclick: backToSuggested }, 'Reset path'));
  tools.append(h('span', { class: 'count' }, `${plural(state.path.length - 1, 'step', 'steps')}, ${plural(state.chain.length - 1, 'cause', 'causes')} traced`));
  const onPath = new Set(state.path.map(e => e.n));
  state.path.forEach((e, i) => {
    const isLast = i === state.path.length - 1;
    const ctrlIn = i > 0 && e.via_kind === 'control', ctrlOut = !isLast && state.path[i + 1].via_kind === 'control';
    const li = h('li', {
      class: 'step' + (i === 0 ? ' is-failure' : '') + (isLast && i > 0 ? ' is-origin' : '') + (ctrlIn ? ' in-ctrl' : '') + (ctrlOut ? ' out-ctrl' : ''),
      'data-n': e.n, tabindex: e.n === state.focus ? 0 : -1,
      onclick: ev => { if (!ev.target.closest('.alts')) setFocus(e.n); },
      onmouseenter: () => hoverStep(e.n, true), onmouseleave: () => hoverStep(e.n, false),
      onfocus: () => hoverStep(e.n, true), onblur: () => hoverStep(e.n, false),
    });
    if (i > 0) li.append(h('p', { class: `why ${e.via_kind === 'control' ? 'ctrl' : 'data'}` }, relation(e)));
    li.append(eventRow(e, { num: i === 0 ? '!' : String(i) }));
    const others = (state.kids.get(e.n) || []).filter(k => !onPath.has(k.n));
    if (others.length) {
      const sum = h('button', {
        type: 'button', class: 'alts-sum', 'aria-expanded': 'false',
        onclick: ev => { ev.stopPropagation(); const open = li.classList.toggle('pinned'); sum.setAttribute('aria-expanded', String(open)); },
      }, isLast ? `${plural(others.length, 'earlier cause', 'earlier causes')} below this step` : `+${plural(others.length, 'other cause', 'other causes')}`);
      const altRow = k => h('li', { class: 'alt' },
        h('p', { class: `why ${k.via_kind === 'control' ? 'ctrl' : 'data'}` }, relation(k)),
        eventRow(k, { alt: true }),
        h('button', { type: 'button', class: 'link follow', onclick: () => follow(k.n),
          title: `Route the path through ${k.signal} at Edge ${k.edge}` }, 'Follow'));
      const byGuard = new Map();
      for (const k of others) {
        const guard = k.via_line ?? null;
        if (!byGuard.has(guard)) byGuard.set(guard, []);
        byGuard.get(guard).push(k);
      }
      const grouped = others.length > 4 && byGuard.size < others.length;
      const items = grouped ? [...byGuard].map(([line, inputs]) =>
        h('li', {}, h('details', {},
          h('summary', {}, `${line == null ? 'No decision line' : 'L' + line} (${plural(inputs.length, 'input', 'inputs')})`),
          h('ul', {}, inputs.map(altRow))))) : others.map(altRow);
      li.append(h('div', { class: 'alts' }, sum, h('ul', {}, items)));
    }
    ol.append(li);
  });
  markPath();
}

function markPath() {
  for (const li of $$('#path .step')) {
    const cur = Number(li.dataset.n) === state.focus;
    li.classList.toggle('focus', cur);
    li.setAttribute('aria-current', String(cur));
    li.tabIndex = cur ? 0 : -1;
  }
}

function hoverStep(n, on) {
  const e = state.byN.get(n);
  for (const g of $$(`#diagram .dg-frag[data-ids~="${n}"]`)) g.classList.toggle('hover', on);
  const row = e?.line != null ? $('#code').children[e.line - 1] : null;
  if (row) for (const l of span(e.line)) $('#code').children[l - 1]?.classList.toggle('hover', on);
}

// ------------------------------------------------------------------ waveform of the path
function eventTitle(e) {
  if (e.kind === 'pin_mismatch') return `${e.signal} showed ${hexv(e.value)} at Edge ${e.edge}; expected ${hexv(e.expected_value)}`;
  if (e.kind === 'hold') return `${e.signal} kept ${hexv(e.value)} at Edge ${e.edge}`;
  if (e.kind === 'mem_write') return `${e.signal} written with ${hexv(e.value)} at Edge ${e.edge}${e.line ? `, L${e.line}` : ''}`;
  return `${e.signal} ${hexv(e.pre_value)} to ${hexv(e.value)} at Edge ${e.edge}${e.line ? `, L${e.line}` : ''}`;
}

function renderGuardNote() {
  const note = $('#wave-guard-note');
  const focused = state.byN.get(state.focus);
  const isGuard = e => e?.via_kind === 'control' && e.via_line != null;
  const cause = isGuard(focused) ? focused : state.path.find(isGuard);
  note.replaceChildren();
  note.hidden = !cause;
  if (!cause) return;
  const parent = state.byN.get(cause.parent);
  const read = state.touchByLine.get(cause.via_line);
  const observed = read?.edge === parent?.edge && read?.sig && !read.sig.startsWith('$') && read.post != null;
  const evidence = observed ? `${read.sig} = ${read.post} at Edge ${read.edge}`
    : `${cause.signal} = ${hexv(cause.value)} at Edge ${cause.edge}`;
  note.append('Control guard (', h('button', { type: 'button', class: 'link',
    onclick: () => scrollSourceToRow($('#code').children[cause.via_line - 1], 'auto') }, `L${cause.via_line}`), '): ', evidence);
}

function syncTimingMode() {
  const cone = state.timingMode === 'cone';
  $('#mode-wave').setAttribute('aria-pressed', String(!cone));
  $('#mode-cone').setAttribute('aria-pressed', String(cone));
  $('#diagram').hidden = cone;
  $('#cone-diagram').hidden = !cone;
  $('#toggle-wave-ctx').hidden = cone;
  $('#timing-title').textContent = cone ? 'Temporal cone' : 'Waveform of the path';
  if (cone) $('#wave-guard-note').hidden = true;
}

function setTimingMode(mode, receipt = null) {
  state.timingMode = mode;
  state.coneReceipt = receipt;
  state.coneExpanded.clear();
  $('#cone-diagram').replaceChildren();
  syncTimingMode();
  drawTiming($('#diagram .dg-row')?.scrollLeft);
}

function drawTiming(preserveScrollLeft = null) {
  if (state.timingMode === 'wave') { drawDiagram(preserveScrollLeft); return; }
  if (!state.coneReceipt && state.sel != null) {
    state.run('Recorded dependencies within 2 CAUSED_BY steps', Q.causalCone, { n: state.sel });
    state.coneReceipt = state.qlog.at(-1);
  }
  const receipt = state.coneReceipt;
  if (!receipt) { $('#cone-diagram').textContent = 'No failing observation selected.'; return; }
  // Console results can span multiple observations. Cross-probe using the event's own
  // observation and keep the receipt pinned while changing the selected path.
  const owner = n => state.byN.has(n) ? state.sel : state.eventObs.get(n);
  renderCone($('#cone-diagram'), receipt.sampleRows, {
    caption: receipt.cypher === Q.causalCone ? 'Recorded dependencies within 2 CAUSED_BY steps' : 'Dependencies in this query result',
    pathIds: state.path.map(e => e.n), focus: state.focus, expanded: state.coneExpanded,
    canSelect: n => state.failByN.has(owner(n)),
    onSelect: n => {
      const obs = owner(n);
      if (obs !== state.sel) {
        state.timingMode = 'wave';
        selectObs(obs);
        state.timingMode = 'cone';
        state.coneReceipt = receipt;
        syncTimingMode();
      }
      if (state.path.some(e => e.n === n)) setFocus(n);
      else showEventPath(n, n);
      $('#cone-diagram [data-event="' + n + '"]')?.focus({ preventScroll: true });
    },
    onExpand: key => {
      if (state.coneExpanded.has(key)) state.coneExpanded.delete(key);
      else state.coneExpanded.add(key);
      drawTiming();
    },
  });
}

function viewReceipt(q) {
  closeQueries();
  // Changing observations may rebuild the path, but the graph always receives
  // the clicked receipt, including its original row order and sentinel.
  state.timingMode = 'wave';
  if (q.obsN != null && q.obsN !== state.sel) selectObs(q.obsN);
  if (state.view !== 'debug') setView('debug');
  setTimingMode('cone', q);
  $('#mode-cone').focus({ preventScroll: true });
  $('.timing-sec').scrollIntoView({ behavior: smooth(), block: 'start' });
}

function drawDiagram(preserveScrollLeft = null) {
  renderGuardNote();
  const path = state.path;
  if (!path.length) { renderDiagram($('#diagram'), null); return; }
  const rowOf = new Map(), rows = [];
  for (const e of path) if (!rowOf.has(e.signal)) {
    rowOf.set(e.signal, rows.length);
    rows.push({ name: e.signal, tag: e.kind === 'pin_mismatch' ? 'output pin' : e.kind === 'mem_write' ? 'memory word' : null });
  }
  const columns = [...new Set(path.map(e => e.edge))].sort((a, b) => a - b);
  const times = {};
  for (const e of path) if (e.time_ns != null) times[e.edge] = e.time_ns;
  const cells = new Map();
  path.forEach((event, step) => {
    const key = `${rowOf.get(event.signal)}:${event.edge}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push({ event, step });
  });
  const frags = Array.from(cells.values(), entries => {
    const events = entries.map(entry => entry.event);
    const first = events[0], ids = events.map(e => e.n);
    const title = events.map(e => [
      `Event ${e.n} · ${e.kind} · ${e.signal} at Edge ${e.edge}`,
      `before ${hexv(e.pre_value)}, after ${hexv(e.value)}`,
      e.expected_value != null ? `expected ${hexv(e.expected_value)}` : null,
      e.line != null ? `L${e.line}` : null,
    ].filter(Boolean).join(' · ')).join('\n');
    return {
      n: first.n, ids, row: rowOf.get(first.signal), edge: first.edge,
      pre: first.pre_value, post: first.value, focus: ids.includes(state.focus),
      pin: events.some(e => e.kind === 'pin_mismatch'), heldKind: events.some(e => e.kind === 'hold'),
      expected: events.find(e => e.expected_value != null)?.expected_value,
      line: events.find(e => e.line != null)?.line, badge: entries.find(entry => entry.step > 0)?.step ?? null,
      title,
    };
  });
  const arrows = path.slice(1).map(e => ({
    from: e.n, to: e.parent, kind: e.via_kind, on: true, guard: e.via_line,
    title: `${eventTitle(e)} → ${eventTitle(state.byN.get(e.parent))}`,
  }));
  const ctx = [];
  if (state.showCtx && state.wave.size && state.data.watch) {
    for (const w of state.data.watch) {
      const key = `pre_${w}`, values = {};
      for (const e of columns) { const s = state.wave.get(e); if (s && s[key] != null) values[e] = s[key]; }
      if (Object.keys(values).length) ctx.push({ name: `${w} before`, values });
    }
  }
  renderDiagram($('#diagram'), {
    columns, times, rows, frags, arrows, ctx,
    aria: `Waveform of the path from ${path[0].signal} at Edge ${path[0].edge} back to ${path[path.length - 1].signal} at Edge ${path[path.length - 1].edge}`,
  }, {
    // Repeated activation cycles the events sharing one waveform cell.
    onPick: (n, ids) => setFocus(ids.length > 1 ? ids[(ids.indexOf(state.focus) + 1) % ids.length] : n),
    onPickControl: setFocus, showCtx: state.showCtx, preserveScrollLeft,
  });
}

// ------------------------------------------------------------------ whole cause tree
function renderTree() {
  const det = $('#tree'); det.textContent = '';
  if (!state.chain.length) return;
  const onPath = new Set(state.path.map(e => e.n));
  det.append(h('summary', {}, `All ${plural(state.chain.length, 'event', 'events')} in this failure's cause tree`));
  const ol = h('ol');
  const walk = (e, d) => {
    ol.append(h('li', { class: onPath.has(e.n) ? 'on' : '' }, h('button', {
      type: 'button', style: `padding-left:${6 + d * 16}px`,
      onclick: () => (onPath.has(e.n) ? setFocus(e.n) : follow(e.n)),
    },
    `Edge ${e.edge}  ${e.signal}  ${e.kind === 'pin_mismatch' ? `${bare(e.value)} (expected ${bare(e.expected_value)})` : e.kind === 'hold' ? `kept ${bare(e.value)}` : `${bare(e.pre_value)} → ${bare(e.value)}`}${e.line ? `  ${lineLabel(e.line)}` : ''}`)));
    for (const k of state.kids.get(e.n) || []) walk(k, d + 1);
  };
  const root = state.chain.find(e => e.step === 0);
  if (root) walk(root, 0);
  det.append(ol);
}

// ------------------------------------------------------------------ bug note
function noteText() {
  const f = state.failByN.get(state.sel), target = state.path[state.path.length - 1];
  const out = [`Failure: ${f.out} = ${hexv(f.actual)} at Edge ${f.edge} (${f.time_ns} ns), expected ${hexv(f.expected)}. Test ${f.test}${state.cases[state.ci] ? `, ${state.cases[state.ci].design || ''}` : ''}.`];
  if (target?.line != null) {
    const st = stmtStats(target.line);
    out.push(`Traced origin: ${lineLabel(target.line)}  ${stmtText(target.line)}`);
    if (st) out.push(`  Read by ${st.ef} of ${state.meta.fail_obs} failing and ${st.ep} of ${state.meta.pass_obs} passing observations (Ochiai rank ${st.best} of ${state.suspects.length}).`);
  }
  out.push('Path from the failure back to the origin:');
  const w = Math.max(...state.path.map(e => String(e.signal).length));
  state.path.forEach((e, i) => {
    const val = e.kind === 'pin_mismatch' ? `${hexv(e.value)} (expected ${hexv(e.expected_value)})` : e.kind === 'hold' ? `kept ${hexv(e.value)}`
      : e.kind === 'mem_write' ? `written ${hexv(e.value)}` : `${hexv(e.pre_value)} -> ${hexv(e.value)}`;
    out.push(`  ${String(i).padStart(2)}  Edge ${String(e.edge).padEnd(5)} ${String(e.signal).padEnd(w)}  ${val.padEnd(22)}${e.line != null ? `${lineLabel(e.line)}  ${stmtText(e.line)}` : ''}`);
    if (i > 0 && e.via_kind === 'control') out.push(`      decided the branch of step ${i - 1}: ${decisionText(e)}`);
  });
  return out.join('\n');
}

async function copyText(text, btn, doneLabel = 'Copied') {
  const orig = btn.textContent;
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch (_) {
    const ta = h('textarea', { class: 'sr-only' }); ta.value = text; document.body.append(ta); ta.select();
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    ta.remove();
  }
  btn.textContent = ok ? doneLabel : 'Copy failed';
  setTimeout(() => { if (btn.isConnected) btn.textContent = orig; }, 1600);
}

function copyNote() { copyText(noteText(), $('#copy-note')); }

// ------------------------------------------------------------------ source (with compact indent, wrap toggle & auto-scrollLeft)
const KW = /\b(module|endmodule|input|output|inout|wire|reg|always|posedge|negedge|begin|end|if|else|case|casez|casex|endcase|default|assign|localparam|parameter|task|endtask|function|endfunction|for|integer)\b/g;

function highlight(text) {
  const frag = document.createDocumentFragment();
  if (!text) { frag.append(h('span', { class: 'blank' }, ' ')); return frag; }
  const lead = text.match(/^\s*/)[0];
  if (lead) frag.append(h('span', { class: 'ind' }, lead));
  text = text.slice(lead.length);
  const ci = text.indexOf('//');
  const code = ci >= 0 ? text.slice(0, ci) : text, comment = ci >= 0 ? text.slice(ci) : '';
  const re = new RegExp(`${KW.source}|(\\d+'[bdhBDH][0-9a-fA-FxzXZ_]+|\\b\\d+\\b)`, 'g');
  let last = 0, m;
  while ((m = re.exec(code))) {
    if (m.index > last) frag.append(code.slice(last, m.index));
    frag.append(h('span', { class: m[1] ? 'tok-k' : 'tok-n' }, m[0]));
    last = m.index + m[0].length;
  }
  if (last < code.length) frag.append(code.slice(last));
  if (comment) frag.append(h('span', { class: 'tok-c' }, comment));
  return frag;
}

function renderSource() {
  const box = $('#code'); box.textContent = '';
  const top = state.suspects[0];
  for (const l of state.lines) {
    const s = state.susByLine.get(l.no);
    const hot = s && s.best <= 10;
    const heat = hot && top ? Math.max(0.25, 1 - (s.best - 1) / 10) : 0;
    const leadCols = (l.text || '').match(/^\s*/)[0].replace(/\t/g, '  ').length;
    const row = h('div', { class: 'ln' + (hot ? ' hot' : ''), 'data-no': l.no, id: `L${l.no}` },
      h('span', { class: 'gut' }, hot ? h('i', { class: 'heat', style: `opacity:${heat.toFixed(2)}` }) : null),
      h('span', { class: 'no', title: s ? `Ochiai rank ${s.best} of ${state.suspects.length}: read by ${s.ef} failing and ${s.ep} passing observations` : 'Not read by any failing observation' }, l.no),
      h('span', { class: 'tx' }, highlight(l.text)),
      h('span', { class: 'iv', style: `padding-left:${Math.min(leadCols, 24)}ch` }));
    box.append(row);
  }
}

function scrollSourceToRow(row, behavior = 'auto') {
  const box = $('#code');
  if (!box || !row) return;
  const boxRect = box.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();
  const y = rowRect.top - boxRect.top + box.scrollTop;
  const top = Math.max(0, y - box.clientHeight / 2 + row.offsetHeight / 2);

  // Only scroll horizontally if the focused statement actually overflows the right edge of #code
  let left = 0;
  if (!state.wrapSource) {
    const tx = row.querySelector('.tx');
    const ind = row.querySelector('.ind');
    if (tx && ind) {
      const txRight = tx.getBoundingClientRect().right - boxRect.left + box.scrollLeft;
      if (txRight > box.clientWidth - 12) {
        const indentPx = ind.getBoundingClientRect().width;
        left = Math.max(0, Math.min(indentPx - 16, txRight - box.clientWidth + 24));
      }
    }
  }
  // Single atomic scrollTo({ top, left }) so horizontal alignment never cancels vertical scroll
  box.scrollTo({ top, left, behavior });
}

function updateSourceLink(link, line) {
  const localSource = state.agent.sources?.[state.cases[state.ci]?.id];
  link.hidden = !localSource || line == null;
  if (link.hidden) link.removeAttribute('href');
  else {
    const encoded = localSource.replaceAll('\\', '/').split('/').map(encodeURIComponent).join('/');
    link.href = `vscode://file/${encoded.replace(/^\//, '')}:${line}`;
  }
}

function markSource({ scroll = false } = {}) {
  const box = $('#code');
  for (const row of box.children) {
    row.classList.remove('trail', 'focus', 'pin', 'is-origin', 'planted', 'read', 'hover', 'asked');
    const iv = row.querySelector('.iv'); iv.textContent = ''; iv.className = 'iv';
  }
  const get = no => box.children[no - 1];
  const note = (no, text, cls) => { const iv = get(span(no).at(-1))?.querySelector('.iv'); if (iv && !iv.textContent) { iv.textContent = text; if (cls) iv.classList.add(cls); } };
  for (const [line] of state.touchByLine) get(line)?.classList.add('read');
  const path = state.path;
  for (const e of path) {
    if (e.line != null) for (const l of span(e.line)) get(l)?.classList.add('trail');
    if (e.via_line) get(e.via_line)?.classList.add('trail');
    if (e.line != null && e.kind !== 'pin_mismatch' && e.kind !== 'hold') note(e.line, `wrote ${bare(e.value)} at Edge ${e.edge}`);
    if (e.via_line && e.via_kind === 'control') {
      const t = state.touchByLine.get(e.via_line);
      if (t && t.post != null) note(e.via_line, t.post === 'true' || t.post === 'false' ? `${t.sig && !t.sig.startsWith('$') ? t.sig + ' ' : ''}was ${t.post} at Edge ${t.edge}` : `${t.sig || 'value'} = ${t.post} at Edge ${t.edge}`, 'ctrl');
    }
  }
  if (state.asked) for (const l of state.asked.lines) {
    for (const x of span(l)) get(x)?.classList.add('asked');
    if (state.asked.label) note(l, state.asked.label, 'asked');
  }
  const root = path[0];
  if (root?.line) { get(root.line)?.classList.add('pin'); note(root.line, `${root.signal} showed ${bare(root.value)} at Edge ${root.edge}, expected ${bare(root.expected_value)}`); }
  const origin = path[path.length - 1];
  if (origin?.line != null && path.length > 1) for (const l of span(origin.line)) get(l)?.classList.add('is-origin');

  const focus = state.byN.get(state.focus);
  const line = focus?.line;
  const copy = $('#copy-file-line');
  copy.disabled = line == null;
  copy.title = line == null ? 'No recorded source line for this event' : `Copy project.v:${line}`;
  copy.setAttribute('aria-label', line == null ? 'Copy location' : `Copy location project.v:${line}`);
  updateSourceLink($('#open-vscode'), line);
  const target = focus?.line ?? focus?.via_line ?? state.asked?.lines?.[0];
  if (target != null) {
    for (const l of span(target)) get(l)?.classList.add('focus');
    if (scroll) {
      const row = get(target);
      scrollSourceToRow(row, 'auto');
    }
  }
  if (state.reveal) {
    for (const l of state.reference?.mutated_lines || []) get(l)?.classList.add('planted');
  }
}

const contaminationNotice = 'Reference diff revealed — this session is no longer blind. Switch cases to reset.';

function renderOverviewDiff() {
  const diffBox = $('#ov-diff-box');
  const annotation = state.reference;
  diffBox.textContent = '';
  if (!state.reveal) {
    diffBox.append(h('div', { class: 'diff-cover' },
      h('span', {}, 'Planted change hidden.'),
      h('button', { type: 'button', class: 'btn xs', onclick: () => setReveal(true) }, 'Show planted change')));
  } else if (annotation?.mutant_note) {
    const lines = annotation.mutated_lines || [];
    const loc = lines.length ? (lines.length > 1 ? `L${lines[0]}–${lines[lines.length - 1]}` : `L${lines[0]}`) : 'planted line';
    diffBox.append(h('span', { class: 'diff-meta' }, `Reference change in project.v at ${loc}:`));
    const parts = annotation.mutant_note.split(/\s*->\s*/);
    if (parts.length === 2) {
      diffBox.append(
        h('span', { class: 'diff-line del' }, `- ${parts[0].trim()}`),
        h('span', { class: 'diff-line add' }, `+ ${parts[1].trim()}`));
    } else {
      diffBox.append(h('span', { class: 'diff-line add' }, annotation.mutant_note));
    }
  } else {
    diffBox.append(h('span', { class: 'diff-meta' }, state.referenceStatus || 'No reference diff is available for this case.'));
  }

  if (state.revealedInAttempt) diffBox.append(h('p', { class: 'blind-notice' }, contaminationNotice));
}

async function setReveal(enabled) {
  const token = state.loadToken;
  state.reveal = enabled;
  $('#reveal').checked = enabled;
  if (enabled) {
    state.revealedInAttempt = true;
    if (!state.referenceRequest) {
      state.referenceStatus = 'Loading reference diff…';
      const url = state.cases[state.ci].file.replace(/\.json$/, '.reveal.json');
      state.referenceRequest = fetch(url).then(response => {
        if (response.status === 404) return null;
        if (!response.ok) throw new Error('Reference request failed');
        return response.json();
      });
    }
  }
  const refresh = () => {
    renderOverviewDiff();
    renderReveal();
    markSource();
    if (state.tour?.step === 3) renderTourStep(3, { focusPill: false });
  };
  refresh();
  if (!enabled) return;
  try {
    const annotation = await state.referenceRequest;
    if (token !== state.loadToken) return;
    state.reference = annotation;
    state.referenceStatus = '';
  } catch {
    if (token !== state.loadToken) return;
    state.referenceStatus = 'Could not load the reference diff. Toggle Show planted change to retry.';
    state.referenceRequest = null;
  }
  refresh();
}
function renderReveal() {
  const note = $('#reveal-note');
  const annotation = state.reference;
  note.replaceChildren();
  note.hidden = !state.revealedInAttempt;
  if (!state.revealedInAttempt) return;
  note.append(h('p', { class: 'blind-notice' }, contaminationNotice));
  if (!state.reveal) return;
  if (!annotation?.has_ground_truth) {
    note.append(state.referenceStatus || 'No reference diff is available for this case.');
    return;
  }
  const lines = annotation.mutated_lines || [];
  const label = lines.length > 1 ? `L${lines[0]}–${lines[lines.length - 1]}` : `L${lines[0]}`;
  const target = state.byN.get(state.focus);
  const hit = target?.line != null && span(target.line).some(l => lines.includes(l));
  const ranked = state.suspects.filter(r => lines.includes(r.line)).sort((a, b) => a.best - b.best)[0];
  note.append(
    h('b', {}, `Planted modification (${label}): `),
    annotation.mutant_note ? h('code', {}, annotation.mutant_note) : '',
    ' — ',
    hit ? 'Currently focused on this planted line. '
        : (ranked ? `Ochiai ranks it #${ranked.best} of ${state.suspects.length}.`
                  : 'Not ranked by Ochiai; trace CAUSED_BY edges to locate it.'));
  note.hidden = false;
}

// ------------------------------------------------------------------ queries drawer and console
function logQuery(name, cypher, ms, rows, params = null, sampleRows = [], scope = 'In-tab Relate WASM') {
  state.qlog.push({ name, cypher, ms, rows, params, sampleRows, scope,
    caseId: state.cases[state.ci].id, obsN: state.sel });
  updateQueryCount();
  if (!$('#queries').hidden) renderQlog();
}
function updateQueryCount() { $('#query-count').textContent = fmt(state.qbuild.length + state.qlog.length); }

function tidy(q) {
  const lines = q.replace(/\s+$/, '').split('\n');
  const ind = Math.min(...lines.slice(1).filter(l => l.trim()).map(l => l.match(/^ */)[0].length), 99);
  return lines.map((l, i) => (i && ind < 99 ? l.slice(ind) : l)).join('\n');
}
const CY_KW = /\b(MATCH|OPTIONAL|WHERE|RETURN|WITH|ORDER|BY|LIMIT|SKIP|UNWIND|AS|DISTINCT|CREATE|MERGE|SET|DELETE|DETACH|REMOVE|CALL|YIELD|AND|OR|NOT|XOR|IN|IS|NULL|ASC|DESC|CASE|WHEN|THEN|ELSE|END|INDEX|FOR|ON|UNION|ALL|EXISTS|TRUE|FALSE)\b/gi;
function highlightCypher(q) {
  const frag = document.createDocumentFragment();
  const re = new RegExp(`(//[^\\n]*)|('(?:[^'\\\\]|\\\\.)*'|"(?:[^"\\\\]|\\\\.)*")|(\\$[A-Za-z_]\\w*)|${CY_KW.source}`, 'gi');
  let last = 0, m;
  while ((m = re.exec(q))) {
    if (m.index > last) frag.append(q.slice(last, m.index));
    frag.append(h('span', { class: m[1] ? 'cy-c' : m[2] ? '' : m[3] ? 'cy-p' : 'cy-k' }, m[0]));
    last = m.index + m[0].length;
  }
  if (last < q.length) frag.append(q.slice(last));
  return frag;
}

function entry(q, verb) {
  const head = h('div', { class: 'receipt-head' }, h('strong', { class: 'who' }, q.name),
    h('button', { type: 'button', class: 'link', onclick: e => copyText(q.cypher, e.currentTarget) }, 'Copy'));
  if (q.sampleRows && graphColumns(q.sampleRows)) {
    head.append(h('button', { type: 'button', class: 'link', onclick: () => viewReceipt(q) }, 'View as graph'));
  }
  const li = h('li', { 'data-name': q.name }, head, h('pre', {}, highlightCypher(tidy(q.cypher))));
  if (q.scope === 'Local native snapshot') li.append(h('small', { class: 'query-scope' }, q.scope));
  if (q.params && Object.keys(q.params).length) {
    li.append(h('div', { class: 'qparams' }, 'Params: ', h('code', {}, JSON.stringify(q.params))));
  }
  if (q.error) li.append(h('div', { class: 'res err' }, q.error));
  else li.append(h('div', { class: 'res' }, `${plural(q.rows, 'row', 'rows')} ${verb} in ${q.ms < 10 ? q.ms.toFixed(1) : fmt(Math.round(q.ms))} ms`));
  if (q.table && q.table.length) {
    const cols = Object.keys(q.table[0]);
    li.append(h('table', {}, h('thead', {}, h('tr', {}, cols.map(c => h('th', {}, c)))),
      h('tbody', {}, q.table.map(r => h('tr', {}, cols.map(c => h('td', {}, typeof r[c] === 'object' && r[c] !== null ? JSON.stringify(r[c]) : String(r[c]))))))));
  }
  return li;
}

function renderQlog() {
  const ol = $('#qlog'); ol.textContent = '';
  if (state.qbuild.length) {
    const total = state.qbuild.reduce((a, q) => a + q.ms, 0);
    const det = h('details', {}, h('summary', { class: 'who' },
      `// Built this graph with ${plural(state.qbuild.length, 'write query', 'write queries')}: ${fmt(state.counts.nodes)} nodes and ${fmt(state.counts.rels)} relationships in ${(total / 1000).toFixed(1)} s`));
    const inner = h('ol', { class: 'transcript nested' });
    for (const q of state.qbuild) inner.append(entry(q, 'written'));
    det.append(inner);
    ol.append(h('li', {}, det));
  }
  state.qlog.forEach((q, index) => {
    const li = entry(q, 'returned');
    li.dataset.queryIndex = index;
    ol.append(li);
  });
  ol.scrollTop = ol.scrollHeight;
}

let lastQueryTrigger = null;
function openQueries({ trigger = document.activeElement, highlightIndex } = {}) {
  lastQueryTrigger = trigger;
  $('#queries').hidden = false; $('#open-queries').setAttribute('aria-expanded', 'true');
  renderQlog();
  const ta = $('#qinput'); ta.focus(); ta.setSelectionRange(0, 0); ta.scrollTop = 0;
  if (highlightIndex != null) {
    const li = $(`#qlog [data-query-index="${highlightIndex}"]`);
    if (li) {
      scrollWithin($('#qlog'), li, 'start');
      li.classList.add('q-highlight');
      setTimeout(() => li.classList.remove('q-highlight'), 2200);
    }
  }
}
function closeQueries() {
  $('#queries').hidden = true; $('#open-queries').setAttribute('aria-expanded', 'false'); (lastQueryTrigger?.isConnected ? lastQueryTrigger : $('#open-queries')).focus({ preventScroll: true });
  lastQueryTrigger = null;
}

// ------------------------------------------------------------------ chrome & keyboard wiring
function wireChrome() {
  for (const btn of $$('.section-jumps button')) {
    btn.addEventListener('click', () => $(btn.dataset.jump).scrollIntoView({ block: 'start', behavior: smooth() }));
  }
  $('#copy-file-line').addEventListener('click', ev => {
    const line = state.byN.get(state.focus)?.line;
    if (line != null) copyText(`project.v:${line}`, ev.currentTarget);
  });
  $('#nav-overview').addEventListener('click', () => setView('overview'));
  $('#nav-rtl').addEventListener('click', () => setView('rtl'));
  $('#nav-graph').addEventListener('click', () => setView('graph'));
  $('#nav-debug').addEventListener('click', () => setView('debug'));
  $('#back-overview').addEventListener('click', () => setView('overview'));

  $('#open-guide').addEventListener('click', () => openCoachTour(0));
  $('#ov-launch-tour').addEventListener('click', () => openCoachTour(0));
  $('#ov-launch-tour-mini').addEventListener('click', () => openCoachTour(0));
  $('#ov-open-rtl').addEventListener('click', () => setView('rtl'));
  $('#ov-hide-guide').addEventListener('click', () => setGuideHidden(true));
  $('#ov-show-guide').addEventListener('click', () => setGuideHidden(false));

  $('#rtl-search').addEventListener('input', e => runRtlSearch(e.target.value));
  $('#rtl-search').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); stepRtlMatch(e.shiftKey ? -1 : 1); }
  });
  $('#rtl-prev').addEventListener('click', () => stepRtlMatch(-1));
  $('#rtl-next').addEventListener('click', () => stepRtlMatch(1));
  $('#rtl-clear').addEventListener('click', () => { $('#rtl-search').value = ''; runRtlSearch(''); $('#rtl-search').focus(); });
  $('#rtl-wrap').addEventListener('click', e => {
    state.rtlWrap = !state.rtlWrap;
    e.currentTarget.setAttribute('aria-pressed', String(state.rtlWrap));
    $('#rtl-code').classList.toggle('wrap', state.rtlWrap);
  });
  $('#rtl-to-debug').addEventListener('click', () => setView('debug'));
  $('#rtl-to-graph').addEventListener('click', () => setView('graph'));
  $('#rtl-inspect-line').addEventListener('click', () => openRtlLineInDebugger(state.rtlSelectedLine));

  $('#coach-back').addEventListener('click', () => renderCoachStep(state.coach.step - 1));
  $('#coach-next').addEventListener('click', () => {
    if (state.coach.step >= COACH_STEPS.length - 1) closeCoachTour();
    else renderCoachStep(state.coach.step + 1);
  });
  $('#coach-skip').addEventListener('click', closeCoachTour);
  $('#coach-close').addEventListener('click', closeCoachTour);

  $('#ov-open-debug').addEventListener('click', () => setView('debug'));
  $('#ov-start-walkthrough').addEventListener('click', () => startTour(state.fails[0]?.n));
  $('#crumb-tour').addEventListener('click', () => startTour());
  $('#ov-schema-ribbon').addEventListener('click', ev => {
    $('#qexamples').value = String(EXAMPLES.findIndex(([, q]) => q === Q.causalTraversal));
    $('#qinput').value = Q.causalTraversal;
    openQueries({ trigger: ev.currentTarget });
  });
  $('#mode-wave').addEventListener('click', () => setTimingMode('wave'));
  $('#mode-cone').addEventListener('click', () => setTimingMode('cone'));
  $('#toggle-wave-ctx').addEventListener('click', ev => {
    state.showCtx = !state.showCtx;
    ev.currentTarget.setAttribute('aria-pressed', String(state.showCtx));
    drawDiagram($('#diagram .dg-row')?.scrollLeft);
  });
  for (const id of ['#ov-tcgen-btn2', '#rail-tcgen']) {
    $(id).addEventListener('click', openTestcaseDialog);
  }
  for (const btn of $$('.copy-cmd')) {
    btn.addEventListener('click', () => copyText(btn.dataset.cmd, btn));
  }

  // Rail tabs + ARIA arrow-key navigation
  const tabs = [
    ['test', $('#by-test')],
    ['origin', $('#by-origin')],
    ['edge', $('#by-edge')],
  ];
  tabs.forEach(([key, btn], idx) => {
    btn.addEventListener('click', () => { state.groupBy = key; renderFailures(); });
    btn.addEventListener('keydown', e => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const next = (idx + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        state.groupBy = tabs[next][0];
        renderFailures();
        tabs[next][1].focus();
      }
    });
  });

  $('#reveal').addEventListener('change', e => setReveal(e.target.checked));

  $('#toggle-wrap').addEventListener('click', e => {
    state.wrapSource = !state.wrapSource;
    e.currentTarget.setAttribute('aria-pressed', String(state.wrapSource));
    $('#code').classList.toggle('wrap', state.wrapSource);
    markSource({ scroll: true });
  });

  $('#open-queries').addEventListener('click', ev => ($('#queries').hidden ? openQueries({ trigger: ev.currentTarget }) : closeQueries()));
  $('#close-queries').addEventListener('click', closeQueries);

  $('#tc-close').addEventListener('click', () => $('#tc-dialog').close());
  $('#tc-ask-ai').addEventListener('click', draftTestcase);
  $('#tc-form').addEventListener('submit', runTestcaseSubmit);

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !$('#queries').hidden) { closeQueries(); return; }
    if (e.key === 'Escape' && state.coach.open) { closeCoachTour(); return; }
    if (e.key === 'Escape' && state.view === 'graph' && !$('#tc-dialog').open) {
      explorer.clear();
      return;
    }
    if (state.view !== 'debug' || $('#tc-dialog').open || !$('#queries').hidden || !state.run) return;
    if (e.key === 'Escape' && state.tour) { endTour(); return; }
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName);
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'j') { e.preventDefault(); stepFailure(1); }
    else if (e.key === 'k') { e.preventDefault(); stepFailure(-1); }
    else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && document.activeElement?.closest('#path')) {
      e.preventDefault();
      const i = state.path.findIndex(x => x.n === state.focus) + (e.key === 'ArrowDown' ? 1 : -1);
      const next = state.path[i];
      if (next) { setFocus(next.n); $(`#path .step[data-n="${next.n}"]`)?.focus(); }
    }
  });

  const sel = $('#qexamples');
  EXAMPLES.forEach(([label], i) => sel.append(h('option', { value: i }, label)));
  sel.addEventListener('change', () => { if (sel.value !== '') { $('#qinput').value = EXAMPLES[sel.value][1]; } });
  $('#qinput').value = EXAMPLES[0][1];

  const runConsole = () => {
    const q = $('#qinput').value.trim();
    if (!q || !state.run) return;
    const params = q === Q.causalCone ? { n: state.sel } : undefined;
    const started = performance.now();
    try {
      state.run('Your query', q, params);
      const last = state.qlog[state.qlog.length - 1];
      if (last && last.cypher === q) last.table = last.sampleRows.slice(0, 25);
    } catch (err) {
      logQuery('Your query', q, performance.now() - started, 0, params);
      state.qlog.at(-1).error = String(err.message || err);
    }
    renderQlog();
  };
  $('#qrun').addEventListener('click', runConsole);
  $('#qinput').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); runConsole(); } });
}

// ------------------------------------------------------------------ the agent (Live OpenAI LLM OR Zero-Key Built-in Relate Guided Mode)
async function initAgent(probeAgent) {
  const modePill = $('#agent-mode');
  let status;
  if (probeAgent) {
    try {
      const r = await fetch('api/status', { cache: 'no-store' });
      if (r.ok) status = await r.json();
    } catch { /* The in-browser guided mode also works when the local API is unavailable. */ }
  }
  if (status) {
    state.agent.on = !!status.agent;
    state.agent.model = status.model || null;
    state.agent.runner = !!status.runner;
    state.agent.local = true;
    state.agent.sources = status.local_sources || {};
    state.agent.supportedCases = status.supported_runner_cases || [];
    state.agent.draft = !!status.draft;
    if (status.agent) {
      modePill.textContent = `Live LLM (${status.model})`;
      modePill.title = `Connected to live OpenAI agent (${status.model})`;
      modePill.classList.add('live');
    } else {
      modePill.textContent = 'Relate Guided Mode';
      modePill.title = 'Zero-key guided mode runs live Relate WASM Cypher queries locally. Export OPENAI_API_KEY and restart agent/server.py for open-ended LLM chat.';
      modePill.classList.remove('live');
    }
  } else {
    state.agent.on = false;
    state.agent.runner = false;
    state.agent.draft = false;
    modePill.textContent = 'Relate Guided Mode';
    modePill.title = 'Running 100% in-browser with Relate WASM. Start "npx rtl-causal-graph open" for live simulation & OpenAI agent.';
    modePill.classList.remove('live');
  }
  $('#ask-form').addEventListener('submit', ev => { ev.preventDefault(); ask($('#ask-input').value); });
  $('#ask-hide').addEventListener('click', resetAnswer);
}

const promptLabels = new Map([
  ['What is the data path of this error?', 'Trace inputs'],
  ['Which tests pass and fail, and where does each failing test diverge first?', 'Compare tests'],
  ['Which register writes sit on the most failure cause chains?', 'Shared writes'],
]);
const promptLabel = question => promptLabels.get(question) || question;

function renderPromptChips() {
  const host = $('#ask-chips');
  host.textContent = '';
  const c = state.cases[state.ci];
  const qs = c?.suggested_questions || [...promptLabels.keys()];
  for (const q of qs) {
    host.append(h('button', {
      type: 'button', class: 'prompt-chip', title: q,
      onclick: () => { $('#ask-input').value = q; ask(q); },
    }, promptLabel(q)));
  }
}

function pageState() {
  const f = state.failByN.get(state.sel);
  return {
    obs: state.sel,
    path_events: state.path.map(e => e.n),
    focus_event: state.focus,
    failure: f ? { test: f.test, output: f.out, edge: f.edge, got: f.actual, expected: f.expected } : null,
  };
}

// A case load, selection change, or guide launch invalidates an outstanding answer.
function resetAnswer() {
  state.answerRequest = null;
  state.agent.busy = false;
  state.tour = null;
  $('#crumb-tour').hidden = false;
  $('#ask-go').disabled = false;
  $('#ask-answer').hidden = true;
  $('#tour-panel').hidden = true;
  $('#ask-finding').hidden = true;
}

function requestIsCurrent(request) {
  return request === state.answerRequest && request.token === state.loadToken && request.obsN === state.sel;
}

async function ask(question) {
  question = String(question || '').trim();
  if (!question || state.agent.busy || !state.run) return;
  resetAnswer();
  const request = { token: state.loadToken, obsN: state.sel };
  state.answerRequest = request;
  state.agent.busy = true;
  const text = $('#ask-text'), meta = $('#ask-meta');
  $('#ask-answer').hidden = false;
  $('#ask-finding').hidden = false;
  $('#ask-q').textContent = question;
  text.textContent = 'Reading the graph…';
  text.classList.add('pending');
  text.classList.remove('bad');
  meta.textContent = '';
  $('#ask-go').disabled = true;

  try {
    let firstIndex = state.qlog.length;
    let res;
    if (state.agent.on) {
      const r = await fetch('api/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ case: state.cases[state.ci].id, question, page: pageState() }),
      });
      res = await r.json();
      if (!requestIsCurrent(request)) return;
      if (!r.ok) throw new Error(res.error || `server returned ${r.status}`);
      firstIndex = state.qlog.length;
      for (const step of res.steps || []) {
        for (const q of step.queries || []) logQuery(`Agent: ${q.name}`, q.cypher, q.ms, q.rows, q.params, q.sampleRows || [], 'Local native snapshot');
      }
    } else {
      res = runLocalGuidedQuestion(question);
    }
    const reads = state.qlog.slice(firstIndex);
    const ms = reads.reduce((sum, q) => sum + q.ms, 0);
    renderAnswer(text, res.answer || 'No finding returned.');
    const engine = state.agent.on ? 'Relate server' : 'Relate WASM';
    meta.append(`${reads.length} ${engine} ${reads.length === 1 ? 'query' : 'queries'} in ${ms.toFixed(1)} ms`);
    if (reads.length) meta.append(' · ', h('button', {
      type: 'button', class: 'link',
      onclick: e => openQueries({ trigger: e.currentTarget, highlightIndex: firstIndex }),
    }, 'Inspect queries'));
    await performActions(res.actions || [], request);
  } catch (err) {
    if (!requestIsCurrent(request)) return;
    text.textContent = String(err.message || err);
    text.classList.add('bad');
  } finally {
    if (requestIsCurrent(request)) {
      text.classList.remove('pending');
      state.agent.busy = false;
      $('#ask-go').disabled = false;
    }
  }
}

function computeRankComparison(obsN) {
  const leader = state.suspects[0];
  const statement = state.groupOf.get(obsN);
  const trailBest = statement == null ? null : stmtStats(statement);
  const describe = row => {
    if (!row) return 'unranked';
    const rank = row.best === row.worst ? `#${row.best}` : `#${row.best}–#${row.worst}`;
    return `L${row.line} ${rank} (${fmt(row.ef)} failing / ${fmt(row.ep)} passing reads)`;
  };
  return { leader, trailBest, suiteRank: describe(leader), trailRank: describe(trailBest) };
}

function computeInputTrace(obsN) {
  const queryIndices = [];
  const read = (label, query, n) => {
    queryIndices.push(state.qlog.length);
    return state.run(label, query, { n });
  };
  let event = read('Find the output event', Q.rootEvent, obsN)[0]?.root;
  const evIds = [], seen = new Set();
  while (event != null && !seen.has(event)) {
    evIds.push(event);
    seen.add(event);
    event = read('Follow an equal-valued data input', Q.traceValueStep, event)[0]?.event;
  }
  const originEv = state.byN.get(evIds.at(-1));
  const inputs = originEv ? read('Read the inputs to the write', Q.writeInputs, originEv.n) : [];
  const dataInputs = inputs.filter(i => i.relation === 'data');
  const ctrlInputs = inputs.filter(i => i.relation === 'control');
  const singleEvent = evIds.length === 1;
  const rejectedSameInputs = dataInputs.filter(i => originEv && i.value === originEv.value && i.delta === 'same');
  // Never step onto an equal-valued input that matched the reference run (delta = 'same').
  const direct = [...dataInputs, ...ctrlInputs].filter(i => i.delta !== 'same');
  const latestEdge = direct.length ? Math.max(...direct.map(i => i.edge)) : -Infinity;
  const latest = direct.filter(i => i.edge === latestEdge);
  const latestCause = singleEvent && !rejectedSameInputs.length && latest.length === 1 ? latest[0] : null;
  return { evIds, originEv, inputs, dataInputs, ctrlInputs, rejectedSameInputs, singleEvent, latestCause, queryIndices };
}

function computeLineCoverage(line) {
  const queryIndex = state.qlog.length;
  const rows = state.run('Count failing checks sharing this line', Q.failuresSharingLine, { line });
  const failingTests = state.testSummary.filter(t => t.fail_obs > 0);
  return {
    failingChecks: rows.reduce((sum, row) => sum + row.failures, 0),
    failingTestsHit: rows.length, totalFailingTests: failingTests.length,
    firstMismatchTestsHit: failingTests.filter(t => state.failLines.get(t.first_obs_n)?.includes(line)).length,
    queryIndex,
  };
}

const tourLabels = ['1 Mismatch & rank', '2 Follow input', '3 Cross-failure support'];

function startTour(obsN = state.sel) {
  if (!state.run) return;
  if (!state.failByN.has(obsN)) obsN = state.fails[0]?.n;
  if (obsN == null) return;
  resetAnswer();
  setView('debug');
  if (state.sel !== obsN) selectObs(obsN);
  state.tour = { obsN, token: state.loadToken, trace: null, step: 1 };
  $('#crumb-tour').hidden = true;
  $('#ask-answer').hidden = false;
  $('#tour-panel').hidden = false;
  $('.story').scrollTo({ top: 0, behavior: 'auto' });
  renderTourStep(1);
}

function endTour() {
  if (!state.tour) return;
  resetAnswer();
  $('#crumb-tour').focus({ preventScroll: true });
}

function syncTourFocusButtons() {
  if (state.tour?.step !== 2) return;
  for (const btn of $$('#tour-panel [data-tour-event]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.tourEvent === String(state.focus)));
  }
}

function showEventPath(event, focus = event) {
  state.asked = null;
  state.via = null;
  state.target = event;
  buildPath();
  state.focus = focus;
  loadWave();
  renderAll({ scroll: true });
}

function renderTourStep(step, { focusPill = true } = {}) {
  const tour = state.tour;
  const current = () => tour && state.tour === tour && tour.token === state.loadToken && tour.obsN === state.sel;
  if (!current()) return;
  tour.step = step;
  if (state.asked) {
    state.asked = null;
    markSource();
  }
  const go = n => renderTourStep(n);
  const button = (label, action, attrs = {}) => h('button', {
    type: 'button', class: 'btn xs', onclick: e => { if (current()) action(e); }, ...attrs,
  }, label);
  const pills = tourLabels.map((label, i) => button(label, () => go(i + 1), {
    class: 'tour-step', 'aria-current': i + 1 === step ? 'step' : null,
  }));
  const head = h('div', { class: 'tour-head' },
    h('div', { class: 'tour-steps', role: 'group', 'aria-label': 'Guided trace steps' }, pills),
    h('div', { class: 'tour-actions' },
      button('Back', () => go(step - 1), { class: 'link', disabled: step === 1 }),
      button('Next', () => go(step + 1), { class: 'link', disabled: step === 3 }),
      button(step === 3 ? 'Done' : 'Exit', endTour, { class: 'link' })));
  const finding = h('p', { class: 'tour-finding' }), actions = h('div', { class: 'tour-tools' });
  const inspect = index => actions.append(button('Inspect query', e => openQueries({
    trigger: e.currentTarget, highlightIndex: index,
  })));
  const f = state.failByN.get(tour.obsN);
  if (step === 1) {
    const root = state.chain.find(e => e.step === 0);
    if (root) {
      const causes = state.kids.get(root.n) || [];
      const matches = causes.filter(e => e.via_kind === 'data' && e.value === root.value);
      // Preview an unambiguous first hop. The next step queries the full value path.
      const driver = matches.length === 1 ? matches[0] : causes.length === 1 ? causes[0] : root;
      showEventPath(driver.n, root.n);
    }
    const rank = computeRankComparison(tour.obsN);
    finding.append(`${f.out} read ${f.actual} at Edge ${f.edge}, expected ${f.expected}. `,
      `The Ochiai suite leader is ${rank.suiteRank} and the best-ranked line in this failure's cause tree is ${rank.trailRank}. `,
      'Spectrum hint = failure correlation; causal trace = recorded dependency from this mismatch.');
    inspect(state.rankQueryIndex);
  } else if (step === 2) {
    tour.trace = computeInputTrace(tour.obsN);
    const { evIds, originEv, dataInputs, rejectedSameInputs, singleEvent, latestCause, queryIndices } = tour.trace;
    const input = state.byN.get(latestCause?.event) || originEv;
    if (input) showEventPath(input.n);
    if (!input) finding.append('This check has no recorded root event.');
    else if (rejectedSameInputs?.length) {
      const rej = rejectedSameInputs.map(i => `${i.signal} = ${hexv(i.value)} at ${i.line != null ? `L${i.line}` : `Edge ${i.edge}`}`).join(', ');
      finding.append(`Stopped at ${originEv.signal}${originEv.line != null ? ` (L${originEv.line})` : ''} = ${hexv(originEv.value)} (differs from reference ${hexv(originEv.ref_value ?? f.expected)}). `);
      finding.append(`Rejected equal-value input ${rej} because it matched the reference run (delta = same), so it is not the divergence origin.`);
    } else if (latestCause) {
      const label = latestCause.relation === 'control'
        ? `Control guard${latestCause.guard == null ? '' : ` (L${latestCause.guard})`}`
        : 'Pre-edge data input';
      finding.append(`${label}: ${input.signal} = ${input.value} entering Edge ${originEv.edge}. `);
      const branches = state.kids.get(input.n) || [];
      if (branches.length > 4 && new Set(branches.map(b => b.via_line)).size < branches.length) {
        finding.append('Expand the earlier guards below by decision line to choose an input.');
      }
    } else if (singleEvent) {
      finding.append('The recorded trace stops at the output write. Inspect its direct causes below.');
    } else {
      const held = originEv.kind === 'hold' || (originEv.pre_value != null && originEv.pre_value === originEv.value);
      finding.append(held
        ? `${originEv.signal} held at ${originEv.value} (expected an update). The reference expects ${f.out} = ${f.expected} at Edge ${f.edge}. `
        : `The value on ${f.out} traces to ${originEv.signal} = ${originEv.value}, recorded at Edge ${originEv.edge}. `);
      if (dataInputs.length) finding.append(`Pre-edge data inputs immediately before Edge ${originEv.edge}: `,
        dataInputs.map(i => `${i.signal} = ${hexv(i.value)}`).join(', '), '.');
      const root = state.byN.get(evIds[0]);
      if (root.line != null && root.line !== originEv.line) {
        for (const [idx, e, label] of [[0, root, 'output write'], [evIds.length - 1, originEv, 'equal-valued input']]) {
          actions.append(button(`Step ${idx} · ${label} · L${e.line}`, () => setFocus(e.n), {
            'data-tour-event': e.n, 'aria-pressed': String(e.n === state.focus),
          }));
        }
      }
    }
    inspect(tour.trace.inputs.length ? queryIndices.at(-1) : queryIndices[Math.max(evIds.length - 1, 0)]);
    actions.append(button('Graph view', () => {
      setView('graph', { focus: state.byN.get(state.focus) });
      $('#graph-view').focus({ preventScroll: true });
    }));
  } else {
    if (!tour.trace) tour.trace = computeInputTrace(tour.obsN);
    const line = state.byN.get(state.focus)?.line ?? tour.trace.originEv?.line;
    const c = computeLineCoverage(line ?? null);
    if (line == null) finding.append('This event has no recorded source line. Select a write on the path to count its failing checks.');
    else {
      finding.append(`${fmt(c.failingChecks)} of ${fmt(state.meta.fail_obs)} failing checks (${c.failingTestsHit} of ${c.totalFailingTests} failing tests; ${c.firstMismatchTestsHit} at first mismatch) include L${line} on their recorded cause tree — supporting evidence, not formal proof.`);
      const passing = state.lines.find(l => l.no === line)?.passing_reads ?? state.susByLine.get(line)?.ep;
      if (passing != null) finding.append(` Read by ${plural(passing, 'passing check', 'passing checks')}.`);
    }
    inspect(c.queryIndex);
    if (canRunTestcase()) actions.append(button('+ Test', openTestcaseDialog));
    if (!state.reveal) actions.append(button('Show planted change', () => {
      setReveal(true);
      $('#tour-panel [aria-current="step"]').focus({ preventScroll: true });
    }));
  }
  $('#tour-panel').replaceChildren(head, finding);
  if (actions.childElementCount) $('#tour-panel').append(actions);
  if (step === 2) syncTourFocusButtons();
  if (focusPill) pills[step - 1].focus({ preventScroll: true });
}

function runLocalGuidedQuestion(question) {
  const result = (answer, actions = []) => ({ answer, actions });
  const lineMatch = question.match(/\b(?:line\s*|L)(\d{2,5})\b/i);
  const askedLine = lineMatch ? Number(lineMatch[1]) : null;
  const qLow = question.toLowerCase();

  if (!askedLine && /(pass|diverge|first|compare|which tests|which outputs)/i.test(qLow)) {
    const summary = state.run('Summarize all testcases', Q.testcaseSummary);
    const failing = summary.filter(r => r.fail_obs > 0).map(r =>
      `- \`${r.test}\` has ${plural(r.fail_obs, 'failing check', 'failing checks')}. First mismatch on \`${r.first_out}\` at edge ${r.first_edge}, actual \`${hexv(r.first_actual)}\`, expected \`${hexv(r.first_expected)}\`.`);
    const passing = summary.filter(r => r.fail_obs === 0).map(r =>
      `- \`${r.test}\` passed all ${plural(r.total_obs, 'check', 'checks')}.`);
    return result([`${plural(failing.length, 'program diverges', 'programs diverge')} from golden. ${plural(passing.length, 'program passes', 'programs pass')} every check.`, ...failing,
      ...passing].join('\n'));
  }

  if (!askedLine && /(most failure|register writes|across all|shared writes)/i.test(qLow)) {
    const rows = state.run('Count failures by register write', Q.sharedWrites);
    if (!rows.length) return result('No register writes appear on the failing cause chains.');
    return result([
      `The write to ${rows[0].signal} on L${rows[0].line} appears on ${plural(rows[0].failures, 'failing trail', 'failing trails')}, the highest count in the suite.`,
      ...rows.map(r => `- **${plural(r.failures, 'failing check', 'failing checks')}** at \`L${r.line}\` for \`${r.signal}\` (\`${strip(r.code)}\`).`),
    ].join('\n'));
  }

  const obsN = state.sel != null && state.failByN.has(state.sel) ? state.sel : state.order[0];
  const f = state.failByN.get(obsN);
  if (!f) return result('All testcases passed. There are no failing observations to trace.');

  // Coverage of a caller-specified source line.
  if (askedLine && /(how many|explain|share|count|affect)/i.test(qLow)) {
    const shared = state.run(`Failures sharing L${askedLine}`, Q.failuresSharingLine, { line: askedLine });
    const total = shared.reduce((a, r) => a + r.failures, 0);
    const pathRow = state.run(`Find path to L${askedLine}`, Q.findPathToLine, { n: f.n, line: askedLine })[0];
    const actions = [{ type: 'select', obs: f.n }];
    if (pathRow?.events?.length) actions.push({ type: 'path', obs: f.n, events: pathRow.events });
    actions.push({ type: 'lines', lines: [askedLine], label: `on ${total}/${state.meta.fail_obs} failing trails` });

    const breakdown = shared.length
      ? shared.map(r => `- \`${r.test}\`: **${r.failures}** failing checks`).join('\n')
      : `- None of the failing observations have \`L${askedLine}\` on their \`CAUSED_BY\` trail.`;
    const code = strip(state.text.get(askedLine) || '');
    const answer = [
      `Line **L${askedLine}** (\`${code}\`) appears on **${total} of ${state.meta.fail_obs}** failing observation trails across **${shared.length}** failing test(s):`,
      breakdown,
      pathRow ? `In \`${f.test}\` (${f.out} @ Edge ${f.edge}), Relate found a **${pathRow.steps}-step** \`CAUSED_BY\` path directly to \`L${askedLine}\` and highlighted it on the right.` : '',
    ].filter(Boolean).join('\n\n');
    return result(answer, actions);
  }

  // Path from the selected failure to a caller-specified line.
  if (askedLine && /(how|lead|path|reach|cause|trap|why)/i.test(qLow)) {
    const pathRow = state.run(`Find causal path to L${askedLine}`, Q.findPathToLine, { n: f.n, line: askedLine })[0];
    const shared = state.run(`Count failures touching L${askedLine}`, Q.failuresSharingLine, { line: askedLine });
    const total = shared.reduce((a, r) => a + r.failures, 0);
    if (pathRow?.events?.length) {
      const evs = pathRow.events.map(id => state.byN.get(id)).filter(Boolean);
      const lines = evs.map((e, idx) =>
        `- **Step ${idx}** (Edge ${e.edge}): \`${e.signal}\` = \`${hexv(e.value)}\`${e.line ? ` at \`L${e.line}\` (\`${strip(state.text.get(e.line))}\`)` : ''}`);
      const answer = [
        `Relate traversed \`(root)-[:CAUSED_BY]->*(e)-[:AT]->(L${askedLine})\` from **${f.out} = ${hexv(f.actual)}** (expected \`${hexv(f.expected)}\` at Edge ${f.edge}):`,
        lines.join('\n'),
        `Across the whole run, **L${askedLine}** sits on **${total} of ${state.meta.fail_obs}** failing trails.`,
      ].join('\n\n');
      return result(answer, [
        { type: 'select', obs: f.n },
        { type: 'path', obs: f.n, events: pathRow.events },
        { type: 'lines', lines: [askedLine], label: `causal origin (${total}/${state.meta.fail_obs} failures)` },
      ]);
    }
  }

  // Trace copied data values, then inspect the inputs at the end of the trace.
  const { evIds, originEv, inputs, rejectedSameInputs, singleEvent, latestCause } = computeInputTrace(f.n);
  const originId = originEv?.n;
  const shared = originEv?.line != null ? state.run(`Count failures sharing L${originEv.line}`, Q.failuresSharingLine, { line: originEv.line }) : [];
  const totalShared = shared.reduce((a, r) => a + r.failures, 0);

  const stepBullets = evIds.map((id, idx) => {
    const e = state.byN.get(id);
    if (!e) return '';
    if (idx === 0) return `- **Failure (Edge ${e.edge})**: \`${e.signal}\` = \`${hexv(e.value)}\` (expected \`${hexv(e.expected_value)}\`) in \`${f.test}\``;
    return `- **Step ${idx} (Edge ${e.edge})**: \`${e.signal}\` written \`${hexv(e.value)}\`${e.line ? ` at **L${e.line}** (\`${strip(state.text.get(e.line))}\`)` : ''}`;
  }).filter(Boolean);

  const inputSummary = (singleEvent ? ['data', 'control'] : ['data']).map(relation => {
    const causes = inputs.filter(x => x.relation === relation);
    if (!causes.length) return '';
    return `Direct ${relation} causes: ${causes.map(x =>
      `\`${x.signal} = ${hexv(x.value)}\` (edge ${x.edge}${x.line != null ? `, L${x.line}` : ''})`).join(', ')}.`;
  }).filter(Boolean).join('\n');
  const shareSummary = originEv?.line != null
    ? `Line **L${originEv.line}** sits on **${totalShared} of ${state.meta.fail_obs}** failing trails across ${plural(shared.length, 'test', 'tests')}.`
    : '';

  const actions = [{ type: 'select', obs: f.n }];
  if (latestCause) {
    actions.push({ type: 'path', obs: f.n, events: [originId, latestCause.event] });
  } else if (evIds.length > 1) {
    actions.push({ type: 'path', obs: f.n, events: evIds });
    if (originEv?.line != null) actions.push({ type: 'lines', lines: [originEv.line], label: `origin (${totalShared}/${state.meta.fail_obs} fails)` });
  }

  const sameNote = rejectedSameInputs?.length
    ? `Soundness guard: equal-valued input ${rejectedSameInputs.map(x => `\`${x.signal} = ${hexv(x.value)}\` at ${x.line != null ? `**L${x.line}**` : `Edge ${x.edge}`}`).join(', ')} matched the reference run (\`delta = same\`) and was rejected as a divergence origin.`
    : '';
  return result([
    rejectedSameInputs?.length && originEv
      ? `Divergence originates at **${originEv.signal}**${originEv.line != null ? ` (**L${originEv.line}**)` : ''} = \`${hexv(originEv.value)}\` at Edge ${originEv.edge}; equal-valued upstream inputs matched the reference run.`
      : latestCause
        ? `The most recent direct input to **${f.out}** was \`${latestCause.signal} = ${hexv(latestCause.value)}\` at Edge ${latestCause.edge}.`
        : originEv ? `The recorded value of **${f.out}** traces to \`${originEv.signal} = ${hexv(originEv.value)}\` at Edge ${originEv.edge}${originEv.line != null ? ` (**L${originEv.line}**)` : ''}.`
                   : 'There is no recorded input for this check.',
    stepBullets.join('\n'),
    sameNote,
    inputSummary,
    latestCause ? `The path shows a direct ${latestCause.relation} cause, \`${latestCause.signal}\` at edge ${latestCause.edge}.` : '',
    shareSummary,
  ].filter(Boolean).join('\n\n'), actions);
}

function renderAnswer(box, md) {
  box.textContent = '';
  const inline = line => {
    const out = []; const re = /(`[^`]+`|\*\*[^*]+\*\*)/g; let last = 0, m;
    while ((m = re.exec(line))) {
      if (m.index > last) out.push(line.slice(last, m.index));
      out.push(m[0][0] === '`' ? h('code', {}, m[0].slice(1, -1)) : h('b', {}, m[0].slice(2, -2)));
      last = m.index + m[0].length;
    }
    if (last < line.length) out.push(line.slice(last));
    return out;
  };
  const lines = md.trim().split(/\n+/).map(s => s.trim()).filter(Boolean);
  box.append(h('p', {}, inline((lines.shift() || '').replace(/^(?:[-*]|\d+[.)])\s+/, ''))));
  if (!lines.length) return;
  const details = h('details', { class: 'ask-details' }, h('summary', {}, 'Details'));
  let list = null;
  for (const line of lines) {
    const item = line.match(/^[-*]\s+(.*)$/) || line.match(/^\d+[.)]\s+(.*)$/);
    if (item) { if (!list) details.append(list = h('ul', {})); list.append(h('li', {}, inline(item[1]))); continue; }
    list = null; details.append(h('p', {}, inline(line)));
  }
  box.append(details);
}

async function performActions(actions, request) {
  for (const a of actions) {
    if (!requestIsCurrent(request)) return;
    if ((a.type === 'select' || a.type === 'path') && a.obs !== state.sel) {
      if (!state.failByN.has(a.obs)) continue;
      request.obsN = a.obs;
      selectObs(a.obs, { keepAnswer: true });
      scrollWithin($('#failures'), $('#failures .frow-wrap.open'), 'center');
    }
    if (a.type === 'add_testcase' && a.result) {
      await applyGeneratedTestcase(a.result);
    } else if (a.type === 'path') {
      const last = a.events?.at(-1);
      if (!state.byN.has(last)) continue;
      showEventPath(last);
      $('.story')?.scrollTo({ top: 0, behavior: smooth() });
    } else if (a.type === 'lines') {
      state.asked = { lines: (a.lines || []).filter(l => state.text.has(l)), label: a.label };
      markSource({ scroll: true });
    }
  }
}

// ------------------------------------------------------------------ relationship-driven testcase generator modal
function supportsTestcase() {
  return state.agent.supportedCases?.includes(state.cases[state.ci]?.id) ?? false;
}

function canRunTestcase() {
  return state.agent.runner && supportsTestcase();
}

function openTestcaseDialog() {
  const c = state.cases[state.ci];
  if (!c) return;
  const dialog = $('#tc-dialog');
  state.dialogVersion = (state.dialogVersion || 0) + 1;
  const focusEv = state.byN.get(state.focus);
  const targetLine = focusEv?.line ?? null;

  // Query live graph relationships for the context banner
  const relBox = $('#tc-rel-context');
  relBox.textContent = '';
  if (targetLine != null && state.run) {
    const shared = state.run('Testcase generator coverage check', Q.failuresSharingLine, { line: targetLine });
    const failSum = shared.reduce((a, r) => a + r.failures, 0);
    const failNames = shared.map(r => r.test);
    const passNames = state.testSummary.filter(t => t.fail_obs === 0).map(t => t.test);
    const code = strip(state.text.get(targetLine) || '');
    relBox.append(
      h('strong', {}, `Focused line L${targetLine} `),
      h('code', {}, code || `line ${targetLine}`),
      h('div', { style: 'margin-top:4px' },
        `Linked via CAUSED_BY to ${failSum}/${state.meta.fail_obs} failures in [${failNames.join(', ') || 'none'}]. `,
        `Passing tests: [${passNames.join(', ') || 'none'}].`));
  } else {
    const failing = state.testSummary.filter(t => t.fail_obs > 0).length;
    const passing = state.testSummary.length - failing;
    relBox.textContent = `Suite results: ${passing} passing, ${failing} failing.`;
  }

  const presetHost = $('#tc-presets');
  presetHost.textContent = '';
  TESTCASE_PRESETS.forEach((p, idx) => {
    presetHost.append(h('button', {
      type: 'button', class: 'prompt-chip',
      onclick: () => {
        $('#tc-name').value = p.name;
        $('#tc-desc').value = p.desc;
        $('#tc-asm').value = p.asm;
        $('#tc-status').textContent = '';
        $('#tc-status').className = 'tc-status';
      },
    }, p.label));
    if (idx === 0) {
      $('#tc-name').value = p.name;
      $('#tc-desc').value = p.desc;
      $('#tc-asm').value = p.asm;
    }
  });

  const status = $('#tc-status');
  status.className = 'tc-status';
  status.textContent = '';
  const runtime = $('#tc-runtime');
  if (!state.agent.local) runtime.textContent = 'Hosted static demo · local CLI runner required for live simulation';
  else if (!supportsTestcase()) runtime.textContent = 'Local CLI mode · this store has no verified PicoRV32 runner';
  else if (!state.agent.runner) runtime.textContent = 'Local CLI mode · install iverilog, vvp and Yosys to simulate';
  else runtime.textContent = 'Local CLI mode · iverilog + Yosys ready';
  $('#tc-run-btn').disabled = !canRunTestcase() || state.pendingRun;
  const draftAvailable = state.agent.draft && supportsTestcase();
  const draftButton = $('#tc-ask-ai');
  draftButton.disabled = !draftAvailable;
  $('#tc-draft-note').textContent = state.agent.local && !supportsTestcase()
    ? 'Test generation requires a bundled PicoRV32 simulation fixture.'
    : 'AI drafting requires OPENAI_API_KEY on the local server. Choose a preset probe or edit the assembly.';
  draftButton.title = draftAvailable ? 'Draft an RV32I program using the current graph context.' : $('#tc-draft-note').textContent;
  $('#tc-draft-note').hidden = draftAvailable;
  dialog.showModal();
}

async function draftTestcase() {
  if (!state.agent.draft || !supportsTestcase()) return;
  const token = state.loadToken, obsN = state.sel, version = state.dialogVersion;
  const current = () => token === state.loadToken && obsN === state.sel && version === state.dialogVersion && $('#tc-dialog').open;
  const c = state.cases[state.ci];
  const status = $('#tc-status');
  status.className = 'tc-status';
  status.textContent = 'Querying graph relationships to draft a targeted testcase…';
  $('#tc-ask-ai').disabled = true;
  try {
    const focusEv = state.byN.get(state.focus);
    const targetLine = focusEv?.line ?? null;
    const r = await fetch('api/testcase/draft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        case: c.id,
        focus_line: targetLine,
        page: pageState(),
      }),
    });
    const res = await r.json();
    if (!current()) return;
    if (!r.ok) throw new Error(res.error || `server returned ${r.status}`);
    if (res.name) $('#tc-name').value = res.name;
    if (res.description) $('#tc-desc').value = res.description;
    if (res.asm) $('#tc-asm').value = res.asm;
    status.className = 'tc-status ok';
    status.textContent = res.rationale || 'Drafted targeted RV32I testcase from Relate graph relationships.';
  } catch (err) {
    if (!current()) return;
    status.className = 'tc-status err';
    status.textContent = `Could not draft testcase: ${err.message || err}`;
  } finally {
    if (current()) $('#tc-ask-ai').disabled = !state.agent.draft || !supportsTestcase();
  }
}

async function runTestcaseSubmit(ev) {
  ev.preventDefault();
  if (state.pendingRun || !canRunTestcase()) return;
  const token = state.loadToken, obsN = state.sel, version = state.dialogVersion;
  const currentDialog = () => token === state.loadToken && obsN === state.sel && version === state.dialogVersion && $('#tc-dialog').open;
  const c = state.cases[state.ci];
  const name = $('#tc-name').value.trim();
  const description = $('#tc-desc').value.trim();
  const asm = $('#tc-asm').value;
  const status = $('#tc-status');
  if (!name || !asm.trim()) return;

  // Ensure unique test name if user re-runs the same preset
  let finalName = name;
  if (state.testSummary.some(t => t.test === finalName)) {
    let k = 2;
    while (state.testSummary.some(t => t.test === `${name}_${k}`)) k++;
    finalName = `${name}_${k}`;
    $('#tc-name').value = finalName;
  }

  status.className = 'tc-status';
  status.textContent = `Assembling ${finalName}, simulating Golden vs DUT (iverilog + Yosys), and slicing causal graph…`;
  state.pendingRun = true;
  $('#tc-run-btn').disabled = true;

  try {
    const r = await fetch('api/testcase/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        case: c.id,
        name: finalName,
        description,
        asm,
        next_obs_n: state.nextObsN,
        next_event_n: state.nextEventN,
      }),
    });
    const res = await r.json();
    if (token !== state.loadToken) return;
    if (!r.ok) throw new Error(res.error || `server returned ${r.status}`);

    const firstFailN = applyGeneratedTestcase(res);
    if (!currentDialog()) return;
    status.className = 'tc-status ok';
    if (res.passed) {
      status.textContent = `PASS: ${finalName} matched golden on all ${res.total_obs} pin checks (${res.elapsed_s}s) and was added to the Relate graph.`;
    } else {
      status.textContent = `FAIL reproduced (${res.fail_obs}/${res.total_obs} mismatches, ${res.elapsed_s}s)! Added ${res.delta.events.length} causal events to Relate.`;
      setTimeout(() => {
        if (!currentDialog()) return;
        $('#tc-dialog').close();
        state.groupBy = 'test';
        renderFailures();
        setView('debug');
        if (firstFailN != null) selectObs(firstFailN);
      }, 700);
    }
  } catch (err) {
    if (!currentDialog()) return;
    status.className = 'tc-status err';
    status.textContent = `Simulation failed: ${err.message || err}`;
  } finally {
    if (token === state.loadToken) {
      state.pendingRun = false;
      $('#tc-run-btn').disabled = !canRunTestcase();
    }
  }
}

function applyGeneratedTestcase(res) {
  if (!res?.delta || !state.db) return null;
  const d = res.delta;
  appendTestcaseToGraph(state.db, d, logQuery);
  for (const [n, obs] of d.events || []) state.eventObs.set(n, obs);
  state.nextObsN += d.obs?.length || 0;
  state.nextEventN += d.events?.length || 0;
  state.counts.nodes += (d.obs?.length || 0) + (d.events?.length || 0) + (d.wave?.rows?.length || 0);
  state.counts.rels += (d.root?.length || 0) + (d.caused?.length || 0) + (d.at?.length || 0) + (d.touch?.length || 0);
  state.generatedTests.set(d.test, { description: res.description || 'Generated targeted probe', asm: res.asm || '' });

  refreshGraphState();
  updateEngineLabel();
  renderSource();
  markSource({ scroll: true });
  renderOverview();
  renderFailures();
  if (state.view === 'graph') explorer.show();
  if (state.tour) renderTourStep(state.tour.step, { focusPill: false });

  const row = state.testSummary.find(t => t.test === d.test);
  return row && row.fail_obs > 0 ? row.first_obs_n : null;
}

// Resolve independent Cypher minima against the observation's actual tree before
// cross-probing. A signal/line aggregate may have more than one witness.
const graphSampleTrees = new WeakMap();
function graphSampleTree(obs) {
  if (obs === state.sel) return state.chain;
  if (!state.failByN.has(obs)) return [];
  if (!graphSampleTrees.has(state.run)) graphSampleTrees.set(state.run, new Map());
  const cache = graphSampleTrees.get(state.run);
  if (!cache.has(obs)) cache.set(obs, state.run('Source events on the sampled failure', Q.chain, { n: obs }));
  return cache.get(obs);
}

function graphSourceTarget(item, signal, line) {
  const obs = item.sample_obs;
  const tree = graphSampleTree(obs);
  const matches = e => {
    if (line != null && e.line !== line) return false;
    if (signal && e.signal !== signal) return false;
    if (item.type === 'group' || item.kind === 'ROOT_EVENT') return e.step === 0;
    if (item.type === 'edge' && ['control', 'data'].includes(item.kind) && item.dst_signal) {
      return e.via_kind === item.kind && tree.some(p => p.n === e.parent && p.signal === item.dst_signal);
    }
    return true;
  };
  const event = tree.find(e => e.n === item.sample_event && matches(e)) || tree.find(matches);
  const guardLine = item.type === 'event' || item.kind === 'control' ? event?.via_line : null;
  return { obs, event: event?.n, line: event?.line ?? line ?? guardLine };
}

function openGraphTarget(target) {
  state.timingMode = 'wave';
  syncTimingMode();
  setView('debug');
  selectObs(target.obs);
  if (target.event != null && state.byN.has(target.event)) showEventPath(target.event);
  else if (target.line != null) {
    state.focus = null;
    state.asked = { lines: [target.line] };
    markSource({ scroll: true });
  }
  $('#workbench-view').focus({ preventScroll: true });
}

function graphCodeCard(line, lineChoices, chooseLine, row) {
  const location = 'project.v:' + line;
  const copy = h('button', { type: 'button', class: 'btn xs', title: 'Copy ' + location,
    onclick: event => copyText(location, event.currentTarget) }, 'Copy loc');
  const ide = h('a', { class: 'link', title: 'Open ' + location + ' in VS Code' }, 'VS Code');
  updateSourceLink(ide, line);
  const card = h('section', { class: 'gx-code-card', 'aria-label': 'Linked Verilog source' },
    h('div', { class: 'gx-file-head' }, h('h3', {}, 'project.v'), h('span', { class: 'gx-loc' }, 'L' + line), copy, ide));
  if (lineChoices.length > 1) {
    card.append(h('div', { class: 'gx-line-choices', 'aria-label': 'Linked source lines', role: 'group' },
      lineChoices.map(value => h('button', { class: 'btn xs', type: 'button', 'aria-pressed': String(value === line),
        'data-line': value, onclick: () => chooseLine(value) }, 'L' + value))));
  }
  const index = state.lines.findIndex(l => l.no === line);
  const start = Math.max(0, Math.min(index - 6, state.lines.length - 13));
  const source = state.lines.slice(start, start + 13);
  const code = h('div', { class: 'gx-code', tabindex: '0', role: 'region', 'aria-label': 'Verilog around line ' + line });
  // Remove common indentation without changing the relative nesting of statements.
  const expanded = source.map(row => (row.text || '').replaceAll('\t', '  '));
  const indent = Math.min(...expanded.filter(s => s.trim()).map(s => s.match(/^ */)[0].length));
  source.forEach(({ no }, i) => code.append(h('div', {
    class: 'gx-code-line' + (no === line ? ' is-current' : ''), 'data-line': no,
    'aria-current': no === line ? 'location' : null,
  }, h('span', { class: 'gx-no' }, no), h('code', {}, highlight(expanded[i].slice(indent))))));
  card.append(code);
  if (row) card.append(h('p', { class: 'gx-line-support' },
    plural(row.fails, 'failing check', 'failing checks') + ' · read by ' + plural(row.pass_reads, 'passing check', 'passing checks')));
  return card;
}

function graphSelectionType(item) {
  if (item.type === 'edge') return ['data', 'control'].includes(item.kind) ? 'CAUSED_BY · ' + item.kind : item.kind;
  return { group: 'Failing test / pin', pin: 'Failing output pin', signal: 'Causal signal',
    line: 'Verilog statement', event: 'Recorded event' }[item.type];
}

function renderGraphInspector({ nodes, edges, selection, mode, select, inspect }) {
  const box = $('#gx-inspector');
  const total = state.fails.length;
  const totalTests = new Set(state.fails.map(f => f.test)).size;
  const jump = item => {
    select(item);
    $('h2', box)?.focus({ preventScroll: true });
  };
  const heading = (title, detail) => h('div', { class: 'gx-inspector-head' },
    h('div', {}, h('p', { class: 'gx-category' }, detail), h('h2', { tabindex: '-1' }, title)),
    selection && h('button', { type: 'button', class: 'btn xs', 'aria-label': 'Clear selection',
      onclick: () => jump(null) }, 'Clear'));
  box.replaceChildren();
  if (mode === 'suite' && state.excludedLines.size) {
    box.append(h('div', { class: 'gx-excluded-bar', role: 'region', 'aria-label': 'Excluded lines filter' },
      h('span', { class: 'gx-excluded-label' }, 'Excluded from ranking (in-memory):'),
      h('div', { class: 'gx-excluded-chips' },
        [...state.excludedLines].sort((a, b) => a - b).map(ln => h('button', {
          type: 'button', class: 'btn xs',
          title: `Restore L${ln} to suite convergence`,
          onclick: () => toggleExcludeLine(ln),
        }, `L${ln} ×`)),
        h('button', {
          type: 'button', class: 'link',
          onclick: () => { state.excludedLines.clear(); state.graphCache = null; explorer.show(); },
        }, 'Restore all'))));
  }
  if (!selection) {
    const hubs = nodes.filter(n => mode === 'suite' ? n.type === 'line' : n.line != null)
      .sort((a, b) => (b.fails - a.fails) || ((a.min_step ?? a.depth ?? 0) - (b.min_step ?? b.depth ?? 0)));
    const signalCount = new Set(nodes.filter(n => ['signal', 'pin', 'event'].includes(n.type)).map(n => n.signal)).size;
    box.append(heading(mode === 'suite' ? 'Suite convergence' : 'Event graph', state.cases[state.ci]?.name),
      h('p', { class: 'gx-summary' }, h('strong', {}, fmt(total) + ' failing checks'), ' across ',
        plural(totalTests, 'test', 'tests'), '. ',
        mode === 'suite' ? plural(signalCount, 'signal', 'signals') + ' and ' + plural(hubs.length, 'convergent statement', 'convergent statements') + ' shown.'
          : plural(nodes.length, 'recorded event', 'recorded events') + ' in this view.',
        mode === 'event' && total > 0 && (" Showing one failing pin check (Obs) and the recorded events feeding into it. " +
          "Start with a test's first mismatch; later edges are usually downstream cascades.")),
      h('p', { class: 'gx-instruction' }, 'Click any node or causal link to spotlight its connected chain and inspect the Verilog source.'));
    if (hubs.length) box.append(h('section', { class: 'gx-hubs' },
      h('h3', {}, mode === 'suite' ? 'Top convergent RTL hubs' : 'Events with source'),
      hubs.map(n => h('button', { type: 'button', class: 'gx-hub', onclick: () => jump(n) },
        h('span', { class: 'gx-hub-main' }, h('span', { class: 'gx-line-number' }, 'L' + n.line),
          h('strong', {}, n.signal), h('span', { class: 'gx-hub-count' }, mode === 'suite' ? fmt(n.fails) + ' fail' : 'Edge ' + n.edge)),
        h('code', {}, (state.text.get(n.line) || '').trim())))));
    return;
  }

  const item = selection;
  const tests = [...new Set(item.test_list || [])].sort();
  box.append(heading(item.title, graphSelectionType(item)),
    h('div', { class: 'gx-support' },
      h('p', {}, h('strong', {}, fmt(item.fails) + ' of ' + fmt(total)), ' failing checks'),
      h('p', {}, h('strong', {}, fmt(item.tests) + ' of ' + fmt(totalTests)), totalTests === 1 ? ' failing test' : ' failing tests',
        tests.length ? ' · ' + tests.join(', ') : ''),
      item.pass_reads != null && h('p', {}, 'Read by ' + plural(item.pass_reads, 'passing check', 'passing checks'))));

  const byId = new Map(nodes.map(node => [node.id, node]));
  const neighbors = new Map();
  const addNeighbor = (label, id) => {
    if (!neighbors.has(label)) neighbors.set(label, new Set());
    neighbors.get(label).add(byId.get(id));
  };
  for (const e of edges) {
    const link = item.type === 'edge' && e.id === item.id;
    const writes = e.kind === 'AT', check = e.kind === 'ROOT_EVENT';
    if (link || e.dst === item.id) addNeighbor(writes ? 'Signal' : check ? 'Failing tests' : 'Driven by', e.src);
    if (link || e.src === item.id) addNeighbor(writes ? 'RTL statements' : check ? 'Output pin' : 'Drives / affects', e.dst);
  }
  if (neighbors.size) box.append(h('section', { class: 'gx-neighbors', 'aria-label': 'Connected neighbors' },
    [...neighbors].map(([label, list]) => h('div', { class: 'gx-neighbor-row' }, h('span', {}, label),
      h('div', {}, [...list].map(n => h('button', { type: 'button', class: 'btn xs', onclick: () => jump(n) },
        n.type === 'event' ? n.title + ' · Edge ' + n.edge : n.title)))))));

  const signal = item.signal || item.pin;
  const initial = graphSourceTarget(item, signal, item.line);
  const choices = new Map();
  if (initial.line != null) choices.set(initial.line, { target: initial });
  let sourceReceipt;
  if (item.type === 'signal' || item.type === 'pin') {
    const sources = state.graphCache.sources ||= new Map();
    if (!sources.has(signal)) {
      const rows = state.run('Source statements for ' + signal, Q.graphSignalSources, { signal });
      sources.set(signal, { rows, receipt: state.qlog.length - 1 });
    }
    const result = sources.get(signal);
    for (const row of result.rows) {
      choices.set(row.line, { ...choices.get(row.line), row, receipt: result.receipt });
    }
  }
  let target = initial;
  const source = h('div', { class: 'gx-source-slot' });
  const showLine = (line, moveFocus = false) => {
    const choice = choices.get(line);
    target = choice.target ||= graphSourceTarget(choice.row, signal, line);
    source.replaceChildren(graphCodeCard(line, [...choices.keys()], value => showLine(value, true), choice.row));
    if (moveFocus) sourceReceipt = choice.receipt;
    if (moveFocus) $('.gx-line-choices [aria-pressed="true"]', source)?.focus({ preventScroll: true });
  };
  if (choices.size) showLine(choices.keys().next().value);
  else source.append(h('p', { class: 'gx-instruction' }, 'This event has no recorded source statement.'));
  const excludeBtn = mode === 'suite' && target?.line != null
    ? h('button', {
        type: 'button', class: 'btn',
        title: 'Temporarily exclude this line from Suite convergence ranking using a parameterized Relate query (reversible)',
        onclick: () => toggleExcludeLine(target.line),
      }, `Exclude L${target.line}`)
    : null;
  box.append(source, h('footer', { class: 'gx-actions' },
    h('button', { type: 'button', class: 'btn primary', onclick: () => openGraphTarget(target) }, 'Open in Debugger →'),
    excludeBtn,
    h('button', { type: 'button', class: 'link', 'aria-controls': 'queries', onclick: event => {
      if (sourceReceipt == null) inspect();
      else openQueries({ highlightIndex: sourceReceipt, trigger: event.currentTarget });
    } }, 'Inspect query')));
}

function toggleExcludeLine(line) {
  if (line == null) return;
  if (state.excludedLines.has(line)) state.excludedLines.delete(line);
  else state.excludedLines.add(line);
  state.graphCache = null;
  explorer.show();
}

// ------------------------------------------------------------------ FIRST-TIME GUIDE VISIBILITY
function applyGuideVisibility() {
  let hidden = false;
  try { hidden = localStorage.getItem('rtl-hide-guide') === '1'; } catch { /* ignore */ }
  const full = $('#ov-start-guide'), mini = $('#ov-guide-collapsed');
  if (full) full.hidden = hidden;
  if (mini) mini.hidden = !hidden;
}

function setGuideHidden(hidden) {
  try { localStorage.setItem('rtl-hide-guide', hidden ? '1' : '0'); } catch { /* ignore */ }
  applyGuideVisibility();
}

// ------------------------------------------------------------------ VIEW 2: ORIGINAL RTL SOURCE EXPLORER
const PICORV32_BLOCKS = [
  { id: 'ports', title: 'Module Ports & Parameters', start: 62, end: 254, desc: 'Top-level clock, reset, memory bus (mem_valid, mem_addr, mem_instr), and trap pins.' },
  { id: 'mem', title: 'Memory Interface', start: 349, end: 643, desc: 'Bus handshake FSM, word/byte strobes, address alignment, and instruction-fetch flag.' },
  { id: 'decode', title: 'Instruction Decoder', start: 644, end: 1169, desc: 'Decodes RV32I opcodes (BEQ, BNE, BLT, ADD, LW, SW) and sign-extended immediates.' },
  { id: 'fsm', title: 'Main CPU FSM & ALU', start: 1170, end: 2167, desc: 'Program counter (reg_pc), ALU result register (reg_out), and branch execution loop.' },
  { id: 'regs', title: 'Register File & PCPI Cores', start: 2174, end: 2510, desc: '32 architectural registers (cpuregs) plus optional multiply and divide coprocessors.' },
  { id: 'bus', title: 'AXI4-Lite & Wishbone Wrappers', start: 2517, end: 3049, desc: 'Standard SoC bus adapters wrapping the core PicoRV32 CPU module.' },
];

function detectRtlBlocks() {
  const total = state.lines.length;
  if (total >= 2500 && /\bmodule\s+picorv32\b/.test(state.text.get(62) || '')) {
    return PICORV32_BLOCKS;
  }
  const mods = [];
  for (const l of state.lines) {
    const m = (l.text || '').match(/^\s*module\s+([A-Za-z_]\w*)/);
    if (m) mods.push({ id: m[1], title: `module ${m[1]}`, start: l.no, end: total, desc: `Verilog module definition starting at L${l.no}.` });
  }
  for (let i = 0; i < mods.length - 1; i++) mods[i].end = Math.max(mods[i].start, mods[i + 1].start - 1);
  if (!mods.length && total) mods.push({ id: 'all', title: 'Full RTL source', start: 1, end: total, desc: `${fmt(total)} lines of Verilog source.` });
  return mods;
}

function ensureRtlRendered() {
  const cid = state.cases[state.ci]?.id;
  if (!cid || state.rtlRenderedCase === cid) return;
  state.rtlRenderedCase = cid;
  const c = state.cases[state.ci];
  const m = state.meta;
  const trailLines = new Set();
  for (const lines of state.failLines?.values() || []) for (const ln of lines) trailLines.add(ln);

  $('#rtl-title').textContent = `${c?.design || m?.design || 'RTL'} — original source`;
  $('#rtl-meta').textContent = `Module ${m?.top || 'top'} · ${fmt(state.lines.length)} Verilog lines · ${fmt(trailLines.size)} lines appear on failing trails`;
  $('#rtl-file-name').textContent = 'project.v';

  const blocks = detectRtlBlocks();
  const blockHost = $('#rtl-blocks');
  blockHost.textContent = '';
  for (const b of blocks) {
    let hits = 0;
    for (const ln of trailLines) if (ln >= b.start && ln <= b.end) hits++;
    blockHost.append(h('button', {
      type: 'button', class: 'rtl-block-card', 'data-block': b.id,
      onclick: () => jumpRtlToLine(b.start, `${b.title} (L${b.start}–${b.end})`, b.id),
    },
      h('div', { class: 'rtl-block-top' },
        h('strong', {}, b.title),
        h('span', { class: 'rtl-block-range mono' }, `L${b.start}–${b.end}`)),
      h('p', { class: 'rtl-block-desc' }, b.desc),
      hits ? h('span', { class: 'rtl-block-hits' }, `${fmt(hits)} lines on failing trails`) : null));
  }

  const box = $('#rtl-code');
  box.textContent = '';
  box.classList.toggle('wrap', state.rtlWrap);
  const frag = document.createDocumentFragment();
  const top = state.suspects[0];
  for (const l of state.lines) {
    const s = state.susByLine.get(l.no);
    const hot = s && s.best <= 10;
    const onTrail = trailLines.has(l.no);
    const heat = hot && top ? Math.max(0.25, 1 - (s.best - 1) / 10) : 0;
    const row = h('div', {
      class: 'ln rtl-ln' + (hot ? ' hot' : '') + (onTrail ? ' trail' : ''),
      'data-no': l.no, id: `RTL_L${l.no}`,
      onclick: () => selectRtlLine(l.no),
    },
      h('span', { class: 'gut' }, hot ? h('i', { class: 'heat', style: `opacity:${heat.toFixed(2)}` }) : null),
      h('span', { class: 'no' }, l.no),
      h('span', { class: 'tx' }, highlight(l.text)));
    frag.append(row);
  }
  box.append(frag);
  if (blocks.length) {
    $('#rtl-active-block').textContent = `${blocks[0].title} (L${blocks[0].start}–${blocks[0].end})`;
  }
  $('#rtl-line-summary').textContent = 'Click any line below to inspect its live Relate failure coverage and jump into the Debugger.';
  $('#rtl-inspect-line').hidden = true;
}

function jumpRtlToLine(lineNo, blockLabel = null, blockId = null) {
  ensureRtlRendered();
  const box = $('#rtl-code');
  const row = $(`#RTL_L${lineNo}`, box);
  if (blockLabel) $('#rtl-active-block').textContent = blockLabel;
  for (const btn of $$('#rtl-blocks .rtl-block-card')) {
    btn.classList.toggle('is-active', blockId != null && btn.dataset.block === blockId);
  }
  if (row) {
    scrollWithin(box, row, 'center', 'auto');
    selectRtlLine(lineNo);
  }
}

function selectRtlLine(lineNo) {
  const box = $('#rtl-code');
  for (const old of $$('.rtl-ln.focus', box)) old.classList.remove('focus');
  const row = $(`#RTL_L${lineNo}`, box);
  if (row) row.classList.add('focus');
  state.rtlSelectedLine = lineNo;
  const blocks = detectRtlBlocks();
  const blk = blocks.find(b => lineNo >= b.start && lineNo <= b.end);
  if (blk) {
    $('#rtl-active-block').textContent = `${blk.title} (L${blk.start}–${blk.end})`;
    for (const btn of $$('#rtl-blocks .rtl-block-card')) {
      btn.classList.toggle('is-active', btn.dataset.block === blk.id);
    }
  }
  const m4 = getLineFourMetrics(lineNo);
  const sum = $('#rtl-line-summary');
  const btn = $('#rtl-inspect-line');
  if (m4 && (m4.write_failures > 0 || m4.slice_touches > 0 || m4.control_guards > 0)) {
    sum.textContent = `L${lineNo}: ${fmt(m4.write_failures)} write fails · ${fmt(m4.slice_touches)} slice touches · ${fmt(m4.control_guards)} control guards · ${fmt(m4.pass_reads)} passing reads`;
    btn.hidden = false;
    btn.textContent = `Inspect L${lineNo} in Debugger →`;
  } else {
    sum.textContent = `L${lineNo}: Not on any failing causal trail in ${state.cases[state.ci]?.name || 'this case'}.`;
    btn.hidden = true;
  }
}

function openRtlLineInDebugger(lineNo) {
  if (lineNo == null) return;
  const matchingObs = state.fails.find(f => state.failLines.get(f.n)?.includes(lineNo)) || state.fails[0];
  setView('debug');
  if (matchingObs) {
    selectObs(matchingObs.n);
    const ev = state.chain.find(e => e.line === lineNo);
    if (ev) showEventPath(ev.n);
    else {
      state.asked = { lines: [lineNo], label: 'selected from RTL Source' };
      markSource({ scroll: true });
    }
  }
}

function runRtlSearch(raw) {
  ensureRtlRendered();
  const q = String(raw || '').trim();
  state.rtlSearchQuery = q;
  const box = $('#rtl-code');
  for (const el of $$('.rtl-match, .rtl-match-cur', box)) el.classList.remove('rtl-match', 'rtl-match-cur');
  state.rtlMatches = [];
  state.rtlMatchIdx = -1;
  $('#rtl-clear').hidden = !q;

  if (!q) {
    $('#rtl-search-count').textContent = 'Type to search Verilog';
    $('#rtl-prev').disabled = true;
    $('#rtl-next').disabled = true;
    return;
  }
  const lineJump = q.match(/^L?(\d+)$/i);
  if (lineJump) {
    const ln = Number(lineJump[1]);
    if (state.text.has(ln)) {
      state.rtlMatches = [ln];
      state.rtlMatchIdx = 0;
      $(`#RTL_L${ln}`, box)?.classList.add('rtl-match', 'rtl-match-cur');
      $('#rtl-search-count').textContent = `Line ${ln}`;
      $('#rtl-prev').disabled = true;
      $('#rtl-next').disabled = true;
      jumpRtlToLine(ln);
      return;
    }
  }
  const low = q.toLowerCase();
  for (const l of state.lines) {
    if ((l.text || '').toLowerCase().includes(low)) {
      state.rtlMatches.push(l.no);
      $(`#RTL_L${l.no}`, box)?.classList.add('rtl-match');
    }
  }
  const count = state.rtlMatches.length;
  $('#rtl-prev').disabled = count <= 1;
  $('#rtl-next').disabled = count <= 1;
  if (!count) {
    $('#rtl-search-count').textContent = `No matches for "${q}"`;
    return;
  }
  state.rtlMatchIdx = 0;
  focusRtlMatch(0);
}

function stepRtlMatch(delta) {
  if (!state.rtlMatches.length) return;
  state.rtlMatchIdx = (state.rtlMatchIdx + delta + state.rtlMatches.length) % state.rtlMatches.length;
  focusRtlMatch(state.rtlMatchIdx);
}

function focusRtlMatch(idx) {
  const box = $('#rtl-code');
  for (const el of $$('.rtl-match-cur', box)) el.classList.remove('rtl-match-cur');
  const ln = state.rtlMatches[idx];
  const row = $(`#RTL_L${ln}`, box);
  if (row) {
    row.classList.add('rtl-match-cur');
    scrollWithin(box, row, 'center', smooth());
    selectRtlLine(ln);
  }
  $('#rtl-search-count').textContent = `${fmt(idx + 1)} of ${fmt(state.rtlMatches.length)} matches`;
}

// ------------------------------------------------------------------ PERSISTENT 5-STEP INTERACTIVE WALKTHROUGH COACH
const COACH_STEPS = [
  {
    title: '1. Read the failing run in plain English',
    run() {
      setView('overview');
      const c = state.cases[state.ci];
      const failTests = state.testSummary.filter(t => t.fail_obs > 0);
      const first = failTests[0];
      return {
        body: 'Start on Overview to see which RISC-V assembly programs passed and where the very first output-pin mismatch occurred. Everything in this tab is queried live from an in-browser Relate graph database.',
        callout: first
          ? `${c?.name}: ${failTests.length} of ${state.testSummary.length} tests fail. Earliest mismatch is ${first.test} (${first.first_out} @ Edge ${first.first_edge}: got ${hexv(first.first_actual)}, expected ${hexv(first.first_expected)}).`
          : `${c?.name}: all tests matched reference.`,
      };
    },
  },
  {
    title: '2. Explore the real 3,049-line Verilog file',
    run() {
      setView('rtl');
      const cid = state.cases[state.ci]?.id;
      const cf = state.cfReceipts?.[cid];
      const focusLine = cf?.line || cf?.verified_line || 1170;
      const blocks = detectRtlBlocks();
      const blk = blocks.find(b => focusLine >= b.start && focusLine <= b.end) || blocks[0];
      jumpRtlToLine(focusLine, blk ? `${blk.title} (L${blk.start}–${blk.end})` : 'Full file', blk?.id);
      return {
        body: 'Before trusting any debugger summary, you can inspect the complete original PicoRV32 Verilog source. Use the 6 hardware blocks or search box on the left, or click any line to query its live Relate coverage.',
        callout: `Jumped to L${focusLine} inside ${blk ? blk.title : 'project.v'}. Lines marked in blue appear on failing causal trails.`,
      };
    },
  },
  {
    title: '3. See failures converge in Relate Graph',
    run() {
      setView('graph');
      return {
        body: 'Graph View runs live Relate Cypher across all failing checks at once (Obs → Event → CAUSED_BY → Line). Switch layouts (Custom / Dagre / ELK), click any signal or Verilog hub, or use "Exclude" in the inspector to re-rank hubs without mutating evidence.',
        callout: 'Tip: Click a Verilog hub on the right to inspect its source snippet and jump straight into the Debugger.',
      };
    },
  },
  {
    title: '4. Pinpoint the exact write, bit & clock edge',
    run() {
      setView('debug');
      const f = state.fails[0];
      if (!f) return { body: 'No failing checks in this case.', callout: '' };
      if (state.sel !== f.n) selectObs(f.n);
      const trace = computeInputTrace(f.n);
      const target = state.byN.get(trace.latestCause?.event) || trace.originEv;
      if (target) showEventPath(target.n);
      $('#origin')?.scrollIntoView({ block: 'nearest', behavior: smooth() });
      const cf = state.cfReceipts?.[state.cases[state.ci]?.id];
      if (cf?.arms) {
        return {
          body: 'In the Debugger, Relate traces the wrong pin backward through the multi-parent DAG, checking reference deltas at every write so overwritten ticks and matching values are never confused with the bug.',
          callout: `Verified on ${f.test}: ${cf.signal}[${cf.bit}] @ Edge ${cf.write_edge} (${cf.write_ns} ns, L${cf.line}). See the 4-arm Icarus Verilog Counterfactual Proof card right above.`,
        };
      }
      if (cf?.rejected_line) {
        return {
          body: 'Watch the Reference Delta guard in action: equal-value links whose upstream register matched the reference run (delta = same) are rejected instead of falsely blamed.',
          callout: `Soundness check: rejected L${cf.rejected_line} (${cf.rejected_signal} = 0x0 matched reference) and stopped at L${cf.verified_line} (${cf.verified_signal}).`,
        };
      }
      return {
        body: 'Relate traces backward from the failing output pin to its driving register write and control guards, aligning the waveform, causal datapath, and Verilog source side by side.',
        callout: target?.line != null
          ? `Focused on ${target.signal} @ Edge ${target.edge} (L${target.line}).`
          : `Inspecting ${f.out} @ Edge ${f.edge}.`,
      };
    },
  },
  {
    title: '5. Pin impact & inspect live Cypher queries',
    run() {
      setView('debug');
      const target = state.path[state.path.length - 1];
      if (target?.line != null && (!state.pinnedWrite || state.pinnedWrite.line !== target.line)) {
        pinWriteImpact(target.line, target.signal);
      }
      $('#origin')?.scrollIntoView({ block: 'nearest', behavior: smooth() });
      return {
        body: 'Click "Pin write impact" on any origin to run a parameterized Relate query listing every failing test affected by that write — 100% reversible in memory. Open "Queries" in the top right to audit every Cypher statement, or connect AI agents via read-only stdio MCP.',
        callout: `Queries executed in this tab so far: ${fmt(state.qbuild.length + state.qlog.length)}. Every single result is verifiable Cypher — zero hidden heuristics.`,
      };
    },
  },
];

function openCoachTour(step = 0) {
  if (!state.run) return;
  const dlg = $('#coach-tour');
  if (!dlg) return;
  state.coach.open = true;
  if (typeof dlg.showPopover === 'function') {
    if (!dlg.matches(':popover-open')) dlg.showPopover();
  } else if (!dlg.open) {
    dlg.show();
  }
  renderCoachStep(step);
}

function closeCoachTour() {
  const dlg = $('#coach-tour');
  state.coach.open = false;
  if (!dlg) return;
  if (typeof dlg.hidePopover === 'function') {
    if (dlg.matches(':popover-open')) dlg.hidePopover();
  } else if (dlg.open) {
    dlg.close();
  }
}

function renderCoachStep(idx) {
  const stepIdx = Math.max(0, Math.min(COACH_STEPS.length - 1, idx));
  state.coach.step = stepIdx;
  const step = COACH_STEPS[stepIdx];
  const { body, callout } = step.run();
  $('#coach-step-label').textContent = `Step ${stepIdx + 1} of ${COACH_STEPS.length}`;
  $('#coach-title').textContent = step.title;
  $('#coach-body').textContent = body;
  const box = $('#coach-callout');
  if (callout) { box.textContent = callout; box.hidden = false; }
  else box.hidden = true;

  const dots = $('#coach-dots');
  dots.textContent = '';
  COACH_STEPS.forEach((_, i) => dots.append(h('span', { class: 'coach-dot' + (i === stepIdx ? ' is-current' : i < stepIdx ? ' is-done' : '') })));

  $('#coach-back').disabled = stepIdx === 0;
  $('#coach-next').textContent = stepIdx === COACH_STEPS.length - 1 ? 'Finish tour' : 'Next step';
}
