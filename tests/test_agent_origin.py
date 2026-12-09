"""The Ask agent's find_origin tool and the claim retry loop, end to end against tests/openai_stub.py.

find_origin runs onboard/queries/origin_for_check.cypher and origin_with_guards.cypher (embedded copies only
when a file is missing), and origin_with_comb*.cypher whenever those files exist; the first origin_with_comb row
is the answer. The loops cover its three kinds: a write (m06, archived_suite, line 1806; UART, local_store, store
line 98 = rtl/uart_tx.v:97), a combinational statement (the shipped I2C store: line 524, clocked write 836) and a
changed condition (a small design with a planted condition change, built here with onboard/build_store.py; needs
iverilog, vvp and yosys). Also: the lead sentence for every confidence label, the lead-row rule (a condition before
nearer writes, on an I2C condition change built here) and a weak answer with a store warning (a folded parameter
constant). Stores are copied before a server starts on them.
"""
from contextlib import closing
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'agent'))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import claim_validator as validator  # noqa: E402
import tools  # noqa: E402
import workspace_store as ws  # noqa: E402
from openai_stub import OpenAIStub  # noqa: E402
from test_claim_validator_local import FAKE_KEY, Server  # noqa: E402
from test_constructs import CLOCKED_COND, COND_STIM, FOLDED, TOOLS, Built  # noqa: E402

ROOT = ws.ROOT
QUERIES = ROOT / 'onboard' / 'queries'
UART = dict(case='uart_loop-h01', store=ROOT / 'examples/uart/stores/uart_loop-h01.rl', obs_n=50,
            obs='t02_binary:m_axis_tdata:86')
I2C = ROOT / 'examples/i2c/stores/i2c_master-b01.rl'
I2C_OBS, I2C_OBS_N = 't01_write:sda_o:98', 95
M06_OBS_N = 334
QUESTION = 'Why is this output wrong?'


def copy_store(store, dest_dir):
    """The store and its .files.json line map, copied into dest_dir."""
    out = dest_dir / store.name
    shutil.copyfile(store, out)
    side = store.with_name(store.name[:-3] + '.files.json')
    if side.is_file():
        shutil.copyfile(side, dest_dir / side.name)
    return out


def comb_count(store):
    if not store.is_file():
        return 0
    with closing(ws._require_relate().connect(str(store), read_only=True)) as db:
        return ws._q(db, 'MATCH (c:CombWrite) RETURN count(c) AS c')[0]['c']


def origin_steps(ask):
    return [s for s in ask['steps'] if s['tool'] == 'find_origin']


class FindOriginToolTests(unittest.TestCase):
    """In-process, on the shipped UART store opened read-only."""

    def setUp(self):
        self.before = ws._sha256_file(UART['store'])
        self.graph = tools.CaseGraph(UART['store'], custom=True)
        self.addCleanup(self.graph.close)
        self.tools = tools.Tools(self.graph, case_id=UART['case'], source_store=UART['store'])

    def tearDown(self):
        self.assertEqual(ws._sha256_file(UART['store']), self.before)

    def test_origin_rows_from_the_query_files(self):
        res = self.tools.call('find_origin', {'obs': UART['obs_n']})
        self.assertEqual(res['query_source'], {
            name: f'file onboard/queries/{name}.cypher' for name in (
                'origin_for_check', 'origin_with_guards', 'origin_with_comb', 'origin_with_comb_guards')})
        [row] = res['origin']
        self.assertEqual((row['line'], row['source'], row['hops'], row['signal'], row['value'], row['golden']),
                         (98, 'rtl/uart_tx.v:97', 12, 'uart_inst.uart_tx_inst.data_reg', '0x125', '0x1a5'))
        self.assertEqual(res['origin_guards'][0]['guards_source'], ['rtl/uart_tx.v:89', 'rtl/uart_tx.v:86'])
        # origin_with_comb runs on every store; here its first row is the same write (kind 'write').
        self.assertEqual([(r['kind'], r['line'], r['n']) for r in res['best_origin']], [('write', 98, row['n'])])
        self.assertEqual(res['answer']['kind'], 'write')
        names = [entry['name'] for entry in self.graph.log]  # the page shows these queries
        self.assertIn('Divergence origin (origin_for_check)', names)
        self.assertIn('Divergence origin (origin_with_guards)', names)
        # The origin event belongs to the cited check: its n validates under the local scope.
        with patch.dict(validator.LOCAL_SCOPES, clear=True):
            validator.pin_local_store(UART['case'], UART['store'])
            scope = validator.citation_scope(UART['case'], UART['store'])
            claim = {'kind': 'event_value', **scope, 'obs_id': UART['obs'], 'event_n': row['n'],
                     'field': 'value', 'value': row['value']}
            res = validator.validate(UART['case'], UART['store'], claim)
        self.assertEqual((res['status'], res['reason'], res['evidence_rows'][0]['line']),
                         ('supported', 'VALUE_MATCH', 98))

    def test_embedded_copies_match_the_files_and_are_used_when_files_are_missing(self):
        for name, text in tools.EMBEDDED_QUERIES.items():
            with self.subTest(name):
                self.assertEqual(' '.join(text.split()),
                                 ' '.join(tools.ONBOARD_QUERY.load_query(QUERIES / f'{name}.cypher').split()))
        with tempfile.TemporaryDirectory() as empty, patch.object(tools, 'QUERY_DIR', Path(empty)):
            res = self.tools.call('find_origin', {'obs': UART['obs_n']})
        self.assertEqual(res['origin'][0]['line'], 98)
        self.assertTrue(all(src.startswith('embedded copy') for src in res['query_source'].values()))
        self.assertEqual(set(res['query_source']), {'origin_for_check', 'origin_with_guards'})
        self.assertEqual(res['answer']['line'], 98)  # the plain row answers when origin_with_comb is missing

    def test_no_origin_row_is_said_plainly(self):
        passing = self.graph.q('A passing check', 'MATCH (o:Obs {fail: false}) RETURN o.n AS n LIMIT 1')[0]['n']
        res = self.tools.call('find_origin', {'obs': passing})
        self.assertEqual(res['origin'], [])
        self.assertEqual(res['answer_lead'], 'The origin query returned no row for this check.')
        self.assertNotIn('answer', res)
        self.assertIn('trace_value', res['next_step'])

    def test_claim_schema_names_the_allowed_literals(self):
        spec = next(t for t in tools.SPECS if t['name'] == 'submit_claim')
        props = spec['parameters']['properties']
        self.assertEqual(props['field']['enum'], list(validator.FIELDS))
        self.assertEqual(props['kind']['enum'], ['event_value', 'upstream_path'])
        self.assertIs(spec['parameters']['additionalProperties'], False)
        self.assertIn('find_origin', [t['name'] for t in tools.SPECS])


class OriginLoopHttpTests(unittest.TestCase):
    """Server subprocesses against the stub: find_origin, then a claim on the origin event."""

    @classmethod
    def setUpClass(cls):
        cls.stub = OpenAIStub([FAKE_KEY], origin_checks={'p03_branches:mem_addr:122', UART['obs'], I2C_OBS}).start()

    @classmethod
    def tearDownClass(cls):
        cls.stub.stop()

    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.stub.bad_field_first = False

    def start(self, store=None, query_dir=None):
        srv = Server(self.tmp, store, self.stub.base_url, query_dir=query_dir)
        self.addCleanup(srv.stop)
        self.assertEqual(srv.post('/api/model/connect', {'key': FAKE_KEY})[0], 200)
        return srv

    def ask(self, srv, case, obs_n):
        code, ask = srv.post('/api/ask', {'case': case, 'page': {'obs': obs_n}, 'question': QUESTION})
        self.assertEqual(code, 200, ask)
        return ask

    def assert_loop(self, ask, line, scope_kind, lead):
        self.assertEqual([s['tool'] for s in ask['steps']], ['find_origin', 'submit_claim'])
        write = origin_steps(ask)[0]['origin_evidence']['answer']['written_to']
        self.assertEqual(write['line'], line)  # the cited event is always the clocked write
        self.assertEqual(ask['proposed_claim']['claim']['event_n'], write['event_n'])
        self.assertEqual(ask['proposed_claim']['claim']['value'], write['value'])
        validation = ask['claim_validation']
        self.assertEqual((validation['status'], validation['reason'], validation['scope']['kind']),
                         ('supported', 'VALUE_MATCH', scope_kind))
        self.assertEqual(validation['evidence_rows'][0]['line'], line)
        # The answer leads with the tool's answer_lead: the origin as file:line (or line), the statement, values.
        evidence = origin_steps(ask)[0]['origin_evidence']
        self.assertEqual(list(evidence)[:2], ['answer_lead', 'answer'])
        self.assertTrue(ask['answer'].startswith(evidence['answer_lead']), ask['answer'])
        self.assertTrue(evidence['answer_lead'].startswith(lead), evidence['answer_lead'])
        self.assertEqual(evidence['answer']['cite']['event_n'], ask['proposed_claim']['claim']['event_n'])
        return evidence

    def test_m06_origin_loop(self):
        srv = self.start()
        evidence = self.assert_loop(self.ask(srv, 'picorv32-m06', M06_OBS_N), 1806, 'archived_suite',
                                    'Divergence origin: line 1806 `reg_out <= reg_pc - decoded_imm;`: `reg_out` is '
                                    '0x00000004 where the reference run has 0x00000014, 1 hop from the failing pin.')
        self.assertEqual(evidence['answer']['kind'], 'write')

    def test_uart_origin_loop_and_claim_retry(self):
        srv = self.start(copy_store(UART['store'], self.tmp))
        evidence = self.assert_loop(self.ask(srv, UART['case'], UART['obs_n']), 98, 'local_store',
                                    "Divergence origin: `rtl/uart_tx.v:97` (store line 98) "
                                    "`data_reg <= {1'b1, s_axis_tdata & 8'h7f};`")
        self.assertIn('12 hops from the failing pin', evidence['answer_lead'])
        self.assertEqual((evidence['origin'][0]['source'], evidence['origin'][0]['hops']), ('rtl/uart_tx.v:97', 12))

        # The cheapest-model failure: the signal name in `field`. The refusal goes back to the model with the
        # allowed literals, the model resubmits, and both claims stay in the steps.
        self.stub.bad_field_first = True
        ask = self.ask(srv, UART['case'], UART['obs_n'])
        claims = [s for s in ask['steps'] if s['tool'] == 'submit_claim']
        self.assertEqual(len(claims), 2)
        self.assertEqual(claims[0]['args']['field'], 'uart_inst.uart_tx_inst.data_reg')
        self.assertEqual(claims[0]['claim_validation']['reason'], 'INVALID_FIELD')
        self.assertEqual(claims[0]['claim_validation']['allowed'], {'field': ['value', 'pre_value', 'ref_value']})
        self.assertEqual((claims[1]['args']['field'], claims[1]['claim_validation']['status']), ('value', 'supported'))
        self.assertEqual((ask['claim_validation']['status'], ask['proposed_claim']['claim']['field']),
                         ('supported', 'value'))
        self.assertTrue(ask['answer'].startswith('Divergence origin: `rtl/uart_tx.v:97` (store line 98)'))

    def test_i2c_combinational_origin_loop(self):
        srv = self.start(copy_store(I2C, self.tmp))
        ask = self.ask(srv, 'i2c_master-b01', I2C_OBS_N)
        # The combinational line leads; the clocked write at 836 is named as where it is written, and is the
        # event cited (the combinational line itself is not validated, and the answer says so).
        evidence = self.assert_loop(ask, 836, 'local_store',
                                    "Divergence origin: `rtl/i2c_master.v:524` `data_next = s_axis_data_tdata & "
                                    "8'h7f;`: `data_next` is 0x25 where the reference run has 0xa5; written to "
                                    "`data_reg` at `rtl/i2c_master.v:836`, 2 hops from the failing pin.")
        self.assertEqual((evidence['answer']['kind'], evidence['answer']['written_to']['line']), ('comb', 836))
        self.assertIn('the combinational line is derived from the graph\'s CombWrite record and is not itself '
                      'validated', ask['answer'])
        [comb] = evidence['best_origin']
        self.assertEqual((comb['line'], comb['kind'], comb['written_at'], comb['source']),
                         (524, 'comb', 836, 'rtl/i2c_master.v:524'))
        self.assertEqual(comb['n'], evidence['origin'][0]['n'])
        self.assertEqual(set(evidence['query_source']),
                         {'origin_for_check', 'origin_with_guards', 'origin_with_comb', 'origin_with_comb_guards'})


@unittest.skipUnless(TOOLS, 'iverilog, vvp and yosys are needed on PATH')
class ConditionOriginHttpTests(unittest.TestCase):
    """A planted condition change (`a > 5` -> `a > 4`) in a small clocked design, built with build_store.py."""

    def test_condition_origin_loop(self):
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (tmp / 'build').mkdir()
        built = Built(tmp / 'build', CLOCKED_COND, COND_STIM, "if (a > 4'd5) begin", "if (a > 4'd4) begin", ['q'])
        self.assertEqual(built.rc, 0, built.stdout + built.stderr)
        store = copy_store(built.store, tmp)
        with closing(ws._require_relate().connect(str(store), read_only=True)) as db:
            checks = ws._q(db, 'MATCH (o:Obs {fail: true}) RETURN o.id AS id, o.n AS n')
        first = min(checks, key=lambda c: int(c['id'].rsplit(':', 1)[1]))
        stub = OpenAIStub([FAKE_KEY], origin_checks={first['id']}).start()
        self.addCleanup(stub.stop)
        srv = Server(tmp, store, stub.base_url)
        self.addCleanup(srv.stop)
        self.assertEqual(srv.post('/api/model/connect', {'key': FAKE_KEY})[0], 200)
        code, ask = srv.post('/api/ask', {'case': store.stem, 'page': {'obs': first['n']}, 'question': QUESTION})
        self.assertEqual(code, 200, ask)
        evidence = origin_steps(ask)[0]['origin_evidence']
        found = evidence['answer']
        self.assertEqual((found['kind'], found['line']), ('condition', built.line))
        self.assertTrue(evidence['answer_lead'].startswith(
            f"Divergence origin: the condition at `rtl/t.v:{built.line}` `end else if (a > 4'd4) begin` took a different "
            "branch than in the reference run while the signals it reads match; it feeds the write to `q_reg` at "
            "`rtl/t.v:"), evidence['answer_lead'])
        self.assertTrue(ask['answer'].startswith(evidence['answer_lead']))
        self.assertIn("the condition line is derived from the graph's recorded changed guards and is not itself "
                      'validated', ask['answer'])
        validation = ask['claim_validation']
        self.assertEqual((validation['status'], validation['scope']['kind']), ('supported', 'local_store'))
        self.assertEqual(ask['proposed_claim']['claim']['event_n'], found['written_to']['event_n'])
        self.assertEqual(validation['evidence_rows'][0]['line'], found['written_to']['line'])


class ConfidenceLeadTests(unittest.TestCase):
    """The first sentence for each origin_with_comb confidence label."""

    BODY = "`rtl/x.v:7` `q <= a;`: `q` is 0x1 where the reference run has 0x0, 2 hops from the failing pin."
    LINES = ['`rtl/x.v:7`', '`rtl/x.v:9`', '`rtl/y.v:3`', '`rtl/y.v:4`']

    def lead(self, confidence, gap=None):
        return tools.confidence_lead(confidence, self.BODY, self.LINES, gap)

    def test_each_label(self):
        self.assertEqual(self.lead('clean'), 'Divergence origin: ' + self.BODY)
        self.assertEqual(self.lead('unrated'), 'Divergence origin: ' + self.BODY + ' This store was built before '
                         'confidence ratings were recorded, so this answer is not rated.')
        self.assertEqual(self.lead('tied'), 'Several lines qualify as the divergence origin (`rtl/x.v:7`, '
                         '`rtl/x.v:9`, `rtl/y.v:3` and 1 more); the graph does not single one out. First listed: '
                         + self.BODY)
        self.assertEqual(self.lead('inputs_differ'), 'Earliest recorded divergent write, not the origin: '
                         + self.BODY + ' The values this write reads already differ from the reference run, so the '
                         'change is upstream of what the graph recorded; this line is a place to start reading, not '
                         'the cause.')
        self.assertIn('could not narrow the change to one statement', self.lead('comb_unresolved'))
        self.assertIn('may be downstream of the change', self.lead('comb_unresolved'))
        self.assertEqual(self.lead('partial', 'memory words or unknown values in the cause tree'),
                         'Possible divergence origin: ' + self.BODY + ' The cause tree has a gap (memory words or '
                         'unknown values in the cause tree), so the named line may be downstream of the change.')
        for label in ('unrated', 'tied', 'inputs_differ', 'comb_unresolved', 'partial'):
            with self.subTest(label):
                self.assertTrue(any(p in self.lead(label).lower() for p in tools.HEDGE_PHRASES))
        self.assertFalse(any(p in self.lead('clean').lower() for p in tools.HEDGE_PHRASES))


@unittest.skipUnless(TOOLS, 'iverilog, vvp and yosys are needed on PATH')
class LeadRowPolicyTests(unittest.TestCase):
    """A condition change in the I2C example (line 537, `> 0` -> `> 1`), built here: for the check
    t01_write:scl_o:167 the query lists two nearer writes (831, 843) before the condition; the condition leads."""

    def test_condition_leads_over_nearer_writes_and_tied_is_said(self):
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        bug = tmp / 'c01.json'
        bug.write_text(json.dumps({'id': 'c01', 'file': 'rtl/i2c_master.v', 'line': 537, 'op': 'EDIT',
                                   'before': 'if (bit_count_reg > 0) begin', 'after': 'if (bit_count_reg > 1) begin'}))
        store = tmp / 'i2c_master-c01.rl'
        r = subprocess.run([sys.executable, str(ROOT / 'onboard' / 'build_store.py'),
                            str(ROOT / 'examples/i2c/i2c_master.json'), '--bug', str(bug), '--out', str(store)],
                           capture_output=True, text=True, timeout=600)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        graph = tools.CaseGraph(store, custom=True)
        self.addCleanup(graph.close)
        obs = graph.q('check', "MATCH (o:Obs {id: 't01_write:scl_o:167'}) RETURN o.n AS n")[0]['n']
        res = tools.Tools(graph, case_id='i2c_master-c01', source_store=store).call('find_origin', {'obs': obs})
        # the query also lists nearer writes; their number and order can differ between tool versions
        self.assertIn('write', [r['kind'] for r in res['best_origin']])
        found = res['answer']
        self.assertEqual((found['kind'], found['source'], found['confidence']),
                         ('condition', 'rtl/i2c_master.v:537', 'tied'))
        # the other tied lines (831, 843 here) can differ between tool versions; the condition line leads either way
        self.assertRegex(res['answer_lead'], r'^Several lines qualify as the divergence origin \(`rtl/i2c_master\.v:537`'
                         r'[^)]*\); the graph does not single one out\. First listed: the condition at '
                         r'`rtl/i2c_master\.v:537`')
        self.assertIn('whether the named line is the cause is uncertain (tied)', found['confidence_note'])


@unittest.skipUnless(TOOLS, 'iverilog, vvp and yosys are needed on PATH')
class WeakAnswerHttpTests(unittest.TestCase):
    """A parameter constant folded by the synthesiser (test_constructs.FOLDED): the build records the folded
    constant and a warning; the agent's snapshot drops CaseMeta, so find_origin reads both from the store and
    rates the answer partial like the query does on the store itself."""

    def test_partial_answer_with_store_warning(self):
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        (tmp / 'build').mkdir()
        built = Built(tmp / 'build', FOLDED, 'inputs: a\n1 1\n1 3\n2 5\n',
                      'assign inv = (MODE == 2) | (MODE == 3);', 'assign inv = (MODE == 1) | (MODE == 3);', ['q'])
        self.assertEqual(built.rc, 0, built.stdout + built.stderr)
        store = copy_store(built.store, tmp)
        with closing(ws._require_relate().connect(str(store), read_only=True)) as db:
            checks = ws._q(db, 'MATCH (o:Obs {fail: true}) RETURN o.id AS id, o.n AS n')
            warnings = ws._q(db, 'MATCH (m:CaseMeta) RETURN m.warnings AS w')[0]['w']
        first = min(checks, key=lambda c: int(c['id'].rsplit(':', 1)[1]))
        stub = OpenAIStub([FAKE_KEY], origin_checks={first['id']}).start()
        self.addCleanup(stub.stop)
        srv = Server(tmp, store, stub.base_url)
        self.addCleanup(srv.stop)
        self.assertEqual(srv.post('/api/model/connect', {'key': FAKE_KEY})[0], 200)
        code, ask = srv.post('/api/ask', {'case': store.stem, 'page': {'obs': first['n']}, 'question': QUESTION})
        self.assertEqual(code, 200, ask)
        evidence = origin_steps(ask)[0]['origin_evidence']
        self.assertEqual(evidence['answer']['confidence'], 'partial')
        self.assertTrue(evidence['answer_lead'].startswith('Possible divergence origin: '), evidence['answer_lead'])
        self.assertIn('The cause tree has a gap (a constant the synthesiser folded away (`inv`)), so the named line '
                      'may be downstream of the change.', evidence['answer_lead'])
        self.assertEqual(evidence['store_warnings'], warnings[:3])
        self.assertTrue(any('inv' in w for w in evidence['store_warnings']))
        # The cited value is still a real event, validated as before; the answer keeps the two apart.
        self.assertEqual(ask['claim_validation']['status'], 'supported')
        self.assertIn('The cited value can be verified against the store; whether the named line is the cause is '
                      'uncertain (partial).', ask['answer'])
        self.assertIn('Build warning: ', ask['answer'])


if __name__ == '__main__':
    unittest.main()
