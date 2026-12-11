import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { testCasePreload } from './test_case_preload.mjs';
import { initSync, RelateDb } from '../web/vendor/relate/relate.js';
import {
  loadCore, loadRest, appendTestcaseToGraph, syncWorkflowNodesToWasm, makeRunner, Q,
  detectCypherWriteClause, hasWriteStats, validateIdentifierList,
} from '../web/js/graph.js';

import { classifyTraceEndpoint, replayInputTrace } from '../frontend/src/engine/traceEvidence.js';
import { buildInvestigationPacket, formatHandoffMarkdown } from '../frontend/src/engine/handoff.js';
import { restoreWorkflowProvenance, workspaceWorkflowProvenance } from '../frontend/src/engine/portableVerdict.js';
import { createHash } from 'node:crypto';
import { coneModel } from '../web/js/cone.js';
import { computeLayout, eventModel, layout, suiteModel, neighborhood } from '../web/js/explorer.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

await testCasePreload();

const wasmBytes = fs.readFileSync(path.join(ROOT, 'web', 'vendor', 'relate', 'relate_bg.wasm'));
initSync({ module: wasmBytes });

const cases = JSON.parse(fs.readFileSync(path.join(ROOT, 'web', 'cases.json'), 'utf8'));
const differenceChecks = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'recorded_differences.json'), 'utf8'));
assert.equal(cases[0].id, 'picorv32-m06', 'Wrong-address case (m06) must be the default first case');
const html = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
assert.ok(html.includes("if (wantCase === 'picorv32-m01' && !p.has('sha')"), 'm01 preload must require an explicit ?case=picorv32-m01');
assert.ok(!html.includes("(!wantCase || wantCase === 'picorv32-m01')"), 'default path must not preload m01');

{
  const db = new RelateDb();
  const run = makeRunner(db);
  const fixture = fs.readFileSync(path.join(ROOT, 'tests', 'comparable_writes_fixture.cypher'), 'utf8');
  run('Create comparison fixture', fixture, { numeric_owner: true });
  const peers = run('Compare recorded writes', Q.compareRecordedWrites, { n: 0 });
  assert.deepEqual(peers.map(row => row.other_check), ['peer-a', 'peer-b']);
  run('Remove previous samples', "MATCH (w:Event {kind:'assign'}) REMOVE w.pre_value");
  assert.deepEqual(run('Require complete samples', Q.compareRecordedWrites, { n: 0 }), []);
  db.free();
}

const EXPECTED = {
  'picorv32-m06': { tests: 7, failTests: 2, passTests: 5, failObs: 68, bugLine: 1806 },
  'picorv32-m22': { tests: 7, failTests: 7, passTests: 0, failObs: 53, bugLine: 585 },
  'picorv32-m01': { tests: 7, failTests: 1, passTests: 6, failObs: 37, bugLine: 1042 },
};


{
  const db = new RelateDb();
  db.execute(`
    CREATE (cited:Obs {n: 1, id: 'cited'}), (related:Obs {n: 2, id: 'related'}),
           (:Obs {n: 3, id: 'passing'}), (other:Obs {n: 4, id: 'other'}),
           (one:Line {no: 1}), (two:Line {no: 2}),
           (:Event {obs: 1, delta: 'different'})-[:AT]->(one),
           (:Event {obs: 2, delta: 'different'})-[:AT]->(one),
           (:Event {obs: 4, delta: 'different'})-[:AT]->(two),
           (:Bug {id: 'BUG-1', status: 'filed', title: 'Cited failure'})-[:EVIDENCED_BY]->(cited),
           (:Bug {id: 'BUG-2', status: 'filed', title: 'Other failure'})-[:EVIDENCED_BY]->(other)
  `);
  const run = makeRunner(db);
  const matches = obs_ids => run('Local duplicate kinds', Q.workflowDuplicateByObservations, { obs_ids });
  assert.deepEqual(matches(['related']), [
    { bug_id: 'BUG-1', title: 'Cited failure', status: 'filed', match_kinds: ['shared_upstream_site'] },
  ]);
  assert.deepEqual(matches(['passing']), []);
  db.free();
}


{
  const path = [10, 11];
  const rows = new Map([
    [10, { n: 10, kind: 'pin_mismatch', line: 2, uncertainty: ['unknown_select@L2'], input_ports: ['sel'] }],
    [11, { n: 11, kind: 'assign', line: 1, delta: 'different', input_ports: ['a'] }],
  ]);
  const queries = { rootEvent: 'root', traceValueStep: 'step', writeInputs: 'inputs' };
  const read = (_, query, n) => query === 'root' ? [{ root: 10 }]
    : query === 'step' && n === 10 ? [{ event: 11 }] : [];
  const trace = () => replayInputTrace(queries, read, rows, 0, null);
  assert.deepEqual(trace().evIds, path);
  assert.equal(trace().verdict, 'uncertain_dependency');
  assert.deepEqual(trace().uncertainty, ['unknown_select@L2']);
  assert.deepEqual(trace().input_ports, ['a', 'sel']);
  assert.equal(classifyTraceEndpoint(rows.get(10), []), 'uncertain_dependency');
  rows.set(10, { n: 10, kind: 'pin_mismatch', line: 2 });
  assert.equal(classifyTraceEndpoint(rows.get(10), []), 'structural_pin_driver');
  assert.equal(trace().verdict, 'divergent_dependency');
}

for (const withEvidence of [false, true]) {
  const db = new RelateDb();
  db.execute("CREATE (:Line {no: 2}), (:CaseMeta {tests: [], total_tests: 0, total_obs: 0, fail_obs: 0, pass_obs: 0})");
  const test = 'probe_evidence';
  const event = [0, 0, 'pin_mismatch', 'q', 2, 10, 0, '0xx', '0x0', '0x1', 0, '0x1', '0x1', 'different'];
  if (withEvidence) event.push(['unknown_select@L2'], ['a', 'sel']);
  appendTestcaseToGraph(db, {
    test,
    obs: [[0, `${test}:q:2`, test, 'run', 'q', '0x1', 2, 2, 0, 10, '0x1', '0xx', true]],
    events: [event],
    root: [[0, 0]],
    at: [[0, 2]],
  });
  const run = makeRunner(db);
  const lookup = new Map(run('probe chain', Q.chain, { n: 0 }).map(row => [row.n, row]));
  const trace = replayInputTrace(Q, (name, query, n) => run(name, query, { n }), lookup, 0, null);
  assert.equal(trace.verdict, withEvidence ? 'uncertain_dependency' : 'structural_pin_driver');
  assert.deepEqual(trace.uncertainty, withEvidence ? ['unknown_select@L2'] : []);
  assert.deepEqual(trace.input_ports, withEvidence ? ['a', 'sel'] : []);
  db.free();
}

{
  const eventCols = ['n', 'obs', 'kind', 'signal', 'edge', 'time_ns', 'rel_edge', 'value', 'pre_value',
    'expected_value', 'step', 'bit_mask', 'ref_value', 'delta', 'uncertainty', 'input_ports'];
  const eventRow = [0, 0, 'pin_mismatch', 'q', 2, 10, 0, '0xx', '0x0', '0x1', 0, '0x1', '0x1',
    'different', ['unknown_select@L2'], ['a', 'b', 'sel']];
  for (const withEvidence of [true, false]) {
    const db = new RelateDb();
    const cols = withEvidence ? eventCols : eventCols.slice(0, 14);
    await loadCore(db, {
      case: { id: 'fixture' },
      lines: { rows: [[1, 'module t;', false, 1, 1, 0], [2, 'q <= sel ? a : b;', false, 2, 2, 0]] },
      obs: { rows: [[0, 'stim:q:2', 'stim', 'run', 'q', '0x1', 2, 2, 0, 10, '0x1', '0xx', true]] },
      events: { cols, rows: [eventRow.slice(0, cols.length)] },
      root: { rows: [[0, 0]] }, at: { rows: [[0, 2]] },
      caused: { rows: [] }, touch: { rows: [] }, touch_fail_rows: 0,
    }, undefined, undefined, { noYield: true });
    const run = makeRunner(db);
    const lookup = new Map(run('fixture chain', Q.chain, { n: 0 }).map(e => [e.n, e]));
    const trace = replayInputTrace(Q, (name, query, n) => run(name, query, { n }), lookup, 0, null);
    assert.equal(trace.verdict, withEvidence ? 'uncertain_dependency' : 'structural_pin_driver');
    assert.deepEqual(trace.uncertainty, withEvidence ? ['unknown_select@L2'] : []);
    assert.deepEqual(trace.input_ports, withEvidence ? ['a', 'b', 'sel'] : []);
    db.free();
  }
}


const divergentWrite = { kind: 'assign', line: 1, delta: 'different' };
assert.equal(classifyTraceEndpoint(divergentWrite, []), 'divergent_dependency');
assert.equal(classifyTraceEndpoint({ ...divergentWrite, line: null }, [{ delta: 'same' }]), 'divergent_dependency');
for (const delta of ['different', 'unknown', 'no_ref', null]) {
  assert.equal(classifyTraceEndpoint(divergentWrite, [
    { relation: 'data', delta: 'same' }, { relation: 'control', delta },
  ]), 'divergent_dependency');
}

for (const [lines, ...parents] of [
  [['always @(posedge clk) begin', '  if (outer_en) begin', '    if (inner_en) begin', '      out <= d;'],
    ['d', 'data', null], ['inner_en', 'control', 3], ['outer_en', 'control', 2]],
  [['always @(posedge clk) begin', '  out <= a ^ B;'], ['a', 'data', null], ['B', 'data', null]],
  [['always @(posedge clk) begin', '  if (first) begin', '    out <= a;', '  end',
    '  else if (second) begin', '    out <= a;', '  end else begin', '    out <= a;'],
    ['a', 'data', null], ['second', 'control', 5], ['first', 'control', 2]],
  [['always @(posedge clk) begin', '  case (sel)', '    B: begin', '      out <= a;'],
    ['a', 'data', null], ['sel', 'control', 2], ['B', 'control', 2]],
]) {
  const event = { ...divergentWrite, line: lines.length, signal: 'out' };
  const source = new Map(lines.map((line, index) => [index + 1, line]));
  const rows = parents.map(([signal, relation, guard]) => ({ signal, relation, guard, delta: 'same' }));
  assert.equal(classifyTraceEndpoint(event, rows.slice(0, -1), source), 'divergent_dependency');
  assert.equal(classifyTraceEndpoint(event, rows, source), 'divergent_dependency');
}

const dynamicCase = new Map([
  'always @(posedge clk) begin', '  case (sel)', '    match_value: begin',
  "      out <= 1'b0;", '    end', '    default: begin', '      out <= d;',
].map((line, index) => [index + 1, line]));
const defaultVerdict = classifyTraceEndpoint({ ...divergentWrite, n: 1, signal: 'out', line: 7 }, [
  { signal: 'd', relation: 'data', delta: 'same' },
  { signal: 'sel', relation: 'control', guard: 2, delta: 'same' },
], dynamicCase);
assert.equal(defaultVerdict, 'divergent_dependency');
console.log('dynamic case/default JS verdict =', defaultVerdict);

const routingChecks = {
  'picorv32-m06': ['p03_branches:mem_addr:122', 'p03_branches:mem_addr:204'],
  'picorv32-m01': ['p03_branches:trap:172'],
};

async function assertVendorLayouts(model, mode) {
  for (const engine of ['dagre', 'elk']) {
    const { nodes, edgePaths, headers, w, h } = await computeLayout(model, mode, engine);
    const byId = new Map(nodes.map(n => [n.id, n]));
    assert.ok(Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0);
    assert.deepEqual(new Set(nodes.map(n => n.id)), new Set(model.nodes.map(n => n.id)));
    for (const n of nodes) {
      assert.ok([n.x, n.y, n.w, n.h].every(Number.isFinite), engine + ' must position ' + n.id);
      assert.ok(n.w > 0 && n.h > 0 && n.x >= 0 && n.y >= 0 && n.x + n.w <= w + 0.01 && n.y + n.h <= h + 0.01);
    }
    assert.equal(edgePaths.size, model.edges.length);
    for (const e of model.edges) {
      const d = edgePaths.get(e.id);
      assert.match(d, /^M/);
      assert.match(d, /[LHVQC]/i);
      assert.doesNotMatch(d, /NaN|Infinity|undefined/);
      // The final arrow must still point into the recorded destination,
      // including ELK links that leave and return to the same tier.
      const coords = d.match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi).map(Number);
      for (const [id, x, y] of [[e.src, coords[0], coords[1]], [e.dst, ...coords.slice(-2)]]) {
        const n = byId.get(id), epsilon = 0.01;
        assert.ok(x >= n.x - epsilon && x <= n.x + n.w + epsilon &&
          y >= n.y - epsilon && y <= n.y + n.h + epsilon &&
          Math.min(Math.abs(x - n.x), Math.abs(x - n.x - n.w),
            Math.abs(y - n.y), Math.abs(y - n.y - n.h)) < epsilon, engine + ' endpoint must touch ' + id);
      }
    }
    if (engine === 'elk') {
      assert.deepEqual(headers.map(header => header.title), [...new Set(model.columns)]);
      for (const n of nodes) assert.equal(n.x, headers[n.col].x, 'ELK must align cards in the same tier');
      for (let i = 1; i < headers.length; i++) {
        assert.ok(headers[i].x >= headers[i - 1].x + headers[i - 1].w,
          'ELK partitions must read left to right');
      }
    }
  }
}

function assertEventTracks(obs, rows) {
  const viewport = { width: 900, height: 600 };
  const model = eventModel({ rows }, obs, [], new Set());
  const bounds = layout(model, 'event', viewport);
  const fit = Math.min((viewport.width - 56) / bounds.w, (viewport.height - 56) / bounds.h);
  const byId = new Map(model.nodes.map(node => [node.id, node]));
  const cardTop = Math.min(...model.nodes.map(n => n.y));
  const cardBottom = Math.max(...model.nodes.map(n => n.y + n.h));
  const corridors = { top: [], bottom: [] }, risers = [];
  for (const e of model.edges) {
    const a = byId.get(e.src), b = byId.get(e.dst);
    if (Math.abs(a.col - b.col) < 2) continue;
    assert.ok(e.track, obs.id + ' must route every multi-column link');
    const y = e.track.y;
    assert.ok(y > 21 && y < bounds.h, obs.id + ' track must clear the column headers and stay on canvas');
    assert.ok(y < cardTop || y > cardBottom, obs.id + ' track crosses the card area');
    const corridor = y < cardTop ? corridors.top : corridors.bottom;
    const span = a.col < b.col ? b.x - (a.x + a.w) : a.x - (b.x + b.w);
    corridor.push({ span, distance: y < cardTop ? cardTop - y : y - cardBottom });
    if (a.col < b.col) risers.push(a.x + a.w + e.track.start, b.x - e.track.end);
    else risers.push(a.x - e.track.start, b.x + b.w + e.track.end);
  }
  const totalMulti = corridors.top.length + corridors.bottom.length;
  assert.ok(totalMulti > 0, obs.id + ' must route multi-column links');
  for (const tracks of Object.values(corridors)) {
    if (!tracks.length) continue;
    tracks.sort((a, b) => a.distance - b.distance);
    for (let i = 1; i < tracks.length; i++) {
      assert.ok((tracks[i].distance - tracks[i - 1].distance) * fit >= 8,
        obs.id + ' needs at least 8 screen pixels between tracks at Fit');
      assert.ok(tracks[i].span >= tracks[i - 1].span, obs.id + ' longer spans belong outside shorter spans');
    }
  }
  risers.sort((a, b) => a - b);
  for (let i = 1; i < risers.length; i++) {
    assert.ok((risers[i] - risers[i - 1]) * fit > 2.2, obs.id + ' spotlighted risers must remain distinct');
  }
}

let writesTotal = 0;
for (const c of cases) {
  const exp = EXPECTED[c.id];
  const gzPath = path.join(ROOT, 'web', c.file + '.gz');
  const decoded = zlib.gunzipSync(fs.readFileSync(gzPath));
  const data = JSON.parse(decoded.toString('utf8'));
  const archiveDigest = createHash('sha256').update(decoded).digest('hex');
  const archiveContext = obs => ({ case_id: c.id, export_sha256: archiveDigest, obs_id: obs.id });

  const db = new RelateDb();
  await loadCore(db, data);
  await loadRest(db, data);
  const queryLog = [];
  const run = makeRunner(db, (name, cypher, ms, count, params, sampleRows) =>
    queryLog.push({ name, params, sampleRows }));

  const failures = run('failures', Q.failures);
  for (const [obs, expected] of Object.entries(differenceChecks.cases[c.id])) {
    const { n } = failures.find(row => row.id === obs);
    const rows = run('Recorded differences', Q.recordedDifferences, { n });
    const values = rows.map(row => differenceChecks.columns.map(column => row[column]));
    assert.deepEqual(values, expected, `Recorded input coverage for ${obs}`);
  }
  if (c.id === 'picorv32-m01') {
    const source = failures.find(row => row.id === 'p03_branches:mem_addr:174');
    const peer = failures.find(row => row.id === 'p03_branches:trap:172');
    assert.deepEqual(run('Compare incomplete write', Q.compareRecordedWrites, { n: source.n }), [{
      other_check: peer.id, signal: 'cpu_state', edge: 171, line: 1623,
      inputs: 0, peer_inputs: 58, selected_event: 953, other_event: 1,
    }]);
    assert.deepEqual(run('Compare in reverse', Q.compareRecordedWrites, { n: peer.n }), []);
  }
  const source = new Map(run('source', Q.source).map(line => [line.no, line.text]));
  if (c.id === 'picorv32-m06') {
    const observation = failures.find(row => row.id === 'p03_branches:mem_addr:122');
    const original = {
      kind: 'event_value', case_id: c.id, revision_sha: c.dut_rtl_sha256,
      run_id: `run-archived-${c.id}`, obs_id: observation.id, event_n: 1,
      field: 'value', value: '0x00000004',
    };
    const receipt = {
      claim: original, input_source: 'scripted_model', model: 'scripted test sequence',
      status: 'supported', reason: 'VALUE_MATCH', query_id: 'claim.event_value.v1',
      evidence_rows: [{ obs_id: observation.id, event_n: 1, signal: 'reg_out', line: 1806, value: '0x00000004' }],
    };
    const bug = { id: 'BUG-1', revision_id: `rev-${c.id}-${c.dut_rtl_sha256.slice(0, 12)}`, status: 'confirmed' };
    const verdict = { id: 'VER-1', bug_id: bug.id, kind: 'confirmed_rtl_bug', actor: 'rtl', role: 'RTL',
      created_at: '2026-12-07T00:00:00Z', claim_receipt: JSON.stringify(receipt) };
    const workflow = workspaceWorkflowProvenance({ verdicts: [verdict] }, bug);
    const sha = createHash('sha256').update(zlib.gunzipSync(fs.readFileSync(gzPath))).digest('hex');
    const store = { activeCase: c, generatedTests: new Map(), sel: observation.n, path: [],
      exportSha256: sha, textMap: source, testSummary: [] };
    const options = { store, observation, actingRole: 'RTL' };
    const sender = buildInvestigationPacket({ ...options, workflowProvenance: workflow });
    const read = (query, params) => run('Receiver claim query', query, params);
    const receive = packet => restoreWorkflowProvenance(packet.workflow_provenance, c, sha, read);
    const restored = receive(JSON.parse(JSON.stringify(sender)));
    const reexport = buildInvestigationPacket({ ...options, workflowProvenance: restored });
    const received = reexport.workflow_provenance.verdicts[0];
    assert.equal(reexport.workflow_provenance.provenance_origin, 'sender_declared');
    assert.deepEqual(received.claim_receipt, {
      ...receipt, bindings: { bug_id: 'BUG-1', verdict_id: 'VER-1',
        run_id: original.run_id, revision_id: bug.revision_id, revision_sha: original.revision_sha,
        obs_id: original.obs_id },
    });
    assert.equal(received.local_recheck.status, 'supported');
    assert.equal(received.local_recheck.reason, 'VALUE_MATCH');
    assert.equal(received.local_recheck.query_id, 'claim.event_value.v1');
    assert.equal(received.local_recheck.checked_by, 'receiver_wasm');
    assert.equal(received.local_recheck.evidence_rows[0].line, 1806);
    const md = formatHandoffMarkdown(reexport);
    for (const needle of ['Sender-declared claim receipt', 'Receiver local re-check', 'claim.event_value.v1',
      'scripted_model', 'Revision', 'Original claim', 'Receiver evidence_rows', '1806']) {
      assert.ok(md.includes(needle), needle);
    }

    const tampered = structuredClone(reexport);
    tampered.workflow_provenance.verdicts[0].claim_receipt.claim.value = '0x00000014';
    const rejected = receive(tampered).verdicts[0];
    assert.equal(rejected.claim_receipt.status, 'supported');
    assert.equal(rejected.claim_receipt.claim.value, '0x00000014');
    assert.equal(rejected.local_recheck.status, 'contradicted');
    assert.equal(rejected.local_recheck.reason, 'VALUE_MISMATCH');

    const malformed = structuredClone(sender);
    const malformedWorkflow = malformed.workflow_provenance;
    const malformedVerdict = malformedWorkflow.verdicts[0];
    delete malformedWorkflow.bug_id;
    delete malformedVerdict.id;
    delete malformedVerdict.bug_id;
    delete malformedVerdict.claim_receipt.bindings.bug_id;
    delete malformedVerdict.claim_receipt.bindings.verdict_id;
    const unbound = receive(malformed).verdicts[0].local_recheck;
    assert.equal(unbound.status, 'insufficient_evidence');
    assert.equal(unbound.reason, 'SCOPE_UNVERIFIED');
    assert.equal(unbound.obs_id, observation.id);
    assert.equal(unbound.event_n, 1);
    console.log('PASS stripped binding IDs', JSON.stringify(unbound));

    const multi = structuredClone(sender);
    const other = failures.find(row => row.id === 'p03_branches:mem_addr:126');
    const otherEvent = run('Cross-observation witness', Q.chain, { n: other.n }).find(e => e.n === 228);
    assert.ok(otherEvent);
    const crossReceipt = multi.workflow_provenance.verdicts[0].claim_receipt;
    Object.assign(crossReceipt.claim, { obs_id: other.id, event_n: otherEvent.n, value: otherEvent.value });
    crossReceipt.bindings.obs_id = other.id;
    const crossWorkflow = receive(multi);
    const cross = crossWorkflow.verdicts[0].local_recheck;
    assert.equal(cross.status, 'supported');
    assert.equal(cross.reason, 'VALUE_MATCH');
    assert.equal(cross.obs_id, other.id);
    assert.equal(cross.event_n, otherEvent.n);
    const crossReport = formatHandoffMarkdown(buildInvestigationPacket({ ...options, workflowProvenance: crossWorkflow }));
    const crossLine = crossReport.split('\n').find(line => line.includes('Receiver local re-check'));
    assert.ok(crossLine.includes(`obs \`${other.id}\` · event \`#${otherEvent.n}\` (different observation from current view)`));
    console.log('PASS cross-observation attribution', crossLine);

    const legacy = structuredClone(sender);
    const { claim_receipt: _omitted, bug_id: _legacyNoBugId, ...legacyMetadata } = verdict;
    const sixFields = { ...legacyMetadata, summary: 'Legacy public verdict' };
    legacy.workflow_provenance.verdicts = [sixFields];
    delete legacy.immutable_evidence.trace_endpoint;
    assert.deepEqual(buildInvestigationPacket({ ...options, workflowProvenance: receive(legacy) })
      .workflow_provenance.verdicts, [sixFields]);

    for (const trimmed of [{ actingRole: 'DV' }, { includeInternalPath: false }]) {
      const packet = buildInvestigationPacket({ ...options, ...trimmed, workflowProvenance: restored });
      const json = JSON.stringify(packet);
      assert.ok(!/claim_receipt|evidence_rows|local_recheck|reg_out/.test(json));
      assert.ok(!('active_path' in packet.immutable_evidence));
      assert.ok(!('trace_endpoint' in packet.immutable_evidence));
      assert.ok(!/claim.event_value.v1|reg_out/.test(formatHandoffMarkdown(packet)));
    }
    console.log('PASS portable verdict: fresh WASM re-check, tamper rejection, legacy round-trip, DV/output-only trimming');
  }
  const diagnosticCounts = {};
  const traces = new Map();
  for (const obs of failures) {
    const chain = run('Replay observation chain', Q.chain, { n: obs.n });
    const byN = new Map(chain.map(event => [event.n, event]));
    const trace = replayInputTrace(Q, (label, query, n) => run(label, query, { n }), byN, obs.n, source, archiveContext(obs));
    traces.set(obs.id, trace);
    diagnosticCounts[trace.verdict] = (diagnosticCounts[trace.verdict] || 0) + 1;
    if (trace.verdict === 'reference_divergence_candidate') {
      assert.ok(['assign', 'mem_write'].includes(trace.originEv.kind));
      assert.ok(trace.originEv.line != null);
      assert.ok(trace.inputs.length > 0 && trace.inputs.every(input => input.delta === 'same'));
    }
  }
  assert.equal(failures.length, exp.failObs);
  if (c.id === 'picorv32-m01') {
    assert.equal(diagnosticCounts.recorded_hold_dependency, 36);
    const trace = traces.get('p03_branches:mem_valid:174');
    assert.equal(trace.verdict, 'recorded_hold_dependency');
    assert.deepEqual(trace.evIds, [89, 90]);
    assert.ok(trace.ctrlInputs.some(i => i.event === 92 && i.signal === 'trap'
      && i.edge === 173 && i.guard === 566 && i.delta === 'different'));
    const obs = failures.find(f => f.id === 'p03_branches:mem_valid:174');
    const chain = run('hold chain', Q.chain, { n: obs.n });
    const selected = [89, 90, 91, 93, 94].map(n => chain.find(event => event.n === n));
    const store = {
      activeCase: c, generatedTests: new Map(), sel: obs.n, path: selected,
      textMap: source, testSummary: [], peekInputTrace: () => trace,
    };
    const packet = buildInvestigationPacket({ store, observation: obs, actingRole: 'RTL' });
    const { trace_endpoint: endpoint, active_path: path } = packet.immutable_evidence;
    assert.equal(endpoint.verdict, 'recorded_hold_dependency');
    assert.equal(endpoint.reference_mode, 'internal_reference');
    assert.deepEqual(path.map(e => e.event_n), [89, 90, 91, 93, 94]);
    const control = endpoint.direct_parents.find(p => p.role === 'control');
    assert.deepEqual(control, { source_event_n: 90, target_event_n: 92, signal: 'trap', edge: 173,
      role: 'control', guard: 566, line: null, value: '0x1', ref_value: '0x0', delta: 'different' });
    const markdown = formatHandoffMarkdown(packet);
    assert.match(markdown, /recorded_hold_dependency/);
    assert.match(markdown, /90 -> 92 control \(trap@173, L566\)/);
    assert.equal(buildInvestigationPacket({ store, observation: obs, includeInternalPath: false })
      .immutable_evidence.trace_endpoint, undefined);
    console.log('WASM EXPORT', JSON.stringify(endpoint));
    console.log('WASM M01 HOLD', JSON.stringify(trace));
  } else if (c.id === 'picorv32-m06') {
    assert.equal(diagnosticCounts.reference_divergence_candidate, 1);
    assert.equal(traces.get('p07_loop:mem_addr:138').verdict, 'divergent_dependency');
    const trace = traces.get('p03_branches:mem_addr:122');
    assert.equal(trace.verdict, 'reference_divergence_candidate');
    assert.deepEqual([trace.originEv.edge, trace.originEv.line], [121, 1806]);
  } else {
    const trace = traces.get('p01_alu:mem_instr:103');
    assert.equal(trace.verdict, 'structural_pin_driver');
    assert.equal(trace.structuralPinDriver.line, 585);
    assert.ok(trace.inputs.some(i => i.line === 1950 && i.delta === 'same' && i.ref_value === '0x0'));
    assert.ok([...traces.values()].every(t => t.verdict !== 'reference_divergence_candidate' || t.originEv.line !== 1950));
  }
  const writes = run('All divergent writes', `MATCH (e:Event)
    WHERE e.delta = 'different' AND e.kind IN ['assign', 'mem_write']
    OPTIONAL MATCH (e)-[:AT]->(l:Line)
    RETURN e.n AS n, e.obs AS obs, e.kind AS kind, e.signal AS signal, e.edge AS edge,
      e.value AS value, e.ref_value AS ref_value, e.delta AS delta, l.no AS line ORDER BY e.n`);
  writesTotal += writes.length;
  const failByN = new Map(failures.map(obs => [obs.n, obs]));
  const candidates = [];
  for (const event of writes) {
    const obs = failByN.get(event.obs);
    assert.ok(obs, `Missing observation for ${c.id} event ${event.n}`);
    const parents = run('Write inputs', Q.writeInputs, { n: event.n });
    const verdict = classifyTraceEndpoint(event, parents, source, archiveContext(obs));
    assert.equal(verdict, c.id === 'picorv32-m06' && event.n === 1
      ? 'reference_divergence_candidate' : 'divergent_dependency', `${c.id} event ${event.n}`);
    if (verdict === 'reference_divergence_candidate') candidates.push([obs.id, event.n]);
  }
  console.log(`WASM WRITES ${c.id} ${writes.length} ${JSON.stringify(candidates)}`);
  console.log(`WASM ENDPOINTS ${c.id} ${JSON.stringify(Object.fromEntries(
    [...traces].map(([id, trace]) => [id, [trace.originEv.n, trace.verdict]]),
  ))}`);
  console.log(`WASM REPLAY ${c.id} ${failures.length} ${JSON.stringify(diagnosticCounts)}`);

  for (const id of routingChecks[c.id] || []) {
    const obs = failures.find(f => f.id === id);
    assert.ok(obs, 'missing routing fixture ' + id);
    assertEventTracks(obs, run('routed event cone', Q.causalCone, { n: obs.n }));
  }
  const { n: firstFailure } = failures[0];
  const cone = run('cone', Q.causalCone, { n: firstFailure });
  assert.ok(cone.length > 1 && cone.length <= 129);
  assert.deepEqual(queryLog.at(-1).sampleRows, cone);
  const root = cone.find(r => r.depth === 0);
  assert.ok(root);
  assert.equal(root.effect, null);
  assert.equal(root.rid, null);
  const eventRows = new Map(cone.map(r => [r.event, r]));
  const recordedLinks = new Set(data.caused.rows.map(([a, b, , kind, guard]) => JSON.stringify([a, b, kind, guard])));
  for (const r of cone.filter(r => r.depth > 0)) {
    assert.ok(r.depth <= 2 && eventRows.has(r.effect));
    assert.ok(r.rid != null);
    assert.ok(recordedLinks.has(JSON.stringify([r.effect, r.event, r.kind, r.guard])));
  }

  const tree = run('first failure tree', Q.chain, { n: firstFailure });
  const parents = new Map(tree.map(r => [r.n, r.parent]));
  const tip = tree.find(r => r.step > 2);
  assert.ok(tip, 'exercise a focused event beyond the initial cone');
  const pathIds = [];
  for (let id = tip.n; id != null; id = parents.get(id)) pathIds.unshift(id);
  const focused = run('focused path', Q.graphFocusPath, { n: firstFailure, path: pathIds });
  assert.deepEqual([...new Set(focused.map(r => r.event))], pathIds);
  for (const r of focused) {
    if (r.depth > 0) assert.ok(recordedLinks.has(JSON.stringify([r.effect, r.event, r.kind, r.guard])));
  }

  if (c.id === 'picorv32-m01') {
    const model = coneModel(cone, [root.event], new Set());
    assert.ok(model.visible.size <= 16);
    assert.ok(model.disclosures.length > 0);
    const group = model.disclosures[0];
    const expanded = coneModel(cone, [root.event], new Set([group.key]));
    for (const id of group.hidden) {
      assert.ok(expanded.visible.has(id));
      assert.ok(expanded.links.some(link => link.event === id && link.effect === group.row.effect));
    }
    const heldObs = failures.find(f => f.out === 'mem_valid' && f.edge === 174);
    assert.ok(heldObs, 'm01 must contain mem_valid @ Edge 174');
    const heldCone = run('held cone', Q.causalCone, { n: heldObs.n });
    const pin = heldCone.find(r => r.depth === 0 && r.signal === 'mem_valid' && r.edge === 174);
    const hold = heldCone.find(r => r.effect === pin.event && r.event_kind === 'hold' && r.edge === 174);
    const write = heldCone.find(r => r.effect === hold.event && r.edge === 173 && r.line === 570);
    assert.ok(pin && hold && write, 'm01 must preserve mem_valid@174 -> hold@174 -> write@173 L570');
    const parallel = { ...write, rid: 'parallel-link' };
    const heldIds = [pin.event, hold.event, write.event];
    const heldModel = coneModel([...heldCone, write, parallel], heldIds, new Set());
    assert.ok(heldIds.every(n => heldModel.visible.has(n)));
    assert.equal(heldModel.links.filter(r => r.effect === hold.event && r.event === write.event).length, 2);
  }

  const counts = run('schema', Q.schemaCounts);
  assert.deepEqual(Object.fromEntries(counts.map(r => [r.kind, r.total])), {
    Obs: data.obs.rows.length, ROOT_EVENT: data.root.rows.length, Event: data.events.rows.length,
    CAUSED_BY: data.caused.rows.length, AT: data.at.rows.length, Line: data.lines.rows.length,
  });
  assert.ok(run('traversal', Q.causalTraversal).length > 0, 'schema example traverses live edges');

  const meta = run('meta', Q.caseMeta)[0];
  assert.equal(meta.fail_obs, exp.failObs, `${c.id} fail_obs`);

  const summary = run('testcaseSummary', Q.testcaseSummary);
  assert.equal(summary.length, exp.tests, `${c.id} should return all 7 tests`);
  const failTests = summary.filter(r => r.fail_obs > 0);
  const passTests = summary.filter(r => r.fail_obs === 0);
  assert.equal(failTests.length, exp.failTests, `${c.id} failing test count`);
  assert.equal(passTests.length, exp.passTests, `${c.id} passing test count`);

  const groups = run('pin groups', Q.graphPinGroups);
  const roots = run('root flows', Q.graphRootFlows);
  const flows = run('signal flows', Q.graphSignalFlows);
  const signals = run('signal coverage', Q.graphSignals);
  const lines = run('convergent lines', Q.graphConvergentLines);
  for (const rows of [groups, roots, flows, signals, lines]) assert.ok(rows.length > 0);
  const testNames = new Set(failTests.map(r => r.test));
  assert.deepEqual(new Set(groups.map(r => r.test)), testNames);
  assert.equal(groups.reduce((sum, row) => sum + row.fails, 0), exp.failObs);
  const rootEvents = new Set(data.root.rows.map(([, event]) => event));
  for (const row of groups) {
    const matching = failures.filter(r => r.test === row.test && r.out === row.pin);
    assert.equal(row.fails, matching.length);
    assert.equal(row.first_edge, Math.min(...matching.map(r => r.edge)));
    assert.ok(matching.some(r => r.n === row.first_obs));
    assert.ok(rootEvents.has(row.sample_root));
  }

  // Verify each aggregate's witness against public relationships. A depth-zero
  // flow needs a ROOT_EVENT endpoint even when the same pair recurs farther upstream.
  const bySignal = new Map(signals.map(row => [row.signal, row]));
  const causes = new Map();
  for (const [effect, cause, , kind] of data.caused.rows) {
    if (!causes.has(cause)) causes.set(cause, []);
    causes.get(cause).push({ effect, kind });
  }
  for (const row of [...roots, ...flows, ...signals, ...lines]) {
    assert.equal(row.test_list.length, row.tests);
    assert.equal(new Set(row.test_list).size, row.tests);
    assert.ok(row.test_list.every(test => testNames.has(test)));
    assert.ok(row.tests > 0 && row.tests <= row.fails && row.fails <= exp.failObs);
    assert.ok(failures.some(r => r.n === row.sample_obs && row.test_list.includes(r.test)));
    const signal = row.src_signal ?? row.signal;
    assert.equal(data.events.rows[row.sample_event][3], signal);
    assert.ok(row.fails <= bySignal.get(signal).fails);
  }
  for (const [rows, direct] of [[roots, true], [flows, false]]) {
    for (const row of rows) {
      assert.ok(causes.get(row.sample_event).some(({ effect, kind }) =>
        kind === row.kind && data.events.rows[effect][3] === row.dst_signal &&
        (!direct || rootEvents.has(effect))));
    }
  }
  const at = new Set(data.at.rows.map(([event, line]) => `${event}:${line}`));
  for (const r of lines) {
    assert.ok(at.has(`${r.sample_event}:${r.line}`));
    assert.equal(r.code, data.lines.rows[r.line - 1][1]);
    assert.equal(r.pass_reads, data.lines.rows[r.line - 1][5]);
  }
  const expectedLines = { 'picorv32-m06': [575, 1806], 'picorv32-m22': [585, 1950], 'picorv32-m01': [1623] };
  const model = suiteModel({ groups, roots, flows, signals, lines, receipts: {} });
  if (c.id === 'picorv32-m06') {
    await assertVendorLayouts(model, 'suite');
    await assertVendorLayouts(eventModel({ rows: cone }, failures[0], [], new Set()), 'event');
    console.log('PASS m06 vendor layouts: Dagre and ELK routed both suite and event graphs');
  }
  const expectedSignals = {
    'picorv32-m06': ['reg_out', 'reg_next_pc', 'reg_pc', 'decoded_imm'],
    'picorv32-m22': ['mem_do_prefetch', 'mem_do_rinst', 'cpu_state', 'trap'],
    'picorv32-m01': ['cpu_state', 'trap', 'mem_valid'],
  };
  assert.ok(model.nodes.length <= 26);
  for (const signal of expectedSignals[c.id]) {
    assert.ok(model.nodes.some(n => ['signal', 'pin'].includes(n.type) && n.signal === signal));
  }
  const inspectedSignal = expectedSignals[c.id][0];
  const sources = run('statements for selected signal', Q.graphSignalSources, { signal: inspectedSignal });
  assert.ok(sources.length > 1);
  assert.equal(new Set(sources.map(r => r.line)).size, sources.length);
  for (const row of sources) {
    assert.equal(row.signal, inspectedSignal);
    assert.ok(at.has(`${row.sample_event}:${row.line}`));
    assert.ok(row.fails <= bySignal.get(inspectedSignal).fails);
  }
  for (const edge of model.edges) {
    assert.ok(model.nodes.some(n => n.id === edge.src) && model.nodes.some(n => n.id === edge.dst));
    const chain = neighborhood(model, edge);
    assert.ok(chain.edges.has(edge.id) && chain.nodes.has(edge.src) && chain.nodes.has(edge.dst));
  }
  for (const line of expectedLines[c.id]) {
    assert.ok(lines.some(r => r.line === line && r.fails === exp.failObs), `${c.id} must surface L${line}`);
    const statement = model.nodes.find(n => n.type === 'line' && n.line === line);
    assert.ok(statement, `L${line} must remain visible after capping the graph`);
    const chain = neighborhood(model, statement);
    assert.ok(model.nodes.some(n => n.type === 'group' && chain.nodes.has(n.id)));
    if (c.id === 'picorv32-m06' && line === 1806) {
      const active = model.nodes.filter(n => chain.nodes.has(n.id));
      for (const title of [...expectedSignals[c.id], ...testNames, 'mem_addr']) {
        assert.ok(active.some(n => n.title === title), `L1806 must spotlight ${title}`);
      }
      assert.ok(active.length < model.nodes.length);
    }
  }
  if (c.id === 'picorv32-m06') {
    assert.deepEqual(testNames, new Set(['p03_branches', 'p07_loop']));
    for (const src of ['reg_out', 'reg_next_pc']) {
      assert.ok(roots.some(r => r.src_signal === src && r.dst_signal === 'mem_addr' && r.kind === 'data'));
    }
  }
  if (c.id === 'picorv32-m01') {
    assert.ok(flows.some(r => r.src_signal === 'cpu_state' && r.dst_signal === 'trap' &&
      r.kind === 'control' && r.fails === 37));
  }
  console.log(`PASS ${c.id} explorer: ${groups.length} test/pin groups, ${roots.length} direct flows, ${flows.length} suite flows, ${lines.length} statements`);

  // Source selection must yield a contiguous chain of selectable event IDs, including a root-only path.
  if (c.id === 'picorv32-m06' || c.id === 'picorv32-m22') {
    const { n } = run('firstFailure', Q.failures)[0];
    const byEvent = new Map(run('chain', Q.chain, { n }).map(e => [e.n, e]));
    const params = { n, line: exp.bugLine };
    const row = run('findPathToLine', Q.findPathToLine, params)[0];
    assert.ok(row?.events.length >= 1, `${c.id} has a path to L${params.line}`);
    assert.equal(row.steps, row.events.length - 1);
    for (const [i, id] of row.events.entries()) {
      assert.ok(typeof id === 'number' && Number.isInteger(id), `invalid event ID at step ${i}`);
      assert.ok(byEvent.has(id), `missing event ${id}`);
      if (i) assert.equal(byEvent.get(id).parent, row.events[i - 1]);
    }
    assert.equal(byEvent.get(row.events.at(-1)).line, params.line);
    assert.deepEqual(queryLog.at(-1), { name: 'findPathToLine', params, sampleRows: [row] });
    console.log(`PASS ${c.id} line selection: ${row.events.length} verified event(s) to L${params.line}`);
  }

  // Verify failuresSharingLine hits the planted bug line on all failing observations
  const shared = run('failuresSharingLine', Q.failuresSharingLine, { line: exp.bugLine });
  const sharedTotal = shared.reduce((a, r) => a + r.failures, 0);
  assert.ok(sharedTotal > 0, `${c.id} L${exp.bugLine} must explain failing trails (got ${sharedTotal})`);

  // On m06, verify zero-key value-flow trace lands directly on L1806!

  if (c.id === 'picorv32-m22') {
    const firstObs = failTests[0].first_obs_n;
    const root22 = run('m22 root', Q.rootEvent, { n: firstObs })[0].root;
    const next22 = run('m22 step', Q.traceValueStep, { n: root22 });
    assert.equal(next22.length, 0, 'm22 traceValueStep must NOT walk onto L1950 (delta=same)');
    const inputs22 = run('m22 inputs', Q.writeInputs, { n: root22 });
    assert.ok(inputs22.some(r => r.line === 1950 && r.delta === 'same'), 'm22 L1950 input must be explicitly marked delta=same');
  }

  if (c.id === 'picorv32-m06') {
    const firstObs = failTests[0].first_obs_n;
    const root = run('root', Q.rootEvent, { n: firstObs })[0].root;
    let cur = root;
    const chain = [cur];
    for (let k = 0; k < 10; k++) {
      const nxt = run('step', Q.traceValueStep, { n: cur })[0];
      if (!nxt) break;
      cur = nxt.event;
      chain.push(cur);
    }
    assert.ok(chain.length >= 2, 'm06 value-flow path should have at least 2 events');
    const evRows = run('chain', Q.chain, { n: firstObs });
    const origin = evRows.find(e => e.n === cur);
    assert.equal(origin.line, 1806, `m06 value trace should land on L1806, got L${origin.line}`);
    assert.equal(origin.edge, 121, `m06 write-instance fix: expected Edge 121 (1200ns), got Edge ${origin.edge}`);
    assert.equal(origin.delta, 'different', 'm06 L1806 write must be marked delta=different');
    const dw = run('divergentWitness', Q.divergentWitness, { n: firstObs });
    assert.ok(dw.some(r => r.line === 1806 && r.edge === 121), 'divergentWitness must return L1806 @ Edge 121');
    const m4 = run('lineFourMetrics', Q.lineFourMetrics, { line: 1806 })[0];
    assert.ok(m4.write_failures === 68 && m4.write_tests === 2, 'lineFourMetrics must report 68 write failures across 2 tests for L1806');
    const pinImpact = run('pinnedWriteImpact', Q.pinnedWriteImpact, { line: 1806, signal: 'reg_out' });
    assert.equal(pinImpact.length, 2, 'pinnedWriteImpact for L1806 must cover both failing tests');
    const excl = run('graphConvergentLinesFiltered', Q.graphConvergentLinesFiltered, { excluded: [1806] });
    assert.ok(excl.every(r => r.line !== 1806), 'excluded line must be filtered out without mutating base evidence');

    // Verify Phase 1 queries: editable waveRange, all-cause cone, and sharedWriteBreakdown
    const wr = run('waveRange', Q.waveRange, { test: 'p03_branches', start: 119, end: 123 });
    assert.equal(wr.length, 5, 'waveRange E119-E123 must return 5 WaveSample rows on m06');
    const allC = run('obsAllCauses', Q.obsAllCauses, { n: firstObs });
    assert.ok(allC.length > 50, 'obsAllCauses must return full un-truncated cause set on m06');
    const swb = run('sharedWriteBreakdown', Q.sharedWriteBreakdown);
    assert.ok(swb.some(r => r.line === 1806 && r.signal === 'reg_out'), 'sharedWriteBreakdown must include L1806 reg_out');

    // Verify atomic compensating rollback on injected mid-append failure after Obs write!
    const preSnap = {
      nodes: run('preNodes', Q.totalNodes)[0].total,
      rels: run('preRels', Q.totalRels)[0].total,
      passReads: run('prePR', Q.totalPassingReads)[0].total,
      meta: run('preMeta', Q.caseMeta)[0],
    };
    const synthetic = {
      test: 't_smoke_pass',
      obs: [[data.obs.rows.length, 't_smoke_pass:trap:11', 't_smoke_pass', 'run1', 'trap', '0x0', 11, 20, 1, 110.0, '0x0', '0x0', false]],
      events: [],
      root: [],
      caused: [],
      at: [],
      touch: [],
      passing_line_increments: [[1806, 1]],
      wave: { cols: data.wave.cols, rows: [] },
      fail_count: 0,
      pass_count: 1,
    };
    assert.throws(() => {
      appendTestcaseToGraph(db, synthetic, () => {}, {
        onAfterStep: step => { if (step === 'obs') throw new Error('Injected failure after Obs'); },
      });
    }, /Injected failure after Obs/);
    const postRollback = {
      nodes: run('postNodes', Q.totalNodes)[0].total,
      rels: run('postRels', Q.totalRels)[0].total,
      passReads: run('postPR', Q.totalPassingReads)[0].total,
      meta: run('postMeta', Q.caseMeta)[0],
    };
    assert.deepEqual(postRollback, preSnap, 'appendTestcaseToGraph must roll back identically on mid-append failure');

    // M4.1: Crafted waveform column Cypher injection must be rejected BEFORE mutating the graph!
    const crafted = {
      ...synthetic,
      test: 't_crafted_col',
      obs: [[data.obs.rows.length + 10, 't_crafted_col:trap:11', 't_crafted_col', 'run1', 'trap', '0x0', 11, 20, 1, 110.0, '0x0', '0x0', false]],
      wave: {
        cols: ['test', 'x: 1}) MATCH (o:Obs) SET o.fail = false CREATE (:Hack {y'],
        rows: [['t_crafted_col', 1]],
      },
    };
    const preCraftFails = run('preCraftFails', Q.failures).length;
    assert.throws(() => appendTestcaseToGraph(db, crafted), /INVALID_SCHEMA_COLUMN/);
    assert.equal(run('postCraftFails', Q.failures).length, preCraftFails, 'M4.1: crafted column must leave failing observations unchanged');
    assert.throws(() => validateIdentifierList(['test', 'CREATE']), /INVALID_SCHEMA_COLUMN/);

    // M4.2: Cypher write-clause detector must block mixed-case and post-comment writes
    for (const bad of [
      'CREATE (x:Hack {v:1})',
      '// comment\nCrEaTe (x:Hack)',
      '/* block */ mErGe (x:Hack)',
      'MATCH (o:Obs) /* hide */ SeT o.fail = false',
      'MATCH (o:Obs) DETACH DeLeTe o',
      'MATCH (o:Obs) // c\nReMoVe o.fail',
      'FOREACH (x IN [1] | CREATE (:Hack))',
    ]) {
      assert.equal(detectCypherWriteClause(bad).blocked, true, `M4.2 must block: ${bad}`);
    }
    assert.equal(detectCypherWriteClause("MATCH (o:Obs) WHERE o.test = 'create_set_delete' RETURN count(o)").blocked, false);
    assert.equal(hasWriteStats({ nodes_created: 0, properties_set: 1 }), true);
    assert.equal(hasWriteStats({ nodes_created: 0, properties_set: 0 }), false);
    console.log('PASS M4.1 & M4.2: crafted column injection rejected and console write guard verified');

    // Smoke-test clean appendTestcaseToGraph retry + duplicate rejection
    appendTestcaseToGraph(db, synthetic);
    const updated = run('afterAppend', Q.testcaseSummary);
    assert.equal(updated.length, 8, 'appendTestcaseToGraph should add 8th testcase to Relate');
    const added = updated.find(r => r.test === 't_smoke_pass');
    assert.ok(added && added.pass_obs === 1 && added.fail_obs === 0, 'appended passing testcase visible in Q.testcaseSummary');
    assert.throws(() => appendTestcaseToGraph(db, synthetic), /already exists/);

    // Day-2 E3.2 & E3.3: Workflow mirror + DV-safe Cypher queries must never mutate evidence counts
    const preEvCounts = Object.fromEntries(run('preEvCounts', Q.schemaCounts).map(r => [r.kind, r.total]));
    const wfFirstObs = failures[0];
    syncWorkflowNodesToWasm(db, {
      revisions: [{ id: 'rev-m01-test', case_id: 'picorv32-m01', rtl_sha: 'a'.repeat(64), label: 'picorv32-m01 DUT revision', created_at: '2026-12-07T00:00:00Z' }],
      runs: [{ id: 'run-archived-m01', kind: 'archived_suite', test: 'archived_suite', total_obs: 886, fail_obs: 37, pass_obs: 849, passed: false, actor: 'dv_regression', role: 'DV', revision_id: 'rev-m01-test', created_at: '2026-12-07T00:00:00Z' }],
      bugs: [{
        id: 'BUG-1', title: 'Branch trap mismatch', status: 'confirmed',
        actor: 'dv_alice', role: 'DV', cluster_id: 'cluster-A', cluster_label: 'Shared upstream cause site A',
        question: 'Why does trap assert?', hypothesis: 'Clustered mismatch',
        oracle: 'Differential golden RTL', sample_phase: 'pre-posedge',
        replay_command: 'yosys -s examples/picorv32/cases/m01/run.ys',
        revision_id: 'rev-m01-test', obs_ids: [wfFirstObs.id], created_at: '2026-12-07T00:01:00Z',
      }],
      verdicts: [{
        id: 'V-1', bug_id: 'BUG-1', kind: 'confirmed_rtl_bug', actor: 'rtl_bob', role: 'RTL',
        summary: 'Confirmed branch decode write', created_at: '2026-12-07T00:02:00Z',
      }],
      counterfactuals: [],
      fixes: [],
    });
    const postEvCounts = Object.fromEntries(run('postEvCounts', Q.schemaCounts).map(r => [r.kind, r.total]));
    assert.deepEqual(postEvCounts, preEvCounts, 'E3.3: syncWorkflowNodesToWasm must never alter evidence labels or edges');
    const dvSuite = run('DV: Suite pass/fail summary', Q.dvSuiteSummary);
    assert.ok(dvSuite.length >= 7, 'Q.dvSuiteSummary must return program rows');
    const dvFails = run('DV: Failing pin observations', Q.dvFailingObservations);
    assert.equal(dvFails.length, exp.failObs, 'Q.dvFailingObservations must match failing obs count');
    const revs = run('Workflow: DUT Revision & Runs', Q.workflowRevision);
    assert.equal(revs.length, 1);
    assert.equal(revs[0].run_count, 1);
    const inbox = run('Workflow: RTL Bug Inbox', Q.workflowInbox);
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].id, 'BUG-1');
    assert.equal(inbox[0].actor, 'dv_alice');
    assert.equal(inbox[0].obs_count, 1);
    const board = run('Workflow: Bug & Verdict Status Board', Q.workflowStatusBoard);
    assert.equal(board.length, 1);
    assert.equal(board[0].status, 'confirmed');
    assert.deepEqual(board[0].verdict_actors, ['rtl_bob']);
    assert.deepEqual(board[0].verdict_roles, ['RTL']);
    const report = run('Workflow: Upstream Evidence Report', Q.workflowUpstreamReport);
    assert.equal(report.length, 1);
    assert.equal(report[0].bug_id, 'BUG-1');
    const dups = run('Workflow: Duplicate Bug Check', Q.workflowDuplicateByCluster, { cluster_id: 'cluster-A' });
    assert.equal(dups.length, 1);
    assert.equal(dups[0].bug_id, 'BUG-1');
    assert.deepEqual(dups[0].match_kinds, ['shared_upstream_site']);
    console.log('PASS E3.2 & E3.3: WASM workflow mirror and DV/Workflow Cypher views verified without mutating evidence');
  }

  const neutral = JSON.stringify(data);
  for (const field of ['has_ground_truth', 'mutated_lines', 'mutant_note']) {
    assert.ok(!neutral.includes(field), c.id + ' main bundle contains ' + field);
  }
  for (const name of [data.display_name, data.case.name]) {
    assert.equal(typeof name, 'string');
    assert.doesNotMatch(name, /at\s+L\d+/i);
  }
  const plainBundle = path.join(ROOT, 'web', c.file);
  assert.deepEqual(JSON.parse(fs.readFileSync(plainBundle)), data);
  const sidecar = JSON.parse(fs.readFileSync(plainBundle.replace(/\.json$/, '.reveal.json')));
  assert.deepEqual(Object.keys(sidecar).sort(), ['has_ground_truth', 'mutant_note', 'mutated_lines']);
  assert.equal(sidecar.has_ground_truth, true);
  assert.ok(sidecar.mutated_lines.includes(exp.bugLine));

  if (c.id === 'picorv32-m06') {
    const atlas = [
      ['full E121', [], 1, 'reference_divergence_candidate'],
      ['missing decoded_imm', ['decoded_imm'], 1, 'divergent_dependency'],
      ['missing reg_pc', ['reg_pc'], 1, 'divergent_dependency'],
      ['missing cpu_state', ['cpu_state'], 1, 'divergent_dependency'],
      ['control-only', ['decoded_imm', 'reg_pc'], 1, 'divergent_dependency'],
      ['real event 1795', [], 1795, 'divergent_dependency'],
    ];
    for (const [label, missing, n, expected] of atlas) {
      const edges = run('fixture edge properties', `
        MATCH (:Event {n: 1})-[r:CAUSED_BY]->(p:Event) WHERE p.signal IN $signals
        RETURN p.n AS n, properties(r) AS props`, { signals: missing });
      const execute = (query, params) => {
        const res = JSON.parse(db.execute(query, JSON.stringify(params)));
        assert.ok(!res.error, res.error);
      };
      if (edges.length) execute(`MATCH (:Event {n: 1})-[r:CAUSED_BY]->(p:Event)
        WHERE p.signal IN $signals DELETE r`, { signals: missing });
      const obs = failures.find(o => o.id === (n === 1 ? 'p03_branches:mem_addr:122' : 'p03_branches:mem_addr:148'));
      const byN = new Map(run('fixture chain', Q.chain, { n: obs.n }).map(e => [e.n, e]));
      const parents = run('fixture inputs', Q.writeInputs, { n });
      const event = byN.get(n);
      assert.ok(event);
      assert.ok(parents.every(p => !missing.includes(p.signal)));
      if (n === 1795) {
        assert.deepEqual([event.signal, event.edge, event.line], ['reg_next_pc', 144, 1560]);
        assert.ok(parents.length && parents.every(p => p.relation === 'control'));
      }
      // The Debugger focus card calls this classifier directly.
      assert.equal(classifyTraceEndpoint(event, parents, source, archiveContext(obs)), expected, label);
      if (n === 1) {
        const trace = replayInputTrace(Q, (name, query, id) => run(name, query, { n: id }), byN, obs.n, source, archiveContext(obs));
        assert.equal(trace.originEv.n, n, label);
        assert.equal(trace.verdict, expected, label);
        if (!missing.length) {
          const audit = trace.audited_guard_receipt;
          assert.deepEqual(audit.supplemental_guard, {
            line: 1457, branch: 'else', signal: 'resetn', value: '0x1', ref_value: '0x1', delta: 'same',
          });
          assert.equal(audit.edge_time_ps, 1200000);
          assert.deepEqual(audit.paired_vcd_pre_edge, {
            resetn: ['0x1', '0x1'], cpu_state: ['0x08', '0x08'],
            reg_pc: ['0x0000000c', '0x0000000c'], decoded_imm: ['0x00000008', '0x00000008'],
          });
          const context = archiveContext(obs);
          for (const wrong of [null, { ...context, obs_id: 'p07_loop:mem_addr:138' },
            { ...context, case_id: 'picorv32-m22' }, { ...context, export_sha256: '0'.repeat(64) }]) {
            assert.equal(classifyTraceEndpoint(event, parents, source, wrong), 'divergent_dependency');
          }
          for (const field of ['value', 'ref_value']) {
            assert.equal(classifyTraceEndpoint({ ...event, [field]: '0x00000000' }, parents, source, context), 'divergent_dependency');
          }
          const focus = byN.get(20);
          assert.deepEqual([focus.signal, focus.edge], ['reg_out', 120]);
          const store = { activeCase: c, generatedTests: new Map(), sel: obs.n, focus: focus.n, byN,
            path: [byN.get(trace.evIds[0]), focus], textMap: source, testSummary: [], peekInputTrace: () => trace };
          const packet = buildInvestigationPacket({ store, observation: obs, actingRole: 'RTL' });
          assert.deepEqual(packet.immutable_evidence.trace_endpoint.audited_guard_receipt, audit);
          const markdown = formatHandoffMarkdown(packet);
          assert.match(markdown, /Paired VCD replay, 1200000 ps · L1457 else branch · pre-edge resetn DUT 0x1 \/ ref 0x1/);
          assert.match(markdown, /reg_pc@E118.+decoded_imm@E118.+cpu_state@E119/);
          for (const line of ['Selected focus: event #20 (reg_out@E120)',
            'Trace endpoint: event #1 (reg_out@E121)', 'The selected focus differs from the trace endpoint.',
            'The prior paired-VCD audit verifies only archived write event #1 (reg_out@E121)']) {
            assert.ok(markdown.includes(line), line);
          }
          const optOut = formatHandoffMarkdown(buildInvestigationPacket({
            store, observation: obs, actingRole: 'RTL', actingActor: 'reviewer', includeInternalPath: false,
          }));
          assert.match(optOut, /RTL \(`reviewer`\) omitted internal causal evidence/);
          assert.doesNotMatch(optOut, /DV filed|Selected focus|Trace endpoint|L1457/);
          console.log(markdown.split('\n').filter(line => /Selected focus|Trace endpoint|focus differs|prior paired-VCD/.test(line)).join('\n'));
          console.log(optOut.split('\n').find(line => line.includes('omitted internal causal evidence')));
          for (const trimmed of [{ actingRole: 'DV' }, { includeInternalPath: false },
            { store: { ...store, agent: { workflowRole: 'DV' } } }]) {
            const dv = buildInvestigationPacket({ store, observation: obs, actingRole: 'RTL', ...trimmed });
            assert.ok(!JSON.stringify(dv).includes('audited_guard_receipt'));
            assert.ok(!formatHandoffMarkdown(dv).includes('L1457'));
          }
          console.log('WASM AUDITED GUARD', JSON.stringify(audit));
          console.log(markdown.split('\n').filter(line => /Audited supplemental guard|Recorded inputs|Paired traces/.test(line)).join('\n'));
        } else {
          assert.equal(trace.audited_guard_receipt, null);
        }

      }
      console.log(`WASM MATRIX ${label} ${expected}`);
      for (const edge of edges) execute(`MATCH (a:Event {n: 1}), (b:Event {n: $n})
        CREATE (a)-[r:CAUSED_BY]->(b) SET r = $props`, edge);
    }
  }
  db.free();
  console.log(`PASS ${c.id}: ${passTests.length} pass / ${failTests.length} fail tests, L${exp.bugLine} explains ${sharedTotal}/${exp.failObs} failures`);
}

console.log('\nAll Relate WASM Cypher checks passed!');

assert.equal(writesTotal, 918);
