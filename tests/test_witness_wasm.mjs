import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initSync, RelateDb } from '../web/vendor/relate/relate.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
initSync({ module: fs.readFileSync(path.join(ROOT, 'web', 'vendor', 'relate', 'relate_bg.wasm')) });

const DIAMOND_WITNESS_Q = `
MATCH (o:Obs {suite: $suite, eligible: true})-[:ROOT_EVENT]->(root:Event)
MATCH p = (root)-[:CAUSED_BY*1..4]->(e:Event)
MATCH (e)-[:AT]->(l:Line)
WHERE e.mask = $mask
  AND all(n IN nodes(p) WHERE n.ctx = o.id AND n.delta = 'different')
RETURN l.no AS line, count(DISTINCT o.test) AS tests,
       count(DISTINCT o.id) AS observations, count(p) AS paths
ORDER BY tests DESC, line ASC`;

function runQ(db, q, params = null) {
  const out = JSON.parse(db.execute(q, params ? JSON.stringify(params) : null));
  if (out?.error) throw new Error(out.error);
  return Array.isArray(out) ? out : (out?.rows || []);
}

function buildDiamond(db, mode = 'full') {
  // Two observations: obsA (diamond reconvergence to L42 and L43), obsB (single divergent path to L43 + same-delta decoy L44)
  // Plus a decoy component so degree-preserving rewiring keeps EVERY node's in-degree, out-degree, and :Line hit counts identical!
  runQ(db, `
    CREATE (l42:Line {no: 42}), (l43:Line {no: 43}), (l44:Line {no: 44}), (l99:Line {no: 99})
    CREATE (o1:Obs {id: 't1:out:10', test: 't1', suite: 'diamond', eligible: true})
    CREATE (o2:Obs {id: 't2:out:20', test: 't2', suite: 'diamond', eligible: true})
    CREATE (o3:Obs {id: 't3:decoy:30', test: 't3', suite: 'other', eligible: false})
    CREATE (r1:Event {uid: 'r1', ctx: 't1:out:10', mask: '0x10', delta: 'different'})
    CREATE (a1:Event {uid: 'a1', ctx: 't1:out:10', mask: '0x10', delta: 'different'})
    CREATE (b1:Event {uid: 'b1', ctx: 't1:out:10', mask: '0x10', delta: 'different'})
    CREATE (s1:Event {uid: 's1', ctx: 't1:out:10', mask: '0x10', delta: 'different'})
    CREATE (s1_same:Event {uid: 's1_same', ctx: 't1:out:10', mask: '0x10', delta: 'same'})
    CREATE (r2:Event {uid: 'r2', ctx: 't2:out:20', mask: '0x10', delta: 'different'})
    CREATE (s2:Event {uid: 's2', ctx: 't2:out:20', mask: '0x10', delta: 'different'})
    CREATE (d1:Event {uid: 'd1', ctx: 't3:decoy:30', mask: '0x10', delta: 'different'})
    CREATE (d2:Event {uid: 'd2', ctx: 't3:decoy:30', mask: '0x10', delta: 'different'})
    CREATE (o1)-[:ROOT_EVENT]->(r1)
    CREATE (o2)-[:ROOT_EVENT]->(r2)
    CREATE (o3)-[:ROOT_EVENT]->(d1)
    CREATE (a1)-[:AT]->(l42), (b1)-[:AT]->(l42), (s1)-[:AT]->(l43), (s1_same)-[:AT]->(l44), (s2)-[:AT]->(l43), (d2)-[:AT]->(l99)
    CREATE (r1)-[:CAUSED_BY {uid: 'e1'}]->(a1)
    CREATE (r1)-[:CAUSED_BY {uid: 'e2'}]->(b1)
    CREATE (a1)-[:CAUSED_BY {uid: 'e3'}]->(s1)
    CREATE (r1)-[:CAUSED_BY {uid: 'e_same'}]->(s1_same)
    CREATE (r2)-[:CAUSED_BY {uid: 'e5'}]->(s2)
  `);
  if (mode === 'full') {
    runQ(db, `
      MATCH (b1:Event {uid: 'b1'}), (s1:Event {uid: 's1'}), (d1:Event {uid: 'd1'}), (d2:Event {uid: 'd2'})
      CREATE (b1)-[:CAUSED_BY {uid: 'e4'}]->(s1), (d1)-[:CAUSED_BY {uid: 'e6'}]->(d2)
    `);
  } else if (mode === 'delete_edge') {
    runQ(db, `
      MATCH (d1:Event {uid: 'd1'}), (d2:Event {uid: 'd2'})
      CREATE (d1)-[:CAUSED_BY {uid: 'e6'}]->(d2)
    `);
  } else if (mode === 'rewire_degree_preserving') {
    // Swap (b1->s1, d1->d2) to (b1->d2, d1->s1): EXACT same edge count, EXACT same in/out degree on every node,
    // EXACT same (:Event)-[:AT]->(:Line) counts — yet the reconvergent path b1->s1 disappears!
    runQ(db, `
      MATCH (b1:Event {uid: 'b1'}), (s1:Event {uid: 's1'}), (d1:Event {uid: 'd1'}), (d2:Event {uid: 'd2'})
      CREATE (b1)-[:CAUSED_BY {uid: 'e4_swapped'}]->(d2), (d1)-[:CAUSED_BY {uid: 'e6_swapped'}]->(s1)
    `);
  }
}

function measure(mode) {
  const db = new RelateDb();
  buildDiamond(db, mode);
  const rows = runQ(db, DIAMOND_WITNESS_Q, { suite: 'diamond', mask: '0x10' });
  const degrees = runQ(db, `
    MATCH (e:Event)
    OPTIONAL MATCH (e)-[outR:CAUSED_BY]->()
    WITH e, count(outR) AS out_deg
    OPTIONAL MATCH ()-[inR:CAUSED_BY]->(e)
    RETURN e.uid AS uid, out_deg, count(inR) AS in_deg
    ORDER BY uid ASC
  `);
  const lineCounts = runQ(db, `
    MATCH (l:Line)
    OPTIONAL MATCH (e:Event)-[:AT]->(l)
    RETURN l.no AS line, count(e) AS events
    ORDER BY line ASC
  `);
  db.free();
  return { rows, degrees, lineCounts };
}

const full = measure('full');
const del = measure('delete_edge');
const rewired = measure('rewire_degree_preserving');

// Verify multi-parent reconvergence (L43 has 2 paths in obs1 + 1 path in obs2 = 3 paths total)
assert.deepEqual(full.rows, [
  { line: 43, tests: 2, observations: 2, paths: 3 },
  { line: 42, tests: 1, observations: 1, paths: 2 },
]);
// Deleting one reconvergent edge drops L43 paths from 3 -> 2
assert.deepEqual(del.rows, [
  { line: 43, tests: 2, observations: 2, paths: 2 },
  { line: 42, tests: 1, observations: 1, paths: 2 },
]);
// Degree-preserving & line-frequency-preserving rewiring drops L43 paths from 3 -> 2
// while keeping EVERY node's in-degree, out-degree, and EVERY line's event count 100% identical!
assert.deepEqual(rewired.rows, del.rows);
assert.deepEqual(rewired.degrees, full.degrees, 'Rewiring must preserve exact per-node in/out degrees');
assert.deepEqual(rewired.lineCounts, full.lineCounts, 'Rewiring must preserve exact per-line event counts');

// Optional cross-check against Native Python Relate 1.5.0 output passed via argv[2]
if (process.argv[2]) {
  const native = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  assert.deepEqual(full.rows, native.full, 'WASM full diamond must match Native Relate 1.5.0');
  assert.deepEqual(del.rows, native.delete_edge, 'WASM edge-deleted diamond must match Native Relate 1.5.0');
  assert.deepEqual(rewired.rows, native.rewire_degree_preserving, 'WASM rewired diamond must match Native Relate 1.5.0');
  console.log('PASS WASM <-> Native Relate 1.5.0 diamond parity + edge deletion + degree-preserving rewiring');
} else {
  console.log('PASS WASM diamond + edge deletion + degree-preserving rewiring');
}
