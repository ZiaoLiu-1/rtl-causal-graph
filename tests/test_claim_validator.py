"""Exercise the native archive and the actual workflow HTTP write gate."""
from contextlib import closing
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'agent'))
import claim_validator as validator
import server
import workspace_store as ws


CASE = 'picorv32-m06'
BASE = ws.ROOT / 'stores' / f'{CASE}.rl'
OBS = 'p03_branches:mem_addr:122'
CLAIM = {
    'kind': 'event_value', 'case_id': CASE, 'revision_sha': validator.ARCHIVES[CASE][1],
    'run_id': f'run-archived-{CASE}', 'obs_id': OBS, 'event_n': 1,
    'field': 'value', 'value': '0x00000004',
}


class ClaimValidatorTests(unittest.TestCase):
    def setUp(self):
        self.relate = ws._require_relate()
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(ws, 'WORKSPACE_DIR', Path(temp)))

    def post(self, path, payload):
        req = Request(self.url + '/api/workflow/' + path,
                      json.dumps(payload).encode(), {'Content-Type': 'application/json'})
        try:
            with urlopen(req, timeout=20) as resp:
                return resp.status, json.load(resp)
        except HTTPError as resp:
            with resp:
                return resp.code, json.load(resp)

    def start_server(self, role='RTL'):
        handler = type('TestHandler', (server.Handler,), {'workflow_role': role})
        httpd = server.FastThreadingHTTPServer(('127.0.0.1', 0), handler)
        self.addCleanup(httpd.server_close)
        self.url = f'http://127.0.0.1:{httpd.server_port}'
        thread = threading.Thread(target=httpd.serve_forever)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(httpd.shutdown)

    def test_m06_http_accept_and_wrong_value_leave_state_unchanged(self):
        self.start_server()
        before = {p: ws._sha256_file(p) for p in BASE.parent.glob('*.rl')}
        wrong = {**CLAIM, 'value': '0x00000014'}
        responses = []
        for claim, status, reason in [(CLAIM, 'supported', 'VALUE_MATCH'),
                                      (wrong, 'contradicted', 'VALUE_MISMATCH')]:
            code, res = self.post('claim/validate', {'case': CASE, 'claim': claim})
            self.assertEqual(code, 200)
            self.assertEqual((res['status'], res['reason']), (status, reason))
            self.assertEqual(res['query_id'], 'claim.event_value.v1')
            self.assertEqual(len(res['evidence_rows']), 1)
            row = res['evidence_rows'][0]
            self.assertEqual((row['obs_n'], row['event_n'], row['edge'], row['signal'], row['line']),
                             (334, 1, 121, 'reg_out', 1806))
            self.assertEqual((row['value'], row['ref_value']), ('0x00000004', '0x00000014'))
            responses.append(res)
            print(f'VALIDATOR {json.dumps(res, separators=(",", ":"))}', flush=True)
        self.assertEqual(responses[0]['evidence_rows'], responses[1]['evidence_rows'])
        workspace = ws.workspace_store_path(CASE, BASE)
        self.assertFalse(workspace.exists())

        code, filed = self.post('bug', {'case': CASE, 'obs_ids': [OBS],
                                       'actor': 'dv', 'title': 'Pin mismatch'})
        self.assertEqual(code, 200)
        bug_id = filed['bug']['id']
        payload = {'case': CASE, 'bug_id': bug_id, 'kind': 'confirmed_rtl_bug',
                   'actor': 'rtl', 'summary': 'Hypothesis', 'claim': wrong}
        workspace_before = ws._sha256_file(workspace)
        for endpoint in ('verdict', 'counterfactual', 'fix'):
            self.assertEqual(self.post(endpoint, payload), (422, {'reason': 'VALUE_MISMATCH'}))
        self.assertEqual(ws._sha256_file(workspace), workspace_before)
        state = ws.get_workflow_state(CASE, BASE)
        self.assertEqual(state['bugs'][0]['status'], 'filed')
        self.assertEqual(state['verdicts'], [])
        self.assertEqual({p: ws._sha256_file(p) for p in before}, before)
        self.assertEqual(self.post('run', {**payload, 'passed': True, 'total_obs': 1}),
                         (422, {'reason': 'SERVER_RUN_RECEIPT_REQUIRED'}))

        code, saved = self.post('verdict', {**payload, 'claim': CLAIM})
        self.assertEqual(code, 200, saved)
        self.assertEqual(saved['bug_status'], 'confirmed')
        receipt = ws.get_workflow_state(CASE, BASE)['verdicts'][0]['claim_receipt']
        self.assertEqual(json.loads(receipt), {'claim': CLAIM, **responses[0]})
        self.assertEqual({p: ws._sha256_file(p) for p in before}, before)

    def test_scope_requires_archive_membership_not_case_test_revision_or_event_number(self):
        for case, source, claim in [
            ('picorv32-m22', BASE.with_name('picorv32-m22.rl'), CLAIM),
            (CASE, BASE.with_name('picorv32-m22.rl'), CLAIM),
            (CASE, BASE, {**CLAIM, 'obs_id': 'p03_branches:mem_addr:unknown'}),
            (CASE, BASE, {**CLAIM, 'revision_sha': 'different'}),
        ]:
            with self.subTest(case=case, source=source, claim=claim):
                self.assertEqual(validator.validate(case, source, claim)['reason'], 'SCOPE_UNVERIFIED')
        run = ws.record_regression_run(CASE, BASE, {'kind': 'probe', 'test': 'p03_branches'})
        self.assertEqual(run['run']['rtl_sha'], CLAIM['revision_sha'])
        res = validator.validate(CASE, BASE, {**CLAIM, 'run_id': run['run']['id']})
        self.assertEqual(res['reason'], 'SCOPE_UNVERIFIED')

    def test_path_checks_root_directed_hops_roles_and_line(self):
        claim = {k: v for k, v in CLAIM.items() if k not in ('field', 'value')}
        claim.update(kind='upstream_path', path=[0, {'event_n': 1, 'roles': ['data'], 'line': 1806}])
        valid = validator.validate(CASE, BASE, claim)
        self.assertEqual(valid['status'], 'supported')
        self.assertEqual([(r['source'], r['target']) for r in valid['evidence_rows'] if 'source' in r], [(0, 1)])
        for changes, reason in [
            ({'path': [0, 1, 0], 'event_n': 0}, 'HOP_MISMATCH'),
            ({'path': [1]}, 'ROOT_MISMATCH'),
            ({'path': [0, {'event_n': 1, 'roles': ['data', 'control']}]}, 'EDGE_ROLE_MISMATCH'),
            ({'path': [0, {'event_n': 1, 'line': 1807}]}, 'LINE_MISMATCH'),
        ]:
            with self.subTest(reason=reason):
                self.assertEqual(validator.validate(CASE, BASE, {**claim, **changes})['reason'], reason)

    def test_indeterminate_native_values(self):
        # In-memory graph exercises the value query with native Event.obs and each
        # distinct unknown encoding, without rewriting the frozen evidence.
        with closing(self.relate.connect(':memory:')) as db:
            ws._q(db, 'CREATE (:Obs {id: $id, n: 334, test: "p03_branches"})', {'id': OBS})
            ws._q(db, 'CREATE (:Event {n: 1, obs: $id, kind: "assign", signal: "reg_out"})', {'id': OBS})
            for value in (None, '0x0000000x', '0x0000000z', '0x0000000X'):
                with self.subTest(value=value):
                    ws._q(db, 'MATCH (e:Event) SET e.ref_value = $value', {'value': value})
                    claim = {**CLAIM, 'field': 'ref_value'}
                    res = validator.event_value(db, BASE, claim, {'obs_id': OBS, 'event_n': 1})
                    self.assertEqual(res['status'], 'insufficient_evidence')
                    self.assertEqual(res['reason'], 'INDETERMINATE_VALUE')
        for field, value, reason in [
            ('ref_value', '0x00000014', 'VALUE_MATCH'),
            ('pre_value', '0x00000004', 'VALUE_MATCH'),
            ('expected_value', '0x00000014', 'INVALID_FIELD'),
            ('value', '0x100000000', 'WIDTH_OR_PHASE_UNVERIFIED'),
            ('value', '0x0000000X', 'INDETERMINATE_VALUE'),
        ]:
            with self.subTest(field=field, value=value):
                res = validator.validate(CASE, BASE, {**CLAIM, 'field': field, 'value': value})
                self.assertEqual(res['reason'], reason)

    def test_dv_session_rejects_rtl_claims_and_projects_workflow_state(self):
        self.start_server(role='DV')
        self.assertEqual(self.post('claim/validate', {'case': CASE, 'role': 'RTL', 'claim': CLAIM}),
                         (403, {'reason': 'ROLE_FORBIDDEN'}))
        with urlopen(self.url + f'/api/workflow/state?case={CASE}&include_probes=1') as resp:
            state = json.load(resp)
        self.assertNotIn('rtl_path', state['default_revision'])
        self.assertNotIn('counterfactuals', state)
        self.assertNotIn('probes', state)
        with urlopen(self.url + f'/data/{CASE}.json') as resp:
            snapshot = json.load(resp)
        self.assertEqual(snapshot['events']['rows'], [])
        self.assertEqual(snapshot['lines']['rows'], [])
        self.assertNotIn('pre_pc', snapshot['wave']['cols'])
        self.assertIn('mem_addr', snapshot['wave']['cols'])
        with self.assertRaises(HTTPError) as denied:
            urlopen(self.url + f'/data/{CASE}.reveal.json')
        self.assertEqual(denied.exception.code, 404)
        self.assertEqual(self.post('verdict', {'case': CASE, 'claim': CLAIM}),
                         (403, {'reason': 'ROLE_FORBIDDEN'}))
