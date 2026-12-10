"""examples/uart: the shipped stores, a rebuild from source, a small mutation campaign, and config errors.

The rebuild and campaign tests need iverilog, vvp and a Yosys build with the sim command.
Shipped stores are opened read-only, so their bytes do not change.
"""
from pathlib import Path
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'onboard'))
import build_store as bs  # noqa: E402
import campaign  # noqa: E402
from query import failing_checks, load_linemap, load_query, run as run_query  # noqa: E402


def run(con, query, params, linemap=None):
    """rows without the event number n (a store-specific id; origin_with_comb returns it)"""
    rows = run_query(con, query, params, linemap)
    assert all(isinstance(r['n'], int) for r in rows if 'n' in r), rows
    return [{k: v for k, v in r.items() if k != 'n'} for r in rows]

import relate  # noqa: E402

EX = ROOT / 'examples' / 'uart'
QD = ROOT / 'onboard' / 'queries'


def rebuild_tools_available():
    if not all(shutil.which(t) for t in ('iverilog', 'vvp', 'yosys')):
        return False
    # Yosys can exit successfully even when help does not recognize a command.
    result = subprocess.run(['yosys', '-Q', '-T', '-p', 'help'], capture_output=True, text=True)
    return result.returncode == 0 and any(line.split()[:1] == ['sim'] for line in result.stdout.splitlines())


TOOLS = rebuild_tools_available()
NO_TOOLS = 'rebuild requires iverilog, vvp and yosys with the sim command on PATH'

PLANTED = "data_reg <= {1'b1, s_axis_tdata & 8'h7f};"
DECL = 'reg [DATA_WIDTH:0] data_reg = 0;'

# per example: observation counts, rows of lines_in_every_failing_check, and the origin row of every failing check
EXPECTED = {
    'uart_tx': dict(
        store='uart_tx-u01.rl', obs=70, failing=2,
        every=[(69, DECL, 'rtl/uart_tx.v:69'), (74, 'assign txd = txd_reg;', 'rtl/uart_tx.v:74'),
               (97, PLANTED, 'rtl/uart_tx.v:97')],
        signal='data_reg', line=97,
        origins={  # check -> (edge, value, golden, inputs, hops)
            't02_binary:txd:73': (9, '0x125', '0x1a5', 2, 9),
            't03_mixed:txd:313': (185, '0x100', '0x180', 2, 9),
        }),
    'uart_loop': dict(
        store='uart_loop-h01.rl', obs=182, failing=8,
        every=[(70, DECL, 'rtl/uart_tx.v:69'), (98, PLANTED, 'rtl/uart_tx.v:97')],
        signal='uart_inst.uart_tx_inst.data_reg', line=98,
        origins={
            't02_binary:txd:73': (9, '0x125', '0x1a5', 2, 9),
            't02_binary:m_axis_tdata:86': (9, '0x125', '0x1a5', 2, 12),
            't02_binary:txd:169': (105, '0x17f', '0x1ff', 2, 9),
            't03_overrun:txd:169': (105, '0x143', '0x1c3', 2, 9),
            't02_binary:m_axis_tdata:182': (105, '0x17f', '0x1ff', 2, 12),
            't03_overrun:m_axis_tdata:182': (105, '0x143', '0x1c3', 2, 12),
            't03_overrun:txd:265': (201, '0x101', '0x181', 2, 9),
            't03_overrun:m_axis_tdata:278': (201, '0x101', '0x181', 2, 12),
        }),
}


class StoreChecks:
    def check_origin(self, rows, expected, check, rebuilt):
        if rebuilt:
            # Synthesis can change the path length while preserving the source and values.
            expected.pop('hops')
            rows = [{key: value for key, value in row.items() if key != 'hops'} for row in rows]
        self.assertEqual(rows, [expected], check)

    def check_store(self, store, exp, rebuilt=False):
        lm = load_linemap(store)
        self.assertIsNotNone(lm, f'missing line-map sidecar for {store}')
        con = relate.connect(str(store), read_only=True)
        try:
            n_obs = [dict(r)['n'] for r in con.execute('MATCH (o:Obs) RETURN count(o) AS n')][0]
            fails = failing_checks(con)
            self.assertEqual((n_obs, len(fails)), (exp['obs'], exp['failing']))
            self.assertEqual(sorted(fails), sorted(exp['origins']))
            every = run(con, load_query(QD / 'lines_in_every_failing_check.cypher'), {}, lm)
            rows = [(r['line'], r['statement'], r['source']) for r in every]
            if rebuilt:
                # Declaration-initialiser attribution (the `reg ... = 0;` line) differs between Yosys versions, so a
                # rebuilt store may list fewer of the shipped rows; the planted row must be there, nothing new.
                planted = (exp['line'], PLANTED, 'rtl/uart_tx.v:97')
                self.assertIn(planted, rows)
                self.assertTrue(set(rows) <= set(exp['every']), rows)
            else:
                self.assertEqual(rows, exp['every'])
            self.assertTrue(all(r['checks'] == r['failing'] == exp['failing'] for r in every))
            q = load_query(QD / 'origin_for_check.cypher')
            for check, (edge, value, golden, inputs, hops) in exp['origins'].items():
                rows = run(con, q, {'obs': check}, lm)
                self.check_origin(rows, dict(signal=exp['signal'], edge=edge, line=exp['line'], value=value,
                                             golden=golden, inputs=inputs, hops=hops, source='rtl/uart_tx.v:97'),
                                  check, rebuilt)
            # single-process style: no combinational statement is named, the answer is the write (line 97)
            q = load_query(QD / 'origin_with_comb.cypher')
            for check, (edge, value, golden, inputs, hops) in exp['origins'].items():
                rows = run(con, q, {'obs': check}, lm)
                self.check_origin(rows, dict(signal=exp['signal'], edge=edge, line=exp['line'], kind='write',
                                             written_at=exp['line'], hops=hops, diff_inputs=0, lines_named=1,
                                             confidence='clean', source='rtl/uart_tx.v:97'), check, rebuilt)
        finally:
            con.close()


class ShippedStores(StoreChecks, unittest.TestCase):
    def test_uart_tx_store(self):
        self.check_store(EX / 'stores' / EXPECTED['uart_tx']['store'], EXPECTED['uart_tx'])

    def test_uart_loop_store(self):
        self.check_store(EX / 'stores' / EXPECTED['uart_loop']['store'], EXPECTED['uart_loop'])


@unittest.skipUnless(TOOLS, NO_TOOLS)
class RebuildFromSource(StoreChecks, unittest.TestCase):
    def rebuild(self, name):
        exp = EXPECTED[name]
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / exp['store']
            stdout, mut = bs.build(bs.load_design(EX / f'{name}.json'), out, log=lambda *a: None)
            self.assertIn(f'{exp["obs"]} observations ({exp["failing"]} failing)', stdout)
            self.assertEqual((mut['file'], mut['file_line'], mut['line']), ('rtl/uart_tx.v', 97, exp['line']))
            self.check_store(out, exp, rebuilt=True)
            raw = out.read_bytes()
            self.assertNotIn(td.encode(), raw, 'the store must not contain the build folder path')

    def test_rebuild_uart_tx(self):
        self.rebuild('uart_tx')

    def test_rebuild_uart_loop(self):
        self.rebuild('uart_loop')


@unittest.skipUnless(TOOLS, NO_TOOLS)
class SmokeCampaign(unittest.TestCase):
    def test_three_mutants_seed_7(self):
        res = campaign.run_campaign(bs.load_design(EX / 'uart_tx.json'), 7, 3, None, 'smoke', log=lambda *a: None)
        got = [(r['id'], r['file_line'], r['op'], r['after'], r['failing_checks'], r['every_hit'], r['origin_hit'],
                r['guard_hit'], r.get('miss_reason')) for r in res['rows']]
        self.assertEqual(got, [
            ('x01', 95, 'CONST off-by-one', 'prescale_reg <= (prescale << 3)-2;', 38, False, False, False,
             'no_origin:write_without_cause_edges'),
            ('x02', 102, 'INVERT condition', 'if (!(bit_cnt > 1)) begin', 28, False, False, False,
             'no_event_at_planted_line'),
            ('x03', 89, 'REL ==/!=', 'end else if (bit_cnt != 0) begin', 31, False, False, True, None),
        ])
        h = res['headline']
        self.assertEqual((h['candidates_distinct'], h['mutants'], h['detected'], h['origin_hit'],
                          h['origin_or_guard_hit']), (44, 3, 3, 0, 1))


class ConfigErrors(unittest.TestCase):
    def write(self, td, cfg):
        p = Path(td) / 'cfg.json'
        p.write_text(json.dumps(cfg))
        return p

    def test_missing_key_and_missing_file(self):
        with tempfile.TemporaryDirectory() as td:
            with self.assertRaisesRegex(bs.OnboardError, 'missing key "top"'):
                bs.load_design(self.write(td, dict(name='x', sources=['a.v'])))
            cfg = dict(name='x', sources=['a.v'], top='t', clock='clk', outputs=['y'], stimuli=['s.stim'])
            with self.assertRaisesRegex(bs.OnboardError, 'source not found: a.v'):
                bs.load_design(self.write(td, cfg))

    def test_bug_before_must_match(self):
        design = bs.load_design(EX / 'uart_tx.json')
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / 'b.json'
            p.write_text(json.dumps(dict(file='rtl/uart_tx.v', line=96, before='data_reg <= x;', after='y;')))
            with self.assertRaisesRegex(bs.OnboardError, 'rtl/uart_tx.v:96 reads'):
                bs.load_bug(design, p)

    def test_missing_tools_message(self):
        old = os.environ.get('PATH', '')
        os.environ['PATH'] = ''
        try:
            with self.assertRaisesRegex(bs.OnboardError, 'missing on PATH: iverilog, vvp, yosys'):
                bs.check_tools()
        finally:
            os.environ['PATH'] = old


if __name__ == '__main__':
    unittest.main()
