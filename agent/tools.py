"""Graph tools the debugging agent can call. Every read tool is a read-only Cypher query against one
case store (.rl); page tools record UI actions; run_generated_testcase simulates a targeted RV32I
testcase and pushes its graph delta into the live browser Relate WASM store.

Each query is logged with its Cypher, parameters, row count and time, so the page can show exactly what the
agent asked the graph."""
import hashlib
import json
from functools import cached_property, lru_cache
from trace_evidence import _AUDITED, audited_guard_receipt, complete_statement
import re
import sys
import time
from contextlib import ExitStack, closing
from pathlib import Path

try:
    import relate
except ImportError:
    relate = None

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'pipeline'))
from mcp_blind import blind_snapshot  # noqa: E402
from case_metadata import REFERENCE_FIELDS  # noqa: E402
WRITE = re.compile(r'\b(CREATE|MERGE|DELETE|DETACH|SET|REMOVE|DROP|LOAD\s+CSV|FOREACH|ALTER|GRANT|DENY|REVOKE)\b', re.I)
MAX_ROWS = 50
AUDITED_STORE = ROOT / 'stores' / f"{_AUDITED['case_id']}.rl"
# The divergence-origin queries live in onboard/queries/ (the single source of truth, shared with
# onboard/query.py). Embedded copies of the two this branch ships are used only when a file is missing.
QUERY_DIR = ROOT / 'onboard' / 'queries'
EMBEDDED_QUERIES = {
    'origin_for_check': (
        "MATCH (:Obs {id: $obs})-[:ROOT_EVENT]->(r:Event) MATCH p = ANY SHORTEST (r)-[:CAUSED_BY]->*(e:Event "
        "{delta: 'different'}) WHERE EXISTS { (e)-[:CAUSED_BY]->(:Event) } AND NOT EXISTS { MATCH "
        "(e)-[:CAUSED_BY]->(x:Event) WHERE x.delta <> 'same' } MATCH (e)-[:AT]->(l:Line) RETURN e.signal AS "
        "signal, e.edge AS edge, l.no AS line, e.value AS value, e.ref_value AS golden, COUNT { "
        "(e)-[:CAUSED_BY]->() } AS inputs, length(p) AS hops, e.n AS n ORDER BY hops, edge DESC"),
    'origin_with_guards': (
        "MATCH (:Obs {id: $obs})-[:ROOT_EVENT]->(r:Event)\n"
        "MATCH p = ANY SHORTEST (r)-[:CAUSED_BY]->*(e:Event {delta: 'different'})\n"
        "WHERE EXISTS { (e)-[:CAUSED_BY]->(:Event) }\n"
        "  AND NOT EXISTS { MATCH (e)-[:CAUSED_BY]->(x:Event) WHERE x.delta <> 'same' }\n"
        "MATCH (e)-[:AT]->(l:Line)\n"
        "OPTIONAL MATCH (e)-[g:CAUSED_BY {via_kind: 'control'}]->(:Event)\n"
        "WITH e, l, p, collect(DISTINCT g.via_line) AS guards\n"
        "RETURN e.signal AS signal, e.edge AS edge, l.no AS line, guards, length(p) AS hops, e.n AS n\n"
        "ORDER BY hops, edge DESC"),
}
BEST_QUERIES = ('origin_with_comb', 'origin_with_comb_guards')  # the best origin, whenever the files exist
# Which origin_with_comb row leads (then query order). Chosen on the matrix in docs/EVIDENCE.md.
LEAD_KIND_ORDER = {'condition': 0, 'comb': 1, 'write': 2}
# Phrases the weak leads use; scripts/live_model_check.py looks for them to tell a hedged answer.
HEDGE_PHRASES = ('several lines qualify', 'not the origin', 'not the cause', 'may be downstream', 'not rated')


def confidence_lead(confidence, body, lines, gap=None):
    """The answer's first sentence for one origin_with_comb confidence label (body: the location sentence)."""
    if confidence in ('clean', None):
        return f'Divergence origin: {body}'
    if confidence == 'unrated':
        return (f'Divergence origin: {body} This store was built before confidence ratings were recorded, so '
                'this answer is not rated.')
    if confidence == 'tied':
        named = ', '.join(lines[:3]) + (f' and {len(lines) - 3} more' if len(lines) > 3 else '')
        return (f'Several lines qualify as the divergence origin ({named}); the graph does not single one out. '
                f'First listed: {body}')
    if confidence == 'inputs_differ':
        return (f'Earliest recorded divergent write, not the origin: {body} The values this write reads already '
                'differ from the reference run, so the change is upstream of what the graph recorded; this line is '
                'a place to start reading, not the cause.')
    if confidence == 'comb_unresolved':
        return (f'Possible divergence origin: {body} The write reads combinational logic that differs from the '
                'reference run, but the graph could not narrow the change to one statement in it, so the named line '
                'may be downstream of the change.')
    return (f'Possible divergence origin: {body} The cause tree has a gap ({gap or "unknown values"}), so the '
            'named line may be downstream of the change.')


def _onboard_query_module():
    """onboard/query.py (load_query, load_linemap, annotate), imported by path; None if unavailable."""
    import importlib.util
    path = ROOT / 'onboard' / 'query.py'
    try:
        spec = importlib.util.spec_from_file_location('onboard_query', path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    except (OSError, ImportError, AttributeError):
        return None


ONBOARD_QUERY = _onboard_query_module()


def origin_query(name):
    """(cypher, where it came from) for a query in onboard/queries/, the embedded copy, or (None, None)."""
    path = QUERY_DIR / f'{name}.cypher'
    if path.is_file():
        if ONBOARD_QUERY is not None:
            text = ONBOARD_QUERY.load_query(path)
        else:
            text = '\n'.join(ln for ln in path.read_text().splitlines() if not ln.lstrip().startswith('//'))
        rel = path.relative_to(ROOT) if path.is_relative_to(ROOT) else path
        return text.strip(), f'file {rel}'
    if name in EMBEDDED_QUERIES:
        return EMBEDDED_QUERIES[name], f'embedded copy in agent/tools.py ({path.name} not found)'
    return None, None


def plain(v):
    """JSON-safe copy of a Relate result value."""
    if v is None or isinstance(v, (bool, int, float, str)):
        return v
    if isinstance(v, dict):
        return {str(k): plain(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [plain(x) for x in v]
    props = getattr(v, 'properties', None)
    if props is not None:
        out = dict(props() if callable(props) else props)
        labels = getattr(v, 'labels', None)
        if labels is not None:
            out['_labels'] = sorted(labels)
        rtype = getattr(v, 'type', None)
        if isinstance(rtype, str):
            out['_type'] = rtype
        return plain(out)
    return str(v)


def _audited_observation(db):
    """Read the complete audited slice, including its root and incident causal edges."""
    # Probe ingestion updates Line.passing_reads. Compare the source and links,
    # which are immutable, without folding that suite counter into provenance.
    queries = (
        'MATCH (o:Obs {id: $obs}) RETURN properties(o) AS observation',
        'MATCH (e:Event {obs: $obs}) RETURN properties(e) AS event ORDER BY e.n',
        """MATCH (a:Event)-[r:CAUSED_BY]->(b:Event)
           WHERE a.obs = $obs OR b.obs = $obs
           RETURN a.n AS source, b.n AS target, a.obs AS source_obs, b.obs AS target_obs,
                  properties(r) AS edge ORDER BY source, target, r.via_kind, r.via_line, r.hop, r.is_primary, r.edge_uid""",
        """MATCH (e:Event {obs: $obs})-[:AT]->(l:Line)
           RETURN e.n AS event, l.no AS line, l.text AS text, l.is_default AS is_default,
                  l.block_start AS block_start, l.block_end AS block_end ORDER BY event, line""",
        """MATCH (o:Obs {id: $obs})-[:ROOT_EVENT]->(e:Event)
           RETURN e.n AS event, e.obs AS observation ORDER BY event""",
        'MATCH (l:Line) WHERE l.no IN $lines RETURN l.no AS line, l.text AS text ORDER BY line',
    )
    return tuple([plain(dict(row)) for row in db.execute(query, {
        'obs': _AUDITED['obs_id'], 'lines': [int(line) for line in _AUDITED['source_lines']],
    })] for query in queries)


@lru_cache(maxsize=1)
def _frozen_audited_observation(digest):
    # Cache detached rows, never a shared connection or workspace assertion.
    if digest != _AUDITED['store_sha256']:
        return None
    with closing(relate.connect(str(AUDITED_STORE), read_only=True)) as db:
        return _audited_observation(db)


class CaseGraph:
    """One case store, opened read-only, plus the log of every query run against it in this request."""

    def __init__(self, path, *, custom=False):
        if relate is None:
            raise RuntimeError('The Python relate-db package is required for native graph queries.')
        self.path = str(path)
        self.archive_digest = None
        self.custom = custom
        if not custom and Path(path).resolve() == AUDITED_STORE.resolve():
            with open(path, 'rb') as raw:
                self.archive_digest = hashlib.file_digest(raw, 'sha256').hexdigest()
        with ExitStack() as resources:
            snapshot = resources.enter_context(blind_snapshot(path))
            self.db = relate.connect(str(snapshot), read_only=True)
            resources.callback(self.db.close)
            self._resources = resources.pop_all()
        self.log = []

    def close(self):
        self._resources.close()

    def q(self, name, cypher, **params):
        return self._query(self.db, name, cypher, params)

    def agent_query(self, cypher, params):
        request = (cypher + json.dumps(params)).lower()
        if any(key in request for key in REFERENCE_FIELDS):
            raise ValueError('This query requests private case metadata')
        return self._query(self.db, 'Agent query', cypher, params)

    def _query(self, db, name, cypher, params):
        t0 = time.perf_counter()
        rows = [plain(dict(r)) for r in db.execute(cypher, params)]
        if name == 'Agent query':
            # A free-form projection can synthesize field names even on an empty graph.
            captured = json.dumps(rows[:129]).lower()
            if any(key in captured for key in REFERENCE_FIELDS):
                raise ValueError('This query returns private case metadata fields')
        graph_columns = {'event', 'signal', 'edge', 'effect', 'rid', 'kind'}
        sample_limit = 129 if rows and graph_columns <= rows[0].keys() else 25
        self.log.append(dict(name=name, cypher=cypher.strip(), params=params, sampleRows=rows[:sample_limit],
                             ms=round((time.perf_counter() - t0) * 1000, 1), rows=len(rows)))
        return rows

    def events(self, ns):
        """Details of the given events in order: signal, edge, value before and after, source line, relation."""
        rows = self.q('Describe events on a path', """
            MATCH (e:Event) WHERE e.n IN $ns
            OPTIONAL MATCH (e)-[:AT]->(l:Line)
            OPTIONAL MATCH (:Event)-[c:CAUSED_BY]->(e) WHERE coalesce(c.is_primary, true)
            RETURN e.n AS event, e.kind AS kind, e.signal AS signal, e.edge AS edge, e.pre_value AS before,
                   e.value AS value, e.expected_value AS expected, e.ref_value AS ref_value, e.delta AS delta,
                   e.bit_mask AS bit_mask, e.uncertainty AS uncertainty, e.input_ports AS input_ports,
                   l.no AS line, trim(l.text) AS code,
                   c.via_kind AS relation, c.via_line AS decided_at""", ns=list(ns))
        by = {r['event']: r for r in rows}
        return [by[n] for n in ns if n in by]


# ---------------------------------------------------------------------------------------------------- tool specs
def fn(name, description, properties=None, required=()):
    return {'type': 'function', 'name': name, 'description': description,
            'parameters': {'type': 'object', 'properties': properties or {}, 'required': list(required),
                           'additionalProperties': False}}


CLAIM_KINDS = ('event_value', 'upstream_path')
CLAIM_FIELDS = ('value', 'pre_value', 'ref_value')  # claim_validator.FIELDS (checked by a test)
INT = {'type': 'integer'}
STR = {'type': 'string'}
SPECS = [
    {
        **fn('submit_claim', 'Submit one structured evidence citation for server validation. '
             'For event_value include field and value and omit path. '
             'For upstream_path include path and omit field and value. Keep the diagnosis a hypothesis.',
             {'kind': {'type': 'string', 'enum': list(CLAIM_KINDS)},
              'case_id': STR, 'revision_sha': STR, 'run_id': STR, 'obs_id': STR, 'event_n': INT,
              'field': {'type': 'string', 'enum': list(CLAIM_FIELDS),
                        'description': 'Which recorded value of the event: one of these literals, never a '
                                       'signal name. value = the DUT value, pre_value = before the edge, '
                                       'ref_value = the reference run.'},
              'value': STR, 'path': {'type': 'array', 'items': INT}},
             ('kind', 'case_id', 'revision_sha', 'run_id', 'obs_id', 'event_n')),
        'strict': False,
    },
    fn('list_failures', 'Failing checks in this run: which output was wrong, at which clock edge, actual vs expected '
       'value. Filter by test or output name. Returns obs numbers used by the other tools.',
       {'test': STR, 'output': STR, 'limit': INT}),
    fn('describe_failure', 'One failing check: the wrong pin value, the statement that wrote it, and its direct '
       'causes (earlier register writes) with values, source lines and whether each fed the value (data) or '
       'decided a branch (control).', {'obs': INT}, ['obs']),
    fn('find_origin', 'Call this first for "why is this output wrong" questions. Runs the divergence-origin '
       'queries on one failing check: the nearest write on the cause path whose value differs from the reference '
       'run while all its recorded inputs match it, and, where the store records them, the changed '
       'combinational statement or the if/case condition that took another branch before that write. The result '
       'starts with answer_lead (the sentence to begin the answer with) and answer (the origin to report, with '
       'answer.cite, the clocked write to cite in submit_claim). The raw query rows follow. No answer means no '
       'origin row.',
       {'obs': INT}, ['obs']),
    fn('trace_value', 'Use when find_origin found no origin, or for supporting detail. Follow the wrong value back '
       'through the cause graph for as long as it is copied unchanged from one register to the next. Reports the recorded endpoint, its inputs and guards, and whether '
       'classification relies on internal reference comparison.', {'obs': INT}, ['obs']),
    fn('find_cause_paths', 'Shortest cause paths from a failing check back to writes made by a given source line '
       'and/or to a given signal. Set data_only to follow only value flow (no branch decisions).',
       {'obs': INT, 'to_line': INT, 'to_signal': STR, 'data_only': {'type': 'boolean'}, 'limit': INT}, ['obs']),
    fn('suspicious_lines', 'Source lines ranked by how often they appear in the slices of failing checks versus '
       'passing ones (Ochiai). A hint for where to look first, not proof.', {'limit': INT}),
    fn('failures_sharing_line', 'Which failing checks have a given source line on their cause trail, grouped by '
       'test. Use it to see how far one statement explains the failures.', {'line': INT}, ['line']),
    fn('analyze_test_coverage', 'Analyze testcase coverage around a suspect source line: which tests failed with '
       'this line on their CAUSED_BY trail, which tests passed, and what control branches gated it. Use before '
       'generating a targeted testcase.', {'line': INT}, ['line']),
    fn('run_generated_testcase', 'Assemble and simulate a new minimal RV32I testcase against Golden vs DUT PicoRV32, '
       'slice its mismatches, and add its nodes/edges live to the web UI graph.',
       {'name': STR, 'description': STR, 'asm': STR}, ['name', 'asm']),
    fn('read_source', 'Source lines of the design, numbered (at most 60 lines).',
       {'start': INT, 'end': INT}, ['start', 'end']),
    fn('run_cypher', 'Run a read-only Cypher query against the case graph (at most 50 rows returned). Schema: '
       '(:Obs {n,id,test,out,start_edge,actual,expected,diff_mask,fail}) -[:ROOT_EVENT]-> '
       '(:Event {n,kind,signal,edge,value,pre_value,step}) -[:CAUSED_BY {via_kind,via_line,hop}]-> (:Event); '
       '(:Event)-[:AT]->(:Line {no,text}); (:Obs)-[:TOUCHES {role,sig,post_val,first_edge}]->(:Line); '
       '(:WaveSample {test,edge,...}); (:CaseMeta). CAUSED_BY points from an effect to its cause.',
       {'query': STR, 'params': {'type': 'object'}}, ['query']),
    fn('show_failure', 'Page action: open this failing check in the web page.', {'obs': INT}, ['obs']),
    fn('show_path', 'Page action: draw a cause path in the page, from the failure root event to the last event. '
       'Pass the event numbers in order, as returned by trace_value or find_cause_paths.',
       {'obs': INT, 'events': {'type': 'array', 'items': INT}}, ['obs', 'events']),
    fn('highlight_lines', 'Page action: highlight source lines in the page with a short label.',
       {'lines': {'type': 'array', 'items': INT}, 'label': STR}, ['lines']),
]


# --------------------------------------------------------------------------------------------------- tool bodies
class Tools:
    def __init__(self, graph, case_id='', on_probe_persisted=None, source_store=None):
        self.g = graph
        self.source_store = source_store  # the store as opened (its .files.json sidecar sits beside it)
        self._linemap = None
        self.case_id = case_id or graph.q('Case identifier', 'MATCH (m:CaseMeta) RETURN m.id AS id')[0]['id']
        self.actions = []
        self._on_probe_persisted = on_probe_persisted

    def call(self, name, args):
        f = getattr(self, 't_' + name, None)
        if f is None:
            return {'error': f'unknown tool {name}'}
        try:
            return f(**(args or {}))
        except TypeError as e:
            return {'error': f'bad arguments for {name}: {e}'}
        except Exception as e:
            return {'error': str(e)[:500]}

    def root(self, obs):
        r = self.g.q('Failure root event', """
            MATCH (o:Obs {n: $n})-[:ROOT_EVENT]->(r:Event) RETURN r.n AS root, o.fail AS fail""", n=obs)
        if not r:
            raise ValueError(f'no observation {obs}')
        return r[0]['root']

    def t_list_failures(self, test=None, output=None, limit=20):
        limit = max(1, min(int(limit or 20), 50))
        rows = self.g.q('List failing checks', """
            MATCH (o:Obs {fail: true})
            WHERE ($test IS NULL OR o.test = $test) AND ($out IS NULL OR o.out = $out)
            RETURN o.n AS obs, o.test AS test, o.out AS output, o.start_edge AS edge, o.actual AS got,
                   o.expected AS expected, o.diff_mask AS wrong_bits
            ORDER BY o.start_edge, o.test LIMIT $limit""", test=test, out=output, limit=limit)
        total = self.g.q('Count failing checks', 'MATCH (o:Obs {fail: true}) RETURN count(o) AS n, '
                         'collect(DISTINCT o.test) AS tests, collect(DISTINCT o.out) AS outputs')[0]
        return {'total_failing': total['n'], 'tests': total['tests'], 'outputs': total['outputs'], 'failures': rows}

    def t_describe_failure(self, obs):
        r = self.g.q('Describe a failing check', """
            MATCH (o:Obs {n: $n})-[:ROOT_EVENT]->(r:Event)
            OPTIONAL MATCH (r)-[:AT]->(rl:Line)
            RETURN o.test AS test, o.out AS output, o.start_edge AS edge, o.time_ns AS time_ns, o.actual AS got,
                   o.expected AS expected, o.diff_mask AS wrong_bits, r.n AS root_event, r.pre_value AS before,
                   coalesce(r.uncertainty, []) AS uncertainty, coalesce(r.input_ports, []) AS input_ports,
                   rl.no AS written_at_line, trim(rl.text) AS written_by""", n=obs)
        if not r:
            return {'error': f'no failing check {obs}'}
        causes = self.g.q('Direct causes of the wrong value', """
            MATCH (o:Obs {n: $n})-[:ROOT_EVENT]->(r:Event)-[c:CAUSED_BY]->(k:Event)
            OPTIONAL MATCH (k)-[:AT]->(l:Line)
            RETURN k.n AS event, k.signal AS signal, k.edge AS edge, k.pre_value AS before, k.value AS value,
                   l.no AS line, trim(l.text) AS code, c.via_kind AS relation, c.via_line AS decided_at
            ORDER BY c.via_kind, k.edge DESC""", n=obs)
        size = self.g.q('Size of the cause tree', """
            MATCH (o:Obs {n: $n})-[:ROOT_EVENT]->(r:Event)-[:CAUSED_BY]->*(e:Event)
            RETURN count(DISTINCT e) - 1 AS events""", n=obs)[0]['events']
        return {'failure': r[0], 'direct_causes': causes, 'events_in_cause_tree': size}

    @cached_property
    def source_text(self):
        return {row['no']: row['text'] for row in self.g.q(
            'Read source context for statement evidence', 'MATCH (l:Line) RETURN l.no AS no, l.text AS text'
        )}

    def trace_archive_context(self, obs):
        if self.case_id != _AUDITED['case_id'] or self.g.custom:
            return None
        obs_id = _AUDITED['obs_id']
        rows = self.g.q('Audited trace observation identity',
                        'MATCH (o:Obs {n: $n}) RETURN o.id AS id', n=obs)
        if rows != [{'id': obs_id}]:
            return None
        digest = self.g.archive_digest
        if digest is None:
            try:
                with AUDITED_STORE.open('rb') as raw:
                    digest = hashlib.file_digest(raw, 'sha256').hexdigest()
                frozen = _frozen_audited_observation(digest)
                if frozen is None or _audited_observation(self.g.db) != frozen:
                    return None
            except (OSError, RuntimeError, ValueError):
                return None
        if digest == _AUDITED['store_sha256']:
            return {'case_id': self.case_id, 'store_sha256': digest, 'obs_id': obs_id}
        return None

    def classify_trace_endpoint(self, event, inputs, context=None):
        if event.get('uncertainty'):
            return 'uncertain_dependency'
        if event.get('kind') == 'hold':
            return 'recorded_hold_dependency'
        if event.get('kind') == 'pin_mismatch' and event.get('line') is not None:
            return 'structural_pin_driver'
        if event.get('delta') != 'different':
            return 'unverified_dependency_boundary'
        if (event.get('kind') in ('assign', 'mem_write') and event.get('line') is not None
                and complete_statement(event, inputs, self.source_text, context)):
            return 'reference_divergence_candidate'
        return 'divergent_dependency'

    def trace_inputs(self, event):
        return self.g.q('Recorded inputs and guards at the trace endpoint', """
            MATCH (e:Event {n: $n})-[c:CAUSED_BY]->(k:Event)
            OPTIONAL MATCH (k)-[:AT]->(l:Line)
            RETURN k.n AS event, k.signal AS signal, k.edge AS edge, k.value AS value,
                   k.ref_value AS ref_value, k.delta AS delta, l.no AS line,
                   c.via_kind AS relation, c.via_line AS guard ORDER BY c.via_kind, k.edge DESC, event ASC""", n=event)

    def t_trace_value(self, obs):
        cur = self.root(obs)
        chain = [cur]
        while len(chain) < 40:
            nxt = self.g.q('Follow divergent equal-valued data input', """
                MATCH (e:Event {n: $n})-[c:CAUSED_BY]->(k:Event)
                WHERE e.kind <> 'hold' AND k.value = e.value AND c.via_kind = 'data'
                  AND coalesce(k.delta, 'no_ref') <> 'same'
                RETURN k.n AS event ORDER BY k.edge DESC, event ASC LIMIT 1""", n=cur)
            if not nxt:
                break
            cur = nxt[0]['event']
            chain.append(cur)
        steps = self.g.events(chain)
        inputs = self.trace_inputs(cur)
        origin = steps[-1] if steps else None
        root = steps[0] if steps else {}
        pin_driver = root if root.get('kind') == 'pin_mismatch' and root.get('line') is not None else None
        internal = [e for e in [*steps, *inputs] if e.get('kind') != 'pin_mismatch' and e['event'] != root.get('event')]
        reference_mode = 'internal_reference' if any(
            e.get('ref_value') is not None or e.get('delta') in ('same', 'different') for e in internal
        ) else 'no_internal_reference'
        context = self.trace_archive_context(obs)
        uncertainty = sorted({item for event in steps for item in event.get('uncertainty') or []})
        input_ports = sorted({port for event in steps for port in event.get('input_ports') or []})
        verdict = ('uncertain_dependency' if uncertainty
                   else self.classify_trace_endpoint(origin or {}, inputs, context))
        audit = (audited_guard_receipt(origin, inputs, self.source_text, context)
                 if verdict == 'reference_divergence_candidate' else None)
        decisions = ', '.join(item.replace('_', ' ').replace('@', ' at ') for item in uncertainty)
        note = {
            'uncertain_dependency': (
                f"The recorded path passes {decisions}. "
                "The graph keeps candidates and names no single source."
            ),
            'recorded_hold_dependency': 'Recorded hold with its data and control dependencies.',
            'reference_divergence_candidate': _AUDITED['scope_note'],
            'structural_pin_driver': 'The root pin has a recorded source line. This locates the structural driver.',
            'divergent_dependency': 'Recorded divergence with its direct parents. No matching archived write audit.',
            'unverified_dependency_boundary': 'Recorded dependency boundary with insufficient reference evidence for a candidate.',
        }[verdict]
        return {'path_events': chain, 'steps': steps, 'verdict': verdict,
                'computed_at': origin, 'inputs_of_that_write': inputs,
                'uncertainty': uncertainty, 'input_ports': input_ports,
                **({'audited_guard_receipt': audit} if audit else {}),
                'structural_pin_driver': pin_driver, 'reference_mode': reference_mode, 'note': note}

    def origin_event(self, obs_id, line, signal=None, edge=None):
        """Event numbers of the divergent write(s) of this check at a line (signal and edge when given)."""
        rows = self.g.q('Event number of the origin write', """
            MATCH (e:Event {obs: $obs, delta: 'different'})-[:AT]->(:Line {no: $line})
            WHERE ($signal IS NULL OR e.signal = $signal) AND ($edge IS NULL OR e.edge = $edge)
            RETURN e.n AS n ORDER BY e.edge DESC, n""", obs=obs_id, line=line, signal=signal, edge=edge)
        return [r['n'] for r in rows]

    def t_find_origin(self, obs):
        found = self.g.q('Observation id', 'MATCH (o:Obs {n: $n}) RETURN o.id AS id, o.fail AS fail', n=obs)
        if not found:
            raise ValueError(f'no observation {obs}')
        obs_id = found[0]['id']
        self._linemap = ONBOARD_QUERY.load_linemap(self.source_store or self.g.path) if ONBOARD_QUERY else None
        annotate = ONBOARD_QUERY.annotate if ONBOARD_QUERY else (lambda row, _lm: row)
        sources, out = {}, {'obs': obs, 'obs_id': obs_id, 'failing': found[0]['fail']}

        def run(name, key):
            cypher, source = origin_query(name)
            if cypher is None:
                return None
            sources[name] = source
            rows = [annotate(r, self._linemap) for r in self.g.q(f'Divergence origin ({name})', cypher, obs=obs_id)]
            out[key] = rows
            return rows

        for row in run('origin_for_check', 'origin') or []:
            if row.get('n') is None:  # a query file without the n column: find the write's event number
                ns = self.origin_event(obs_id, row['line'], row['signal'], row['edge'])
                row['n'] = ns[0] if len(ns) == 1 else None
                if len(ns) > 1:
                    row['n_candidates'] = ns
        run('origin_with_guards', 'origin_guards')
        # origin_with_comb names the statement or condition where the divergence starts (kind write, comb or
        # condition) on any store; on stores without CombWrite nodes or changed guards it gives the plain rows.
        if origin_query(BEST_QUERIES[0])[0]:
            for row in run('origin_with_comb', 'best_origin') or []:
                if row.get('n') is None:
                    ns = self.origin_event(obs_id, row['written_at'])
                    row['n'] = ns[0] if len(ns) == 1 else None
                row['written_at_source'] = self.source_of(row.get('written_at'))
            if origin_query(BEST_QUERIES[1])[0]:
                run('origin_with_comb_guards', 'best_origin_guards')
        out['query_source'] = sources
        meta = self.store_meta()
        answer = self.origin_answer(obs_id, out, meta)
        if answer is None:
            lead = {'answer_lead': 'The origin query returned no row for this check.',
                    'next_step': 'Say so in one sentence, then use trace_value.'}
        else:
            lead = {'answer_lead': answer.pop('lead'), 'answer': answer}
        if meta['warnings']:
            lead['store_warnings'] = [w if len(w) <= 200 else w[:197] + '...' for w in meta['warnings'][:3]]
        # The answer first: the model reads the tool result top-down.
        return {**lead, **out}

    def store_meta(self):
        """Build warnings and folded constants from the store as opened. The agent's graph is a snapshot whose
        CaseMeta keeps only public fields, so these two lists are read here, read-only, and nothing else."""
        path = self.source_store or self.g.path
        try:
            with closing(relate.connect(str(path), read_only=True)) as db:
                rows = [plain(dict(r)) for r in db.execute(
                    'MATCH (m:CaseMeta) RETURN m.warnings AS warnings, m.folded_constants AS folded')]
        except Exception:
            rows = []
        row = rows[0] if len(rows) == 1 else {}
        return {'warnings': [str(w) for w in row.get('warnings') or []],
                'folded': [str(f) for f in row.get('folded') or []]}

    def source_of(self, line):
        if ONBOARD_QUERY is None or not self._linemap or line is None:
            return None
        return ONBOARD_QUERY.source_of(self._linemap, line)

    def origin_answer(self, obs_id, out, meta=None):
        """The one origin the answer should lead with, a ready lead sentence, and the clocked write to cite.

        Lead row: among the origin_with_comb rows, a condition first, then a combinational statement, then a write,
        each in query order (hops, edge descending, line). This order was chosen on the 40-bug matrix measured for
        docs/EVIDENCE.md: it leads with the known changed line on every check where any row names it."""
        meta = meta or {'warnings': [], 'folded': []}
        best = [r for r in out.get('best_origin') or [] if r.get('n') is not None]
        best = sorted(best, key=lambda r: LEAD_KIND_ORDER.get(r.get('kind'), len(LEAD_KIND_ORDER)))
        plain = [r for r in out.get('origin') or [] if r.get('n') is not None]
        if best:
            row = best[0]
            kind, n, at = row['kind'], row['n'], row['line']
        elif plain:
            row = plain[0]
            kind, n, at = 'write', row['n'], row['line']
        else:
            return None
        writes = self.g.q('Origin write', """
            MATCH (e:Event {obs: $obs, n: $n}) OPTIONAL MATCH (e)-[:AT]->(l:Line)
            RETURN e.signal AS signal, e.value AS value, e.ref_value AS golden, l.no AS line""", obs=obs_id, n=n)
        if not writes:
            return None
        w = writes[0]
        write = {'signal': w['signal'], 'line': w['line'], 'source': self.source_of(w['line']), 'event_n': n,
                 'value': w['value'], 'golden': w['golden']}

        def where(line, source):
            if not source:
                return f"line {line}"
            if source.rsplit(':', 1)[-1] == str(line):
                return f"`{source}`"
            return f"`{source}` (store line {line})"

        def statement(line):
            rows = self.g.q('Origin statement text', 'MATCH (l:Line {no: $no}) RETURN l.text AS text', no=line)
            return ' '.join((rows[0]['text'] or '').split()) if rows else ''

        hops = f"{row['hops']} hop{'s' if row['hops'] != 1 else ''} from the failing pin"
        answer = {'kind': kind, 'line': at, 'source': self.source_of(at), 'statement': statement(at),
                  'hops': row['hops'], 'written_to': write}
        here, reg = where(at, answer['source']), where(write['line'], write['source'])
        if kind == 'comb':
            vals = self.g.q('Combinational value at the origin', """
                MATCH (c:CombWrite {obs: $obs, signal: $signal, edge: $edge})
                RETURN c.value AS value, c.ref_value AS golden LIMIT 1""",
                obs=obs_id, signal=row['signal'], edge=row['edge'])
            value, golden = (vals[0]['value'], vals[0]['golden']) if vals else (None, None)
            answer.update(signal=row['signal'], value=value, golden=golden,
                          basis='internal reference comparison: this combinational value differs from the reference '
                                'run while every input of its statement matches it',
                          cite_note='The cited event is the clocked write of this value; the combinational line is '
                                    "derived from the graph's CombWrite record and is not itself validated.")
            values = (f"`{row['signal']}` is {value} where the reference run has {golden}" if value is not None
                      else f"`{row['signal']}` differs from the reference run")
            body = f"{here} `{answer['statement']}`: {values}; written to `{write['signal']}` at {reg}, {hops}."
        elif kind == 'condition':
            answer.update(signal=row['signal'], value=write['value'], golden=write['golden'],
                          basis='internal reference comparison: this condition took another branch than in the '
                                'reference run while the signals it reads match it',
                          cite_note='The cited event is the clocked write this condition feeds; the condition line '
                                    "is derived from the graph's recorded changed guards and is not itself "
                                    'validated.')
            body = (f"the condition at {here} `{answer['statement']}` took a different branch than in the reference "
                    f"run while the signals it reads match; it feeds the write to `{write['signal']}` at {reg} "
                    f"({write['value']} where the reference run has {write['golden']}), {hops}.")
        else:
            answer.update(signal=write['signal'], value=write['value'], golden=write['golden'],
                          basis='internal reference comparison: this write differs from the reference run while '
                                'all its recorded inputs match it')
            body = (f"{here} `{answer['statement']}`: `{write['signal']}` is {write['value']} where the reference "
                    f"run has {write['golden']}, {hops}.")
        if write['value'] is not None:
            answer['cite'] = {'kind': 'event_value', 'obs_id': obs_id, 'event_n': n, 'field': 'value',
                              'value': write['value']}
        rest = best[1:] if best else plain[1:]
        lines = []
        for r in [row, *rest]:
            text = where(r['line'], self.source_of(r['line']))
            if text not in lines:
                lines.append(text)
        if len(lines) > 1:
            answer['other_lines'] = lines[1:]
        confidence = row.get('confidence') if best else None
        if confidence in ('clean', 'tied', 'comb_unresolved') and meta['folded']:
            # The agent's snapshot drops CaseMeta.folded_constants, which the query reads; apply its rule here.
            confidence = 'partial'
        gap = None
        if confidence == 'partial':
            weak = self.g.q('Weak causes of this check', 'MATCH (o:Obs {id: $id}) RETURN o.weak_causes AS weak',
                            id=obs_id)
            gap = ('a constant the synthesiser folded away (' + ', '.join(f'`{f}`' for f in meta['folded'][:3]) + ')'
                   if meta['folded'] else
                   'memory words or unknown values in the cause tree' if weak and weak[0].get('weak')
                   else 'unknown values at the origin write')
        answer['confidence'] = confidence or 'not reported'
        answer['lead'] = confidence_lead(confidence, body, lines, gap)
        if confidence not in (None, 'clean', 'unrated'):
            answer['confidence_note'] = ('The cited value can be verified against the store; whether the named '
                                         'line is the cause is uncertain (' + confidence + ').')
        return answer

    def t_find_cause_paths(self, obs, to_line=None, to_signal=None, data_only=False, limit=3):
        if to_line is None and to_signal is None:
            return {'error': 'give to_line or to_signal'}
        limit = max(1, min(int(limit or 3), 10))
        rel = "[:CAUSED_BY {via_kind: 'data'}]" if data_only else '[:CAUSED_BY]'
        rows = self.g.q('Shortest cause paths to a line or signal', f"""
            MATCH (o:Obs {{n: $n}})-[:ROOT_EVENT]->(root:Event)
            MATCH p = (root)-{rel}->*(e:Event)
            WHERE ($sig IS NULL OR e.signal = $sig) AND ($line IS NULL OR EXISTS {{ (e)-[:AT]->(:Line {{no: $line}}) }})
            RETURN [x IN nodes(p) | x.n] AS events, length(p) AS steps ORDER BY steps ASC LIMIT $limit""",
                        n=obs, sig=to_signal, line=to_line, limit=limit)
        return {'paths': [{'events': r['events'], 'steps': self.g.events(r['events'])} for r in rows],
                'found': len(rows)}

    def t_suspicious_lines(self, limit=10):
        limit = max(1, min(int(limit or 10), 30))
        rows = self.g.q('Rank lines by Ochiai', """
            MATCH (m:CaseMeta)
            MATCH (o:Obs)-[:TOUCHES]->(l:Line)
            WITH m.fail_obs AS F, l, sum(CASE WHEN o.fail THEN 1 ELSE 0 END) AS ef,
                 sum(CASE WHEN o.fail THEN 0 ELSE 1 END) AS ep
            WHERE ef > 0
            RETURN l.no AS line, trim(l.text) AS code, ef AS failing_reads, ep AS passing_reads,
                   toFloat(ef) / sqrt(toFloat(F) * toFloat(ef + ep)) AS ochiai
            ORDER BY ochiai DESC, line ASC LIMIT $limit""", limit=limit)
        return {'lines': rows, 'note': 'Ranking is a hint for where to look first, not proof.'}

    def t_failures_sharing_line(self, line):
        rows = self.g.q('Failing checks with this line on their cause trail', """
            MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY]->*(e:Event)-[:AT]->(:Line {no: $line})
            WITH o.test AS test, collect(DISTINCT o.n) AS obs
            RETURN test, size(obs) AS failures, obs[0..10] AS sample ORDER BY failures DESC""", line=line)
        total = self.g.q('Count failing checks', 'MATCH (o:Obs {fail: true}) RETURN count(o) AS n')[0]['n']
        return {'line': line, 'by_test': rows, 'explained': sum(r['failures'] for r in rows), 'total_failing': total}

    def t_analyze_test_coverage(self, line):
        line = int(line)
        src_row = self.g.q('Read target source line', 'MATCH (l:Line {no: $line}) RETURN trim(l.text) AS code', line=line)
        code = src_row[0]['code'] if src_row else ''
        failing = self.g.q('Tests failing with line on causal trail', """
            MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY]->*(e:Event)-[:AT]->(:Line {no: $line})
            RETURN o.test AS test, count(DISTINCT o) AS failures ORDER BY failures DESC, test ASC""", line=line)
        all_tests = self.g.q('All tests pass/fail totals', """
            MATCH (o:Obs)
            RETURN o.test AS test, sum(CASE WHEN o.fail THEN 1 ELSE 0 END) AS fail_obs, count(o) AS total_obs
            ORDER BY test ASC""")
        gating = self.g.q('Control branches gating this line', """
            MATCH (e:Event)-[:AT]->(:Line {no: $line})
            MATCH (e)-[c:CAUSED_BY {via_kind: 'control'}]->(k:Event)
            RETURN c.via_line AS decision_line, k.signal AS signal, count(*) AS times
            ORDER BY times DESC LIMIT 6""", line=line)
        passing_tests = [r['test'] for r in all_tests if r['fail_obs'] == 0]
        return {
            'line': line,
            'code': code,
            'failing_tests': failing,
            'failing_count': sum(r['failures'] for r in failing),
            'passing_tests': passing_tests,
            'gating_controls': gating,
        }

    def t_run_generated_testcase(self, name, asm, description='Agent-generated targeted probe'):
        pipeline_dir = str(ROOT / 'pipeline')
        if pipeline_dir not in sys.path:
            sys.path.insert(0, pipeline_dir)
        from run_testcase import run_pico_testcase  # noqa: E402

        max_obs = self.g.q('Next obs id', 'MATCH (o:Obs) RETURN coalesce(max(o.n), -1) + 1 AS next_n')[0]['next_n']
        max_ev = self.g.q('Next event id', 'MATCH (e:Event) RETURN coalesce(max(e.n), -1) + 1 AS next_n')[0]['next_n']
        res = run_pico_testcase(
            case_id=self.case_id or 'picorv32-m01',
            name=name,
            description=description,
            asm_text=asm,
            next_obs_n=int(max_obs),
            next_event_n=int(max_ev),
        )
        res['asm'] = asm
        res['description'] = description
        ws_counts = None
        if callable(self._on_probe_persisted) and res.get('delta'):
            persisted = self._on_probe_persisted(res)
            if isinstance(persisted, dict):
                if persisted.get('delta'):
                    res['delta'] = persisted['delta']
                if persisted.get('first_fail') is not None:
                    res['first_fail'] = persisted['first_fail']
                ws_counts = persisted.get('counts')
        self.actions.append({'type': 'add_testcase', 'result': res})
        if not res['passed'] and res.get('first_fail'):
            self.actions.append({
                'type': 'select',
                'obs': res['first_fail']['obs'],
                'obs_id': res['first_fail'].get('id'),
            })
        return {
            'test': res['test'],
            'passed': res['passed'],
            'total_obs': res['total_obs'],
            'fail_obs': res['fail_obs'],
            'first_fail': res['first_fail'],
            'causal_lines': res['causal_lines'][:20],
            'elapsed_s': res['elapsed_s'],
            'workspace_counts': ws_counts,
        }

    def t_read_source(self, start, end):
        start, end = int(start), int(end)
        end = min(end, start + 59)
        rows = self.g.q('Read source lines', 'MATCH (l:Line) WHERE l.no >= $a AND l.no <= $b '
                        'RETURN l.no AS no, l.text AS text ORDER BY no', a=start, b=end)
        return {'lines': [f"{r['no']:>5}  {r['text']}" for r in rows]}

    def t_run_cypher(self, query, params=None):
        if WRITE.search(query):
            return {'error': 'read-only: this tool cannot change the graph'}
        rows = self.g.agent_query(query, params or {})
        return {'rows': rows[:MAX_ROWS], 'total_rows': len(rows), 'truncated': len(rows) > MAX_ROWS}

    # ---- page actions: recorded here, performed by the web page in order
    def t_show_failure(self, obs):
        r = self.g.q('Failure observation id', 'MATCH (o:Obs {n: $n})-[:ROOT_EVENT]->(:Event) RETURN o.id AS id', n=int(obs))
        if not r:
            raise ValueError(f'no observation {obs}')
        self.actions.append({'type': 'select', 'obs': int(obs), 'obs_id': r[0].get('id')})
        return {'ok': True, 'obs': int(obs), 'obs_id': r[0].get('id')}

    def t_show_path(self, obs, events):
        events = [int(e) for e in events]
        if not events:
            return {'error': 'empty path'}
        root = self.root(obs)
        if events[0] != root:
            events = [root] + events
        pairs = [[a, b] for a, b in zip(events, events[1:])]
        ok = self.g.q('Check the path is a chain of CAUSED_BY edges', """
            UNWIND $pairs AS p
            OPTIONAL MATCH (a:Event {n: p[0]})-[c:CAUSED_BY]->(b:Event {n: p[1]})
            RETURN p[0] AS a, p[1] AS b, c IS NOT NULL AS linked""", pairs=pairs) if pairs else []
        broken = [r for r in ok if not r['linked']]
        if broken:
            return {'error': f"not a cause path: no CAUSED_BY from {broken[0]['a']} to {broken[0]['b']}"}
        self.actions.append({'type': 'path', 'obs': int(obs), 'events': events})
        return {'ok': True, 'steps': len(events) - 1}

    def t_highlight_lines(self, lines, label=''):
        self.actions.append({'type': 'lines', 'lines': [int(x) for x in lines][:20], 'label': str(label)[:120]})
        return {'ok': True}


def tool_result_text(result):
    s = json.dumps(result, ensure_ascii=False, separators=(',', ':'))
    return s if len(s) <= 12000 else s[:12000] + '…(truncated)'
