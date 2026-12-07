"""Replay diagnosis on every frozen failing observation."""
from collections import Counter
from pathlib import Path
import json
import hashlib
import sys
import shutil
import tempfile
from contextlib import closing
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'agent'))
import claim_validator
from tools import CaseGraph, Tools
from trace_evidence import complete_statement
from tracer import Design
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
                print(f'PYTHON ENDPOINTS {case} ' + json.dumps({
                    obs_id: [res['computed_at']['event'], res['verdict']] for obs_id, res in traces.items()
                }, sort_keys=True), flush=True)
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
                    self.assertEqual(counts['reference_divergence_candidate'], 1)
                    self.assertEqual(traces['p07_loop:mem_addr:138']['verdict'], 'divergent_dependency')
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

    def test_missing_outer_guard_and_uppercase_operand(self):
        scenarios = [
            (['always @(posedge clk) begin', '  if (outer_en) begin', '    if (inner_en) begin',
              '      out <= d;'], ('d', 'data', None), ('inner_en', 'control', 3), ('outer_en', 'control', 2)),
            (['always @(posedge clk) begin', '  out <= a ^ B;'],
             ('a', 'data', None), ('B', 'data', None)),
            (['always @(posedge clk) begin', '  if (first) begin', '    out <= a;', '  end',
              '  else if (second) begin', '    out <= a;', '  end else begin', '    out <= a;'],
             ('a', 'data', None), ('second', 'control', 5), ('first', 'control', 2)),
            (['always @(posedge clk) begin', '  case (sel)', '    B: begin', '      out <= a;'],
             ('a', 'data', None), ('sel', 'control', 2), ('B', 'control', 2)),
        ]
        for lines, *parents in scenarios:
            event = {'line': len(lines), 'signal': 'out'}
            rows = [dict(signal=name, relation=role, guard=guard, delta='same') for name, role, guard in parents]
            source = dict(enumerate(lines, 1))
            self.assertFalse(complete_statement(event, rows[:-1], source))
            self.assertTrue(complete_statement(event, rows, source))

    def check_audited_receipt(self, tools, event, parents, context, receipt):
        self.assertEqual(receipt['supplemental_guard'],
                         {'line': 1457, 'branch': 'else', 'signal': 'resetn',
                          'value': '0x1', 'ref_value': '0x1', 'delta': 'same'})
        self.assertEqual(receipt['source'], 'paired_vcd_replay')
        self.assertEqual(receipt['edge_time_ps'], 1200000)
        self.assertEqual({row['signal'] for row in receipt['recorded_inputs']}, {'reg_pc', 'decoded_imm', 'cpu_state'})
        for trace in receipt['paired_vcd'].values():
            with (ROOT / trace['path']).open('rb') as raw:
                self.assertEqual(hashlib.file_digest(raw, 'sha256').hexdigest(), trace['sha256'])
        dut, ref = [Design((ROOT / receipt['paired_vcd'][role]['path']).parent)
                    for role in ('dut', 'reference')]
        self.assertEqual(dut.edges[120], receipt['edge_time_ps'])
        self.assertEqual(ref.edges[120], receipt['edge_time_ps'])
        for phase in ('pre_edge', 'post_edge'):
            for signal, expected in receipt['paired_vcd_' + phase].items():
                values = [int(design.val(signal, receipt[phase + '_sample_ps']), 2) for design in (dut, ref)]
                self.assertEqual(values, [int(value, 16) for value in expected])
        for wrong in (None, {**context, 'obs_id': 'p07_loop:mem_addr:138'},
                      {**context, 'case_id': 'picorv32-m22'}, {**context, 'store_sha256': '0' * 64}):
            self.assertEqual(tools.classify_trace_endpoint(event, parents, wrong), 'divergent_dependency')
        for field in ('value', 'ref_value'):
            self.assertEqual(tools.classify_trace_endpoint({**event, field: '0x00000000'}, parents, context),
                             'divergent_dependency')
        for signal in ('reg_pc', 'decoded_imm', 'cpu_state'):
            filtered = [row for row in parents if row['signal'] != signal]
            self.assertEqual(tools.classify_trace_endpoint(event, filtered, context), 'divergent_dependency')
        print('PYTHON AUDITED GUARD', json.dumps(receipt, separators=(',', ':')), flush=True)

    def test_statement_input_completeness(self):
        source = ROOT / 'stores/picorv32-m06.rl'
        scenarios = [
            ('full E121', [], 1, 'reference_divergence_candidate'),
            ('missing decoded_imm', ['decoded_imm'], 1, 'divergent_dependency'),
            ('missing reg_pc', ['reg_pc'], 1, 'divergent_dependency'),
            ('missing cpu_state', ['cpu_state'], 1, 'divergent_dependency'),
            ('control-only', ['decoded_imm', 'reg_pc'], 1, 'divergent_dependency'),
            ('real event 1795', [], 1795, 'divergent_dependency'),
        ]
        for label, missing, event_n, expected in scenarios:
            with self.subTest(label=label), tempfile.TemporaryDirectory() as directory:
                path = source
                if missing:
                    path = Path(directory) / source.name
                    shutil.copy2(source, path)
                    with closing(claim_validator.ws._require_relate().connect(str(path))) as db:
                        list(db.execute("""
                            MATCH (:Event {n: 1})-[r:CAUSED_BY]->(p:Event)
                            WHERE p.signal IN $signals DELETE r
                        """, {'signals': missing}))
                        db.commit()
                graph = CaseGraph(path)
                try:
                    tools = Tools(graph, case_id='picorv32-m06')
                    event = graph.events([event_n])[0]
                    parents = tools.trace_inputs(event_n)
                    self.assertFalse(set(missing) & {row['signal'] for row in parents})
                    if event_n == 1795:
                        self.assertEqual((event['signal'], event['edge'], event['line']), ('reg_next_pc', 144, 1560))
                        self.assertTrue(parents)
                        self.assertTrue(all(row['relation'] == 'control' for row in parents))
                    obs_n = 334 if event_n == 1 else graph.q(
                        'Resolve event fixture observation',
                        "MATCH (o:Obs {id: 'p03_branches:mem_addr:148'}) RETURN o.n AS n")[0]['n']
                    context = tools.trace_archive_context(obs_n)
                    verdict = tools.classify_trace_endpoint(event, parents, context)
                    self.assertEqual(verdict, expected)
                    if event_n == 1:
                        trace = tools.t_trace_value(334)
                        self.assertEqual(trace['computed_at']['event'], event_n)
                        self.assertEqual(trace['verdict'], verdict)
                        if not missing:
                            self.check_audited_receipt(tools, event, parents, context, trace['audited_guard_receipt'])
                        else:
                            self.assertNotIn('audited_guard_receipt', trace)
                    print(f'PYTHON MATRIX {label} {verdict}', flush=True)
                finally:
                    graph.close()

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
