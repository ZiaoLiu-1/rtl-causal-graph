// SHA-256 of the decoded frozen browser exports. Sender-provided hashes
// cannot establish archived Run membership for a receiver citation.
const archives = {
  'picorv32-m01': 'd9e9063616a87e8f9c76692b3b3be847e80d6fb91c19b5adbcac919006e260df',
  'picorv32-m06': '4f19d374791ce386cc20d649057b756d934367776d7d443d6c20c07cadfd1577',
  'picorv32-m22': '3d786c67ad7886a37595f1b10bb2c9b8d2f393d565e06c8fd2e43afe92d2e822',
};
const select = (row, names) => Object.fromEntries(
  names.split(' ').filter(key => row?.[key] !== undefined).map(key => [key, row[key]]),
);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmptyString = v => typeof v === 'string' && v.trim().length > 0;
const eventNumber = number => Number.isSafeInteger(number) && number >= 0;

export function trimWorkflowProvenance(provenance, includeInternal) {
  if (!object(provenance)) return null;
  const base = select(provenance, 'bug_id status title provenance_origin');
  if (object(provenance.filed_by)) base.filed_by = select(provenance.filed_by, 'actor role');
  base.verdicts = (Array.isArray(provenance.verdicts) ? provenance.verdicts : [])
    .filter(object)
    .map(verdict => select(verdict, includeInternal
      ? 'id bug_id kind actor role summary created_at claim_receipt local_recheck'
      : 'id bug_id kind actor role created_at'));
  base.fixes = (Array.isArray(provenance.fixes) ? provenance.fixes : [])
    .filter(object)
    .map(fix => select(fix, includeInternal
      ? 'id actor role rtl_sha description created_at' : 'id actor role rtl_sha created_at'));
  return base;
}

export function workspaceWorkflowProvenance(state, bug) {
  if (!bug) return null;
  const verdicts = (state.verdicts || []).filter(v => v.bug_id === bug.id).map(v => {
    const verdict = select(v, 'id bug_id kind actor role summary created_at');
    if (!v.claim_receipt) return verdict;
    const receipt = typeof v.claim_receipt === 'string' ? JSON.parse(v.claim_receipt) : v.claim_receipt;
    if (receipt?.status !== 'supported' || !object(receipt.claim)) return verdict;
    const { claim } = receipt;
    verdict.claim_receipt = {
      ...select(receipt, 'claim input_source model query_id status reason evidence_rows scope'),
      bindings: {
        bug_id: bug.id, verdict_id: v.id, run_id: claim.run_id,
        revision_id: bug.revision_id, revision_sha: claim.revision_sha, obs_id: claim.obs_id,
      },
    };
    return verdict;
  });
  return {
    bug_id: bug.id, status: bug.status, title: bug.title, provenance_origin: 'local_workspace',
    filed_by: { actor: bug.actor, role: bug.role },
    verdicts, fixes: (state.fixes || []).filter(fix => fix.bug_id === bug.id),
  };
}

const VALUE_QUERY = 'MATCH (o:Obs {id: $obs_id}), (e:Event {n: $event_n}) WHERE e.obs = o.n '
  + 'OPTIONAL MATCH (e)-[:AT]->(l:Line) RETURN o.id AS obs_id, o.n AS obs_n, o.test AS test, '
  + 'e.n AS event_n, e.kind AS kind, e.signal AS signal, e.edge AS edge, e.time_ns AS time_ns, '
  + 'l.no AS line, e.value AS value, e.pre_value AS pre_value, e.ref_value AS ref_value';
const ROOT_QUERY = 'MATCH (o:Obs {id: $obs_id})-[:ROOT_EVENT]->(e:Event) WHERE e.obs = o.n RETURN e.n AS root';
const HOP_QUERY = 'MATCH (o:Obs {id: $obs_id}), (a:Event {n: $from})-[r:CAUSED_BY]->(b:Event {n: $to}) '
  + 'WHERE a.obs = o.n AND b.obs = o.n RETURN a.n AS source, b.n AS target, r.via_kind AS role, '
  + 'properties(r) AS edge ORDER BY r.edge_uid';
const LINE_QUERY = 'MATCH (o:Obs {id: $obs_id}), (e:Event {n: $event_n})-[:AT]->(l:Line) '
  + 'WHERE e.obs = o.n RETURN e.n AS event_n, l.no AS line';

function result(status, reason, query_id = 'claim.scope.v1', evidence_rows = []) {
  return { checked_by: 'receiver_wasm', status, reason, query_id, evidence_rows };
}
const insufficient = (reason, id, rows) => result('insufficient_evidence', reason, id, rows);

function recheckClaim(receipt, verdict, provenance, activeCase, exportSha, read) {
  const claim = receipt?.claim;
  const bindings = receipt?.bindings;
  const caseId = activeCase?.id;
  const sha = activeCase?.dut_rtl_sha256;
  if (!object(claim) || !object(bindings) || !caseId || !sha || activeCase.custom
      || !Object.hasOwn(archives, caseId) || exportSha !== archives[caseId]
      || claim.case_id !== caseId || claim.revision_sha !== sha || claim.run_id !== 'run-archived-' + caseId
      || ![provenance.bug_id, verdict.id, verdict.bug_id, bindings.bug_id, bindings.verdict_id,
        claim.obs_id].every(nonEmptyString)
      || bindings.bug_id !== provenance.bug_id || bindings.bug_id !== verdict.bug_id
      || bindings.verdict_id !== verdict.id || bindings.obs_id !== claim.obs_id
      || bindings.run_id !== claim.run_id || bindings.revision_sha !== sha
      || bindings.revision_id !== 'rev-' + caseId + '-' + sha.slice(0, 12)) {
    return insufficient('SCOPE_UNVERIFIED');
  }
  const common = ['kind', 'case_id', 'revision_sha', 'run_id', 'obs_id', 'event_n'];
  const kind = claim.kind;
  const allowed = [...common, ...(kind === 'event_value' ? ['field', 'value'] : ['path'])];
  if (!eventNumber(claim.event_n) || !['event_value', 'upstream_path'].includes(kind)
      || Object.keys(claim).some(key => !allowed.includes(key))) return insufficient('INVALID_CLAIM');
  return kind === 'event_value' ? checkValue(claim, read) : checkPath(claim, read);
}

function checkValue(claim, read) {
  const id = 'claim.event_value.v1';
  if (!['value', 'pre_value', 'ref_value'].includes(claim.field)) return insufficient('INVALID_FIELD', id);
  const rows = read(VALUE_QUERY, { obs_id: claim.obs_id, event_n: claim.event_n });
  if (rows.length !== 1) return insufficient('EVENT_UNVERIFIED', id);
  const [row] = rows;
  const actual = row[claim.field];
  const hex = /^0x[0-9a-f]+$/i;
  if (![actual, claim.value].every(v => typeof v === 'string' && hex.test(v))) {
    return insufficient('INDETERMINATE_VALUE', id, rows);
  }
  // Padded archive hex proves a minimum width even without the netlist.
  // Compare only values guaranteed to fit within that bound.
  const minWidth = Math.max((actual.length - 3) * 4 + 1, BigInt(actual).toString(2).length);
  if (BigInt(claim.value).toString(2).length > minWidth
      || !['pin_mismatch', 'assign', 'hold'].includes(row.kind)) {
    return insufficient('WIDTH_OR_PHASE_UNVERIFIED', id, rows);
  }
  return BigInt(actual) === BigInt(claim.value)
    ? result('supported', 'VALUE_MATCH', id, rows) : result('contradicted', 'VALUE_MISMATCH', id, rows);
}

function checkPath(claim, read) {
  const id = 'claim.upstream_path.v1';
  if (!Array.isArray(claim.path) || !claim.path.length || claim.path.length > 1024) {
    return insufficient('INVALID_PATH', id);
  }
  const steps = claim.path.map(step => object(step) ? step : { event_n: step });
  if (steps.at(-1).event_n !== claim.event_n || 'roles' in steps[0] || steps.some(step =>
    !eventNumber(step.event_n) || Object.keys(step).some(key => !['event_n', 'roles', 'line'].includes(key))
    || ('roles' in step && (!Array.isArray(step.roles) || step.roles.some(role => typeof role !== 'string')))
    || ('line' in step && !eventNumber(step.line)))) return insufficient('INVALID_PATH', id);
  const obs = { obs_id: claim.obs_id };
  const rows = read(ROOT_QUERY, obs);
  if (rows.length !== 1 || rows[0].root !== steps[0].event_n) return result('contradicted', 'ROOT_MISMATCH', id, rows);
  for (const [index, step] of steps.entries()) {
    if (index) {
      const hops = read(HOP_QUERY, { ...obs, from: steps[index - 1].event_n, to: step.event_n });
      rows.push(...hops);
      if (!hops.length) return result('contradicted', 'HOP_MISMATCH', id, rows);
      if (step.roles?.some(role => !hops.some(hop => hop.role === role))) {
        return result('contradicted', 'EDGE_ROLE_MISMATCH', id, rows);
      }
    }
    if ('line' in step) {
      const lines = read(LINE_QUERY, { ...obs, event_n: step.event_n });
      rows.push(...lines);
      if (!lines.some(row => row.line === step.line)) return result('contradicted', 'LINE_MISMATCH', id, rows);
    }
  }
  return result('supported', 'PATH_MATCH', id, rows);
}

export function restoreWorkflowProvenance(incoming, activeCase, exportSha, read, includeInternal = true) {
  const provenance = trimWorkflowProvenance(incoming, includeInternal);
  if (!provenance) return null;
  provenance.provenance_origin = 'sender_declared';
  for (const verdict of provenance.verdicts) {
    delete verdict.local_recheck;
    if (!object(verdict.claim_receipt)) continue;
    try {
      verdict.local_recheck = recheckClaim(verdict.claim_receipt, verdict, provenance, activeCase, exportSha, read);
    } catch {
      verdict.local_recheck = insufficient('LOCAL_CHECK_UNAVAILABLE');
    }
    const claim = verdict.claim_receipt.claim;
    verdict.local_recheck.obs_id = typeof claim?.obs_id === 'string' ? claim.obs_id : null;
    verdict.local_recheck.event_n = eventNumber(claim?.event_n) ? claim.event_n : null;
  }
  return provenance;
}
