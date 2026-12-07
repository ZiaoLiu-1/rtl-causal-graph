"""Replay diagnosis on every frozen failing observation."""
from collections import Counter
from pathlib import Path
import json
import hashlib
import sys
import shutil
import tempfile
from contextlib import closing
import threading
import unittest
from unittest.mock import patch
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'agent'))
import claim_validator
import server
import workspace_store
from tools import CaseGraph, Tools
from trace_evidence import complete_statement
from tracer import Design
from workspace_store import ROOT


class TraceOriginTests(unittest.TestCase):
    def test_frozen_failures(self):
        writes_total = 0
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
                    writes = graph.q('All divergent writes', """
                        MATCH (e:Event)
                        WHERE e.delta = 'different' AND e.kind IN ['assign', 'mem_write']
                        OPTIONAL MATCH (e)-[:AT]->(l:Line)
                        RETURN e.n AS event, e.obs AS obs_id, e.kind AS kind, e.signal AS signal,
                               e.edge AS edge, e.value AS value, e.ref_value AS ref_value,
                               e.delta AS delta, l.no AS line ORDER BY e.n
                    """)
                    writes_total += len(writes)
                    context = tools.trace_archive_context(334) if short == 'm06' else None
                    candidates = []
                    for event in writes:
                        bound = context if context and event['obs_id'] == context['obs_id'] else None
                        verdict = tools.classify_trace_endpoint(event, tools.trace_inputs(event['event']), bound)
                        expected = ('reference_divergence_candidate'
                                    if short == 'm06' and event['event'] == 1 else 'divergent_dependency')
                        self.assertEqual(verdict, expected, event)
                        if verdict == 'reference_divergence_candidate':
                            candidates.append((event['obs_id'], event['event']))
                    print(f'PYTHON WRITES {case} {len(writes)} {candidates}', flush=True)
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

        self.assertEqual(writes_total, 918)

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
            self.assertFalse(complete_statement(event, rows, source))

    def test_dynamic_case_default_requires_an_audit(self):
        source = dict(enumerate([
            'always @(posedge clk) begin', '  case (sel)', '    match_value: begin',
            "      out <= 1'b0;", '    end', '    default: begin', '      out <= d;',
        ], 1))
        inputs = [dict(signal='d', relation='data', delta='same'),
                  dict(signal='sel', relation='control', guard=2, delta='same')]
        event = dict(event=1, kind='assign', signal='out', delta='different', line=7)
        result = complete_statement(event, inputs, source)
        self.assertFalse(result)
        print('dynamic case/default Python complete_statement =', result, flush=True)

    def test_http_filing_preserves_only_untouched_archive_receipt(self):
        case = 'picorv32-m06'
        base = ROOT / 'stores' / f'{case}.rl'
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(workspace_store, 'WORKSPACE_DIR', Path(tmp)))
        handler = type('ScriptedTraceHandler', (server.Handler,), {'scripted': True, 'workflow_role': 'RTL'})
        httpd = server.FastThreadingHTTPServer(('127.0.0.1', 0), handler)
        thread = threading.Thread(target=httpd.serve_forever)
        thread.start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(httpd.shutdown)
        self.addCleanup(lambda: server._worker.submit(server._invalidate_graph_cache, case).result())

        def post(endpoint, payload):
            request = Request(f'http://127.0.0.1:{httpd.server_port}/api/{endpoint}',
                              json.dumps({'case': case, **payload}).encode(),
                              {'Content-Type': 'application/json'})
            with urlopen(request, timeout=60) as response:
                return json.load(response)

        def ask():
            result = post('ask', {'page': {'obs': 334}, 'question': 'Trace this E121 write'})
            self.assertEqual(result['claim_validation']['status'], 'supported')
            return next(step['trace_evidence'] for step in result['steps'] if step['tool'] == 'trace_value')

        before = ask()
        filed = post('workflow/bug', {'actor': 'reviewer', 'obs_ids': ['p03_branches:mem_addr:122']})
        self.assertEqual(filed['bug']['id'], 'BUG-1')
        after = ask()
        self.assertEqual(before, after)
        self.assertEqual(after['verdict'], 'reference_divergence_candidate')
        self.assertEqual(len(after['inputs_of_that_write']), 3)
        self.assertEqual(after['audited_guard_receipt']['event_n'], 1)
        workspace = workspace_store.workspace_store_path(case, base)
        for label, query in {
            'event value': "MATCH (e:Event {n: 20}) SET e.value = 'tampered'",
            'parent edge': """MATCH (:Event {n: 1})-[r:CAUSED_BY]->(:Event {signal: 'decoded_imm'}) DELETE r""",
            'source line': "MATCH (l:Line {no: 1457}) SET l.text = 'tampered'",
            'AT link': 'MATCH (:Event {n: 20})-[r:AT]->(:Line) DELETE r',
        }.items():
            control = Path(tmp) / label / workspace.name
            control.parent.mkdir()
            shutil.copy2(workspace, control)
            with closing(workspace_store._require_relate().connect(str(control))) as db:
                list(db.execute(query))
                db.commit()
            with closing(CaseGraph(control)) as graph:
                self.assertIsNone(Tools(graph, case).trace_archive_context(334))
                trace = Tools(graph, case).t_trace_value(334)
            self.assertEqual(trace['verdict'], 'divergent_dependency', label)
            self.assertNotIn('audited_guard_receipt', trace, label)
            print(f'WORKSPACE CONTROL {label}: {trace["verdict"]}, has_guard_receipt=False', flush=True)

        with closing(CaseGraph(workspace, custom=True)) as graph:
            trace = Tools(graph, case).t_trace_value(334)
        self.assertEqual(trace['verdict'], 'divergent_dependency')
        self.assertNotIn('audited_guard_receipt', trace)
        print('WORKSPACE CONTROL custom: divergent_dependency, has_guard_receipt=False', flush=True)

        # Appending a probe can increment mutable counters on shared Line nodes.
        with closing(workspace_store._require_relate().connect(str(workspace))) as db:
            list(db.execute('MATCH (l:Line {no: 1806}) SET l.passing_reads = 1'))
            db.commit()
        with closing(CaseGraph(workspace)) as graph:
            preserved = Tools(graph, case).t_trace_value(334)
        self.assertEqual(preserved['audited_guard_receipt'], before['audited_guard_receipt'])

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
