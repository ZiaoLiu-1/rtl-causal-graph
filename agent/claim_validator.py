"""Read-only validation against the digest-bound Day 2 archive."""
from contextlib import closing
from functools import lru_cache
import re
import sys

import workspace_store as ws

sys.path.insert(0, str(ws.ROOT / 'pipeline'))
from tracer import Design  # noqa: E402

load_design = lru_cache(maxsize=8)(Design)

# A matching filename or RTL revision alone cannot establish archived membership.
ARCHIVES = {
    'picorv32-m01': (
        'bf964bf62fbcf9f111a6717b970a4115d70df1c0e17bbc5f2902bdacad451773',
        'a2b36774c0e160d7916f8eb4c8b88d17ecbbe9397247a5ffa1c1d37c662f0d1e',
    ),
    'picorv32-m06': (
        '1cd50ac127a1664cccb740c57f0bf473038bba4a15ca223596035ef86335472c',
        '78add3a1edbfab93929d0d6fc04e84aca0961e8a8e9e0cd5b54f4cf68f162626',
    ),
    'picorv32-m22': (
        '64c3d2ce0ac7544a7c78f8a90cac7392faf435173c86b77f48845503b9c56d94',
        '023c81f30db6eef46e9cc754b6a233fcbc09457f08ba9194e1cd6eb62acf2031',
    ),
}
RUN_QUERY = """
    MATCH (r:Run {id: $run_id})
    OPTIONAL MATCH (r)-[:ON_REVISION]->(v:Revision)
    RETURN r.id AS run_id, r.kind AS kind, r.rtl_sha AS run_sha,
           v.id AS revision_id, v.case_id AS case_id, v.rtl_sha AS revision_sha
"""
VALUE_QUERY = """
    MATCH (o:Obs {id: $obs_id}), (e:Event {obs: $obs_id, n: $event_n})
    OPTIONAL MATCH (e)-[:AT]->(l:Line)
    RETURN o.id AS obs_id, o.n AS obs_n, o.test AS test,
           e.id AS event_id, e.n AS event_n, e.kind AS kind, e.signal AS signal,
           e.edge AS edge, e.time_ns AS time_ns, l.no AS line,
           e.value AS value, e.pre_value AS pre_value, e.ref_value AS ref_value
"""
ROOT_QUERY = """
    MATCH (:Obs {id: $obs_id})-[:ROOT_EVENT]->(e:Event {obs: $obs_id})
    RETURN e.n AS root
"""
HOP_QUERY = """
    MATCH (a:Event {obs: $obs_id, n: $from})-[r:CAUSED_BY]->
          (b:Event {obs: $obs_id, n: $to})
    RETURN a.n AS source, b.n AS target, r.via_kind AS role, properties(r) AS edge
    ORDER BY r.edge_uid
"""
LINE_QUERY = """
    MATCH (e:Event {obs: $obs_id, n: $event_n})-[:AT]->(l:Line)
    RETURN e.n AS event_n, l.no AS line
"""
FIELDS = ('value', 'pre_value', 'ref_value')
HEX = re.compile(r'0x[0-9a-f]+', re.IGNORECASE)


def result(status, reason, query_id='claim.scope.v1', evidence_rows=None):
    return dict(status=status, reason=reason, query_id=query_id, evidence_rows=evidence_rows or [])


def archive_run(relate, case_id, source, revision, params, store_digest, bug_id):
    expected = dict(run_id=params['run_id'], kind='archived_suite', case_id=case_id,
                    revision_id=revision['id'], revision_sha=revision['rtl_sha'],
                    run_sha=revision['rtl_sha'])
    active = ws.active_read_store(case_id, source)
    if active != source:
        with closing(relate.connect(str(active), read_only=True)) as db:
            if ws._q(db, RUN_QUERY, params) != [expected]:
                return False
            if bug_id is not None:
                return ws._q(db, """
                    MATCH (b:Bug {id: $bug_id})-[:ON_REVISION]->(:Revision {id: $revision_id}),
                          (b)-[:EVIDENCED_BY]->(o:Obs {id: $obs_id})
                    RETURN o.id AS obs_id
                """, dict(bug_id=bug_id, revision_id=revision['id'],
                          obs_id=params['obs_id'])) == [{'obs_id': params['obs_id']}]
            return True
    if bug_id is not None:
        return False
    # Clean installations have no persisted Run yet. Resolve the trusted archive catalog
    # in memory using the same Run -> Revision shape, without initializing a workspace.
    with closing(relate.connect(':memory:')) as catalog:
        ws._q(catalog, """
            CREATE (:Run {id: $run_id, kind: 'archived_suite', rtl_sha: $revision_sha,
                         store_sha256: $store_digest})-[:ON_REVISION]->
                   (:Revision {id: $revision_id, case_id: $case_id, rtl_sha: $revision_sha})
        """, dict(expected, store_digest=store_digest))
        return ws._q(catalog, RUN_QUERY, params) == [expected]


def event_number(value):
    return type(value) is int and 0 <= value < 2**63


def validate(case_id, source, claim, *, bug_id=None):
    unverified = result('insufficient_evidence', 'SCOPE_UNVERIFIED')
    if not isinstance(claim, dict) or claim.get('case_id') != case_id or case_id not in ARCHIVES:
        return unverified
    if source is None or not ws._is_shipped_bundled_store(case_id, source):
        return unverified
    source = source.resolve()
    store_sha, rtl_sha = ARCHIVES[case_id]
    revision = ws.dut_rtl_info(case_id, source)
    if (claim.get('revision_sha') != rtl_sha or revision['rtl_sha'] != rtl_sha
            or claim.get('run_id') != f'run-archived-{case_id}'
            or ws._sha256_file(source) != store_sha
            or not isinstance(claim.get('obs_id'), str)):
        return unverified

    relate = ws._require_relate()
    params = {key: claim[key] for key in ('run_id', 'obs_id')}
    if not archive_run(relate, case_id, source, revision, params, store_sha, bug_id):
        return unverified
    if claim.get('kind') not in ('event_value', 'upstream_path'):
        return result('insufficient_evidence', 'INVALID_CLAIM')
    params = {'obs_id': claim['obs_id'], 'event_n': claim.get('event_n')}
    if not event_number(params['event_n']):
        return result('insufficient_evidence', 'INVALID_CLAIM')
    allowed = {'kind', 'case_id', 'revision_sha', 'run_id', 'obs_id', 'event_n'}
    allowed |= {'path'} if claim.get('kind') == 'upstream_path' else {'field', 'value'}
    if claim.keys() - allowed:
        return result('insufficient_evidence', 'INVALID_CLAIM')
    with closing(relate.connect(str(source), read_only=True)) as db:
        # All native Obs ids in this verified archive belong to its archived suite.
        # The browser's numeric Obs.n is a projection, whereas native Event.obs is Obs.id.
        members = ws._q(db, 'MATCH (o:Obs {id: $obs_id}) RETURN o.id AS id',
                        {'obs_id': params['obs_id']})
        if len(members) != 1:
            return unverified
        if claim.get('kind') == 'event_value':
            return event_value(db, source, claim, params)
        if claim.get('kind') == 'upstream_path':
            return upstream_path(db, claim, params)
    return result('insufficient_evidence', 'INVALID_CLAIM')


def sample_metadata(source, row, field):
    case = source.stem.removeprefix('picorv32-')
    fixture = ws.ROOT / 'examples/picorv32'
    dut = load_design(fixture / 'cases' / case / row['test'], top='picorv32')
    signal = row['signal']
    width = len(dut.m['netnames'][signal]['bits'])
    index = row['edge'] - 1
    if index < 0 or dut.edges[index] / 1000 != row['time_ns']:
        raise ValueError('Event edge does not match the archived DUT clock')

    golden = field == 'ref_value'
    if golden:
        ref = load_design(fixture / 'golden' / row['test'], top='picorv32')
        if len(ref.m['netnames'][signal]['bits']) != width:
            raise ValueError('DUT and golden signal widths differ')
    if field == 'pre_value':
        phase = 'DUT preceding pre-posedge sample before event edge'
        sample_time = dut.edges[index] - 1
    elif row['kind'] == 'pin_mismatch':
        # observations() samples both designs at the DUT observation timestamp.
        phase = f'{"Golden" if golden else "DUT"} pin sample before observation posedge'
        sample_time = dut.edges[index + 1] - 1
    else:
        edges = ref.edges if golden else dut.edges
        label = 'Golden' if golden else 'DUT'
        if index + 1 < len(edges):
            phase = f'{label} post-edge sample before next posedge'
            sample_time = edges[index + 1] - 1
        else:
            phase = f'{label} post-edge sample one tick after final posedge'
            sample_time = edges[index] + 1
    return {'sample_phase': phase, 'sample_time_ps': sample_time, 'bit_width': width}


def event_value(db, source, claim, params):
    query_id = 'claim.event_value.v1'
    field = claim.get('field')
    if field not in FIELDS:
        return result('insufficient_evidence', 'INVALID_FIELD', query_id)
    rows = ws._q(db, VALUE_QUERY, params)
    if len(rows) != 1:
        return result('insufficient_evidence', 'EVENT_UNVERIFIED', query_id)
    row = rows[0]
    actual, claimed = row[field], claim.get('value')
    if row['kind'] in ('pin_mismatch', 'assign', 'hold'):
        try:
            row.update(sample_metadata(source, row, field))
        except (OSError, ValueError, KeyError, IndexError, TypeError):
            pass
    if not all(isinstance(v, str) and HEX.fullmatch(v) for v in (actual, claimed)):
        return result('insufficient_evidence', 'INDETERMINATE_VALUE', query_id, rows)
    width = row.get('bit_width')
    if (not width or len(actual) - 2 != (width + 3) // 4
            or max(int(actual, 16), int(claimed, 16)).bit_length() > width):
        return result('insufficient_evidence', 'WIDTH_OR_PHASE_UNVERIFIED', query_id, rows)
    if int(actual, 16) != int(claimed, 16):
        return result('contradicted', 'VALUE_MISMATCH', query_id, rows)
    return result('supported', 'VALUE_MATCH', query_id, rows)


def upstream_path(db, claim, params):
    query_id = 'claim.upstream_path.v1'
    path = claim.get('path')
    if not isinstance(path, list) or not path or len(path) > 1024:
        return result('insufficient_evidence', 'INVALID_PATH', query_id)
    steps = [step if isinstance(step, dict) else {'event_n': step} for step in path]
    for step in steps:
        roles = step.get('roles', [])
        if (not event_number(step.get('event_n')) or not isinstance(roles, list)
                or any(not isinstance(role, str) for role in roles)
                or ('line' in step and not event_number(step['line']))
                or step.keys() - {'event_n', 'roles', 'line'}):
            return result('insufficient_evidence', 'INVALID_PATH', query_id)
    if steps[-1]['event_n'] != params['event_n'] or 'roles' in steps[0]:
        return result('insufficient_evidence', 'INVALID_PATH', query_id)

    obs = {'obs_id': params['obs_id']}
    rows = ws._q(db, ROOT_QUERY, obs)
    if rows != [{'root': steps[0]['event_n']}]:
        return result('contradicted', 'ROOT_MISMATCH', query_id, rows)
    for index, step in enumerate(steps):
        number = step['event_n']
        if index:
            hops = ws._q(db, HOP_QUERY, {**obs, 'from': steps[index - 1]['event_n'], 'to': number})
            rows.extend(hops)
            if not hops:
                return result('contradicted', 'HOP_MISMATCH', query_id, rows)
            if 'roles' in step and not set(step['roles']) <= {hop['role'] for hop in hops}:
                return result('contradicted', 'EDGE_ROLE_MISMATCH', query_id, rows)
        if 'line' in step:
            lines = ws._q(db, LINE_QUERY, {**obs, 'event_n': number})
            rows.extend(lines)
            if not any(row['line'] == step['line'] for row in lines):
                return result('contradicted', 'LINE_MISMATCH', query_id, rows)
    return result('supported', 'PATH_MATCH', query_id, rows)
