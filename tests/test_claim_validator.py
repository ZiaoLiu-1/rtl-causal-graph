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

    def start_server(self, role='RTL', scripted=False):
        handler = type('TestHandler', (server.Handler,), {'workflow_role': role, 'scripted': scripted})
        httpd = server.FastThreadingHTTPServer(('127.0.0.1', 0), handler)
        self.addCleanup(httpd.server_close)
        self.url = f'http://127.0.0.1:{httpd.server_port}'
        thread = threading.Thread(target=httpd.serve_forever)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(httpd.shutdown)
        self.addCleanup(lambda: server._worker.submit(
            lambda: [server._invalidate_graph_cache(case) for case in ws.BUNDLED_CASE_IDS]
        ).result())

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
            self.assertEqual((row['sample_phase'], row['sample_time_ps'], row['bit_width']),
                             ('DUT post-edge sample before next posedge', 1209999, 32))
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
        self.assertEqual(json.loads(receipt), {'claim': CLAIM, 'input_source': 'manual_input', **responses[0]})
        self.assertEqual({p: ws._sha256_file(p) for p in before}, before)

    def test_m01_holdout_sampling_and_verdict_gate(self):
        self.start_server()
        case = 'picorv32-m01'
        base = BASE.with_name(f'{case}.rl')
        obs = 'p03_branches:trap:172'
        claim = {**CLAIM, 'case_id': case, 'run_id': f'run-archived-{case}', 'obs_id': obs,
                 'revision_sha': validator.ARCHIVES[case][1]}
        checks = (
            ('pre_value', '0x20', 'supported', 'VALUE_MATCH',
             'DUT preceding pre-posedge sample before event edge', 1699999),
            ('value', '0x80', 'supported', 'VALUE_MATCH',
             'DUT post-edge sample before next posedge', 1709999),
            ('ref_value', '0x08', 'supported', 'VALUE_MATCH',
             'Golden post-edge sample before next posedge', 1709999),
            ('value', '0x08', 'contradicted', 'VALUE_MISMATCH',
             'DUT post-edge sample before next posedge', 1709999),
        )
        for field, value, status, reason, phase, time_ps in checks:
            with self.subTest(field=field, value=value):
                request = {**claim, 'field': field, 'value': value}
                code, result = self.post('claim/validate', {'case': case, 'claim': request})
                self.assertEqual(code, 200)
                self.assertEqual((result['status'], result['reason']), (status, reason))
                self.assertEqual(len(result['evidence_rows']), 1)
                row = result['evidence_rows'][0]
                self.assertEqual((row['signal'], row['edge'], row['line']), ('cpu_state', 171, 1623))
                self.assertEqual((row['sample_phase'], row['sample_time_ps'], row['bit_width']),
                                 (phase, time_ps, 8))
                print(f'M01 {field}={value} {json.dumps(result, separators=(",", ":"))}', flush=True)

        pin = validator.validate(case, base, {**claim, 'event_n': 0, 'value': '0x1'})
        self.assertEqual(pin['status'], 'supported')
        self.assertEqual(pin['evidence_rows'][0]['sample_phase'],
                         'DUT pin sample before observation posedge')
        self.assertEqual(pin['evidence_rows'][0]['sample_time_ps'], 1719999)
        self.assertEqual(pin['evidence_rows'][0]['bit_width'], 1)

        path = {k: v for k, v in claim.items() if k not in ('field', 'value')}
        path.update(kind='upstream_path', path=[0, 1])
        self.assertEqual(validator.validate(case, base, path)['status'], 'supported')
        reverse = {**path, 'event_n': 0, 'path': [0, 1, 0]}
        self.assertEqual(validator.validate(case, base, reverse)['reason'], 'HOP_MISMATCH')

        code, filed = self.post('bug', {'case': case, 'obs_ids': [obs], 'actor': 'dv',
                                       'title': 'Trap pin mismatch'})
        self.assertEqual(code, 200, filed)
        workspace = ws.workspace_store_path(case, base)
        digest = ws._sha256_file(workspace)
        payload = {'case': case, 'bug_id': filed['bug']['id'], 'kind': 'confirmed_rtl_bug',
                   'actor': 'rtl', 'summary': 'Hypothesis'}
        for citation, reason in [({**claim, 'value': '0x08'}, 'VALUE_MISMATCH'),
                                 (reverse, 'HOP_MISMATCH')]:
            self.assertEqual(self.post('verdict', {**payload, 'claim': citation}),
                             (422, {'reason': reason}))
        self.assertEqual(ws._sha256_file(workspace), digest)
        state = ws.get_workflow_state(case, base)
        self.assertEqual(state['bugs'][0]['status'], 'filed')
        self.assertEqual(state['verdicts'], [])

        code, verdict = self.post('verdict', {**payload, 'claim': {**claim, 'value': '0x80'}})
        self.assertEqual(code, 200, verdict)
        state = ws.get_workflow_state(case, base)
        self.assertEqual([v['id'] for v in state['verdicts']], [verdict['verdict']['id']])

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
        self.assertEqual(self.ask(CASE, 334), (403, {'reason': 'ROLE_FORBIDDEN'}))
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

    def ask(self, case, obs_n):
        req = Request(self.url + '/api/ask',
                      json.dumps({'case': case, 'page': {'obs': obs_n},
                                  'question': 'Cite the recorded write.'}).encode(),
                      {'Content-Type': 'application/json'})
        try:
            # A cold m06 Ask builds its MCP snapshot first: about 30 s on a quiet machine.
            with urlopen(req, timeout=180) as resp:
                return resp.status, json.load(resp)
        except HTTPError as resp:
            with resp:
                return resp.code, json.load(resp)

    def test_scripted_model_claim_binds_validated_receipt_to_verdict_and_report(self):
        self.start_server(scripted=True)
        code, ask = self.ask(CASE, 334)
        self.assertEqual(code, 200, ask)
        self.assertEqual(ask['answer_kind'], 'hypothesis')
        proposal = ask['proposed_claim']
        self.assertEqual(proposal['claim'], CLAIM)
        self.assertEqual(proposal['input_source'], 'scripted_model')
        self.assertEqual(proposal['model'], 'scripted test sequence')
        validation = ask['claim_validation']
        self.assertEqual((validation['status'], validation['reason']), ('supported', 'VALUE_MATCH'))
        code, filed = self.post('bug', {'case': CASE, 'obs_ids': [OBS], 'actor': 'dv', 'title': 'Pin mismatch'})
        self.assertEqual(code, 200, filed)
        payload = {'case': CASE, 'bug_id': filed['bug']['id'], 'kind': 'confirmed_rtl_bug',
                   'actor': 'rtl', 'summary': ask['answer'], **proposal}
        self.assertEqual(self.post('verdict', {**payload, 'provenance_token': 'forged'}),
                         (422, {'reason': 'CLAIM_SOURCE_UNVERIFIED'}))
        code, verdict = self.post('verdict', payload)
        self.assertEqual(code, 200, verdict)
        expected = {'claim': CLAIM, 'input_source': 'scripted_model', 'model': proposal['model'], **validation}
        self.assertEqual(verdict['claim_receipt'], expected)
        with urlopen(self.url + f'/api/workflow/state?case={CASE}') as resp:
            state = json.load(resp)
        self.assertEqual(json.loads(state['verdicts'][0]['claim_receipt']), expected)
        with urlopen(self.url + f'/api/workflow/state?case={CASE}&view=dv') as resp:
            projected = json.load(resp)
        self.assertNotIn('claim_receipt', projected['verdicts'][0])
        self.assertNotIn('summary', projected['verdicts'][0])
        self.print_model_receipt('SUPPORTED', ask, code, verdict)

    def test_mocked_openai_wrong_and_unsupported_claims_remain_verbatim(self):
        self.start_server()
        m01 = 'picorv32-m01'
        m01_claim = {**CLAIM, 'case_id': m01, 'run_id': f'run-archived-{m01}',
                     'revision_sha': validator.ARCHIVES[m01][1], 'obs_id': 'p03_branches:trap:172'}
        path = {key: value for key, value in CLAIM.items() if key not in ('field', 'value')}
        for raw, obs_n, reason in [
            ({**CLAIM, 'value': '0x00000014'}, 334, 'VALUE_MISMATCH'),
            ({**m01_claim, 'value': '0x08'}, 221, 'VALUE_MISMATCH'),
            ({**CLAIM, 'kind': 'root_cause_proof'}, 334, 'INVALID_CLAIM'),
            ({**CLAIM, 'path': [0, 1]}, 334, 'INVALID_CLAIM'),
            ({**CLAIM, 'kind': 'upstream_path', 'path': [0, 1]}, 334, 'INVALID_CLAIM'),
            ({**CLAIM, 'revision_sha': 'wrong-revision'}, 334, 'SCOPE_UNVERIFIED'),
            ({**path, 'kind': 'upstream_path', 'event_n': 0, 'path': [0, 1, 0]}, 334, 'HOP_MISMATCH'),
        ]:
            with self.subTest(raw=raw, reason=reason):
                output = {'output': [{'type': 'function_call', 'name': 'submit_claim',
                                      'arguments': json.dumps(raw), 'call_id': 'claim-1'}]}
                end = {'output': [{'type': 'message', 'content': [
                    {'type': 'output_text', 'text': 'A diagnostic hypothesis.'}]}]}
                with patch.object(server, 'responses_call', side_effect=[output, end]) as model:
                    code, ask = self.ask(raw['case_id'], obs_n)
                self.assertEqual(code, 200, ask)
                self.assertEqual(ask['proposed_claim']['claim'], raw)
                self.assertEqual(ask['proposed_claim']['input_source'], 'live_model')
                self.assertEqual(ask['claim_validation']['reason'], reason)
                self.assertEqual(ask['answer_kind'], 'hypothesis')
                first_tools = model.call_args_list[0].args[0]['tools']
                claim_tool = next(tool for tool in first_tools if tool['name'] == 'submit_claim')
                self.assertIs(claim_tool['strict'], False)
                parameters = claim_tool['parameters']
                self.assertEqual(set(parameters['properties']) - set(parameters['required']),
                                 {'field', 'value', 'path'})
                history = model.call_args_list[1].args[0]['input']
                tool_output = next(it for it in history if it.get('type') == 'function_call_output')
                self.assertEqual(json.loads(tool_output['output']), ask['claim_validation'])
                if reason != 'VALUE_MISMATCH':
                    continue
                self.assertEqual(ask['claim_validation']['status'], 'contradicted')
                case = raw['case_id']
                base = BASE.with_name(f'{case}.rl')
                code, filed = self.post('bug', {'case': case, 'obs_ids': [raw['obs_id']],
                                               'actor': 'dv', 'title': 'Mismatch'})
                self.assertEqual(code, 200, filed)
                workspace = ws.workspace_store_path(case, base)
                digest = ws._sha256_file(workspace)
                code, refused = self.post('verdict', {
                    'case': case, 'bug_id': filed['bug']['id'], 'kind': 'confirmed_rtl_bug',
                    'actor': 'rtl', **ask['proposed_claim'],
                })
                self.assertEqual((code, refused), (422, {'reason': 'VALUE_MISMATCH'}))
                self.assertEqual(ws._sha256_file(workspace), digest)
                state = ws.get_workflow_state(case, base)
                self.assertEqual(state['bugs'][0]['status'], 'filed')
                self.assertEqual(state['verdicts'], [])
                self.print_model_receipt('REJECTED', ask, code, refused)

    @staticmethod
    def print_model_receipt(label, ask, code, response):
        proposal = {key: value for key, value in ask['proposed_claim'].items() if key != 'provenance_token'}
        print(label, json.dumps({'proposed_claim': proposal, 'claim_validation': ask['claim_validation'],
                                 'verdict_http': code, 'verdict_response': response}, separators=(',', ':')),
              flush=True)
