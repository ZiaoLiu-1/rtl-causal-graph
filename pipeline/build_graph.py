"""Build one Relate store (.rl) for a simulation run with failing checks.

Every output value the testbench checks is an observation (pass = matches the reference run, fail = differs).
Each observation is sliced back through the design: a dynamic slice over the Yosys word-level netlist and the
recorded waveform. Failing observations also get their causal events (register and memory writes) linked by
CAUSED_BY, so a cause path is a graph path from the wrong pin back to a source line.

Graph written to the store:
  (:CaseMeta)                      design, tests, outputs, counts, and the planted change when there is one;
                                   warnings (the build's warning lines) and folded_constants (named nets that
                                   are constants differing from the reference run)
  (:Line {no, text})               the source, one node per line
  (:Obs {n, id, test, out, ...})   one checked output value; for a failing one, weak_causes (cause events whose
                                   value has no reference or is unknown) and capped (the slice hit the step cap)
  (:Event {n, id, signal, edge, value, pre_value, budget, ...})   one register or memory write on a failure's cause
                                   tree; budget = control hops that were still followed from it (0: its
                                   conditions were not traced)
  (:WaveSample {test, edge, ...})  watched registers and outputs at every edge of a test that failed
  (Obs)-[:ROOT_EVENT]->(Event)     the wrong pin value
  (Event)-[:CAUSED_BY {hop, via_kind, via_line}]->(Event)
  (Event)-[:AT]->(Line)            the statement that made the write
  (:CombWrite {id, obs, signal, edge, value, ref_value, delta, inputs, diff_inputs, ...})   a value of an
                                   `always @*` variable read by a divergent write, kept when it is not the
                                   same as in the reference run (see pipeline/comb_writes.py)
  Event.changed_guards / CombWrite.changed_guards: if / case / ?: lines on the way to the write or statement
                                   that took another branch than in the reference run while every signal they
                                   read matched it (needs the reference run's pre.il; comb_writes.py)
  Event.diff_inputs: for a divergent write, how many registers and top-level inputs on its data paths (through
                                   combinational logic) differ from the reference run at its sample
  (Event)-[:READS_COMB {via_kind}]->(CombWrite), (CombWrite)-[:READS_COMB {via_kind}]->(CombWrite)
  (CombWrite)-[:COMB_AT]->(Line)   the combinational statement that executed (not AT: queries that
                                   count every AT relationship keep their result)
  (Obs)-[:TOUCHES {first_edge, hop, role, sig, post_val}]->(Line)   lines in the observation's slice

Observation and event numbers (n) are stored in the file, so the web page and the agent use the same ids.

Usage:
  python pipeline/build_graph.py --config configs/picorv32.json --golden examples/picorv32/golden \\
      --cases examples/picorv32/cases --case m22 --out stores/picorv32-m22.rl
"""
import argparse
import bisect
import json
import math
import os
import re
import sys
import time
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tracer import Design  # noqa: E402
from event_contraction import contract_events  # noqa: E402
from comb_writes import CombWrites, key_of as comb_key  # noqa: E402
from slicer import Slicer, UNSUPPORTED_SEQ  # noqa: E402
from rtlil import parse_src  # noqa: E402
from case_metadata import wave_names  # noqa: E402
import spectrum as engine  # noqa: E402

ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
ap.add_argument('--config', required=True, type=Path, help='design config (top, clock, tests, outputs, watch)')
ap.add_argument('--golden', required=True, type=Path, help='folder with one reference run per test')
ap.add_argument('--cases', required=True, type=Path, help='folder with mutants.json and one folder per case')
ap.add_argument('--case', required=True, help='case id, e.g. m22')
ap.add_argument('--out', required=True, type=Path, help='output store, e.g. stores/picorv32-m22.rl')
ap.add_argument('--name', default=None, help='display name for the case')
ap.add_argument('--hops', type=int, default=2, help='control-dependence hops followed past each write')
ap.add_argument('--tests', default='', help='comma-separated subset of tests, for quick runs')
args = ap.parse_args()

config = json.loads(args.config.read_text())
engine.configure(args.golden.resolve(), args.cases.resolve(), config)
tests = [t for t in engine.TESTS if not args.tests or t in args.tests.split(',')]
outputs = list(config['outputs'])
watch = list(config.get('watch', []))
short = config.get('watch_short', {})
# the page and agent accept only plain identifiers as wave columns: `core.v0_reg` is stored as `core_v0_reg`
wave_name = dict(zip(watch, wave_names([short.get(w, w) for w in watch])))
defines = tuple(config['defines'] + config['case_defines'].get(args.case, []))
case_dir = args.cases / args.case
rtl = (case_dir / 'project.v').read_text()
src = rtl.split('\n')


def sanitize(lines, defines):
    """One version of the source: inactive `ifdef branches, and the directives themselves, become blank lines."""
    out, stack = [], []  # stack of (active, taken_any)
    for ln in lines:
        st = ln.strip()
        m = re.match(r'`(ifdef|ifndef|elsif|else|endif)\b\s*(\w*)', st)
        if m:
            kw, name = m.groups()
            if kw in ('ifdef', 'ifndef'):
                on = (name in defines) == (kw == 'ifdef')
                parent = all(a for a, _ in stack)
                stack.append((parent and on, on))
            elif kw == 'elsif':
                _, taken = stack.pop()
                parent = all(x for x, _ in stack)
                on = not taken and name in defines
                stack.append((parent and on, taken or on))
            elif kw == 'else':
                _, taken = stack.pop()
                parent = all(x for x, _ in stack)
                stack.append((parent and not taken, True))
            else:
                stack.pop()
            out.append('')
            continue
        if stack and not all(a for a, _ in stack):
            out.append('')
            continue
        out.append(ln.rstrip())
    return out


clean = sanitize(src, defines)
meta = engine.meta.get(args.case, {})
bug = ([meta['line']] + ([meta['line2']] if 'line2' in meta else [])) if meta else []


def hexv(v, width):
    """0x-prefixed hex; a value with unknown bits keeps one digit per nibble: x or z when the whole nibble is,
    X when it is mixed."""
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



def bits_mask(indices, width):
    if not indices or width <= 0:
        return None
    m = 0
    for idx in indices:
        if isinstance(idx, int) and 0 <= idx < width:
            m |= (1 << idx)
    return hexv(m, width) if m else None


def classify_delta(val, ref_val):
    if ref_val is None:
        return 'no_ref'
    if val is None:
        return 'unknown'
    sv = str(val).lower().removeprefix('0x')
    sr = str(ref_val).lower().removeprefix('0x')
    if any(c in sv for c in 'xz') or any(c in sr for c in 'xz'):
        return 'unknown'
    return 'same' if sv == sr else 'different'


def run_starts(Dg, E):
    """1-based edges at which a run starts inside a test (config run_start: a signal rising, e.g. resetn)."""
    rs = config.get('run_start')
    if not rs or rs['signal'] not in Dg.m['netnames']:
        return []
    bits = Dg.m['netnames'][rs['signal']]['bits']
    return [k + 1 for k in range(len(E) - 1)
            if Dg.word(bits, E[k] - 1) == 0 and Dg.word(bits, E[k + 1] - 1) == 1]


t_start = time.time()
line_rows, obs_rows, touch_rows, ev_rows, cause_rows, root_rows, at_rows, wave_rows = [], [], [], [], [], [], [], []
comb_rows, comb_read_rows, comb_at_rows = [], [], []
unsupported = {}          # cell type -> {cell name: source line} for sequential cells the slicer cannot follow
truncated_slices = 0
folded = {}               # named constant nets that differ from the reference run -> declaration line
pass_rows = []
ef, ep, F, P = {}, {}, 0, 0
default_info = {}
first_slicer = None

for test in tests:
    t_test = time.time()
    Dm = Design(f'{case_dir}/{test}', clock=config['clock'], top=config['top'])
    Dg = engine.golden(test)
    S = Slicer(Dm, rtl, f'{case_dir}/{test}/pre.il', defines, hops=args.hops, cap=config['cap'],
               compress=config['compress'])
    first_slicer = first_slicer or S
    CW = CombWrites(S, Dm, Dg)
    gold_il, gold_v = args.golden.resolve() / test / 'pre.il', args.golden.resolve() / 'project.v'
    E = Dm.edges

    def tns(e1):  # 1-based edge -> ns
        return E[e1 - 1] / 1000.0 if 1 <= e1 <= len(E) else None

    starts = run_starts(Dg, E)

    def rel(e1):
        i = bisect.bisect_right(starts, e1) - 1
        return (e1 - starts[i], f'run{i + 1}') if i >= 0 else (None, 'setup')

    obs = engine.observations(Dm, Dg)
    nxt = {}
    for o in obs:
        nxt.setdefault(o['out'], []).append(o['k'])
    has_fail = any(o['fail'] for o in obs)
    for nm, net in Dm.m['netnames'].items():
        # a named net that Yosys reduced to constant bits, with other constant bits in the reference run: a change
        # to a parameter-only expression, folded away, so no event or statement in the graph carries it
        gnet = Dg.m['netnames'].get(nm) if Dg else None
        bits = net.get('bits', [])
        if (nm.startswith('$') or gnet is None or not bits or not all(isinstance(b, str) for b in bits)
                or not all(isinstance(b, str) for b in gnet['bits']) or bits == gnet['bits']):
            continue
        rg = parse_src(net.get('attributes', {}).get('src', ''))
        folded[nm] = rg[0] if rg else None
    if has_fail and gold_il.is_file() and gold_v.is_file():
        # the reference run's RTLIL, to compare decisions (if / case / ?:) with the run (comb_writes.py)
        CW.set_golden(Slicer(Dg, gold_v.read_text(), str(gold_il), defines, hops=args.hops, cap=config['cap'],
                             compress=config['compress']))
    for o in obs:
        if not o['bits']:
            continue
        k, out = o['k'], o['out']
        oid = f'{test}:{out}:{k}'
        mb, gb = Dm.m['netnames'][out]['bits'], Dg.m['netnames'][out]['bits']
        a, x = Dm.word(mb, o['t']), Dg.word(gb, o['t'])
        ks = nxt[out]
        j = ks.index(k)
        end = (ks[j + 1] - 1) if j + 1 < len(ks) else len(E) - 1
        r, sub = rel(k)
        obs_rows.append(dict(id=oid, test=test, subcase=sub, out=out, start_edge=k, end_edge=end, rel_edge=r,
                             time_ns=tns(k), expected=hexv(x, len(mb)), actual=hexv(a, len(mb)), fail=o['fail'],
                             diff_mask=hexv((a ^ x) if isinstance(a, int) and isinstance(x, int) else 'x', len(mb))))
        L = S.slice(o['bits'], o['t'], record=True, signal=out)
        G = S.G
        truncated_slices += S.truncated
        obs_rows[-1]['capped'] = bool(S.truncated) if o['fail'] else None
        if o['fail']:
            F += 1
        else:
            P += 1
        for ln in L:
            tgt = ef if o['fail'] else ep
            tgt[ln] = tgt.get(ln, 0) + 1

        # ---- TOUCHES: per line, the latest edge it acted at, fewest hops there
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
                hop = args.hops - n.get('hops', args.hops)
                cand = (e1, -hop)
                if ln not in best or cand > best[ln][0]:
                    best[ln] = (cand, key, role)
        if not o['fail']:  # passing checks only feed the line counts: a bare TOUCHES edge per line
            pass_rows.extend(dict(o=oid, l=ln) for ln in best)
            continue
        for ln, ((e1, nh), key, role) in best.items():
            n = G['nodes'][key]
            sig = pre = post = None
            if n['kind'] == 'assign':
                regbits = Dm.m['netnames'].get(n['reg'], {}).get('bits')
                sig = n['reg']
                if regbits:
                    pre = hexv(Dm.word(regbits, E[n['k']] - 1), len(regbits))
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
                        c1 = next(x for x in sw.cases if not x.is_default)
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
                    rr = S.rng.get(n['cell'])
                    if (not sig or sig.startswith('(')) and rr and rr[0] == rr[2]:  # unnamed wire: its source text
                        sig = src[rr[0] - 1][rr[1] - 1:rr[3] - 1].strip()[:60]
            touch_rows.append(dict(o=oid, l=ln, first_edge=e1, first_time_ns=tns(e1), hop=-nh,
                                   via_kind='data' if nh == 0 else 'control', role=role, sig=sig,
                                   pre_val=pre, post_val=post))

        # ---- causal events for a failing observation: contract the traversal to register-level events
        nodes, contracted, merged_bits, ev_lines, step, parent, fold, evidence_by_event = contract_events(
            G, Dm.cells, out, k)
        order = {key: i for i, key in enumerate(step)}

        def eid(key):
            return f'{oid}#{order[key]}'

        at_out = next((i + 1 for i, line in enumerate(src)
                       if re.match(r'\s*assign\s+' + re.escape(out) + r'\b', line)), None)
        root_diff_mask = hexv((a ^ x) if isinstance(a, int) and isinstance(x, int) else 'x', len(mb))
        for key in step:
            n = nodes[key]
            evidence = evidence_by_event[key]
            if key == 0:
                val_h, exp_h = hexv(a, len(mb)), hexv(x, len(mb))
                ev_rows.append(dict(id=eid(key), obs=oid, kind='pin_mismatch', signal=out, edge=k, time_ns=tns(k),
                                    rel_edge=r, value=val_h, expected_value=exp_h, step=0,
                                    pre_value=hexv(Dm.word(mb, E[k - 1] - 1), len(mb)) if k >= 1 else None,
                                    bit_mask=root_diff_mask, ref_value=exp_h, delta='different', budget=args.hops,
                                    **evidence))
                root_rows.append(dict(o=oid, e=eid(key)))
                root_line = at_out or (ev_lines.get(fold) if fold is not None else None)
                if root_line:
                    at_rows.append(dict(e=eid(key), l=root_line))
                continue
            e1 = n['k'] + 1
            pre = ref_val = bmask = None
            if n['kind'] == 'mem':
                c = Dm.cells[n['cell']]
                sig = f"{c['parameters'].get('MEMID', 'mem').lstrip(chr(92))}[{n['addr']}]"
                w_bits = c['connections']['DATA']
                val = hexv(Dm.word(w_bits, n['t']), len(w_bits))
                bmask = bits_mask(merged_bits.get(key), len(w_bits))
            else:
                regbits = Dm.m['netnames'].get(n['reg'], {}).get('bits') or []
                sig = n['reg']
                tp = E[n['k'] + 1] - 1 if n['k'] + 1 < len(E) else E[n['k']] + 1
                val = hexv(Dm.word(regbits, tp), len(regbits)) if regbits else None
                pre = hexv(Dm.word(regbits, E[n['k']] - 1), len(regbits)) if regbits else None
                bmask = bits_mask(merged_bits.get(key), len(regbits))
                g_regbits = Dg.m['netnames'].get(sig, {}).get('bits') if Dg else None
                if g_regbits and len(g_regbits) == len(regbits) and n['k'] < len(Dg.edges):
                    gtp = Dg.edges[n['k'] + 1] - 1 if n['k'] + 1 < len(Dg.edges) else Dg.edges[n['k']] + 1
                    ref_val = hexv(Dg.word(g_regbits, gtp), len(g_regbits))
            delta_kind = classify_delta(val, ref_val)
            ev_rows.append(dict(id=eid(key), obs=oid,
                                kind={'assign': 'assign', 'hold': 'hold', 'mem': 'mem_write'}[n['kind']],
                                signal=sig, edge=e1, time_ns=tns(e1), rel_edge=rel(e1)[0], value=val,
                                expected_value=None, step=step[key], pre_value=pre,
                                bit_mask=bmask, ref_value=ref_val, delta=delta_kind, budget=n.get('hops'),
                                **evidence))
            ln = ev_lines.get(key)
            if ln:
                at_rows.append(dict(e=eid(key), l=ln))

        obs_rows[-1]['weak_causes'] = sum(1 for row in ev_rows[len(ev_rows) - len(step):]
                                          if row['delta'] in ('no_ref', 'unknown'))

        # Preserve full observation-scoped multi-parent DAG (acyclic: step[u] < step[v])
        emitted_edges = set()
        for v, (pu, hop, vl) in parent.items():
            emitted_edges.add((pu, v))
            cause_rows.append(dict(
                a=eid(pu), b=eid(v), hop=hop, via_kind='data' if hop == 0 else 'control',
                via_line=vl, is_primary=True, edge_uid=f'{oid}:{order[pu]}->{order[v]}:{hop}:{vl or 0}'
            ))
        for raw_u, reached in contracted.items():
            u = 0 if (fold is not None and raw_u == fold) else raw_u
            if u not in step:
                continue
            for v, (hop, vl) in reached.items():
                if v == fold or v not in step or v == 0 or u == v:
                    continue
                if step[u] >= step[v] or (u, v) in emitted_edges:
                    continue
                emitted_edges.add((u, v))
                cause_rows.append(dict(
                    a=eid(u), b=eid(v), hop=hop, via_kind='data' if hop == 0 else 'control',
                    via_line=vl, is_primary=False, edge_uid=f'{oid}:{order[u]}->{order[v]}:{hop}:{vl or 0}'
                ))

        # ---- combinational writes read by the divergent writes of this check
        def write_inputs(key):
            """(input bits, sample time) of an event's write, or None."""
            n = nodes[key]
            if n['kind'] == 'mem':
                wc = Dm.cells[n['cell']]['connections']
                ii = sorted(merged_bits.get(key) or n['bits'])
                return [wc['DATA'][i] for i in ii] + list(wc['ADDR']) + [wc['EN'][i] for i in ii], n['t']
            d = Dm.cells[n['cell']]['connections']['D']
            ii = sorted(merged_bits.get(key) or n['bits'])
            return [d[i] for i in ii if i < len(d)], E[n['k']] - 1

        comb_nodes, comb_direct = {}, []
        for key, row in zip(step, ev_rows[len(ev_rows) - len(step):]):
            if row['delta'] == 'same':
                continue
            wkey = fold if key == 0 else key           # a folded root is the write of the output register
            if wkey is not None and nodes[wkey].get('async'):
                continue                               # an asynchronous reset / load reads no D input
            if wkey is not None and nodes[wkey]['kind'] in ('assign', 'hold'):
                dbits, tw_ = write_inputs(wkey)
                row['changed_guards'] = CW.write_decisions(dbits, tw_) or None
                row['diff_inputs'] = CW.data_leaves_differ(dbits, tw_)
            begins = [(o["bits"], o["t"])] if key == 0 else [write_inputs(key)]
            if key == 0 and fold is not None:
                begins.append(write_inputs(fold))
            for bits_, t_ in begins:
                direct = CW.cone(bits_, t_)
                comb_direct.extend((row['id'], node, via) for node, via in direct)
                comb_nodes.update(CW.reachable(direct))

        def cid(node):
            return f"{oid}~{node['reg']}@{bisect.bisect_right(E, node['t']) + 1}:{node['line']}"

        kept = {}
        for ck, node in comb_nodes.items():
            CW.finish(node)
            if node['delta'] == 'same':
                continue
            kept[ck] = node
            offs = sorted(node['offsets'])
            val = int(node['value_bits'], 2) if set(node['value_bits']) <= set('01') else node['value_bits']
            ref = node['ref_bits']
            ref = int(ref, 2) if ref and set(ref) <= set('01') else ref
            e1 = bisect.bisect_right(E, node["t"]) + 1  # as Event.edge: 1-based edge after the sample
            comb_rows.append(dict(id=cid(node), obs=oid, signal=node['reg'], edge=e1, time_ns=tns(e1),
                                  value=hexv(val, len(offs)), ref_value=hexv(ref, len(offs)) if ref is not None else None,
                                  delta=node['delta'], bit_mask=bits_mask(offs, node['width']),
                                  inputs=node['inputs'], diff_inputs=node['diff_inputs'],
                                  unknown_inputs=node['unknown_inputs'], guards=node['guards'] or None,
                                  changed_guards=sorted(node['changed']) or None))
            if node['line']:
                comb_at_rows.append(dict(c=cid(node), l=node['line']))
        seen_reads = set()
        for eid_, node, via in comb_direct:
            if comb_key(node) in kept and (eid_, cid(node), via) not in seen_reads:
                seen_reads.add((eid_, cid(node), via))
                comb_read_rows.append(dict(a=eid_, b=cid(node), via_kind=via))
        for ck, node in kept.items():
            for child_key, via in sorted(node['children'], key=str):
                if child_key in kept and (cid(node), cid(kept[child_key]), via) not in seen_reads:
                    seen_reads.add((cid(node), cid(kept[child_key]), via))
                    comb_read_rows.append(dict(a=cid(node), b=cid(kept[child_key]), via_kind=via))

    # ---- wave samples for tests with failures
    if has_fail:
        for e1 in range(1, len(E)):
            pre_t, post_t = E[e1 - 1] - 1, E[e1] - 1
            w = dict(test=test, edge=e1, rel_edge=rel(e1)[0], time_ns=tns(e1))
            for nm in watch:
                if nm in Dm.m['netnames']:
                    bits = Dm.m['netnames'][nm]['bits']
                    s_ = wave_name[nm]
                    w[f'pre_{s_}'] = hexv(Dm.word(bits, pre_t), len(bits))
                    w[f'post_{s_}'] = hexv(Dm.word(bits, post_t), len(bits))
            for o_ in outputs:
                mb, gb = Dm.m['netnames'][o_]['bits'], Dg.m['netnames'][o_]['bits']
                w[o_] = hexv(Dm.word(mb, post_t), len(mb))
                w[f'exp_{o_}'] = hexv(Dg.word(gb, post_t), len(gb))
            wave_rows.append(w)
    for ty, cells in S.unsupported_cells.items():
        for cn in cells:
            unsupported.setdefault(ty, {})[cn] = (S.rng.get(cn) or (None,))[0]
    for cn, c in Dm.cells.items():      # also the ones no slice reached
        if c['type'] in UNSUPPORTED_SEQ:
            unsupported.setdefault(c['type'], {}).setdefault(cn, (S.rng.get(cn) or (None,))[0])
    nfail = sum(1 for o in obs if o['fail'])
    print(f'  {test}: {len(obs)} observations ({nfail} failing), {time.time() - t_test:.0f}s', flush=True)

# ---- lines: is_default / block range from the compiler's switch tree
for sw in first_slicer.P.switches:
    if sw.is_if or not sw.src or sw.default is None:
        continue
    it = first_slicer.label_line(sw.default)
    if it:
        for ln in range(it[1][0], it[1][1] + 1):
            default_info[ln] = (sw.src[0], sw.src[2])
for i, text in enumerate(clean, 1):
    d = default_info.get(i)
    line_rows.append(dict(no=i, text=text, is_default=d is not None, block_start=d[0] if d else None,
                          block_end=d[1] if d else None))

# ---- stable numbers shared by the store, the web page and the agent
obs_rows.sort(key=lambda r: (tests.index(r['test']), outputs.index(r['out']), r['start_edge']))
for i, r in enumerate(obs_rows):
    r['n'] = i
for i, r in enumerate(ev_rows):
    r['n'] = i

# ---- warnings: constructs the trace could not follow, said once per build (onboard/build_store.py repeats them)
warnings = []


def warn(msg):
    warnings.append(msg)
    print(f'warning: {msg}')


for ty, cells in sorted(unsupported.items()):
    lines = sorted({ln for ln in cells.values() if ln})
    warn(f'{len(cells)} {ty} cell(s) are not traced (sequential cell type not supported); writes through them '
         f'have no event. Source lines: {", ".join(f"L{ln}" for ln in lines) or "unknown"}')
if truncated_slices:
    warn(f'{truncated_slices} slice(s) stopped at the step cap (graph.cap = {config["cap"]}); their cause trees are incomplete')
no_ref = [r for r in ev_rows if r['delta'] == 'no_ref' and r['kind'] == 'mem_write']
if no_ref:
    sigs = sorted({r['signal'].split('[', 1)[0] for r in no_ref})
    warn(f'{len(no_ref)} memory-word write event(s) have no reference value (delta no_ref): {", ".join(sigs)}; '
         'an origin query stops before them')
if F and not cause_rows:
    warn(f'{F} failing check(s) but 0 CAUSED_BY edges: the graph has no cause paths, every origin query is empty')
if folded:
    warn(f'{len(folded)} named net(s) are constants that differ from the reference run (a change Yosys folded '
         f'into a constant; no event carries it): '
         + ', '.join(f'{nm} (L{ln})' if ln else nm for nm, ln in sorted(folded.items())))
if bug and F:
    at_bug = any(r['l'] in bug for r in at_rows) or any(r['l'] in bug for r in comb_at_rows)
    touched = any(r['l'] in bug for r in touch_rows)
    if not at_bug and not touched:
        warn(f'planted line L{bug[0]} has no event, no combinational write and is in no failing slice')


name = args.name or (f"{meta.get('id', args.case)}: {meta.get('op', '')} at L{meta.get('line', '?')}" if meta else args.case)
case = dict(id=args.case, name=name, design=config.get('design', config['top']), top=config['top'],
            tests=tests, outputs=outputs, watch=[wave_name[w] for w in watch],
            total_tests=len(tests), total_obs=F + P, fail_obs=F, pass_obs=P,
            has_ground_truth=bool(bug), mutated_lines=bug,
            mutant_note=(f"{meta.get('before', '').strip()}  ->  {meta.get('after', '').strip()}" if meta else ''),
            warnings=warnings, folded_constants=sorted(folded))

# ---- write the store
import relate  # noqa: E402

if args.out.exists():
    args.out.unlink()
args.out.parent.mkdir(parents=True, exist_ok=True)
db = relate.connect(str(args.out))


def load(q, rows, n=5000):
    for i in range(0, len(rows), n):
        db.execute(q, {'rows': rows[i:i + n]})


t0 = time.time()
db.execute("CREATE (m:CaseMeta) SET m = $c", {'c': case})
load("UNWIND $rows AS r CREATE (:Line {no: r.no, text: r.text, is_default: r.is_default, "
     "block_start: r.block_start, block_end: r.block_end})", line_rows)
load("UNWIND $rows AS r CREATE (:Obs {n: r.n, id: r.id, test: r.test, subcase: r.subcase, out: r.out, "
     "diff_mask: r.diff_mask, start_edge: r.start_edge, end_edge: r.end_edge, rel_edge: r.rel_edge, "
     "time_ns: r.time_ns, expected: r.expected, actual: r.actual, fail: r.fail, weak_causes: r.weak_causes, "
     "capped: r.capped})", [dict(r, weak_causes=r.get('weak_causes'), capped=r.get('capped')) for r in obs_rows])
load("UNWIND $rows AS r CREATE (:Event {n: r.n, id: r.id, obs: r.obs, kind: r.kind, signal: r.signal, "
     "edge: r.edge, time_ns: r.time_ns, rel_edge: r.rel_edge, value: r.value, pre_value: r.pre_value, "
     "expected_value: r.expected_value, step: r.step, bit_mask: r.bit_mask, ref_value: r.ref_value, delta: r.delta, "
     "uncertainty: r.uncertainty, input_ports: r.input_ports, budget: r.budget, "
     "changed_guards: r.changed_guards, diff_inputs: r.diff_inputs})",
     [dict(r, changed_guards=r.get('changed_guards'), diff_inputs=r.get('diff_inputs')) for r in ev_rows])
for q in ("CREATE INDEX obs_id FOR (o:Obs) ON (o.id)", "CREATE INDEX obs_n FOR (o:Obs) ON (o.n)",
          "CREATE INDEX line_no FOR (l:Line) ON (l.no)", "CREATE INDEX ev_id FOR (e:Event) ON (e.id)",
          "CREATE INDEX ev_n FOR (e:Event) ON (e.n)", "CREATE INDEX wave_test FOR (w:WaveSample) ON (w.test)"):
    db.execute(q)
load("UNWIND $rows AS r MATCH (o:Obs {id: r.o}), (l:Line {no: r.l}) CREATE (o)-[:TOUCHES {first_edge: r.first_edge, "
     "first_time_ns: r.first_time_ns, hop: r.hop, via_kind: r.via_kind, role: r.role, sig: r.sig, pre_val: r.pre_val, "
     "post_val: r.post_val}]->(l)", touch_rows)
load("UNWIND $rows AS r MATCH (o:Obs {id: r.o}), (l:Line {no: r.l}) CREATE (o)-[:TOUCHES]->(l)", pass_rows)
load("UNWIND $rows AS r MATCH (o:Obs {id: r.o}), (e:Event {id: r.e}) CREATE (o)-[:ROOT_EVENT]->(e)", root_rows)
load("UNWIND $rows AS r MATCH (a:Event {id: r.a}), (b:Event {id: r.b}) "
     "CREATE (a)-[:CAUSED_BY {hop: r.hop, via_kind: r.via_kind, via_line: r.via_line, is_primary: r.is_primary, edge_uid: r.edge_uid}]->(b)", cause_rows)
load("UNWIND $rows AS r MATCH (e:Event {id: r.e}), (l:Line {no: r.l}) CREATE (e)-[:AT]->(l)", at_rows)
if comb_rows:
    load("UNWIND $rows AS r CREATE (:CombWrite {id: r.id, obs: r.obs, signal: r.signal, edge: r.edge, "
         "time_ns: r.time_ns, value: r.value, ref_value: r.ref_value, delta: r.delta, bit_mask: r.bit_mask, "
         "inputs: r.inputs, diff_inputs: r.diff_inputs, unknown_inputs: r.unknown_inputs, guards: r.guards, "
         "changed_guards: r.changed_guards})",
         comb_rows)
    db.execute("CREATE INDEX comb_id FOR (c:CombWrite) ON (c.id)")
    for label in ('Event', 'CombWrite'):
        load(f"UNWIND $rows AS r MATCH (a:{label} {{id: r.a}}), (b:CombWrite {{id: r.b}}) "
             "CREATE (a)-[:READS_COMB {via_kind: r.via_kind}]->(b)", [r for r in comb_read_rows if ('~' in r['a']) == (label == 'CombWrite')])
    load("UNWIND $rows AS r MATCH (c:CombWrite {id: r.c}), (l:Line {no: r.l}) CREATE (c)-[:COMB_AT]->(l)", comb_at_rows)
keys = sorted(set(k for w in wave_rows for k in w))
load("UNWIND $rows AS r CREATE (w:WaveSample) SET w = r", [{k: w.get(k) for k in keys} for w in wave_rows])
db.commit()
print(f"{args.case}: {len(obs_rows)} observations ({F} failing), {len(touch_rows)} + {len(pass_rows)} TOUCHES, {len(ev_rows)} events, "
      f"{len(cause_rows)} CAUSED_BY, {len(comb_rows)} combinational writes, {len(wave_rows)} wave samples; slicing {t0 - t_start:.0f}s, "
      f"store {time.time() - t0:.0f}s, {args.out.stat().st_size:,} bytes")

# reference ranking from Python, for checking the Cypher ranking in the page
score = {ln: ef[ln] / math.sqrt(F * (ef[ln] + ep.get(ln, 0))) for ln in ef} if F else {}
top = sorted(score.items(), key=lambda kv: -kv[1])[:5]
print('top lines by Ochiai:', ', '.join(f'L{ln} {s:.3f}' for ln, s in top))
if bug and F and not any(b in score for b in bug):
    print(f'planted change L{bug[0]}: not in the ranked list ({len(score)} lines ranked)')
elif bug and F:
    sb = max(score.get(b, 0.0) for b in bug)
    better = sum(1 for s in score.values() if s > sb + 1e-12)
    equal = sum(1 for s in score.values() if abs(s - sb) <= 1e-12)
    print(f'planted change L{bug[0]}: rank {better + 1}-{better + equal} of {len(score)}')
