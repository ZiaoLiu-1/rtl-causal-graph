"""scripts/live_model_check.py run as a subprocess against tests/openai_stub.py with fake keys.

The script starts its own agent/server.py per store; these tests check its exit codes, its result file, that the
fake key appears nowhere it can leak to, and that no server process is left behind.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from openai_stub import OpenAIStub  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / 'scripts' / 'live_model_check.py'
FAKE_KEY = 'sk-test-live-check-not-real-5e1b7d'
WRONG_KEY = 'sk-test-live-check-wrong-9c04aa'
TOP_KEYS = ('repo', 'date', 'python', 'relate_db', 'server_start_mode', 'model_availability', 'results',
            'negative_controls', 'total_wall_seconds', 'secret_scan')


def pieces(secret):
    return {secret} | {secret[i:i + 12] for i in range(len(secret) - 11)}


class LiveModelCheckTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.stub = OpenAIStub([FAKE_KEY]).start()

    @classmethod
    def tearDownClass(cls):
        cls.stub.stop()

    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.out = self.tmp / 'result.json'

    def env_file(self, text):
        path = self.tmp / '.env'
        path.write_text(text)
        return path

    def run_script(self, env_file, *extra, timeout=300):
        env = {k: v for k, v in os.environ.items() if not k.startswith('OPENAI_')}
        env['TMPDIR'] = str(self.tmp)
        cmd = [sys.executable, str(SCRIPT), '--env-file', str(env_file), '--base-url', self.stub.base_url,
               '--out', str(self.out), *extra]
        return subprocess.run(cmd, cwd=ROOT, env=env, capture_output=True, text=True, timeout=timeout)

    def server_processes(self):
        ps = subprocess.run(['ps', '-eo', 'args'], capture_output=True, text=True).stdout
        return [line for line in ps.splitlines() if 'workspace_store.WORKSPACE_DIR' in line and str(self.tmp) in line]

    def test_stub_run_succeeds_and_leaves_no_secret(self):
        env_file = self.env_file(f'# comment\nOTHER=1\nexport OPENAI_API_KEY="{FAKE_KEY}"  \n')
        r = self.run_script(env_file, '--stores', 'm01', '--models', 'gpt-6.2-sol,gpt-6-luna')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        raw = self.out.read_text()
        result = json.loads(raw)
        for k in TOP_KEYS:
            self.assertIn(k, result)
        self.assertEqual(result['secret_scan'], 'clean')
        self.assertEqual(result['model_availability'], {'gpt-6.2-sol': True, 'gpt-6-luna': True})
        self.assertEqual(len(result['results']), 2)
        for res in result['results']:
            self.assertEqual((res['http_status'], res['check'], res['store']), (200, 'p03_branches:trap:172', 'm01'))
            self.assertEqual(res['model_reported'], res['model_requested'])
            self.assertEqual([(c['status'], c['reason']) for c in res['claims']], [('supported', 'VALUE_MATCH')])
            self.assertEqual(res['usage']['total_tokens'], 30)
        self.assertEqual([(n['ran'], n['http_status'], n['reason']) for n in result['negative_controls']],
                         [(True, 422, 'VALUE_MISMATCH')])
        self.assertTrue(result['stores'][0]['key_forgotten'])
        for p in pieces(FAKE_KEY):
            self.assertNotIn(p, raw)
            self.assertNotIn(p, r.stdout)
            self.assertNotIn(p, r.stderr)
        # The key reached the stub only as a Bearer header, never anywhere else.
        self.assertTrue(any(a == f'Bearer {FAKE_KEY}' for _m, _p, a, _x in self.stub.requests))
        self.assertEqual(self.server_processes(), [])

    def test_expected_lines_from_a_manifest_and_a_stores_file(self):
        uart = ROOT / 'examples' / 'uart' / 'stores' / 'uart_loop-h01.rl'
        stores_file = self.tmp / 'stores.txt'
        stores_file.write_text(f'# one store per line\n{uart}\n')
        manifest = self.tmp / 'expect.json'
        manifest.write_text(json.dumps({str(uart): {'expect': 'rtl/uart_tx.v:97',
                                                    'check': 't02_binary:m_axis_tdata:86'}}))
        r = self.run_script(self.env_file(f'OPENAI_API_KEY={FAKE_KEY}\n'), '--stores-file', str(stores_file),
                            '--expect-file', str(manifest), '--models', 'gpt-6.2-sol')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        result = json.loads(self.out.read_text())
        [res] = result['results']
        self.assertEqual((res['check'], res['expected'], res['lead_is_expected'], res['lead_is_origin']),
                         ('t02_binary:m_axis_tdata:86', 'rtl/uart_tx.v:97', True, True))
        self.assertEqual(result['expected_totals'], {'gpt-6.2-sol': {
            'all': {'lead_is_expected': 1, 'asks': 1}, 'clean': {'lead_is_expected': 1, 'asks': 1}}})
        self.assertEqual((res['confidence'], res['hedged']), ('clean', None))
        self.assertIn('confidence', r.stdout.splitlines()[0])
        self.assertIn('lead_is_expected', r.stdout.splitlines()[0])
        self.assertIn('gpt-6.2-sol: lead is the expected line 1/1 over the stores with --expect (clean 1/1)', r.stdout)
        # --expect on the command line; a wrong expectation is counted as a miss.
        r = self.run_script(self.env_file(f'OPENAI_API_KEY={FAKE_KEY}\n'), '--stores', str(uart),
                            '--expect', f'{uart}=rtl/uart_tx.v:96', '--models', 'gpt-6.2-sol')
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        [res] = json.loads(self.out.read_text())['results']
        self.assertEqual((res['expected'], res['lead_is_expected']), ('rtl/uart_tx.v:96', False))
        # Without an expectation the columns are absent.
        r = self.run_script(self.env_file(f'OPENAI_API_KEY={FAKE_KEY}\n'), '--stores', str(uart),
                            '--models', 'gpt-6.2-sol')
        self.assertNotIn('lead_is_expected', r.stdout)
        self.assertNotIn('expected', json.loads(self.out.read_text())['results'][0])
        self.assertEqual(self.server_processes(), [])

    def test_one_bad_store_is_an_error_row_and_the_run_goes_on(self):
        bad = self.tmp / 'not-a-store.rl'
        bad.write_text('this is not a Relate store\n')
        r = self.run_script(self.env_file(f'OPENAI_API_KEY={FAKE_KEY}\n'), '--stores', str(bad), 'm01',
                            '--models', 'gpt-6.2-sol')
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        result = json.loads(self.out.read_text())
        for k in TOP_KEYS:
            self.assertIn(k, result)
        self.assertEqual(result['secret_scan'], 'clean')
        self.assertFalse(result['ok'])
        bad_rows = [x for x in result['results'] if x.get('error')]
        self.assertEqual([(x['store'], x['claims']) for x in bad_rows], [('not-a-store', [])])
        self.assertLess(len(bad_rows[0]['error']), 400)
        good = [x for x in result['results'] if not x.get('error')]
        self.assertEqual([(x['store'], x['http_status'], [c['status'] for c in x['claims']]) for x in good],
                         [('m01', 200, ['supported'])])
        self.assertEqual([(s['store'], bool(s.get('error'))) for s in result['stores']],
                         [('not-a-store', True), ('m01', False)])
        self.assertTrue(any(f.startswith('ERROR store not-a-store') for f in result['failures']))
        self.assertIn('store not-a-store ERROR', r.stdout)
        for p in pieces(FAKE_KEY):
            self.assertNotIn(p, r.stdout + r.stderr + self.out.read_text())
        self.assertEqual(self.server_processes(), [])

    def test_wrong_key_fails_clearly_without_echoing_it(self):
        r = self.run_script(self.env_file(f"OPENAI_API_KEY='{WRONG_KEY}'\n"), '--stores', 'm01', '--quick')
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('the API refused the key', r.stderr)
        self.assertIn('rejected (401)', r.stderr)
        result = json.loads(self.out.read_text())
        self.assertEqual((result['ok'], result['secret_scan']), (False, 'clean'))
        for p in pieces(WRONG_KEY):
            self.assertNotIn(p, r.stdout + r.stderr + self.out.read_text())
        self.assertEqual(self.server_processes(), [])

    def test_env_file_without_the_variable(self):
        r = self.run_script(self.env_file('FOO=bar\n# OPENAI_API_KEY=sk-test-commented-out-0000\n'))
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn('no OPENAI_API_KEY', r.stderr)
        self.assertNotIn('sk-test-commented', r.stdout + r.stderr)
        self.assertFalse(self.out.exists())
        self.assertEqual(self.server_processes(), [])


if __name__ == '__main__':
    unittest.main()
