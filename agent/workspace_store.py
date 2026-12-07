"""Copy-on-write workspace Relate store and workflow-label persistence layer.

Design invariants (Amendment 1 / E3.3 / F2):
- Shipped stores (`stores/*.rl`) and custom `--store` originals are NEVER written to.
- On first workflow write or probe append, the original `.rl` store is copied atomically
  to `workspace/<case_key>.rl` (gitignored).
- Workflow write helpers accept ONLY workflow labels (`Revision`, `Bug`, `Verdict`,
  `Counterfactual`, `Fix`, `Run`) and relationships originating from them.
- All workspace reads/writes are invoked from the server's single Relate worker thread
  so concurrent DV and RTL HTTP requests never race.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import shutil
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
WORKSPACE_DIR = ROOT / 'workspace'

WORKFLOW_LABELS = frozenset({'Revision', 'Bug', 'Verdict', 'Counterfactual', 'Fix', 'Run'})
WORKFLOW_RELS = frozenset({
    'ON_REVISION', 'EVIDENCED_BY', 'CITES_EVENT', 'TESTS', 'FOR_BUG',
    'ON', 'SUPPORTED_BY', 'CLOSES', 'REVERIFIES', 'GENERATED_BY', 'OF_TEST',
})
VALID_VERDICT_KINDS = frozenset({
    'confirmed_rtl_bug', 'not_a_bug', 'tb_oracle_bug', 'spec_clarification',
})
SAFE_IDENT_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')
CYPHER_RESERVED = frozenset({
    'CREATE', 'MERGE', 'MATCH', 'OPTIONAL', 'WHERE', 'SET', 'DELETE', 'DETACH',
    'REMOVE', 'DROP', 'RETURN', 'WITH', 'UNWIND', 'CALL', 'FOREACH', 'LOAD', 'UNION',
    'ALTER', 'GRANT', 'DENY', 'REVOKE',
})


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def _sha256_file(path: Path) -> str | None:
    if not path or not path.is_file():
        return None
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(65536), b''):
            h.update(chunk)
    return h.hexdigest()


def _require_relate():
    import relate  # noqa: PLC0415
    return relate


def _plain(v: Any) -> Any:
    if v is None or isinstance(v, (bool, int, float, str)):
        return v
    if isinstance(v, dict):
        return {str(k): _plain(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_plain(x) for x in v]
    return str(v)


def _q(db, cypher: str, params: dict | None = None) -> list[dict]:
    return [_plain(dict(r)) for r in db.execute(cypher, params or {})]


def validate_wave_columns(cols: list[str], allowed: set[str] | None = None) -> list[str]:
    if not isinstance(cols, list) or not cols:
        raise ValueError('INVALID_SCHEMA_COLUMN: wave.cols must be a non-empty list.')
    seen = set()
    for i, col in enumerate(cols):
        if col is None:
            continue
        if not isinstance(col, str) or not SAFE_IDENT_RE.match(col) or len(col) > 64:
            raise ValueError(f'INVALID_SCHEMA_COLUMN: Unsafe column name at index {i}: {col!r}')
        if col.upper() in CYPHER_RESERVED:
            raise ValueError(f'INVALID_SCHEMA_COLUMN: Reserved Cypher keyword in wave.cols: {col!r}')
        if col in seen:
            raise ValueError(f'INVALID_SCHEMA_COLUMN: Duplicate column in wave.cols: {col!r}')
        if allowed is not None and col not in allowed:
            raise ValueError(f'INVALID_SCHEMA_COLUMN: Column {col!r} is not in base WaveSample schema.')
        seen.add(col)
    return cols


def workspace_store_path(case_id: str, source_store: Path) -> Path:
    src = Path(source_store).resolve()
    safe_id = re.sub(r'[^A-Za-z0-9_.-]+', '_', str(case_id or src.stem)).strip('._') or 'case'
    stores_dir = (ROOT / 'stores').resolve()
    if src.parent == stores_dir:
        return (WORKSPACE_DIR / f'{safe_id}.rl').resolve()
    tag = hashlib.sha256(str(src).encode()).hexdigest()[:10]
    return (WORKSPACE_DIR / f'{safe_id}-{tag}.rl').resolve()


def list_active_workspace_cases(case_stores: dict[str, Path]) -> list[str]:
    """Return sorted case IDs that currently have a copy-on-write workspace .rl file on disk (no DB open)."""
    active = []
    for cid, src in (case_stores or {}).items():
        try:
            if src and Path(src).is_file() and workspace_store_path(cid, Path(src)).is_file():
                active.append(str(cid))
        except Exception:
            continue
    return sorted(set(active))


def _reconstruct_probe_delta_from_db(db, test_name: str, run_row: dict | None = None) -> dict:
    """Reconstruct a canonical probe delta directly from workspace .rl nodes if delta_json wasn't stored."""
    obs_q = _q(db, """
        MATCH (o:Obs {test: $t})
        RETURN o.n AS n, o.id AS id, o.test AS test, o.subcase AS subcase, o.out AS out,
               o.diff_mask AS diff_mask, o.start_edge AS start_edge, o.end_edge AS end_edge,
               o.rel_edge AS rel_edge, o.time_ns AS time_ns, o.expected AS expected,
               o.actual AS actual, o.fail AS fail
        ORDER BY o.n ASC
    """, {'t': test_name})
    obs_rows = [[
        r['n'], r['id'], r['test'], r['subcase'], r['out'], r['diff_mask'],
        r['start_edge'], r['end_edge'], r['rel_edge'], r['time_ns'],
        r['expected'], r['actual'], r['fail'],
    ] for r in obs_q]
    obs_ns = [r[0] for r in obs_rows]
    ev_q = _q(db, """
        MATCH (e:Event) WHERE e.obs IN $obs_ns
        RETURN e.n AS n, e.obs AS obs, e.kind AS kind, e.signal AS signal, e.edge AS edge,
               e.time_ns AS time_ns, e.rel_edge AS rel_edge, e.value AS value,
               e.pre_value AS pre_value, e.expected_value AS expected_value,
               e.step AS step, e.bit_mask AS bit_mask, e.ref_value AS ref_value, e.delta AS delta,
               e.uncertainty AS uncertainty, e.input_ports AS input_ports
        ORDER BY e.n ASC
    """, {'obs_ns': obs_ns}) if obs_ns else []
    ev_rows = [[
        r['n'], r['obs'], r['kind'], r['signal'], r['edge'], r['time_ns'], r['rel_edge'],
        r['value'], r['pre_value'], r['expected_value'], r['step'],
        r['bit_mask'], r['ref_value'], r['delta'], r['uncertainty'], r['input_ports'],
    ] for r in ev_q]
    ev_ns = [r[0] for r in ev_rows]
    root_q = _q(db, """
        MATCH (o:Obs {test: $t})-[:ROOT_EVENT]->(e:Event)
        RETURN o.n AS a, e.n AS b ORDER BY a ASC, b ASC
    """, {'t': test_name})
    root_rows = [[r['a'], r['b']] for r in root_q]
    caused_q = _q(db, """
        MATCH (a:Event)-[c:CAUSED_BY]->(b:Event)
        WHERE a.n IN $ev_ns AND b.n IN $ev_ns
        RETURN a.n AS a, b.n AS b, c.hop AS hop, c.via_kind AS via_kind,
               c.via_line AS via_line, c.is_primary AS is_primary, c.edge_uid AS edge_uid
    """, {'ev_ns': ev_ns}) if ev_ns else []
    caused_rows = [[r['a'], r['b'], r['hop'], r['via_kind'], r['via_line'], r['is_primary'], r['edge_uid']] for r in caused_q]
    at_q = _q(db, """
        MATCH (e:Event)-[:AT]->(l:Line) WHERE e.n IN $ev_ns
        RETURN e.n AS a, l.no AS b ORDER BY a ASC, b ASC
    """, {'ev_ns': ev_ns}) if ev_ns else []
    at_rows = [[r['a'], r['b']] for r in at_q]
    touch_q = _q(db, """
        MATCH (o:Obs {test: $t})-[r:TOUCHES]->(l:Line)
        RETURN o.n AS a, l.no AS b, r.first_edge AS first_edge, r.hop AS hop,
               r.role AS role, r.sig AS sig, r.post_val AS post_val
    """, {'t': test_name})
    touch_rows = [[r['a'], r['b'], r['first_edge'], r['hop'], r['role'], r['sig'], r['post_val']] for r in touch_q]
    meta_rows = _q(db, 'MATCH (m:CaseMeta) RETURN m.outputs AS outputs, m.watch AS watch LIMIT 1')
    m = meta_rows[0] if meta_rows else {}
    wave_cols = ['test', 'edge', 'rel_edge', 'time_ns']
    for w in m.get('watch') or []:
        if isinstance(w, str) and SAFE_IDENT_RE.match(w):
            wave_cols.extend([f'pre_{w}', f'post_{w}'])
    for o in m.get('outputs') or []:
        if isinstance(o, str) and SAFE_IDENT_RE.match(o):
            wave_cols.extend([o, f'exp_{o}'])
    ret_expr = ', '.join(f'w.{c} AS {c}' for c in wave_cols)
    wave_q = _q(db, f'MATCH (w:WaveSample {{test: $t}}) RETURN {ret_expr} ORDER BY w.edge ASC', {'t': test_name})
    wave_rows = [[r.get(c) for c in wave_cols] for r in wave_q]
    fail_cnt = sum(1 for r in obs_rows if r[12])
    return {
        'test': test_name,
        'description': (run_row or {}).get('description') or '',
        'run_id': (run_row or {}).get('id') or f'run-probe-{test_name}',
        'asm_sha256': (run_row or {}).get('asm_sha256') or '',
        'run_digest': (run_row or {}).get('run_digest') or '',
        'fail_count': fail_cnt,
        'pass_count': len(obs_rows) - fail_cnt,
        'obs': obs_rows,
        'events': ev_rows,
        'root': root_rows,
        'caused': caused_rows,
        'at': at_rows,
        'touch': touch_rows,
        'wave': {'cols': wave_cols, 'rows': wave_rows},
        'passing_line_increments': [],
    }


def _compute_legacy_passing_increments(db, source_store: Path | None, known_deltas: list[dict]) -> list[list[int]]:
    """Recover Line.passing_reads delta against the immutable base store when reconstructing a legacy probe without delta_json."""
    if not source_store or not Path(source_store).is_file():
        return []
    relate = _require_relate()
    ws_lines = {int(r['no']): int(r['pr'] or 0) for r in _q(db, 'MATCH (l:Line) RETURN l.no AS no, coalesce(l.passing_reads, 0) AS pr')}
    base_db = relate.connect(str(Path(source_store).resolve()), read_only=True)
    try:
        base_lines = {int(r['no']): int(r['pr'] or 0) for r in _q(base_db, 'MATCH (l:Line) RETURN l.no AS no, coalesce(l.passing_reads, 0) AS pr')}
    finally:
        base_db.close()
    known_inc: dict[int, int] = {}
    for d in known_deltas or []:
        for row in d.get('passing_line_increments') or []:
            if isinstance(row, (list, tuple)) and len(row) >= 2:
                ln = int(row[0])
                known_inc[ln] = known_inc.get(ln, 0) + int(row[1])
    out = []
    for ln in sorted(ws_lines):
        diff = ws_lines[ln] - base_lines.get(ln, 0) - known_inc.get(ln, 0)
        if diff > 0:
            out.append([ln, diff])
    return out


def _read_workspace_probes_from_db(db, source_store: Path | None = None) -> list[dict]:
    """Read all persisted probe Run records with their canonical deltas ordered by obs.n ASC."""
    run_rows = _q(db, """
        MATCH (run:Run {kind: 'probe'})
        RETURN run.id AS id, run.test AS test, run.description AS description,
               run.asm AS asm, run.asm_sha256 AS asm_sha256, run.run_digest AS run_digest,
               run.qualifiers_json AS qualifiers_json, run.delta_json AS delta_json,
               run.total_obs AS total_obs, run.fail_obs AS fail_obs,
               run.pass_obs AS pass_obs, run.passed AS passed,
               run.actor AS actor, run.role AS role, run.created_at AS created_at
        ORDER BY run.created_at ASC, run.id ASC
    """)
    probes = []
    seen_tests = set()
    legacy_reconstructed = []
    known_deltas = []
    for r in run_rows:
        tname = r.get('test')
        if not tname or tname in seen_tests:
            continue
        seen_tests.add(tname)
        delta_obj = None
        if isinstance(r.get('delta_json'), str) and r['delta_json']:
            try:
                delta_obj = json.loads(r['delta_json'])
            except Exception:
                delta_obj = None
        is_legacy = not isinstance(delta_obj, dict) or not delta_obj.get('obs')
        if is_legacy:
            delta_obj = _reconstruct_probe_delta_from_db(db, tname, r)
            legacy_reconstructed.append(delta_obj)
        else:
            known_deltas.append(delta_obj)
        quals = None
        if isinstance(r.get('qualifiers_json'), str) and r['qualifiers_json']:
            try:
                quals = json.loads(r['qualifiers_json'])
            except Exception:
                quals = None
        obs_rows = delta_obj.get('obs') or []
        min_obs_n = min((int(x[0]) for x in obs_rows), default=10**9)
        first_fail = _pick_earliest_fail(obs_rows)
        probes.append({
            'run_id': r.get('id') or delta_obj.get('run_id') or f'run-probe-{tname}',
            'test': tname,
            'description': r.get('description') or delta_obj.get('description') or '',
            'asm': r.get('asm') or '',
            'asm_sha256': r.get('asm_sha256') or delta_obj.get('asm_sha256') or '',
            'run_digest': r.get('run_digest') or delta_obj.get('run_digest') or '',
            'qualifiers': quals if quals is not None else delta_obj.get('qualifiers'),
            'actor': r.get('actor') or 'DV',
            'role': r.get('role') or 'DV',
            'created_at': r.get('created_at') or '',
            'min_obs_n': min_obs_n,
            'summary': {
                'total_obs': int(r.get('total_obs') if r.get('total_obs') is not None else len(obs_rows)),
                'fail_obs': int(r.get('fail_obs') if r.get('fail_obs') is not None else sum(1 for x in obs_rows if x[12])),
                'pass_obs': int(r.get('pass_obs') if r.get('pass_obs') is not None else sum(1 for x in obs_rows if not x[12])),
                'passed': bool(r.get('passed')) if r.get('passed') is not None else (first_fail is None),
                'first_fail': first_fail,
                'run_id': r.get('id') or delta_obj.get('run_id') or f'run-probe-{tname}',
                'run_digest': r.get('run_digest') or delta_obj.get('run_digest') or '',
            },
            'delta': delta_obj,
        })
    if legacy_reconstructed and source_store is not None:
        legacy_reconstructed[0]['passing_line_increments'] = _compute_legacy_passing_increments(db, source_store, known_deltas)
    probes.sort(key=lambda p: (p['min_obs_n'], p['created_at'], p['run_id']))
    return probes


def active_read_store(case_id: str, source_store: Path) -> Path:
    """Return workspace store if already created via copy-on-write, else immutable source store."""
    ws = workspace_store_path(case_id, source_store)
    return ws if ws.is_file() else Path(source_store).resolve()


def ensure_workspace_store(case_id: str, source_store: Path) -> Path:
    """Atomically copy-on-write source_store -> workspace/<case>.rl without mutating source_store."""
    src = Path(source_store).resolve()
    if not src.is_file():
        raise FileNotFoundError(f'Source Relate store not found: {src}')
    ws = workspace_store_path(case_id, src)
    if ws == src:
        raise RuntimeError('Refusing to open immutable source store as writable workspace.')
    WORKSPACE_DIR.mkdir(parents=True, exist_ok=True)
    if not ws.is_file():
        fd, tmp_name = tempfile.mkstemp(prefix='.ws-', suffix='.rl', dir=str(WORKSPACE_DIR))
        os.close(fd)
        tmp_path = Path(tmp_name)
        try:
            shutil.copy2(src, tmp_path)
            os.replace(tmp_path, ws)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise
    return ws


BUNDLED_CASE_IDS = ('picorv32-m01', 'picorv32-m22', 'picorv32-m06')


def _is_shipped_bundled_store(case_id: str, source_store: Path) -> bool:
    """True ONLY when source_store is the actual shipped stores/<case_id>.rl artifact (never a renamed external store)."""
    if str(case_id) not in BUNDLED_CASE_IDS:
        return False
    try:
        src = Path(source_store).resolve()
        expected = (ROOT / 'stores' / f'{case_id}.rl').resolve()
        if src != expected or not src.is_file():
            return False
        short = str(case_id).split('-', 1)[1]
        return (ROOT / 'examples' / 'picorv32' / 'cases' / short / 'project.v').is_file()
    except OSError:
        return False


def probe_asm_relpath(case_id: str, program: str) -> str:
    safe_case = re.sub(r'[^A-Za-z0-9_.-]+', '_', str(case_id or 'case')).strip('._') or 'case'
    safe_prog = re.sub(r'[^A-Za-z0-9_.-]+', '_', str(program or 'probe')).strip('._') or 'probe'
    return f'workspace/probes/{safe_case}/{safe_prog}.s'


def write_probe_asm_file(case_id: str, program: str, asm_text: str) -> str:
    """Persist a generated RV32I probe's assembly under gitignored workspace/probes/ so replay commands exit 0."""
    rel = probe_asm_relpath(case_id, program)
    dest = (ROOT / rel).resolve()
    dest.parent.mkdir(parents=True, exist_ok=True)
    text = str(asm_text or '').rstrip('\n') + '\n'
    fd, tmp_name = tempfile.mkstemp(prefix='.probe-', suffix='.s', dir=str(dest.parent))
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(text)
        os.replace(tmp_name, dest)
    except Exception:
        Path(tmp_name).unlink(missing_ok=True)
        raise
    return rel


def reset_workspace_store(case_id: str, source_store: Path) -> bool:
    """Delete ONLY the workspace copy (never source_store). Returns True if removed."""
    src = Path(source_store).resolve()
    ws = workspace_store_path(case_id, src)
    if ws == src:
        return False
    removed = False
    for p in (ws, Path(str(ws) + '.wal')):
        if p.exists():
            p.unlink()
            removed = True
    safe_case = re.sub(r'[^A-Za-z0-9_.-]+', '_', str(case_id or 'case')).strip('._') or 'case'
    probe_dir = (WORKSPACE_DIR / 'probes' / safe_case).resolve()
    if probe_dir.is_dir():
        shutil.rmtree(probe_dir, ignore_errors=True)
    return removed


def replay_command_for_program(case_id: str, source_store: Path, program: str | None = None, probe_asm: str | None = None) -> str:
    """Return an executable, artifact-bound replay command for a case/program (E2.2, E4.1)."""
    src = Path(source_store).resolve()
    if not _is_shipped_bundled_store(case_id, src):
        return f'python3 agent/server.py --store {shlex.quote(str(src))}'
    short = case_id.split('-', 1)[1]
    case_dir = ROOT / 'examples' / 'picorv32' / 'cases' / short
    safe_prog = re.sub(r'[^A-Za-z0-9_.-]+', '', str(program or '').strip())
    if safe_prog and case_dir.is_dir():
        prog_dir = case_dir / safe_prog
        if (prog_dir / 'run.ys').is_file() and (prog_dir / 'pins.fst').is_file():
            return f'cd examples/picorv32/cases/{short}/{safe_prog} && yosys -q -s run.ys'
        if (case_dir / 'project.v').is_file():
            asm_rel = write_probe_asm_file(case_id, safe_prog, probe_asm) if probe_asm else probe_asm_relpath(case_id, safe_prog)
            return f'python3 pipeline/run_testcase.py --case {case_id} --name {safe_prog} --asm-file {asm_rel}'
    if case_dir.is_dir():
        for cand in ('p03_branches', 'p01_alu', 'p07_loop'):
            pdir = case_dir / cand
            if (pdir / 'run.ys').is_file() and (pdir / 'pins.fst').is_file():
                return f'cd examples/picorv32/cases/{short}/{cand} && yosys -q -s run.ys'
        for pdir in sorted(case_dir.iterdir()):
            if pdir.is_dir() and (pdir / 'run.ys').is_file() and (pdir / 'pins.fst').is_file():
                return f'cd examples/picorv32/cases/{short}/{pdir.name} && yosys -q -s run.ys'
    return f'python3 agent/server.py --store {shlex.quote(str(src))}'


def dut_rtl_info(case_id: str, source_store: Path, program: str | None = None, is_probe: bool = False, probe_asm: str | None = None) -> dict:
    src = Path(source_store).resolve()
    if _is_shipped_bundled_store(case_id, src):
        short = case_id.split('-', 1)[1]
        dut = ROOT / 'examples' / 'picorv32' / 'cases' / short / 'project.v'
        rtl_sha = _sha256_file(dut) or ''
        oracle_label = (
            'Differential golden RTL (live Icarus Verilog closed-loop RV32I probe simulation)'
            if is_probe
            else 'Differential golden RTL (open-loop Yosys pin replay for archived programs)'
        )
        phase_label = (
            'pre-posedge (live Icarus probe simulation)'
            if is_probe
            else 'pre-posedge (edge_ns + 9.999 ns)'
        )
        return {
            'id': f"rev-{case_id}-{(rtl_sha or 'unknown')[:12]}",
            'case_id': case_id,
            'rtl_path': f'examples/picorv32/cases/{short}/project.v',
            'rtl_sha': rtl_sha,
            'label': f'{case_id} DUT revision',
            'oracle': oracle_label,
            'sample_phase': phase_label,
            'replay_command': replay_command_for_program(case_id, src, program, probe_asm=probe_asm),
            'is_custom': False,
        }
    src_sha = _sha256_file(src) or ''
    return {
        'id': f"rev-custom-{(src_sha or 'unknown')[:12]}",
        'case_id': case_id,
        'rtl_path': None,
        'rtl_sha': '',
        'store_sha256': src_sha,
        'label': f'{case_id} custom store (DUT RTL SHA unavailable)',
        'oracle': 'Custom .rl store evidence (oracle unspecified)',
        'sample_phase': 'recorded sample phase (custom store)',
        'replay_command': f'python3 agent/server.py --store {shlex.quote(str(src))}',
        'is_custom': True,
    }


def compute_evidence_digest(db) -> dict:
    """Compute a deterministic digest strictly over evidence labels (Obs, Event, Line, WaveSample & edges)."""
    counts = {
        'Obs': _q(db, 'MATCH (n:Obs) RETURN count(n) AS c')[0]['c'],
        'Event': _q(db, 'MATCH (n:Event) RETURN count(n) AS c')[0]['c'],
        'Line': _q(db, 'MATCH (n:Line) RETURN count(n) AS c')[0]['c'],
        'WaveSample': _q(db, 'MATCH (n:WaveSample) RETURN count(n) AS c')[0]['c'],
        'ROOT_EVENT': _q(db, 'MATCH ()-[r:ROOT_EVENT]->() RETURN count(r) AS c')[0]['c'],
        'CAUSED_BY': _q(db, 'MATCH ()-[r:CAUSED_BY]->() RETURN count(r) AS c')[0]['c'],
        'AT': _q(db, 'MATCH ()-[r:AT]->() RETURN count(r) AS c')[0]['c'],
        'TOUCHES': _q(db, 'MATCH ()-[r:TOUCHES]->() RETURN count(r) AS c')[0]['c'],
    }
    obs_rows = _q(db, """
        MATCH (o:Obs)
        RETURN o.n AS n, o.id AS id, o.test AS test, o.out AS out,
               o.start_edge AS e, o.actual AS a, o.expected AS x, o.fail AS f
        ORDER BY o.n ASC
    """)
    ev_rows = _q(db, """
        MATCH (e:Event)
        RETURN e.n AS n, e.obs AS obs, e.signal AS s, e.edge AS edge,
               e.value AS v, e.ref_value AS r, e.delta AS d
        ORDER BY e.n ASC
    """)
    payload = json.dumps({'counts': counts, 'obs': obs_rows, 'events': ev_rows}, sort_keys=True, separators=(',', ':'))
    return {
        'counts': counts,
        'sha256': hashlib.sha256(payload.encode('utf-8')).hexdigest(),
    }


def _ensure_baseline_run_in_db(db, case_id: str, rev: dict) -> dict:
    run_id = f'run-archived-{case_id}'
    existing = _q(db, 'MATCH (r:Run {id: $id}) RETURN r.id AS id', {'id': run_id})
    if existing:
        return existing[0]
    meta = _q(db, 'MATCH (m:CaseMeta) RETURN m.total_obs AS tot, m.fail_obs AS f, m.pass_obs AS p LIMIT 1')
    m = meta[0] if meta else {}
    tot = int(m.get('tot') or 0)
    fails = int(m.get('f') or 0)
    passes = int(m.get('p') or max(0, tot - fails))
    created_at = _now_iso()
    _q(db, """
        MATCH (rev:Revision {id: $rev_id})
        CREATE (run:Run {
            id: $run_id, kind: 'archived_suite', test: 'archived_suite',
            total_obs: $tot, fail_obs: $f, pass_obs: $p, passed: $passed,
            asm_sha256: '', rtl_sha: $rtl_sha,
            actor: 'dv_regression', role: 'DV', created_at: $created_at
        })-[:ON_REVISION]->(rev)
    """, {
        'rev_id': rev['id'], 'run_id': run_id, 'tot': tot, 'f': fails, 'p': passes,
        'passed': fails == 0 and tot > 0, 'rtl_sha': rev.get('rtl_sha') or '',
        'created_at': created_at,
    })
    return {'id': run_id}


def _compute_dv_clusters_in_db(db, case_id: str = '', source_store: Path | None = None) -> list[dict]:
    """Group failing Obs by shared upstream divergence site using Relate Cypher, returning strictly DV-safe fields (E2.1, E4.4)."""
    rows = _q(db, """
        MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY]->*(e:Event {kind: 'assign'})-[:AT]->(l:Line)
        WHERE e.delta = 'different'
        WITH l.no AS site_no,
             count(DISTINCT o) AS fail_count,
             min(o.start_edge) AS first_edge,
             collect(DISTINCT o.id) AS obs_ids,
             collect(DISTINCT o.test) AS programs,
             collect(DISTINCT o.out) AS pins
        ORDER BY fail_count DESC, first_edge ASC, site_no ASC
        RETURN obs_ids, programs, pins, fail_count, first_edge
    """)
    seen_sets = set()
    clusters = []
    letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
    for r in rows:
        obs_ids = sorted(set(str(x) for x in (r.get('obs_ids') or []) if x))
        if not obs_ids:
            continue
        sig = tuple(obs_ids)
        if sig in seen_sets:
            continue
        seen_sets.add(sig)
        idx = len(clusters)
        code = letters[idx] if idx < len(letters) else f'{idx + 1}'
        programs = sorted(set(str(x) for x in (r.get('programs') or []) if x))
        pins = sorted(set(str(x) for x in (r.get('pins') or []) if x))
        first_row = _q(db, """
            MATCH (o:Obs) WHERE o.id IN $ids
            RETURN o.id AS id, o.n AS n, o.test AS test, o.out AS out,
                   o.start_edge AS edge, o.actual AS actual, o.expected AS expected
            ORDER BY o.start_edge ASC, o.n ASC LIMIT 1
        """, {'ids': obs_ids})
        rep = first_row[0] if first_row else {'id': obs_ids[0], 'edge': r.get('first_edge') or 0}
        rep_prog = str(rep.get('test') or (programs[0] if programs else ''))
        probe_hits = _q(db, "MATCH (r:Run {kind: 'probe', test: $t}) RETURN r.asm AS asm LIMIT 1", {'t': rep_prog}) if rep_prog else []
        is_probe_cl = bool(probe_hits)
        cl_dut = dut_rtl_info(case_id, source_store, rep_prog, is_probe=is_probe_cl, probe_asm=(probe_hits[0].get('asm') if probe_hits else None)) if (case_id and source_store) else {}
        clusters.append({
            'cluster_id': f'cluster-{code}',
            'label': f'Shared upstream cause site {code}',
            'fail_count': len(obs_ids),
            'first_edge': int(rep.get('edge') if rep.get('edge') is not None else (r.get('first_edge') or 0)),
            'programs': programs,
            'pins': pins,
            'obs_ids': obs_ids,
            'sample_obs_id': rep.get('id') or obs_ids[0],
            'sample_obs_n': rep.get('n'),
            'sample_out': rep.get('out') or (pins[0] if pins else ''),
            'sample_actual': rep.get('actual'),
            'sample_expected': rep.get('expected'),
            'oracle': cl_dut.get('oracle') or '',
            'sample_phase': cl_dut.get('sample_phase') or '',
            'replay_command': cl_dut.get('replay_command') or '',
        })
        if len(clusters) >= 8:
            break
    if not clusters:
        fb = _q(db, """
            MATCH (o:Obs {fail: true})
            WITH o.test AS prog, o.out AS pin,
                 count(DISTINCT o) AS fail_count,
                 min(o.start_edge) AS first_edge,
                 collect(DISTINCT o.id) AS obs_ids
            ORDER BY fail_count DESC, first_edge ASC, prog ASC, pin ASC
            RETURN prog, pin, fail_count, first_edge, obs_ids
        """)
        for idx, r in enumerate(fb[:8]):
            code = letters[idx] if idx < len(letters) else f'{idx + 1}'
            obs_ids = sorted(set(str(x) for x in (r.get('obs_ids') or []) if x))
            if not obs_ids:
                continue
            prog_s = str(r['prog'])
            probe_hits = _q(db, "MATCH (r:Run {kind: 'probe', test: $t}) RETURN r.asm AS asm LIMIT 1", {'t': prog_s})
            cl_dut = dut_rtl_info(case_id, source_store, prog_s, is_probe=bool(probe_hits), probe_asm=(probe_hits[0].get('asm') if probe_hits else None)) if (case_id and source_store) else {}
            clusters.append({
                'cluster_id': f'cluster-{code}',
                'label': f'Output mismatch group {code}',
                'fail_count': len(obs_ids),
                'first_edge': int(r.get('first_edge') or 0),
                'programs': [prog_s],
                'pins': [str(r['pin'])],
                'obs_ids': obs_ids,
                'sample_obs_id': obs_ids[0],
                'sample_obs_n': None,
                'sample_out': str(r['pin']),
                'sample_actual': None,
                'sample_expected': None,
                'oracle': cl_dut.get('oracle') or '',
                'sample_phase': cl_dut.get('sample_phase') or '',
                'replay_command': cl_dut.get('replay_command') or '',
            })
    return clusters


def _find_duplicate_bugs_in_db(db, obs_ids) -> list[dict]:
    requested = set(obs_ids)
    if not requested:
        return []

    bugs = _q(db, """
        MATCH (b:Bug)-[:EVIDENCED_BY]->(o:Obs)
        WHERE b.status IN ['filed', 'confirmed', 'fixed_unverified']
        RETURN b.id AS bug_id, b.title AS title, b.status AS status, collect(DISTINCT o.id) AS obs_ids
    """)
    if not bugs:
        return []

    relevant_ids = requested.union(*(bug['obs_ids'] for bug in bugs))
    roots = {}
    for row in _q(db, """
        MATCH (o:Obs)-[:ROOT_EVENT]->(e:Event)
        WHERE o.id IN $obs_ids
        RETURN o.id AS obs_id, id(e) AS event
    """, {'obs_ids': sorted(relevant_ids)}):
        roots.setdefault(row['obs_id'], []).append(row['event'])

    causes = {}
    sites_by_event = {}
    if roots:
        # Expand each reachable event once per observation set. In particular,
        # reconvergent paths do not multiply rows or pair paths from two roots.
        for row in _q(db, """
            MATCH (effect:Event)-[:CAUSED_BY]->(cause:Event)
            RETURN id(effect) AS effect, id(cause) AS cause
        """):
            causes.setdefault(row['effect'], []).append(row['cause'])
        for row in _q(db, """
            MATCH (e:Event {delta: 'different'})-[:AT]->(l:Line)
            RETURN id(e) AS event, id(l) AS site
        """):
            sites_by_event.setdefault(row['event'], []).append(row['site'])

    def reachable_sites(ids):
        pending = [root for obs_id in ids for root in roots.get(obs_id, ())]
        visited, sites = set(), set()
        while pending:
            event = pending.pop()
            if event in visited:
                continue
            visited.add(event)
            sites.update(sites_by_event.get(event, ()))
            pending.extend(causes.get(event, ()))
        return sites

    requested_sites = reachable_sites(requested)
    matches = []
    for bug in bugs:
        cited = set(bug.pop('obs_ids'))
        direct_overlap = sorted(requested & cited)
        shared_sites = len(requested_sites & reachable_sites(cited)) if requested_sites else 0
        if direct_overlap or shared_sites:
            match_kinds = []
            if direct_overlap:
                match_kinds.append('same_observations')
            if shared_sites:
                match_kinds.append('shared_upstream_site')
            matches.append({**bug, 'shared_sites': shared_sites, 'overlap_count': len(direct_overlap),
                            'overlap_obs_ids': direct_overlap, 'match_kinds': match_kinds})
    return sorted(matches, key=lambda row: (-row['shared_sites'], row['bug_id']))


def find_duplicate_bugs(case_id: str, source_store: Path, obs_ids: list[str]) -> list[dict]:
    """Find open bugs citing the same observation or a shared divergent RTL line."""
    clean_ids = [str(x).strip() for x in (obs_ids or []) if str(x).strip()]
    if not clean_ids:
        return []
    ws = workspace_store_path(case_id, source_store)
    if not ws.is_file():
        return []
    db = _require_relate().connect(str(ws), read_only=True)
    try:
        return _find_duplicate_bugs_in_db(db, clean_ids)
    finally:
        db.close()


def _ensure_revision_in_db(db, case_id: str, source_store: Path) -> dict:
    info = dut_rtl_info(case_id, source_store)
    rev_id = info['id']
    existing = _q(db, 'MATCH (r:Revision {id: $id}) RETURN r.id AS id, r.case_id AS case_id, r.rtl_sha AS rtl_sha, r.label AS label, r.created_at AS created_at', {'id': rev_id})
    if existing:
        return existing[0]
    created_at = _now_iso()
    _q(db, """
        CREATE (r:Revision {
            id: $id, case_id: $case_id, rtl_sha: $rtl_sha,
            rtl_path: $rtl_path, label: $label, created_at: $created_at
        })
    """, {
        'id': rev_id,
        'case_id': case_id,
        'rtl_sha': info['rtl_sha'] or '',
        'rtl_path': info['rtl_path'] or '',
        'label': info['label'],
        'created_at': created_at,
    })
    return {
        'id': rev_id,
        'case_id': case_id,
        'rtl_sha': info['rtl_sha'] or '',
        'rtl_path': info['rtl_path'] or '',
        'label': info['label'],
        'created_at': created_at,
    }


def _reindex_delta_for_db(delta: dict, next_obs_n: int, next_ev_n: int) -> dict:
    obs_rows = list(delta.get('obs') or [])
    ev_rows = list(delta.get('events') or [])
    obs_map = {}
    ev_map = {}

    cur_obs = int(next_obs_n)
    new_obs = []
    for r in obs_rows:
        row = list(r)
        obs_map[row[0]] = cur_obs
        row[0] = cur_obs
        cur_obs += 1
        new_obs.append(row)

    cur_ev = int(next_ev_n)
    new_ev = []
    for r in ev_rows:
        row = list(r)
        ev_map[row[0]] = cur_ev
        row[0] = cur_ev
        if row[1] in obs_map:
            row[1] = obs_map[row[1]]
        cur_ev += 1
        new_ev.append(row)

    new_root = []
    for r in delta.get('root') or []:
        if r[0] not in obs_map or r[1] not in ev_map:
            raise ValueError(f'INVALID_DELTA_ENDPOINT: Unmapped ROOT_EVENT ({r[0]} -> {r[1]})')
        new_root.append([obs_map[r[0]], ev_map[r[1]]])

    new_caused = []
    for r in delta.get('caused') or []:
        if r[0] not in ev_map or r[1] not in ev_map:
            raise ValueError(f'INVALID_DELTA_ENDPOINT: Unmapped CAUSED_BY ({r[0]} -> {r[1]})')
        row = list(r)
        row[0] = ev_map[row[0]]
        row[1] = ev_map[row[1]]
        new_caused.append(row)

    new_at = []
    for r in delta.get('at') or []:
        if r[0] not in ev_map:
            raise ValueError(f'INVALID_DELTA_ENDPOINT: Unmapped AT ({r[0]})')
        new_at.append([ev_map[r[0]], r[1]])

    new_touch = []
    for r in delta.get('touch') or []:
        if r[0] not in obs_map:
            raise ValueError(f'INVALID_DELTA_ENDPOINT: Unmapped TOUCHES ({r[0]})')
        row = list(r)
        row[0] = obs_map[row[0]]
        new_touch.append(row)

    out = dict(delta)
    out['obs'] = new_obs
    out['events'] = new_ev
    out['root'] = new_root
    out['caused'] = new_caused
    out['at'] = new_at
    out['touch'] = new_touch
    return out


def _pick_earliest_fail(obs_rows: list[list]) -> dict | None:
    failing = [r for r in obs_rows if bool(r[12])]
    if not failing:
        return None
    failing.sort(key=lambda r: (int(r[6]), int(r[0])))
    r = failing[0]
    return {
        'obs': int(r[0]),
        'id': r[1],
        'out': r[4],
        'edge': int(r[6]),
        'actual': r[11],
        'expected': r[10],
    }


def append_probe_to_workspace(
    case_id: str,
    source_store: Path,
    delta: dict,
    run_meta: dict | None = None,
) -> dict:
    """Append a simulated probe delta atomically into the copy-on-write workspace store.

    Returns exact persisted delta, first_fail, and post-append workspace counts so browser WASM
    and server workspace `.rl` stay 100% synchronized (M7.1).
    """
    relate = _require_relate()
    if not isinstance(delta, dict) or not delta.get('test'):
        raise ValueError('Probe delta is missing test name.')

    ws_path = ensure_workspace_store(case_id, source_store)
    db = relate.connect(str(ws_path))
    try:
        meta_rows = _q(db, 'MATCH (m:CaseMeta) RETURN m.outputs AS outputs, m.watch AS watch, m.tests AS tests, m.total_tests AS total_tests, m.total_obs AS total_obs, m.fail_obs AS fail_obs, m.pass_obs AS pass_obs LIMIT 1')
        meta = meta_rows[0] if meta_rows else {}
        allowed_wave = {'test', 'edge', 'rel_edge', 'time_ns'}
        for w in meta.get('watch') or []:
            if isinstance(w, str) and SAFE_IDENT_RE.match(w):
                allowed_wave.add(f'pre_{w}')
                allowed_wave.add(f'post_{w}')
        for o in meta.get('outputs') or []:
            if isinstance(o, str) and SAFE_IDENT_RE.match(o):
                allowed_wave.add(o)
                allowed_wave.add(f'exp_{o}')

        wave = delta.get('wave') or {}
        wave_cols = list(wave.get('cols') or [])
        wave_rows = list(wave.get('rows') or [])
        if wave_cols or wave_rows:
            validate_wave_columns(wave_cols, allowed_wave)

        existing = _q(db, 'MATCH (o:Obs {test: $t}) RETURN count(o) AS c', {'t': delta['test']})[0]['c']
        if existing > 0:
            # Already persisted in workspace (idempotent retry): return the exact canonical persisted delta!
            stored_runs = _q(db, """
                MATCH (run:Run {kind: 'probe', test: $t})
                RETURN run.id AS id, run.description AS description, run.asm AS asm, run.asm_sha256 AS asm_sha256,
                       run.run_digest AS run_digest, run.delta_json AS delta_json
                ORDER BY run.created_at ASC LIMIT 1
            """, {'t': delta['test']})
            asm_existing = (stored_runs[0].get('asm') if stored_runs else None) or (run_meta or {}).get('asm') or ''
            if asm_existing:
                try:
                    write_probe_asm_file(case_id, delta['test'], str(asm_existing))
                except OSError:
                    pass
            canonical_delta = None
            if stored_runs and isinstance(stored_runs[0].get('delta_json'), str) and stored_runs[0]['delta_json']:
                try:
                    canonical_delta = json.loads(stored_runs[0]['delta_json'])
                except Exception:
                    canonical_delta = None
            if not isinstance(canonical_delta, dict) or not canonical_delta.get('obs'):
                all_probes = _read_workspace_probes_from_db(db, source_store)
                matched = next((p['delta'] for p in all_probes if p.get('test') == delta['test']), None)
                canonical_delta = matched or _reconstruct_probe_delta_from_db(db, delta['test'], stored_runs[0] if stored_runs else None)
            first_f = _pick_earliest_fail(canonical_delta.get('obs') or [])
            counts = _workspace_counts(db)
            return {
                'deduplicated': True,
                'workspace_path': str(ws_path),
                'delta': canonical_delta,
                'first_fail': first_f,
                'counts': counts,
            }

        max_obs = _q(db, 'MATCH (o:Obs) RETURN coalesce(max(o.n), -1) AS m')[0]['m']
        max_ev = _q(db, 'MATCH (e:Event) RETURN coalesce(max(e.n), -1) AS m')[0]['m']
        safe = _reindex_delta_for_db(delta, int(max_obs) + 1, int(max_ev) + 1)

        obs_rows = safe['obs']
        ev_rows = safe['events']
        root_rows = safe['root']
        caused_rows = safe['caused']
        at_rows = safe['at']
        touch_rows = safe['touch']
        pass_incs = list(safe.get('passing_line_increments') or [])

        if obs_rows:
            _q(db, """
                UNWIND $rows AS r
                CREATE (:Obs {
                    n: r[0], id: r[1], test: r[2], subcase: r[3], out: r[4],
                    diff_mask: r[5], start_edge: r[6], end_edge: r[7], rel_edge: r[8],
                    time_ns: r[9], expected: r[10], actual: r[11], fail: r[12]
                })
            """, {'rows': obs_rows})

        if ev_rows:
            if len(ev_rows[0]) >= 14:
                _q(db, """
                    UNWIND $rows AS r
                    CREATE (:Event {
                        n: r[0], obs: r[1], kind: r[2], signal: r[3], edge: r[4],
                        time_ns: r[5], rel_edge: r[6], value: r[7], pre_value: r[8],
                        expected_value: r[9], step: r[10], bit_mask: r[11],
                        ref_value: r[12], delta: r[13], uncertainty: r[14], input_ports: r[15]
                    })
                """, {'rows': [row + [None] * (16 - len(row)) for row in ev_rows]})
            else:
                _q(db, """
                    UNWIND $rows AS r
                    CREATE (:Event {
                        n: r[0], obs: r[1], kind: r[2], signal: r[3], edge: r[4],
                        time_ns: r[5], rel_edge: r[6], value: r[7], pre_value: r[8],
                        expected_value: r[9], step: r[10]
                    })
                """, {'rows': ev_rows})

        if root_rows:
            _q(db, """
                UNWIND $rows AS r
                MATCH (a:Obs {n: r[0]}), (b:Event {n: r[1]})
                CREATE (a)-[:ROOT_EVENT]->(b)
            """, {'rows': root_rows})

        if caused_rows:
            if len(caused_rows[0]) >= 7:
                _q(db, """
                    UNWIND $rows AS r
                    MATCH (a:Event {n: r[0]}), (b:Event {n: r[1]})
                    CREATE (a)-[:CAUSED_BY {hop: r[2], via_kind: r[3], via_line: r[4], is_primary: r[5], edge_uid: r[6]}]->(b)
                """, {'rows': caused_rows})
            else:
                _q(db, """
                    UNWIND $rows AS r
                    MATCH (a:Event {n: r[0]}), (b:Event {n: r[1]})
                    CREATE (a)-[:CAUSED_BY {hop: r[2], via_kind: r[3], via_line: r[4]}]->(b)
                """, {'rows': caused_rows})

        if at_rows:
            _q(db, """
                UNWIND $rows AS r
                MATCH (e:Event {n: r[0]}), (l:Line {no: r[1]})
                CREATE (e)-[:AT]->(l)
            """, {'rows': at_rows})

        if touch_rows:
            _q(db, """
                UNWIND $rows AS r
                MATCH (o:Obs {n: r[0]}), (l:Line {no: r[1]})
                CREATE (o)-[:TOUCHES {first_edge: r[2], hop: r[3], role: r[4], sig: r[5], post_val: r[6]}]->(l)
            """, {'rows': touch_rows})

        if wave_rows and wave_cols:
            prop_map = '{' + ', '.join(f'{c}: r[{i}]' for i, c in enumerate(wave_cols) if c) + '}'
            _q(db, f'UNWIND $rows AS r CREATE (:WaveSample {prop_map})', {'rows': wave_rows})

        if pass_incs:
            _q(db, """
                UNWIND $rows AS r
                MATCH (l:Line {no: r[0]})
                SET l.passing_reads = coalesce(l.passing_reads, 0) + r[1]
            """, {'rows': pass_incs})

        fail_cnt = int(safe.get('fail_count') if safe.get('fail_count') is not None else sum(1 for r in obs_rows if r[12]))
        pass_cnt = int(safe.get('pass_count') if safe.get('pass_count') is not None else (len(obs_rows) - fail_cnt))
        prev_tests = list(meta.get('tests') or [])
        next_tests = prev_tests if safe['test'] in prev_tests else (prev_tests + [safe['test']])
        _q(db, """
            MATCH (m:CaseMeta)
            SET m.total_tests = coalesce(m.total_tests, 0) + 1,
                m.total_obs = coalesce(m.total_obs, 0) + $tot,
                m.fail_obs = coalesce(m.fail_obs, 0) + $f,
                m.pass_obs = coalesce(m.pass_obs, 0) + $p,
                m.tests = $tests
        """, {'tot': len(obs_rows), 'f': fail_cnt, 'p': pass_cnt, 'tests': next_tests})

        rev = _ensure_revision_in_db(db, case_id, source_store)
        _ensure_baseline_run_in_db(db, case_id, rev)
        rm = run_meta or {}
        run_id = rm.get('run_id') or safe.get('run_id') or f"run-probe-{safe['test']}"
        safe_delta_json = json.dumps(safe, ensure_ascii=False, separators=(',', ':'))
        quals_obj = rm.get('qualifiers') if rm.get('qualifiers') is not None else safe.get('qualifiers')
        quals_json = json.dumps(quals_obj, ensure_ascii=False, separators=(',', ':')) if quals_obj is not None else ''
        _q(db, """
            MATCH (rev:Revision {id: $rev_id})
            CREATE (run:Run {
                id: $run_id, kind: 'probe', test: $test,
                description: $description, asm: $asm, run_digest: $run_digest,
                qualifiers_json: $qualifiers_json, delta_json: $delta_json,
                total_obs: $tot, fail_obs: $f, pass_obs: $p, passed: $passed,
                asm_sha256: $asm_sha, rtl_sha: $rtl_sha,
                actor: $actor, role: $role, created_at: $created_at
            })-[:ON_REVISION]->(rev)
        """, {
            'rev_id': rev['id'],
            'run_id': run_id,
            'test': safe['test'],
            'description': rm.get('description') or safe.get('description') or '',
            'asm': rm.get('asm') or '',
            'run_digest': rm.get('run_digest') or safe.get('run_digest') or '',
            'qualifiers_json': quals_json,
            'delta_json': safe_delta_json,
            'tot': len(obs_rows),
            'f': fail_cnt,
            'p': pass_cnt,
            'passed': fail_cnt == 0,
            'asm_sha': rm.get('asm_sha256') or safe.get('asm_sha256') or '',
            'rtl_sha': rev['rtl_sha'],
            'actor': rm.get('actor') or 'DV',
            'role': rm.get('role') or 'DV',
            'created_at': _now_iso(),
        })

        if rm.get('asm'):
            try:
                write_probe_asm_file(case_id, safe['test'], str(rm.get('asm')))
            except OSError:
                pass
        return {
            'deduplicated': False,
            'workspace_path': str(ws_path),
            'delta': safe,
            'first_fail': _pick_earliest_fail(obs_rows),
            'counts': _workspace_counts(db),
        }
    finally:
        db.close()


def _workspace_counts(db) -> dict:
    meta = _q(db, 'MATCH (m:CaseMeta) RETURN m.total_tests AS total_tests, m.total_obs AS total_obs, m.fail_obs AS fail_obs, m.pass_obs AS pass_obs LIMIT 1')
    m = meta[0] if meta else {}
    return {
        'total_tests': int(m.get('total_tests') or 0),
        'total_obs': int(m.get('total_obs') or 0),
        'fail_obs': int(m.get('fail_obs') or 0),
        'pass_obs': int(m.get('pass_obs') or 0),
        'obs_nodes': int(_q(db, 'MATCH (o:Obs) RETURN count(o) AS c')[0]['c']),
        'event_nodes': int(_q(db, 'MATCH (e:Event) RETURN count(e) AS c')[0]['c']),
        'wave_nodes': int(_q(db, 'MATCH (w:WaveSample) RETURN count(w) AS c')[0]['c']),
    }


def get_workflow_state(case_id: str, source_store: Path, include_probes: bool = False) -> dict:
    """Read workflow nodes & links from workspace store if present (zero copy-on-write on pure read)."""
    relate = _require_relate()
    ws = workspace_store_path(case_id, source_store)
    ws_exists = ws.is_file()
    read_path = ws if ws_exists else Path(source_store).resolve()
    rev_default = dut_rtl_info(case_id, source_store)
    db = relate.connect(str(read_path), read_only=True)
    try:
        revisions = _q(db, """
            MATCH (r:Revision)
            RETURN r.id AS id, r.case_id AS case_id, r.rtl_sha AS rtl_sha,
                   r.rtl_path AS rtl_path, r.label AS label, r.created_at AS created_at
            ORDER BY r.created_at ASC
        """)
        bugs = _q(db, """
            MATCH (b:Bug)
            OPTIONAL MATCH (b)-[:EVIDENCED_BY]->(o:Obs)
            OPTIONAL MATCH (b)-[:CITES_EVENT]->(e:Event)
            OPTIONAL MATCH (b)-[:ON_REVISION]->(rev:Revision)
            RETURN b.id AS id, b.title AS title, b.status AS status,
                   b.actor AS actor, b.role AS role, b.owner_role AS owner_role,
                   b.cluster_id AS cluster_id, b.cluster_label AS cluster_label,
                   b.disposition AS disposition,
                   b.question AS question, b.hypothesis AS hypothesis,
                   b.oracle AS oracle, b.sample_phase AS sample_phase,
                   b.replay_command AS replay_command,
                   b.created_at AS created_at, rev.id AS revision_id,
                   collect(DISTINCT o.id) AS obs_ids,
                   collect(DISTINCT e.n) AS event_ns
            ORDER BY b.created_at ASC, b.id ASC
        """)
        verdicts = _q(db, """
            MATCH (v:Verdict)-[:ON]->(b:Bug)
            OPTIONAL MATCH (v)-[:SUPPORTED_BY]->(cf:Counterfactual)
            RETURN v.id AS id, v.kind AS kind, v.actor AS actor, v.role AS role,
                   v.summary AS summary, v.created_at AS created_at, v.claim_receipt AS claim_receipt,
                   b.id AS bug_id, cf.id AS counterfactual_id
            ORDER BY v.created_at ASC, v.id ASC
        """)
        counterfactuals = _q(db, """
            MATCH (cf:Counterfactual)-[:TESTS]->(e:Event)
            OPTIONAL MATCH (cf)-[:FOR_BUG]->(b:Bug)
            RETURN cf.id AS id, cf.signal AS signal, cf.edge AS edge, cf.line AS line,
                   cf.time_ns AS time_ns, cf.injected_value AS injected_value,
                   cf.target_obs_id AS target_obs_id, cf.target_recovered AS target_recovered,
                   cf.remaining_mismatches AS remaining_mismatches,
                   cf.control_kind AS control_kind, cf.control_recovered AS control_recovered,
                   cf.status AS status, cf.summary AS summary, cf.created_at AS created_at,
                   e.n AS event_n, b.id AS bug_id
            ORDER BY cf.created_at ASC, cf.id ASC
        """)
        fixes = _q(db, """
            MATCH (fx:Fix)-[:CLOSES]->(b:Bug)
            OPTIONAL MATCH (run:Run)-[:REVERIFIES]->(fx)
            RETURN fx.id AS id, fx.summary AS summary, fx.patch_diff AS patch_diff,
                   fx.rtl_sha AS rtl_sha, fx.actor AS actor, fx.role AS role,
                   fx.created_at AS created_at, b.id AS bug_id,
                   collect(DISTINCT run.id) AS run_ids
            ORDER BY fx.created_at ASC, fx.id ASC
        """)
        runs = _q(db, """
            MATCH (run:Run)
            OPTIONAL MATCH (run)-[:ON_REVISION]->(rev:Revision)
            OPTIONAL MATCH (run)-[:REVERIFIES]->(fx:Fix)
            OPTIONAL MATCH (run)-[:GENERATED_BY]->(b:Bug)
            RETURN run.id AS id, run.kind AS kind, run.test AS test,
                   run.total_obs AS total_obs, run.fail_obs AS fail_obs,
                   run.pass_obs AS pass_obs, run.passed AS passed,
                   run.asm_sha256 AS asm_sha256, run.rtl_sha AS rtl_sha,
                   run.actor AS actor, run.role AS role, run.created_at AS created_at,
                   rev.id AS revision_id, fx.id AS fix_id, b.id AS bug_id
            ORDER BY run.created_at ASC, run.id ASC
        """)
        ev_digest = compute_evidence_digest(db)
        counts = _workspace_counts(db)
        dv_clusters = _compute_dv_clusters_in_db(db, case_id, source_store)
        default_archived_run = {
            'id': f'run-archived-{case_id}',
            'kind': 'archived_suite',
            'test': 'archived_suite',
            'total_obs': counts['total_obs'],
            'fail_obs': counts['fail_obs'],
            'pass_obs': counts['pass_obs'],
            'passed': counts['fail_obs'] == 0 and counts['total_obs'] > 0,
            'asm_sha256': '',
            'rtl_sha': rev_default['rtl_sha'],
            'actor': 'dv_regression',
            'role': 'DV',
            'created_at': '',
            'revision_id': rev_default['id'],
            'fix_id': None,
            'bug_id': None,
        }
        out = {
            'case_id': case_id,
            'workspace_exists': ws_exists,
            'default_revision': rev_default,
            'default_archived_run': default_archived_run,
            'dv_clusters': dv_clusters,
            'evidence_digest': ev_digest,
            'counts': counts,
            'revisions': revisions,
            'bugs': bugs,
            'verdicts': verdicts,
            'counterfactuals': counterfactuals,
            'fixes': fixes,
            'runs': runs,
        }
        if include_probes:
            out['probes'] = _read_workspace_probes_from_db(db, source_store) if ws_exists else []
        return out
    finally:
        db.close()


def create_bug(case_id: str, source_store: Path, payload: dict) -> dict:
    """Create a workflow (:Bug) linked to evidence (:Obs) and (:Revision), with the same duplicate check as the read endpoint."""
    relate = _require_relate()
    obs_ids = [str(x).strip() for x in (payload.get('obs_ids') or []) if str(x).strip()]
    if not obs_ids and payload.get('obs_id'):
        obs_ids = [str(payload['obs_id']).strip()]
    if not obs_ids:
        raise ValueError('Bug requires at least one obs_id in obs_ids.')

    actor = str(payload.get('actor') or '').strip()
    role = str(payload.get('role') or '').strip().upper()
    if not actor or role not in ('DV', 'RTL'):
        raise ValueError('Bug requires explicit actor and role (DV or RTL; no hardcoded default).')

    ws_path = ensure_workspace_store(case_id, source_store)
    db = relate.connect(str(ws_path))
    try:
        found_obs = _q(
            db,
            'MATCH (o:Obs) WHERE o.id IN $ids RETURN o.id AS id, o.n AS n, o.test AS test, o.start_edge AS edge ORDER BY o.start_edge ASC, o.n ASC',
            {'ids': obs_ids},
        )
        found_set = {r['id'] for r in found_obs}
        missing = [oid for oid in obs_ids if oid not in found_set]
        if missing:
            raise ValueError(f'Unknown evidence obs_id(s): {missing}')
        primary_program = str(found_obs[0].get('test') or '') if found_obs else ''

        dups = _find_duplicate_bugs_in_db(db, obs_ids)

        rev = _ensure_revision_in_db(db, case_id, source_store)
        _ensure_baseline_run_in_db(db, case_id, rev)
        probe_rows = _q(db, "MATCH (r:Run {kind: 'probe', test: $t}) RETURN r.asm AS asm LIMIT 1", {'t': primary_program}) if primary_program else []
        is_probe_bug = bool(probe_rows)
        probe_asm_txt = str(probe_rows[0].get('asm') or '') if probe_rows else ''
        dut_meta = dut_rtl_info(case_id, source_store, primary_program, is_probe=is_probe_bug, probe_asm=probe_asm_txt or None)
        existing_cnt = int(_q(db, 'MATCH (b:Bug) RETURN count(b) AS c')[0]['c'])
        bug_id = str(payload.get('id') or f'BUG-{existing_cnt + 1}').strip()
        while _q(db, 'MATCH (b:Bug {id: $id}) RETURN b.id AS id', {'id': bug_id}):
            existing_cnt += 1
            bug_id = f'BUG-{existing_cnt + 1}'

        created_at = _now_iso()
        title = str(payload.get('title') or f'Mismatch on {obs_ids[0]}').strip()[:200]
        cluster_id = str(payload.get('cluster_id') or '').strip()
        cluster_label = str(payload.get('cluster_label') or cluster_id).strip()[:160]
        disposition = str(payload.get('disposition') or 'needs_rtl_review').strip()
        question = str(payload.get('question') or '').strip()[:1000]
        hypothesis = str(payload.get('hypothesis') or '').strip()[:1000]
        # E2.2 & E4.1: For generated probes and custom stores, bind oracle/phase/replay strictly to the artifact & program!
        if is_probe_bug or dut_meta.get('is_custom'):
            oracle = str(dut_meta.get('oracle') or '').strip()[:300]
            sample_phase = str(dut_meta.get('sample_phase') or '').strip()[:160]
            replay_command = str(dut_meta.get('replay_command') or '').strip()[:400]
        else:
            oracle = str(payload.get('oracle') or dut_meta.get('oracle') or '').strip()[:300]
            sample_phase = str(payload.get('sample_phase') or dut_meta.get('sample_phase') or '').strip()[:160]
            raw_replay = str(payload.get('replay_command') or '').strip()
            if not raw_replay or re.match(r'^yosys\s+-s\s+examples/picorv32/cases/[^/]+/run\.ys$', raw_replay):
                replay_command = str(dut_meta.get('replay_command') or '').strip()[:400]
            else:
                replay_command = raw_replay[:400]
        owner_role = str(payload.get('owner_role') or 'RTL').strip()

        _q(db, """
            MATCH (rev:Revision {id: $rev_id})
            CREATE (b:Bug {
                id: $id, title: $title, status: 'filed',
                actor: $actor, role: $role, owner_role: $owner_role,
                cluster_id: $cluster_id, cluster_label: $cluster_label,
                disposition: $disposition, question: $question, hypothesis: $hypothesis,
                oracle: $oracle, sample_phase: $sample_phase, replay_command: $replay_command,
                created_at: $created_at
            })-[:ON_REVISION]->(rev)
        """, {
            'rev_id': rev['id'], 'id': bug_id, 'title': title,
            'actor': actor, 'role': role, 'owner_role': owner_role,
            'cluster_id': cluster_id, 'cluster_label': cluster_label,
            'disposition': disposition, 'question': question, 'hypothesis': hypothesis,
            'oracle': oracle, 'sample_phase': sample_phase, 'replay_command': replay_command,
            'created_at': created_at,
        })

        _q(db, """
            UNWIND $obs_ids AS oid
            MATCH (b:Bug {id: $bug_id}), (o:Obs {id: oid})
            CREATE (b)-[:EVIDENCED_BY]->(o)
        """, {'bug_id': bug_id, 'obs_ids': obs_ids})

        event_ns = [int(x) for x in (payload.get('event_ns') or []) if x is not None]
        if event_ns:
            _q(db, """
                UNWIND $ens AS en
                MATCH (b:Bug {id: $bug_id}), (e:Event {n: en})
                CREATE (b)-[:CITES_EVENT]->(e)
            """, {'bug_id': bug_id, 'ens': event_ns})

        return {
            'ok': True,
            'bug': {
                'id': bug_id, 'title': title, 'status': 'filed',
                'actor': actor, 'role': role, 'owner_role': owner_role,
                'cluster_id': cluster_id, 'cluster_label': cluster_label,
                'disposition': disposition, 'question': question, 'hypothesis': hypothesis,
                'oracle': oracle, 'sample_phase': sample_phase, 'replay_command': replay_command,
                'created_at': created_at, 'revision_id': rev['id'],
                'obs_ids': obs_ids, 'event_ns': event_ns,
            },
            'possible_duplicates': dups,
        }
    finally:
        db.close()


def create_verdict(case_id: str, source_store: Path, payload: dict) -> dict:
    """Create a workflow (:Verdict)-[:ON]->(:Bug) and update Bug.status."""
    relate = _require_relate()
    bug_id = str(payload.get('bug_id') or '').strip()
    kind = str(payload.get('kind') or '').strip()
    actor = str(payload.get('actor') or '').strip()
    role = str(payload.get('role') or '').strip()
    summary = str(payload.get('summary') or '').strip()[:1500]
    cf_id = str(payload.get('counterfactual_id') or '').strip() or None

    if not bug_id:
        raise ValueError('Verdict requires bug_id.')
    if kind not in VALID_VERDICT_KINDS:
        raise ValueError(f'Invalid verdict kind {kind!r}; expected one of {sorted(VALID_VERDICT_KINDS)}.')
    if not actor or not role:
        raise ValueError('Verdict requires explicit actor and role.')

    claim_receipt = payload.get('claim_receipt')
    if claim_receipt is not None and claim_receipt.get('status') != 'supported':
        raise ValueError('A verdict citation requires a supported claim receipt.')

    ws_path = ensure_workspace_store(case_id, source_store)
    db = relate.connect(str(ws_path))
    try:
        if not _q(db, 'MATCH (b:Bug {id: $id}) RETURN b.id AS id', {'id': bug_id}):
            raise ValueError(f'Bug {bug_id!r} not found in workspace store.')
        cnt = int(_q(db, 'MATCH (v:Verdict) RETURN count(v) AS c')[0]['c'])
        verdict_id = f'VER-{cnt + 1}'
        while _q(db, 'MATCH (v:Verdict {id: $id}) RETURN v.id AS id', {'id': verdict_id}):
            cnt += 1
            verdict_id = f'VER-{cnt + 1}'
        created_at = _now_iso()
        next_status = 'confirmed' if kind == 'confirmed_rtl_bug' else kind

        _q(db, """
            MATCH (b:Bug {id: $bug_id})
            CREATE (v:Verdict {
                id: $id, kind: $kind, actor: $actor, role: $role,
                summary: $summary, created_at: $created_at, claim_receipt: $claim_receipt
            })-[:ON]->(b)
            SET b.status = $next_status
        """, {
            'bug_id': bug_id, 'id': verdict_id, 'kind': kind,
            'actor': actor, 'role': role, 'summary': summary,
            'created_at': created_at, 'next_status': next_status,
            'claim_receipt': json.dumps(claim_receipt) if claim_receipt is not None else None,
        })
        if cf_id:
            _q(db, """
                MATCH (v:Verdict {id: $vid}), (cf:Counterfactual {id: $cfid})
                CREATE (v)-[:SUPPORTED_BY]->(cf)
            """, {'vid': verdict_id, 'cfid': cf_id})

        return {
            'ok': True,
            'verdict': {
                'id': verdict_id, 'bug_id': bug_id, 'kind': kind,
                'actor': actor, 'role': role, 'summary': summary,
                'counterfactual_id': cf_id, 'created_at': created_at,
            },
            'bug_status': next_status,
            'claim_receipt': payload.get('claim_receipt'),
        }
    finally:
        db.close()


def create_counterfactual(case_id: str, source_store: Path, payload: dict) -> dict:
    """Create a workflow (:Counterfactual)-[:TESTS]->(:Event) optionally linked to (:Bug)."""
    relate = _require_relate()
    if payload.get('event_n') is None:
        raise ValueError('Counterfactual requires event_n.')
    event_n = int(payload['event_n'])
    bug_id = str(payload.get('bug_id') or '').strip() or None

    ws_path = ensure_workspace_store(case_id, source_store)
    db = relate.connect(str(ws_path))
    try:
        if not _q(db, 'MATCH (e:Event {n: $n}) RETURN e.n AS n', {'n': event_n}):
            raise ValueError(f'Event {event_n} not found in workspace store.')
        cnt = int(_q(db, 'MATCH (cf:Counterfactual) RETURN count(cf) AS c')[0]['c'])
        cf_id = f'CF-{cnt + 1}'
        while _q(db, 'MATCH (cf:Counterfactual {id: $id}) RETURN cf.id AS id', {'id': cf_id}):
            cnt += 1
            cf_id = f'CF-{cnt + 1}'
        created_at = _now_iso()
        props = {
            'id': cf_id,
            'signal': str(payload.get('signal') or ''),
            'edge': int(payload.get('edge') or 0),
            'line': int(payload['line']) if payload.get('line') is not None else -1,
            'time_ns': float(payload.get('time_ns') or 0.0),
            'injected_value': str(payload.get('injected_value') or ''),
            'target_obs_id': str(payload.get('target_obs_id') or ''),
            'target_recovered': bool(payload.get('target_recovered')),
            'remaining_mismatches': int(payload.get('remaining_mismatches') or 0),
            'control_kind': str(payload.get('control_kind') or ''),
            'control_recovered': bool(payload.get('control_recovered')),
            'status': str(payload.get('status') or 'recorded'),
            'summary': str(payload.get('summary') or '')[:1500],
            'created_at': created_at,
        }
        _q(db, """
            MATCH (e:Event {n: $event_n})
            CREATE (cf:Counterfactual {
                id: $id, signal: $signal, edge: $edge, line: $line, time_ns: $time_ns,
                injected_value: $injected_value, target_obs_id: $target_obs_id,
                target_recovered: $target_recovered, remaining_mismatches: $remaining_mismatches,
                control_kind: $control_kind, control_recovered: $control_recovered,
                status: $status, summary: $summary, created_at: $created_at
            })-[:TESTS]->(e)
        """, {**props, 'event_n': event_n})
        if bug_id:
            _q(db, """
                MATCH (cf:Counterfactual {id: $cfid}), (b:Bug {id: $bid})
                CREATE (cf)-[:FOR_BUG]->(b)
            """, {'cfid': cf_id, 'bid': bug_id})
        return {'ok': True, 'counterfactual': {**props, 'event_n': event_n, 'bug_id': bug_id}}
    finally:
        db.close()


def create_fix_and_run(case_id: str, source_store: Path, payload: dict, *, server_verified: bool = False) -> dict:
    """Create (:Fix)-[:CLOSES]->(:Bug) and (:Run)-[:REVERIFIES]->(:Fix).

    Transition & trust guard (Claude Day-1 audit guardrail #4):
    - Requires explicit actor and valid role (DV or RTL).
    - Requires target Bug to already be in confirmed / fixed_unverified / verified status.
    - Sets Bug.status = 'verified' ONLY when server_verified=True (internal server regression engine)
      with fail_obs == 0 and total_obs > 0; direct client HTTP calls always record 'fixed_unverified'.
    """
    relate = _require_relate()
    bug_id = str(payload.get('bug_id') or '').strip()
    actor = str(payload.get('actor') or '').strip()
    role = str(payload.get('role') or '').strip().upper()
    if not bug_id or not actor or role not in ('DV', 'RTL'):
        raise ValueError('Fix requires bug_id, explicit actor, and role (DV or RTL).')

    ws_path = ensure_workspace_store(case_id, source_store)
    db = relate.connect(str(ws_path))
    try:
        bug_rows = _q(db, 'MATCH (b:Bug {id: $id}) RETURN b.id AS id, b.status AS status', {'id': bug_id})
        if not bug_rows:
            raise ValueError(f'Bug {bug_id!r} not found in workspace store.')
        cur_status = str(bug_rows[0].get('status') or '')
        if cur_status not in ('confirmed', 'fixed_unverified', 'verified'):
            raise ValueError(f'Bug {bug_id!r} has status {cur_status!r}; confirm it with a Verdict before recording a Fix.')
        fx_cnt = int(_q(db, 'MATCH (fx:Fix) RETURN count(fx) AS c')[0]['c'])
        fix_id = f'FIX-{fx_cnt + 1}'
        while _q(db, 'MATCH (fx:Fix {id: $id}) RETURN fx.id AS id', {'id': fix_id}):
            fx_cnt += 1
            fix_id = f'FIX-{fx_cnt + 1}'

        run_cnt = int(_q(db, 'MATCH (r:Run) RETURN count(r) AS c')[0]['c'])
        run_id = f'RUN-{run_cnt + 1}'
        while _q(db, 'MATCH (r:Run {id: $id}) RETURN r.id AS id', {'id': run_id}):
            run_cnt += 1
            run_id = f'RUN-{run_cnt + 1}'

        created_at = _now_iso()
        rtl_sha = str(payload.get('rtl_sha') or '').strip()
        summary = str(payload.get('summary') or '').strip()[:1000]
        patch_diff = str(payload.get('patch_diff') or '')[:20000]
        total_obs = int(payload.get('total_obs') or 0)
        fail_obs = int(payload.get('fail_obs') or 0)
        pass_obs = int(payload.get('pass_obs') if payload.get('pass_obs') is not None else max(0, total_obs - fail_obs))
        passed = bool(server_verified) and bool(payload.get('passed')) and fail_obs == 0 and total_obs > 0
        next_status = 'verified' if passed else 'fixed_unverified'

        rev_id = f"rev-{case_id}-{(rtl_sha or 'patched')[:12]}"
        if not _q(db, 'MATCH (r:Revision {id: $id}) RETURN r.id AS id', {'id': rev_id}):
            _q(db, """
                CREATE (:Revision {
                    id: $id, case_id: $case_id, rtl_sha: $rtl_sha,
                    rtl_path: '', label: $label, created_at: $created_at
                })
            """, {'id': rev_id, 'case_id': case_id, 'rtl_sha': rtl_sha, 'label': f'Patched {case_id} ({fix_id})', 'created_at': created_at})

        _q(db, """
            MATCH (b:Bug {id: $bug_id}), (rev:Revision {id: $rev_id})
            CREATE (fx:Fix {
                id: $fix_id, summary: $summary, patch_diff: $patch_diff,
                rtl_sha: $rtl_sha, actor: $actor, role: $role, created_at: $created_at
            })-[:CLOSES]->(b)
            CREATE (run:Run {
                id: $run_id, kind: 'fix_reverify', test: 'full_suite',
                total_obs: $tot, fail_obs: $fail, pass_obs: $pass, passed: $passed,
                asm_sha256: '', rtl_sha: $rtl_sha,
                actor: $actor, role: $role, created_at: $created_at
            })-[:REVERIFIES]->(fx)
            CREATE (run)-[:ON_REVISION]->(rev)
            SET b.status = $next_status
        """, {
            'bug_id': bug_id, 'rev_id': rev_id, 'fix_id': fix_id, 'run_id': run_id,
            'summary': summary, 'patch_diff': patch_diff, 'rtl_sha': rtl_sha,
            'actor': actor, 'role': role, 'created_at': created_at,
            'tot': total_obs, 'fail': fail_obs, 'pass': pass_obs, 'passed': passed,
            'next_status': next_status,
        })

        return {
            'ok': True,
            'fix': {
                'id': fix_id, 'bug_id': bug_id, 'summary': summary, 'patch_diff': patch_diff,
                'rtl_sha': rtl_sha, 'actor': actor, 'role': role, 'created_at': created_at,
            },
            'run': {
                'id': run_id, 'kind': 'fix_reverify', 'total_obs': total_obs,
                'fail_obs': fail_obs, 'pass_obs': pass_obs, 'passed': passed,
                'rtl_sha': rtl_sha, 'revision_id': rev_id, 'fix_id': fix_id,
            },
            'bug_status': next_status,
        }
    finally:
        db.close()


def record_regression_run(case_id: str, source_store: Path, payload: dict) -> dict:
    """Record a (:Run)-[:ON_REVISION]->(:Revision) workflow node for DV regression runs."""
    relate = _require_relate()
    actor = str(payload.get('actor') or 'DV').strip()
    role = str(payload.get('role') or 'DV').strip()
    ws_path = ensure_workspace_store(case_id, source_store)
    db = relate.connect(str(ws_path))
    try:
        rev = _ensure_revision_in_db(db, case_id, source_store)
        run_cnt = int(_q(db, 'MATCH (r:Run) RETURN count(r) AS c')[0]['c'])
        run_id = str(payload.get('id') or f'RUN-{run_cnt + 1}').strip()
        while _q(db, 'MATCH (r:Run {id: $id}) RETURN r.id AS id', {'id': run_id}):
            run_cnt += 1
            run_id = f'RUN-{run_cnt + 1}'
        created_at = _now_iso()
        total_obs = int(payload.get('total_obs') or 0)
        fail_obs = int(payload.get('fail_obs') or 0)
        pass_obs = int(payload.get('pass_obs') if payload.get('pass_obs') is not None else max(0, total_obs - fail_obs))
        passed = bool(payload.get('passed')) and fail_obs == 0
        kind = str(payload.get('kind') or 'regression').strip()
        test = str(payload.get('test') or 'archived_suite').strip()

        _q(db, """
            MATCH (rev:Revision {id: $rev_id})
            CREATE (run:Run {
                id: $run_id, kind: $kind, test: $test,
                total_obs: $tot, fail_obs: $fail, pass_obs: $pass, passed: $passed,
                asm_sha256: $asm_sha, rtl_sha: $rtl_sha,
                actor: $actor, role: $role, created_at: $created_at
            })-[:ON_REVISION]->(rev)
        """, {
            'rev_id': rev['id'], 'run_id': run_id, 'kind': kind, 'test': test,
            'tot': total_obs, 'fail': fail_obs, 'pass': pass_obs, 'passed': passed,
            'asm_sha': str(payload.get('asm_sha256') or ''), 'rtl_sha': rev['rtl_sha'],
            'actor': actor, 'role': role, 'created_at': created_at,
        })
        return {
            'ok': True,
            'run': {
                'id': run_id, 'kind': kind, 'test': test, 'total_obs': total_obs,
                'fail_obs': fail_obs, 'pass_obs': pass_obs, 'passed': passed,
                'rtl_sha': rev['rtl_sha'], 'revision_id': rev['id'],
                'actor': actor, 'role': role, 'created_at': created_at,
            },
        }
    finally:
        db.close()


def seed_demo_bug(case_id: str, source_store: Path) -> dict:
    """Explicit single-judge helper: seed one realistic DV bug from Cluster A if none exist yet."""
    st = get_workflow_state(case_id, source_store)
    if st['bugs']:
        return {'ok': True, 'seeded': False, 'bug': st['bugs'][0]}
    clusters = st.get('dv_clusters') or []
    if not clusters:
        raise ValueError(f'No failing observations available to seed a demo bug in {case_id}.')
    c0 = clusters[0]
    dut = st['default_revision']
    return create_bug(case_id, source_store, {
        'title': f"Output mismatch on {', '.join(c0['pins'][:2])} ({c0['fail_count']} checks in {', '.join(c0['programs'][:2])})",
        'obs_ids': c0['obs_ids'],
        'cluster_id': c0['cluster_id'],
        'cluster_label': c0['label'],
        'question': f"Why does {c0['sample_out']} diverge starting at Edge {c0['first_edge']} during {', '.join(c0['programs'][:2])}?",
        'hypothesis': f"All {c0['fail_count']} mismatches in this cluster group to {c0['label']}.",
        'oracle': dut.get('oracle') or '',
        'sample_phase': dut.get('sample_phase') or '',
        'replay_command': c0.get('replay_command') or dut.get('replay_command') or '',
        'actor': 'dv_demo',
        'role': 'DV',
    })
