"""Causal-spectrum fault localization: every output value the testbench checks is an observation
(pass = matches the reference run, fail = differs). Each observation is sliced back through the design;
RTL lines are ranked by Ochiai = ef / sqrt(F * (ef + ep)). Call configure() with a design config first."""
import sys, json, math, time, os
from pathlib import Path
from tracer import Design
from slicer import Slicer

ROOT = None
BATCH = None
def read_config(path):
    return json.loads(Path(path).read_text())

config = None
TESTS, OUTS = [], []
meta = {}
_gold = {}

def configure(golden_root, batch, settings=None):
    global ROOT, BATCH, meta, config, TESTS, OUTS
    ROOT, BATCH = golden_root, batch
    config = settings
    TESTS, OUTS = list(config['test_scopes']), config['outputs']
    with (batch / 'mutants.json').open() as f:
        meta = {m['id']: m for m in json.load(f)}
    _gold.clear()

def golden(test):
    if test not in _gold:
        _gold[test] = Design(f'{ROOT}/{test}', clock=config['clock'], top=config['top'])
    return _gold[test]

def observations(Dm, Dg):
    obs = []
    for o in OUTS:
        mb, gbits = Dm.m['netnames'][o]['bits'], Dg.m['netnames'][o]['bits']
        live = [i for i, b in enumerate(mb) if not isinstance(b, str)]
        gate = config['valid_when'].get(o)
        gate_bits = Dg.m['netnames'][gate]['bits'] if gate else None
        prev_v, prev_f = None, None
        for k in range(1, len(Dm.edges)):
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

def analyze(mid, hops):
    rtl = open(f'{BATCH}/{mid}/project.v').read()
    defines = tuple(config['defines'] + config['case_defines'].get(mid, []))
    ef, ep, F, P, first, per_test, ntrunc = {}, {}, 0, 0, None, {}, 0
    for test in TESTS:
        Dm, Dg = Design(f'{BATCH}/{mid}/{test}', clock=config['clock'], top=config['top']), golden(test)
        S = Slicer(Dm, rtl, f'{BATCH}/{mid}/{test}/pre.il', defines, hops=hops,
                   cap=config['cap'], compress=config['compress'])
        obs = observations(Dm, Dg)
        nf = 0
        for ob in obs:
            if not ob['bits']: continue
            L = S.slice(ob['bits'], ob['t'], signal=ob['out']); ntrunc += S.truncated
            if ob['fail']:
                F += 1; nf += 1
                for l in L: ef[l] = ef.get(l, 0) + 1
                if first is None: first = dict(test=test, out=ob['out'], cycle=ob['k'], lines=sorted(L))
            else:
                P += 1
                for l in L: ep[l] = ep.get(l, 0) + 1
        per_test[test] = dict(obs=len(obs), fail=nf)
    lines = set(ef) | set(ep)
    score = {l: (ef.get(l, 0) / math.sqrt(F * (ef.get(l, 0) + ep.get(l, 0))) if F and ef.get(l, 0) else 0.0) for l in lines}
    m = meta[mid]
    bug = [m['line']] + ([m['line2']] if 'line2' in m else [])
    res = dict(id=mid, op=m['op'], bug=bug, after=m['after'], hops=hops, F=F, P=P, killed=F > 0,
               candidates=len(lines), per_test=per_test, truncated=ntrunc,
               top=sorted(score.items(), key=lambda kv: -kv[1])[:8])
    if F:
        sb = max(score.get(b, 0.0) for b in bug)
        better = sum(1 for s in score.values() if s > sb + 1e-12)
        equal = sum(1 for s in score.values() if abs(s - sb) <= 1e-12)
        res.update(in_any=any(b in lines for b in bug), bug_score=round(sb, 4),
                   rank_best=better + 1, rank_worst=better + equal, rank_avg=better + (equal + 1) / 2,
                   first_fail=first, first_contains=any(b in first['lines'] for b in bug), first_size=len(first['lines']))
    return res

