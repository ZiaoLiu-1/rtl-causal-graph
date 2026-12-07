"""Regression fixtures for bit-level and uncertain slice provenance."""
from itertools import permutations
from pathlib import Path
import subprocess
import tempfile
import unittest

from tests.test_slicer_semantics import build, bits, input_edge, only, value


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
