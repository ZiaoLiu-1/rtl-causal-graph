"""A local stand-in for the two OpenAI endpoints the server uses. Test helper only; never contacts OpenAI.

  GET  /v1/models     200 with the configured model ids, 401 for any other key
  POST /v1/responses  first turn: one submit_claim call built from the page's citation scope;
                      after a function_call_output: a short message that repeats the validation reason

The 401 body deliberately echoes the presented key and Authorization header (worse than OpenAI does),
so tests can check that the server redacts upstream error text.

Run standalone for the browser check:  python3 tests/openai_stub.py --port 8765 --key <fake key>
"""
import argparse
import json
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DEFAULT_MODELS = ('gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'stub-extra-model')
# Per-observation claims (event_n, value) for the checks that scripts/live_model_check.py asks about;
# any other observation gets (event_n, claim_value) below.
DEFAULT_CLAIMS = {
    'p03_branches:mem_addr:122': (0, '0x00000004'),  # picorv32-m06, supported by the validator
    't02_binary:m_axis_tdata:86': (0, '0x25'),        # examples/uart uart_loop-h01 (local_store scope)
    't01_write:sda_o:98': (0, '0x0'),                 # examples/i2c i2c_master-b01 (local_store scope)
}


class OpenAIStub:
    def __init__(self, keys, models=DEFAULT_MODELS, claim_value='0x80', event_n=1, port=0, claims=DEFAULT_CLAIMS):
        self.keys = set(keys)
        self.models = list(models)
        self.claim_value, self.event_n, self.claims = claim_value, event_n, dict(claims or {})
        self.requests = []  # (method, path, authorization header, model)
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self, code, obj):
                body = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def authorized(self, model=None):
                auth = self.headers.get('Authorization', '')
                stub.requests.append((self.command, self.path, auth, model))
                if auth.removeprefix('Bearer ') in stub.keys:
                    return True
                self.reply(401, {'error': {
                    'message': f'Incorrect API key provided: {auth.removeprefix("Bearer ")}. '
                               f'Request header was Authorization: {auth}',
                    'type': 'invalid_request_error', 'code': 'invalid_api_key'}})
                return False

            def do_GET(self):
                if self.path != '/v1/models':
                    return self.reply(404, {'error': {'message': 'not found'}})
                if self.authorized():
                    self.reply(200, {'object': 'list', 'data': [
                        {'id': m, 'object': 'model', 'owned_by': 'stub'} for m in stub.models]})

            def do_POST(self):
                n = int(self.headers.get('Content-Length') or 0)
                payload = json.loads(self.rfile.read(n) or b'{}')
                if self.path != '/v1/responses':
                    return self.reply(404, {'error': {'message': 'not found'}})
                model = payload.get('model')
                if not self.authorized(model):
                    return
                if model not in stub.models:
                    return self.reply(404, {'error': {
                        'message': f'The model `{model}` does not exist or you do not have access to it.'}})
                items = payload.get('input') or []
                done = next((it for it in items if it.get('type') == 'function_call_output'), None)
                usage = {'input_tokens': 10, 'output_tokens': 5, 'total_tokens': 15}
                if done:
                    reason = json.loads(done['output']).get('reason')
                    text = f'Stub model answer ({model}): the cited write was checked, result {reason}.'
                    return self.reply(200, {'output': [{'type': 'message', 'content': [
                        {'type': 'output_text', 'text': text}]}], 'usage': usage})
                first = next((it.get('content') for it in items if it.get('role') == 'user'), '') or ''
                m = re.search(r'Page state: (\{.*\})\n', first)
                scope = (json.loads(m.group(1)) if m else {}).get('citation_scope', {})
                event_n, value = stub.claims.get(scope.get('obs_id'), (stub.event_n, stub.claim_value))
                claim = {**scope, 'kind': 'event_value', 'event_n': event_n, 'field': 'value', 'value': value}
                return self.reply(200, {'output': [{'type': 'function_call', 'call_id': 'stub-1',
                                                    'name': 'submit_claim', 'arguments': json.dumps(claim)}],
                                        'usage': usage})

        self.httpd = ThreadingHTTPServer(('127.0.0.1', port), Handler)
        self.httpd.daemon_threads = True
        self.base_url = f'http://127.0.0.1:{self.httpd.server_port}/v1'
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def start(self):
        self.thread.start()
        return self

    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=8765)
    ap.add_argument('--key', required=True)
    a = ap.parse_args()
    stub = OpenAIStub([a.key], port=a.port)
    print(f'OpenAI stub on {stub.base_url}', flush=True)
    stub.httpd.serve_forever()
