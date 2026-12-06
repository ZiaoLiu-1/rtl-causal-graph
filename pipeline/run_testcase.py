"""Simulate a custom RV32I testcase against Golden vs DUT PicoRV32, dynamically slice every check,
and emit a compact Relate graph delta that appends live into the browser WASM store (or a .rl file).

Usage (standalone CLI for Codex / terminal workflows):
  python3 pipeline/run_testcase.py --case picorv32-m06 --name t_bne_probe --asm-file probe.s
"""
import argparse
import bisect
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

PIPELINE_DIR = Path(__file__).resolve().parent
ROOT = PIPELINE_DIR.parent
if str(PIPELINE_DIR) not in sys.path:
    sys.path.insert(0, str(PIPELINE_DIR))

from rv32_asm import assemble, to_hex_lines  # noqa: E402
from slicer import Slicer  # noqa: E402
from tracer import Design  # noqa: E402


def hexv(v, width):
    if isinstance(v, int):
        return '0x' + format(v, 'x').rjust((width + 3) // 4, '0')
    s = str(v).lower()
    if not s or any(c not in '01xz' for c in s):
        return str(v)
    s = s.rjust(((len(s) + 3) // 4) * 4, s[0] if s[0] in 'xz' else '0')
    digits = []
    for i in range(0, len(s), 4):
        nib = s[i:i + 4]
        if all(c in '01' for c in nib):
            digits.append(format(int(nib, 2), 'x'))
        elif nib in ('xxxx', 'zzzz'):
            digits.append(nib[0])
        else:
            digits.append('X')
    return '0x' + ''.join(digits)


def _resolve_case_paths(case_id: str):
    """Map case_id like 'picorv32-m06' or 'm06' to (config_path, golden_rtl, dut_rtl, tb_path)."""
    short = case_id.split('-', 1)[1] if case_id.startswith('picorv32-') else case_id
    cfg = ROOT / 'configs' / 'picorv32.json'
    golden_rtl = ROOT / 'examples' / 'picorv32' / 'src' / 'picorv32.v'
    dut_rtl = ROOT / 'examples' / 'picorv32' / 'cases' / short / 'project.v'
    tb = ROOT / 'examples' / 'picorv32' / 'tb' / 'picorv32_tb.v'
    if not dut_rtl.exists():
        raise ValueError(f'Live PicoRV32 simulation is only available for bundled cases (m06, m22, m01); missing {dut_rtl}')
    if not golden_rtl.exists() or not tb.exists():
        raise ValueError(f'Missing PicoRV32 golden RTL or testbench under {ROOT / "examples" / "picorv32"}')
    return cfg, golden_rtl, dut_rtl, tb, short


def _compile_vvp_cached(tb_path: Path, rtl_path: Path) -> Path:
    cache_dir = Path(tempfile.gettempdir()) / 'rtl-causal-graph-vvp-cache'
    cache_dir.mkdir(parents=True, exist_ok=True)
    sig = f'{tb_path.resolve()}:{tb_path.stat().st_mtime_ns}:{rtl_path.resolve()}:{rtl_path.stat().st_mtime_ns}'
    key = hashlib.sha256(sig.encode()).hexdigest()[:16]
    vvp_out = cache_dir / f'{key}.vvp'
    if vvp_out.exists():
        return vvp_out
    tmp_out = cache_dir / f'{key}.{os.getpid()}.tmp.vvp'
    res = subprocess.run(['iverilog', '-o', str(tmp_out), str(tb_path), str(rtl_path)],
                         capture_output=True, text=True)
    if res.returncode != 0:
        tmp_out.unlink(missing_ok=True)
        raise RuntimeError(f'iverilog failed: {(res.stderr or res.stdout)[:500]}')
    tmp_out.replace(vvp_out)
    return vvp_out


def _simulate_side(label: str, tb_path: Path, rtl_path: Path, prog_hex: Path, work_dir: Path, cycles: int, write_pre_il: bool):
    side_dir = work_dir / label
    side_dir.mkdir(parents=True, exist_ok=True)
    vvp_bin = _compile_vvp_cached(tb_path, rtl_path)
    fst_path = side_dir / 'pins.fst'
    # The testbench stores filenames in 128-byte registers. Both files are local to this run.
    program_arg = os.path.relpath(prog_hex, side_dir)
    sim = subprocess.run(
        ['vvp', str(vvp_bin), f'+PROG={program_arg}', f'+FST={fst_path.name}', f'+CYCLES={cycles}', '-fst'],
        cwd=str(side_dir), capture_output=True, text=True, timeout=30,
    )
    if sim.returncode != 0 or not fst_path.exists():
        raise RuntimeError(f'vvp ({label}) failed: {(sim.stderr or sim.stdout)[:500]}')

    ys_lines = [
        f'read_verilog "{rtl_path}"',
        'hierarchy -top picorv32',
    ]
    if write_pre_il:
        ys_lines.append('write_rtlil pre.il')
    ys_lines.extend([
        'proc -noopt',
        'opt_clean',
        'write_json word.json',
        'sim -r pins.fst -scope testbench.uut -a -vcd full.vcd -q',
    ])
    ys_file = side_dir / 'run.ys'
    ys_file.write_text('\n'.join(ys_lines) + '\n')
    yos = subprocess.run(['yosys', '-q', '-s', str(ys_file)], cwd=str(side_dir), capture_output=True, text=True, timeout=60)
    if yos.returncode != 0 or not (side_dir / 'full.vcd').exists():
        raise RuntimeError(f'yosys replay ({label}) failed: {(yos.stderr or yos.stdout)[:500]}')
    return side_dir


def _collect_observations(Dm: Design, Dg: Design, config: dict):
    obs = []
    valid_when = config.get('valid_when', {})
    n_edges = min(len(Dm.edges), len(Dg.edges))
    for o in config['outputs']:
        mb, gbits = Dm.m['netnames'][o]['bits'], Dg.m['netnames'][o]['bits']
        live = [i for i, b in enumerate(mb) if not isinstance(b, str)]
        gate = valid_when.get(o)
        gate_bits = Dg.m['netnames'][gate]['bits'] if gate else None
        prev_v, prev_f = None, None
        for k in range(1, n_edges):
            t = Dm.edges[k] - 1
            if gate_bits is not None and Dg.word(gate_bits, t) != 1:
                continue
            v = tuple(Dm.bit(b, t) for b in mb)
            g = tuple(Dg.bit(b, t) for b in gbits)
            wrong = [i for i in range(len(mb)) if v[i] != g[i]]
            f = bool(wrong)
            if v != prev_v or f != prev_f:
                obs.append(dict(out=o, k=k, t=t, fail=f, bits=[mb[i] for i in (wrong if f else live)]))
            prev_v, prev_f = v, f
    return obs


def run_pico_testcase(
    case_id: str,
    name: str,
    description: str,
    asm_text: str,
    next_obs_n: int = 0,
    next_event_n: int = 0,
    hops: int = 2,
    cycles: int = 110,
) -> dict:
    """Assemble, simulate Golden vs DUT, slice mismatches, and build a Relate graph delta."""
    t_start = time.time()
    clean_name = re.sub(r'[^A-Za-z0-9_]', '_', name.strip()) or 't_custom'
    cfg_path, golden_rtl, dut_rtl, tb_path, short_case = _resolve_case_paths(case_id)
    config = json.loads(cfg_path.read_text())

    words = assemble(asm_text)
    hex_body = to_hex_lines(words)

    work_dir = Path(tempfile.mkdtemp(prefix=f'rtl-tc-{clean_name}-'))
    try:
        prog_hex = work_dir / 'program.hex'
        prog_hex.write_text(hex_body)

        with ThreadPoolExecutor(max_workers=2) as pool:
            f_gold = pool.submit(_simulate_side, 'golden', tb_path, golden_rtl, prog_hex, work_dir, cycles, False)
            f_dut = pool.submit(_simulate_side, 'dut', tb_path, dut_rtl, prog_hex, work_dir, cycles, True)
            gold_dir = f_gold.result()
            dut_dir = f_dut.result()

        rtl = dut_rtl.read_text()
        src = rtl.split('\n')
        defines = tuple(config.get('defines', []) + config.get('case_defines', {}).get(short_case, []))
        outputs = list(config['outputs'])
        watch = list(config.get('watch', []))
        short_w = config.get('watch_short', {})

        Dm = Design(str(dut_dir), clock=config['clock'], top=config['top'])
        Dg = Design(str(gold_dir), clock=config['clock'], top=config['top'])
        S = Slicer(Dm, rtl, str(dut_dir / 'pre.il'), defines, hops=hops, cap=config['cap'], compress=config['compress'])
        E = Dm.edges

        def tns(e1):
            return E[e1 - 1] / 1000.0 if 1 <= e1 <= len(E) else None

        starts = []
        rs = config.get('run_start')
        if rs and rs['signal'] in Dg.m['netnames']:
            bits = Dg.m['netnames'][rs['signal']]['bits']
            starts = [k + 1 for k in range(len(E) - 1)
                      if Dg.word(bits, E[k] - 1) == 0 and Dg.word(bits, E[k + 1] - 1) == 1]

        def rel(e1):
            i = bisect.bisect_right(starts, e1) - 1
            return (e1 - starts[i], f'run{i + 1}') if i >= 0 else (None, 'setup')

        obs = _collect_observations(Dm, Dg, config)
        nxt = {}
        for o in obs:
            nxt.setdefault(o['out'], []).append(o['k'])
        has_fail = any(o['fail'] for o in obs)

        obs_rows = []
        ev_rows = []
        root_rows = []
        caused_rows = []
        at_rows = []
        touch_rows = []
        pass_line_counts: dict[int, int] = {}

        cur_obs_n = next_obs_n
        cur_ev_n = next_event_n
        fail_count = 0
        pass_count = 0
        first_fail = None

        for o in obs:
            if not o['bits']:
                continue
            k, out = o['k'], o['out']
            oid = f'{clean_name}:{out}:{k}'
            mb, gb = Dm.m['netnames'][out]['bits'], Dg.m['netnames'][out]['bits']
            a, x = Dm.word(mb, o['t']), Dg.word(gb, o['t'])
            ks = nxt[out]
            j = ks.index(k)
            end = (ks[j + 1] - 1) if j + 1 < len(ks) else len(E) - 1
            r, sub = rel(k)
            obs_n = cur_obs_n
            cur_obs_n += 1

            exp_h = hexv(x, len(mb))
            act_h = hexv(a, len(mb))
            diff_h = hexv((a ^ x) if isinstance(a, int) and isinstance(x, int) else 'x', len(mb))
            obs_rows.append([obs_n, oid, clean_name, sub, out, diff_h, k, end, r, tns(k), exp_h, act_h, bool(o['fail'])])

            L = S.slice(o['bits'], o['t'], record=True, signal=out)
            G = S.G

            def edge_of(n):
                if n['kind'] in ('assign', 'hold', 'mem'):
                    return n['k'] + 1
                if n['kind'] == 'root':
                    return k
                return bisect.bisect_right(E, n['t']) + (0 if n.get('root') else 1)

            best = {}
            for key, n in G['nodes'].items():
                for ln, role in n['lines']:
                    e1 = edge_of(n)
                    hop = hops - n.get('hops', hops)
                    cand = (e1, -hop)
                    if ln not in best or cand > best[ln][0]:
                        best[ln] = (cand, key, role)

            if not o['fail']:
                pass_count += 1
                for ln in best:
                    pass_line_counts[ln] = pass_line_counts.get(ln, 0) + 1
                continue

            fail_count += 1
            if first_fail is None or k < first_fail['edge']:
                first_fail = dict(obs=obs_n, id=oid, out=out, edge=k, actual=act_h, expected=exp_h)

            for ln, ((e1, nh), key, role) in best.items():
                n = G['nodes'][key]
                sig = post = None
                if n['kind'] == 'assign':
                    regbits = Dm.m['netnames'].get(n['reg'], {}).get('bits')
                    sig = n['reg']
                    if regbits:
                        tp = E[n['k'] + 1] - 1 if n['k'] + 1 < len(E) else E[n['k']] + 1
                        post = hexv(Dm.word(regbits, tp), len(regbits))
                elif n['kind'] == 'mem':
                    c = Dm.cells[n['cell']]
                    sig = f"{c['parameters'].get('MEMID', 'mem').lstrip(chr(92))}[{n['addr']}]"
                    post = hexv(Dm.word(c['connections']['DATA'], n['t']), len(c['connections']['DATA']))
                elif n['kind'] == 'comb':
                    c = Dm.cells[n['cell']]
                    if role in ('decision', 'label') and n.get('switch') is not None:
                        sw = n['switch']
                        if sw.is_if:
                            c1 = next(x_ for x_ in sw.cases if not x_.is_default)
                            if c1.src and c1.src[0] == c1.src[2]:
                                sig = src[c1.src[0] - 1][c1.src[1] - 1:c1.src[3] - 1].strip()
                            else:
                                sig = sw.sig.lstrip('\\')
                            taken = S.case_at(sw, n['t'])
                            post = 'true' if taken is not None and taken is not False and not taken.is_default else 'false'
                        else:
                            sig = re.sub(r'\\(\S+) \[', r'\1[', sw.sig).lstrip('\\')
                            bits = S.sig_bits(sw.sig)
                            post = hexv(Dm.word(bits, n['t']), len(bits)) if bits else None
                    else:
                        outs = [p for p, d in c.get('port_directions', {}).items() if d == 'output']
                        ob_ = c['connections'][outs[0]] if outs else []
                        sig = Dm.label(ob_)
                        post = hexv(Dm.word(ob_, n['t']), len(ob_)) if ob_ else None
                touch_rows.append([obs_n, ln, e1, -nh, role, sig, post])

            # Contract combinational nodes into register/memory causal events (identical to build_graph.py)
            nodes = G['nodes']
            adj = {}
            for u, v, dep in G['edges']:
                adj.setdefault(u, []).append((v, dep))

            def is_ev(key):
                return key == 0 or nodes[key]['kind'] in ('assign', 'hold', 'mem')

            def first_line(key, roles):
                return next((ln for ln, rl in nodes[key]['lines'] if rl in roles), None)

            contracted = {}
            for ev in [key for key in nodes if is_ev(key)]:
                dist = {ev: (0, None)}
                dq = [ev]
                reached = {}
                while dq:
                    u = dq.pop(0)
                    du, vl = dist[u]
                    for v, dep in adj.get(u, ()):
                        w = 1 if dep == 'control' else 0
                        nvl = vl if (vl is not None or dep != 'control') else first_line(u, ('decision', 'select', 'read', 'index'))
                        cand = (du + w, nvl)
                        if is_ev(v):
                            if v != ev and (v not in reached or cand[0] < reached[v][0]):
                                reached[v] = cand
                            continue
                        if v not in dist or cand[0] < dist[v][0]:
                            dist[v] = cand
                            (dq.insert(0, v) if w == 0 else dq.append(v))
                contracted[ev] = reached

            def canon(key):
                return key if key == 0 else (nodes[key]['kind'], nodes[key]['cell'], nodes[key]['k'])

            rep_of, merged = {}, {}
            for u, reached in contracted.items():
                cu = canon(u)
                rep_of.setdefault(cu, u)
                for v, (hop, vl) in reached.items():
                    cv = canon(v)
                    rep_of.setdefault(cv, v)
                    if cu == cv:
                        continue
                    cur = merged.setdefault(cu, {})
                    if cv not in cur or hop < cur[cv][0]:
                        cur[cv] = (hop, vl)

            def write_line(key):
                l_ = first_line(key, ('assign', 'mem_write'))
                if l_:
                    return l_
                seen, dq = {key}, [key]
                while dq:
                    u = dq.pop(0)
                    for v, dep in adj.get(u, ()):
                        if dep != 'data' or v in seen or is_ev(v):
                            continue
                        seen.add(v)
                        l2 = first_line(v, ('assign', 'expr', 'mem_write'))
                        if l2:
                            return l2
                        dq.append(v)
                return None

            ev_lines = {}
            for key in nodes:
                if is_ev(key) and key != 0:
                    l_ = write_line(key)
                    if l_:
                        ev_lines.setdefault(canon(key), l_)

            contracted = merged
            nodes = dict(nodes)
            nodes.update({cu: nodes[rv] for cu, rv in rep_of.items() if cu != 0})

            step, parent = {0: 0}, {}
            frontier = [0]
            while frontier:
                nxt_f = []
                for u in frontier:
                    for v, (hop, vl) in sorted(contracted.get(u, {}).items(),
                                               key=lambda kv: (kv[1][0], -nodes[kv[0]].get('k', 0))):
                        if v not in step:
                            step[v] = step[u] + 1
                            parent[v] = (u, hop, vl)
                            nxt_f.append(v)
                frontier = nxt_f

            fold = None
            kids0 = [v for v, (pu, _, _) in parent.items() if pu == 0]
            if len(kids0) == 1:
                c0 = kids0[0]
                n0 = nodes[c0]
                if n0['kind'] == 'assign' and n0.get('reg') == out and n0['k'] + 1 == k and parent[c0][1] == 0:
                    fold = c0
                    for v, (pu, hop, vl) in list(parent.items()):
                        if pu == fold:
                            parent[v] = (0, hop, vl)
                    del parent[fold], step[fold]
                    for v in step:
                        if v != 0:
                            step[v] -= 1

            ev_num_of = {}
            for key in step:
                ev_num_of[key] = cur_ev_n
                cur_ev_n += 1

            at_out = next((i + 1 for i, line in enumerate(src)
                           if re.match(r'\s*assign\s+' + re.escape(out) + r'\b', line)), None)

            for key in step:
                n = nodes[key]
                en = ev_num_of[key]
                if key == 0:
                    pre_pin = hexv(Dm.word(mb, E[k - 1] - 1), len(mb)) if k >= 1 else None
                    ev_rows.append([en, obs_n, 'pin_mismatch', out, k, tns(k), r, act_h, pre_pin, exp_h, 0, diff_h, exp_h, 'different'])
                    root_rows.append([obs_n, en])
                    root_line = at_out or (ev_lines.get(fold) if fold is not None else None)
                    if root_line:
                        at_rows.append([en, root_line])
                    continue
                e1 = n['k'] + 1
                pre = None
                if n['kind'] == 'mem':
                    c = Dm.cells[n['cell']]
                    sig = f"{c['parameters'].get('MEMID', 'mem').lstrip(chr(92))}[{n['addr']}]"
                    val = hexv(Dm.word(c['connections']['DATA'], n['t']), len(c['connections']['DATA']))
                else:
                    regbits = Dm.m['netnames'].get(n['reg'], {}).get('bits') or []
                    sig = n['reg']
                    tp = E[n['k'] + 1] - 1 if n['k'] + 1 < len(E) else E[n['k']] + 1
                    val = hexv(Dm.word(regbits, tp), len(regbits)) if regbits else None
                    pre = hexv(Dm.word(regbits, E[n['k']] - 1), len(regbits)) if regbits else None
                ref_val = None
                if n['kind'] != 'mem':
                    g_regbits = Dg.m['netnames'].get(sig, {}).get('bits') if Dg else None
                    regbits_len = len(Dm.m['netnames'].get(sig, {}).get('bits') or [])
                    if g_regbits and len(g_regbits) == regbits_len and n['k'] < len(Dg.edges):
                        gtp = Dg.edges[n['k'] + 1] - 1 if n['k'] + 1 < len(Dg.edges) else Dg.edges[n['k']] + 1
                        ref_val = hexv(Dg.word(g_regbits, gtp), len(g_regbits))
                delta_kind = 'no_ref' if ref_val is None else ('unknown' if (val is None or any(ch in str(val).lower().removeprefix('0x') for ch in 'xz') or any(ch in str(ref_val).lower().removeprefix('0x') for ch in 'xz')) else ('same' if str(val).lower() == str(ref_val).lower() else 'different'))
                kind_str = {'assign': 'assign', 'hold': 'hold', 'mem': 'mem_write'}[n['kind']]
                ev_rows.append([en, obs_n, kind_str, sig, e1, tns(e1), rel(e1)[0], val, pre, None, step[key], None, ref_val, delta_kind])
                pu, hop, vl = parent[key]
                caused_rows.append([ev_num_of[pu], en, hop, 'data' if hop == 0 else 'control', vl, True, f'{oid}:{ev_num_of[pu]}->{en}:{hop}:{vl or 0}'])
                ln = ev_lines.get(key)
                if ln:
                    at_rows.append([en, ln])

        watch_keys = [short_w.get(w, w) for w in watch]
        wcols = ['test', 'edge', 'rel_edge', 'time_ns'] + [f'{p}_{w}' for w in watch_keys for p in ('pre', 'post')] + \
                [x for o in outputs for x in (o, f'exp_{o}')]
        wave_rows = []
        if has_fail:
            for e1 in range(1, min(len(E), len(Dg.edges))):
                pre_t, post_t = E[e1 - 1] - 1, E[e1] - 1
                w = dict(test=clean_name, edge=e1, rel_edge=rel(e1)[0], time_ns=tns(e1))
                for nm in watch:
                    if nm in Dm.m['netnames']:
                        bits = Dm.m['netnames'][nm]['bits']
                        s_ = short_w.get(nm, nm)
                        w[f'pre_{s_}'] = hexv(Dm.word(bits, pre_t), len(bits))
                        w[f'post_{s_}'] = hexv(Dm.word(bits, post_t), len(bits))
                for o_ in outputs:
                    mb, gb = Dm.m['netnames'][o_]['bits'], Dg.m['netnames'][o_]['bits']
                    w[o_] = hexv(Dm.word(mb, post_t), len(mb))
                    w[f'exp_{o_}'] = hexv(Dg.word(gb, post_t), len(gb))
                wave_rows.append([w.get(col) for col in wcols])

        norm_asm = '\n'.join(ln.strip() for ln in asm_text.strip().splitlines() if ln.strip())
        asm_sha256 = hashlib.sha256(norm_asm.encode('utf-8')).hexdigest()
        hex_sha256 = hashlib.sha256(hex_body.encode('utf-8')).hexdigest()
        run_digest = hashlib.sha256(f'{case_id}|{clean_name}|{hex_sha256}'.encode('utf-8')).hexdigest()
        run_id = f'probe-{run_digest[:12]}'
        valid_when = config.get('valid_when') if isinstance(config.get('valid_when'), dict) else {}
        gated_outputs = list(valid_when.keys()) if valid_when else list(config.get('valid_gated') or [])
        gate_signals = list(dict.fromkeys(str(v) for v in valid_when.values() if v))
        valid_signal = (', '.join(gate_signals) if gate_signals else (config.get('valid_signal') or 'mem_valid'))
        qualifiers = {
            'internal_bit_masks': 'unavailable',
            'parent_edges': 'primary_only',
            'testbench': 'examples/picorv32/tb/picorv32_tb.v',
            'oracle': 'Unmodified PicoRV32 golden RTL (differential comparison)',
            'sample_phase': 'pre-posedge (1 ps before next rising clock edge)',
            'valid_when': valid_when,
            'gated_outputs': gated_outputs,
            'valid_gated': gated_outputs,
            'valid_signal': valid_signal,
        }

        delta = {
            'test': clean_name,
            'run_id': run_id,
            'run_digest': run_digest,
            'asm_sha256': asm_sha256,
            'hex_sha256': hex_sha256,
            'case_id': case_id,
            'description': description,
            'base_next_obs_n': next_obs_n,
            'base_next_event_n': next_event_n,
            'qualifiers': qualifiers,
            'obs': obs_rows,
            'events': ev_rows,
            'root': root_rows,
            'caused': caused_rows,
            'at': at_rows,
            'touch': touch_rows,
            'passing_line_increments': [[ln, cnt] for ln, cnt in sorted(pass_line_counts.items())],
            'wave': {'cols': wcols, 'rows': wave_rows},
            'fail_count': fail_count,
            'pass_count': pass_count,
        }

        # Extract unique source lines hit on causal events for fast summary reporting
        hit_lines = sorted({ln for _, ln in at_rows})
        elapsed_s = round(time.time() - t_start, 2)
        summary = {
            'total_obs': fail_count + pass_count,
            'fail_obs': fail_count,
            'pass_obs': pass_count,
            'passed': fail_count == 0,
            'first_fail': first_fail,
            'elapsed_s': elapsed_s,
            'instructions': len(words),
            'run_id': run_id,
            'run_digest': run_digest,
        }
        return {
            'ok': True,
            'case_id': case_id,
            'run_id': run_id,
            'run_digest': run_digest,
            'asm_sha256': asm_sha256,
            'hex_sha256': hex_sha256,
            'test': clean_name,
            'description': description,
            'asm': asm_text,
            'instructions': len(words),
            'passed': fail_count == 0,
            'total_obs': fail_count + pass_count,
            'fail_obs': fail_count,
            'pass_obs': pass_count,
            'first_fail': first_fail,
            'causal_lines': hit_lines,
            'elapsed_s': elapsed_s,
            'qualifiers': qualifiers,
            'summary': summary,
            'delta': delta,
        }
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser(description='Assemble, simulate, and slice one PicoRV32 testcase.')
    ap.add_argument('--case', default='picorv32-m06', help='case id (picorv32-m06, picorv32-m22, picorv32-m01)')
    ap.add_argument('--name', default='t_cli_probe', help='testcase name')
    ap.add_argument('--desc', default='CLI generated testcase', help='description')
    ap.add_argument('--asm-file', type=Path, required=True, help='RV32I assembly file')
    ap.add_argument('--cycles', type=int, default=110)
    ap.add_argument('--json', action='store_true', help='print full JSON result including graph delta')
    a = ap.parse_args()
    res = run_pico_testcase(a.case, a.name, a.desc, a.asm_file.read_text(), cycles=a.cycles)
    if a.json:
        print(json.dumps(res, indent=2))
    else:
        status = 'PASS' if res['passed'] else f"FAIL ({res['fail_obs']}/{res['total_obs']} checks)"
        print(f"{res['test']} vs {a.case}: {status} in {res['elapsed_s']}s ({res['instructions']} RV32I instructions)")
        if res['first_fail']:
            ff = res['first_fail']
            print(f"  First mismatch: {ff['out']} @ Edge {ff['edge']} got {ff['actual']} (expected {ff['expected']})")
            print(f"  Causal events: {len(res['delta']['events'])}, source lines on trail: {res['causal_lines'][:15]}")


if __name__ == '__main__':
    main()
