"""The page's Model panel: a key pasted in the page, model choice, and the guards on those endpoints.

Every server here runs as a subprocess against tests/openai_stub.py on 127.0.0.1 with fake keys,
so its stdout/stderr and every file it writes (workspace store, temp files) can be searched for the key.
"""
import http.client
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from openai_stub import OpenAIStub  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
FAKE_KEY = 'sk-test-not-a-real-key-7f3a9c'
ENV_KEY = 'sk-test-env-key-not-real-41d2'
WRONG_KEY = 'sk-test-wrong-key-not-real-0b8e'
CASE, OBS_N, OBS_ID = 'picorv32-m01', 221, 'p03_branches:trap:172'
SUGGESTED = ['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']
LAUNCH = ('import sys, pathlib; sys.path.insert(0, {agent!r}); import workspace_store; '
          'workspace_store.WORKSPACE_DIR = pathlib.Path({ws!r}); import server; '
          'sys.argv = ["server.py"] + {argv!r}; server.main()')


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


class LiveServer:
    """agent/server.py in a subprocess with its own workspace and TMPDIR, logging to a file."""

    def __init__(self, stub, *args, env_key=None, model=None):
        self.dir = Path(tempfile.mkdtemp(prefix='model-panel-'))
        (self.dir / 'tmp').mkdir()
        self.port = free_port()
        self.log = self.dir / 'server.log'
        env = {k: v for k, v in os.environ.items() if not k.startswith('OPENAI_')}
        env.update(OPENAI_BASE_URL=stub.base_url, TMPDIR=str(self.dir / 'tmp'), PYTHONDONTWRITEBYTECODE='1')
        if env_key:
            env['OPENAI_API_KEY'] = env_key
        if model:
            env['OPENAI_MODEL'] = model
        code = LAUNCH.format(agent=str(ROOT / 'agent'), ws=str(self.dir / 'workspace'),
                             argv=['--port', str(self.port), *args])
        self.log_file = open(self.log, 'wb')
        self.proc = subprocess.Popen([sys.executable, '-c', code], cwd=ROOT, env=env,
                                     stdout=self.log_file, stderr=subprocess.STDOUT)
        self.seen = []  # every (status, headers, body) the server returned
        deadline = time.time() + 120
        while True:
            try:
                if self.request('GET', '/api/status')[0] == 200:
                    break
            except OSError:
                pass
            if self.proc.poll() is not None or time.time() > deadline:
                raise RuntimeError('server did not start: ' + self.log.read_text(errors='replace'))
            time.sleep(0.3)

    def request(self, method, path, body=None, headers=None, host=None, timeout=240):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=timeout)
        hdrs = {'Host': f'127.0.0.1:{self.port}' if host is None else host}
        if body is not None:
            hdrs['Content-Type'] = 'application/json'
        hdrs.update(headers or {})
        data = body if isinstance(body, (bytes, type(None))) else json.dumps(body).encode()
        conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        for k, v in hdrs.items():
            if v is not None:
                conn.putheader(k, v)
        if data is not None:
            conn.putheader('Content-Length', str(len(data)))
        conn.endheaders(data)
        resp = conn.getresponse()
        raw = resp.read()
        conn.close()
        self.seen.append((resp.status, str(resp.headers), raw))
        try:
            return resp.status, json.loads(raw)
        except ValueError:
            return resp.status, raw.decode(errors='replace')

    def post(self, path, body=None, **kw):
        return self.request('POST', path, {} if body is None else body, **kw)

    def ask(self, question='Cite the recorded write.', **kw):
        return self.post('/api/ask', {'case': CASE, 'question': question, 'page': {'obs': OBS_N}}, **kw)

    def stop(self):
        self.proc.terminate()
        try:
            self.proc.wait(timeout=20)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        self.log_file.close()

    def files(self):
        return [p for p in self.dir.rglob('*') if p.is_file()]


class ModelPanelTestBase(unittest.TestCase):
    server_args = ()
    env_key = None
    env_model = None

    @classmethod
    def setUpClass(cls):
        cls.stub = OpenAIStub([FAKE_KEY, ENV_KEY]).start()
        cls.srv = LiveServer(cls.stub, *cls.server_args, env_key=cls.env_key, model=cls.env_model)

    @classmethod
    def tearDownClass(cls):
        cls.srv.stop()
        cls.stub.stop()
        shutil.rmtree(cls.srv.dir, ignore_errors=True)

    def setUp(self):
        self.stub.models = ['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'stub-extra-model']
        if not self.server_args:
            self.srv.request('DELETE', '/api/model/key', {})
            self.srv.post('/api/model/select', {'model': self.env_model or SUGGESTED[0]})
        self.stub.requests.clear()

    def assert_no_secret(self, *secrets):
        """No response, header, log line or file written by the server holds any secret, or a long piece of one."""
        pieces = set()
        for s in secrets:
            pieces.add(s)
            pieces.update(s[i:i + 12] for i in range(len(s) - 11))
        for status, headers, body in self.srv.seen:
            for p in pieces:
                self.assertNotIn(p.encode(), body, f'response body {status}')
                self.assertNotIn(p, headers, f'response headers {status}')
        files = self.srv.files()
        self.assertIn(self.srv.log, files)
        for f in files:
            data = f.read_bytes()
            for p in pieces:
                self.assertNotIn(p.encode(), data, str(f))
        for method, path, _auth, _model in self.stub.requests:
            for s in secrets:
                self.assertNotIn(s, path)


class PageKeyTests(ModelPanelTestBase):
    def test_round_trip_with_page_key_leaves_no_trace_of_it(self):
        code, st = self.srv.request('GET', '/api/status')
        self.assertEqual((code, st['agent'], st['draft'], st['key_source']), (200, False, False, None))
        self.assertEqual((st['model'], st['suggested_models']), (SUGGESTED[0], SUGGESTED))
        code, res = self.srv.ask()
        self.assertEqual(code, 503)
        self.assertIn('No OpenAI API key', res['error'])

        code, res = self.srv.post('/api/model/connect', {'key': FAKE_KEY})
        self.assertEqual(code, 200, res)
        self.assertEqual((res['ok'], res['key_saved'], res['key_source'], res['agent']), (True, True, 'page', True))
        self.assertEqual(res['available_suggested'], SUGGESTED)
        self.assertEqual(res['other_models'], ['stub-extra-model'])
        self.assertIsNone(res['note'])
        self.assertEqual(self.stub.requests[-1][:3], ('GET', '/v1/models', f'Bearer {FAKE_KEY}'))

        code, ask = self.srv.ask()
        self.assertEqual(code, 200, ask)
        self.assertEqual(ask['model'], SUGGESTED[0])
        self.assertIn('Stub model answer (gpt-6.2-sol)', ask['answer'])
        self.assertEqual(ask['proposed_claim']['input_source'], 'live_model')
        self.assertEqual(ask['proposed_claim']['claim']['obs_id'], OBS_ID)
        self.assertEqual((ask['claim_validation']['status'], ask['claim_validation']['reason']),
                         ('supported', 'VALUE_MATCH'))
        posts = [r for r in self.stub.requests if r[1] == '/v1/responses']
        self.assertEqual({(r[2], r[3]) for r in posts}, {(f'Bearer {FAKE_KEY}', SUGGESTED[0])})

        # Write a bug and a verdict carrying the model's claim, so the workspace store exists on disk.
        code, bug = self.srv.post('/api/workflow/bug', {'case': CASE, 'obs_ids': [OBS_ID], 'actor': 'dv', 'title': 'Trap'})
        self.assertEqual(code, 200, bug)
        code, verdict = self.srv.post('/api/workflow/verdict', {
            'case': CASE, 'bug_id': bug['bug']['id'], 'kind': 'confirmed_rtl_bug', 'actor': 'rtl',
            'summary': ask['answer'], **ask['proposed_claim']})
        self.assertEqual(code, 200, verdict)
        self.assertEqual(self.srv.request('GET', f'/api/workflow/state?case={CASE}')[0], 200)
        self.assertEqual(self.srv.request('GET', '/api/status')[1]['key_source'], 'page')
        self.assertTrue(any(p.suffix == '.rl' for p in self.srv.files()), 'workspace store written')
        self.assert_no_secret(FAKE_KEY)

    def test_wrong_key_is_refused_and_not_echoed(self):
        code, res = self.srv.post('/api/model/connect', {'key': WRONG_KEY})
        self.assertEqual(code, 502)
        self.assertFalse(res['ok'])
        self.assertFalse(res['key_saved'])
        self.assertIn('rejected (401)', res['error'])
        self.assertIn('[redacted]', res['error'])
        self.assertIsNone(res['key_source'])
        self.assertFalse(res['agent'])
        self.assert_no_secret(WRONG_KEY)

    def test_forget_key_returns_to_no_key(self):
        self.assertEqual(self.srv.post('/api/model/connect', {'key': FAKE_KEY})[0], 200)
        code, res = self.srv.request('DELETE', '/api/model/key', {})
        self.assertEqual(code, 200)
        self.assertEqual((res['key_source'], res['agent'], res['draft']), (None, False, False))
        self.assertEqual(self.srv.ask()[0], 503)
        code, res = self.srv.post('/api/model/connect', {})
        self.assertEqual((code, res['error']), (400, 'Paste an OpenAI API key first.'))
        self.assert_no_secret(FAKE_KEY)

    def test_model_select_and_fallback_when_unavailable(self):
        self.stub.models = ['gpt-6.1-terra', 'gpt-6-luna', 'stub-extra-model']
        code, res = self.srv.post('/api/model/connect', {'key': FAKE_KEY})
        self.assertEqual(code, 200, res)
        self.assertEqual(res['model'], 'gpt-6.1-terra')
        self.assertEqual(res['note'], 'gpt-6.2-sol is not available to this key, so the model is now gpt-6.1-terra.')
        self.assertEqual(res['available_suggested'], ['gpt-6.1-terra', 'gpt-6-luna'])

        code, res = self.srv.post('/api/model/select', {'model': 'stub-extra-model'})
        self.assertEqual((code, res['model']), (200, 'stub-extra-model'))
        code, ask = self.srv.ask()
        self.assertEqual(code, 200, ask)
        self.assertEqual(ask['model'], 'stub-extra-model')
        self.assertEqual(self.stub.requests[-1][3], 'stub-extra-model')

        self.assertEqual(self.srv.post('/api/model/select', {'model': 'gpt-6.2-sol'})[0], 200)
        code, res = self.srv.ask()
        self.assertEqual(code, 503)
        self.assertIn('The model `gpt-6.2-sol` does not exist', res['error'])

        self.stub.models = ['only-other-model']
        code, res = self.srv.post('/api/model/connect', {})
        self.assertEqual((code, res['model'], res['available_suggested']), (200, 'gpt-6.2-sol', []))
        self.assertIn('neither is any suggested model', res['note'])
        self.assertEqual(res['other_models'], ['only-other-model'])
        self.assert_no_secret(FAKE_KEY)

    def test_input_limits(self):
        for bad in ['sk-has space-123456', 'sk-newline\n123456', 'sk-tab\t12345678', 'sk-nul\x0012345678',
                    'short', 'sk-' + 'a' * 600, 'sk-ünïcode-1234567', 12345678, ['sk-x']]:
            with self.subTest(key=repr(bad)[:30]):
                code, res = self.srv.post('/api/model/connect', {'key': bad})
                self.assertEqual(code, 400)
                self.assertIn('8 to 512 printable characters', res['error'])
        for bad in ['', 'gpt 6', '../etc', 'a' * 101, '<script>', 'x\n', '-lead', 7]:
            with self.subTest(model=repr(bad)[:30]):
                self.assertEqual(self.srv.post('/api/model/select', {'model': bad})[0], 400)
        self.assertEqual(self.srv.post('/api/model/select', {'model': 'ft:gpt-6.1-terra:org/x_1.2'})[0], 200)
        self.assertEqual(self.srv.post('/api/model/connect', b'x' * 5000)[0], 400)
        self.assertEqual(self.srv.post('/api/model/connect', b'[1]')[0], 400)
        self.assertEqual(self.srv.request('GET', '/api/status')[1]['key_source'], None)

    def test_host_guard(self):
        p = self.srv.port
        for host in [f'evil.example:{p}', f'127.0.0.1.nip.io:{p}', f'localhost.evil.example:{p}',
                     '192.168.1.10', '0.0.0.0', f'localhost:{p}/x', '']:
            with self.subTest(host=host):
                for method, path in [('POST', '/api/model/connect'), ('POST', '/api/model/select'),
                                     ('DELETE', '/api/model/key')]:
                    code, _ = self.srv.request(method, path, {'key': FAKE_KEY, 'model': 'x-model'}, host=host)
                    self.assertEqual(code, 403, (method, path))
        code, _ = self.srv.request('POST', '/api/model/connect', {'key': FAKE_KEY}, host=None,
                                   headers={'Host': None})
        self.assertEqual(code, 403)
        self.assertEqual(self.srv.request('GET', '/api/status')[1]['key_source'], None)
        for host in [f'localhost:{p}', 'localhost', f'127.0.0.1:{p}', f'[::1]:{p}', '[::1]', 'LOCALHOST:1']:
            with self.subTest(host=host):
                self.assertEqual(self.srv.post('/api/model/select', {'model': SUGGESTED[1]}, host=host)[0], 200)
        self.assertEqual(self.stub.requests, [], 'a refused request never reaches the model API')

    def test_origin_guard(self):
        p = self.srv.port
        for origin in ['http://evil.example', f'http://evil.example:{p}', 'null', f'https://127.0.0.1:{p}',
                       f'http://127.0.0.1:{p + 1}', f'http://localhost:{p}']:
            with self.subTest(origin=origin):
                code, _ = self.srv.post('/api/model/connect', {'key': FAKE_KEY}, headers={'Origin': origin})
                self.assertEqual(code, 403)
                self.assertEqual(self.srv.request('DELETE', '/api/model/key', {}, headers={'Origin': origin})[0], 403)
        self.assertEqual(self.srv.request('GET', '/api/status')[1]['key_source'], None)
        code, res = self.srv.post('/api/model/connect', {'key': FAKE_KEY}, headers={'Origin': f'http://127.0.0.1:{p}'})
        self.assertEqual((code, res['key_source']), (200, 'page'))
        code, _ = self.srv.post('/api/model/select', {'model': 'gpt-6-luna'}, host=f'localhost:{p}',
                                headers={'Origin': f'http://localhost:{p}'})
        self.assertEqual(code, 200)
        self.assert_no_secret(FAKE_KEY)

    def test_page_key_is_spent_only_by_this_page(self):
        p = self.srv.port
        responses = lambda: [r for r in self.stub.requests if r[1] == '/v1/responses']
        # No key yet: the guard does not apply, the request fails as before for want of a key.
        self.assertEqual(self.srv.ask(host='evil.example')[0], 503)
        self.assertEqual(self.srv.post('/api/model/connect', {'key': FAKE_KEY})[1]['key_source'], 'page')
        for kw in [{'host': 'evil.example'}, {'host': f'evil.example:{p}'}, {'host': '192.168.1.20:8000'},
                   {'host': '', 'headers': {}}, {'headers': {'Host': None}},
                   {'headers': {'Origin': 'http://evil.example'}}, {'headers': {'Origin': 'null'}},
                   {'headers': {'Origin': f'http://localhost:{p}'}}]:
            with self.subTest(**{k: str(v) for k, v in kw.items()}):
                code, res = self.srv.ask(**kw)
                self.assertEqual(code, 403, res)
                self.assertIn('key pasted in the page', res['error'])
                code, _ = self.srv.post('/api/testcase/draft', {'case': 'picorv32-m06'}, **kw)
                self.assertEqual(code, 403)
        self.assertEqual(responses(), [], 'a refused request never reaches the model API')
        for kw in [{}, {'headers': {'Origin': f'http://127.0.0.1:{p}'}},
                   {'host': f'localhost:{p}', 'headers': {'Origin': f'http://localhost:{p}'}},
                   {'host': f'[::1]:{p}'}]:
            with self.subTest(**{k: str(v) for k, v in kw.items()}):
                code, ask = self.srv.ask(**kw)
                self.assertEqual(code, 200, ask)
                self.assertEqual(ask['claim_validation']['reason'], 'VALUE_MATCH')
        self.assertEqual(len(responses()), 8)  # two model turns per allowed Ask
        self.assert_no_secret(FAKE_KEY)

    def test_methods_and_content_type(self):
        for path in ['/api/model/connect', '/api/model/select', '/api/model/key']:
            with self.subTest(path=path):
                self.assertEqual(self.srv.request('GET', path)[0], 405)
                self.assertNotEqual(self.srv.request('PUT', path, {})[0], 200)
        for ctype in ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', None]:
            with self.subTest(ctype=ctype):
                code, _ = self.srv.request('POST', '/api/model/connect', json.dumps({'key': FAKE_KEY}).encode(),
                                           headers={'Content-Type': ctype})
                self.assertEqual(code, 415)
        self.assertEqual(self.srv.request('DELETE', '/api/model/connect', {})[0], 405)
        self.assertEqual(self.srv.request('POST', '/api/model/key', {})[0], 405)
        self.assertEqual(self.srv.post('/api/model/select', {'model': 'gpt-6-luna'},
                                       headers={'Content-Type': 'application/json; charset=utf-8'})[0], 200)
        self.assertEqual(self.srv.request('GET', '/api/status')[1]['key_source'], None)


class EnvironmentKeyTests(ModelPanelTestBase):
    env_key = ENV_KEY
    env_model = 'gpt-6-luna'

    def test_env_key_works_and_page_key_overrides_until_forgotten(self):
        code, st = self.srv.request('GET', '/api/status')
        self.assertEqual((st['agent'], st['draft'], st['key_source'], st['model']), (True, True, 'environment', 'gpt-6-luna'))
        code, ask = self.srv.ask()
        self.assertEqual(code, 200, ask)
        self.assertEqual(ask['claim_validation']['reason'], 'VALUE_MATCH')
        self.assertEqual(self.stub.requests[-1][2:], (f'Bearer {ENV_KEY}', 'gpt-6-luna'))

        code, res = self.srv.post('/api/model/connect', {})
        self.assertEqual((code, res['ok'], res['key_saved'], res['key_source']), (200, True, False, 'environment'))
        code, res = self.srv.post('/api/model/connect', {'key': FAKE_KEY})
        self.assertEqual((code, res['key_source']), (200, 'page'))
        self.assertEqual(self.srv.ask()[0], 200)
        self.assertEqual(self.stub.requests[-1][2], f'Bearer {FAKE_KEY}')

        code, res = self.srv.request('DELETE', '/api/model/key', {})
        self.assertEqual((code, res['key_source'], res['agent']), (200, 'environment', True))
        self.assertEqual(self.srv.ask()[0], 200)
        self.assertEqual(self.stub.requests[-1][2], f'Bearer {ENV_KEY}')
        self.assert_no_secret(FAKE_KEY, ENV_KEY)

    def test_env_key_keeps_lan_and_cross_origin_behaviour(self):
        # The page-key guard does not apply to an environment key: same result as before it existed.
        for kw in [{'host': '192.168.1.20:8000'},
                   {'host': '192.168.1.20:8000', 'headers': {'Origin': 'http://192.168.1.20:8000'}},
                   {'headers': {'Origin': 'http://evil.example'}}]:
            with self.subTest(**{k: str(v) for k, v in kw.items()}):
                code, ask = self.srv.ask(**kw)
                self.assertEqual(code, 200, ask)
                self.assertEqual(self.stub.requests[-1][2], f'Bearer {ENV_KEY}')
        self.assert_no_secret(ENV_KEY)


class ScriptedModeTests(ModelPanelTestBase):
    server_args = ('--scripted',)

    def test_scripted_mode_unaffected(self):
        code, st = self.srv.request('GET', '/api/status')
        self.assertEqual((st['agent'], st['model'], st['key_source']), (True, 'scripted test sequence', None))
        code, res = self.srv.post('/api/model/connect', {'key': FAKE_KEY})
        self.assertEqual(code, 409)
        self.assertIn('scripted', res['error'])
        code, ask = self.srv.ask()
        self.assertEqual(code, 200, ask)
        self.assertTrue(ask['answer'].startswith('Scripted test run, no language model.'))
        self.assertEqual(ask['model'], 'scripted test sequence')
        self.assertEqual(self.stub.requests, [])
        self.assert_no_secret(FAKE_KEY)


class DvSessionTests(ModelPanelTestBase):
    server_args = ('--workflow-role', 'DV')
    env_key = ENV_KEY

    def test_dv_session_keeps_live_model_off(self):
        code, st = self.srv.request('GET', '/api/status')
        self.assertEqual((st['workflow_role'], st['agent'], st['draft']), ('DV', False, False))
        self.assertEqual(self.srv.post('/api/model/connect', {'key': FAKE_KEY}), (403, {'reason': 'ROLE_FORBIDDEN'}))
        self.assertEqual(self.srv.post('/api/model/select', {'model': 'x'}), (403, {'reason': 'ROLE_FORBIDDEN'}))
        self.assertEqual(self.srv.request('DELETE', '/api/model/key', {}), (403, {'reason': 'ROLE_FORBIDDEN'}))
        self.assertEqual(self.srv.ask(), (403, {'reason': 'ROLE_FORBIDDEN'}))
        self.assertEqual(self.stub.requests, [])
        self.assert_no_secret(FAKE_KEY, ENV_KEY)


class RedactTests(unittest.TestCase):
    def test_redact(self):
        sys.path.insert(0, str(ROOT / 'agent'))
        import server
        text = ('Incorrect API key provided: sk-proj-abc123XYZ. Authorization: Bearer tok-999 '
                '{"authorization": "Bearer zz"} key abcd****wxyz plain-secret-value')
        out = server.redact(text, 'plain-secret-value')
        for leak in ['sk-proj', 'abc123XYZ', 'tok-999', 'zz"', 'abcd', 'wxyz', 'plain-secret-value']:
            self.assertNotIn(leak, out)
        self.assertIn('Incorrect API key provided', out)


if __name__ == '__main__':
    unittest.main()
