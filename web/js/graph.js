// Builds one case graph inside Relate (WebAssembly) from the compact JSON written by pipeline/export_web.py,
// and holds every Cypher query the UI runs. The same module runs in the browser and under Node (tests).

const BATCH = 4000;
const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CYPHER_RESERVED = new Set([
  'CREATE', 'MERGE', 'MATCH', 'OPTIONAL', 'WHERE', 'SET', 'DELETE', 'DETACH',
  'REMOVE', 'DROP', 'RETURN', 'WITH', 'UNWIND', 'CALL', 'FOREACH', 'LOAD', 'UNION',
  'ALTER', 'GRANT', 'DENY', 'REVOKE',
]);
const CYPHER_WRITE_RE = /\b(CREATE|MERGE|SET|DELETE|DETACH|REMOVE|DROP|FOREACH|ALTER|GRANT|DENY|REVOKE|LOAD\s+CSV)\b/i;

// Strip // line comments, /* block */ comments, and single/double-quoted strings so keyword checks
// catch obfuscated write clauses after comments and in mixed case without false positives inside string values.
export function stripCypherCommentsAndStrings(src) {
  const s = String(src || '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < s.length && s[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      let closed = false;
      while (i < s.length) {
        if (s[i] === '*' && s[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return { unclosedComment: true, text: out };
      out += ' ';
      continue;
    }
    if (ch === '`') {
      i++;
      while (i < s.length) {
        if (s[i] === '`') {
          if (s[i + 1] === '`') { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      out += ' `id` ';
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const q = ch;
      i++;
      while (i < s.length) {
        if (s[i] === '\\') { i += 2; continue; }
        if (s[i] === q) {
          if (s[i + 1] === q) { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      out += ' "" ';
      continue;
    }
    out += ch;
    i++;
  }
  return { unclosedComment: false, text: out };
}

export function detectCypherWriteClause(cypher) {
  const cleaned = stripCypherCommentsAndStrings(cypher);
  if (cleaned.unclosedComment) {
    return { blocked: true, keyword: 'UNCLOSED_COMMENT', reason: 'Unclosed block comment in Cypher query.' };
  }
  const m = CYPHER_WRITE_RE.exec(cleaned.text);
  if (m) {
    const kw = m[1].toUpperCase().replace(/\s+/g, ' ');
    return { blocked: true, keyword: kw, reason: `Write clause "${kw}" is blocked in the read-only Cypher console.` };
  }
  return { blocked: false, keyword: null, reason: null };
}

export function hasWriteStats(stats) {
  if (!stats || typeof stats !== 'object') return false;
  return Object.values(stats).some(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
}

export function validateIdentifierList(names, { allowedSet = null, context = 'table columns' } = {}) {
  if (!Array.isArray(names) || names.length === 0) {
    throw new Error(`INVALID_SCHEMA_COLUMN: ${context} must be a non-empty array of identifiers.`);
  }
  const seen = new Set();
  for (let i = 0; i < names.length; i++) {
    const raw = names[i];
    if (raw == null) continue;
    if (typeof raw !== 'string' || !SAFE_IDENT_RE.test(raw) || raw.length > 64) {
      throw new Error(`INVALID_SCHEMA_COLUMN: Rejected unsafe identifier in ${context} at index ${i}: ${JSON.stringify(raw)}`);
    }
    if (CYPHER_RESERVED.has(raw.toUpperCase())) {
      throw new Error(`INVALID_SCHEMA_COLUMN: Rejected reserved Cypher keyword in ${context}: "${raw}"`);
    }
    if (seen.has(raw)) {
      throw new Error(`INVALID_SCHEMA_COLUMN: Duplicate column "${raw}" in ${context}.`);
    }
    if (allowedSet && !allowedSet.has(raw)) {
      throw new Error(`INVALID_SCHEMA_COLUMN: Column "${raw}" in ${context} is not in the base store's WaveSample schema.`);
    }
    seen.add(raw);
  }
  return names;
}

// "{no: r[0], text: r[1]}" for the given validated property names, in column order
function propMap(names, opts = undefined) {
  validateIdentifierList(names, opts);
  return '{' + names.map((n, i) => (n ? `${n}: r[${i}]` : null)).filter(Boolean).join(', ') + '}';
}

function* batches(rows) {
  for (let i = 0; i < rows.length; i += BATCH) yield rows.slice(i, i + BATCH);
}

export function graphColumns(rows) {
  return rows.length > 0 && rows.every(row => row && typeof row === 'object' &&
    Number.isSafeInteger(row.event) && Number.isFinite(row.edge) && typeof row.signal === 'string' &&
    ['effect', 'rid', 'kind'].every(col => Object.hasOwn(row, col)));
}

export function makeRunner(db, log) {
  // Preserve bound parameters with each executed query in the Queries drawer.
  return function run(name, cypher, params) {
    const t0 = performance.now();
    const out = JSON.parse(db.execute(cypher, params ? JSON.stringify(params) : null));
    const ms = performance.now() - t0;
    if (out?.error) throw new Error(out.error);
    const rows = Array.isArray(out) ? out : (out && out.rows) || [];
    if (log) {
      const limit = graphColumns(rows.slice(0, 129)) ? 129 : 25;
      log(name, cypher, ms, rows.length, params || null, rows.slice(0, limit));
    }
    return rows;
  };
}

const tick = () => new Promise(r => setTimeout(r, 0));
// The app asks for noYield when a case has few observations, but a case can have few observations and many
// events (m06: 911 observations, 23,838 events, several seconds of load). Past this size, yield between batches
// anyway so the loading overlay can paint its progress steps; each yield costs a few milliseconds.
const bigLoad = data => (data?.events?.rows?.length || 0) > 5000;

// db.execute with a running total of the time spent inside Relate (not in the yields between batches)
function timedExec(db) {
  let spent = 0;
  const exec = (q, p) => {
    const t = performance.now();
    const out = db.execute(q, p ? JSON.stringify(p) : null);
    spent += performance.now() - t;
    return out;
  };
  exec.mark = () => spent;
  return exec;
}

// Two stages. loadCore builds everything the first view needs (source, observations, the causal events of
// every failure and what each failure read); loadRest adds the wave samples and the passing observations'
// reads, which only the suspect ranking and the wave rows need. Both yield between batches so the page
// can repaint a progress line.
export async function loadCore(db, data, onStep = () => {}, log = () => {}, opts = {}) {
  const noYield = Boolean(opts?.noYield) && !bigLoad(data);
  const exec = timedExec(db);
  const t0 = performance.now();
  let m = exec.mark();
  // The query console and guided answers share only the public case summary.
  const fields = ['id', 'design', 'top', 'tests', 'outputs', 'watch',
                  'total_tests', 'total_obs', 'fail_obs', 'pass_obs'];
  const summary = Object.fromEntries(fields.map(key => [key, data.case[key]]));
  const metaQ = 'CREATE (m:CaseMeta) SET m = $summary';
  exec(metaQ, { summary });
  log('Create the case summary node', metaQ, exec.mark() - m, 1);
  const nodes = [
    ['Line', data.lines, ['no', 'text', 'is_default', 'block_start', 'block_end', 'passing_reads']],
    ['Obs', data.obs, ['n', 'id', 'test', 'subcase', 'out', 'diff_mask', 'start_edge', 'end_edge', 'rel_edge',
                       'time_ns', 'expected', 'actual', 'fail']],
    ['Event', data.events, data.events.cols.length >= 14
      ? ['n', 'obs', 'kind', 'signal', 'edge', 'time_ns', 'rel_edge', 'value', 'pre_value',
         'expected_value', 'step', 'bit_mask', 'ref_value', 'delta',
         ...data.events.cols.slice(14).map(name => ['uncertainty', 'input_ports'].includes(name) ? name : null)]
      : ['n', 'obs', 'kind', 'signal', 'edge', 'time_ns', 'rel_edge', 'value', 'pre_value',
         'expected_value', 'step']],
  ];
  for (const [label, table, names] of nodes) {
    const q = `UNWIND $rows AS r CREATE (:${label} ${propMap(names)})`;
    m = exec.mark();
    for (const rows of batches(table.rows)) { exec(q, { rows }); if (!noYield) await tick(); }
    log(`Create ${label} nodes`, q, exec.mark() - m, table.rows.length);
    onStep(table.rows.length, `${label} nodes`);
  }
  const idx = ['CREATE INDEX obs_n FOR (o:Obs) ON (o.n)', 'CREATE INDEX obs_id FOR (o:Obs) ON (o.id)',
               'CREATE INDEX line_no FOR (l:Line) ON (l.no)', 'CREATE INDEX ev_n FOR (e:Event) ON (e.n)',
               'CREATE INDEX ev_obs FOR (e:Event) ON (e.obs)'];
  m = exec.mark();
  for (const q of idx) exec(q);
  log('Create indexes', idx.join(';\n'), exec.mark() - m, 0);
  const rootQ = `UNWIND $rows AS r MATCH (a:Obs {n: r[0]}), (b:Event {n: r[1]}) CREATE (a)-[:ROOT_EVENT]->(b)`;
  m = exec.mark();
  exec(rootQ, { rows: data.root.rows });
  log('Create ROOT_EVENT relationships', rootQ, exec.mark() - m, data.root.rows.length);
  onStep(data.root.rows.length, 'ROOT_EVENT relationships');
  const causedProps = (data.caused.cols && data.caused.cols.length >= 7)
    ? ['hop', 'via_kind', 'via_line', 'is_primary', 'edge_uid']
    : ['hop', 'via_kind', 'via_line'];
  await relate(exec, log, 'CAUSED_BY', data.caused.rows, EVENT_N, EVENT_N_B, causedProps, onStep, null, noYield);
  await relate(exec, log, 'AT', data.at.rows, EVENT_N, LINE_NO, [], onStep, null, noYield);
  await relate(exec, log, 'TOUCHES', data.touch.rows.slice(0, data.touch_fail_rows), OBS_N, LINE_NO,
               TOUCH_PROPS, onStep, 'TOUCHES from failing observations', noYield);
  return performance.now() - t0;
}

export async function loadRest(db, data, onStep = () => {}, log = () => {}, opts = {}) {
  const noYield = Boolean(opts?.noYield) && !bigLoad(data);
  const exec = timedExec(db);
  const t0 = performance.now();
  const waveCols = validateIdentifierList(data?.wave?.cols, { context: 'wave.cols' });
  const q = `UNWIND $rows AS r CREATE (:WaveSample ${propMap(waveCols, { context: 'wave.cols' })})`;
  let m = exec.mark();
  for (const rows of batches(data.wave.rows)) { exec(q, { rows }); if (!noYield) await tick(); }
  exec('CREATE INDEX wave_test FOR (w:WaveSample) ON (w.test)');
  log('Create WaveSample nodes', q + ';\nCREATE INDEX wave_test FOR (w:WaveSample) ON (w.test)', exec.mark() - m, data.wave.rows.length);
  onStep(data.wave.rows.length, 'WaveSample nodes');
  const passing = data.touch.rows.slice(data.touch_fail_rows);   // older exports keep passing reads as edges
  if (passing.length) await relate(exec, log, 'TOUCHES', passing, OBS_N, LINE_NO,
                                   TOUCH_PROPS, onStep, 'TOUCHES from passing observations', noYield);
  return performance.now() - t0;
}

// Validate a server-persisted probe delta while preserving its exact canonical Obs.n and Event.n IDs (M7.1).
export function validateCanonicalDelta(delta, maxObsN, maxEventN) {
  if (!delta || typeof delta !== 'object') throw new Error('Invalid testcase delta');
  const obsRows = Array.isArray(delta.obs) ? delta.obs : [];
  const evRows = Array.isArray(delta.events) ? delta.events : [];
  const obsSet = new Set();
  const evSet = new Set();
  for (const r of obsRows) {
    const id = Number(r[0]);
    if (!Number.isInteger(id) || id <= Number(maxObsN) || obsSet.has(id)) {
      throw new Error(`CANONICAL_ID_COLLISION: Obs.n=${r[0]} collides with existing maxObsN=${maxObsN}`);
    }
    obsSet.add(id);
  }
  for (const r of evRows) {
    const id = Number(r[0]);
    if (!Number.isInteger(id) || id <= Number(maxEventN) || evSet.has(id)) {
      throw new Error(`CANONICAL_ID_COLLISION: Event.n=${r[0]} collides with existing maxEventN=${maxEventN}`);
    }
    evSet.add(id);
  }
  for (const r of delta.root || []) {
    if (!obsSet.has(Number(r[0])) || !evSet.has(Number(r[1]))) {
      throw new Error(`INVALID_DELTA_ENDPOINT: Unmapped ROOT_EVENT endpoint (${r[0]} -> ${r[1]}).`);
    }
  }
  for (const r of delta.caused || []) {
    if (!evSet.has(Number(r[0])) || !evSet.has(Number(r[1]))) {
      throw new Error(`INVALID_DELTA_ENDPOINT: Unmapped CAUSED_BY endpoint (${r[0]} -> ${r[1]}).`);
    }
  }
  for (const r of delta.at || []) {
    if (!evSet.has(Number(r[0]))) {
      throw new Error(`INVALID_DELTA_ENDPOINT: Unmapped AT event endpoint (${r[0]}).`);
    }
  }
  for (const r of delta.touch || []) {
    if (!obsSet.has(Number(r[0]))) {
      throw new Error(`INVALID_DELTA_ENDPOINT: Unmapped TOUCHES obs endpoint (${r[0]}).`);
    }
  }
  return delta;
}

// Re-index a testcase delta (live simulation or offline imported probe) so its Obs.n and Event.n start cleanly
// at (nextObsN, nextEventN) with zero collisions against existing graph IDs.
export function reindexTestcaseDelta(delta, nextObsN, nextEventN) {
  if (!delta || typeof delta !== 'object') throw new Error('Invalid testcase delta');
  const obsRows = Array.isArray(delta.obs) ? delta.obs : [];
  const evRows = Array.isArray(delta.events) ? delta.events : [];
  const obsMap = new Map();
  const evMap = new Map();

  let curObs = Number(nextObsN) || 0;
  const newObs = obsRows.map(r => {
    const oldN = r[0];
    const mapped = curObs++;
    obsMap.set(oldN, mapped);
    const copy = [...r];
    copy[0] = mapped;
    return copy;
  });

  let curEv = Number(nextEventN) || 0;
  const newEv = evRows.map(r => {
    const oldN = r[0];
    const mapped = curEv++;
    evMap.set(oldN, mapped);
    const copy = [...r];
    copy[0] = mapped;
    if (obsMap.has(copy[1])) copy[1] = obsMap.get(copy[1]);
    return copy;
  });

  const newRoot = (delta.root || []).map(r => {
    if (!obsMap.has(r[0]) || !evMap.has(r[1])) {
      throw new Error(`INVALID_DELTA_ENDPOINT: Unmapped ROOT_EVENT endpoint (${r[0]} -> ${r[1]}).`);
    }
    return [obsMap.get(r[0]), evMap.get(r[1])];
  });

  const newCaused = (delta.caused || []).map(r => {
    if (!evMap.has(r[0]) || !evMap.has(r[1])) {
      throw new Error(`INVALID_DELTA_ENDPOINT: Unmapped CAUSED_BY endpoint (${r[0]} -> ${r[1]}).`);
    }
    const copy = [...r];
    copy[0] = evMap.get(copy[0]);
    copy[1] = evMap.get(copy[1]);
    return copy;
  });

  const newAt = (delta.at || []).map(r => {
    if (!evMap.has(r[0])) {
      throw new Error(`INVALID_DELTA_ENDPOINT: Unmapped AT event endpoint (${r[0]}).`);
    }
    return [evMap.get(r[0]), r[1]];
  });

  const newTouch = (delta.touch || []).map(r => {
    if (!obsMap.has(r[0])) {
      throw new Error(`INVALID_DELTA_ENDPOINT: Unmapped TOUCHES obs endpoint (${r[0]}).`);
    }
    const copy = [...r];
    copy[0] = obsMap.get(copy[0]);
    return copy;
  });

  return {
    ...delta,
    base_next_obs_n: Number(nextObsN) || 0,
    base_next_event_n: Number(nextEventN) || 0,
    obs: newObs,
    events: newEv,
    root: newRoot,
    caused: newCaused,
    at: newAt,
    touch: newTouch,
  };
}

function execParsed(exec, q, p) {
  const raw = exec(q, p);
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (parsed?.error) throw new Error(parsed.error);
  return parsed;
}

export function rollbackTestcaseFromGraph(db, rb) {
  if (!db || !rb) return;
  const exec = timedExec(db);
  if (rb.metaUpdated && rb.prevMeta) {
    execParsed(
      exec,
      'MATCH (m:CaseMeta) SET m.total_tests = $tt, m.total_obs = $to, m.fail_obs = $fo, m.pass_obs = $po, m.tests = $tests',
      {
        tt: rb.prevMeta.total_tests,
        to: rb.prevMeta.total_obs,
        fo: rb.prevMeta.fail_obs,
        po: rb.prevMeta.pass_obs,
        tests: rb.prevMeta.tests,
      }
    );
  }
  if (rb.passingUpdated && rb.prevPassReads?.length) {
    execParsed(
      exec,
      'UNWIND $rows AS r MATCH (l:Line {no: r[0]}) SET l.passing_reads = r[1]',
      { rows: rb.prevPassReads }
    );
  }
  if (rb.waveCreated && !rb.hadPreWave && rb.test) {
    execParsed(exec, 'MATCH (w:WaveSample {test: $test}) DETACH DELETE w', { test: rb.test });
  }
  if (rb.eventsCreated && rb.evIds?.length) {
    execParsed(exec, 'UNWIND $ids AS id MATCH (e:Event {n: id}) DETACH DELETE e', { ids: rb.evIds });
  }
  if (rb.obsCreated && rb.obsIds?.length) {
    execParsed(exec, 'UNWIND $ids AS id MATCH (o:Obs {n: id}) DETACH DELETE o', { ids: rb.obsIds });
  }
}

// Atomically append a simulated or imported testcase delta into the live Relate WASM graph.
// Pre-validates ID disjointness and endpoints, checks created counts on every statement, and performs
// complete compensating rollback if any statement fails (even after the first write has committed).
export function appendTestcaseToGraph(db, delta, log = () => {}, opts = {}) {
  const emit = typeof log === 'function' ? log : () => {};
  const onAfterStep = typeof opts?.onAfterStep === 'function' ? opts.onAfterStep : null;
  if (!delta || typeof delta !== 'object' || !delta.test) {
    throw new Error('Testcase delta is missing a test name.');
  }

  const exec = timedExec(db);
  const obsRows = Array.isArray(delta.obs) ? delta.obs : [];
  const evRows = Array.isArray(delta.events) ? delta.events : [];
  const rootRows = Array.isArray(delta.root) ? delta.root : [];
  const causedRows = Array.isArray(delta.caused) ? delta.caused : [];
  const atRows = Array.isArray(delta.at) ? delta.at : [];
  const touchRows = Array.isArray(delta.touch) ? delta.touch : [];
  const waveCols = delta.wave?.cols || [];
  const waveRows = Array.isArray(delta.wave?.rows) ? delta.wave.rows : [];
  const passIncs = Array.isArray(delta.passing_line_increments) ? delta.passing_line_increments : [];

  // 1. Pre-validate schema column names, internal uniqueness, and disjointness BEFORE mutating anything.
  const metaSchemaRes = execParsed(
    exec,
    'MATCH (m:CaseMeta) RETURN m.outputs AS outputs, m.watch AS watch LIMIT 1'
  );
  const metaSchema = metaSchemaRes.rows?.[0] || {};
  const allowedWaveSet = new Set(['test', 'edge', 'rel_edge', 'time_ns']);
  for (const col of opts?.allowedWaveCols || []) {
    if (typeof col === 'string' && SAFE_IDENT_RE.test(col)) allowedWaveSet.add(col);
  }
  for (const w of metaSchema.watch || []) {
    if (typeof w === 'string' && SAFE_IDENT_RE.test(w)) {
      allowedWaveSet.add(`pre_${w}`);
      allowedWaveSet.add(`post_${w}`);
    }
  }
  for (const o of metaSchema.outputs || []) {
    if (typeof o === 'string' && SAFE_IDENT_RE.test(o)) {
      allowedWaveSet.add(o);
      allowedWaveSet.add(`exp_${o}`);
    }
  }
  if (waveCols.length || waveRows.length) {
    validateIdentifierList(waveCols, {
      allowedSet: allowedWaveSet.size > 4 ? allowedWaveSet : null,
      context: 'delta.wave.cols',
    });
  }

  const obsIds = obsRows.map(r => r[0]);
  const evIds = evRows.map(r => r[0]);
  const obsSet = new Set(obsIds);
  const evSet = new Set(evIds);
  if (obsSet.size !== obsIds.length) throw new Error('Testcase delta contains duplicate Obs.n IDs.');
  if (evSet.size !== evIds.length) throw new Error('Testcase delta contains duplicate Event.n IDs.');

  const existingTest = execParsed(exec, 'MATCH (o:Obs {test: $test}) RETURN count(o) AS c', { test: delta.test });
  if ((existingTest.rows?.[0]?.c || 0) > 0) {
    throw new Error(`Test "${delta.test}" already exists in the active graph.`);
  }
  if (obsIds.length) {
    const clashObs = execParsed(exec, 'MATCH (o:Obs) WHERE o.n IN $ids RETURN o.n AS n LIMIT 1', { ids: obsIds });
    if (clashObs.rows?.length) {
      throw new Error(`Obs.n collision detected (${clashObs.rows[0].n}); aborting append.`);
    }
  }
  if (evIds.length) {
    const clashEv = execParsed(exec, 'MATCH (e:Event) WHERE e.n IN $ids RETURN e.n AS n LIMIT 1', { ids: evIds });
    if (clashEv.rows?.length) {
      throw new Error(`Event.n collision detected (${clashEv.rows[0].n}); aborting append.`);
    }
  }
  for (const [oN, eN] of rootRows) {
    if (!obsSet.has(oN) || !evSet.has(eN)) throw new Error(`Invalid ROOT_EVENT endpoint (${oN} -> ${eN}).`);
  }
  for (const r of causedRows) {
    if (!evSet.has(r[0]) || !evSet.has(r[1])) throw new Error(`Invalid CAUSED_BY endpoint (${r[0]} -> ${r[1]}).`);
  }
  const neededLines = new Set();
  for (const [eN, lNo] of atRows) {
    if (!evSet.has(eN)) throw new Error(`Invalid AT event endpoint (${eN}).`);
    neededLines.add(lNo);
  }
  for (const r of touchRows) {
    if (!obsSet.has(r[0])) throw new Error(`Invalid TOUCHES obs endpoint (${r[0]}).`);
    neededLines.add(r[1]);
  }
  for (const [lNo] of passIncs) neededLines.add(lNo);
  if (neededLines.size) {
    const lineList = [...neededLines];
    const lineCheck = execParsed(exec, 'MATCH (l:Line) WHERE l.no IN $nos RETURN count(l) AS c', { nos: lineList });
    if ((lineCheck.rows?.[0]?.c || 0) !== lineList.length) {
      throw new Error('Testcase delta references source line numbers missing from this store.');
    }
  }

  // 2. Capture exact pre-write snapshots for deterministic compensating rollback.
  const metaSnapRes = execParsed(
    exec,
    'MATCH (m:CaseMeta) RETURN m.total_tests AS total_tests, m.total_obs AS total_obs, m.fail_obs AS fail_obs, m.pass_obs AS pass_obs, m.tests AS tests'
  );
  const prevMeta = metaSnapRes.rows?.[0] || null;
  const prevPassReads = [];
  if (passIncs.length) {
    const pr = execParsed(
      exec,
      'MATCH (l:Line) WHERE l.no IN $nos RETURN l.no AS no, coalesce(l.passing_reads, 0) AS pr',
      { nos: passIncs.map(r => r[0]) }
    );
    for (const row of pr.rows || []) prevPassReads.push([row.no, row.pr]);
  }
  const prevWaveRes = execParsed(exec, 'MATCH (w:WaveSample {test: $test}) RETURN count(w) AS c', { test: delta.test });
  const hadPreWave = (prevWaveRes.rows?.[0]?.c || 0) > 0;

  const obsNames = ['n', 'id', 'test', 'subcase', 'out', 'diff_mask', 'start_edge', 'end_edge', 'rel_edge',
                    'time_ns', 'expected', 'actual', 'fail'];
  const evNames = (evRows[0]?.length >= 14)
    ? ['n', 'obs', 'kind', 'signal', 'edge', 'time_ns', 'rel_edge', 'value', 'pre_value',
       'expected_value', 'step', 'bit_mask', 'ref_value', 'delta', 'uncertainty', 'input_ports'].slice(0, evRows[0].length)
    : ['n', 'obs', 'kind', 'signal', 'edge', 'time_ns', 'rel_edge', 'value', 'pre_value',
       'expected_value', 'step'];

  const state = {
    obsCreated: false,
    eventsCreated: false,
    waveCreated: false,
    passingUpdated: false,
    metaUpdated: false,
  };
  const stagedLogs = [];

  try {
    if (obsRows.length) {
      const m = exec.mark();
      const q = `UNWIND $rows AS r CREATE (:Obs ${propMap(obsNames)})`;
      const res = execParsed(exec, q, { rows: obsRows });
      state.obsCreated = true;
      if ((res.stats?.nodes_created ?? obsRows.length) !== obsRows.length) {
        throw new Error(`Expected ${obsRows.length} Obs nodes created, got ${res.stats?.nodes_created}.`);
      }
      stagedLogs.push([`Append generated testcase Obs (${delta.test})`, q, exec.mark() - m, obsRows.length]);
      if (onAfterStep) onAfterStep('obs');
    }
    if (evRows.length) {
      const m = exec.mark();
      const q = `UNWIND $rows AS r CREATE (:Event ${propMap(evNames)})`;
      const res = execParsed(exec, q, { rows: evRows });
      state.eventsCreated = true;
      if ((res.stats?.nodes_created ?? evRows.length) !== evRows.length) {
        throw new Error(`Expected ${evRows.length} Event nodes created, got ${res.stats?.nodes_created}.`);
      }
      stagedLogs.push([`Append generated testcase Events (${delta.test})`, q, exec.mark() - m, evRows.length]);
      if (onAfterStep) onAfterStep('events');
    }
    if (rootRows.length) {
      const m = exec.mark();
      const q = `UNWIND $rows AS r MATCH (a:Obs {n: r[0]}), (b:Event {n: r[1]}) CREATE (a)-[:ROOT_EVENT]->(b)`;
      const res = execParsed(exec, q, { rows: rootRows });
      if ((res.stats?.relationships_created ?? rootRows.length) !== rootRows.length) {
        throw new Error(`Expected ${rootRows.length} ROOT_EVENT edges created, got ${res.stats?.relationships_created}.`);
      }
      stagedLogs.push([`Link generated ROOT_EVENT (${delta.test})`, q, exec.mark() - m, rootRows.length]);
      if (onAfterStep) onAfterStep('root');
    }
    if (causedRows.length) {
      const m = exec.mark();
      const q = (causedRows[0]?.length >= 7)
        ? `UNWIND $rows AS r MATCH (a:Event {n: r[0]}), (b:Event {n: r[1]}) CREATE (a)-[:CAUSED_BY {hop: r[2], via_kind: r[3], via_line: r[4], is_primary: r[5], edge_uid: r[6]}]->(b)`
        : `UNWIND $rows AS r MATCH (a:Event {n: r[0]}), (b:Event {n: r[1]}) CREATE (a)-[:CAUSED_BY {hop: r[2], via_kind: r[3], via_line: r[4]}]->(b)`;
      const res = execParsed(exec, q, { rows: causedRows });
      if ((res.stats?.relationships_created ?? causedRows.length) !== causedRows.length) {
        throw new Error(`Expected ${causedRows.length} CAUSED_BY edges created, got ${res.stats?.relationships_created}.`);
      }
      stagedLogs.push([`Link generated CAUSED_BY (${delta.test})`, q, exec.mark() - m, causedRows.length]);
      if (onAfterStep) onAfterStep('caused');
    }
    if (atRows.length) {
      const m = exec.mark();
      const q = `UNWIND $rows AS r MATCH (e:Event {n: r[0]}), (l:Line {no: r[1]}) CREATE (e)-[:AT]->(l)`;
      const res = execParsed(exec, q, { rows: atRows });
      if ((res.stats?.relationships_created ?? atRows.length) !== atRows.length) {
        throw new Error(`Expected ${atRows.length} AT edges created, got ${res.stats?.relationships_created}.`);
      }
      stagedLogs.push([`Link generated AT (${delta.test})`, q, exec.mark() - m, atRows.length]);
      if (onAfterStep) onAfterStep('at');
    }
    if (touchRows.length) {
      const m = exec.mark();
      const q = `UNWIND $rows AS r MATCH (o:Obs {n: r[0]}), (l:Line {no: r[1]}) CREATE (o)-[:TOUCHES {first_edge: r[2], hop: r[3], role: r[4], sig: r[5], post_val: r[6]}]->(l)`;
      const res = execParsed(exec, q, { rows: touchRows });
      if ((res.stats?.relationships_created ?? touchRows.length) !== touchRows.length) {
        throw new Error(`Expected ${touchRows.length} TOUCHES edges created, got ${res.stats?.relationships_created}.`);
      }
      stagedLogs.push([`Link generated TOUCHES (${delta.test})`, q, exec.mark() - m, touchRows.length]);
      if (onAfterStep) onAfterStep('touch');
    }
    if (waveRows.length && waveCols.length) {
      const m = exec.mark();
      const q = `UNWIND $rows AS r CREATE (:WaveSample ${propMap(waveCols, { allowedSet: allowedWaveSet.size > 4 ? allowedWaveSet : null, context: 'delta.wave.cols' })})`;
      const res = execParsed(exec, q, { rows: waveRows });
      state.waveCreated = true;
      if ((res.stats?.nodes_created ?? waveRows.length) !== waveRows.length) {
        throw new Error(`Expected ${waveRows.length} WaveSample nodes created, got ${res.stats?.nodes_created}.`);
      }
      stagedLogs.push([`Append generated WaveSample (${delta.test})`, q, exec.mark() - m, waveRows.length]);
      if (onAfterStep) onAfterStep('wave');
    }
    if (passIncs.length) {
      const m = exec.mark();
      const q = `UNWIND $rows AS r MATCH (l:Line {no: r[0]}) SET l.passing_reads = coalesce(l.passing_reads, 0) + r[1]`;
      execParsed(exec, q, { rows: passIncs });
      state.passingUpdated = true;
      stagedLogs.push([`Update passing read counts (${delta.test})`, q, exec.mark() - m, passIncs.length]);
      if (onAfterStep) onAfterStep('passing_reads');
    }
    {
      const m = exec.mark();
      const failCount = delta.fail_count ?? obsRows.filter(r => !!r[12]).length;
      const passCount = delta.pass_count ?? (obsRows.length - failCount);
      const nextTests = Array.isArray(prevMeta?.tests)
        ? (prevMeta.tests.includes(delta.test) ? prevMeta.tests : [...prevMeta.tests, delta.test])
        : [delta.test];
      const metaQ = `MATCH (m:CaseMeta) SET m.total_tests = m.total_tests + 1, m.total_obs = m.total_obs + $tot, m.fail_obs = m.fail_obs + $f, m.pass_obs = m.pass_obs + $p, m.tests = $tests`;
      execParsed(exec, metaQ, { tot: obsRows.length, f: failCount, p: passCount, tests: nextTests });
      state.metaUpdated = true;
      stagedLogs.push([`Update CaseMeta counters (${delta.test})`, metaQ, exec.mark() - m, 1]);
      if (onAfterStep) onAfterStep('meta');
    }
  } catch (err) {
    // Full compensating rollback so the graph returns to bit-for-bit identical counts & properties.
    try {
      rollbackTestcaseFromGraph(db, {
        ...state,
        test: delta.test,
        obsIds,
        evIds,
        prevMeta,
        prevPassReads,
        hadPreWave,
      });
    } catch (rollbackErr) {
      throw new Error(`${err?.message || err} (rollback warning: ${rollbackErr?.message || rollbackErr})`);
    }
    throw err;
  }

  for (const args of stagedLogs) emit(...args);
  return {
    rollbackInfo: {
      ...state,
      test: delta.test,
      obsIds,
      evIds,
      prevMeta,
      prevPassReads,
      hadPreWave,
    },
  };
}

// Mirror ONLY workflow labels (Revision, Bug, Verdict, Counterfactual, Fix, Run) and their workflow edges
// from the server copy-on-write workspace into browser Relate WASM (E3.1, E3.2, E3.3, E4.1).
// NEVER touches evidence labels (Obs, Event, Line, WaveSample, CaseMeta) or evidence relationships!
export function syncWorkflowNodesToWasm(db, wsState) {
  if (!db || !wsState) return;
  const exec = timedExec(db);
  for (const lbl of ['Run', 'Fix', 'Counterfactual', 'Verdict', 'Bug', 'Revision']) {
    execParsed(exec, `MATCH (n:${lbl}) DETACH DELETE n`);
  }

  const revisions = Array.isArray(wsState.revisions) && wsState.revisions.length
    ? wsState.revisions
    : (wsState.default_revision ? [{
        id: wsState.default_revision.id,
        case_id: wsState.default_revision.case_id || wsState.case_id || '',
        rtl_sha: wsState.default_revision.rtl_sha || '',
        rtl_path: wsState.default_revision.rtl_path || '',
        label: wsState.default_revision.label || '',
        created_at: wsState.default_revision.created_at || '',
      }] : []);

  if (revisions.length) {
    execParsed(exec, `
      UNWIND $rows AS r
      CREATE (:Revision {
        id: r.id, case_id: r.case_id, rtl_sha: r.rtl_sha,
        rtl_path: r.rtl_path, label: r.label, created_at: r.created_at
      })
    `, {
      rows: revisions.map(r => ({
        id: String(r.id || ''),
        case_id: String(r.case_id || wsState.case_id || ''),
        rtl_sha: String(r.rtl_sha || ''),
        rtl_path: String(r.rtl_path || ''),
        label: String(r.label || ''),
        created_at: String(r.created_at || ''),
      })),
    });
  }

  const bugs = Array.isArray(wsState.bugs) ? wsState.bugs : [];
  if (bugs.length) {
    execParsed(exec, `
      UNWIND $rows AS r
      CREATE (:Bug {
        id: r.id, title: r.title, status: r.status,
        actor: r.actor, role: r.role, owner_role: r.owner_role,
        cluster_id: r.cluster_id, cluster_label: r.cluster_label,
        disposition: r.disposition, question: r.question, hypothesis: r.hypothesis,
        oracle: r.oracle, sample_phase: r.sample_phase, replay_command: r.replay_command,
        created_at: r.created_at
      })
    `, {
      rows: bugs.map(b => ({
        id: String(b.id || ''),
        title: String(b.title || ''),
        status: String(b.status || 'filed'),
        actor: String(b.actor || ''),
        role: String(b.role || ''),
        owner_role: String(b.owner_role || 'RTL'),
        cluster_id: String(b.cluster_id || ''),
        cluster_label: String(b.cluster_label || b.cluster_id || ''),
        disposition: String(b.disposition || 'needs_rtl_review'),
        question: String(b.question || ''),
        hypothesis: String(b.hypothesis || ''),
        oracle: String(b.oracle || wsState.default_revision?.oracle || ''),
        sample_phase: String(b.sample_phase || wsState.default_revision?.sample_phase || ''),
        replay_command: String(b.replay_command || wsState.default_revision?.replay_command || ''),
        created_at: String(b.created_at || ''),
      })),
    });
    const revLinks = bugs.filter(b => b.revision_id).map(b => ({ bid: String(b.id), rid: String(b.revision_id) }));
    if (revLinks.length) {
      execParsed(exec, `
        UNWIND $rows AS r
        MATCH (b:Bug {id: r.bid}), (rev:Revision {id: r.rid})
        CREATE (b)-[:ON_REVISION]->(rev)
      `, { rows: revLinks });
    }
    const obsLinks = [];
    const evLinks = [];
    for (const b of bugs) {
      for (const oid of b.obs_ids || []) {
        if (oid) obsLinks.push({ bid: String(b.id), oid: String(oid) });
      }
      for (const en of b.event_ns || []) {
        if (en != null) evLinks.push({ bid: String(b.id), en: Number(en) });
      }
    }
    if (obsLinks.length) {
      execParsed(exec, `
        UNWIND $rows AS r
        MATCH (b:Bug {id: r.bid}), (o:Obs {id: r.oid})
        CREATE (b)-[:EVIDENCED_BY]->(o)
      `, { rows: obsLinks });
    }
    if (evLinks.length) {
      execParsed(exec, `
        UNWIND $rows AS r
        MATCH (b:Bug {id: r.bid}), (e:Event {n: r.en})
        CREATE (b)-[:CITES_EVENT]->(e)
      `, { rows: evLinks });
    }
  }

  const cfs = Array.isArray(wsState.counterfactuals) ? wsState.counterfactuals : [];
  if (cfs.length) {
    execParsed(exec, `
      UNWIND $rows AS r
      CREATE (:Counterfactual {
        id: r.id, signal: r.signal, edge: r.edge, line: r.line, time_ns: r.time_ns,
        injected_value: r.injected_value, target_obs_id: r.target_obs_id,
        target_recovered: r.target_recovered, remaining_mismatches: r.remaining_mismatches,
        control_kind: r.control_kind, control_recovered: r.control_recovered,
        status: r.status, summary: r.summary, created_at: r.created_at
      })
    `, {
      rows: cfs.map(c => ({
        id: String(c.id || ''),
        signal: String(c.signal || ''),
        edge: Number(c.edge || 0),
        line: Number(c.line ?? -1),
        time_ns: Number(c.time_ns || 0),
        injected_value: String(c.injected_value || ''),
        target_obs_id: String(c.target_obs_id || ''),
        target_recovered: Boolean(c.target_recovered),
        remaining_mismatches: Number(c.remaining_mismatches || 0),
        control_kind: String(c.control_kind || ''),
        control_recovered: Boolean(c.control_recovered),
        status: String(c.status || 'recorded'),
        summary: String(c.summary || ''),
        created_at: String(c.created_at || ''),
      })),
    });
    const evLinks = cfs.filter(c => c.event_n != null).map(c => ({ cid: String(c.id), en: Number(c.event_n) }));
    if (evLinks.length) {
      execParsed(exec, `
        UNWIND $rows AS r
        MATCH (cf:Counterfactual {id: r.cid}), (e:Event {n: r.en})
        CREATE (cf)-[:TESTS]->(e)
      `, { rows: evLinks });
    }
    const bugLinks = cfs.filter(c => c.bug_id).map(c => ({ cid: String(c.id), bid: String(c.bug_id) }));
    if (bugLinks.length) {
      execParsed(exec, `
        UNWIND $rows AS r
        MATCH (cf:Counterfactual {id: r.cid}), (b:Bug {id: r.bid})
        CREATE (cf)-[:FOR_BUG]->(b)
      `, { rows: bugLinks });
    }
  }

  const verdicts = Array.isArray(wsState.verdicts) ? wsState.verdicts : [];
  if (verdicts.length) {
    execParsed(exec, `
      UNWIND $rows AS r
      CREATE (:Verdict {
        id: r.id, kind: r.kind, actor: r.actor, role: r.role,
        summary: r.summary, created_at: r.created_at
      })
    `, {
      rows: verdicts.map(v => ({
        id: String(v.id || ''),
        kind: String(v.kind || ''),
        actor: String(v.actor || ''),
        role: String(v.role || ''),
        summary: String(v.summary || ''),
        created_at: String(v.created_at || ''),
      })),
    });
    const onLinks = verdicts.filter(v => v.bug_id).map(v => ({ vid: String(v.id), bid: String(v.bug_id) }));
    if (onLinks.length) {
      execParsed(exec, `
        UNWIND $rows AS r
        MATCH (v:Verdict {id: r.vid}), (b:Bug {id: r.bid})
        CREATE (v)-[:ON]->(b)
      `, { rows: onLinks });
    }
    const supLinks = verdicts.filter(v => v.counterfactual_id).map(v => ({ vid: String(v.id), cid: String(v.counterfactual_id) }));
    if (supLinks.length) {
      execParsed(exec, `
        UNWIND $rows AS r
        MATCH (v:Verdict {id: r.vid}), (cf:Counterfactual {id: r.cid})
        CREATE (v)-[:SUPPORTED_BY]->(cf)
      `, { rows: supLinks });
    }
  }

  const fixes = Array.isArray(wsState.fixes) ? wsState.fixes : [];
  if (fixes.length) {
    execParsed(exec, `
      UNWIND $rows AS r
      CREATE (:Fix {
        id: r.id, summary: r.summary, patch_diff: r.patch_diff,
        rtl_sha: r.rtl_sha, actor: r.actor, role: r.role, created_at: r.created_at
      })
    `, {
      rows: fixes.map(fx => ({
        id: String(fx.id || ''),
        summary: String(fx.summary || ''),
        patch_diff: String(fx.patch_diff || ''),
        rtl_sha: String(fx.rtl_sha || ''),
        actor: String(fx.actor || ''),
        role: String(fx.role || ''),
        created_at: String(fx.created_at || ''),
      })),
    });
    const closeLinks = fixes.filter(fx => fx.bug_id).map(fx => ({ fid: String(fx.id), bid: String(fx.bug_id) }));
    if (closeLinks.length) {
      execParsed(exec, `
        UNWIND $rows AS r
        MATCH (fx:Fix {id: r.fid}), (b:Bug {id: r.bid})
        CREATE (fx)-[:CLOSES]->(b)
      `, { rows: closeLinks });
    }
  }

  const runs = Array.isArray(wsState.runs) && wsState.runs.length
    ? wsState.runs
    : (wsState.default_archived_run ? [wsState.default_archived_run] : []);
  if (runs.length) {
    execParsed(exec, `
      UNWIND $rows AS r
      CREATE (:Run {
        id: r.id, kind: r.kind, test: r.test,
        total_obs: r.total_obs, fail_obs: r.fail_obs, pass_obs: r.pass_obs, passed: r.passed,
        asm_sha256: r.asm_sha256, rtl_sha: r.rtl_sha,
        actor: r.actor, role: r.role, created_at: r.created_at
      })
    `, {
      rows: runs.map(rn => ({
        id: String(rn.id || ''),
        kind: String(rn.kind || 'regression'),
        test: String(rn.test || ''),
        total_obs: Number(rn.total_obs || 0),
        fail_obs: Number(rn.fail_obs || 0),
        pass_obs: Number(rn.pass_obs || 0),
        passed: Boolean(rn.passed),
        asm_sha256: String(rn.asm_sha256 || ''),
        rtl_sha: String(rn.rtl_sha || ''),
        actor: String(rn.actor || ''),
        role: String(rn.role || ''),
        created_at: String(rn.created_at || ''),
      })),
    });
    const revLinks = runs.filter(rn => rn.revision_id).map(rn => ({ rid: String(rn.id), rev: String(rn.revision_id) }));
    if (revLinks.length) {
      execParsed(exec, `
        UNWIND $rows AS r
        MATCH (run:Run {id: r.rid}), (rev:Revision {id: r.rev})
        CREATE (run)-[:ON_REVISION]->(rev)
      `, { rows: revLinks });
    }
    const fxLinks = runs.filter(rn => rn.fix_id).map(rn => ({ rid: String(rn.id), fid: String(rn.fix_id) }));
    if (fxLinks.length) {
      execParsed(exec, `
        UNWIND $rows AS r
        MATCH (run:Run {id: r.rid}), (fx:Fix {id: r.fid})
        CREATE (run)-[:REVERIFIES]->(fx)
      `, { rows: fxLinks });
    }
    const bgLinks = runs.filter(rn => rn.bug_id).map(rn => ({ rid: String(rn.id), bid: String(rn.bug_id) }));
    if (bgLinks.length) {
      execParsed(exec, `
        UNWIND $rows AS r
        MATCH (run:Run {id: r.rid}), (b:Bug {id: r.bid})
        CREATE (run)-[:GENERATED_BY]->(b)
      `, { rows: bgLinks });
    }
  }
}

// Relationship endpoints are looked up by position in ordered node lists (Obs.n and Event.n run 0..N-1,
// Line.no runs 1..N), several times faster than an index lookup per row.
// Endpoints are looked up through the obs_n / ev_n / line_no indexes created above. The old form collected every
// Event and Line into lists once per batch and carried the Event list through each Line row, which cost about
// 4.5 s per 4000-row batch on m06 (about 30 s of the load). Same rows, same order, same relationships.
const OBS_N = 'Obs {n: r[0]}';
const EVENT_N = 'Event {n: r[0]}';
const EVENT_N_B = 'Event {n: r[1]}';
const LINE_NO = 'Line {no: r[1]}';
const TOUCH_PROPS = ['first_edge', 'hop', 'role', 'sig', 'post_val'];

async function relate(exec, log, type, rows, matchA, matchB, names, onStep, label, noYield = false) {
  const props = names.length ? ' {' + names.map((n, i) => `${n}: r[${i + 2}]`).join(', ') + '}' : '';
  const q = `UNWIND $rows AS r MATCH (a:${matchA}), (b:${matchB})\nCREATE (a)-[:${type}${props}]->(b)`;
  const m = exec.mark();
  for (const part of batches(rows)) {
    const out = JSON.parse(exec(q, { rows: part }));
    // A MATCH that finds no endpoint drops the row silently; fail loudly instead, as the list form did.
    if (out?.error || out?.stats?.relationships_created !== part.length) {
      throw new Error(`${type}: ${out?.error || `created ${out?.stats?.relationships_created} of ${part.length} relationships`}`);
    }
    if (!noYield) await tick();
  }
  log(`Create ${label || `${type} relationships`}`, q, exec.mark() - m, rows.length);
  onStep(rows.length, label || `${type} relationships`);
}

// ---------------------------------------------------------------- queries (all Cypher the UI runs)
const eventPathColumns = `OPTIONAL MATCH (e)-[:AT]->(l:Line)
    WITH e, l, p, nodes(p)[-2] AS a, relationships(p)[-1] AS c
    RETURN e.n AS event, e.signal AS signal, e.edge AS edge, e.kind AS event_kind,
           e.pre_value AS pre, e.value AS value, e.expected_value AS expected,
           e.ref_value AS ref_value, e.delta AS delta, e.bit_mask AS bit_mask,
           l.no AS line, length(p) AS depth, a.n AS effect,
           coalesce(c.edge_uid, toString(id(c))) AS rid, c.via_kind AS kind, c.via_line AS guard,
           coalesce(c.is_primary, true) AS is_primary
    ORDER BY depth, effect, event, rid`;

export const Q = {
  divergenceOrigin: `MATCH (:Obs {n: $n})-[:ROOT_EVENT]->(r:Event) MATCH p = ANY SHORTEST (r)-[:CAUSED_BY]->*(e:Event {delta: 'different'}) WHERE EXISTS { (e)-[:CAUSED_BY]->(:Event) } AND NOT EXISTS { MATCH (e)-[:CAUSED_BY]->(x:Event) WHERE x.delta <> 'same' } MATCH (e)-[:AT]->(l:Line) RETURN e.signal AS signal, e.edge AS edge, l.no AS line, e.value AS value, e.ref_value AS golden, COUNT { (e)-[:CAUSED_BY]->() } AS inputs, length(p) AS hops, e.n AS n ORDER BY hops, edge DESC`,
  recordedDifferences: `MATCH (:Obs {n: $n})-[:ROOT_EVENT]->(r:Event)
MATCH p = ANY SHORTEST (r)-[:CAUSED_BY]->*(e:Event {delta: 'different'})
OPTIONAL MATCH (e)-[:AT]->(l:Line)
RETURN e.signal AS signal, e.edge AS edge, l.no AS line,
       COUNT { (e)-[:CAUSED_BY]->(:Event) } AS inputs,
       COUNT { (e)-[:CAUSED_BY]->(:Event {delta: 'same'}) } AS matching_inputs,
       COUNT { (e)-[:CAUSED_BY]->(:Event {delta: 'different'}) } AS differing_inputs,
       e.value AS actual, e.ref_value AS reference, length(p) AS hops, e.n AS event, e.kind AS kind
ORDER BY hops, event`,

  compareRecordedWrites: `MATCH (selected:Obs {n: $n, fail: true})-[:ROOT_EVENT]->(r:Event)
MATCH p = ANY SHORTEST (r)-[:CAUSED_BY]->*(leaf:Event {kind: 'assign', delta: 'different'})
WHERE leaf.obs = selected.n
MATCH (leaf)-[:AT]->(l:Line)
WITH selected, leaf, l, COUNT { (leaf)-[:CAUSED_BY]->(:Event) } AS inputs
WHERE inputs = 0
MATCH (l)<-[:AT]-(peer:Event {kind: 'assign', delta: 'different'})
WHERE peer.obs <> leaf.obs AND peer.signal = leaf.signal
  AND peer.edge = leaf.edge AND peer.time_ns = leaf.time_ns AND peer.bit_mask = leaf.bit_mask
  AND peer.value = leaf.value AND peer.ref_value = leaf.ref_value AND peer.pre_value = leaf.pre_value
MATCH (other:Obs {n: peer.obs, fail: true})
WHERE other.test = selected.test AND other.subcase = selected.subcase
WITH other, leaf, l, peer, inputs, COUNT { (peer)-[:CAUSED_BY]->(:Event) } AS peer_inputs
WHERE peer_inputs > 0
RETURN DISTINCT other.id AS other_check, leaf.signal AS signal, leaf.edge AS edge, l.no AS line,
       inputs, peer_inputs, leaf.n AS selected_event, peer.n AS other_event
ORDER BY peer_inputs DESC, other_check, selected_event, other_event, line`,

  graphPinGroups: `MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(r:Event)
    RETURN o.test AS test, o.out AS pin, count(DISTINCT o.n) AS fails,
           min(o.n) AS first_obs, min(o.start_edge) AS first_edge, min(r.n) AS sample_root
    ORDER BY first_edge ASC, test ASC, pin ASC`,

  // A signal can reach a check through several branches. Count the distinct checks at
  // the signal itself, so the inspector never has to add overlapping edge weights.
  graphSignals: `MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY*0..]->(e:Event)
    RETURN e.signal AS signal, count(DISTINCT o.n) AS fails, count(DISTINCT o.test) AS tests,
           collect(DISTINCT o.test) AS test_list, min(o.n) AS sample_obs, min(e.n) AS sample_event
    ORDER BY fails DESC, tests DESC, signal ASC`,

  graphSignalSources: `MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY*0..]->(e:Event {signal: $signal})-[:AT]->(l:Line)
    RETURN e.signal AS signal, l.no AS line, count(DISTINCT o.n) AS fails,
           count(DISTINCT o.test) AS tests, collect(DISTINCT o.test) AS test_list,
           coalesce(l.passing_reads, 0) AS pass_reads, min(e.step) AS min_step,
           min(o.n) AS sample_obs, min(e.n) AS sample_event
    ORDER BY fails DESC, min_step ASC, line ASC`,

  graphRootFlows: `MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(a:Event)-[c:CAUSED_BY]->(b:Event)
    WHERE a.signal <> b.signal AND coalesce(c.is_primary, true)
    WITH a.signal AS dst_signal, b.signal AS src_signal, c.via_kind AS kind,
         count(DISTINCT o.n) AS fails, count(DISTINCT o.test) AS tests,
         count(DISTINCT CASE WHEN b.delta = 'different' THEN o.n ELSE NULL END) AS diff_fails,
         collect(DISTINCT o.test) AS test_list,
         min(o.n) AS sample_obs, min(b.n) AS sample_event, 0 AS min_step
    RETURN dst_signal, src_signal, kind, fails, tests, diff_fails, test_list, sample_obs, sample_event, min_step
    ORDER BY diff_fails DESC, fails DESC, tests DESC, kind DESC, dst_signal ASC, src_signal ASC
    LIMIT 24`,

  graphSignalFlows: `MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY*0..]->(a:Event)-[c:CAUSED_BY]->(b:Event)
    WHERE a.signal <> b.signal AND coalesce(c.is_primary, true)
    WITH a.signal AS dst_signal, b.signal AS src_signal, c.via_kind AS kind,
         count(DISTINCT o.n) AS fails, count(DISTINCT o.test) AS tests,
         count(DISTINCT CASE WHEN a.delta = 'different' OR b.delta = 'different' THEN o.n ELSE NULL END) AS diff_fails,
         collect(DISTINCT o.test) AS test_list,
         min(o.n) AS sample_obs, min(b.n) AS sample_event,
         min(a.step) AS min_step
    RETURN dst_signal, src_signal, kind, fails, tests, diff_fails, test_list, sample_obs, sample_event, min_step
    ORDER BY diff_fails DESC, fails DESC, tests DESC, min_step ASC, kind DESC, dst_signal ASC, src_signal ASC
    LIMIT 48`,

  graphConvergentLines: `MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY*0..]->(e:Event)-[:AT]->(l:Line)
    WITH e.signal AS signal, l.no AS line, l.text AS code,
         coalesce(l.passing_reads, 0) AS pass_reads,
         min(e.step) AS min_step,
         count(DISTINCT o.n) AS fails, count(DISTINCT o.test) AS tests,
         collect(DISTINCT o.test) AS test_list,
         min(o.n) AS sample_obs, min(e.n) AS sample_event
    RETURN signal, line, code, pass_reads, min_step, fails, tests, test_list, sample_obs, sample_event
    ORDER BY fails DESC, tests DESC, min_step ASC, pass_reads ASC, line ASC
    LIMIT 24`,

  schemaCounts: `MATCH (o:Obs) RETURN 'Obs' AS kind, count(o) AS total
    UNION ALL MATCH ()-[r:ROOT_EVENT]->() RETURN 'ROOT_EVENT' AS kind, count(r) AS total
    UNION ALL MATCH (e:Event) RETURN 'Event' AS kind, count(e) AS total
    UNION ALL MATCH ()-[c:CAUSED_BY]->() RETURN 'CAUSED_BY' AS kind, count(c) AS total
    UNION ALL MATCH ()-[a:AT]->() RETURN 'AT' AS kind, count(a) AS total
    UNION ALL MATCH (l:Line) RETURN 'Line' AS kind, count(l) AS total`,

  causalCone: `MATCH (o:Obs {n: $n, fail: true})-[:ROOT_EVENT]->(root:Event)
    MATCH p=(root)-[:CAUSED_BY*0..2]->(e:Event)
    ${eventPathColumns} LIMIT 129`,

  graphFocusPath: `MATCH (o:Obs {n: $n, fail: true})-[:ROOT_EVENT]->(root:Event)
    MATCH p=(root)-[:CAUSED_BY*0..]->(e:Event)
    WHERE e.n IN $path
    ${eventPathColumns}`,

  causalTraversal: `MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(r:Event)-[c:CAUSED_BY]->(k:Event)-[:AT]->(l:Line)
RETURN o.test AS test, o.out AS pin, r.edge AS fail_edge, c.via_kind AS kind, k.signal AS driver, l.no AS line, trim(l.text) AS code
ORDER BY fail_edge ASC LIMIT 12`,

  caseMeta: `MATCH (m:CaseMeta) RETURN m.id AS id, m.design AS design, m.top AS top,
    m.tests AS tests, m.outputs AS outputs, m.total_tests AS total_tests,
    m.total_obs AS total_obs, m.fail_obs AS fail_obs, m.pass_obs AS pass_obs`,

  source: `MATCH (l:Line) RETURN l.no AS no, l.text AS text, l.is_default AS is_default,
    l.block_start AS block_start, l.block_end AS block_end, l.passing_reads AS passing_reads ORDER BY no`,

  // Per-testcase pass/fail overview across ALL tests (passing + failing)
  testcaseSummary: `MATCH (o:Obs)
    WITH o ORDER BY o.start_edge ASC, o.n ASC
    WITH o.test AS test,
         count(o) AS total_obs,
         sum(CASE WHEN o.fail THEN 0 ELSE 1 END) AS pass_obs,
         sum(CASE WHEN o.fail THEN 1 ELSE 0 END) AS fail_obs,
         collect(CASE WHEN o.fail THEN {n: o.n, out: o.out, edge: o.start_edge, actual: o.actual, expected: o.expected} ELSE NULL END) AS fail_list
    WITH test, total_obs, pass_obs, fail_obs, [x IN fail_list WHERE x IS NOT NULL][0] AS first_fail
    RETURN test, total_obs, pass_obs, fail_obs,
           first_fail.n AS first_obs_n, first_fail.out AS first_out,
           first_fail.edge AS first_edge, first_fail.actual AS first_actual, first_fail.expected AS first_expected
    ORDER BY test ASC`,

  failures: `MATCH (o:Obs {fail: true})
    OPTIONAL MATCH (o)-[:ROOT_EVENT]->(r:Event)-[:CAUSED_BY]->(e:Event)
    WITH o, count(e) AS direct_causes
    RETURN o.n AS n, o.id AS id, o.test AS test, o.subcase AS subcase, o.out AS out, o.diff_mask AS diff_mask,
      o.start_edge AS edge, o.end_edge AS end_edge, o.rel_edge AS rel_edge, o.time_ns AS time_ns,
      o.expected AS expected, o.actual AS actual, direct_causes
    ORDER BY edge ASC, id ASC`,

  // exact Ochiai order: ef^2/(ef+ep) is monotone in Ochiai for a fixed F (no rounding in the sort key)
  suspects: `MATCH (m:CaseMeta)
    MATCH (o:Obs {fail: true})-[t:TOUCHES]->(l:Line)
    WITH m.fail_obs AS F, l, count(o) AS ef, min(t.first_edge) AS first_fail_edge
    OPTIONAL MATCH (p:Obs {fail: false})-[:TOUCHES]->(l)
    WITH F, l, ef, first_fail_edge, count(p) AS ep_edges
    WITH F, l, ef, first_fail_edge, coalesce(l.passing_reads, ep_edges) AS ep
    RETURN l.no AS line, l.text AS code, l.is_default AS is_default, ef, ep, F, first_fail_edge,
      (toFloat(ef) * toFloat(ef)) / toFloat(ef + ep) AS key,
      toFloat(ef) / sqrt(toFloat(F) * toFloat(ef + ep)) AS ochiai
    ORDER BY key DESC, ef DESC, first_fail_edge ASC, line ASC`,

  // the source lines on every failing observation's cause trail, one row per failure
  failLines: `MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY]->*(e:Event)-[:AT]->(l:Line)
    RETURN o.n AS n, collect(DISTINCT l.no) AS lines`,

  // the causal DAG of one failing observation projected to primary parent per event (multi-parent edges live in causalCone & divergentWitness)
  chain: `MATCH (o:Obs {n: $n})-[:ROOT_EVENT]->(root:Event)
    MATCH (root)-[:CAUSED_BY]->*(e:Event)
    WITH DISTINCT e
    OPTIONAL MATCH (p:Event)-[c:CAUSED_BY]->(e) WHERE coalesce(c.is_primary, true)
    OPTIONAL MATCH (e)-[:AT]->(l:Line)
    RETURN e.n AS n, e.kind AS kind, e.signal AS signal, e.edge AS edge, e.time_ns AS time_ns,
      e.rel_edge AS rel_edge, e.value AS value, e.pre_value AS pre_value, e.expected_value AS expected_value,
      e.ref_value AS ref_value, e.delta AS delta, e.bit_mask AS bit_mask,
      e.uncertainty AS uncertainty, e.input_ports AS input_ports,
      e.step AS step, p.n AS parent, c.hop AS hop, c.via_kind AS via_kind, c.via_line AS via_line,
      CASE WHEN c IS NULL THEN null ELSE coalesce(c.edge_uid, toString(id(c))) END AS edge_uid,
      l.no AS line, l.text AS code
    ORDER BY step ASC, edge DESC`,

  // Built-in Relate WASM guided queries (mirroring agent/tools.py so zero-key mode runs real Cypher)
  rootEvent: `MATCH (o:Obs {n: $n})-[:ROOT_EVENT]->(r:Event) RETURN r.n AS root`,

  traceValueStep: `MATCH (e:Event {n: $n})-[c:CAUSED_BY]->(k:Event)
    WHERE e.kind <> 'hold' AND k.value = e.value AND c.via_kind = 'data'
      AND coalesce(k.delta, 'no_ref') <> 'same'
    RETURN k.n AS event ORDER BY k.edge DESC, event ASC LIMIT 1`,

  writeInputs: `MATCH (e:Event {n: $n})-[c:CAUSED_BY]->(k:Event)
    OPTIONAL MATCH (k)-[:AT]->(l:Line)
    RETURN k.n AS event, k.signal AS signal, k.edge AS edge, k.value AS value,
           k.ref_value AS ref_value, k.delta AS delta, k.bit_mask AS bit_mask,
           l.no AS line, c.via_kind AS relation, c.via_line AS guard
    ORDER BY c.via_kind, k.edge DESC, event ASC`,

  // Multi-parent divergent witness: observation-scoped paths whose events all diverge from reference
  divergentWitness: `MATCH (o:Obs {n: $n, fail: true})-[:ROOT_EVENT]->(root:Event)
    MATCH p = (root)-[:CAUSED_BY*1..4]->(e:Event)
    MATCH (e)-[:AT]->(l:Line)
    WHERE all(node IN nodes(p) WHERE node.obs = o.n AND coalesce(node.delta, 'no_ref') = 'different')
    RETURN l.no AS line, e.signal AS signal, e.edge AS edge, e.time_ns AS time_ns,
           e.bit_mask AS bit_mask, e.value AS value, e.ref_value AS ref_value,
           count(p) AS paths, min(length(p)) AS min_steps
    ORDER BY min_steps ASC, edge DESC, line ASC`,

  // Unified 4-metric line evidence (resolves TOUCHES vs AT two-universe mismatch)
  lineFourMetrics: `MATCH (l:Line {no: $line})
    OPTIONAL MATCH (ot:Obs {fail: true})-[:TOUCHES]->(l)
    WITH l, count(DISTINCT ot.n) AS slice_touches, count(DISTINCT ot.test) AS slice_tests
    OPTIONAL MATCH (oc:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY*0..]->(:Event)-[c:CAUSED_BY {via_line: $line}]->(:Event)
    WITH l, slice_touches, slice_tests, count(DISTINCT oc.n) AS control_guards
    OPTIONAL MATCH (ow:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY*0..]->(ew:Event)-[:AT]->(l)
    RETURN l.no AS line, slice_touches, control_guards, count(DISTINCT ow.n) AS write_failures,
           count(DISTINCT ow.test) AS write_tests, slice_tests, coalesce(l.passing_reads, 0) AS pass_reads`,

  // Reversible in-memory Pin: find every failing test & check depending on a pinned RTL write
  pinnedWriteImpact: `MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY*0..]->(e:Event)-[:AT]->(l:Line {no: $line})
    WHERE $signal IS NULL OR e.signal = $signal
    WITH o.test AS test, o.out AS pin, collect(DISTINCT o.n) AS obs_ids, min(o.start_edge) AS first_edge,
         collect(DISTINCT e.edge) AS write_edges
    RETURN test, pin, size(obs_ids) AS fails, first_edge, obs_ids[0] AS sample_obs, write_edges[0..6] AS sample_write_edges
    ORDER BY first_edge ASC, test ASC`,

  // Reversible in-memory Exclude: re-rank convergent lines excluding dismissed lines without mutating base evidence
  graphConvergentLinesFiltered: `MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY*0..]->(e:Event)-[:AT]->(l:Line)
    WHERE NOT l.no IN $excluded
    WITH e.signal AS signal, l.no AS line, l.text AS code,
         coalesce(l.passing_reads, 0) AS pass_reads,
         min(e.step) AS min_step,
         count(DISTINCT o.n) AS fails, count(DISTINCT o.test) AS tests,
         collect(DISTINCT o.test) AS test_list,
         min(o.n) AS sample_obs, min(e.n) AS sample_event
    RETURN signal, line, code, pass_reads, min_step, fails, tests, test_list, sample_obs, sample_event
    ORDER BY fails DESC, tests DESC, min_step ASC, pass_reads ASC, line ASC
    LIMIT 24`,

  sharedWrites: `MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY]->*(e:Event)-[:AT]->(l:Line)
    WHERE e.kind = 'assign'
    RETURN e.signal AS signal, l.no AS line, l.text AS code, count(DISTINCT o) AS failures
    ORDER BY failures DESC, line ASC LIMIT 6`,

  failuresSharingLine: `MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY]->*(e:Event)-[:AT]->(:Line {no: $line})
    WITH o.test AS test, collect(DISTINCT o.n) AS obs
    RETURN test, size(obs) AS failures, obs[0..10] AS sample
    ORDER BY failures DESC, test ASC`,

  findPathToLine: `MATCH (o:Obs {n: $n})-[:ROOT_EVENT]->(root:Event)
    MATCH p = (root)-[:CAUSED_BY]->*(e:Event)
    WHERE all(rel IN relationships(p) WHERE coalesce(rel.is_primary, true))
    MATCH (e)-[:AT]->(:Line {no: $line})
    RETURN [x IN nodes(p) | x.n] AS events, length(p) AS steps
    ORDER BY steps ASC LIMIT 1`,

  // what this observation's slice read, line by line (for the source gutter and the decision labels)
  touches: `MATCH (o:Obs {n: $n})-[t:TOUCHES]->(l:Line)
    RETURN l.no AS line, t.first_edge AS edge, t.hop AS hop, t.role AS role, t.sig AS sig, t.post_val AS post`,

  wave: `MATCH (w:WaveSample {test: $test}) WHERE w.edge IN $edges
    RETURN properties(w) AS w ORDER BY w.edge`,

  waveRange: `MATCH (w:WaveSample {test: $test}) WHERE w.edge >= $start AND w.edge <= $end
    RETURN properties(w) AS w ORDER BY w.edge`,

  waveBounds: `MATCH (w:WaveSample {test: $test})
    RETURN min(w.edge) AS min_edge, max(w.edge) AS max_edge, count(w) AS total`,

  obsAllCauses: `MATCH (a:Event {obs: $n})-[c:CAUSED_BY]->(b:Event)
    OPTIONAL MATCH (b)-[:AT]->(l:Line)
    RETURN DISTINCT a.n AS effect, a.signal AS effect_signal, a.edge AS effect_edge,
      b.n AS event, b.signal AS signal, b.edge AS edge, b.time_ns AS time_ns,
      b.value AS value, b.pre_value AS pre_value, b.ref_value AS ref_value,
      b.delta AS delta, b.bit_mask AS bit_mask, b.kind AS event_kind, b.step AS step,
      c.hop AS hop, c.via_kind AS via_kind, c.via_line AS via_line,
      coalesce(c.is_primary, true) AS is_primary,
      coalesce(c.edge_uid, toString(id(c))) AS edge_uid,
      l.no AS line, l.text AS code
    ORDER BY edge DESC, event ASC`,

  sharedWriteBreakdown: `MATCH (e:Event)-[:AT]->(l:Line)
    WHERE e.kind = 'assign'
    RETURN l.no AS line, l.text AS code, e.signal AS signal, e.obs AS obs_n,
           e.delta AS delta, min(e.n) AS rep_event, coalesce(l.passing_reads, 0) AS pass_reads`,

  maxObsN: `MATCH (o:Obs) RETURN coalesce(max(o.n), -1) AS max_n`,
  maxEventN: `MATCH (e:Event) RETURN coalesce(max(e.n), -1) AS max_n`,
  totalNodes: `MATCH (n) RETURN count(n) AS total`,
  totalRels: `MATCH ()-[r]->() RETURN count(r) AS total`,
  totalPassingReads: `MATCH (l:Line) RETURN sum(coalesce(l.passing_reads, 0)) AS total`,

  lineObs: `MATCH (o:Obs)-[t:TOUCHES]->(l:Line {no: $line})
    RETURN o.n AS n, o.fail AS fail, o.test AS test, o.out AS out, o.start_edge AS edge,
      o.expected AS expected, o.actual AS actual, t.first_edge AS hit_edge, t.hop AS hop, t.sig AS sig,
      t.post_val AS val
    ORDER BY fail DESC, edge ASC LIMIT 60`,

  // ---- Day-2 Workflow & DV-Safe Named Queries (E2.1, E3.2, E4.1, E4.4) ----
  dvSuiteSummary: `MATCH (o:Obs)
    WITH o.test AS program, count(o) AS checks,
         sum(CASE WHEN o.fail THEN 1 ELSE 0 END) AS mismatches,
         min(CASE WHEN o.fail THEN o.start_edge ELSE NULL END) AS first_edge
    RETURN program, checks, mismatches, checks - mismatches AS matched, first_edge
    ORDER BY mismatches DESC, first_edge ASC, program ASC`,

  dvFailingObservations: `MATCH (o:Obs {fail: true})
    RETURN o.n AS n, o.id AS id, o.test AS program, o.out AS output_pin,
           o.start_edge AS edge, o.time_ns AS time_ns,
           o.actual AS actual, o.expected AS expected, o.diff_mask AS diff_mask
    ORDER BY o.start_edge ASC, o.n ASC`,

  workflowRevision: `MATCH (r:Revision)
    OPTIONAL MATCH (run:Run)-[:ON_REVISION]->(r)
    RETURN r.id AS id, r.case_id AS case_id, r.rtl_sha AS rtl_sha,
           r.label AS label, r.created_at AS created_at, count(DISTINCT run) AS run_count
    ORDER BY created_at ASC, id ASC`,

  workflowInbox: `MATCH (b:Bug)
    OPTIONAL MATCH (b)-[:EVIDENCED_BY]->(o:Obs)
    OPTIONAL MATCH (v:Verdict)-[:ON]->(b)
    OPTIONAL MATCH (b)-[:ON_REVISION]->(rev:Revision)
    RETURN b.id AS id, b.title AS title, b.status AS status,
           b.actor AS actor, b.role AS role,
           b.cluster_id AS cluster_id, b.cluster_label AS cluster_label,
           b.question AS question, b.hypothesis AS hypothesis,
           b.oracle AS oracle, b.sample_phase AS sample_phase,
           b.replay_command AS replay_command, b.created_at AS created_at,
           rev.rtl_sha AS rtl_sha,
           count(DISTINCT o) AS obs_count,
           collect(DISTINCT o.id) AS obs_ids,
           min(o.start_edge) AS first_edge,
           collect(DISTINCT v.kind) AS verdict_kinds
    ORDER BY created_at DESC, id DESC`,

  workflowStatusBoard: `MATCH (b:Bug)
    OPTIONAL MATCH (b)-[:EVIDENCED_BY]->(o:Obs)
    OPTIONAL MATCH (v:Verdict)-[:ON]->(b)
    OPTIONAL MATCH (fx:Fix)-[:CLOSES]->(b)
    OPTIONAL MATCH (run:Run)-[:REVERIFIES]->(fx)
    RETURN b.id AS id, b.title AS title, b.status AS status,
           b.cluster_id AS cluster_id, b.cluster_label AS cluster_label,
           b.actor AS filed_by, b.role AS filed_role,
           b.question AS question, b.created_at AS created_at,
           count(DISTINCT o) AS obs_count,
           collect(DISTINCT o.out) AS pins,
           collect(DISTINCT v.kind) AS verdicts,
           collect(DISTINCT v.actor) AS verdict_actors,
           collect(DISTINCT v.role) AS verdict_roles,
           collect(DISTINCT v.summary) AS verdict_summaries,
           count(DISTINCT fx) AS fix_count,
           count(DISTINCT run) AS verify_runs
    ORDER BY created_at DESC, id DESC`,

  workflowUpstreamReport: `MATCH (b:Bug)
    OPTIONAL MATCH (b)-[:ON_REVISION]->(rev:Revision)
    OPTIONAL MATCH (b)-[:EVIDENCED_BY]->(o:Obs)
    OPTIONAL MATCH (v:Verdict)-[:ON]->(b)
    OPTIONAL MATCH (cf:Counterfactual)-[:FOR_BUG]->(b)
    OPTIONAL MATCH (fx:Fix)-[:CLOSES]->(b)
    OPTIONAL MATCH (run:Run)-[:REVERIFIES]->(fx)
    RETURN b.id AS bug_id, b.title AS title, b.status AS status,
           b.actor AS filed_by, b.role AS filed_role,
           b.oracle AS oracle, b.sample_phase AS sample_phase,
           b.replay_command AS replay_command, b.created_at AS created_at,
           rev.id AS revision_id, rev.rtl_sha AS rtl_sha,
           count(DISTINCT o) AS evidenced_obs,
           collect(DISTINCT o.test) AS failing_programs,
           collect(DISTINCT o.out) AS failing_pins,
           collect(DISTINCT v.kind) AS verdict_kinds,
           collect(DISTINCT v.actor) AS verdict_actors,
           collect(DISTINCT v.role) AS verdict_roles,
           collect(DISTINCT v.summary) AS verdict_summaries,
           collect(DISTINCT cf.status) AS cf_statuses,
           collect(DISTINCT fx.rtl_sha) AS fix_rtl_shas,
           collect(DISTINCT run.fail_obs) AS verify_fail_counts,
           collect(DISTINCT run.total_obs) AS verify_total_counts
    ORDER BY created_at DESC, bug_id DESC`,

  // Event.obs identifies the observation whose reachable events were exported or appended.
  workflowDuplicateByObservations: `MATCH (o:Obs)
    WHERE o.id IN $obs_ids
    MATCH (e:Event {obs: o.n, delta: 'different'})-[:AT]->(l:Line)
    WITH collect(DISTINCT l.no) AS sites
    MATCH (b:Bug)-[:EVIDENCED_BY]->(cited:Obs)
    WHERE b.status IN ['filed', 'confirmed', 'fixed_unverified']
    MATCH (w:Event {obs: cited.n, delta: 'different'})-[:AT]->(site:Line)
    WHERE site.no IN sites
    RETURN DISTINCT b.id AS bug_id, b.title AS title, b.status AS status,
                    ['shared_upstream_site'] AS match_kinds
    ORDER BY b.id ASC`,

  workflowDuplicateByCluster: `MATCH (b:Bug)
    WHERE b.cluster_id = $cluster_id AND b.status IN ['filed', 'confirmed', 'fixed_unverified']
      AND b.cluster_label STARTS WITH 'Shared upstream cause site '
    RETURN b.id AS bug_id, b.title AS title, b.status AS status,
           ['shared_upstream_site'] AS match_kinds
    ORDER BY b.id ASC`,
};

export const EXAMPLES = [
  ['Divergence origin of the selected check (the query in the video)',
   Q.divergenceOrigin],
  ['One causal hop from a failed check', Q.causalTraversal],
  ['Recorded cone of the selected mismatch', Q.causalCone],
  ['Suite signal-to-line convergence', Q.graphConvergentLines],
  ['Pass/fail summary by test',
   `MATCH (o:Obs)
RETURN o.test AS test, count(o) AS checks,
       sum(CASE WHEN o.fail THEN 1 ELSE 0 END) AS failures
ORDER BY failures DESC, test ASC`],
  ['Longest cause chains from the wrong pin',
   `MATCH (o:Obs)-[:ROOT_EVENT]->(r:Event)-[:CAUSED_BY]->*(e:Event)
RETURN o.id AS observation, max(e.step) AS steps
ORDER BY steps DESC LIMIT 10`],
  ['Register writes shared by the most failures', Q.sharedWrites],
  ['Control decisions between register writes',
   `MATCH (a:Event)-[c:CAUSED_BY {via_kind: 'control'}]->(b:Event)
RETURN c.via_line AS decision_line, count(*) AS times
ORDER BY times DESC LIMIT 10`],
  ['Source lines shared by the most failures',
   `MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY]->*(e:Event)-[:AT]->(l:Line)
RETURN l.no AS line, l.text AS code, count(DISTINCT o) AS failures
ORDER BY failures DESC, line ASC LIMIT 10`],
  ['Recorded differences and inputs for the selected check', Q.recordedDifferences],
  ['Other checks with inputs for a matching write', Q.compareRecordedWrites],
];
