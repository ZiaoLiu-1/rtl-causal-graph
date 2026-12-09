"""Small designs built from source for coding styles beyond PicoRV32, uart and i2c.

Each test writes a Verilog module, a stimulus and a planted change into a temporary folder, builds a store with
onboard/build_store.py and checks what the queries name. They need iverilog, vvp and yosys on PATH and are
skipped otherwise. Nothing is written inside the repo.
"""
from pathlib import Path
import json
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'onboard'))
import build_store as bs  # noqa: E402
from query import failing_checks, load_query, run  # noqa: E402

import relate  # noqa: E402

QD = ROOT / 'onboard' / 'queries'
TOOLS = all(shutil.which(t) for t in ('iverilog', 'vvp', 'yosys'))


def line_of(text, needle):
    return next(i for i, ln in enumerate(text.split('\n'), 1) if needle in ln)


class Built:
    """One design + one planted change, built into a temporary folder."""

    def __init__(self, td, rtl, stim, before, after, outputs, top='t', files=None, extra=None):
        td = Path(td)
        (td / 'rtl').mkdir(exist_ok=True)
        (td / 'stim').mkdir(exist_ok=True)
        (td / 'rtl' / 't.v').write_text(rtl)
        for name, text in (files or {}).items():
            (td / name).parent.mkdir(parents=True, exist_ok=True)
            (td / name).write_text(text)
        (td / 'stim' / 't01.stim').write_text(stim)
        self.line = line_of(rtl, before)
        whole = rtl.split('\n')[self.line - 1].strip()       # `before` may be part of the line
        (td / 'bug.json').write_text(json.dumps(dict(id='c01', file='rtl/t.v', line=self.line, op='EDIT',
                                                     before=whole, after=whole.replace(before, after))))
        cfg = dict(name='t', sources=['rtl/t.v'], top=top, clock='clk', outputs=outputs,
                   stimuli=['stim/t01.stim'], bug='bug.json')
        cfg.update(extra or {})
        (td / 't.json').write_text(json.dumps(cfg))
        self.cfg, self.store = td / 't.json', td / 't-c01.rl'
        r = subprocess.run([sys.executable, str(ROOT / 'onboard' / 'build_store.py'), str(self.cfg),
                            '--out', str(self.store)], capture_output=True, text=True, timeout=600)
        self.rc, self.stdout, self.stderr = r.returncode, r.stdout, r.stderr

    def lines(self, query, guards=False):
        """{failing check: set of lines named by the query} (with guards: plus its guard lines)."""
        con = relate.connect(str(self.store), read_only=True)
        try:
            out = {}
            for check in failing_checks(con):
                rows = run(con, load_query(QD / f'{query}.cypher'), {'obs': check})
                ls = {r['line'] for r in rows}
                if guards:
                    ls |= {g for r in rows for g in (r.get('guards') or []) if g is not None}
                out[check] = ls
            return out
        finally:
            con.close()

    def count(self, cypher):
        con = relate.connect(str(self.store), read_only=True)
        try:
            return [dict(r) for r in con.execute(cypher)][0]['n']
        finally:
            con.close()


ASYNC = """module t (
    input  wire       clk,
    input  wire       rst_n,
    input  wire       en,
    input  wire [3:0] a,
    output wire [3:0] q
);
reg [3:0] q_reg;
always @(posedge clk or negedge rst_n) begin
    if (!rst_n) begin
        q_reg <= 4'd0;
    end else begin
        if (en) begin
            q_reg <= q_reg + a;
        end
    end
end
assign q = q_reg;
endmodule
"""
ASYNC_STIM = """inputs: rst_n en a
2 0 0 0
2 1 1 3
2 1 0 3
1 0 0 0
3 1 1 5
"""


@unittest.skipUnless(TOOLS, 'iverilog, vvp and yosys are needed on PATH')
class AsyncReset(unittest.TestCase):
    def test_async_reset_flop_is_traced(self):
        with tempfile.TemporaryDirectory() as td:
            b = Built(td, ASYNC, ASYNC_STIM, 'q_reg <= q_reg + a;', 'q_reg <= q_reg + a + 4\'d1;', ['q'])
            self.assertEqual(b.rc, 0, b.stdout + b.stderr)
            self.assertGreater(b.count('MATCH ()-[c:CAUSED_BY]->() RETURN count(c) AS n'), 0)
            self.assertNotIn('not traced', b.stdout)
            origin = b.lines('origin_for_check')
            first = min(origin, key=lambda c: int(c.rsplit(':', 1)[1]))
            self.assertEqual(origin[first], {b.line})
            # the reset is a control cause: rst_n is an input port of the writes, the reset `if` a guard
            self.assertGreater(b.count("MATCH (e:Event) WHERE 'rst_n' IN coalesce(e.input_ports, []) "
                                       "RETURN count(e) AS n"), 0)

    def test_changed_reset_value_is_named(self):
        with tempfile.TemporaryDirectory() as td:
            b = Built(td, ASYNC, ASYNC_STIM, "q_reg <= 4'd0;", "q_reg <= 4'd2;", ['q'])
            self.assertEqual(b.rc, 0, b.stdout + b.stderr)
            comb = b.lines('origin_with_comb')
            first = min(comb, key=lambda c: int(c.rsplit(':', 1)[1]))
            self.assertEqual(comb[first], {b.line})


LATCH = """module t (
    input  wire       clk,
    input  wire       en,
    input  wire [3:0] d,
    output wire [3:0] q
);
reg [3:0] l;
always @* begin
    if (en) begin
        l = d;
    end
end
assign q = l;
endmodule
"""
LATCH_STIM = """inputs: en d
2 1 3
2 0 5
2 1 6
"""


@unittest.skipUnless(TOOLS, 'iverilog, vvp and yosys are needed on PATH')
class Warnings(unittest.TestCase):
    def test_empty_graph_is_an_error_with_the_construct_named(self):
        with tempfile.TemporaryDirectory() as td:
            b = Built(td, LATCH, LATCH_STIM, 'l = d;', "l = d ^ 4'd1;", ['q'])
            self.assertNotEqual(b.rc, 0)
            self.assertTrue(b.store.exists())
            self.assertIn('$dlatch cell(s) are not traced', b.stderr)
            self.assertIn('but 0 CAUSED_BY edges', b.stderr)
            self.assertIn('error: the changed design has failing checks but the graph has no cause edges', b.stderr)


CLOCKED_COND = """module t (
    input  wire       clk,
    input  wire       rst,
    input  wire [3:0] a,
    output wire [3:0] q
);
reg [3:0] q_reg = 4'd0;
always @(posedge clk) begin
    if (rst) begin
        q_reg <= 4'd0;
    end else if (a > 4'd5) begin
        q_reg <= q_reg + 4'd1;
    end else begin
        q_reg <= q_reg ^ a;
    end
end
assign q = q_reg;
endmodule
"""
COND_STIM = """inputs: rst a
2 1 0
1 0 3
1 0 5
1 0 7
2 0 6
1 0 2
"""

COMB_COND = """module t (
    input  wire       clk,
    input  wire       rst,
    input  wire [3:0] a,
    output wire [3:0] q
);
reg [3:0] q_reg = 4'd0, q_next;
always @* begin
    q_next = q_reg;
    if (a > 4'd5) begin
        q_next = q_reg + 4'd1;
    end else begin
        q_next = q_reg ^ a;
    end
end
always @(posedge clk) begin
    if (rst) begin
        q_reg <= 4'd0;
    end else begin
        q_reg <= q_next;
    end
end
assign q = q_reg;
endmodule
"""


@unittest.skipUnless(TOOLS, 'iverilog, vvp and yosys are needed on PATH')
class ChangedCondition(unittest.TestCase):
    def check(self, rtl):
        with tempfile.TemporaryDirectory() as td:
            b = Built(td, rtl, COND_STIM, 'if (a > 4\'d5) begin', 'if (a > 4\'d4) begin', ['q'])
            self.assertEqual(b.rc, 0, b.stdout + b.stderr)
            comb = b.lines('origin_with_comb')
            first = min(comb, key=lambda c: int(c.rsplit(':', 1)[1]))
            self.assertEqual(comb[first], {b.line})
            # the older queries name a write under the condition, not the condition
            self.assertNotIn(b.line, b.lines('origin_for_check')[first])

    def test_changed_condition_in_clocked_block_is_named(self):
        self.check(CLOCKED_COND)

    def test_changed_condition_in_always_star_is_named(self):
        self.check(COMB_COND)


ASSIGN = """module t (
    input  wire       clk,
    input  wire [3:0] a,
    input  wire [3:0] b,
    output wire [3:0] q
);
wire [3:0] s;
reg [3:0] q_reg = 4'd0;
assign s = a + b;
always @(posedge clk) begin
    q_reg <= s ^ q_reg;
end
assign q = q_reg;
endmodule
"""
ASSIGN_STIM = """inputs: a b
1 1 2
1 3 4
2 5 1
"""


@unittest.skipUnless(TOOLS, 'iverilog, vvp and yosys are needed on PATH')
class ContinuousAssign(unittest.TestCase):
    def test_changed_continuous_assign_is_named(self):
        with tempfile.TemporaryDirectory() as td:
            b = Built(td, ASSIGN, ASSIGN_STIM, 'assign s = a + b;', 'assign s = a - b;', ['q'])
            self.assertEqual(b.rc, 0, b.stdout + b.stderr)
            comb = b.lines('origin_with_comb')
            first = min(comb, key=lambda c: int(c.rsplit(':', 1)[1]))
            self.assertEqual(comb[first], {b.line})
            self.assertNotIn(b.line, b.lines('origin_for_check')[first])


INCLUDING = """`include "defs.vh"
module t (
    input  wire       clk,
    input  wire [3:0] a,
    output wire [3:0] q
);
reg [3:0] q_reg = 4'd0;
always @(posedge clk) begin
    q_reg <= a + `STEP;
end
assign q = q_reg;
endmodule
"""


@unittest.skipUnless(TOOLS, 'iverilog, vvp and yosys are needed on PATH')
class Includes(unittest.TestCase):
    FILES = {'inc/defs.vh': '`include "more/step.vh"\n', 'inc/more/step.vh': "`define STEP 4'd1\n"}

    def test_include_dirs_with_a_nested_include(self):
        with tempfile.TemporaryDirectory() as td:
            b = Built(td, INCLUDING, 'inputs: a\n1 1\n1 3\n2 5\n', 'q_reg <= a + `STEP;', 'q_reg <= a - `STEP;', ['q'],
                      files=self.FILES, extra={'include_dirs': ['inc']})
            self.assertEqual(b.rc, 0, b.stdout + b.stderr)
            self.assertEqual(set().union(*b.lines('origin_with_comb').values()), {b.line})

    def test_missing_include_dir_says_what_to_do(self):
        with tempfile.TemporaryDirectory() as td:
            b = Built(td, INCLUDING, 'inputs: a\n2 1\n', 'q_reg <= a + `STEP;', 'q_reg <= a - `STEP;', ['q'],
                      files=self.FILES)
            self.assertNotEqual(b.rc, 0)
            self.assertIn('include_dirs', b.stderr)


FOLDED = """module t #(parameter MODE = 2) (
    input  wire       clk,
    input  wire [3:0] a,
    output wire [3:0] q
);
wire inv;
reg [3:0] q_reg = 4'd0;
assign inv = (MODE == 2) | (MODE == 3);
always @(posedge clk) begin
    q_reg <= inv ? ~a : a;
end
assign q = q_reg;
endmodule
"""


@unittest.skipUnless(TOOLS, 'iverilog, vvp and yosys are needed on PATH')
class Confidence(unittest.TestCase):
    def rows(self, b, query='origin_with_comb'):
        con = relate.connect(str(b.store), read_only=True)
        try:
            check = failing_checks(con)[0]
            return [dict(r) for r in con.execute(load_query(QD / f'{query}.cypher'), {'obs': check})]
        finally:
            con.close()

    def test_clean_answer_is_labelled_clean(self):
        with tempfile.TemporaryDirectory() as td:
            b = Built(td, ASSIGN, ASSIGN_STIM, 'assign s = a + b;', 'assign s = a - b;', ['q'])
            for query in ('origin_with_comb', 'origin_with_comb_guards'):
                rows = self.rows(b, query)
                self.assertEqual([(r['line'], r['confidence'], r['lines_named'], r['diff_inputs']) for r in rows],
                                 [(b.line, 'clean', 1, 0)])

    def test_folded_constant_is_recorded_and_the_answer_is_partial(self):
        with tempfile.TemporaryDirectory() as td:
            b = Built(td, FOLDED, 'inputs: a\n1 1\n1 3\n2 5\n', 'assign inv = (MODE == 2) | (MODE == 3);',
                      'assign inv = (MODE == 1) | (MODE == 3);', ['q'])
            self.assertEqual(b.rc, 0, b.stdout + b.stderr)
            self.assertIn('constants that differ from the reference run', b.stderr)
            con = relate.connect(str(b.store), read_only=True)
            try:
                meta = [dict(r) for r in con.execute(
                    'MATCH (m:CaseMeta) RETURN m.warnings AS warnings, m.folded_constants AS folded')][0]
                flags = [dict(r) for r in con.execute(
                    'MATCH (o:Obs {fail: true}) RETURN DISTINCT o.weak_causes AS weak, o.capped AS capped')]
            finally:
                con.close()
            self.assertEqual(meta['folded'], ['inv'])
            self.assertTrue(any('inv' in w for w in meta['warnings']))
            self.assertEqual(flags, [dict(weak=0, capped=False)])
            self.assertTrue(all(r['confidence'] == 'partial' for r in self.rows(b)))


@unittest.skipUnless(TOOLS, 'iverilog, vvp and yosys are needed on PATH')
class CommandLine(unittest.TestCase):
    def test_relative_out_and_sidecar_land_in_the_current_folder(self):
        with tempfile.TemporaryDirectory() as td:
            b = Built(td, ASSIGN, ASSIGN_STIM, 'assign s = a + b;', 'assign s = a - b;', ['q'])
            r = subprocess.run([sys.executable, str(ROOT / 'onboard' / 'build_store.py'), str(b.cfg),
                                '--out', 'sub/rel.rl'], cwd=td, capture_output=True, text=True, timeout=600)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertTrue((Path(td) / 'sub' / 'rel.rl').is_file())
            self.assertTrue((Path(td) / 'sub' / 'rel.files.json').is_file())
            self.assertFalse((ROOT / 'sub').exists())
            # query.py piped into head: no traceback
            p = subprocess.run(f'"{sys.executable}" "{ROOT / "onboard" / "query.py"}" sub/rel.rl '
                               f'"{QD / "origin_with_comb.cypher"}" --each-failing obs | head -1',
                               shell=True, cwd=td, capture_output=True, text=True, timeout=120)
            self.assertNotIn('Traceback', p.stderr)
            self.assertNotIn('BrokenPipe', p.stderr)


if __name__ == '__main__':
    unittest.main()
