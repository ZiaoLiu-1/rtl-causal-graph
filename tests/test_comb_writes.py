"""Combinational writes (pipeline/comb_writes.py) on a small two-process design built from source.

The design computes `s = a + b` and `q_next = s ^ q_reg` in an `always @*` block and registers `q_reg <= q_next` in a clocked
block. A planted change in either combinational statement makes the clocked write `q_reg <= q_next;` the origin
of origin_for_check; origin_with_comb must name the changed combinational statement instead. The builds need
iverilog, vvp and yosys on PATH and are skipped otherwise. Everything is written to a temporary folder.
"""
from pathlib import Path
import json
import shutil
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'onboard'))
sys.path.insert(0, str(ROOT / 'pipeline'))
import build_store as bs  # noqa: E402
from comb_writes import compare, constants  # noqa: E402
from query import failing_checks, load_query, run  # noqa: E402

QD = ROOT / 'onboard' / 'queries'
TOOLS = all(shutil.which(t) for t in ('iverilog', 'vvp', 'yosys'))

RTL = """module two (
    input  wire       clk,
    input  wire       rst,
    input  wire [3:0] a,
    input  wire [3:0] b,
    input  wire       sel,
    output wire [3:0] q
);
reg [3:0] q_reg = 4'd0, q_next;
reg [3:0] s;
always @* begin
    s = a + b;
    q_next = q_reg;
    if (sel) begin
        q_next = s ^ q_reg;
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
LINE_S, LINE_Q_NEXT, LINE_CLOCKED = 12, 15, 22
STIM = """inputs: rst a b sel
2 1 0 0 0
2 0 3 4 0
1 0 3 4 1
3 0 3 4 0
1 0 5 2 1
3 0 0 0 0
"""


class Compare(unittest.TestCase):
    def test_compare(self):
        self.assertEqual(compare('0101', '0101'), 'same')
        self.assertEqual(compare('0101', '0100'), 'different')
        self.assertEqual(compare('01x1', '0101'), 'unknown')
        self.assertEqual(compare('0101', None), 'unknown')

    def test_constants(self):
        src = ["localparam [1:0]", "    S_IDLE = 2'd0, // idle", "    S_RUN = 2'b10,", "    S_X = W+1;",
               "parameter integer N = 12;", "localparam H = 8'hff_ff;"]
        self.assertEqual(constants(src), dict(S_IDLE=0, S_RUN=2, N=12, H=0xffff))


@unittest.skipUnless(TOOLS, 'iverilog, vvp and yosys are needed on PATH')
class TwoProcess(unittest.TestCase):
    def build(self, td, line, after):
        td = Path(td)
        (td / 'rtl').mkdir()
        (td / 'stim').mkdir()
        (td / 'rtl' / 'two.v').write_text(RTL)
        (td / 'stim' / 't01.stim').write_text(STIM)
        before = RTL.split('\n')[line - 1].strip()
        (td / 'bug.json').write_text(json.dumps(dict(id='c01', file='rtl/two.v', line=line, op='EDIT',
                                                     before=before, after=after)))
        (td / 'two.json').write_text(json.dumps(dict(name='two', sources=['rtl/two.v'], top='two', clock='clk',
                                                     reset='rst', outputs=['q'], stimuli=['stim/t01.stim'],
                                                     bug='bug.json')))
        out = td / 'two-c01.rl'
        bs.build(bs.load_design(td / 'two.json'), out, log=lambda *a: None)
        return out

    def lines(self, store, query):
        import relate
        con = relate.connect(str(store), read_only=True)
        try:
            fails = failing_checks(con)
            self.assertTrue(fails)
            return {check: [r['line'] for r in run(con, load_query(QD / f'{query}.cypher'), {'obs': check})]
                    for check in fails}
        finally:
            con.close()

    def check(self, line, after):
        with tempfile.TemporaryDirectory() as td:
            store = self.build(td, line, after)
            origin = self.lines(store, 'origin_for_check')
            comb = self.lines(store, 'origin_with_comb')
            # origin_for_check stops at the clocked write (or finds nothing when that write has no CAUSED_BY edge)
            self.assertTrue(all(rows in ([LINE_CLOCKED], []) for rows in origin.values()), origin)
            self.assertEqual(origin[min(origin, key=lambda c: int(c.rsplit(':', 1)[1]))], [LINE_CLOCKED])
            self.assertTrue(all(rows == [line] for rows in comb.values()), comb)
            guards = self.lines(store, 'origin_with_comb_guards')
            self.assertEqual(guards, comb)
            import relate
            con = relate.connect(str(store), read_only=True)
            try:
                rows = [dict(r) for r in con.execute(
                    "MATCH (c:CombWrite)-[:COMB_AT]->(l:Line) RETURN DISTINCT c.signal AS signal, l.no AS line, "
                    "c.delta AS delta, c.diff_inputs AS diff_inputs ORDER BY line")]
            finally:
                con.close()
            return rows

    def test_changed_output_statement_is_named(self):
        rows = self.check(LINE_Q_NEXT, "q_next = s ^ q_reg ^ 4'h2;")
        self.assertEqual([r for r in rows if r['diff_inputs'] == 0],
                         [dict(signal='q_next', line=LINE_Q_NEXT, delta='different', diff_inputs=0)])

    def test_changed_intermediate_statement_is_named_not_its_reader(self):
        rows = self.check(LINE_S, 's = a - b;')
        # q_next differs too, but one of its inputs (s) differs, so only s has no divergent input
        self.assertEqual([r for r in rows if r['diff_inputs'] == 0],
                         [dict(signal='s', line=LINE_S, delta='different', diff_inputs=0)])
        self.assertIn(dict(signal='q_next', line=LINE_Q_NEXT, delta='different', diff_inputs=1), rows)


if __name__ == '__main__':
    unittest.main()
