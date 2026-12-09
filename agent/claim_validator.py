"""Read-only claim validation in one of two scopes.

archived_suite: the three shipped PicoRV32 stores, whose store and RTL SHA-256 are pinned below.
local_store:    the one store this server was started on (`--store`), pinned by pin_local_store() at start:
                the store file's SHA-256 and an RTL identity derived from the store's own Line nodes.
Both scopes run the same claim checks; every result after the scope check carries a `scope` label.
"""
from contextlib import closing
from functools import lru_cache
import hashlib
from pathlib import Path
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
BUG_QUERY = """
    MATCH (b:Bug {id: $bug_id})-[:ON_REVISION]->(:Revision {id: $revision_id}),
          (b)-[:EVIDENCED_BY]->(o:Obs {id: $obs_id})
    RETURN o.id AS obs_id
"""
LINES_QUERY = 'MATCH (l:Line) RETURN l.no AS no, l.text AS text ORDER BY l.no'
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


ARCHIVED, LOCAL = 'archived_suite', 'local_store'
SCOPE_NOTES = {
    ARCHIVED: ('Checked against a shipped PicoRV32 archive: the store file SHA-256 and the DUT RTL SHA-256 are '
               'pinned in the repository, and event values are also checked against the archived netlist width '
               'and clock edges.'),
    LOCAL: ('Checked against the local store this server was started on: its file SHA-256 and its Line-text '
            'RTL SHA-256 were pinned at start and the file is re-hashed for every check. Not part of the '
            'archived suite: the store is the only reference; no independent netlist or clock check.'),
}
# case_id -> pin. Filled only by pin_local_store(), which the server calls once when it opens --store.
LOCAL_SCOPES = {}


def line_rtl_sha(db):
    """SHA-256 of the store's Line texts joined by newlines, in line order (None unless lines are 1..N)."""
    rows = ws._q(db, LINES_QUERY)
    if (not rows or [row['no'] for row in rows] != list(range(1, len(rows) + 1))
            or any(not isinstance(row['text'], str) or '\n' in row['text'] for row in rows)):
        return None
    return hashlib.sha256('\n'.join(row['text'] for row in rows).encode('utf-8')).hexdigest()


def store_line_sha(source):
    with closing(ws._require_relate().connect(str(source), read_only=True)) as db:
        return line_rtl_sha(db)


def pin_local_store(case_id, source):
    """Pin the local scope for the store the server opens. -> pin dict, or None (no local scope)."""
    LOCAL_SCOPES.clear()
    source = Path(source).resolve()
    if case_id in ARCHIVES or case_id in ws.BUNDLED_CASE_IDS or ws._is_shipped_bundled_store(case_id, source):
        return None  # A bundled case id is only ever validated under the archived scope.
    store_sha = ws._sha256_file(source)
    rtl_sha = store_line_sha(source) if store_sha else None
    if not rtl_sha or ws._sha256_file(source) != store_sha:
        return None
    pin = dict(kind=LOCAL, case_id=case_id, store_path=str(source), store_sha256=store_sha,
               revision_sha=rtl_sha, run_id=f'run-local-{store_sha}',
               revision_id=ws.dut_rtl_info(case_id, source)['id'])
    LOCAL_SCOPES[case_id] = pin
    return pin


def scope_for(case_id, source):
    """The scope a (case_id, source) pair may be validated in, or None."""
    if source is None:
        return None
    if case_id in ARCHIVES:
        if not ws._is_shipped_bundled_store(case_id, source):
            return None
        store_sha, rtl_sha = ARCHIVES[case_id]
        return dict(kind=ARCHIVED, case_id=case_id, store_path=str(Path(source).resolve()),
                    store_sha256=store_sha, revision_sha=rtl_sha, run_id=f'run-archived-{case_id}')
    pin = LOCAL_SCOPES.get(case_id)
    if pin and pin['case_id'] == case_id and Path(source).resolve() == Path(pin['store_path']):
        return pin
    return None


def citation_scope(case_id, source):
    """The claim scope fields a model or the page must cite for this case (the pinned values)."""
    scope = scope_for(case_id, source)
    if scope is None:
        return None
    return {key: scope[key] for key in ('case_id', 'revision_sha', 'run_id')}


def scope_label(scope):
    return {'kind': scope['kind'], 'store_sha256': scope['store_sha256'], 'note': SCOPE_NOTES[scope['kind']]}


def scope_run(relate, scope, source, revision, params, bug_id):
    """Run -> Revision membership for the claimed run_id, and the Bug binding when a bug is named."""
    expected = dict(run_id=params['run_id'], kind=scope['kind'], case_id=scope['case_id'],
                    revision_id=revision['id'], revision_sha=scope['revision_sha'],
                    run_sha=scope['revision_sha'])
    active = ws.active_read_store(scope['case_id'], source)
    if active != source:
        with closing(relate.connect(str(active), read_only=True)) as db:
            # The workspace persists the archived Run; a local scope Run exists only in the catalog below.
            if scope['kind'] == ARCHIVED and ws._q(db, RUN_QUERY, params) != [expected]:
                return False
            if bug_id is not None and ws._q(db, BUG_QUERY, dict(
                    bug_id=bug_id, revision_id=revision['id'],
                    obs_id=params['obs_id'])) != [{'obs_id': params['obs_id']}]:
                return False
        if scope['kind'] == ARCHIVED:
            return True
    elif bug_id is not None:
        return False
    # Clean installations have no persisted Run yet. Resolve the trusted scope catalog
    # in memory using the same Run -> Revision shape, without initializing a workspace.
    with closing(relate.connect(':memory:')) as catalog:
        ws._q(catalog, """
            CREATE (:Run {id: $run_id, kind: $kind, rtl_sha: $revision_sha,
                         store_sha256: $store_digest})-[:ON_REVISION]->
                   (:Revision {id: $revision_id, case_id: $case_id, rtl_sha: $revision_sha})
        """, dict(expected, run_id=scope['run_id'], store_digest=scope['store_sha256']))
        return ws._q(catalog, RUN_QUERY, params) == [expected]


def event_number(value):
    return type(value) is int and 0 <= value < 2**63


def validate(case_id, source, claim, *, bug_id=None):
    unverified = result('insufficient_evidence', 'SCOPE_UNVERIFIED')
    if not isinstance(claim, dict) or claim.get('case_id') != case_id:
        return unverified
    scope = scope_for(case_id, source)
    if scope is None:
        return unverified
    source = Path(source).resolve()
    revision = ws.dut_rtl_info(case_id, source)
    if (claim.get('revision_sha') != scope['revision_sha']
            or claim.get('run_id') != scope['run_id']
            or ws._sha256_file(source) != scope['store_sha256']
            or not isinstance(claim.get('obs_id'), str)):
        return unverified
    # The RTL identity on disk now: the DUT source file (archived) or the store's Line texts (local).
    observed_rtl = revision['rtl_sha'] if scope['kind'] == ARCHIVED else store_line_sha(source)
    if observed_rtl != scope['revision_sha']:
        return unverified

    relate = ws._require_relate()
    params = {key: claim[key] for key in ('run_id', 'obs_id')}
    if not scope_run(relate, scope, source, revision, params, bug_id):
        return unverified
    res = check_claim(relate, source, claim, scope)
    if res is None:
        return unverified
    # A local store is a user file that can be rewritten while the server runs: hash it again after reading.
    if scope['kind'] == LOCAL and ws._sha256_file(source) != scope['store_sha256']:
        return unverified
    return {**res, 'scope': scope_label(scope)}


def check_claim(relate, source, claim, scope):
    """The claim rules, identical for both scopes. -> result, or None when the Obs is not in this store."""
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
        # All native Obs ids in this verified store belong to its scope.
        # The browser's numeric Obs.n is a projection, whereas native Event.obs is Obs.id.
        members = ws._q(db, 'MATCH (o:Obs {id: $obs_id}) RETURN o.id AS id',
                        {'obs_id': params['obs_id']})
        if len(members) != 1:
            return None
        if claim.get('kind') == 'event_value':
            return event_value(db, source, claim, params, scope=scope)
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


def local_sample_metadata(source, row, field):
    """Width for a local store: the hex digit count the store recorded for this event, which must agree
    across its determinate value fields. Phase and time are as recorded; nothing is re-derived."""
    digits = {len(row[name]) - 2 for name in FIELDS if isinstance(row.get(name), str) and HEX.fullmatch(row[name])}
    if len(digits) != 1:
        raise ValueError('The recorded value fields of this event disagree on width')
    return {'sample_phase': 'as recorded in the local store (not re-derived)',
            'bit_width': 4 * digits.pop(), 'width_source': 'recorded hex digits'}


def event_value(db, source, claim, params, *, scope=None):
    query_id = 'claim.event_value.v1'
    field = claim.get('field')
    if field not in FIELDS:
        return result('insufficient_evidence', 'INVALID_FIELD', query_id)
    rows = ws._q(db, VALUE_QUERY, params)
    if len(rows) != 1:
        return result('insufficient_evidence', 'EVENT_UNVERIFIED', query_id)
    row = rows[0]
    actual, claimed = row[field], claim.get('value')
    metadata = local_sample_metadata if scope and scope['kind'] == LOCAL else sample_metadata
    if row['kind'] in ('pin_mismatch', 'assign', 'hold'):
        try:
            row.update(metadata(source, row, field))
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
