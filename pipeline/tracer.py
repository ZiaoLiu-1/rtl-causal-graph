"""Spike: active-path backward trace over a Yosys word-level netlist + replayed waveform.
Usage: tracer.py <rundir> <signal> <cycle>   (cycle = rising-edge index, value sampled just before it)"""
import json, re, sys, bisect, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from vcdlib import read_vcd

class Design:
    def __init__(self, rundir, clock='clk', top=None):
        with open(f'{rundir}/word.json') as _jf:
            d = json.load(_jf)
        mods = d['modules']     # the top module: marked top=1 by `hierarchy -top`, else the only module
        tops = [n for n, x in mods.items() if str(x.get('attributes', {}).get('top', '0')).strip('0')]
        self.top = tops[0] if tops else next(iter(mods))
        if top is not None and self.top != top:
            raise ValueError(f'{rundir}: expected top {top}, got {self.top}')
        self.m = m = mods[self.top]
        self.cells = m['cells']
        sigs, _ = read_vcd(f'{rundir}/full.vcd')
        self.sigs = {}
        for k, ch in sigs.items():
            n = k.split('.', 1)[1].lstrip('\\')
            self.sigs[n] = ch
            self.sigs.setdefault(re.sub(r'\[\d+:\d+\]$', '', n), ch)
        self.times = {n: [t for t, _ in ch] for n, ch in self.sigs.items()}
        self.edges = [t for t, v in self.sigs[clock] if v == '1']
        # bit -> (net name, offset) for value lookup; prefer public names
        self.bitloc, self.bitname = {}, {}
        for n, v in sorted(m['netnames'].items(), key=lambda kv: kv[0].startswith('$')):
            for i, b in enumerate(v['bits']):
                if isinstance(b, int):
                    if n in self.sigs: self.bitloc.setdefault(b, (n, i))
                    if not n.startswith('$'): self.bitname.setdefault(b, (n, i))
        self.driver = {}
        for cn, c in self.cells.items():
            for p, dirn in c.get('port_directions', {}).items():
                if dirn == 'output':
                    for i, b in enumerate(c['connections'][p]):
                        if isinstance(b, int): self.driver[b] = (cn, p, i)
        self.inputs = {}
        for pn, p in m['ports'].items():
            if p['direction'] == 'input':
                for i, b in enumerate(p['bits']):
                    if isinstance(b, int): self.inputs[b] = (pn, i)

    def val(self, n, t):
        ch, ts = self.sigs[n], self.times[n]
        i = bisect.bisect_right(ts, t) - 1
        return ch[i][1] if i >= 0 else 'x'
    def bit(self, b, t):
        if isinstance(b, str): return b
        n, i = self.bitloc[b]; v = self.val(n, t)
        v = v.rjust(len(self.m['netnames'][n]['bits']), '0' if v[0] in '01' else v[0])
        return v[-1 - i]
    def word(self, bits, t):
        s = ''.join(self.bit(b, t) for b in reversed(bits))
        return int(s, 2) if all(c in '01' for c in s) else s
    def cyc(self, t):  # index of the rising edge that follows sample time t
        return bisect.bisect_right(self.edges, t)
    def label(self, bits):
        names = {}
        for b in bits:
            if isinstance(b, int) and b in self.bitname:
                n, i = self.bitname[b]; names.setdefault(n, []).append(i)
        return ', '.join(f"{n}[{max(ix)}:{min(ix)}]" if len(ix) > 1 else f"{n}[{ix[0]}]" for n, ix in names.items()) or '(内部线)'
    def src(self, cn):
        s = self.cells[cn]['attributes'].get('src', '')
        mm = re.findall(r'project\.v:(\d+)\.\d+-(\d+)', s)
        return f"L{mm[0][0]}" + (f"-{mm[0][1]}" if mm and mm[0][0] != mm[0][1] else '') if mm else ''

def trace(D, bits, t, steps, conds, depth=0):
    if depth > 60: return
    groups = {}
    for i, b in enumerate(bits):
        if isinstance(b, str): key = ('const',)
        elif b in D.inputs: key = ('input', D.inputs[b][0])
        else: key = D.driver[b][:2]
        groups.setdefault(key, []).append(b)
    for key, gb in groups.items():
        if key[0] == 'const':
            steps.append(('常量', '', ''.join(reversed(gb)), D.cyc(t), '')); continue
        if key[0] == 'input':
            steps.append(('输入引脚', D.label(gb), hex(D.word(gb, t)) if isinstance(D.word(gb, t), int) else D.word(gb, t), D.cyc(t), 'testbench')); continue
        cn, port = key; c = D.cells[cn]; ty = c['type']; conn = c['connections']
        idx = [D.driver[b][2] for b in gb]
        if ty == '$dff':
            qn = D.label(gb)
            # jump to the edge where these Q bits last changed (skip hold cycles)
            names = {D.bitloc[b][0] for b in gb}
            tc = max((D.times[n][bisect.bisect_right(D.times[n], t) - 1] for n in names), default=None)
            if tc is None or tc not in set(D.edges):
                steps.append(('初值', qn, D.word(gb, t), D.cyc(t), D.src(cn))); continue
            v = D.word(gb, t)
            steps.append(('寄存器写入', qn, hex(v) if isinstance(v, int) else v, D.cyc(tc - 1), D.src(cn)))
            trace(D, [conn['D'][i] for i in idx], tc - 1, steps, conds, depth + 1)
        elif ty == '$mux':
            s = D.bit(conn['S'][0], t)
            conds.append((D.src(cn), s, D.cyc(t)))
            trace(D, [conn['B' if s == '1' else 'A'][i] for i in idx], t, steps, conds, depth + 1)
        elif ty == '$pmux':
            W = int(c['parameters']['WIDTH'], 2) if isinstance(c['parameters']['WIDTH'], str) else c['parameters']['WIDTH']
            sv = [D.bit(b, t) for b in conn['S']]
            conds.append((D.src(cn), ''.join(reversed(sv)), D.cyc(t)))
            k = sv.index('1') if '1' in sv else None
            src = [conn['A'][i] for i in idx] if k is None else [conn['B'][k * W + i] for i in idx]
            trace(D, src, t, steps, conds, depth + 1)
        elif ty == '$memrd':
            addr = D.word(conn['ADDR'], t)
            mem = str(c['parameters'].get('MEMID', '')).lstrip('\\') or 'memory'
            wn, wr = next((n, cc) for n, cc in D.cells.items() if cc['type'] == '$memwr_v2')
            wc = wr['connections']
            for e in reversed([e for e in D.edges if e <= t]):
                s = e - 1
                if D.word(wc['ADDR'], s) == addr and all(D.bit(wc['EN'][i], s) == '1' for i in idx):
                    v = D.word(gb, t)
                    steps.append(('存储器读出', f"{mem}[{addr}] → {D.label(gb)}", hex(v) if isinstance(v, int) else v, D.cyc(t), D.src(cn)))
                    steps.append(('存储器写入', f"{mem}[{addr}]", hex(D.word([wc['DATA'][i] for i in idx], s)), D.cyc(s), D.src(wn)))
                    trace(D, [wc['DATA'][i] for i in idx], s, steps, conds, depth + 1)
                    break
        elif ty in ('$sub', '$add'):
            steps.append(('运算 ' + ty[1:], D.label(gb), D.word(gb, t), D.cyc(t), D.src(cn)))
            trace(D, conn['A'], t, steps, conds, depth + 1)
        else:
            steps.append(('组合逻辑 ' + ty[1:], D.label(gb), D.word(gb, t), D.cyc(t), D.src(cn)))

def run(rundir, sig, cycle):
    D = Design(rundir)
    t = D.edges[cycle] - 1
    bits = D.m['netnames'][sig]['bits']
    steps, conds = [], []
    v = D.word(bits, t)
    print(f"[{rundir}] 追 {sig} 在第 {cycle} 个上升沿之前的值 = {hex(v) if isinstance(v, int) else v}")
    trace(D, bits, t, steps, conds)
    for kind, name, val, c, src in steps:
        print(f"  周期{c:>5}  {kind:<8} {name:<34} {str(val):<8} {src}")
    lines = sorted({x[0] for x in conds if x[0]}, key=lambda s: int(re.findall(r'\d+', s)[0]))
    print("  途经的控制条件（行号）:", ' '.join(lines))
    return D

if __name__ == '__main__':
    run(sys.argv[1], sys.argv[2], int(sys.argv[3]))
