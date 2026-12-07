"""Hand-derived graph assertions over Icarus stimulus and Yosys replay of real DUTs."""
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'pipeline'))
from slicer import Slicer
from tracer import Design


SHARED_PATHS = """module t(input clk, a, b, data, p, n, yes, no, output reg direct, deep);
  wire gate = a & b;                 // @guard
  reg shared;
  always @(posedge clk) begin
    if (gate) shared <= data;
    else shared <= 1'b0;
  end
  wire inner = shared ? p : n;
  always @(posedge clk) begin
    direct <= shared;
    deep <= inner ? yes : no;
  end
endmodule
"""

SHARED_HOLD = """module t(input clk, a, b, data, p, n, yes, no, output direct, deep);
  wire gate = a & b;                 // @guard
  reg q;
  always @(posedge clk)
    if (gate) q <= data;
  assign direct = ~q;
  wire inner = q ? p : n;
  assign deep = inner ? yes : no;
endmodule
"""

SHARED_MEMORY = """module t(input clk, a, b, data, p, n, yes, no, output direct, deep);
  wire addr = a ^ b;                 // @guard
  reg mem [0:1];
  always @(posedge clk) mem[addr] <= data;
  wire rd = mem[0];
  assign direct = ~rd;
  wire inner = rd ? p : n;
  assign deep = inner ? yes : no;
endmodule
"""

NBA = """module t(input clk, load, output reg [3:0] a, b, c);
  always @(posedge clk) begin
    if (load) begin
      a <= 4'd3; // @load_a
      b <= 4'd7;
    end else
      a <= b; // @nba_a
    c <= a; // @nba_c
  end
endmodule
"""

ENABLE = """module t(input clk, en, input [3:0] d, output reg [3:0] q);
  always @(posedge clk) begin
    if (en) q <= d; // @write_q
  end
endmodule
"""

X_MUX = """module t(input clk, load, sel, output reg [3:0] q);
  reg [3:0] ra, rb;
  always @(posedge clk) begin
    if (load) begin
      ra <= 4'h3; // @load_a
      rb <= 4'hC; // @load_b
    end
    q <= sel ? ra : rb; // @mux_x
  end
endmodule
"""

X_PMUX = """module t(input clk, load, input [1:0] sel, output reg [3:0] q);
  reg [3:0] ra, rb, rc;
  always @(posedge clk) begin
    if (load) begin
      ra <= 4'h3; // @load_a
      rb <= 4'hC; // @load_b
      rc <= 4'h5; // @load_c
    end
    case (sel)
      2'd0: q <= ra;
      2'd1: q <= rb;
      default: q <= rc; // @default
    endcase
  end
endmodule
"""


MEMORY = """module t(input clk, we, input [1:0] waddr, raddr,
         input [7:0] wdata, output [7:0] rd);
  reg [7:0] mem [0:3];
  always @(posedge clk) begin
    if (we) mem[waddr] <= wdata; // @mem_write
  end
  assign rd = mem[raddr]; // @mem_read
endmodule
"""

ROOT_ORDERS = (('direct',), ('deep',), ('direct', 'deep'), ('deep', 'direct'))


def build(directory, source, widths, cycles):
    directory.joinpath('project.v').write_text(source)
    inputs = '\n'.join(f'  reg [{width - 1}:0] {name} = 0;' for name, width in widths.items())
    ports = ', '.join(['.clk(clk)', *(f'.{name}({name})' for name in widths)])
    stimulus = '\n'.join(
        '    ' + ' '.join(f'{name} = {value};' for name, value in cycle.items()) + ' @(posedge clk); #2;'
        for cycle in cycles
    )
    directory.joinpath('tb.v').write_text(f"""`timescale 1ns/1ps
module tb;
  reg clk = 0;
{inputs}
  always #5 clk = ~clk;
  t u({ports});
  initial begin
    $dumpfile("pins.fst"); $dumpvars(0, tb);
    #1;
{stimulus}
    #10 $finish;
  end
endmodule
""")
    commands = (
        ('iverilog', '-g2012', '-s', 'tb', '-o', 'sim', 'tb.v', 'project.v'),
        ('vvp', 'sim', '-fst'),
        ('yosys', '-Q', '-q', '-p',
         'read_verilog project.v; hierarchy -top t; write_rtlil pre.il; proc -noopt; opt_clean; write_json word.json'),
        ('yosys', '-Q', '-q', '-p', 'read_json word.json; sim -r pins.fst -scope tb.u -a -vcd full.vcd -q'),
    )
    for command in commands:
        result = subprocess.run(command, cwd=directory, capture_output=True, text=True, timeout=30)
        if result.returncode:
            raise AssertionError(f'{command}: {result.stdout}\n{result.stderr}')
    design = Design(directory)
    return design, Slicer(design, source, directory / 'pre.il', hops=2)


def line_of(source, tag):
    return next(i for i, line in enumerate(source.splitlines(), 1) if f'// @{tag}' in line)


def bits(design, signal):
    return design.m['netnames'][signal]['bits']


def value(design, signal, time):
    return design.word(bits(design, signal), time)


def only(graph, label, **fields):
    matches = [key for key, row in graph['nodes'].items()
               if all(row.get(field) == expected for field, expected in fields.items())]
    if len(matches) != 1:
        raise AssertionError(f'expected one {label}, got {len(matches)}')
    return matches[0]


def required_edge(graph, source, target, role, label):
    edge = (source, target, role)
    if edge not in graph['edges']:
        raise AssertionError(f'missing required edge {label}')
    return edge


def input_edge(graph, target_name, time, role, start, label):
    """Require a reachable pin with the specified sampling time and path role."""
    todo = [(start, False)]
    seen = set(todo)
    while todo:
        node, control = todo.pop()
        for edge in sorted(graph['edges'], key=repr):
            source, child, dep = edge
            if source != node:
                continue
            step = child, control or dep == 'control'
            row = graph['nodes'][child]
            if (row['kind'] == 'input' and row['signal'] == target_name
                    and row['t'] == time and step[1] == (role == 'control')):
                return edge
            if step not in seen:
                seen.add(step)
                todo.append(step)
    raise AssertionError(f'missing required edge {label}')


class SlicerSemanticsTests(unittest.TestCase):
    def design(self, source, widths, cycles):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='slicer-semantics-')))
        return build(directory, source, widths, cycles)

    def slice_graph(self, d, s, outputs, time):
        selected = [bit for name in outputs for bit in bits(d, name)]
        plain = s.slice(selected, time)
        self.assertFalse(s.truncated)
        traced = s.slice(selected, time, record=True)
        self.assertFalse(s.truncated)
        self.assertEqual(plain, traced)
        return traced, s.G

    def deletion_control(self, label, graph, check, observed):
        required, forbidden = check(graph)
        edge = next(iter(required.values()))
        mutated = {**graph, 'edges': graph['edges'] - {edge}}
        with self.assertRaises(AssertionError) as failure:
            check(mutated)
        print(f'{label} {observed} nodes={len(graph["nodes"])} edges={len(graph["edges"])} '
              f'required={list(required)} forbidden_absent={forbidden} '
              f'deletion_failure="{failure.exception}"', flush=True)

    def reconvergence(self, name, source, cycles, edge, event_fields, expected_values):
        d, s = self.design(source, dict.fromkeys(cycles[0], 1), cycles)
        time = d.edges[edge + 1] - 1
        actual = tuple(value(d, out, time) for out in ('direct', 'deep'))
        self.assertEqual(actual, expected_values)
        guard = line_of(source, 'guard')
        for outputs in ROOT_ORDERS:
            with self.subTest(outputs=outputs):
                lines, graph = self.slice_graph(d, s, outputs, time)
                self.assertEqual(guard in lines, 'direct' in outputs)
                shared = only(graph, 'shared event', bits=[0], k=1, **event_fields)
                first_hops = sorted({v for u, v, _ in graph['edges'] if u == graph['root']}, key=repr)

                def check(g):
                    incoming = {(u, v, dep) for u, v, dep in g['edges'] if v == shared}
                    self.assertGreaterEqual(len({u for u, _, _ in incoming}), len(outputs),
                                            'missing required edge into shared event')
                    # Follow each observation root separately. A converging second
                    # branch must remain connected even after a prior expansion.
                    required = {}
                    for index, branch in enumerate(first_hops, 1):
                        required_edge(g, g['root'], branch, 'data', f'root branch {index}')
                        todo, seen = [branch], {branch}
                        while todo:
                            u = todo.pop()
                            for a, v, _ in g['edges']:
                                if a == u and v not in seen:
                                    seen.add(v)
                                    todo.append(v)
                        self.assertIn(shared, seen, f'missing required shared path from root branch {index}')
                    self.assertEqual(len(first_hops), len(outputs))
                    roles = ['data' if out == 'direct' or event_fields['kind'] == 'mem' else 'control'
                             for out in outputs]
                    self.assertCountEqual([dep for _, _, dep in incoming], roles)
                    for u, v, dep in sorted(incoming, key=repr):
                        node = g['nodes'][u]
                        parent = node.get('reg') or d.cells[node['cell']]['type']
                        label = f'{parent}(hops={node["hops"]}) -> shared@1 {dep}'
                        required[label] = required_edge(g, u, v, dep, label)
                    if 'direct' not in outputs:
                        self.assertFalse(any(ln == guard for row in g['nodes'].values() for ln, _ in row['lines']))
                    return required, ['duplicate shared event', *([] if 'direct' in outputs else ['guard beyond budget'])]

                self.deletion_control(name, graph, check,
                                      f'roots={outputs} direct/deep={actual} shared={event_fields} k=1 '
                                      f'guard=L{guard}:{guard in lines} lines={sorted(lines)}')

    def test_shared_paths(self):
        one = dict(a=1, b=1, data=1, p=1, n=0, yes=1, no=0)
        self.reconvergence('shared_paths', SHARED_PATHS, [dict.fromkeys(one, 0), one, one, one], 2,
                           {'kind': 'assign', 'reg': 'shared'}, (1, 1))

    def test_shared_hold(self):
        load = dict(a=1, b=1, data=1, p=1, n=0, yes=1, no=0)
        hold = dict(load, a=0)
        self.reconvergence('shared_hold', SHARED_HOLD, [load, hold, hold, hold], 1,
                           {'kind': 'hold', 'reg': 'q'}, (0, 1))

    def test_shared_memory(self):
        first = dict(a=0, b=1, data=0, p=1, n=0, yes=1, no=0)
        second = dict(first, a=1, data=1)
        self.reconvergence('shared_memory', SHARED_MEMORY, [first, second, second, second], 1,
                           {'kind': 'mem', 'addr': 0}, (0, 1))

    def test_nba_reads_pre_edge_value(self):
        d, s = self.design(NBA, {'load': 1}, [{'load': 1}, {'load': 0}, {'load': 0}])
        time = d.edges[2] - 1
        a, c = (value(d, name, time) for name in ('a', 'c'))
        self.assertEqual((a, c), (7, 3))
        pre_a, pre_b = (value(d, name, d.edges[1] - 1) for name in ('a', 'b'))
        self.assertEqual((pre_a, pre_b), (3, 7))
        lines, graph = self.slice_graph(d, s, ('c',), time)

        def check(g):
            writer = only(g, 'c@1', kind='assign', reg='c', k=1)
            pre = only(g, 'a@0', kind='assign', reg='a', k=0)
            self.assertIn((line_of(NBA, 'nba_c'), 'assign'), g['nodes'][writer]['lines'])
            self.assertIn((line_of(NBA, 'load_a'), 'assign'), g['nodes'][pre]['lines'])
            edge = required_edge(g, writer, pre, 'data', 'c@1 -> a@0')
            self.assertFalse(any(row.get('reg') == 'a' and row.get('k') == 1 for row in g['nodes'].values()))
            self.assertNotIn(line_of(NBA, 'nba_a'), lines)
            return {'c@1 -> a@0 data': edge}, ['a@1 producer', '@nba_a']

        self.deletion_control('nba', graph, check, f'a@1={a} c@1={c} pre_a={pre_a} pre_b={pre_b} lines={sorted(lines)}')

    def test_same_value_write_and_hold(self):
        cycles = [dict(en=1, d=5), dict(en=1, d=5), dict(en=0, d=10), dict(en=0, d=10)]
        d, s = self.design(ENABLE, {'en': 1, 'd': 4}, cycles)
        self.assertEqual([value(d, 'q', t - 1) for t in d.edges[1:4]], [5, 5, 5])
        for k, kind in [(1, 'assign'), (2, 'hold')]:
            time = d.edges[k + 1] - 1
            pre = d.edges[k] - 1
            lines, graph = self.slice_graph(d, s, ('q',), time)
            self.assertEqual([value(d, signal, pre) for signal in ('en', 'd')], [cycles[k]['en'], cycles[k]['d']])

            def check(g):
                writer = only(g, f'{kind} q@{k}', kind=kind, reg='q', k=k)
                guard = input_edge(g, 'en', pre, 'control', writer, f'q@{k} -> en@{k} control')
                required = {f'q@{k} -> en@{k} control': guard}
                if kind == 'assign':
                    self.assertIn((line_of(ENABLE, 'write_q'), 'assign'), g['nodes'][writer]['lines'])
                    required['q@1 -> d@1 data'] = input_edge(g, 'd', pre, 'data', writer, 'q@1 -> d@1 data')
                    self.assertFalse(any(row['kind'] == 'hold' and row.get('k') == k for row in g['nodes'].values()))
                    forbidden = ['hold@1']
                else:
                    prior = only(g, 'q@1 previous write', kind='assign', reg='q', k=1)
                    selector = guard[0]
                    required['hold mux -> q@1 data'] = required_edge(g, selector, prior, 'data', 'hold mux -> q@1')
                    required['hold@2 -> mux data'] = required_edge(g, writer, selector, 'data', 'hold@2 -> mux')
                    self.assertFalse(any(row.get('signal') == 'd' and row.get('t') == pre for row in g['nodes'].values()))
                    forbidden = ['d@2=0xa data']
                return required, forbidden

            self.deletion_control('q_' + kind, graph, check,
                                  f'k={k} q=0x5 en={cycles[k]["en"]} d=0x{cycles[k]["d"]:x} '
                                  f'netlist-inferred {kind} lines={sorted(lines)}')

    def test_x_selector_preserves_both_arms(self):
        self.check_x_selector(X_MUX, '$mux', 1, 'x', {'ra': 3, 'rb': 12})

    def test_x_pmux_preserves_candidates(self):
        self.check_x_selector(X_PMUX, '$pmux', 2, '0x', {'ra': 3, 'rb': 12, 'rc': 5})

    def check_x_selector(self, source, kind, width, expected_sel, arms):
        unknown = f"{width}'b{expected_sel}"
        cycles = [dict(load=1, sel=0), dict(load=0, sel=unknown), dict(load=0, sel=unknown)]
        d, s = self.design(source, {'load': 1, 'sel': width}, cycles)
        pre, time = d.edges[1] - 1, d.edges[2] - 1
        raw_sel = d.val('sel', pre)
        q = value(d, 'q', time)
        self.assertEqual((raw_sel, q), (expected_sel, 'xxxx'))
        self.assertEqual({arm: value(d, arm, pre) for arm in arms}, arms)
        lines, graph = self.slice_graph(d, s, ('q',), time)

        def check(g):
            writer = only(g, 'q@1', kind='assign', reg='q', k=1)
            mux = only(g, f'ambiguous {kind}', kind='comb', ambiguous_select=True, t=pre)
            cell = d.cells[g['nodes'][mux]['cell']]
            self.assertEqual(cell['type'], kind)
            self.assertEqual([d.bit(bit, pre) for bit in cell['connections']['S']],
                             ['x'] * (2 if kind == '$pmux' else 1))
            if kind == '$mux':
                self.assertIn((line_of(source, 'mux_x'), 'assign'), g['nodes'][writer]['lines'])
            else:
                self.assertNotIn((line_of(source, 'default'), 'assign'), g['nodes'][writer]['lines'])
            required = {}
            for arm in arms:
                event = only(g, arm, kind='assign', reg=arm, k=0)
                line = line_of(source, f'load_{arm[-1]}')
                self.assertIn((line, 'assign'), g['nodes'][event]['lines'])
                self.assertIn(line, lines)
                label = f'X {kind} -> {arm}@0 data'
                required[label] = required_edge(g, mux, event, 'data', label)
            required['q@1 -> X mux data'] = required_edge(g, writer, mux, 'data', 'q@1 -> X mux')
            required['X mux -> sel@1 control'] = input_edge(g, 'sel', pre, 'control', mux, 'X mux -> sel@1')
            return required, ['single-arm attribution']

        self.deletion_control('x_selector ' + kind, graph, check,
                              f'replayed VCD sel={raw_sel!r} arms={arms} q={q} lines={sorted(lines)}')

    def test_memory_address_isolation(self):
        d, s = self.design(MEMORY, {'we': 1, 'waddr': 2, 'raddr': 2, 'wdata': 8}, [
            dict(we=1, waddr=1, wdata=0xA5, raddr=1),
            dict(we=1, waddr=2, wdata=0x3C, raddr=2),
            dict(we=0, waddr=0, wdata=0, raddr=1),
            dict(we=0, waddr=0, wdata=0, raddr="2'bxx"),
        ])
        # Observe each replayed read just after the edge and before the next address change.
        time = d.edges[2] + 1
        self.assertEqual([value(d, 'rd', edge + 1) for edge in d.edges[:3]], [0xA5, 0x3C, 0xA5])
        lines, graph = self.slice_graph(d, s, ('rd',), time)
        self.assertIn(line_of(MEMORY, 'mem_read'), lines)
        self.assertIn(line_of(MEMORY, 'mem_write'), lines)
        self.assertEqual([value(d, signal, d.edges[0] - 1) for signal in ('waddr', 'wdata', 'we')],
                         [1, 0xA5, 1])

        def check(g):
            mem = only(g, 'mem[1]@0', kind='mem', addr=1, k=0)
            read = only(g, 'read port', kind='comb', t=time)
            port = d.cells[g['nodes'][mem]['cell']]['connections']
            self.assertEqual(d.word(port['DATA'], d.edges[0] - 1), 0xA5)
            required = {'read -> mem[1]@0 data': required_edge(g, read, mem, 'data', 'read -> mem[1]@0')}
            for signal, role in [('waddr', 'control'), ('wdata', 'data'), ('we', 'control')]:
                label = f'mem[1]@0 -> {signal} {role} path'
                required[label] = input_edge(g, signal, d.edges[0] - 1, role, mem, label)
            required['read -> raddr control'] = input_edge(g, 'raddr', time, 'control', read, 'read -> raddr')
            self.assertFalse(any(row['kind'] == 'mem' and row['addr'] == 2 for row in g['nodes'].values()))
            return required, ['mem[2]@1 (0x3c) as producer']

        self.deletion_control('memory_isolation', graph, check,
                              f'mem[1]@0=0xa5 mem[2]@1=0x3c rd@2=0xa5 lines={sorted(lines)}')
        unknown_time = d.edges[3] + 1
        self.assertEqual(value(d, 'raddr', unknown_time), 'xx')
        self.assertEqual(value(d, 'rd', unknown_time), 'xxxxxxxx')
        _, unknown_graph = self.slice_graph(d, s, ('rd',), unknown_time)

        def check_unknown(g):
            read = only(g, 'unresolved read port', kind='comb', address_unresolved=True)
            edge = input_edge(g, 'raddr', unknown_time, 'control', read, 'unresolved read -> raddr')
            self.assertFalse(any(row['kind'] == 'mem' for row in g['nodes'].values()))
            return {'unresolved read -> raddr control': edge}, ['any write producer']

        self.deletion_control('memory_unknown_address', unknown_graph, check_unknown,
                              "replayed VCD raddr='xx' rd='xxxxxxxx'")
