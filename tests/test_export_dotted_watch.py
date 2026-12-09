"""A watched register inside a submodule has a dotted flattened name (`core.acc_reg`) and no `watch_short`.

Builds a two-module design from source with onboard/build_store.py, exports it with pipeline/export_web.py, starts
the viewer server on the store and checks that the page, the case data and the wave samples are there. Also reads a
store written the way older builders wrote it (raw dotted property names). Needs iverilog, vvp and yosys on PATH.
Nothing is written inside the repo.
"""
from pathlib import Path
import json
import subprocess
import sys
import tempfile
import unittest
from urllib.request import urlopen

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_claim_validator_local import Server  # noqa: E402
from test_constructs import TOOLS, Built  # noqa: E402

import relate  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'pipeline'))
from case_metadata import wave_names  # noqa: E402

TWO = """module acc (
    input  wire       clk,
    input  wire       rst,
    input  wire [3:0] a,
    output wire [3:0] y
);
reg [3:0] acc_reg;
always @(posedge clk) begin
    if (rst) begin
        acc_reg <= 4'd0;
    end else begin
        acc_reg <= acc_reg + a;
    end
end
assign y = acc_reg;
endmodule

module t (
    input  wire       clk,
    input  wire       rst,
    input  wire [3:0] a,
    output wire [3:0] q
);
acc core (.clk(clk), .rst(rst), .a(a), .y(q));
endmodule
"""
STIM = "inputs: rst a\n2 1 0\n2 0 1\n2 0 3\n2 0 5\n"


def export(store, out):
    return subprocess.run([sys.executable, str(ROOT / 'pipeline' / 'export_web.py'), str(store), str(out)],
                          capture_output=True, text=True, timeout=300)


class Names(unittest.TestCase):
    def test_plain_names_are_unchanged_and_dotted_ones_are_safe(self):
        self.assertEqual(wave_names(['pc', 'core.v0_reg', 'a.b.c', 'a_b_c', '1x']),
                         ['pc', 'core_v0_reg', 'a_b_c', 'a_b_c_2', '_1x'])
        self.assertEqual(wave_names(['x' * 80]), ['x' * 55])


@unittest.skipUnless(TOOLS, 'iverilog, vvp and yosys are needed on PATH')
class DottedWatch(unittest.TestCase):
    def test_dotted_watch_without_watch_short_works_end_to_end(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            b = Built(td, TWO, STIM, 'acc_reg <= acc_reg + a;', "acc_reg <= acc_reg + a + 4'd1;", ['q'],
                      extra={'watch': ['core.acc_reg']})
            self.assertEqual(b.rc, 0, b.stdout + b.stderr)
            self.assertNotIn('watch_short', b.cfg.read_text())
            out = td / 'case.json'
            r = export(b.store, out)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            data = json.loads(out.read_text())
            self.assertEqual(data['watch'], ['core_acc_reg'])
            self.assertEqual(data['case']['watch'], ['core_acc_reg'])
            self.assertIn('pre_core_acc_reg', data['wave']['cols'])
            i = data['wave']['cols'].index('post_core_acc_reg')
            vals = [row[i] for row in data['wave']['rows']]
            self.assertTrue(vals and all(v is not None for v in vals))
            # the viewer server opens the store and serves the page and the case data
            srv = Server(td, b.store, 'http://127.0.0.1:9/v1')
            try:
                with urlopen(f'http://127.0.0.1:{srv.port}/', timeout=60) as resp:
                    self.assertEqual(resp.status, 200)
                code, cases = srv.get('/cases.json')
                self.assertEqual(code, 200)
                [entry] = [c for c in cases if c['id'] == b.store.stem]
                code, served = srv.get('/' + entry['file'])
                self.assertEqual(code, 200)
                self.assertEqual(served['watch'], ['core_acc_reg'])
                j = served['wave']['cols'].index('post_core_acc_reg')
                self.assertTrue(any(row[j] is not None for row in served['wave']['rows']))
                self.assertGreater(len(served['obs']['rows']), 0)
            finally:
                srv.stop()

    def test_store_written_with_raw_dotted_property_names_still_exports(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            b = Built(td, TWO, STIM, 'acc_reg <= acc_reg + a;', "acc_reg <= acc_reg + a + 4'd1;", ['q'],
                      extra={'watch': ['core.acc_reg']})
            self.assertEqual(b.rc, 0, b.stdout + b.stderr)
            old = td / 'old.rl'
            old.write_bytes(b.store.read_bytes())
            db = relate.connect(str(old))
            db.execute('MATCH (m:CaseMeta) SET m.watch = $w', {'w': ['core.acc_reg']})
            for p in ('pre', 'post'):
                db.execute(f'MATCH (w:WaveSample) SET w.`{p}_core.acc_reg` = w.{p}_core_acc_reg, '
                           f'w.{p}_core_acc_reg = NULL')
            db.close()
            out = td / 'old.json'
            r = export(old, out)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            data = json.loads(out.read_text())
            self.assertEqual(data['watch'], ['core_acc_reg'])
            i = data['wave']['cols'].index('post_core_acc_reg')
            self.assertTrue(any(row[i] is not None for row in data['wave']['rows']))


if __name__ == '__main__':
    unittest.main()
