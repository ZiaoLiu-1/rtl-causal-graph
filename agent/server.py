"""Local server for the RTL causal graph page, debugging agent, and live testcase runner.

  python agent/server.py                           # http://127.0.0.1:8000 (bundled examples)
  python agent/server.py --store path/to/out.rl    # inspect any user-built .rl store
  OPENAI_API_KEY=... python agent/server.py        # optional: a key from the environment

Serves web/ and answers:
  GET  /api/status          agent + local testcase runner availability
  POST /api/ask             run the Cypher debugging agent against the active .rl store
  POST /api/testcase/draft  draft a targeted RV32I testcase from graph relationships
  POST /api/testcase/run    simulate Golden vs DUT and return graph delta to append live
  POST /api/model/connect   test the key (one pasted in the page, or the current one) against GET {base}/models
  POST /api/model/select    choose the model id
  DELETE /api/model/key     forget the key pasted in the page

OPENAI_MODEL sets the starting model (default: the first of SUGGESTED_MODELS).
A key pasted in the page is kept only in this process's memory and overrides OPENAI_API_KEY until
"Forget key" or until the server stops. No endpoint returns any part of a key.
"""
import argparse
import atexit
import gzip
import hashlib
import hmac
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import parse_qs, quote, unquote
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tools import SPECS, CaseGraph, Tools, tool_result_text  # noqa: E402
import workspace_store  # noqa: E402
import claim_validator  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
# The one list of suggested models; the first is the default. The page reads it from /api/status.
SUGGESTED_MODELS = ('gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna')
MODEL = os.environ.get('OPENAI_MODEL') or SUGGESTED_MODELS[0]  # starting model
BASE_URL = os.environ.get('OPENAI_BASE_URL', 'https://api.openai.com/v1').rstrip('/')
MAX_ROUNDS = 12
_CLAIM_SIGNING_KEY = os.urandom(32)

INSTRUCTIONS = """You are a design-verification debugging assistant inside a web page that shows one RTL simulation
run with failing checks. The run is stored as a causal graph: each failing check (Obs) has a root event (the wrong
output pin value), and CAUSED_BY edges lead from each register write back to the earlier writes it depended on,
each attached to the source line that made it (AT). Edges are clock edges; values are hex.

Why a check fails (the usual question):
- Call find_origin first. If its result has answer_lead, begin your answer with that sentence unchanged, then say
  the origin rests on internal reference comparison and is a hypothesis, not proof.
- Cite answer.cite with submit_claim. If answer.cite_note is present, repeat it in your answer.
- If answer.confidence is not clean, keep answer_lead's wording about it and mention one of store_warnings if any.
  For a label other than unrated, also say that the cited value is verified but the cause is uncertain.
- After a found origin, trace_value is optional. If you use it, report its endpoint only as supporting detail on
  the path from the pin, never as the cause.
- If find_origin returns no answer, say so in one sentence, then use trace_value: report its classification,
  recorded inputs and guards, and whether it used internal reference comparison. Keep hold dependencies and
  structural pin drivers distinct from reference divergence candidates.

How to work:
- submit_claim: copy case_id, revision_sha, run_id and obs_id exactly from citation_scope in the page state, and
  take exact values or event path from the tools. Report its validation outcome and its scope label. If it is
  rejected (for example INVALID_FIELD), fix the claim using the allowed values in the result and submit it again.
- Ground every claim in tool results. Quote signal names, edges, values and line numbers exactly as returned.
- If the user does not name a failure, use the one open in the page (given in the page state); otherwise call
  list_failures and pick the earliest one that matches.
- To connect a failure to a specific line or signal, use find_cause_paths. To see how many failures one statement
  explains, use failures_sharing_line or analyze_test_coverage.
- If the user asks to generate, verify, or test a hypothesis with a new testcase, call analyze_test_coverage first
  and then call run_generated_testcase with minimal RV32I assembly.
- Show your finding in the page before your final answer: show_failure, then highlight_lines for the origin line
  (or the key statement); when you have event numbers of a path, show_path with them in order.
- Report suspicious-line rankings and reference divergence candidates as investigation leads.
  Describe intervention results only for the tested observation, intervention, and controls.
- Answer in the user's language, in a few short sentences or a short list. Use `code` for signals and lines.
"""


# ------------------------------------------------------------------------------------------------ model clients
class ModelError(Exception):
    pass


# Model settings changed from the page. Process memory only: never written to disk, logged or returned.
_model_lock = threading.Lock()
_model_state = {'page_key': None, 'model': MODEL}
_KEY_RE = re.compile(r'[\x21-\x7e]{8,512}')  # printable ASCII, no whitespace or control characters
_MODEL_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}')
_SECRET_PATTERNS = (
    re.compile(r'(?i)(authorization["\']?\s*[:=]\s*["\']?)[^\s,"\'}]+(\s+[^\s,"\'}]+)?'),
    re.compile(r'(?i)\bbearer\s+[^\s,"\'}]+'),
    re.compile(r'sk-[A-Za-z0-9_\-*.]{3,}'),
    re.compile(r'[^\s"\']*\*{3,}[^\s"\']*'),  # masked echoes such as abcd****wxyz
)


def active_key():
    with _model_lock:
        return _model_state['page_key'] or os.environ.get('OPENAI_API_KEY') or None


def key_source():
    with _model_lock:
        if _model_state['page_key']:
            return 'page'
    return 'environment' if os.environ.get('OPENAI_API_KEY') else None


def current_model():
    with _model_lock:
        return _model_state['model']


def redact(text, *keys):
    """Remove anything that looks like an API key or an Authorization header from upstream text."""
    text = str(text)
    for k in (*keys, _model_state['page_key'], os.environ.get('OPENAI_API_KEY')):
        if k:
            text = text.replace(k, '[redacted]')
    for pat in _SECRET_PATTERNS:
        text = pat.sub(lambda m: (m.group(1) if pat.groups and m.group(1) else '') + '[redacted]', text)
    return text


def responses_call(payload):
    key = active_key()
    if not key:
        raise ModelError('No OpenAI API key: open Model in the page and paste a key, '
                         'or set OPENAI_API_KEY on the machine running the server.')
    req = urllib.request.Request(
        f'{BASE_URL}/responses',
        data=json.dumps(payload).encode(),
        headers={'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'},
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        body = redact(e.read().decode(errors='replace')[:600], key)
        raise ModelError(f'model API returned {e.code}: {body}') from None
    except urllib.error.URLError as e:
        raise ModelError(redact(f'cannot reach the model API at {BASE_URL}: {e.reason}', key)) from None
    except TimeoutError:
        raise ModelError(f'the model API at {BASE_URL} did not answer within 120 seconds') from None
    except ValueError:
        raise ModelError(f'the model API at {BASE_URL} returned a response that is not JSON') from None


def list_models(key):
    """GET {BASE_URL}/models with this key; returns (ids, None) or (None, (status, message))."""
    req = urllib.request.Request(f'{BASE_URL}/models', headers={'Authorization': f'Bearer {key}'})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            data = json.loads(r.read())
    except urllib.error.HTTPError as e:
        body = redact(e.read().decode(errors='replace')[:400], key)
        hint = {401: 'The key was rejected (401). Check that it is complete and still active.',
                403: 'The key is valid but may not list models (403).'}.get(e.code, f'The model API returned {e.code}.')
        return None, (e.code, f'{hint} {body}'.strip())
    except urllib.error.URLError as e:
        return None, (0, redact(f'Cannot reach the model API at {BASE_URL}: {e.reason}', key))
    except TimeoutError:
        return None, (0, f'The model API at {BASE_URL} did not answer within 30 seconds.')
    except ValueError:
        return None, (0, f'The model API at {BASE_URL} returned a model list that is not JSON.')
    rows = data.get('data') if isinstance(data, dict) else None
    ids = [r['id'] for r in rows or [] if isinstance(r, dict) and isinstance(r.get('id'), str)
           and _MODEL_RE.fullmatch(r['id'])]
    return sorted(set(ids))[:500], None


def openai_turn(history, model=None):
    """One model call over the conversation items; returns (text, calls, output_items, usage)."""
    resp = responses_call({'model': model or current_model(), 'instructions': INSTRUCTIONS, 'input': history, 'tools': SPECS})
    out = resp.get('output') or []
    text = ''.join(c.get('text', '') for it in out if it.get('type') == 'message'
                   for c in it.get('content') or [] if c.get('type') == 'output_text')
    calls = [it for it in out if it.get('type') == 'function_call']
    return text, calls, out, resp.get('usage') or {}


class ScriptedModel:
    """A fixed tool sequence for automated tests of the tools and the page actions. Not a language model.

    Trace mode follows the system prompt's origin-first flow: find_origin, then trace_value as supporting detail,
    show_failure, show_path, highlight_lines (the origin line, else the trace endpoint), submit_claim (the
    origin's answer.cite, else the trace endpoint), and an answer that leads with answer_lead."""

    def __init__(self, obs, mode='trace', probe_name=None, probe_asm=None, claim_scope=None):
        self.obs, self.step, self.trace, self.origin = obs, 0, {}, {}
        self.mode = mode
        self.probe_name = probe_name
        self.probe_asm = probe_asm
        self.probe_out = {}
        self.claim_scope = claim_scope
        self.plan = None
        self.last_call = None

    def turn(self, history):
        last = next((it for it in reversed(history) if it.get('type') == 'function_call_output'), None)
        if last and self.last_call:
            output = json.loads(last['output'])
            if self.mode == 'probe' and self.last_call == 'run_generated_testcase':
                self.probe_out = output
            elif self.last_call == 'find_origin':
                self.origin = output
            elif self.last_call == 'trace_value':
                self.trace = output
            self.last_call = None
        self.step += 1

        def call(name, args):
            self.last_call = name
            return '', [{'type': 'function_call', 'call_id': f's{self.step}', 'name': name,
                         'arguments': json.dumps(args)}], [], {}

        if self.mode == 'probe':
            if self.step == 1:
                asm = self.probe_asm or 'addi x1, x0, 1\naddi x2, x0, 2\nblt x1, x2, 8\naddi x3, x0, 1\nebreak'
                return call('run_generated_testcase', {
                    'name': self.probe_name or 'agent_blt_probe',
                    'description': 'Scripted test probe verifying add_testcase and select actions',
                    'asm': asm,
                })
            text = (f"Scripted test run, no language model. Simulated probe `{self.probe_out.get('test')}`: "
                    f"{self.probe_out.get('fail_obs')}/{self.probe_out.get('total_obs')} failing checks.")
            return text, [], [], {}

        if self.step == 1:
            return call('find_origin', {'obs': self.obs})
        if self.step == 2:
            return call('trace_value', {'obs': self.obs})
        found = self.origin.get('answer') or {}
        at = self.trace.get('computed_at') or {}
        if self.plan is None:
            self.plan = [('show_failure', {'obs': self.obs}),
                         ('show_path', {'obs': self.obs, 'events': self.trace.get('path_events', [])})]
            if found.get('line'):
                self.plan.append(('highlight_lines', {'lines': [found['line']], 'label': 'divergence origin'}))
            elif at.get('line'):
                self.plan.append(('highlight_lines', {'lines': [at['line']], 'label': self.trace.get(
                    'verdict', 'recorded dependency').replace('_', ' ')}))
            cite = found.get('cite') or ({'event_n': at['event'], 'value': at['value']}
                                         if at.get('value') is not None else None)
            if self.claim_scope and cite:
                self.plan.append(('submit_claim', {**self.claim_scope, 'kind': 'event_value',
                                                   'event_n': cite['event_n'], 'field': 'value',
                                                   'value': cite['value']}))
        if self.plan:
            return call(*self.plan.pop(0))
        ins = ', '.join(f"`{i['signal']}` = {i['value']}" for i in self.trace.get('inputs_of_that_write', [])
                        if i.get('relation') == 'data')
        first = (self.trace.get('steps') or [{}])[0]
        lead = self.origin.get('answer_lead') or 'The origin query returned no row for this check.'
        note = f" {found['cite_note']}" if found.get('cite_note') else ''
        text = (f"Scripted test run, no language model. {lead}{note} Supporting detail: `{first.get('signal')}` "
                f"read {first.get('value')} at Edge {first.get('edge')}, expected {first.get('expected')}; the "
                f"recorded trace from the pin ends at `{at.get('signal')}` at Edge {at.get('edge')} "
                f"(L{at.get('line')}). Recorded data inputs: {ins}. {self.trace.get('note', '')} "
                f"Mode: {self.trace.get('reference_mode', 'unknown')}.")
        return text, [], [], {}


# -------------------------------------------------------------------------------------- custom --store overlay
_custom_overlay = None  # {'id', 'store', 'cases_json', 'data_dir'}


def prepare_custom_store(store_path: Path):
    """Prepare the compact browser export and optional reference sidecar for a custom store."""
    global _custom_overlay
    store_path = store_path.resolve()
    if not store_path.exists():
        raise FileNotFoundError(f'Relate store not found: {store_path}')

    tmp_dir = Path(tempfile.mkdtemp(prefix='rtl-graph-store-'))
    atexit.register(lambda: shutil.rmtree(tmp_dir, ignore_errors=True))
    data_dir = tmp_dir / 'data'
    data_dir.mkdir(parents=True, exist_ok=True)
    case_id = store_path.stem
    out_json = data_dir / f'{case_id}.json'

    export_script = ROOT / 'pipeline' / 'export_web.py'
    subprocess.run([sys.executable, str(export_script), str(store_path), str(out_json)], check=True)
    exported = json.loads(out_json.read_text())
    cm = exported.get('case') or {}
    fail_obs = cm.get('fail_obs', 0)
    total_tests = cm.get('total_tests', 0)

    export_sha256 = hashlib.sha256(out_json.read_bytes()).hexdigest()
    entry = {
        'id': case_id,
        'name': exported['display_name'],
        'badge': 'Custom .rl store',
        'custom': True,
        'export_sha256': export_sha256,
        'summary': f'{total_tests} test(s), {fail_obs} failing checks',
        'file': f'data/{quote(case_id, safe="")}.json',
        'store': str(store_path),
        'design': cm.get('design') or cm.get('top') or case_id,
        'tagline': 'Opened from a local Relate store.',
        'why_relate': 'The browser imports this compact export into an in-memory Relate WASM graph for interactive queries.',
        'walkthrough_question': 'What is the data path of this error?',
        'suggested_questions': [
            'What is the data path of this error?',
            'Which tests pass and fail, and where does each failing test diverge first?',
            'Which register writes sit on the most failure cause chains?',
        ],
    }
    _custom_overlay = {
        'id': case_id,
        'store': store_path,
        'cases_json': json.dumps([entry], indent=2).encode(),
        'data_dir': data_dir,
        # The local claim scope: this store's SHA-256 and Line-text RTL SHA-256, pinned now.
        'claim_scope': claim_validator.pin_local_store(case_id, store_path),
    }
    return entry


# --------------------------------------------------------------------------------------------------- the agent
# Relate connections are bound to the thread that opened them: all graph work runs on this one worker thread.
_graphs, _worker = {}, ThreadPoolExecutor(max_workers=1, thread_name_prefix='relate')


def case_store(case_id):
    if _custom_overlay and (not case_id or case_id == _custom_overlay['id']):
        return _custom_overlay['store']
    cases = json.loads((ROOT / 'web' / 'cases.json').read_text())
    for c in cases:
        if c['id'] == case_id and c.get('store'):
            return (ROOT / c['store']).resolve()
    return None


def _invalidate_graph_cache(case_id):
    base = case_store(case_id)
    if base is None:
        return
    targets = {base.resolve(), workspace_store.workspace_store_path(case_id, base).resolve()}
    for k in list(_graphs.keys()):
        if Path(k).resolve() in targets:
            g = _graphs.pop(k, None)
            if g is not None:
                try:
                    g.close()
                except Exception:
                    pass


def _get_graph(case_id):
    base = case_store(case_id)
    if base is None or not base.exists():
        raise ModelError(f'no .rl store for case {case_id!r}; build it with pipeline/build_graph.py')
    store = workspace_store.active_read_store(case_id, base)
    g = _graphs.get(store)
    if g is None:
        g = _graphs[store] = CaseGraph(store, custom=bool(_custom_overlay and base == _custom_overlay['store']))
    return g


def _all_case_stores():
    if _custom_overlay:
        return {_custom_overlay['id']: _custom_overlay['store']}
    out = {}
    for c in json.loads((ROOT / 'web' / 'cases.json').read_text()):
        if c.get('id') and c.get('store'):
            out[c['id']] = (ROOT / c['store']).resolve()
    return out


def _persist_probe_on_worker(case_id, res):
    """Persist simulated probe delta into copy-on-write workspace store. Must be called on _worker thread."""
    base = case_store(case_id)
    if base is None or not base.exists() or not res.get('delta'):
        return None
    _invalidate_graph_cache(case_id)
    persisted = workspace_store.append_probe_to_workspace(
        case_id,
        base,
        res['delta'],
        run_meta={
            'run_id': res.get('run_id'),
            'run_digest': res.get('run_digest'),
            'asm': res.get('asm') or '',
            'asm_sha256': res.get('asm_sha256'),
            'description': res.get('description') or '',
            'qualifiers': res.get('qualifiers'),
            'actor': 'agent' if res.get('_from_agent') else 'DV',
            'role': 'DV',
        },
    )
    _invalidate_graph_cache(case_id)
    return persisted


def run_agent(case_id, question, page, scripted=False):
    return _worker.submit(_run_agent, case_id, question, page, scripted).result()


def _run_agent(case_id, question, page, scripted):
    g = _get_graph(case_id)
    g.log = []

    def _on_probe(res):
        res['_from_agent'] = True
        persisted = _persist_probe_on_worker(case_id, res)
        old_log = tools.g.log
        tools.g = _get_graph(case_id)
        tools.g.log = old_log
        return persisted

    tools = Tools(g, case_id=case_id, on_probe_persisted=_on_probe, source_store=case_store(case_id))
    state = {k: page.get(k) for k in ('obs', 'failure', 'path_events', 'focus_event') if page.get(k) is not None}
    base = case_store(case_id)
    scope = claim_validator.citation_scope(case_id, base)
    if scope is None:  # no scope can validate this case; cite what the page shows (SCOPE_UNVERIFIED)
        revision = workspace_store.dut_rtl_info(case_id, base)
        scope = {'case_id': case_id, 'revision_sha': revision['rtl_sha'], 'run_id': f'run-archived-{case_id}'}
    obs = state.get('obs')
    if type(obs) is int:
        rows = g.q('Resolve citation observation', 'MATCH (o:Obs {n: $n}) RETURN o.id AS id', n=obs)
        if len(rows) == 1:
            scope['obs_id'] = rows[0]['id']
    state['citation_scope'] = scope
    history = [{'role': 'user', 'content': f'Page state: {json.dumps(state)}\n\nQuestion: {question}'}]
    model = None
    if scripted:
        q_low = str(question or '').lower()
        if '__scripted_probe__' in q_low:
            parts = str(question).split(':', 1)
            pname = parts[1].strip() if len(parts) > 1 and parts[1].strip() else 'agent_blt_probe'
            model = ScriptedModel(page.get('obs'), mode='probe', probe_name=pname)
        elif '__scripted_select__' in q_low:
            parts = str(question).split(':', 1)
            target_obs = int(parts[1].strip()) if len(parts) > 1 and parts[1].strip().isdigit() else page.get('obs')
            model = ScriptedModel(target_obs, mode='trace')
        else:
            model = ScriptedModel(page.get('obs'), claim_scope=scope if 'obs_id' in scope else None)
    model_id = 'scripted test sequence' if scripted else current_model()
    input_source = 'scripted_model' if scripted else 'live_model'
    proposal = validation = None
    steps, usage, text = [], {}, ''
    t0 = time.time()
    for _ in range(MAX_ROUNDS):
        text, calls, out, u = model.turn(history) if model else openai_turn(history, model_id)
        for k, v in u.items():
            if isinstance(v, int):
                usage[k] = usage.get(k, 0) + v
        history += out if out else calls
        if not calls:
            break
        for c in calls:
            try:
                args = json.loads(c.get('arguments') or '{}')
            except json.JSONDecodeError:
                args = {}
            n_before = len(g.log)
            if c['name'] == 'submit_claim':
                # The model sees exactly this result, including the allowed values when it was refused.
                validation = claim_tool_result(claim_validator.validate(case_id, base, args))
                proposal = {'claim': args, 'input_source': input_source, 'model': model_id}
                proposal['provenance_token'] = _sign_claim(case_id, proposal)
                result = validation
            elif c['name'] == 'run_generated_testcase' and case_id not in local_case_resources()[1]:
                result = {'error': 'This store has no verified PicoRV32 simulation fixture.'}
            else:
                result = tools.call(c['name'], args)
            steps.append({'tool': c['name'], 'args': args, 'queries': g.log[n_before:],
                          'error': result.get('error') if isinstance(result, dict) else None})
            if c['name'] == 'submit_claim':
                steps[-1]['claim_validation'] = validation  # every claim keeps its own result, rejected ones too
            if c['name'] == 'find_origin' and isinstance(result, dict) and 'query_source' in result:
                steps[-1]['origin_evidence'] = result  # exactly what the model was given
            if c['name'] == 'trace_value' and isinstance(result, dict) and 'verdict' in result:
                steps[-1]['trace_evidence'] = {key: result[key] for key in (
                    'computed_at', 'verdict', 'reference_mode', 'inputs_of_that_write', 'audited_guard_receipt',
                ) if key in result}
            history.append({'type': 'function_call_output', 'call_id': c['call_id'],
                            'output': tool_result_text(result)})
    else:
        text = text or 'Stopped after too many tool calls.'
    return {'answer': text.strip(), 'actions': tools.actions, 'steps': steps,
            'model': model_id, 'answer_kind': 'hypothesis',
            'proposed_claim': proposal, 'claim_validation': validation,
            'seconds': round(time.time() - t0, 1), 'usage': usage}


# What a rejected claim may be corrected to; sent back to the model with the validator's reason code.
CLAIM_HINTS = {
    'INVALID_FIELD': {'field': list(claim_validator.FIELDS)},
    'INVALID_CLAIM': {'kind': ['event_value', 'upstream_path'],
                      'keys': {'event_value': ['kind', 'case_id', 'revision_sha', 'run_id', 'obs_id', 'event_n',
                                               'field', 'value'],
                               'upstream_path': ['kind', 'case_id', 'revision_sha', 'run_id', 'obs_id', 'event_n',
                                                 'path']},
                      'event_n': 'a non-negative integer'},
    'INVALID_PATH': {'path': 'event numbers from the root event to event_n, in order'},
    'SCOPE_UNVERIFIED': {'scope': 'copy case_id, revision_sha and run_id from citation_scope in the page state'},
}


def claim_tool_result(validation):
    """The validator result as the model sees it: unchanged, plus the allowed values when it was refused."""
    hint = CLAIM_HINTS.get(validation.get('reason'))
    return {**validation, 'allowed': hint} if hint else validation


def _sha256_file(path: Path):
    if not path or not path.is_file():
        return None
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(65536), b''):
            h.update(chunk)
    return h.hexdigest()


def _extract_gating(cfg: dict):
    """Derive gated outputs and gate signal from comparator config.valid_when (falling back to valid_gated)."""
    valid_when = cfg.get('valid_when')
    if isinstance(valid_when, dict) and valid_when:
        gated = list(valid_when.keys())
        signals = list(dict.fromkeys(str(v) for v in valid_when.values() if v))
        return valid_when, gated, (', '.join(signals) if signals else 'mem_valid')
    gated = list(cfg.get('valid_gated') or [])
    sig = cfg.get('valid_signal') or ('mem_valid' if gated else None)
    return ({p: sig for p in gated} if gated and sig else {}), gated, sig


def archived_stimulus_info(case_id: str, test_name: str):
    """Return read-only archived stimulus & oracle provenance for verified bundled cases only."""
    sources, supported = local_case_resources()
    canonical = case_id if case_id.startswith('picorv32-') else f'picorv32-{case_id}'
    if canonical not in supported:
        return None
    short = canonical.split('-', 1)[1]
    safe_test = Path(test_name).name
    if not safe_test or safe_test != test_name or '..' in safe_test:
        return None
    base = ROOT / 'examples' / 'picorv32'
    cfg_path = ROOT / 'configs' / 'picorv32.json'
    golden_path = base / 'src' / 'picorv32.v'
    dut_path = base / 'cases' / short / 'project.v'
    tb_path = base / 'tb' / 'picorv32_tb.v'
    test_dir = base / 'cases' / short / safe_test
    pins_path = test_dir / 'pins.fst'
    run_ys_path = test_dir / 'run.ys'
    hex_path = base / 'tb' / f'{safe_test}.hex'

    cfg = json.loads(cfg_path.read_text()) if cfg_path.is_file() else {}
    valid_when, valid_gated, valid_signal = _extract_gating(cfg)
    ref_sha = _sha256_file(golden_path)
    dut_sha = _sha256_file(dut_path)
    cfg_sha = _sha256_file(cfg_path)
    tb_sha = _sha256_file(tb_path)
    pins_sha = _sha256_file(pins_path)
    run_ys_sha = _sha256_file(run_ys_path)
    missing_oracle = [k for k, v in (
        ('reference_rtl_sha256', ref_sha),
        ('dut_rtl_sha256', dut_sha),
        ('config_sha256', cfg_sha),
    ) if not v]
    missing_stimulus = [k for k, v in (
        ('pins_fst_sha256', pins_sha),
        ('run_ys_sha256', run_ys_sha),
    ) if not v]
    return {
        'case_id': canonical,
        'test': safe_test,
        'archived_replay_mode': 'frozen_pins_fst',
        'complete': len(missing_oracle) == 0 and len(missing_stimulus) == 0,
        'missing_required_digests': missing_oracle + missing_stimulus,
        'oracle': {
            'type': 'differential_golden_rtl',
            'provenance_status': 'verified_local_files' if not missing_oracle else 'incomplete_local_files',
            'missing_required_digests': missing_oracle,
            'reference_rtl': 'examples/picorv32/src/picorv32.v',
            'reference_rtl_sha256': ref_sha,
            'dut_rtl': f'examples/picorv32/cases/{short}/project.v',
            'dut_rtl_sha256': dut_sha,
            'config_path': 'configs/picorv32.json',
            'config_sha256': cfg_sha,
            'probe_tb_path': 'examples/picorv32/tb/picorv32_tb.v',
            'probe_tb_sha256': tb_sha,
            'outputs': cfg.get('outputs') or [],
            'valid_when': valid_when,
            'valid_signal': valid_signal,
            'valid_gated': valid_gated,
            'clock': cfg.get('clock') or 'clk',
            'run_start': cfg.get('run_start'),
            'sample_phase': 'pre-posedge (1 ps before next rising clock edge; UI edge timestamp marks edge start)',
            'spec_clause_linked': False,
        },
        'stimulus': {
            'pins_fst_path': f'examples/picorv32/cases/{short}/{safe_test}/pins.fst' if pins_path.is_file() else None,
            'pins_fst_sha256': pins_sha,
            'pins_fst_bytes': pins_path.stat().st_size if pins_path.is_file() else None,
            'hex_path': f'examples/picorv32/tb/{safe_test}.hex' if hex_path.is_file() else None,
            'hex_sha256': _sha256_file(hex_path),
            'hex_text': hex_path.read_text()[:8000] if hex_path.is_file() else None,
            'run_ys_path': f'examples/picorv32/cases/{short}/{safe_test}/run.ys' if run_ys_path.is_file() else None,
            'run_ys_sha256': run_ys_sha,
            'run_ys_text': run_ys_path.read_text() if run_ys_path.is_file() else None,
            'replay_command': f'cd examples/picorv32/cases/{short}/{safe_test} && yosys -q -s run.ys' if (run_ys_path.is_file() and pins_path.is_file()) else None,
        },
    }


def _runner_available():
    return bool(shutil.which('iverilog') and shutil.which('vvp') and shutil.which('yosys'))


def _read_selftest_status():
    p = os.environ.get('RTL_SELFTEST_STATUS_FILE')
    if not p:
        return None
    try:
        path = Path(p)
        if path.is_file():
            return json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    return None


def _workflow_call(fn, case_id, *args, read_only=False):
    base = case_store(case_id)
    if base is None or not base.exists():
        raise ValueError(f'Unknown case or missing base store for {case_id!r}')
    res = fn(case_id, base, *args)
    if not read_only:
        _invalidate_graph_cache(case_id)
    return res



def claim_scope_status():
    """What /api/status reports about the claim scope of this server."""
    if _custom_overlay:
        pin = _custom_overlay.get('claim_scope')
        if not pin:
            return {'kind': None, 'case_id': _custom_overlay['id'],
                    'note': 'No claim scope: claims about this store are reported SCOPE_UNVERIFIED.'}
        return {**{key: pin[key] for key in ('kind', 'case_id', 'store_sha256', 'revision_sha', 'run_id')},
                'note': claim_validator.SCOPE_NOTES[pin['kind']]}
    return {'kind': claim_validator.ARCHIVED, 'cases': sorted(claim_validator.ARCHIVES),
            'note': claim_validator.SCOPE_NOTES[claim_validator.ARCHIVED]}


def _citation_scope_state(case_id):
    base = case_store(case_id)
    scope = claim_validator.scope_for(case_id, base)
    if scope is None:
        return None
    return {**claim_validator.citation_scope(case_id, base), **claim_validator.scope_label(scope)}


def _validate_workflow_claim(case_id, claim, bug_id=None):
    base = case_store(case_id)
    return claim_validator.validate(case_id, base, claim, bug_id=bug_id)


def _sign_claim(case_id, proposal):
    data = [case_id, proposal['claim'], proposal['input_source'], proposal['model']]
    wire = json.dumps(data, sort_keys=True, separators=(',', ':')).encode()
    return hmac.new(_CLAIM_SIGNING_KEY, wire, hashlib.sha256).hexdigest()


def _claim_provenance(case_id, req):
    source = req.get('input_source', 'manual_input')
    if source in ('manual_input', 'manual_negative_control'):
        return {'input_source': source}
    if source in ('scripted_model', 'live_model'):
        proposal = {'claim': req['claim'], 'input_source': source, 'model': req.get('model')}
        token = req.get('provenance_token')
        if isinstance(token, str) and token.isascii() and hmac.compare_digest(token, _sign_claim(case_id, proposal)):
            return {'input_source': source, 'model': proposal['model']}
    return None


def _write_with_claim(case_id, req, write, *, bind_bug=True):
    bug_id = str(req.get('bug_id') or '').strip() if bind_bug else None
    receipt = _validate_workflow_claim(case_id, req.get('claim'), bug_id)
    if receipt['status'] != 'supported':
        return 422, {'reason': receipt['reason']}
    provenance = _claim_provenance(case_id, req)
    if provenance is None:
        return 422, {'reason': 'CLAIM_SOURCE_UNVERIFIED'}
    payload = {**req, 'role': 'RTL', 'counterfactual_id': None, 'claim_receipt': {
        'claim': req['claim'], **provenance, **receipt,
    }}
    return 200, _workflow_call(write, case_id, payload)



def _record_unverified_counterfactual(case_id, source, payload):
    claim = payload['claim']
    rows = payload['claim_receipt']['evidence_rows']
    event = rows[0] if claim['kind'] == 'event_value' else {}
    return workspace_store.create_counterfactual(case_id, source, {
        **payload, 'event_n': claim['event_n'], 'target_obs_id': claim['obs_id'],
        'signal': event.get('signal'), 'edge': event.get('edge'),
        'line': event.get('line'), 'time_ns': event.get('time_ns'),
        'target_recovered': False, 'remaining_mismatches': 0, 'control_recovered': False,
        'status': 'unverified',
    })


def _record_unverified_fix(case_id, source, payload):
    return workspace_store.create_fix_and_run(case_id, source, {
        **payload, 'passed': False, 'total_obs': 0, 'fail_obs': 0, 'pass_obs': 0,
    }, server_verified=False)


def _dv_workflow_state(state):
    # Allowlist handoff metadata. RTL claim receipts and free-text internal
    # verdicts stay in the RTL report.
    fields = {
        'default_revision': 'id case_id rtl_sha label oracle sample_phase',
        'default_archived_run': 'id kind test total_obs fail_obs pass_obs passed rtl_sha revision_id',
        'revisions': 'id case_id rtl_sha label created_at',
        'bugs': 'id title status actor role owner_role cluster_id cluster_label disposition '
                'oracle sample_phase created_at revision_id obs_ids',
        'verdicts': 'id bug_id kind actor role created_at',
        'runs': 'id kind test rtl_sha created_at revision_id bug_id fix_id',
        'dv_clusters': 'cluster_id label fail_count first_edge programs pins obs_ids sample_obs_id '
                       'sample_obs_n sample_out sample_actual sample_expected oracle sample_phase',
    }

    def project(row, names):
        return {key: row[key] for key in names.split() if key in row}

    out = {key: state[key] for key in ('case_id', 'workspace_exists', 'counts')}
    for key, names in fields.items():
        value = state[key]
        out[key] = [project(row, names) for row in value] if isinstance(value, list) else project(value, names)
    return out



@lru_cache(maxsize=6)
def _dv_snapshot(case_id, compressed):
    with gzip.open(ROOT / 'web' / 'data' / f'{case_id}.json.gz', 'rt') as src:
        data = json.load(src)
    for name in ('lines', 'touch', 'events', 'caused', 'root', 'at'):
        data[name]['rows'] = []
    data['touch_fail_rows'] = 0
    data['watch'] = data['case']['watch'] = []
    allowed = {'test', 'edge', 'rel_edge', 'time_ns'}
    allowed.update(data['case']['outputs'])
    allowed.update(f'exp_{pin}' for pin in data['case']['outputs'])
    wave = data['wave']
    indices = [i for i, name in enumerate(wave['cols']) if name in allowed]
    wave['cols'] = [wave['cols'][i] for i in indices]
    wave['rows'] = [[row[i] for i in indices] for row in wave['rows']]
    body = json.dumps(data, separators=(',', ':')).encode()
    return gzip.compress(body) if compressed else body


_local_resources_cache = None


def local_case_resources():
    """Match the exported Line table to the on-disk RTL used by the bundled simulator.

    Fast path: when web/cases.json declares dut_rtl_sha256 matching on-disk project.v and the
    matching export archive exists, skip decompressing ~30 MB of gzipped JSON on first /api/status.
    Falls back to full line-by-line verification for custom overlays or modified RTL files.
    """
    global _local_resources_cache
    if _custom_overlay is None and _local_resources_cache is not None:
        return _local_resources_cache
    base = ROOT / 'examples' / 'picorv32'
    manifest_pairs = {}
    if _custom_overlay is None:
        try:
            for item in json.loads((ROOT / 'web' / 'cases.json').read_text()):
                if isinstance(item, dict) and item.get('id') and item.get('dut_rtl_sha256') and item.get('export_gz_sha256'):
                    manifest_pairs[str(item['id'])] = (
                        str(item['dut_rtl_sha256']).strip().lower(),
                        str(item['export_gz_sha256']).strip().lower(),
                    )
        except (OSError, ValueError):
            manifest_pairs = {}
    sources = {}
    for short in ('m06', 'm22', 'm01'):
        case_id = f'picorv32-{short}'
        data_dir = ROOT / 'web' / 'data'
        if _custom_overlay:
            if _custom_overlay['store'] != (ROOT / 'stores' / f'{case_id}.rl').resolve():
                continue
            data_dir = _custom_overlay['data_dir']
        src = base / 'cases' / short / 'project.v'
        gz_path = data_dir / f'{case_id}.json.gz'
        try:
            if not src.is_file() or not gz_path.is_file():
                continue
            pair = manifest_pairs.get(case_id)
            if pair:
                want_rtl_sha, want_gz_sha = pair
                if (_sha256_file(src) or '').lower() == want_rtl_sha and (_sha256_file(gz_path) or '').lower() == want_gz_sha:
                    sources[case_id] = str(src.resolve())
                    continue
            lines = src.read_text().split('\n')  # Same indexing as build_graph, including the trailing empty line.
            with gzip.open(gz_path, 'rt') as f:
                recorded = json.load(f)['lines']['rows']
            # The export blanks out inactive preprocessor branches and strips trailing whitespace.
            if len(lines) == len(recorded) and all(
                row[0] == n and (not row[1] or row[1] == line.rstrip())
                for n, (line, row) in enumerate(zip(lines, recorded), 1)
            ):
                sources[case_id] = str(src.resolve())
        except (OSError, ValueError, KeyError, IndexError):
            continue
    fixtures = (base / 'src' / 'picorv32.v', base / 'tb' / 'picorv32_tb.v', ROOT / 'configs' / 'picorv32.json')
    supported = list(sources) if all(f.is_file() for f in fixtures) else []
    if _custom_overlay is None:
        _local_resources_cache = (sources, supported)
    return sources, supported


def draft_testcase(case_id, focus_line, page):
    return _worker.submit(_draft_testcase, case_id, focus_line, page).result()


def _draft_testcase(case_id, focus_line, page):
    if not active_key():
        raise ModelError('AI-drafted testcases need an OpenAI API key (Model in the page, or OPENAI_API_KEY); '
                         'select one of the preset RV32I probes instead.')

    g = _get_graph(case_id)
    g.log = []
    if focus_line is not None:
        line = int(focus_line)
        evidence = Tools(g, case_id=case_id).t_analyze_test_coverage(line)
        target = f'the selected source line L{line}'
    else:
        evidence = g.q('Test suite results', """
            MATCH (o:Obs)
            RETURN o.test AS test, count(o) AS checks, sum(CASE WHEN o.fail THEN 1 ELSE 0 END) AS failures
            ORDER BY test""")
        target = 'the observed testcase results'

    prompt = (
        "Draft a minimal RV32I assembly testcase (max 10 instructions, ending in `ebreak`, using only "
        "ADDI/ADD/SUB/AND/OR/XOR/LW/SW/BEQ/BNE/BLT/BGE/JAL/EBREAK) to investigate "
        f"{target} in PicoRV32.\nGraph evidence:\n{json.dumps(evidence, indent=2)}\n\n"
        "Return strictly JSON with keys: name (identifier), description (1 sentence), rationale (1 sentence), asm (string)."
    )
    resp = responses_call({'model': current_model(), 'input': [{'role': 'user', 'content': prompt}]})
    raw = ''.join(c.get('text', '') for it in resp.get('output') or [] if it.get('type') == 'message'
                  for c in it.get('content') or [] if c.get('type') == 'output_text').strip()
    if raw.startswith('```') and raw.endswith('```'):
        raw = raw.removeprefix('```').removeprefix('json').removesuffix('```').strip()
    try:
        draft = json.loads(raw)
    except json.JSONDecodeError as err:
        raise ModelError('The model returned an invalid testcase draft.') from err
    if not isinstance(draft, dict) or not isinstance(draft.get('asm'), str) or not draft['asm'].strip():
        raise ModelError('The model returned a testcase draft without assembly.')
    return draft


def run_testcase_req(req):
    pipeline_dir = str(ROOT / 'pipeline')
    if pipeline_dir not in sys.path:
        sys.path.insert(0, pipeline_dir)
    from run_testcase import run_pico_testcase  # noqa: E402
    case_id = str(req.get('case') or 'picorv32-m01')
    res = run_pico_testcase(
        case_id=case_id,
        name=str(req.get('name') or 't_custom_probe'),
        description=str(req.get('description') or ''),
        asm_text=str(req.get('asm') or ''),
        next_obs_n=int(req.get('next_obs_n') or 0),
        next_event_n=int(req.get('next_event_n') or 0),
    )
    res['asm'] = str(req.get('asm') or '')
    res['description'] = str(req.get('description') or '')
    # Persist probe into copy-on-write workspace store (never mutating stores/*.rl) when relate-db is installed.
    try:
        persisted = _worker.submit(_persist_probe_on_worker, case_id, res).result()
        if isinstance(persisted, dict):
            if persisted.get('delta'):
                res['delta'] = persisted['delta']
            if persisted.get('first_fail') is not None:
                res['first_fail'] = persisted['first_fail']
            if persisted.get('counts'):
                res['workspace_counts'] = persisted['counts']
            res['deduplicated'] = bool(persisted.get('deduplicated'))
    except Exception:
        pass
    return res


# ------------------------------------------------------------------------------------------------- http server
class Handler(SimpleHTTPRequestHandler):
    scripted = False
    workflow_role = 'RTL'

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT / 'web'), **kw)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def guess_type(self, path):
        if str(path).endswith('.wasm'):
            return 'application/wasm'
        if str(path).endswith(('.js', '.mjs')):
            return 'text/javascript; charset=utf-8'
        if str(path).endswith('.gz'):
            return 'application/gzip'
        return mimetypes.guess_type(str(path))[0] or 'application/octet-stream'

    def log_message(self, fmt, *args):
        if '/api/' in str(args[0] if args else ''):
            sys.stderr.write('%s %s\n' % (time.strftime('%H:%M:%S'), fmt % args))

    def send_json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_bytes(self, code, body, content_type):
        self.send_response(code)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path_only, _, query_str = self.path.partition('?')
        if self.workflow_role == 'DV':
            static = Path(self.translate_path(path_only))
            if static == ROOT / 'web' / 'data':
                return self.send_error(404)
            if static.parent == ROOT / 'web' / 'data':
                compressed = static.name.endswith('.json.gz')
                case_id = static.name.removesuffix('.gz').removesuffix('.json')
                if case_id not in workspace_store.BUNDLED_CASE_IDS:
                    return self.send_error(404)
                body = _dv_snapshot(case_id, compressed)
                return self.send_bytes(200, body, 'application/gzip' if compressed else 'application/json')
        if path_only == '/api/status':
            dv_session = self.workflow_role == 'DV'
            sources, supported = ({}, []) if dv_session else local_case_resources()
            return self.send_json(200, {
                'workflow_role': self.workflow_role,
                **self.model_status(),
                'runner': not dv_session and _runner_available(),
                'local_sources': sources,
                'supported_runner_cases': supported,
                'custom_store': str(_custom_overlay['store']) if _custom_overlay and not dv_session else None,
                'selftest': _read_selftest_status(),
                'workspace_cases': workspace_store.list_active_workspace_cases(_all_case_stores()),
                'claim_scope': claim_scope_status(),
            })
        if path_only == '/api/workflow/state':
            qs = parse_qs(query_str)
            case_id = (qs.get('case') or ['picorv32-m01'])[0]
            dv_view = self.workflow_role == 'DV' or qs.get('role') == ['DV'] or qs.get('view') == ['dv']
            include_probes = not dv_view and (qs.get('include_probes') or ['0'])[0] in ('1', 'true', 'yes')
            try:
                res = _worker.submit(
                    _workflow_call,
                    workspace_store.get_workflow_state, case_id, include_probes, read_only=True,
                ).result()
                if dv_view:
                    return self.send_json(200, _dv_workflow_state(res))
                # The pinned claim scope fields the RTL page cites (absent when no scope can validate).
                return self.send_json(200, {**res, 'citation_scope': _citation_scope_state(case_id)})
            except ValueError as e:
                return self.send_json(400, {'error': str(e)})
            except Exception as e:
                return self.send_json(500, {'error': f'{type(e).__name__}: {e}'})
        if path_only == '/api/workflow/duplicates':
            qs = parse_qs(query_str)
            case_id = (qs.get('case') or ['picorv32-m01'])[0]
            raw_ids = (qs.get('obs_ids') or [''])[0]
            obs_ids = [x.strip() for x in raw_ids.split(',') if x.strip()]
            try:
                dups = _worker.submit(
                    _workflow_call,
                    workspace_store.find_duplicate_bugs, case_id, obs_ids, read_only=True,
                ).result()
                return self.send_json(200, {'case_id': case_id, 'possible_duplicates': [
                    {key: row[key] for key in ('bug_id', 'title', 'status', 'overlap_count', 'overlap_obs_ids', 'match_kinds')}
                    for row in dups
                ]})
            except ValueError as e:
                return self.send_json(400, {'error': str(e)})
            except Exception as e:
                return self.send_json(500, {'error': f'{type(e).__name__}: {e}'})
        if path_only == '/api/stimulus':
            qs = parse_qs(query_str)
            case_id = (qs.get('case') or [''])[0]
            test_name = (qs.get('test') or [''])[0]
            info = archived_stimulus_info(case_id, test_name)
            if not info:
                return self.send_json(404, {'error': 'Archived stimulus metadata is unavailable for this store or test.'})
            if self.workflow_role == 'DV':
                info['stimulus'].pop('run_ys_text', None)
            return self.send_json(200, info)
        if _custom_overlay:
            if path_only == '/cases.json':
                return self.send_bytes(200, _custom_overlay['cases_json'], 'application/json; charset=utf-8')
            if path_only.startswith('/data/'):
                fname = Path(unquote(path_only)).name
                cand = _custom_overlay['data_dir'] / fname
                if cand.exists() and cand.is_file():
                    ctype = 'application/gzip' if fname.endswith('.gz') else 'application/json; charset=utf-8'
                    return self.send_bytes(200, cand.read_bytes(), ctype)
                return self.send_error(404, 'Case data unavailable')
        if path_only.startswith('/api/model/'):
            return self.send_json(405, {'error': 'use POST or DELETE with a JSON body'})
        return super().do_GET()

    # ---------------------------------------------------------------------------------- model settings
    def model_status(self):
        dv_session = self.workflow_role == 'DV'
        has_key = bool(active_key())
        return {
            'agent': not dv_session and (has_key or self.scripted),
            'draft': not dv_session and has_key,
            'model': 'scripted test sequence' if self.scripted else current_model(),
            'key_source': key_source(),
            'suggested_models': list(SUGGESTED_MODELS),
        }

    def local_origin_refusal(self, what):
        """Host must be localhost, 127.0.0.1 or [::1] (DNS rebinding); a present Origin must be this page (CSRF)."""
        host = (self.headers.get('Host') or '').strip().lower()
        if not re.fullmatch(r'(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?', host):
            return 403, {'error': f'{what} accept requests only for localhost, 127.0.0.1 or [::1].'}
        origin = self.headers.get('Origin')
        if origin is not None and origin.strip().lower() != f'http://{host}':
            return 403, {'error': f'{what} accept requests only from this page.'}
        return None

    def model_request_refusal(self):
        """Guards for the key and model endpoints: local Host, same Origin, JSON body, RTL live sessions."""
        refusal = self.local_origin_refusal('Model settings')
        if refusal:
            return refusal
        if self.headers.get_content_type() != 'application/json':
            return 415, {'error': 'Content-Type must be application/json.'}
        if self.workflow_role == 'DV':
            return 403, {'reason': 'ROLE_FORBIDDEN'}
        if self.scripted:
            return 409, {'error': 'This server runs the scripted test sequence. Restart it without --scripted to use a model.'}
        return None

    def read_model_request(self):
        n = int(self.headers.get('Content-Length') or 0)
        if n > 4096:
            raise ValueError('request too large')
        try:
            req = json.loads(self.rfile.read(n) or b'{}')
        except (json.JSONDecodeError, UnicodeDecodeError):
            raise ValueError('invalid JSON body') from None
        if not isinstance(req, dict):
            raise ValueError('expected a JSON object')
        return req

    def handle_model_request(self, method, path_only):
        refusal = self.model_request_refusal()
        if refusal:
            return self.send_json(*refusal)
        try:
            req = self.read_model_request()
        except ValueError as e:
            return self.send_json(400, {'error': str(e)})
        if (method, path_only) == ('DELETE', '/api/model/key'):
            with _model_lock:
                _model_state['page_key'] = None
            return self.send_json(200, {'ok': True, **self.model_status()})
        if (method, path_only) == ('POST', '/api/model/select'):
            model = req.get('model')
            if not isinstance(model, str) or not _MODEL_RE.fullmatch(model):
                return self.send_json(400, {'error': 'A model id is 1 to 100 characters: letters, digits and . _ : / -'})
            with _model_lock:
                _model_state['model'] = model
            return self.send_json(200, {'ok': True, **self.model_status()})
        if (method, path_only) == ('POST', '/api/model/connect'):
            return self.connect_model(req.get('key'))
        if path_only in ('/api/model/key', '/api/model/select', '/api/model/connect'):
            return self.send_json(405, {'error': 'method not allowed'})
        return self.send_json(404, {'error': 'not found'})

    def connect_model(self, new_key):
        if new_key is not None and (not isinstance(new_key, str) or not _KEY_RE.fullmatch(new_key)):
            return self.send_json(400, {'error': 'The key must be 8 to 512 printable characters with no spaces or line breaks.'})
        key = new_key or active_key()
        if not key:
            return self.send_json(400, {'error': 'Paste an OpenAI API key first.'})
        ids, err = list_models(key)
        # A key the API rejects (401) or that cannot be checked is not kept; a 403 on /models still allows Ask.
        if new_key and (ids is not None or (err and err[0] == 403)):
            with _model_lock:
                _model_state['page_key'] = new_key
        if ids is None:
            return self.send_json(502 if err[0] != 403 else 200, {
                'ok': False, 'error': redact(err[1], key), 'key_saved': bool(new_key) and err[0] == 403,
                **self.model_status()})
        note = None
        with _model_lock:
            chosen = _model_state['model']
            if chosen not in ids:
                fallback = next((m for m in SUGGESTED_MODELS if m in ids), None)
                if fallback:
                    _model_state['model'] = fallback
                    note = f'{chosen} is not available to this key, so the model is now {fallback}.'
                else:
                    note = f'{chosen} is not available to this key, and neither is any suggested model. Choose one it lists.'
        return self.send_json(200, {
            'ok': True, 'key_saved': bool(new_key), 'note': note,
            'available_suggested': [m for m in SUGGESTED_MODELS if m in ids],
            'other_models': [m for m in ids if m not in SUGGESTED_MODELS],
            **self.model_status()})

    def do_DELETE(self):
        path_only = self.path.split('?', 1)[0]
        if path_only.startswith('/api/model/'):
            return self.handle_model_request('DELETE', path_only)
        return self.send_json(405, {'error': 'method not allowed'})

    def do_POST(self):
        path_only = self.path.split('?', 1)[0]
        if path_only.startswith('/api/model/'):
            return self.handle_model_request('POST', path_only)
        n = int(self.headers.get('Content-Length') or 0)
        if n > 200_000:
            return self.send_json(413, {'error': 'request too large'})
        try:
            req = json.loads(self.rfile.read(n) or b'{}')
        except json.JSONDecodeError:
            return self.send_json(400, {'error': 'invalid JSON body'})

        try:
            if not isinstance(req, dict):
                return self.send_json(400, {'error': 'expected a JSON object'})
            if self.workflow_role == 'DV' and path_only in (
                '/api/ask', '/api/testcase/run', '/api/testcase/draft', '/api/workflow/reset',
            ):
                return self.send_json(403, {'reason': 'ROLE_FORBIDDEN'})
            # A key pasted in the page may be spent only by this page; an environment key keeps the old rules.
            if path_only in ('/api/ask', '/api/testcase/draft') and not self.scripted and key_source() == 'page':
                refusal = self.local_origin_refusal('Requests that use the key pasted in the page')
                if refusal:
                    return self.send_json(*refusal)
            if path_only in ('/api/testcase/run', '/api/testcase/draft'):
                case = str(req.get('case') or 'picorv32-m06')
                canonical = case if case.startswith('picorv32-') else f'picorv32-{case}'
                if canonical not in local_case_resources()[1]:
                    return self.send_json(400, {'error': 'This store has no verified PicoRV32 simulation fixture.'})
            if path_only == '/api/ask':
                q = str(req.get('question') or '').strip()[:2000]
                if not q:
                    return self.send_json(400, {'error': 'empty question'})
                res = run_agent(str(req.get('case') or ''), q, req.get('page') or {}, scripted=self.scripted)
                return self.send_json(200, res)

            if path_only == '/api/testcase/draft':
                res = draft_testcase(str(req.get('case') or ''), req.get('focus_line'), req.get('page') or {})
                return self.send_json(200, res)

            if path_only == '/api/testcase/run':
                if not _runner_available():
                    return self.send_json(503, {'error': 'iverilog, vvp, and yosys are required on PATH to simulate testcases'})
                res = run_testcase_req(req)
                return self.send_json(200, res)

            if path_only == '/api/workflow/claim/validate':
                if self.workflow_role != 'RTL':
                    return self.send_json(403, {'reason': 'ROLE_FORBIDDEN'})
                case_id = str(req.get('case') or '')
                res = _worker.submit(_validate_workflow_claim, case_id, req.get('claim')).result()
                return self.send_json(200, res)

            if path_only == '/api/workflow/bug':
                case_id = str(req.get('case') or 'picorv32-m01')
                if req.get('event_ns') or 'claim' in req:
                    return self.send_json(400, {'reason': 'USE_RTL_VERDICT_FOR_CITATIONS'})
                payload = {**req, 'role': 'DV'}
                res = _worker.submit(_workflow_call, workspace_store.create_bug, case_id, payload).result()
                for row in res['possible_duplicates']:
                    row.pop('shared_sites', None)
                return self.send_json(200, res)

            if path_only in ('/api/workflow/verdict', '/api/workflow/counterfactual', '/api/workflow/fix'):
                if self.workflow_role != 'RTL':
                    return self.send_json(403, {'reason': 'ROLE_FORBIDDEN'})
                case_id = str(req.get('case') or 'picorv32-m01')
                write = {
                    '/api/workflow/verdict': workspace_store.create_verdict,
                    '/api/workflow/counterfactual': _record_unverified_counterfactual,
                    '/api/workflow/fix': _record_unverified_fix,
                }[path_only]
                code, res = _worker.submit(
                    _write_with_claim, case_id, req, write,
                    bind_bug=write is not _record_unverified_counterfactual or bool(req.get('bug_id')),
                ).result()
                return self.send_json(code, res)

            if path_only == '/api/workflow/seed_demo':
                case_id = str(req.get('case') or 'picorv32-m01')
                res = _worker.submit(_workflow_call, workspace_store.seed_demo_bug, case_id).result()
                return self.send_json(200, res)

            if path_only == '/api/workflow/run':
                return self.send_json(422, {'reason': 'SERVER_RUN_RECEIPT_REQUIRED'})

            if path_only == '/api/workflow/reset':
                case_id = str(req.get('case') or 'picorv32-m01')
                removed = _worker.submit(_workflow_call, workspace_store.reset_workspace_store, case_id).result()
                return self.send_json(200, {'ok': True, 'removed': bool(removed), 'case': case_id})

            return self.send_json(404, {'error': 'not found'})
        except ModelError as e:
            return self.send_json(503, {'error': redact(e)})
        except ValueError as e:
            return self.send_json(400, {'error': redact(e)})
        except Exception as e:
            return self.send_json(500, {'error': redact(f'{type(e).__name__}: {e}')})


class FastThreadingHTTPServer(ThreadingHTTPServer):
    request_queue_size = 128
    daemon_threads = True
    allow_reuse_address = True


def main():
    ap = argparse.ArgumentParser(description='Serve the RTL causal graph UI, agent, and testcase runner.')
    ap.add_argument('--port', type=int, default=8000)
    ap.add_argument('--host', default='127.0.0.1')
    ap.add_argument('--scripted', action='store_true', help='test mode: a fixed tool sequence instead of a model')
    ap.add_argument('--store', type=Path, default=None, help='open a single custom .rl store directly in the UI')
    ap.add_argument('--workflow-role', choices=('RTL', 'DV'), default='RTL',
                    help='server-side workflow access for this local session')
    a = ap.parse_args()
    if a.store is not None and a.workflow_role == 'DV':
        ap.error('--workflow-role DV requires a bundled case')
    if a.store is not None:
        entry = prepare_custom_store(a.store)
        print(f"Loaded custom store: {a.store} ({entry['summary']})", flush=True)
        pin = _custom_overlay['claim_scope']
        print(f"Claim scope: local_store, store SHA-256 {pin['store_sha256']}" if pin else
              'Claim scope: none (bundled case id or no usable Line nodes); claims stay SCOPE_UNVERIFIED',
              flush=True)
    Handler.scripted = a.scripted
    Handler.workflow_role = a.workflow_role
    srv = FastThreadingHTTPServer((a.host, a.port), Handler)
    who = 'scripted test sequence' if a.scripted else (MODEL if os.environ.get('OPENAI_API_KEY')
                                                         else 'no key yet (open Model in the page to add one)')
    runner = 'ready (iverilog + yosys)' if _runner_available() else 'off (install iverilog + yosys)'
    print(f'RTL causal graph on http://{a.host}:{a.port}   agent: {who}   runner: {runner}', flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
