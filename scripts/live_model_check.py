#!/usr/bin/env python3
"""Check an OpenAI key and the Ask agent end to end, and leave a result file with no secret in it.

    python3 scripts/live_model_check.py --env-file ~/Desktop/.env

What it does (standard library only):
  1. reads OPENAI_API_KEY from --env-file (KEY=VALUE, `export ` and quotes tolerated) or from the environment;
  2. starts agent/server.py itself on a free loopback port, once per store, with NO key in the server's
     environment, and a temporary workspace so nothing is written into the repo;
  3. drives the same HTTP endpoints the page uses: /api/status -> /api/model/connect (the key travels only in
     that request body) -> /api/model/select -> /api/ask for each model on each store -> the negative control
     (a deliberately false claim sent to /api/workflow/verdict, which must answer 422) -> DELETE /api/model/key
     -> /api/status shows no key;
  4. writes --out (JSON) and prints a table. Columns: scope (archived_suite or local_store for each claim);
     origin (the check's best origin, computed by onboard/query.py, not by the model: the first row of
     origin_with_comb.cypher, a changed condition, combinational statement or write, else origin_for_check.cypher's);
     origin_line_named (the answer names it anywhere); lead_line / lead_is_origin (the first source line the answer
     mentions, and whether it is the origin). Each result keeps the raw find_origin results the model received.
     --asks N repeats each Ask N times and reports k/N. To measure the agent against known planted changes,
     --expect STORE=FILE:LINE (repeatable) or --expect-file MANIFEST.json ({store: "file:line"} or
     {store: {"expect": "file:line", "check": OBS_ID}}) add the columns expected and lead_is_expected and a
     per-model total, split by the origin query's confidence (clean or not). Columns confidence (that label) and
     hedged (for a label other than clean: the answer uses a hedge phrase or does not start with 'Divergence
     origin:') appear when the store's query reports confidence. --stores-file lists stores one per line.
     Each store still gets one server.
     Before finishing it scans the JSON text, the printed table and the
     servers' logs for the key and for every 12-character piece of it; a hit deletes the output file.

Exit code: 0 when every selected model produced at least one validator-supported claim on at least one store;
2 for a setup problem that affects every store (no key, key rejected, port taken); 3 when the secret scan found
something; 1 otherwise, which includes a store whose server did not start or whose case data could not be loaded:
that store gets a result row with `error` set, is listed in the summary, and the run goes on with the next store. Ctrl-C stops the servers (whole process group) and exits 130.
"""
import argparse
import atexit
import datetime
import http.client
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUNDLED = {'m01': 'picorv32-m01', 'm06': 'picorv32-m06', 'm22': 'picorv32-m22'}
DEFAULT_STORES = ['m06', 'examples/uart/stores/uart_loop-h01.rl', 'examples/i2c/stores/i2c_master-b01.rl']
# The failing check to ask about on bundled cases whose claims the validator can check.
PREFERRED_CHECK = {'picorv32-m06': 'p03_branches:mem_addr:122', 'picorv32-m01': 'p03_branches:trap:172'}
# The usual user question. It names no tool: the system prompt decides how the agent works it out.
QUESTION = ('Why is the output in the failing check open in the page wrong? Cite your key evidence with '
            'submit_claim and report its validation outcome and the source line.')
LAUNCH = ('import sys, pathlib; sys.path.insert(0, {agent!r}); import workspace_store; '
          'workspace_store.WORKSPACE_DIR = pathlib.Path({ws!r}); import server; '
          'sys.argv = ["server.py"] + {argv!r}; server.main()')
EXIT_FAIL, EXIT_SETUP, EXIT_SECRET, EXIT_INTR = 1, 2, 3, 130


class StoreError(Exception):
    """This store cannot be checked (its server did not start, its data did not load); the other stores still run."""


class Setup(Exception):
    """A problem that stops the run before or while talking to the API; the message is safe to print."""


# ----------------------------------------------------------------------------------------------------- the key
def parse_env_file(path):
    """Last OPENAI_API_KEY=... in the file; tolerates `export `, single or double quotes, comments."""
    try:
        text = Path(path).expanduser().read_text(encoding='utf-8-sig')
    except OSError as e:
        raise Setup(f'cannot read --env-file {path}: {e.strerror or e}') from None
    found = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith('#'):
            continue
        if line.startswith('export ') or line.startswith('export\t'):
            line = line[len('export'):].strip()
        name, eq, value = line.partition('=')
        if not eq or name.strip() != 'OPENAI_API_KEY':
            continue
        value = value.strip()
        if value[:1] in ('"', "'"):
            end = value.find(value[0], 1)
            value = value[1:end] if end > 0 else value[1:]
        else:
            value = re.split(r'\s+#', value, maxsplit=1)[0].strip()
        found = value
    if not found:
        raise Setup(f'no OPENAI_API_KEY=... line with a value in {path}')
    return found


def load_key(env_file):
    key = parse_env_file(env_file) if env_file else (os.environ.get('OPENAI_API_KEY') or '').strip()
    if not key:
        raise Setup('no key: pass --env-file PATH with an OPENAI_API_KEY=... line, or set OPENAI_API_KEY')
    if not re.fullmatch(r'[\x21-\x7e]{8,512}', key):
        raise Setup('the OPENAI_API_KEY value is not 8 to 512 printable characters without spaces '
                    '(check quotes and line breaks in the file)')
    return key


def key_pieces(key):
    return {key} | {key[i:i + 12] for i in range(max(len(key) - 11, 0))}


class Redactor:
    def __init__(self, key):
        self.key = key
        self.pieces = sorted(key_pieces(key), key=len, reverse=True)
        self.leaks = []  # where a piece of the key came back from the server

    def __call__(self, text):
        text = str(text)
        for p in self.pieces:
            text = text.replace(p, '[redacted]')
        return text

    def has(self, data):
        if isinstance(data, str):
            data = data.encode()
        return any(p.encode() in data for p in self.pieces)


# ------------------------------------------------------------------------------------------------- the server
def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def port_is_taken(port):
    with socket.socket() as s:
        try:
            s.bind(('127.0.0.1', port))
        except OSError:
            return True
    return False


class Server:
    """agent/server.py in its own process group, with a temp workspace and TMPDIR, logging to a file."""

    def __init__(self, workdir, name, case_args, port, base_url, redact, register=None):
        self.dir = Path(workdir) / name
        (self.dir / 'tmp').mkdir(parents=True)
        self.port, self.redact, self.log = port, redact, self.dir / 'server.log'
        if register:
            register(self)  # so the secret scan reads this log even when the server never comes up
        env = {k: v for k, v in os.environ.items() if not k.startswith('OPENAI_')}  # no key, no stray model
        env.update(OPENAI_BASE_URL=base_url, TMPDIR=str(self.dir / 'tmp'), PYTHONDONTWRITEBYTECODE='1')
        code = LAUNCH.format(agent=str(ROOT / 'agent'), ws=str(self.dir / 'workspace'),
                             argv=['--host', '127.0.0.1', '--port', str(port), *case_args])
        self.log_file = open(self.log, 'wb')
        self.proc = subprocess.Popen([sys.executable, '-c', code], cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                                     stdout=self.log_file, stderr=subprocess.STDOUT, start_new_session=True)
        deadline = time.time() + 120
        while True:
            try:
                if self.request('GET', '/api/status', timeout=5)[0] == 200:
                    return
            except OSError:
                pass
            if self.proc.poll() is not None or time.time() > deadline:
                tail = self.redact(' | '.join([x.strip() for x in self.log.read_text(errors='replace').splitlines() if x.strip()][-3:]))
                self.stop()
                raise StoreError(f'the server did not start: {tail.strip()}')
            time.sleep(0.2)

    def request(self, method, path, body=None, timeout=60):
        """(status, parsed JSON or text). The key, if the server ever echoed it, is redacted and noted."""
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=timeout)
        data = None if body is None else json.dumps(body).encode()
        headers = {'Content-Type': 'application/json'} if data is not None else {}
        try:
            conn.request(method, path, body=data, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            head = str(resp.headers)
        finally:
            conn.close()
        if self.redact.has(raw) or self.redact.has(head):
            self.redact.leaks.append(f'{method} {path} response')
        text = raw.decode(errors='replace')
        try:
            return resp.status, json.loads(self.redact(text))
        except ValueError:
            return resp.status, self.redact(text)

    def stop(self):
        """SIGTERM the whole process group, SIGKILL if it lingers; safe to call twice."""
        if self.proc.poll() is None or self._group_alive():
            for sig in (signal.SIGTERM, signal.SIGKILL):
                try:
                    os.killpg(self.proc.pid, sig)
                except ProcessLookupError:
                    break
                deadline = time.time() + 10
                while time.time() < deadline and (self.proc.poll() is None or self._group_alive()):
                    time.sleep(0.1)
                    self.proc.poll()
                if not self._group_alive():
                    break
        self.proc.poll()
        self.log_file.close()

    def _group_alive(self):
        try:
            os.killpg(self.proc.pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        return True


# ------------------------------------------------------------------------------------------------- the checks
def resolve_store(spec):
    """-> dict(spec, case, args, label) or (None, reason)."""
    if spec in BUNDLED:
        return {'spec': spec, 'case': BUNDLED[spec], 'args': [], 'label': spec, 'path': None}, None
    path = Path(spec).expanduser()
    if not path.is_absolute():
        path = Path.cwd() / path if (Path.cwd() / path).exists() else ROOT / path
    if not path.is_file():
        return None, f'store not found: {spec}'
    return {'spec': spec, 'case': path.stem, 'args': ['--store', str(path.resolve())], 'label': path.stem,
            'path': str(path.resolve())}, None


def pick_check(srv, store):
    """The failing check to ask about, from the server's own data: (obs_id, obs_n) or (None, reason)."""
    code, cases = srv.request('GET', '/cases.json')
    entry = next((c for c in cases if c.get('id') == store['case']), None) if code == 200 and isinstance(cases, list) else None
    if not entry:
        raise StoreError('the server does not list this case')
    code, data = srv.request('GET', '/' + entry['file'])
    if code != 200 or not isinstance(data, dict) or 'obs' not in data:
        raise StoreError(f'cannot read {entry["file"]} from the server (HTTP {code})')
    cols = data['obs']['cols']
    rows = [dict(zip(cols, r)) for r in data['obs']['rows']]
    failing = [r for r in rows if r.get('fail')]
    if not failing:
        return None, 'the store has no failing check'
    if store.get('check'):  # chosen in the --expect-file manifest
        row = next((r for r in failing if r['id'] == store['check']), None)
        if row is None:
            return None, f'{store["check"]} is not a failing check of this store'
        return (row['id'], row['n']), None
    wanted = PREFERRED_CHECK.get(store['case'])
    row = next((r for r in failing if r['id'] == wanted), failing[0])
    return (row['id'], row['n']), None


def store_keys(store):
    """The names a store can be given by in --expect and the manifest."""
    keys = {store['spec'], store['label'], store['case']}
    if store.get('path'):
        keys.add(store['path'])
    return keys


def load_expectations(a):
    """{store name or resolved path: {'expect': 'file:line' or None, 'check': obs id or None}}."""
    out = {}
    if a.expect_file:
        manifest = Path(a.expect_file).expanduser()
        try:
            data = json.loads(manifest.read_text())
        except (OSError, ValueError) as e:
            raise Setup(f'cannot read --expect-file {manifest}: {e}') from None
        if not isinstance(data, dict):
            raise Setup('--expect-file must hold a JSON object {store: "file:line" or {"expect", "check"}}')
        for name, value in data.items():
            value = value if isinstance(value, dict) else {'expect': value}
            path = Path(name).expanduser()
            if not path.is_absolute() and name not in BUNDLED and (manifest.parent / path).is_file():
                name = str((manifest.parent / path).resolve())
            elif path.is_file():
                name = str(path.resolve())
            out[name] = {'expect': value.get('expect'), 'check': value.get('check')}
    for item in a.expect or []:
        name, eq, where = item.rpartition('=')
        if not eq or ':' not in where:
            raise Setup(f'--expect needs STORE=FILE:LINE, got {item!r}')
        path = Path(name).expanduser()
        name = str(path.resolve()) if path.is_file() else name
        out.setdefault(name, {'expect': None, 'check': None})['expect'] = where
    return out


def is_expected(mention, expected):
    """A mention names the expected file:line (or its bare line number)."""
    if not expected or mention is None:
        return False
    return mention == expected if isinstance(mention, str) else str(mention) == expected.rsplit(':', 1)[-1]


def source_lines(text):
    found = set()
    # L98, line 98, line #98, line `98`, lines `236`
    for m in re.finditer(r'\bL`?(\d{1,6})\b|\blines?\s+[`#]*(\d{1,6})\b', text or '', re.IGNORECASE):
        found.add(int(m.group(1) or m.group(2)))
    return sorted(found)


# As agent/tools.py (LEAD_KIND_ORDER, HEDGE_PHRASES); kept here so this script stays standard-library only.
LEAD_KIND_ORDER = {'condition': 0, 'comb': 1, 'write': 2}
HEDGE_PHRASES = ('several lines qualify', 'not the origin', 'not the cause', 'may be downstream', 'not rated')
FILE_LINE = re.compile(r'([A-Za-z0-9_./-]+\.(?:v|sv|vh|svh)):(\d{1,6})\b')
BARE_LINE = re.compile(r'\bL`?(\d{1,6})\b|\blines?\s+[`#]*(\d{1,6})\b', re.IGNORECASE)


def mentions(text):
    """Source-line mentions in order of appearance: 'rtl/x.v:97' (file:line) or 98 (L98, line 98, line `98`)."""
    found = [(m.start(), m.group(0)) for m in FILE_LINE.finditer(text or '')]
    found += [(m.start(), int(m.group(1) or m.group(2))) for m in BARE_LINE.finditer(text or '')]
    return [value for _pos, value in sorted(found, key=lambda x: x[0])]


def is_origin(mention, origin):
    """A mention names the origin: its file:line, its store line, or the bare line number of its file:line."""
    if not origin:
        return False
    source = origin.get('source')
    if isinstance(mention, str):
        return mention == source
    return mention == origin.get('line') or (bool(source) and str(mention) == source.rsplit(':', 1)[-1])


def wrong_value(claim, rows):
    """A hex value that differs from the recorded one by one bit."""
    base = (rows[0].get(claim.get('field') or 'value') if rows else None) or claim.get('value')
    if not isinstance(base, str) or not re.fullmatch(r'0x[0-9a-fA-F]+', base):
        return '0x1'
    digits = len(base) - 2
    return '0x' + format(int(base, 16) ^ 1, f'0{digits}x')


def retryable(status, error):
    return status in (500, 502, 503, 504) and bool(re.search(
        r'returned (429|5\d\d)|did not answer|cannot reach|not JSON', error or ''))


def origin_reference(store, obs_id):
    """The best divergence origin of this check, computed independently of the model by onboard/query.py (a
    subprocess; this script stays standard-library only): the first row of onboard/queries/origin_with_comb.cypher
    (a changed condition, a combinational statement or the write) when the file exists and returns one, else the
    first row of origin_for_check.cypher. find_origin leads with the same row."""
    path = Path(store['path']) if store['path'] else ROOT / 'stores' / f'{store["case"]}.rl'

    def rows_of(name):
        query = ROOT / 'onboard' / 'queries' / f'{name}.cypher'
        if not query.is_file():
            return None
        cmd = [sys.executable, str(ROOT / 'onboard' / 'query.py'), str(path), str(query),
               '--param', f'obs={json.dumps(obs_id)}']
        try:
            out = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, timeout=300).stdout
        except (OSError, subprocess.SubprocessError):
            return None
        return [json.loads(ln) for ln in out.splitlines() if ln.startswith('{')]

    # The same lead-row rule as find_origin: a condition, then a combinational statement, then a write,
    # each in query order.
    best = sorted(rows_of('origin_with_comb') or [], key=lambda r: LEAD_KIND_ORDER.get(r.get('kind'), 3))
    if best:
        return {**best[0], 'query': 'origin_with_comb'}
    plain = rows_of('origin_for_check')
    return {**plain[0], 'query': 'origin_for_check'} if plain else None


def expected_totals(sessions):
    """model -> {'all' | 'clean' | 'not_clean': (Asks leading with the expected line, Asks)} over the stores with
    an expectation; clean / not_clean split by the origin query's confidence for the check."""
    out = {}
    for s in sessions:
        for r in s.get('results') or []:
            if r.get('expected'):
                groups = ['all', 'clean' if r.get('confidence') == 'clean' else 'not_clean']
                totals = out.setdefault(r['model_requested'], {})
                for g in groups:
                    k, n = totals.get(g, (0, 0))
                    totals[g] = (k + (r.get('lead_is_expected') is True), n + 1)
    return out


def reliability(sessions):
    """Per model and store: k/N Asks with a supported claim and k/N whose answer named the origin line."""
    out = []
    for s in sessions:
        by = {}
        for r in s.get('results') or []:
            by.setdefault(r['model_requested'], []).append(r)
        for model, runs in by.items():
            ok = sum(any(c.get('status') == 'supported' for c in r.get('claims') or []) for r in runs)
            named = sum(r.get('origin_line_named') is True for r in runs)
            lead = sum(r.get('lead_is_origin') is True for r in runs)
            secs = [r['wall_seconds'] for r in runs if isinstance(r.get('wall_seconds'), (int, float))]
            toks = [(r.get('usage') or {}).get('total_tokens') for r in runs]
            toks = [t for t in toks if isinstance(t, int)]
            origin = s.get('origin') or {}
            out.append({'model': model, 'store': s['store'], 'asks': len(runs), 'supported': ok,
                        'origin_line_named': named if s.get('origin') else None,
                        'lead_is_origin': lead if s.get('origin') else None,
                        'origin_line': origin.get('source') or origin.get('line'),
                        'mean_seconds': round(sum(secs) / len(secs), 1) if secs else None,
                        'mean_tokens': round(sum(toks) / len(toks)) if toks else None})
    return out


def ask_once(srv, store, check, model, a):
    obs_id, obs_n = check
    out = {'model_requested': model, 'store': store['label'], 'case': store['case'], 'check': obs_id}
    t0 = time.time()
    attempts = 0
    while True:
        attempts += 1
        try:
            status, res = srv.request('POST', '/api/ask', {'case': store['case'], 'question': QUESTION,
                                                           'page': {'obs': obs_n}}, timeout=a.ask_timeout)
        except (OSError, http.client.HTTPException) as e:
            status, res = 0, {'error': f'{type(e).__name__}: {e}'}
        err = res.get('error') if isinstance(res, dict) else str(res)
        if attempts <= a.retries and retryable(status, err):
            time.sleep(5)
            continue
        break
    out.update(http_status=status, wall_seconds=round(time.time() - t0, 1), attempts=attempts)
    if status != 200 or not isinstance(res, dict):
        out.update(model_reported=None, claims=[], final_validation=None, answer_source_lines=[],
                   names_source_line=False, usage={}, error=str(err)[:600])
        return out, None
    steps = res.get('steps') or []
    claims = []
    for step in (s for s in steps if s.get('tool') == 'submit_claim'):
        args = step.get('args') or {}
        vstatus, v = srv.request('POST', '/api/workflow/claim/validate', {'case': store['case'], 'claim': args})
        v = v if vstatus == 200 and isinstance(v, dict) else {}
        claims.append({'kind': args.get('kind'), 'event_n': args.get('event_n'), 'field': args.get('field'),
                       'value': args.get('value'), 'obs_id': args.get('obs_id'),
                       'status': v.get('status'), 'reason': v.get('reason'),
                       'scope': (v.get('scope') or {}).get('kind'),
                       'scope_store_sha256': (v.get('scope') or {}).get('store_sha256'),
                       'evidence_lines': sorted({r.get('line') for r in v.get('evidence_rows') or [] if r.get('line')}),
                       'args': args})
    final = res.get('claim_validation') or {}
    lines = source_lines(res.get('answer'))
    evidence = {n for c in claims for n in c['evidence_lines']}
    out.update(model_reported=res.get('model'), claims=[{k: v for k, v in c.items() if k != 'args'} for c in claims],
               final_validation={'status': final.get('status'), 'reason': final.get('reason')} if final else None,
               tools=[s.get('tool') for s in steps], tool_errors=[s['error'] for s in steps if s.get('error')][:5],
               answer_source_lines=lines, names_source_line=bool(lines),
               answer_line_matches_evidence=bool(set(lines) & evidence),
               usage=res.get('usage') or {}, server_seconds=res.get('seconds'),
               answer_mentions=mentions(res.get('answer')),
               answer_hedges=sorted(p for p in HEDGE_PHRASES if p in (res.get('answer') or '').lower()),
               answer_leads_plain=(res.get('answer') or '').lstrip().startswith('Divergence origin:'),
               find_origin_results=[s.get('origin_evidence') for s in steps if s.get('tool') == 'find_origin'],
               answer=(res.get('answer') or '')[:1500], error=None)
    # The negative control alters a claim the validator supported (a model may retry after a refusal).
    return out, next((c['args'] for c in claims if c['status'] == 'supported'),
                     next((c['args'] for c in claims), None))


def negative_control(srv, store, claim, evidence_rows):
    """A deliberately false claim sent to the verdict endpoint must be refused with 422."""
    out = {'store': store['label'], 'case': store['case']}
    if not claim:
        return {**out, 'ran': False, 'note': 'no model claim was available to alter'}
    false_claim = {**claim, 'field': claim.get('field') or 'value', 'value': wrong_value(claim, evidence_rows)}
    st, v = srv.request('POST', '/api/workflow/claim/validate', {'case': store['case'], 'claim': false_claim})
    out['validator'] = ({'status': v.get('status'), 'reason': v.get('reason'), 'scope': (v.get('scope') or {}).get('kind')}
                        if st == 200 and isinstance(v, dict) else {'http': st})
    st, bug = srv.request('POST', '/api/workflow/bug', {'case': store['case'], 'obs_ids': [claim['obs_id']],
                                                         'actor': 'dv', 'title': 'live model check'})
    if st != 200 or not isinstance(bug, dict) or 'bug' not in bug:
        return {**out, 'ran': False, 'note': f'could not file the bug the verdict needs (HTTP {st})'}
    st, res = srv.request('POST', '/api/workflow/verdict', {
        'case': store['case'], 'bug_id': bug['bug']['id'], 'kind': 'confirmed_rtl_bug', 'actor': 'rtl',
        'summary': 'deliberately false claim', 'claim': false_claim})
    reason = res.get('reason') if isinstance(res, dict) else None
    return {**out, 'ran': True, 'false_value': false_claim['value'], 'http_status': st, 'reason': reason,
            'refused': st == 422}


def run_store(store, key, models_arg, a, workdir, redact, port, base_url, report):
    """One server for one store: status, connect, every model, negative control, forget key. -> dict."""
    session = {'store': store['label'], 'case': store['case'], 'path': store['path'],
               'expect': store.get('expect'), 'check_requested': store.get('check')}
    try:
        srv = Server(workdir, f'srv-{store["label"]}', store['args'], port, base_url, redact,
                     register=report['servers'].append)
    except StoreError as e:
        return {**session, 'error': ' '.join(redact(str(e)).split())[:300]}
    try:
        st, status = srv.request('GET', '/api/status')
        session['status_before'] = {k: status.get(k) for k in ('agent', 'key_source', 'model')} if st == 200 else {'http': st}
        if st != 200 or status.get('key_source') is not None or status.get('agent'):
            raise Setup('the server reports a key before one was sent; refusing to continue')
        try:
            check, why = pick_check(srv, store)
        except StoreError as e:
            return {**session, 'error': ' '.join(redact(str(e)).split())[:300]}
        if not check:
            return {**session, 'skipped': why}
        session['check'] = check[0]
        session['origin'] = origin_reference(store, check[0])
        st, conn = srv.request('POST', '/api/model/connect', {'key': key}, timeout=60)
        if not isinstance(conn, dict):
            conn = {'error': str(conn)}
        session['connect'] = {'http_status': st, 'ok': conn.get('ok'), 'key_saved': conn.get('key_saved'),
                              'available_suggested': conn.get('available_suggested'),
                              'other_models': conn.get('other_models'), 'note': conn.get('note'),
                              'error': conn.get('error')}
        if st not in (200, 502) or not conn.get('ok') and not conn.get('key_saved'):
            session['connect_failed'] = conn.get('error') or f'HTTP {st}'
            return session
        models = models_arg or status.get('suggested_models') or []
        if a.quick and not models_arg:  # the first model this key can use
            usable = [m for m in models if m in (conn.get('available_suggested') or [])]
            models = (usable or models)[:1]
        session['models'] = list(models)
        results = []
        first_claim, first_rows = None, []
        for m in models:
            st, sel = srv.request('POST', '/api/model/select', {'model': m})
            if st != 200 or not isinstance(sel, dict) or sel.get('model') != m:
                results.append({'model_requested': m, 'store': store['label'], 'case': store['case'], 'check': check[0],
                                'http_status': st, 'error': f'select failed: {sel}'[:300], 'claims': []})
                continue
            for attempt in range(a.asks):
                res, claim = ask_once(srv, store, check, m, a)
                res['ask'] = attempt + 1
                res['origin_line'] = (session['origin'] or {}).get('line')
                res['origin_source'] = (session['origin'] or {}).get('source')
                said = res.get('answer_mentions') or []
                res['lead_line'] = said[0] if said else None
                res['origin_line_named'] = (None if res['origin_line'] is None or res.get('error')
                                            else any(is_origin(m, session['origin']) for m in said))
                res['lead_is_origin'] = (None if res['origin_line'] is None or res.get('error')
                                         else bool(said) and is_origin(said[0], session['origin']))
                res['confidence'] = (session['origin'] or {}).get('confidence')
                res['hedged'] = (None if res['confidence'] in (None, 'clean') or res.get('error')
                                 else bool(res.get('answer_hedges')) or not res.get('answer_leads_plain'))
                if store.get('expect'):
                    res['expected'] = store['expect']
                    res['lead_is_expected'] = (None if res.get('error')
                                               else bool(said) and is_expected(said[0], store['expect']))
                results.append(res)
                if claim and not first_claim:
                    first_claim = claim
                    _, v = srv.request('POST', '/api/workflow/claim/validate', {'case': store['case'], 'claim': claim})
                    first_rows = (v or {}).get('evidence_rows') or [] if isinstance(v, dict) else []
        session['results'] = results
        session['negative_control'] = negative_control(srv, store, first_claim, first_rows)
        st, _ = srv.request('DELETE', '/api/model/key', {})
        st2, after = srv.request('GET', '/api/status')
        session['key_forgotten'] = bool(st == 200 and st2 == 200 and after.get('key_source') is None and not after.get('agent'))
        return session
    finally:
        srv.stop()


# ----------------------------------------------------------------------------------------------------- output
def repo_info():
    def git(*args):
        try:
            return subprocess.run(['git', *args], cwd=ROOT, capture_output=True, text=True, timeout=20).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            return ''
    return {'commit': git('rev-parse', 'HEAD') or 'unknown', 'branch': git('rev-parse', '--abbrev-ref', 'HEAD') or 'unknown',
            'dirty': bool(git('status', '--porcelain', '--untracked-files=no'))}


def relate_version():
    try:
        from importlib.metadata import version
        return version('relate-db')
    except Exception:
        return 'unknown'


def availability(sessions, models):
    """model -> True/False (listed by the key's /models) from the first successful connect step."""
    conn = next((s['connect'] for s in sessions if s.get('connect') and s['connect'].get('ok')), None)
    if not conn:
        return {m: None for m in models}
    listed = set(conn.get('available_suggested') or []) | set(conn.get('other_models') or [])
    return {m: m in listed for m in models}


def summarize(sessions, models):
    """-> (rows for the table, failures one line each)."""
    rows, supported = [], {m: False for m in models}
    reasons = {m: [] for m in models}
    expecting = any(s.get('expect') for s in sessions)
    confidence_known = any((s.get('origin') or {}).get('confidence') for s in sessions)
    for s in sessions:
        for r in s.get('results') or []:
            claims = r.get('claims') or []
            verdicts = [f'{c.get("status")}:{c.get("reason")}' for c in claims] or ['no claim']
            if any(c.get('status') == 'supported' for c in claims):
                supported[r['model_requested']] = True
            elif r.get('error'):
                reasons.setdefault(r['model_requested'], []).append(f'{s["store"]}: {r["error"][:140]}')
            else:
                reasons.setdefault(r['model_requested'], []).append(f'{s["store"]}: {", ".join(verdicts)}')
            u = r.get('usage') or {}
            tokens = u.get('total_tokens') or ((u.get('input_tokens') or 0) + (u.get('output_tokens') or 0)) or '-'
            said = r.get('answer_mentions') or [f'L{n}' for n in r.get('answer_source_lines') or []]
            lines = ','.join(m if isinstance(m, str) else f'L{m}' for m in said) or '-'
            scopes = ' '.join(sorted({c.get('scope') or '-' for c in claims})) or '-'
            named = {True: 'yes', False: 'no'}.get(r.get('origin_line_named'), '-')
            lead = {True: 'yes', False: 'no'}.get(r.get('lead_is_origin'), '-')
            expect = ([r.get('expected') or '-',
                       {True: 'yes', False: 'no'}.get(r.get('lead_is_expected'), '-')] if expecting else [])
            rated = ([r.get('confidence') or '-', {True: 'yes', False: 'no'}.get(r.get('hedged'), '-')]
                     if confidence_known else [])
            rows.append([r['model_requested'], s['store'], r.get('ask', 1), r.get('http_status'),
                         f'{r.get("wall_seconds", 0):.1f}', r.get('model_reported') or '-', len(claims),
                         ' '.join(verdicts), scopes, lines, r.get('origin_source') or r.get('origin_line') or '-', named,
                         r.get('lead_line') or '-', lead, *rated, *expect, tokens])
    failures = [f'FAIL {m}: no validator-supported claim on any store ({"; ".join(reasons.get(m) or ["not asked"])})'
                for m in models if not supported[m]]
    return rows, failures


def render_table(rows, sessions, total):
    expecting = any(s.get('expect') for s in sessions)
    confidence_known = any((s.get('origin') or {}).get('confidence') for s in sessions)
    head = ['model', 'store', 'ask', 'HTTP', 'secs', 'reported', 'claims', 'validator', 'scope', 'line',
            'origin', 'origin_line_named', 'lead_line', 'lead_is_origin',
            *(['confidence', 'hedged'] if confidence_known else []),
            *(['expected', 'lead_is_expected'] if expecting else []), 'tokens']
    table = [head] + [[str(c) for c in r] for r in rows]
    widths = [max(len(r[i]) for r in table) for i in range(len(head))]
    out = ['  '.join(c.ljust(w) for c, w in zip(r, widths)).rstrip() for r in table]
    out.insert(1, '  '.join('-' * w for w in widths))
    for s in sessions:
        nc = s.get('negative_control')
        if nc:
            what = (f'refused with HTTP {nc["http_status"]} {nc["reason"]}' if nc.get('ran') and nc.get('refused')
                    else f'NOT refused (HTTP {nc.get("http_status")} {nc.get("reason")})' if nc.get('ran')
                    else f'not run ({nc.get("note")})')
            out.append(f'negative control on {s["store"]}: {what}')
        if s.get('skipped'):
            out.append(f'store {s["store"]} skipped: {s["skipped"]}')
        if s.get('error'):
            out.append(f'store {s["store"]} ERROR: {s["error"]}')
        if 'key_forgotten' in s and not s['key_forgotten']:
            out.append(f'WARNING: status still shows a key after Forget key on {s["store"]}')
    for x in reliability(sessions):
        named = '-' if x['origin_line_named'] is None else f'{x["origin_line_named"]}/{x["asks"]}'
        lead = '-' if x['lead_is_origin'] is None else f'{x["lead_is_origin"]}/{x["asks"]}'
        out.append(f'{x["model"]} on {x["store"]}: supported {x["supported"]}/{x["asks"]}, '
                   f'origin {x["origin_line"] or "-"} named {named}, lead is origin {lead}, '
                   f'mean {x["mean_seconds"]} s, mean {x["mean_tokens"]} tokens')
    for model, totals in expected_totals(sessions).items():
        k, n = totals['all']
        split = ', '.join(f'{g.replace("_", "-")} {totals[g][0]}/{totals[g][1]}' for g in ('clean', 'not_clean')
                          if g in totals)
        out.append(f'{model}: lead is the expected line {k}/{n} over the stores with --expect ({split})')
    out.append(f'total wall time {total:.0f} s')
    return '\n'.join(out)


def parse_args(argv):
    ap = argparse.ArgumentParser(description='Check an OpenAI key and the Ask agent end to end.')
    ap.add_argument('--env-file', help='file with an OPENAI_API_KEY=... line (default: the OPENAI_API_KEY variable)')
    ap.add_argument('--models', help='comma-separated model ids (default: the server\'s suggested list)')
    ap.add_argument('--stores', nargs='+', default=None,
                    help='m01/m06/m22 for a bundled case or a path to a .rl store '
                         f'(default: {" ".join(DEFAULT_STORES)})')
    ap.add_argument('--stores-file', help='file with one store per line (m01/m06/m22 or a .rl path; # comments)')
    ap.add_argument('--expect', action='append', metavar='STORE=FILE:LINE',
                    help='the known changed line of a store; adds the expected and lead_is_expected columns '
                         '(repeatable)')
    ap.add_argument('--expect-file', help='JSON manifest {store: "file:line"} or {store: {"expect": "file:line", '
                                          '"check": OBS_ID}}; its stores are used when no store is listed')
    ap.add_argument('--out', default='live_model_check.json', help='result file (default: %(default)s)')
    ap.add_argument('--base-url', default=None, help='OPENAI_BASE_URL for the server (default: the variable, else OpenAI)')
    ap.add_argument('--port', type=int, default=0, help='loopback port for the server (default: a free one)')
    ap.add_argument('--quick', action='store_true', help='first available model, m06 only')
    ap.add_argument('--ask-timeout', type=int, default=420, help='seconds to wait for one Ask (default: %(default)s)')
    ap.add_argument('--asks', type=int, default=1,
                    help='Asks per model and store, to measure reliability as k/N (default: %(default)s)')
    ap.add_argument('--retries', type=int, default=1, help='retries of an Ask after an API 429/5xx (default: %(default)s)')
    return ap.parse_args(argv)


def main(argv=None):
    a = parse_args(argv)
    started = time.time()
    workdir = Path(tempfile.mkdtemp(prefix='live-model-check-'))
    report = {'servers': []}

    def cleanup():
        for s in report['servers']:
            try:
                s.stop()
            except Exception:
                pass
        shutil.rmtree(workdir, ignore_errors=True)

    atexit.register(cleanup)
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
    out_path = Path(a.out).expanduser()
    try:
        key = load_key(a.env_file)
        redact = Redactor(key)
        if a.port and port_is_taken(a.port):
            raise Setup(f'port {a.port} is already in use; choose another with --port or leave it out')
        base_url = (a.base_url or os.environ.get('OPENAI_BASE_URL') or 'https://api.openai.com/v1').rstrip('/')
        expectations = load_expectations(a)
        listed = list(a.stores or [])
        if a.stores_file:
            try:
                lines = Path(a.stores_file).expanduser().read_text().splitlines()
            except OSError as e:
                raise Setup(f'cannot read --stores-file: {e}') from None
            listed += [ln.strip() for ln in lines if ln.strip() and not ln.strip().startswith('#')]
        if not listed and a.expect_file:
            listed = list(expectations)
        specs = ['m06'] if a.quick else (listed or DEFAULT_STORES)
        stores, skipped = [], []
        for spec in specs:
            s, why = resolve_store(spec)
            if s:
                wanted = next((expectations[k] for k in store_keys(s) if k in expectations), {})
                s.update(expect=wanted.get('expect'), check=wanted.get('check'))
            (stores if s else skipped).append(s or {'spec': spec, 'reason': why})
        models_arg = [m.strip() for m in a.models.split(',') if m.strip()] if a.models else None
        sessions, setup_error = [], None
        for store in stores:
            port = a.port or free_port()
            try:
                s = run_store(store, key, models_arg, a, workdir, redact, port, base_url, report)
            except Setup as e:
                setup_error = str(e)
                break
            sessions.append(s)
            if s.get('error'):
                print(f'store {s["store"]}: ERROR {s["error"][:200]}', file=sys.stderr)
            if s.get('connect_failed'):
                setup_error = f'the API refused the key: {redact(s["connect_failed"])}'
                break
        selected = models_arg or next((s['models'] for s in sessions if s.get('models')), [])
        rows, failures = summarize(sessions, selected)
        failures += [f'ERROR store {s["store"]}: {s["error"]}' for s in sessions if s.get('error')]
        total = time.time() - started
        table = render_table(rows, sessions, total)
        if redact.leaks:
            failures.append('LEAK: the server returned a piece of the key in ' + ', '.join(sorted(set(redact.leaks))))
        result = {
            'schema': 1, 'repo': repo_info(), 'date': datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
            'python': sys.version.split()[0], 'relate_db': relate_version(),
            'server_start_mode': 'subprocess of agent/server.py per store, 127.0.0.1, temp workspace, no key in its environment',
            'base_url': base_url, 'models': selected, 'question': QUESTION,
            'availability': {s['store']: {k: s['connect'].get(k) for k in ('ok', 'available_suggested', 'other_models', 'note')}
                             for s in sessions if s.get('connect')},
            'model_availability': availability(sessions, selected),
            'stores': [{k: s.get(k) for k in ('store', 'case', 'check', 'origin', 'expect', 'skipped', 'error', 'key_forgotten')}
                       for s in sessions]
                      + [{'store': x['spec'], 'skipped': x['reason']} for x in skipped],
            'results': [r for s in sessions for r in s.get('results') or []]
                       + [{'store': s['store'], 'case': s['case'], 'error': s['error'], 'claims': []}
                          for s in sessions if s.get('error')],
            'negative_controls': [s['negative_control'] for s in sessions if s.get('negative_control')],
            'reliability': reliability(sessions),
            'expected_totals': {m: {g: {'lead_is_expected': k, 'asks': n} for g, (k, n) in t.items()}
                                for m, t in expected_totals(sessions).items()},
            'total_wall_seconds': round(total, 1), 'failures': failures + ([setup_error] if setup_error else []),
            'ok': not failures and not setup_error,
        }
        for s in sessions:  # the redacted connect error text, if the key was refused
            if s.get('connect_failed'):
                result.setdefault('connect_errors', []).append({'store': s['store'], **{k: s['connect'].get(k) for k in ('http_status', 'error')}})
        for s in skipped:
            table += f'\nstore {s["spec"]} skipped: {s["reason"]}'
        # Secret scan: JSON text, printed table, and every server log.
        logs = ''.join(Path(s.log).read_text(errors='replace') for s in report['servers'] if s.log.exists())
        text = json.dumps(result, indent=2)
        hits = [n for n, blob in (('result', text), ('table', table), ('server log', logs)) if redact.has(blob)]
        if hits:
            if out_path.exists():
                out_path.unlink()
            print(f'SECRET SCAN FAILED: a piece of the key appears in the {", ".join(hits)}; no result file was written.',
                  file=sys.stderr)
            return EXIT_SECRET
        result['secret_scan'] = 'clean'
        text = json.dumps(result, indent=2)
        if redact.has(text):
            return EXIT_SECRET
        out_path.write_text(text + '\n')
        if setup_error:
            print(table)
            print(f'ERROR: {setup_error}', file=sys.stderr)
            print(f'result file: {out_path}', file=sys.stderr)
            return EXIT_SETUP
        print(table)
        for f in failures:
            print(f, file=sys.stderr)
        print(f'result file: {out_path} (secret scan: clean)')
        return EXIT_FAIL if failures else 0
    except Setup as e:
        print(f'ERROR: {e}', file=sys.stderr)
        return EXIT_SETUP
    except KeyboardInterrupt:
        print('interrupted; servers stopped, no result file written', file=sys.stderr)
        return EXIT_INTR
    finally:
        cleanup()


if __name__ == '__main__':
    sys.exit(main())
