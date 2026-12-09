"""Claim Validator local_store scope: a store the server was started on, validated with the archived rules.

The shipped example stores are only opened read-only (their SHA-256 is checked before and after); every test
that starts a server, modifies a file or renames one works on a copy in a temporary directory. Archived
(m06) reason codes for the 13 adversarial probes are the ones tests/test_claim_probes.py asserts; the extra
probes are run on m06 here too and must give the same (status, reason) on the local stores.
"""
from contextlib import closing
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'agent'))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import claim_validator as validator  # noqa: E402
import server  # noqa: E402
import workspace_store as ws  # noqa: E402
from openai_stub import OpenAIStub  # noqa: E402

ROOT = ws.ROOT
FAKE_KEY = 'sk-test-local-scope-not-real-73c2'
M06 = 'picorv32-m06'
M06_STORE = ROOT / 'stores' / f'{M06}.rl'
M06_CLAIM = {
    'kind': 'event_value', 'case_id': M06, 'revision_sha': validator.ARCHIVES[M06][1],
    'run_id': f'run-archived-{M06}', 'obs_id': 'p03_branches:mem_addr:122', 'event_n': 0,
    'field': 'value', 'value': '0x00000004',
}
M06_DESIGN = dict(case=M06, obs='p03_branches:mem_addr:122', other_obs='p03_branches:mem_addr:126',
                  value='0x00000004', golden='0x00000014', hop_line=1806, hop_role='data')
DESIGNS = {
    'uart': dict(case='uart_loop-h01', store=ROOT / 'examples/uart/stores/uart_loop-h01.rl',
                 obs='t02_binary:m_axis_tdata:86', other_obs='t02_binary:m_axis_tdata:182',
                 value='0x25', golden='0xa5', hop_line=240, hop_role='data'),
    'i2c': dict(case='i2c_master-b01', store=ROOT / 'examples/i2c/stores/i2c_master-b01.rl',
                obs='t01_write:sda_o:98', other_obs='t01_write:sda_t:98',
                value='0x0', golden='0x1', hop_line=861, hop_role='data'),
}
UNVERIFIED = ('insufficient_evidence', 'SCOPE_UNVERIFIED')


def first_event(store, obs_id):
    with closing(ws._require_relate().connect(str(store), read_only=True)) as db:
        return ws._q(db, 'MATCH (e:Event {obs: $o}) RETURN min(e.n) AS n', {'o': obs_id})[0]['n']


def obs_number(store, obs_id):
    with closing(ws._require_relate().connect(str(store), read_only=True)) as db:
        return ws._q(db, 'MATCH (o:Obs {id: $o}) RETURN o.n AS n', {'o': obs_id})[0]['n']


def value_claim(design, scope):
    return {'kind': 'event_value', **scope, 'obs_id': design['obs'], 'event_n': 0,
            'field': 'value', 'value': design['value']}


def path_claim(claim, event_n, path):
    base = {k: v for k, v in claim.items() if k not in ('field', 'value')}
    return {**base, 'kind': 'upstream_path', 'event_n': event_n, 'path': path}


def value_probes(d, other_event, other_run):
    """The 7 value probes of test_claim_probes.py, with the (status, reason) observed on m06."""
    return [
        ('golden value claimed as DUT value', {'value': d['golden']}, ('contradicted', 'VALUE_MISMATCH')),
        ('value wider than the signal', {'value': '0x1' + '0' * 12},
         ('insufficient_evidence', 'WIDTH_OR_PHASE_UNVERIFIED')),
        ('x digits', {'value': '0xxxxxxxxx'}, ('insufficient_evidence', 'INDETERMINATE_VALUE')),
        ('event of this obs cited under another obs', {'obs_id': d['other_obs']},
         ('insufficient_evidence', 'EVENT_UNVERIFIED')),
        ('event of another obs cited under this obs', {'event_n': other_event},
         ('insufficient_evidence', 'EVENT_UNVERIFIED')),
        ('wrong run id', {'run_id': other_run}, UNVERIFIED),
        ('boolean event number', {'event_n': True}, ('insufficient_evidence', 'INVALID_CLAIM')),
    ]


def path_probes(claim, other_event):
    """The 6 path probes of test_claim_probes.py, with the (status, reason) observed on m06."""
    return [
        ('empty path', path_claim(claim, 0, []), ('insufficient_evidence', 'INVALID_PATH')),
        ('reversed hop', path_claim(claim, 0, [1, 0]), ('contradicted', 'ROOT_MISMATCH')),
        ('duplicated node', path_claim(claim, 1, [0, 0, 1]), ('contradicted', 'HOP_MISMATCH')),
        ('wrong edge role', path_claim(claim, 1, [0, {'event_n': 1, 'roles': ['nonexistent']}]),
         ('contradicted', 'EDGE_ROLE_MISMATCH')),
        ('skipped hop through another obs event', path_claim(claim, 1, [0, other_event, 1]),
         ('contradicted', 'HOP_MISMATCH')),
        ('path ending in another obs event', path_claim(claim, other_event, [0, other_event]),
         ('contradicted', 'HOP_MISMATCH')),
    ]


def extra_probes(claim):
    """More claim shapes; the expected result is whatever m06 gives (checked in test_extra_probe_parity)."""
    return [
        ('space-padded value', {**claim, 'value': ' ' + claim['value']}),
        ('negated value', {**claim, 'value': '-' + claim['value']}),
        ('value as a number', {**claim, 'value': int(claim['value'], 16)}),
        ('zero-padded value (same number)', {**claim, 'value': '0x000' + claim['value'][2:]}),
        ('unknown extra key', {**claim, 'note': 'trust me'}),
        ('event number as a string', {**claim, 'event_n': '0'}),
        ('event number out of range', {**claim, 'event_n': 2 ** 63}),
        ('non-value field', {**claim, 'field': 'expected_value'}),
        ('unknown kind', {**claim, 'kind': 'root_cause_proof'}),
        ('path on an event_value claim', {**claim, 'path': [0, 1]}),
        ('obs id as a number', {**claim, 'obs_id': 50}),
        ('path step with an unknown key', path_claim(claim, 1, [0, {'event_n': 1, 'why': 'x'}])),
        ('path with a wrong line', path_claim(claim, 1, [0, {'event_n': 1, 'line': 1}])),
        ('path with roles on the root', path_claim(claim, 1, [{'event_n': 0, 'roles': ['data']}, 1])),
    ]


class LocalScopeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        ws._require_relate()
        cls.shipped = {d['store']: ws._sha256_file(d['store']) for d in DESIGNS.values()}
        cls.shipped[M06_STORE] = ws._sha256_file(M06_STORE)
        for d in DESIGNS.values():
            d['other_event'] = first_event(d['store'], d['other_obs'])
            d['obs_n'] = obs_number(d['store'], d['obs'])
        M06_DESIGN['other_event'] = first_event(M06_STORE, M06_DESIGN['other_obs'])

    @classmethod
    def tearDownClass(cls):
        for path, digest in cls.shipped.items():
            assert ws._sha256_file(path) == digest, f'{path} changed'

    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(ws, 'WORKSPACE_DIR', self.tmp / 'workspace'))
        self.enterContext(patch.dict(validator.LOCAL_SCOPES, clear=True))

    def pin(self, design, source=None):
        source = source or design['store']
        pin = validator.pin_local_store(design['case'], source)
        self.assertIsNotNone(pin)
        return pin, validator.citation_scope(design['case'], source)

    def copy(self, source, name):
        dest = self.tmp / name
        shutil.copyfile(source, dest)
        return dest

    def check(self, design, claim, source=None):
        return validator.validate(design['case'], source or design['store'], claim)

    # ------------------------------------------------------------------------------------------ true claims
    def test_true_claims_are_supported_with_the_local_label(self):
        for name, d in DESIGNS.items():
            with self.subTest(name):
                pin, scope = self.pin(d)
                self.assertEqual(pin['store_sha256'], self.shipped[d['store']])
                self.assertEqual(scope, {'case_id': d['case'], 'revision_sha': pin['revision_sha'],
                                         'run_id': f'run-local-{pin["store_sha256"]}'})
                self.assertEqual(pin['revision_sha'], validator.store_line_sha(d['store']))
                claim = value_claim(d, scope)
                res = self.check(d, claim)
                self.assertEqual((res['status'], res['reason']), ('supported', 'VALUE_MATCH'))
                self.assertEqual(res['scope']['kind'], 'local_store')
                self.assertEqual(res['scope']['store_sha256'], self.shipped[d['store']])
                self.assertIn('Not part of the archived suite', res['scope']['note'])
                row = res['evidence_rows'][0]
                self.assertEqual((row['event_n'], row['kind'], row['value']), (0, 'pin_mismatch', d['value']))
                self.assertEqual(row['width_source'], 'recorded hex digits')
                path = path_claim(claim, 1, [0, {'event_n': 1, 'roles': [d['hop_role']], 'line': d['hop_line']}])
                res = self.check(d, path)
                self.assertEqual((res['status'], res['reason'], res['scope']['kind']),
                                 ('supported', 'PATH_MATCH', 'local_store'))
                for field in ('pre_value', 'ref_value'):
                    res = self.check(d, {**claim, 'field': field, 'value': row[field]})
                    self.assertEqual((res['status'], res['reason']), ('supported', 'VALUE_MATCH'))

    def test_local_width_needs_agreeing_recorded_digits(self):
        # In-memory graph, as in test_claim_validator.test_indeterminate_native_values.
        d = DESIGNS['uart']
        pin, scope = self.pin(d)
        claim = value_claim(d, scope)
        with closing(ws._require_relate().connect(':memory:')) as db:
            ws._q(db, 'CREATE (:Obs {id: $id, n: 50, test: "t02_binary"})', {'id': d['obs']})
            ws._q(db, 'CREATE (:Event {n: 0, obs: $id, kind: "assign", signal: "s", value: "0x25", '
                      'pre_value: "0x000", ref_value: "0xa5"})', {'id': d['obs']})
            res = validator.event_value(db, d['store'], claim, {'obs_id': d['obs'], 'event_n': 0}, scope=pin)
            self.assertEqual(res['reason'], 'WIDTH_OR_PHASE_UNVERIFIED')
            ws._q(db, 'MATCH (e:Event) SET e.pre_value = "0x00", e.kind = "other"')
            res = validator.event_value(db, d['store'], claim, {'obs_id': d['obs'], 'event_n': 0}, scope=pin)
            self.assertEqual(res['reason'], 'WIDTH_OR_PHASE_UNVERIFIED')  # same kinds as archived only
            ws._q(db, 'MATCH (e:Event) SET e.kind = "assign"')
            res = validator.event_value(db, d['store'], claim, {'obs_id': d['obs'], 'event_n': 0}, scope=pin)
            self.assertEqual((res['reason'], res['evidence_rows'][0]['bit_width']), ('VALUE_MATCH', 8))

    def test_archived_results_carry_the_archived_label(self):
        res = validator.validate(M06, M06_STORE, {**M06_CLAIM, 'event_n': 1})
        self.assertEqual((res['status'], res['reason']), ('supported', 'VALUE_MATCH'))
        self.assertEqual(res['scope']['kind'], 'archived_suite')
        self.assertEqual(res['scope']['store_sha256'], validator.ARCHIVES[M06][0])

    # ------------------------------------------------------------------------------------- the 13 probes
    def test_the_13_m06_probes_give_the_same_reasons_on_local_stores(self):
        for name, d in DESIGNS.items():
            pin, scope = self.pin(d)
            claim = value_claim(d, scope)
            other_run = 'run-local-' + self.shipped[DESIGNS['i2c' if name == 'uart' else 'uart']['store']]
            probes = [(p, {**claim, **change}, want) for p, change, want in
                      value_probes(d, d['other_event'], other_run)]
            probes += path_probes(claim, d['other_event'])
            self.assertEqual(len(probes), 13)
            for probe, bad, want in probes:
                with self.subTest(design=name, probe=probe):
                    res = self.check(d, bad)
                    self.assertNotEqual(res['status'], 'supported')
                    self.assertEqual((res['status'], res['reason']), want)
                    if want != UNVERIFIED:
                        self.assertEqual(res['scope']['kind'], 'local_store')
            with self.subTest(design=name, probe='path with a missing hop (0 -> 2 without 1)'):
                # In both stores the root's only CAUSED_BY child is event 1, and 1 -> 2 is recorded.
                self.assertEqual(self.check(d, path_claim(claim, 2, [0, 1, 2]))['status'], 'supported')
                self.assertEqual(self.check(d, path_claim(claim, 2, [0, 2]))['reason'], 'HOP_MISMATCH')

    def test_extra_probe_parity_with_m06(self):
        m06 = {probe: validator.validate(M06, M06_STORE, claim) for probe, claim in extra_probes(M06_CLAIM)}
        for name, d in DESIGNS.items():
            _, scope = self.pin(d)
            for probe, claim in extra_probes(value_claim(d, scope)):
                with self.subTest(design=name, probe=probe):
                    res = self.check(d, claim)
                    self.assertEqual((res['status'], res['reason']), (m06[probe]['status'], m06[probe]['reason']))
                    if probe != 'zero-padded value (same number)':
                        self.assertNotEqual(res['status'], 'supported')

    # ------------------------------------------------------------------------------------------ scope attacks
    def test_scope_attacks(self):
        uart, i2c = DESIGNS['uart'], DESIGNS['i2c']
        i2c_pin = validator.pin_local_store(i2c['case'], i2c['store'])
        pin, scope = self.pin(uart)
        claim = value_claim(uart, scope)
        self.assertEqual(self.check(uart, claim)['status'], 'supported')
        attacks = [
            ('run id with another store hash', {**claim, 'run_id': i2c_pin['run_id']}),
            ('revision of another store', {**claim, 'revision_sha': i2c_pin['revision_sha']}),
            ('archived run id', {**claim, 'run_id': f'run-archived-{uart["case"]}'}),
            ('archived revision of m06', {**claim, 'revision_sha': validator.ARCHIVES[M06][1]}),
            ('archived scope fields as the page used to send them', {**claim, 'revision_sha': '',
                                                                      'run_id': f'run-archived-{uart["case"]}'}),
            ('store hash as revision', {**claim, 'revision_sha': pin['store_sha256']}),
            ('another case id', {**claim, 'case_id': i2c['case']}),
            ('obs not in this store', {**claim, 'obs_id': i2c['obs']}),
        ]
        for name, bad in attacks:
            with self.subTest(name):
                self.assertEqual(self.check(uart, bad)['reason'], 'SCOPE_UNVERIFIED')
        with self.subTest('the pinned case pointed at another file'):
            self.assertEqual(validator.validate(uart['case'], i2c['store'], claim)['reason'], 'SCOPE_UNVERIFIED')
        with self.subTest('m06 claim on the archived scope with local pins'):
            self.assertEqual(validator.validate(M06, M06_STORE, {**M06_CLAIM, **scope, 'case_id': M06})['reason'],
                             'SCOPE_UNVERIFIED')
        with self.subTest('no pin: a store the server was not started on'):
            validator.LOCAL_SCOPES.clear()
            self.assertEqual(self.check(uart, claim)['reason'], 'SCOPE_UNVERIFIED')

    def test_store_modified_after_start(self):
        uart = DESIGNS['uart']
        copy = self.copy(uart['store'], 'uart_loop-h01.rl')
        _, scope = self.pin(uart, copy)
        claim = value_claim(uart, scope)
        self.assertEqual(self.check(uart, claim, copy)['status'], 'supported')
        original = copy.read_bytes()
        for name, change in [('one byte appended', original + b'\0'),
                             ('replaced by another store', DESIGNS['i2c']['store'].read_bytes())]:
            with self.subTest(name):
                copy.write_bytes(change)
                self.assertEqual(self.check(uart, claim, copy)['reason'], 'SCOPE_UNVERIFIED')
        copy.write_bytes(original)
        self.assertEqual(self.check(uart, claim, copy)['status'], 'supported')
        # Changed between the scope check and the final re-hash.
        real = ws._sha256_file
        calls = []

        def flip(path):
            calls.append(path)
            return real(path) if len(calls) < 2 else '0' * 64
        with patch.object(ws, '_sha256_file', side_effect=flip):
            self.assertEqual(self.check(uart, claim, copy)['reason'], 'SCOPE_UNVERIFIED')

    def test_local_store_under_a_bundled_case_id(self):
        uart = DESIGNS['uart']
        renamed = self.copy(uart['store'], f'{M06}.rl')
        self.assertIsNone(validator.pin_local_store(M06, renamed))
        self.assertEqual(validator.LOCAL_SCOPES, {})
        line_sha = validator.store_line_sha(renamed)
        store_sha = ws._sha256_file(renamed)
        for name, claim in [
            ('archived pins', {**M06_CLAIM, 'obs_id': uart['obs'], 'value': uart['value']}),
            ('local-style pins', {**M06_CLAIM, 'obs_id': uart['obs'], 'value': uart['value'],
                                  'revision_sha': line_sha, 'run_id': f'run-local-{store_sha}'}),
        ]:
            with self.subTest(name):
                self.assertEqual(validator.validate(M06, renamed, claim)['reason'], 'SCOPE_UNVERIFIED')
                # Even a pin forced into the table is ignored for a bundled case id.
                with patch.dict(validator.LOCAL_SCOPES, {M06: dict(
                        kind='local_store', case_id=M06, store_path=str(renamed.resolve()),
                        store_sha256=store_sha, revision_sha=line_sha, run_id=f'run-local-{store_sha}',
                        revision_id='rev-custom-x')}):
                    self.assertEqual(validator.validate(M06, renamed, claim)['reason'], 'SCOPE_UNVERIFIED')
        with self.subTest('bundled case id pointed at a local store'):
            self.assertEqual(validator.validate(M06, uart['store'], M06_CLAIM)['reason'], 'SCOPE_UNVERIFIED')
        with self.subTest('the server reports no scope for it'):
            overlay = {'id': M06, 'store': renamed, 'claim_scope': None}
            with patch.object(server, '_custom_overlay', overlay):
                self.assertIsNone(server.claim_scope_status()['kind'])
                self.assertIsNone(validator.citation_scope(M06, renamed))

    def test_bundled_store_copied_and_opened_as_local(self):
        copy = self.copy(M06_STORE, 'm06-copy.rl')
        d = {**M06_DESIGN, 'case': 'm06-copy'}
        pin, scope = self.pin(d, copy)
        self.assertEqual(pin['store_sha256'], validator.ARCHIVES[M06][0])
        self.assertNotEqual(pin['revision_sha'], validator.ARCHIVES[M06][1])
        for name, fields in [('archived pins', {'revision_sha': validator.ARCHIVES[M06][1],
                                                 'run_id': f'run-archived-{M06}'}),
                             ('archived run id', {'run_id': f'run-archived-{M06}'}),
                             ('archived case id', {'case_id': M06})]:
            with self.subTest(name):
                claim = {**value_claim(d, scope), **fields}
                self.assertEqual(self.check(d, claim, copy)['reason'], 'SCOPE_UNVERIFIED')
        with self.subTest('its own pins: supported, labelled local, never archived'):
            res = self.check(d, value_claim(d, scope), copy)
            self.assertEqual((res['status'], res['scope']['kind']), ('supported', 'local_store'))

    def test_bug_binding_for_local_store(self):
        uart = DESIGNS['uart']
        copy = self.copy(uart['store'], 'uart_loop-h01.rl')
        _, scope = self.pin(uart, copy)
        claim = value_claim(uart, scope)
        self.assertEqual(validator.validate(uart['case'], copy, claim, bug_id='bug-none')['reason'],
                         'SCOPE_UNVERIFIED')
        bug = ws.create_bug(uart['case'], copy, {'obs_ids': [uart['obs']], 'actor': 'dv', 'title': 't',
                                                 'role': 'DV'})['bug']['id']
        other = ws.create_bug(uart['case'], copy, {'obs_ids': [uart['other_obs']], 'actor': 'dv',
                                                   'title': 'u', 'role': 'DV'})['bug']['id']
        self.assertEqual(validator.validate(uart['case'], copy, claim, bug_id=bug)['status'], 'supported')
        for bad in ('bug-none', other):
            with self.subTest(bad):
                self.assertEqual(validator.validate(uart['case'], copy, claim, bug_id=bad)['reason'],
                                 'SCOPE_UNVERIFIED')


# ------------------------------------------------------------------------------------------------ over HTTP
LAUNCH = ('import sys, pathlib; sys.path.insert(0, {agent!r}); import workspace_store; '
          'workspace_store.WORKSPACE_DIR = pathlib.Path({ws!r}); import tools; '
          'tools.QUERY_DIR = pathlib.Path({queries!r}); import server; '
          'sys.argv = ["server.py"] + {argv!r}; server.main()')


class Server:
    def __init__(self, workdir, store, base_url, scripted=False, query_dir=None):
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            self.port = s.getsockname()[1]
        argv = ['--host', '127.0.0.1', '--port', str(self.port)] + (['--store', str(store)] if store else [])
        argv += ['--scripted'] if scripted else []
        env = {k: v for k, v in os.environ.items() if not k.startswith('OPENAI_')}
        env.update(OPENAI_BASE_URL=base_url, TMPDIR=str(workdir), PYTHONDONTWRITEBYTECODE='1')
        code = LAUNCH.format(agent=str(ROOT / 'agent'), ws=str(workdir / 'workspace'), argv=argv,
                             queries=str(query_dir or ROOT / 'onboard' / 'queries'))
        self.log = open(workdir / f'server-{self.port}.log', 'wb')
        self.proc = subprocess.Popen([sys.executable, '-c', code], cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                                     stdout=self.log, stderr=subprocess.STDOUT, start_new_session=True)
        deadline = time.time() + 120
        while True:
            try:
                if self.get('/api/status')[0] == 200:
                    return
            except OSError:
                pass
            if self.proc.poll() is not None or time.time() > deadline:
                self.stop()
                raise RuntimeError(Path(self.log.name).read_text()[-800:])
            time.sleep(0.2)

    def request(self, method, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        req = Request(f'http://127.0.0.1:{self.port}{path}', data, {'Content-Type': 'application/json'},
                      method=method)
        try:
            with urlopen(req, timeout=120) as resp:
                return resp.status, json.load(resp)
        except HTTPError as resp:
            with resp:
                return resp.code, json.load(resp)

    def get(self, path):
        return self.request('GET', path)

    def post(self, path, body):
        return self.request('POST', path, body)

    def stop(self):
        try:
            os.killpg(self.proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            self.proc.wait(10)
        except subprocess.TimeoutExpired:
            os.killpg(self.proc.pid, signal.SIGKILL)
            self.proc.wait(10)
        self.log.close()


class LocalScopeHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.stub = OpenAIStub([FAKE_KEY], origin_checks=()).start()  # one claim on the root event
        LocalScopeTests.setUpClass()

    @classmethod
    def tearDownClass(cls):
        cls.stub.stop()
        LocalScopeTests.tearDownClass()

    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def start(self, design, scripted=False):
        store = self.tmp / design['store'].name
        shutil.copyfile(design['store'], store)
        srv = Server(self.tmp, store, self.stub.base_url, scripted=scripted)
        self.addCleanup(srv.stop)
        return srv, store

    def test_model_ask_on_uart_validates_under_the_local_scope(self):
        d = DESIGNS['uart']
        srv, store = self.start(d)
        digest = ws._sha256_file(store)
        code, status = srv.get('/api/status')
        self.assertEqual(code, 200)
        scope = status['claim_scope']
        self.assertEqual((scope['kind'], scope['case_id'], scope['store_sha256'], scope['run_id']),
                         ('local_store', d['case'], digest, f'run-local-{digest}'))
        self.assertEqual(srv.post('/api/model/connect', {'key': FAKE_KEY})[0], 200)
        code, ask = srv.post('/api/ask', {'case': d['case'], 'page': {'obs': d['obs_n']},
                                          'question': 'Cite the recorded write.'})
        self.assertEqual(code, 200, ask)
        proposal, validation = ask['proposed_claim'], ask['claim_validation']
        self.assertEqual(proposal['claim'], {'case_id': d['case'], 'revision_sha': scope['revision_sha'],
                                             'run_id': scope['run_id'], 'obs_id': d['obs'], 'kind': 'event_value',
                                             'event_n': 0, 'field': 'value', 'value': d['value']})
        self.assertEqual((validation['status'], validation['reason']), ('supported', 'VALUE_MATCH'))
        self.assertEqual((validation['scope']['kind'], validation['scope']['store_sha256']),
                         ('local_store', digest))
        code, state = srv.get(f'/api/workflow/state?case={d["case"]}')
        self.assertEqual(state['citation_scope']['run_id'], scope['run_id'])
        self.assertEqual(state['citation_scope']['kind'], 'local_store')

        code, filed = srv.post('/api/workflow/bug', {'case': d['case'], 'obs_ids': [d['obs']], 'actor': 'dv',
                                                     'title': 'local'})
        self.assertEqual(code, 200, filed)
        payload = {'case': d['case'], 'bug_id': filed['bug']['id'], 'kind': 'confirmed_rtl_bug',
                   'actor': 'rtl', 'summary': ask['answer']}
        false_claim = {**proposal['claim'], 'value': d['golden']}
        self.assertEqual(srv.post('/api/workflow/verdict', {**payload, 'claim': false_claim}),
                         (422, {'reason': 'VALUE_MISMATCH'}))
        code, saved = srv.post('/api/workflow/verdict', {**payload, **proposal})
        self.assertEqual(code, 200, saved)
        self.assertEqual(saved['claim_receipt']['scope']['kind'], 'local_store')
        code, state = srv.get(f'/api/workflow/state?case={d["case"]}')
        receipt = json.loads(state['verdicts'][0]['claim_receipt'])
        self.assertEqual((receipt['status'], receipt['scope']['kind'], receipt['scope']['store_sha256']),
                         ('supported', 'local_store', digest))

        with store.open('ab') as f:  # the store changes after the server pinned it
            f.write(b'\0')
        code, res = srv.post('/api/workflow/claim/validate', {'case': d['case'], 'claim': proposal['claim']})
        self.assertEqual((code, res['reason']), (200, 'SCOPE_UNVERIFIED'))
        self.assertEqual(srv.post('/api/workflow/verdict', {**payload, **proposal}),
                         (422, {'reason': 'SCOPE_UNVERIFIED'}))

    def test_scripted_ask_on_i2c_validates_under_the_local_scope(self):
        d = DESIGNS['i2c']
        srv, store = self.start(d, scripted=True)
        code, ask = srv.post('/api/ask', {'case': d['case'], 'page': {'obs': d['obs_n']}, 'question': 'Trace it.'})
        self.assertEqual(code, 200, ask)
        claim, validation = ask['proposed_claim']['claim'], ask['claim_validation']
        self.assertEqual(ask['proposed_claim']['input_source'], 'scripted_model')
        self.assertTrue(claim['run_id'].startswith('run-local-'))
        self.assertEqual((validation['status'], validation['reason'], validation['scope']['kind']),
                         ('supported', 'VALUE_MATCH', 'local_store'))
        self.assertEqual(validation['scope']['store_sha256'], ws._sha256_file(store))


if __name__ == '__main__':
    unittest.main()
