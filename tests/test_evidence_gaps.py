"""Regression fixtures for bit-level and uncertain slice provenance."""
from itertools import permutations
import json
import sys
from pathlib import Path
import subprocess
import tempfile
import unittest

from tests.test_slicer_semantics import build, bits, input_edge, only, required_edge, value
from vcdlib import read_vcd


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
