"""A local stand-in for the two OpenAI endpoints the server uses. Test helper only; never contacts OpenAI.

  GET  /v1/models     200 with the configured model ids, 401 for any other key
  POST /v1/responses  first turn: one submit_claim call built from the page's citation scope;
                      after a function_call_output: a short message that repeats the validation reason.
                      For the checks in `origin_checks` it plays the origin loop instead: find_origin, then
                      submit_claim on the origin event (n and recorded value), then an answer that names the
                      origin line (and the combinational line when the tool returns one) and its hop count.
                      With bad_field_first=True its first claim puts the signal name in `field`; after an
                      INVALID_FIELD result it resubmits with the first allowed field.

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
# The checks scripts/live_model_check.py asks about by default: the stub calls find_origin first for these.
ORIGIN_CHECKS = frozenset(DEFAULT_CLAIMS)


def _calls_and_outputs(items):
    """[(tool name, parsed output)] in order, pairing each function_call_output with its call."""
    names = {it.get('call_id'): it.get('name') for it in items if it.get('type') == 'function_call'}
    out = []
    for it in items:
        if it.get('type') == 'function_call_output':
            try:
                out.append((names.get(it.get('call_id')), json.loads(it['output'])))
            except (KeyError, ValueError):
                out.append((names.get(it.get('call_id')), {}))
    return out


class OpenAIStub:
    def __init__(self, keys, models=DEFAULT_MODELS, claim_value='0x80', event_n=1, port=0, claims=DEFAULT_CLAIMS,
                 origin_checks=ORIGIN_CHECKS, bad_field_first=False):
        self.keys = set(keys)
        self.models = list(models)
        self.claim_value, self.event_n, self.claims = claim_value, event_n, dict(claims or {})
        self.origin_checks, self.bad_field_first = set(origin_checks or ()), bad_field_first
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
                usage = {'input_tokens': 10, 'output_tokens': 5, 'total_tokens': 15}
                first = next((it.get('content') for it in items if it.get('role') == 'user'), '') or ''
                m = re.search(r'Page state: (\{.*\})\n', first)
                state = json.loads(m.group(1)) if m else {}
                scope = state.get('citation_scope', {})
                done = _calls_and_outputs(items)
                origin = next((o for name, o in done if name == 'find_origin'), None)
                claims = [o for name, o in done if name == 'submit_claim']

                def call(name, args, n=1):
                    return self.reply(200, {'output': [{'type': 'function_call', 'call_id': f'stub-{len(done) + n}',
                                                        'name': name, 'arguments': json.dumps(args)}],
                                            'usage': usage})

                def text(t):
                    return self.reply(200, {'output': [{'type': 'message', 'content': [
                        {'type': 'output_text', 'text': t}]}], 'usage': usage})

                if scope.get('obs_id') in stub.origin_checks and origin is None and not claims:
                    return call('find_origin', {'obs': state.get('obs')})
                rows = (origin or {}).get('origin') or []
                comb = (origin or {}).get('comb_origin') or []
                if origin is not None and rows and rows[0].get('n') is not None:
                    event_n, value, signal = rows[0]['n'], rows[0]['value'], rows[0]['signal']
                else:
                    (event_n, value), signal = stub.claims.get(scope.get('obs_id'), (stub.event_n, stub.claim_value)), 'out'
                claim = {**scope, 'kind': 'event_value', 'event_n': event_n, 'field': 'value', 'value': value}
                if not claims:
                    return call('submit_claim', {**claim, 'field': signal} if stub.bad_field_first else claim)
                last = claims[-1]
                if last.get('reason') == 'INVALID_FIELD' and len(claims) < 3:
                    return call('submit_claim', {**claim, 'field': ((last.get('allowed') or {}).get('field') or
                                                                   ['value'])[0]})
                reason, scope_kind = last.get('reason'), (last.get('scope') or {}).get('kind')
                if origin is None:
                    return text(f'Stub model answer ({model}): the cited write was checked, result {reason}.')
                if not rows and not comb:
                    return text(f'Stub model answer ({model}): the origin query returned no row for this check; '
                                f'the cited write was checked, result {reason}.')
                r = rows[0]
                where = f' ({r["source"]})' if r.get('source') else ''
                answer = (f'Stub model answer ({model}): the divergence origin is `{r["signal"]}` at edge '
                          f'{r["edge"]}, line `{r["line"]}`{where}, {r["hops"]} hops from the failing pin.')
                if comb:
                    c = comb[0]
                    answer += (f' The changed combinational statement is `{c["signal"]}` at line `{c["line"]}`'
                               f' (written at line {c["written_at"]}).')
                return text(answer + f' The cited origin write (event {event_n}) was checked: {reason}'
                                     f' ({scope_kind}).')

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
