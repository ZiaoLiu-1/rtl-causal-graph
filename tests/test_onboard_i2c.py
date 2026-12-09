"""examples/i2c: a third design, onboarded by an agent that had only skills/onboard-design/SKILL.md.

The planted line is in a combinational `always @*` block (`data_next = s_axis_data_tdata & 8'h7f;`, line 524).
origin_for_check names the clocked write one step downstream (`data_reg <= data_next;`, line 836), not line 524;
the agent that onboarded the design found this, and the first version of these tests recorded it as a limit.
The store now also holds combinational writes (CombWrite), and origin_with_comb names line 524, alone, for both
failing checks. The rows of the three older queries are unchanged. The shipped store is opened read-only. The
rebuild needs iverilog, vvp and yosys on PATH and is skipped otherwise.
"""
from pathlib import Path
import json
import shutil
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'onboard'))
import build_store as bs  # noqa: E402
from query import failing_checks, load_linemap, load_query, run as run_query  # noqa: E402


def run(con, query, params, linemap=None):
    """rows without the event number n (a store-specific id; origin_with_comb returns it)"""
    rows = run_query(con, query, params, linemap)
    assert all(isinstance(r['n'], int) for r in rows if 'n' in r), rows
    return [{k: v for k, v in r.items() if k != 'n'} for r in rows]

import relate  # noqa: E402

EX = ROOT / 'examples' / 'i2c'
QD = ROOT / 'onboard' / 'queries'
TOOLS = all(shutil.which(t) for t in ('iverilog', 'vvp', 'yosys'))
NO_TOOLS = 'iverilog, vvp and yosys are needed on PATH to rebuild from source'

SRC = 'rtl/i2c_master.v'
PLANTED_LINE = 524
CLOCKED_WRITE = 836
CHECKS = ['t01_write:sda_o:98', 't01_write:sda_t:98']
EVERY = [(836, 'data_reg <= data_next;', f'{SRC}:836'), (861, 'sda_o_reg <= sda_o_next;', f'{SRC}:861')]
ORIGIN = dict(signal='data_reg', edge=97, line=836, value='0x25', golden='0xa5', inputs=3, hops=2,
              source=f'{SRC}:836')
COMB = dict(signal='data_next', edge=97, line=PLANTED_LINE, kind='comb', written_at=CLOCKED_WRITE, hops=2,
            diff_inputs=0, lines_named=1, confidence='clean',
            source=f'{SRC}:{PLANTED_LINE}')
COMB_GUARDS = dict(signal='data_next', edge=97, line=PLANTED_LINE, kind='comb', guards=[324, 329, 522], hops=2,
                   diff_inputs=0, lines_named=1, confidence='clean',
                   source=f'{SRC}:{PLANTED_LINE}', guards_source=[f'{SRC}:324', f'{SRC}:329', f'{SRC}:522'])
GUARDS = dict(signal='data_reg', edge=97, line=836, guards=[522, 329, 324], hops=2, source=f'{SRC}:836',
              guards_source=[f'{SRC}:522', f'{SRC}:329', f'{SRC}:324'])


class StoreChecks:
    def check_store(self, store, rebuilt=False):
        lm = load_linemap(store)
        self.assertIsNotNone(lm, f'missing line-map sidecar for {store}')
        con = relate.connect(str(store), read_only=True)
        try:
            n_obs = [dict(r)['n'] for r in con.execute('MATCH (o:Obs) RETURN count(o) AS n')][0]
            fails = failing_checks(con)
            self.assertEqual((n_obs, len(fails)), (270, 2))
            self.assertEqual(sorted(fails), CHECKS)
            every = run(con, load_query(QD / 'lines_in_every_failing_check.cypher'), {}, lm)
            rows = [(r['line'], r['statement'], r['source']) for r in every]
            if rebuilt:
                # Secondary rows can differ between Yosys versions (declaration-initialiser attribution); the origin
                # write (836) must be listed and nothing outside the shipped rows may appear.
                self.assertIn(EVERY[0], rows)
                self.assertTrue(set(rows) <= set(EVERY), rows)
            else:
                self.assertEqual(rows, EVERY)
            self.assertTrue(all(r['checks'] == r['failing'] == 2 for r in every))
            origin_lines = set()
            for check in CHECKS:
                rows = run(con, load_query(QD / 'origin_for_check.cypher'), {'obs': check}, lm)
                self.assertEqual(rows, [ORIGIN], check)
                origin_lines.update(r['line'] for r in rows)
                rows = run(con, load_query(QD / 'origin_with_guards.cypher'), {'obs': check}, lm)
                self.assertEqual(rows, [GUARDS], check)
                rows = run(con, load_query(QD / 'origin_with_comb.cypher'), {'obs': check}, lm)
                self.assertEqual(rows, [COMB], check)
                rows = run(con, load_query(QD / 'origin_with_comb_guards.cypher'), {'obs': check}, lm)
                self.assertEqual(rows, [COMB_GUARDS], check)
            # the older queries still stop at the clocked write
            self.assertEqual(origin_lines, {CLOCKED_WRITE})
            self.assertNotIn(PLANTED_LINE, [r['line'] for r in every])
            # the CombWrite behind the answer: data_next differs (0x25 against 0xa5), its five inputs do not
            comb = [dict(r) for r in con.execute(
                "MATCH (c:CombWrite)-[:COMB_AT]->(:Line {no: $no}) RETURN DISTINCT c.value AS value, "
                "c.ref_value AS golden, c.inputs AS inputs, c.diff_inputs AS diff_inputs", {'no': PLANTED_LINE})]
            self.assertEqual(comb, [dict(value='0x25', golden='0xa5', inputs=5, diff_inputs=0)])
        finally:
            con.close()


class I2cStore(StoreChecks, unittest.TestCase):
    def test_two_process_style_changed_combinational_line_is_named(self):
        self.check_store(EX / 'stores' / 'i2c_master-b01.rl')

    def test_planted_line_is_the_one_in_the_combinational_block(self):
        lines = (EX / SRC).read_text().splitlines()
        self.assertEqual(lines[PLANTED_LINE - 1].strip(), 'data_next = s_axis_data_tdata;')
        self.assertEqual(lines[CLOCKED_WRITE - 1].strip(), 'data_reg <= data_next;')
        bug = json.loads((EX / 'bugs' / 'b01.json').read_text())
        self.assertEqual((bug['file'], bug['line']), (SRC, PLANTED_LINE))
        self.assertEqual(bug['before'], 'data_next = s_axis_data_tdata;')


@unittest.skipUnless(TOOLS, NO_TOOLS)
class I2cRebuild(StoreChecks, unittest.TestCase):
    def test_rebuild_gives_the_same_rows(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / 'i2c_master-b01.rl'
            stdout, mut = bs.build(bs.load_design(EX / 'i2c_master.json'), out, log=lambda *a: None)
            self.assertIn('270 observations (2 failing)', stdout)
            self.assertEqual((mut['file'], mut['file_line'], mut['line']), (SRC, PLANTED_LINE, PLANTED_LINE))
            self.check_store(out, rebuilt=True)
            self.assertNotIn(td.encode(), out.read_bytes(), 'the store must not contain the build folder path')


if __name__ == '__main__':
    unittest.main()
