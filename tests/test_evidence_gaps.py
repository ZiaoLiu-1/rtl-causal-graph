"""Regression fixtures for bit-level and uncertain slice provenance."""
from itertools import permutations
import json
import sys
from pathlib import Path
import subprocess
import tempfile
import unittest

from tests.test_slicer_semantics import ENABLE, MEMORY, X_MUX, X_PMUX, build, bits, input_edge, only, required_edge, value
from vcdlib import read_vcd
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "agent"))


SHARED_BUS = """module t(input clk, hi, lo, p, n, output [2:0] observed);
  reg [1:0] q, direct; reg deep;
  always @(posedge clk) q <= {hi,lo};
  always @(posedge clk) direct <= q;
  always @(posedge clk) deep <= q[0] ? p : n;
  assign observed = LAYOUT;
endmodule
"""


class EvidenceGapsTests(unittest.TestCase):
    def directory(self):
        return Path(self.enterContext(tempfile.TemporaryDirectory(prefix='evidence-gaps-')))

    def deletion_control(self, graph, check):
        edge = check(graph)
        with self.assertRaises(AssertionError):
            check({**graph, 'edges': graph['edges'] - {edge}})

    def test_shared_register_control_is_bit_exact(self):
        pins = dict(hi=0, lo=1, p=1, n=0)
        for layout, deep_bit, expected in [
            ('{deep,direct}', 2, ('101', '111')), ('{direct,deep}', 0, ('011', '111')),
        ]:
            tmp = self.directory()
            design, slicer = build(tmp, SHARED_BUS.replace('LAYOUT', layout), dict.fromkeys(pins, 1),
                                   [pins] * 4)
            (tmp / 'bench.v').write_text(f"""module bench;
  reg clk=0, hi=0;
  wire [2:0] obs;
  t dut(clk,hi,1'b1,1'b1,1'b0,obs);
  always #5 clk=~clk;
  initial begin
    repeat(2) @(posedge clk); #1; $display("%b %b",obs,obs[{deep_bit}]);
    hi=1;
    repeat(2) @(posedge clk); #1; $display("%b %b",obs,obs[{deep_bit}]);
    $finish;
  end
endmodule
""")
            subprocess.run(['iverilog', '-g2012', '-s', 'bench', '-o', 'counter', 'bench.v', 'project.v'],
                           cwd=tmp, check=True)
            actual = subprocess.check_output(['vvp', 'counter'], cwd=tmp, text=True).splitlines()[:2]
            self.assertEqual(actual, [f'{bus} 1' for bus in expected])
            time = design.edges[2] - 1
            self.assertEqual(value(design, 'observed', time), int(expected[0], 2))
            baseline = None
            for order in [*permutations(range(3)), (deep_bit,)]:
                with self.subTest(layout=layout, order=order):
                    selected = [bits(design, 'observed')[i] for i in order]
                    plain = slicer.slice(selected, time)
                    self.assertFalse(slicer.truncated)
                    traced = slicer.slice(selected, time, record=True)
                    self.assertFalse(slicer.truncated)
                    self.assertEqual(plain, traced)
                    if len(order) == 3:
                        if baseline is None:
                            baseline = traced
                        self.assertEqual(traced, baseline)

                    def check(graph):
                        deep = only(graph, 'deep write', kind='assign', reg='deep', k=1)
                        todo, seen, inputs = [deep], {deep}, set()
                        while todo:
                            source = todo.pop()
                            row = graph['nodes'][source]
                            if row['kind'] == 'input':
                                inputs.add(row['signal'])
                            for a, b, _ in graph['edges']:
                                if a == source and b not in seen:
                                    seen.add(b)
                                    todo.append(b)
                        self.assertEqual(inputs, {'lo', 'p'})
                        edge = input_edge(graph, 'lo', design.edges[0] - 1, 'control', deep, 'deep -> lo')
                        input_edge(graph, 'p', design.edges[1] - 1, 'data', deep, 'deep -> p')
                        if len(order) == 3:
                            direct = only(graph, 'direct write', kind='assign', reg='direct', k=1)
                            for pin in ('lo', 'hi'):
                                input_edge(graph, pin, design.edges[0] - 1, 'data', direct, f'direct -> {pin}')
                        return edge

                    self.deletion_control(slicer.G, check)

    def test_mixed_strobes(self):
        self.check_memory(MIXED, 8, [(0, 0xA5), (1, 0xC)], 0xC5, (0, 1))

    def test_overwritten_nibble(self):
        self.check_memory(MASKED, 4, [(0, 5), (1, 10), (0, 12)], 0xAC, (2, 1))

    def test_unwritten_nibble(self):
        self.check_memory(MASKED, 4, [(1, 10)], None, (None, 0))

    def check_memory(self, source, width, writes, expected, writers):
        tmp = self.directory()
        cycles = [dict(we=1, waddr=1, raddr=1, upper=upper, wdata=data) for upper, data in writes]
        design, slicer = build(tmp, source, dict(MASK_WIDTHS, wdata=width), cycles)
        time = design.edges[len(cycles) - 1] + 1
        subprocess.run(['vvp', 'sim', '-vcd'], cwd=tmp, check=True, capture_output=True)
        signals, _ = read_vcd(tmp / 'pins.fst')
        rd = next(changes for key, changes in signals.items() if key.split('[')[0].rstrip() == 'tb.u.rd')
        icarus = next(raw for t, raw in reversed(rd) if t <= time)
        if expected is None:
            self.assertEqual(icarus.rjust(8, 'x'), '1010xxxx')
            self.assertEqual(value(design, 'rd', time), '1010xxxx')
        else:
            self.assertEqual(int(icarus, 2), expected)
            self.assertEqual(value(design, 'rd', time), expected)
        self.assertEqual(sum(c['type'] in ('$memwr', '$memwr_v2') for c in design.cells.values()), 1)
        for slices in [(0, 1), (0,), (1,)]:
            with self.subTest(nibbles=slices):
                expected_writes = {(writers[i], tuple(range(i * 4, i * 4 + 4)))
                                   for i in slices if writers[i] is not None}
                unwritten = [b for i in slices if writers[i] is None for b in range(i * 4, i * 4 + 4)]
                selected = [bits(design, 'rd')[b] for i in slices for b in range(i * 4, i * 4 + 4)]
                plain = slicer.slice(selected, time)
                self.assertFalse(slicer.truncated)
                self.assertEqual(slicer.slice(selected, time, record=True), plain)
                self.assertFalse(slicer.truncated)

                def check(graph):
                    nodes = graph['nodes']
                    read = only(graph, 'read port', kind='comb', t=time)
                    mem = {key: row for key, row in nodes.items() if row['kind'] == 'mem'}
                    self.assertCountEqual([(row['k'], tuple(row['bits'])) for row in mem.values()],
                                          expected_writes)
                    self.assertEqual(nodes[read].get('unwritten_bits', []), unwritten)
                    edge = input_edge(graph, 'raddr', time, 'control', read, 'read -> raddr')
                    for key, row in mem.items():
                        edge = required_edge(graph, read, key, 'data', 'read -> writer')
                        pre = design.edges[row['k']] - 1
                        port = design.cells[row['cell']]['connections']
                        self.assertTrue(all(design.bit(port['EN'][b], pre) == '1' for b in row['bits']))
                        for pin, role in [('wdata', 'data'), ('waddr', 'control'),
                                          ('we', 'control'), ('upper', 'control')]:
                            input_edge(graph, pin, pre, role, key, f'writer -> {pin}')
                    return edge

                self.deletion_control(slicer.G, check)

    def pipeline(self, source, reference, widths, cycles, output):
        root = self.directory()
        golden = root / 'golden' / 'stim'
        case = root / 'cases' / 'xx'
        (case / 'stim').mkdir(parents=True)
        golden.mkdir(parents=True)
        (root / 'cases' / 'mutants.json').write_text('[]')
        (case / 'project.v').write_text(source)
        build(golden, reference, widths, cycles)
        build(case / 'stim', source, widths, cycles)
        config = root / 'config.json'
        config.write_text(json.dumps(dict(clock='clk', top='t', test_scopes={'stim': 'tb.u'},
                                          outputs=[output], valid_when={}, watch=[], defines=[],
                                          case_defines={}, cap=20000, compress='instance')))
        store, export = root / 'case.rl', root / 'case.json'
        for command in [
            ['pipeline/build_graph.py', '--config', config, '--golden', golden.parent,
             '--cases', case.parent, '--case', 'xx', '--out', store],
            ['pipeline/export_web.py', store, export],
        ]:
            result = subprocess.run([sys.executable, *command], capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return store, json.loads(export.read_text())

    def test_mixed_strobes_pipeline(self):
        from contextlib import closing
        import relate

        constant = "assign rd = 8'h3a;"
        reference = MIXED.replace('assign rd = mem[raddr];', constant)
        store, web = self.pipeline(MIXED, reference, dict(MASK_WIDTHS, wdata=8), [
            dict(we=1, waddr=1, raddr=1, upper=0, wdata=0xA5),
            dict(we=1, waddr=1, raddr=1, upper=1, wdata=0xC),
        ], 'rd')
        with closing(relate.connect(str(store), read_only=True)) as db:
            obs = list(db.execute("MATCH (o:Obs {id:'stim:rd:2'}) RETURN o.n AS n"))[0]['n']
            native = [dict(row) for row in db.execute("""
                MATCH (:Obs {n:$obs})-[:ROOT_EVENT]->(r:Event)-[c:CAUSED_BY]->(e:Event)
                RETURN e.n AS n, e.kind AS kind, e.edge AS edge, e.bit_mask AS bit_mask, c.via_kind AS role
            """, {'obs': obs})]
        def check(rows):
            self.assertCountEqual([(r['kind'], r['edge'], r['bit_mask'], r['role']) for r in rows],
                                  [('mem_write', 1, '0x0f', 'data'), ('mem_write', 2, '0xf0', 'data')])

        check(native)
        with self.assertRaises(AssertionError):
            check(native[1:])
        root = next(row['e'] for row in table_rows(web, 'root') if row['o'] == obs)
        events = {row['n']: row for row in table_rows(web, 'events')}
        check([dict(events[row['b']], role=row['vk']) for row in table_rows(web, 'caused') if row['a'] == root])


def table_rows(web, name):
    table = web[name]
    return [dict(zip(table['cols'], row)) for row in table['rows']]


MASKED = """module t(input clk, we, upper, input [1:0] waddr, raddr,
         input [3:0] wdata, output [7:0] rd);
  reg [7:0] mem [0:3];
  always @(posedge clk) begin
    if (we) mem[waddr][{upper,2'b00} +: 4] <= wdata;
  end
  assign rd = mem[raddr];
endmodule
"""
MIXED = MASKED.replace('input [3:0] wdata', 'input [7:0] wdata').replace('+: 4]', '+: 8]')
MASK_WIDTHS = dict(we=1, upper=1, waddr=2, raddr=2)


PORT_MUX = """module t(input clk, sel, input [3:0] a,b, output reg [3:0] q);
  always @(posedge clk) q <= sel ? a : b;
endmodule
"""
MEM_WIDTHS = dict(we=1, waddr=2, raddr=2, wdata=8)


class UncertaintyTests(unittest.TestCase):
    directory = EvidenceGapsTests.directory
    pipeline = EvidenceGapsTests.pipeline
    deletion_control = EvidenceGapsTests.deletion_control

    def evidence(self, source, reference, widths, cycles, output, edge):
        from contextlib import closing
        import relate
        from tools import CaseGraph, Tools

        store, web = self.pipeline(source, reference, widths, cycles, output)
        with closing(relate.connect(str(store), read_only=True)) as db:
            obs, = db.execute("MATCH (o:Obs {id:$id, fail:true}) RETURN o.n AS n",
                              {'id': f'stim:{output}:{edge}'})
            events = [dict(row) for row in db.execute("""
                MATCH (o:Obs {n:$n}) MATCH (e:Event {obs:o.id})
                RETURN e.n AS n, e.kind AS kind, e.signal AS signal, e.edge AS edge,
                       e.uncertainty AS uncertainty, e.input_ports AS input_ports ORDER BY n
            """, {'n': obs['n']})]
            edges = [dict(row) for row in db.execute("""
                MATCH (o:Obs {n:$n}) MATCH (a:Event {obs:o.id})-[c:CAUSED_BY]->(b:Event)
                RETURN a.n AS a, b.n AS b, c.via_kind AS vk
            """, {'n': obs['n']})]
        with closing(CaseGraph(str(store))) as graph:
            tools = Tools(graph, case_id='xx')
            root = tools.root(obs['n'])
            trace = tools.t_trace_value(obs['n'])
            description = tools.t_describe_failure(obs['n'])['failure']
        self.assertEqual(next(r['e'] for r in table_rows(web, 'root') if r['o'] == obs['n']), root)
        web_events = [row for row in table_rows(web, 'events') if row['obs'] == obs['n']]
        event_ids = {row['n'] for row in events}
        self.assertCountEqual(edges, [{key: row[key] for key in ('a', 'b', 'vk')}
                                     for row in table_rows(web, 'caused') if row['a'] in event_ids])
        return {r['n']: r for r in events}, root, trace, description, web_events, web

    def check_root(self, evidence, uncertainty, ports, verdict):
        events, root, trace, description, web_events, web = evidence
        row = events[root]
        with self.subTest(check='trace verdict'):
            self.assertEqual(trace['verdict'], verdict)
        self.assertEqual(row['uncertainty'] or [], uncertainty)
        self.assertEqual(row['input_ports'] or [], ports)
        self.assertEqual(description['uncertainty'], uncertainty)
        self.assertEqual(description['input_ports'], ports)
        if uncertainty:
            self.assertEqual(trace['uncertainty'], uncertainty)
            self.assertEqual(trace['input_ports'], ports)
            self.assertIn('keeps candidates', trace['note'])
        self.assertEqual(web['events']['cols'][-2:], ['uncertainty', 'input_ports'])
        for row in web_events:
            self.assertEqual({key: row[key] for key in events[row['n']]}, events[row['n']])

    def test_port_mux_unknown_and_known(self):
        widths = dict(sel=1, a=4, b=4)
        for selector, a, b in [("1'bx", 3, 12), ("1'bx", 3, 3), (1, 3, 12)]:
            with self.subTest(sel=selector, a=a, b=b):
                cycles = [dict(sel=1, a=0, b=0), *[dict(sel=selector, a=a, b=b)] * 2]
                unknown = isinstance(selector, str)
                ev = self.evidence(PORT_MUX, PORT_MUX.replace('sel ? a : b', "4'hf"), widths, cycles, 'q', 2)
                self.check_root(ev, ['unknown_select@L2'] if unknown else [],
                                ['a', 'b', 'sel'] if unknown else ['a', 'sel'],
                                'uncertain_dependency' if unknown else 'structural_pin_driver')
                d, s = build(self.directory(), PORT_MUX, widths, cycles)
                s.slice(bits(d, 'q'), d.edges[2] - 1, record=True)

                def check(graph):
                    q = only(graph, 'q@1', kind='assign', reg='q', k=1)
                    if unknown:
                        input_edge(graph, 'b', d.edges[1] - 1, 'data', q, 'q -> b')
                    input_edge(graph, 'sel', d.edges[1] - 1, 'control', q, 'q -> sel')
                    return input_edge(graph, 'a', d.edges[1] - 1, 'data', q, 'q -> a')

                self.deletion_control(s.G, check)

    def test_probe_trace_reports_uncertain_mux(self):
        from contextlib import closing
        from unittest.mock import patch

        import workspace_store as ws
        from tools import CaseGraph, Tools

        cycles = [dict(sel=0, a=5, b=10), dict(sel="1'bx", a=5, b=10), dict(sel=0, a=5, b=10)]
        reference = PORT_MUX.replace('sel ? a : b', 'a')
        base, web = self.pipeline(PORT_MUX, reference, dict(sel=1, a=4, b=4), cycles, 'q')
        event, = [e for e in table_rows(web, 'events') if e['kind'] == 'pin_mismatch' and e['edge'] == 2]
        delta = {
            'test': 'probe_mux',
            'obs': [[0, 'probe_mux:q:2', 'probe_mux', 'run', 'q', event['bit_mask'], 2, 2, 1,
                     event['time_ns'], event['expected_value'], event['value'], True]],
            'events': [[0, 0, *[event[key] for key in (
                'kind', 'signal', 'edge', 'time_ns', 'rel_edge', 'value', 'pre_value', 'expected_value', 'step',
                'bit_mask', 'ref_value', 'delta', 'uncertainty', 'input_ports')]]],
            'root': [[0, 0]],
            'at': [[0, 2]],
        }
        self.enterContext(patch.object(ws, 'WORKSPACE_DIR', self.directory()))
        case = 'xx'
        appended = ws.append_probe_to_workspace(case, base, delta)
        obs_n = appended['delta']['obs'][0][0]
        with closing(CaseGraph(ws.workspace_store_path(case, base), custom=True)) as graph:
            trace = Tools(graph, case_id=case).t_trace_value(obs_n)
        self.assertEqual(trace['verdict'], 'uncertain_dependency')
        self.assertEqual(trace['uncertainty'], ['unknown_select@L2'])
        self.assertEqual(trace['input_ports'], ['a', 'b', 'sel'])

    def test_register_mux_candidates(self):
        for source, reference, sel, width, line, arms in [
            (X_MUX, X_MUX.replace('q <= sel ? ra : rb;', 'q <= ra;'), "1'bx", 1, 8, {'ra', 'rb'}),
            (X_PMUX, X_PMUX.replace('case (sel)', "case (2'd0)"), "2'b0x", 2, 9, {'ra', 'rb', 'rc'}),
        ]:
            with self.subTest(selector=sel):
                cycles = [dict(load=1, sel=0), dict(load=0, sel=sel), dict(load=0, sel=sel)]
                ev = self.evidence(source, reference, dict(load=1, sel=width), cycles, 'q', 2)
                events, root, _, _, _, web = ev
                def check(edges):
                    self.assertEqual({events[r['b']]['signal'] for r in edges if r['vk'] == 'data'}, arms)
                outgoing = [r for r in table_rows(web, 'caused') if r['a'] == root]
                check(outgoing)
                with self.assertRaises(AssertionError):
                    check(outgoing[1:])
                self.check_root(ev, [f'unknown_select@L{line}'], ['sel'],
                                'uncertain_dependency')

    def test_unknown_read_address(self):
        cycles = [dict(we=1, waddr=1, raddr=1, wdata=0xA5),
                  dict(we=1, waddr=2, raddr=2, wdata=0x3C),
                  dict(we=0, waddr=0, raddr=1, wdata=0),
                  dict(we=0, waddr=0, raddr="2'bxx", wdata=0)]
        ev = self.evidence(MEMORY, MEMORY.replace('rd = mem[raddr]', "rd = mem[2'd1]"),
                           MEM_WIDTHS, cycles, 'rd', 3)
        self.check_root(ev, ['unknown_address@L7'], ['raddr'], 'uncertain_dependency')
        d, s = build(self.directory(), MEMORY, MEM_WIDTHS, cycles)
        time = d.edges[3] - 1
        s.slice(bits(d, 'rd'), time, record=True)

        def check(graph):
            read = only(graph, 'unresolved read', kind='comb', address_unresolved=True)
            return input_edge(graph, 'raddr', time, 'control', read, 'unresolved read -> raddr')

        self.deletion_control(s.G, check)

    def test_unknown_enable_and_known_control(self):
        reference = ENABLE.replace('  always', "  reg first = 1;\n  always").replace(
            'if (en) q <= d;', "q <= first ? 4'd5 : 4'd6; first <= 0;")
        for en, data in [("1'bx", 5), ("1'bx", 10), (1, 5)]:
            with self.subTest(en=en, data=data):
                cycles = [dict(en=1, d=5), dict(en=en, d=data), dict(en=0, d=0)]
                ev = self.evidence(ENABLE, reference, dict(en=1, d=4), cycles, 'q', 2)
                unknown = isinstance(en, str)
                self.check_root(ev, ['unknown_enable@L3'] if unknown else [], ['d', 'en'],
                                'uncertain_dependency' if unknown else 'structural_pin_driver')
                d, s = build(self.directory(), ENABLE, dict(en=1, d=4), cycles)
                s.slice(bits(d, 'q'), d.edges[2] - 1, record=True)

                def check(graph):
                    q, = [key for key, row in graph['nodes'].items()
                          if row.get('reg') == 'q' and row['k'] == 1]
                    input_edge(graph, 'en', d.edges[1] - 1, 'control', q, 'q -> en')
                    return input_edge(graph, 'd', d.edges[1] - 1, 'data', q, 'q -> d')

                self.deletion_control(s.G, check)

    def test_unwritten_memory_marks_only_the_incomplete_read(self):
        from contextlib import closing

        from tools import CaseGraph, Tools

        cycles = [dict(we=1, waddr=1, raddr=2, wdata=0xA5),
                  dict(we=0, waddr=1, raddr=2, wdata=0),
                  dict(we=0, waddr=1, raddr=1, wdata=0)]
        reference = MEMORY.replace('rd = mem[raddr]', "rd = 8'h00")
        store, _ = self.pipeline(MEMORY, reference, MEM_WIDTHS, cycles, 'rd')
        with closing(CaseGraph(store)) as graph:
            tools = Tools(graph, case_id='xx')
            rows = graph.q('Check reads', """
                MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(e:Event)
                RETURN o.id AS id, o.n AS obs, e.uncertainty AS uncertainty
            """)
            reads = {row['id']: row for row in rows}
            incomplete = reads['stim:rd:1']
            complete = reads['stim:rd:2']
            self.assertEqual(incomplete['uncertainty'], ['unwritten_memory@L7'])
            self.assertEqual(tools.t_trace_value(incomplete['obs'])['verdict'], 'uncertain_dependency')
            self.assertEqual(complete['uncertainty'] or [], [])
            self.assertNotEqual(tools.t_trace_value(complete['obs'])['verdict'], 'uncertain_dependency')

    def test_unknown_write_address(self):
        self.check_uncertain_write(MEMORY, MEM_WIDTHS, [
            dict(we=1, waddr=1, raddr=2, wdata=0xA5),
            dict(we=1, waddr="2'bx1", raddr=1, wdata=0x3C),
            dict(we=0, waddr=0, raddr=1, wdata=0),
        ], 'unknown_address')

    def test_unknown_write_enable(self):
        self.check_uncertain_write(MIXED, dict(MASK_WIDTHS, wdata=8), [
            dict(we=1, waddr=1, raddr=2, upper=0, wdata=0xA5),
            dict(we=1, waddr=1, raddr=1, upper="1'bx", wdata=0x3C),
            dict(we=0, waddr=0, raddr=1, upper=0, wdata=0),
        ], 'unknown_enable')

    def check_uncertain_write(self, source, widths, cycles, kind):
        reference = source.replace('  assign rd', '  reg [1:0] sampled;\n'
                                   '  always @(posedge clk) sampled <= raddr;\n'
                                   '  assign rd').replace('rd = mem[raddr]', "rd = sampled == 2 ? 8'ha5 : 8'h5a")
        ev = self.evidence(source, reference, widths, cycles, 'rd', 2)
        events, root, _, _, web_events, web = ev
        def check(edges):
            self.assertCountEqual([(events[r['b']]['edge'], events[r['b']]['uncertainty'], r['vk'])
                                   for r in edges], [(1, None, 'data'), (2, [f'{kind}@L5'], 'data')])

        edges = [r for r in table_rows(web, 'caused') if r['a'] == root]
        check(edges)
        with self.assertRaises(AssertionError):
            check(edges[1:])
        for row in web_events:
            self.assertEqual({key: row[key] for key in events[row['n']]}, events[row['n']])
        d, s = build(self.directory(), source, widths, cycles)
        time = d.edges[2] - 1
        self.assertEqual(value(d, 'rd', time), 0xA5)
        s.slice(bits(d, 'rd'), time, record=True)

        def check_slice(graph):
            read = only(graph, 'read port', kind='comb', t=time)
            definite = only(graph, 'definite write', kind='mem', k=0, bits=list(range(8)))
            candidate = only(graph, 'candidate write', kind='mem', k=1, bits=list(range(8)),
                             ambiguous_write=kind)
            required_edge(graph, read, definite, 'data', 'read -> definite')
            return required_edge(graph, read, candidate, 'data', 'read -> candidate')

        self.deletion_control(s.G, check_slice)
