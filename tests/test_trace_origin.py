"""Replay diagnosis on every frozen failing observation."""
from collections import Counter
from pathlib import Path
import json
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'agent'))
import claim_validator
from tools import CaseGraph, Tools
from workspace_store import ROOT


class TraceOriginTests(unittest.TestCase):
    def test_frozen_failures(self):
        for short, count in [('m01', 37), ('m06', 68), ('m22', 53)]:
            with self.subTest(case=short):
                case = f'picorv32-{short}'
                source = ROOT / 'stores' / f'{case}.rl'
                graph = CaseGraph(source)
                try:
                    tools = Tools(graph, case_id=case)
                    fails = graph.q('All failed observations',
                                    'MATCH (o:Obs {fail: true}) RETURN o.id AS id, o.n AS n')
                    self.assertEqual(len(fails), count)
                    traces = {obs['id']: tools.t_trace_value(obs['n']) for obs in fails}
                finally:
                    graph.close()
                counts = Counter(res['verdict'] for res in traces.values())
                print(f'PYTHON REPLAY {case} {count} {json.dumps(counts, sort_keys=True)}', flush=True)
                for result in traces.values():
                    if result['verdict'] == 'reference_divergence_candidate':
                        endpoint = result['computed_at']
                        inputs = result['inputs_of_that_write']
                        self.assertIn(endpoint['kind'], ('assign', 'mem_write'))
                        self.assertIsNotNone(endpoint['line'])
                        self.assertTrue(inputs)
                        self.assertTrue(all(row['delta'] == 'same' for row in inputs))
                if short == 'm01':
                    self.assertEqual(counts['recorded_hold_dependency'], 36)
                    self.check_hold(case, source, traces['p03_branches:mem_valid:174'])
                elif short == 'm06':
                    result = traces['p03_branches:mem_addr:122']
                    self.assertEqual(result['verdict'], 'reference_divergence_candidate')
                    self.assertEqual((result['computed_at']['edge'], result['computed_at']['line']), (121, 1806))
                else:
                    result = traces['p01_alu:mem_instr:103']
                    self.assertEqual(result['verdict'], 'structural_pin_driver')
                    self.assertEqual(result['structural_pin_driver']['line'], 585)
                    matched = [i for i in result['inputs_of_that_write'] if i['line'] == 1950]
                    self.assertTrue(matched)
                    self.assertTrue(all(i['delta'] == 'same' and i['ref_value'] == '0x0' for i in matched))
                    self.assertFalse(any(r['verdict'] == 'reference_divergence_candidate'
                                         and r['computed_at']['line'] == 1950 for r in traces.values()))

    def check_hold(self, case, source, result):
        self.assertEqual(result['verdict'], 'recorded_hold_dependency')
        self.assertEqual(result['computed_at']['kind'], 'hold')
        self.assertEqual(result['path_events'], [89, 90])
        self.assertTrue(any(i['event'] == 92 and i['signal'] == 'trap' and i['edge'] == 173
                            and i['delta'] == 'different' and i['relation'] == 'control' and i['guard'] == 566
                            for i in result['inputs_of_that_write']))
        print('M01 HOLD TRACE', json.dumps(result, separators=(',', ':')), flush=True)

        scope = dict(case_id=case, run_id=f'run-archived-{case}', obs_id='p03_branches:mem_valid:174',
                     revision_sha=claim_validator.ARCHIVES[case][1])
        for claim in [
            dict(scope, kind='event_value', event_n=90, field='value', value='0x0'),
            dict(scope, kind='upstream_path', event_n=92, path=[89, 90, {'event_n': 92, 'roles': ['control']}]),
        ]:
            receipt = claim_validator.validate(case, source, claim)
            self.assertEqual(receipt['status'], 'supported', receipt)
            print('M01 HOLD CLAIM', json.dumps(receipt, separators=(',', ':')), flush=True)
