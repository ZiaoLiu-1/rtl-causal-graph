"""Combinational writes: values of `always @*` variables on the active input cone of a register write.

Events in the store are register and memory writes. In the two-process coding style a combinational block
computes `x_next` and a clocked block does `x_reg <= x_next;`, so a change inside the combinational block shows up
first as a divergent write at the clocked line. This module looks inside the input cone of one write at the
sample time just before its clock edge:

- every bit of a variable assigned in an `always @*` process (Slicer.comb_outputs) that the write reads, on the
  active mux arms and their select inputs, is a combinational write (CombWrite), one per (variable, edge,
  statement line); the statement is the assignment that executed at that sample (Slicer.comb_line);
- its value is compared with the same variable bits in the reference run, which gives delta like Event.delta;
- its immediate inputs are found by the same walk started from its own bits: other combinational variables,
  register outputs and top-level inputs, each compared with the reference run bit by bit.

A CombWrite whose value differs while every immediate input matches the reference run is where the
divergence starts inside the combinational logic: with one changed source line, that is the changed statement
(or a statement under the changed condition). The walk only reads the netlist and the two waveforms; it does
not change what the slicer visits.
"""
import bisect
import re

from rtlil import Process

LITERAL = re.compile(r"(?:\d+)?'[sS]?([bBdDhH])([0-9a-fA-F_]+)|(\d+)$")


SEQ = ('$dff', '$dffe', '$adff', '$sdff', '$aldff', '$adffe', '$sdffe', '$dlatch', '$dlatchsr')


def compare(a, b):
    """'same', 'different' or 'unknown' for two bit strings ('0', '1', 'x', 'z'); None means not available."""
    if a is None or b is None:
        return 'unknown'
    if any(c not in '01' for c in a + b):
        return 'unknown'
    return 'same' if a == b else 'different'


class CombWrites:
    def __init__(self, slicer, design, golden):
        self.S, self.D, self.G = slicer, design, golden
        self.walk_memo = {}       # (start bits, t) -> immediate inputs
        self.node_memo = {}       # (reg, t, line) -> node dict
        self.lines_memo = {}      # (proc, reg, t) -> {offset: (line, guards, changed guards)}
        self.decision_memo = {}
        self.wire_memo = {}
        self.GS = None
        # bits of variables assigned in `always @*` processes; a process with `sync init` holds declaration
        # initialisers (`reg r = 0;`), not combinational logic
        self.params = constants(slicer.R.lines)
        self.owners, self.proc_vars = {}, {}
        for b, owners in slicer.comb_outputs.items():
            keep = [o for o in owners if 'init' not in o[0].syncs]
            if keep:
                self.owners[b] = keep
                for proc, reg, _ in keep:
                    self.proc_vars.setdefault(proc, set()).add(reg)

    # ---- values -------------------------------------------------------------------------
    def golden_time(self, t):
        """the reference-run sample time that corresponds to sample time t of this run (same edge index)."""
        k = bisect.bisect_right(self.D.edges, t)            # t = edges[k] - 1
        if self.G is None or k >= len(self.G.edges) or k >= len(self.D.edges) or self.D.edges[k] - 1 != t:
            return None
        return self.G.edges[k] - 1

    def golden_bit(self, name, offset, tg):
        if self.G is None or tg is None:
            return None
        bits = self.G.m['netnames'].get(name, {}).get('bits')
        if not bits or offset >= len(bits):
            return None
        try:
            return self.G.bit(bits[offset], tg)
        except KeyError:
            return None

    def bit_delta(self, b, t, tg):
        """compare one named netlist bit of this run with the bit of the same name in the reference run."""
        loc = self.D.bitname.get(b)
        if loc is None:
            return 'unknown'
        return compare(self.D.bit(b, t), self.golden_bit(loc[0], loc[1], tg))

    # ---- statement lines ----------------------------------------------------------------
    def decision_line(self, sw):
        ln = sw.src[0] if sw.src else None
        if sw.is_if:
            c1 = next((x for x in sw.cases if not x.is_default), None)
            if c1 is not None and c1.src:
                ln = c1.src[0]
        return ln

    def guards(self, proc, reg, bit, t):
        """decision lines (if / case) of the taken branches that lead to the active assignment of reg[bit]."""
        return [ln for ln in (self.decision_line(sw) for sw in self.chain(proc, reg, bit, t)) if ln]

    def chain(self, proc, reg, bit, t):
        """the switches whose taken branches lead to the active assignment of reg[bit], outermost first."""
        S = self.S

        def selected(scope):
            for switch in reversed(scope.switches):
                key = (switch, t)
                if key not in S.branch_cache:
                    S.branch_cache[key] = S.case_at(switch, t)
                case = S.branch_cache[key]
                if case:
                    inner = selected(case)
                    if inner is not None:
                        return [switch] + inner
            return [] if scope.assigns_bit(reg, bit) else None

        return selected(proc) or []

    # ---- decisions that differ from the reference run --------------------------------------
    def set_golden(self, golden_slicer):
        """The reference run's Slicer (its RTLIL and netlist), for comparing decisions; None disables it."""
        self.GS = golden_slicer
        self.gswitch, self.gcell = {}, {}
        if golden_slicer is None:
            return
        for sw in golden_slicer.P.switches:
            if sw.src:
                self.gswitch.setdefault(sw.src[:2], []).append(sw)
        for cn, c in golden_slicer.D.cells.items():
            if c['type'] == '$mux' and golden_slicer.sw_of.get(cn) is None:
                r = golden_slicer.rng.get(cn)
                if r:
                    self.gcell.setdefault(r[:2], []).append(cn)

    def inputs_match(self, bits, t, tg):
        """every named signal the bits read (registers, inputs, combinational variables) matches the reference."""
        comb, leaves = self.inputs(list(bits), t, False)
        _, named = self.classify_inputs(comb, leaves, t, tg)
        return bool(named) and all(v == 'same' for v in named.values())

    def changed_switch(self, sw, t):
        """decision line of switch sw when, at sample t, it takes another branch than the same switch (same
        source position) in the reference run while every signal it reads matches the reference run."""
        if getattr(self, 'GS', None) is None or not sw.src:
            return None
        key = ('sw', sw.index, t)
        if key in self.decision_memo:
            return self.decision_memo[key]
        out = None
        twins = self.gswitch.get(sw.src[:2], [])
        tg = self.golden_time(t)
        if len(twins) == 1 and tg is not None:
            mine, theirs = self.S.case_at(sw, t), self.GS.case_at(twins[0], tg)
            if mine is not None and theirs is not None:
                index = lambda c: -1 if c is False else c.index  # noqa: E731
                bits = self.S.sig_bits(sw.sig)
                if index(mine) != index(theirs) and bits and self.inputs_match(bits, t, tg):
                    out = self.decision_line(sw)
        self.decision_memo[key] = out
        return out

    def changed_ternary(self, cn, t):
        """source line of an expression mux (`c ? a : b`) whose select differs from the reference run's mux at
        the same source position while the signals the select reads match."""
        if getattr(self, 'GS', None) is None:
            return None
        r = self.S.rng.get(cn)
        twins = self.gcell.get(r[:2], []) if r else []
        tg = self.golden_time(t)
        if len(twins) != 1 or tg is None:
            return None
        sel = self.D.cells[cn]['connections']['S'][0]
        gsel = self.GS.D.cells[twins[0]]['connections']['S'][0]
        if compare(self.D.bit(sel, t), self.GS.D.bit(gsel, tg)) == 'different' and self.inputs_match([sel], t, tg):
            return r[0]
        return None

    def write_decisions(self, dbits, t):
        """changed decision lines on the active mux chain in front of a register's D bits at sample t."""
        D, S, lines = self.D, self.S, set()
        for b in dbits:
            for _ in range(96):
                if isinstance(b, str) or b in D.inputs or b not in D.driver:
                    break
                cn, _, i = D.driver[b]
                c = D.cells[cn]
                if c['type'] == '$mux':
                    s = D.bit(c['connections']['S'][0], t)
                    sw = S.sw_of.get(cn)
                    ln = self.changed_switch(sw, t) if sw is not None else self.changed_ternary(cn, t)
                    if ln:
                        lines.add(ln)
                    if s not in ('0', '1'):
                        break
                    b = c['connections']['B' if s == '1' else 'A'][i]
                elif c['type'] == '$pmux':
                    if S.pmux_candidates(c['connections'], t) is not None:
                        break
                    k, _, _ = S.taken(cn, t)
                    sw = S.sw_of.get(cn)
                    ln = self.changed_switch(sw, t) if sw is not None else None
                    if ln:
                        lines.add(ln)
                    W = S.width(c)
                    b = c['connections']['A'][i] if k is None else c['connections']['B'][k * W + i]
                else:
                    break
        return sorted(lines)

    # ---- the walk -----------------------------------------------------------------------
    def inputs(self, bits, t, start_comb):
        """Immediate inputs of `bits` at sample time t along the active paths.

        Returns (comb, leaves): comb maps (proc, reg) -> {offset: via}; leaves maps (kind, name) -> set of bits,
        kind in 'reg', 'input', 'memory', 'other'. With start_comb the start bits are the outputs of one
        combinational variable and the walk goes through them; otherwise a start bit that belongs to a
        combinational variable is itself an input."""
        key = (tuple(bits), t, start_comb)
        if key in self.walk_memo:
            return self.walk_memo[key]
        S, D = self.S, self.D
        comb, leaves, seen = {}, {}, set()
        stack = [(b, 'data', True) for b in bits]
        while stack:
            b, via, start = stack.pop()
            if isinstance(b, str) or (b, start) in seen:
                continue
            seen.add((b, start))
            owners = self.owners.get(b) or self.wire_owner(b)
            if owners and not (start and start_comb):
                for proc, reg, offset in owners:
                    cur = comb.setdefault((proc, reg), {})
                    if cur.get(offset) != 'data':
                        cur[offset] = via
                continue
            if b in D.inputs:
                leaves.setdefault(('input', D.inputs[b][0]), set()).add(b)
                continue
            if b not in D.driver:
                leaves.setdefault(('other', None), set()).add(b)
                continue
            cn, port, i = D.driver[b]
            c = D.cells[cn]
            ty, conn = c['type'], c['connections']
            if ty in SEQ:
                leaves.setdefault(('reg', (D.bitname.get(b) or ('?', 0))[0]), set()).add(b)
                continue
            if ty in ('$memrd', '$memrd_v2'):
                leaves.setdefault(('memory', c['parameters'].get('MEMID')), set()).add(b)
                stack.extend((x, 'control', False) for x in conn['ADDR'])
                continue
            if ty == '$mux':
                s = D.bit(conn['S'][0], t)
                stack.append((conn['S'][0], 'control', False))
                arms = ['B'] if s == '1' else ['A'] if s == '0' else ['A', 'B']
                stack.extend((conn[p][i], via, False) for p in arms)
                continue
            if ty == '$pmux':
                W = S.width(c)
                cands = S.pmux_candidates(conn, t)
                if cands is None:
                    side, _, _ = S.taken(cn, t)
                    cands = [side]
                stack.extend((x, 'control', False) for x in conn['S'])
                stack.extend((conn['A'][i] if k is None else conn['B'][k * W + i], via, False) for k in cands)
                continue
            if ty == '$shiftx':
                sh = D.word(conn['B'], t)
                stack.extend((x, 'control', False) for x in conn['B'])
                if isinstance(sh, int):
                    if sh + i < len(conn['A']):
                        stack.append((conn['A'][sh + i], via, False))
                else:
                    stack.extend((x, via, False) for x in conn['A'])
                continue
            for p, dirn in c.get('port_directions', {}).items():
                if dirn == 'input':
                    stack.extend((x, via, False) for x in conn[p])
        res = (comb, leaves)
        self.walk_memo[key] = res
        return res

    def statement_line(self, proc, reg, bit, t):
        """The assignment to reg[bit] that executed at t: Slicer.comb_line, except that a branch of a `case`
        whose labels are parameter names (`STATE_IDLE:`) is located here by the parameter values; the slicer
        does not locate those branches and falls back to the default assignment at the top of the block."""
        line, _ = self.S.comb_line(proc, reg, bit, t)
        S = self.S

        def selected(scope):
            for switch in reversed(scope.switches):
                key = (switch, t)
                if key not in S.branch_cache:
                    S.branch_cache[key] = S.case_at(switch, t)
                case = S.branch_cache[key]
                if case:
                    inner = selected(case)
                    if inner is not None:
                        return inner
            return scope if scope.assigns_bit(reg, bit) else None

        owner = selected(proc)
        if owner is None or isinstance(owner, Process) or owner.switch.is_if or not owner.switch.src:
            return line
        if S.body(owner)[0] is not None:
            return line
        region = self.case_region(owner)
        if region is None and owner.is_default and owner.src and owner.switch.src:
            # the `else` of an if whose condition Yosys folded to a constant (`if (PARAM) ... else ...`): the switch
            # has only this branch, so it is not recognised as an if; its body runs from `else` to the end
            region = (owner.src[0], owner.switch.src[2])
        if region is None:
            return line
        skip = {ln for n in owner.switches if n.src for ln in range(n.src[0], n.src[2] + 1)}
        return S.R.find_assign(reg, region[0], region[1], skip, strict=True, blocking=True) or line

    def case_region(self, case):
        """source lines of a case item whose labels are parameter names, matched by value; None otherwise."""
        values = set(v for v in case.values if v is not None)
        if case.is_default or not values:
            return None
        for labels, _, region in self.S.R.case_items(case.switch.src[0]):
            if labels is None:
                continue
            resolved = {self.params.get(x.strip()) for x in labels if isinstance(x, str)}
            if values & resolved:
                return region
        return None

    def forwarded(self, node):
        """variables of the same `always @*` block that node's statement reads by name and that the block
        assigns on an earlier line (blocking forwarding)."""
        proc, reg, line = node['proc'], node['reg'], node['line']
        if proc is None or not line:
            return []
        prefix = reg.rsplit('.', 1)[0] + '.' if '.' in reg else ''
        names = self.S.R.assignment_reads(reg.rsplit('.', 1)[-1], line)
        out = []
        for leaf in sorted(names):
            name = prefix + leaf
            if name == reg or name not in self.proc_vars.get(proc, ()):
                continue
            lines = [ln for ln in range(proc.src[0], line) if self.S.R.find_assign(name, ln, ln, strict=True, blocking=True)] \
                if proc.src else []
            if lines:
                out.append(name)
        return out

    def wire_owner(self, b):
        """[(None, name, offset)] when bit b is a named wire driven by combinational cells outside any process
        (a continuous `assign`, also inside a flattened submodule); None otherwise."""
        if b in self.wire_memo:
            return self.wire_memo[b]
        D, out = self.D, None
        loc = D.bitname.get(b)
        drv = D.driver.get(b)
        if loc and drv and b not in D.inputs:
            c = D.cells[drv[0]]
            if (c['type'] not in SEQ and c['type'] not in ('$memrd', '$memrd_v2')
                    and self.S.sw_of.get(drv[0]) is None and self.S.rng.get(drv[0])):
                out = [(None, loc[0], loc[1])]
        self.wire_memo[b] = out
        return out

    def data_leaves_differ(self, bits, t):
        """How many named registers and top-level inputs, reached from bits along data paths only (taken mux
        arms; through combinational variables and wires, not through selects), differ from the reference run
        at sample t. A write with such an input is not where a divergence starts, whatever the slicer recorded
        as its causes (loop compression can record an older, matching write of the same register)."""
        D, S = self.D, self.S
        tg = self.golden_time(t)
        names, seen, stack = set(), set(), list(bits)
        while stack:
            b = stack.pop()
            if isinstance(b, str) or b in seen:
                continue
            seen.add(b)
            if b in D.inputs or b not in D.driver or D.cells[D.driver[b][0]]['type'] in SEQ:
                if self.bit_delta(b, t, tg) == 'different':
                    names.add((D.bitname.get(b) or ('?', 0))[0])
                continue
            cn, _, i = D.driver[b]
            c = D.cells[cn]
            ty, conn = c['type'], c['connections']
            if ty in ('$memrd', '$memrd_v2'):
                continue
            if ty == '$mux':
                s = D.bit(conn['S'][0], t)
                stack.extend(conn[p][i] for p in (['B'] if s == '1' else ['A'] if s == '0' else ['A', 'B']))
            elif ty == '$pmux':
                cands = S.pmux_candidates(conn, t)
                if cands is None:
                    cands = [S.taken(cn, t)[0]]
                W = S.width(c)
                stack.extend(conn['A'][i] if k is None else conn['B'][k * W + i] for k in cands)
            elif ty == '$shiftx':
                sh = D.word(conn['B'], t)
                stack.extend([conn['A'][sh + i]] if isinstance(sh, int) and sh + i < len(conn['A']) else conn['A'])
            else:
                for p, dirn in c.get('port_directions', {}).items():
                    if dirn == 'input':
                        stack.extend(conn[p])
        return len(names)

    def comb_lines(self, proc, reg, t):
        key = (proc, reg, t)
        if key not in self.lines_memo:
            self.lines_memo[key] = {}
        return self.lines_memo[key]

    def nodes_for(self, proc, reg, offsets, t):
        """CombWrite nodes for the given bits of one combinational variable at t, one per statement line."""
        memo = self.comb_lines(proc, reg, t)
        by_line = {}
        for off in offsets:
            if off not in memo and proc is None:
                # a wire: the statement is the cell that drives the bit (its source line); a ?: there is compared
                cn = self.D.driver[self.D.m['netnames'][reg]['bits'][off]][0]
                tern = (self.changed_ternary(cn, t),) if self.D.cells[cn]['type'] == '$mux' else ()
                memo[off] = (self.S.rng[cn][0], (), tuple(x for x in tern if x))
            if off not in memo:
                line = self.statement_line(proc, reg, off, t)
                switches = self.chain(proc, reg, off, t)
                guards = tuple(ln for ln in (self.decision_line(sw) for sw in switches) if ln)
                changed = tuple(ln for ln in (self.changed_switch(sw, t) for sw in switches) if ln)
                memo[off] = (line, guards, changed)
            line, guards, changed = memo[off]
            by_line.setdefault((line, guards), [set(), set()])
            by_line[(line, guards)][0].add(off)
            by_line[(line, guards)][1].update(changed)
        out = []
        for (line, guards), (offs, changed) in by_line.items():
            key = (reg, t, line)
            node = self.node_memo.get(key)
            if node is None:
                node = self.node_memo[key] = dict(proc=proc, reg=reg, t=t, line=line, guards=list(guards),
                                                  offsets=set(), expanded=set(), children=set(), leaf_inputs={},
                                                  changed=set())
            node['changed'].update(changed)
            node['offsets'].update(offs)
            out.append((node, offs))
        return out

    def classify_inputs(self, comb, leaves, t, tg):
        """(reads, counts): reads = [(proc, reg, offsets, via)], counts of named inputs by delta."""
        reads, named = [], {}
        for (proc, reg), offs in comb.items():
            wire = self.D.m['netnames'].get(reg, {}).get('bits', [])
            for off in offs:
                d = compare(self.D.bit(wire[off], t), self.golden_bit(reg, off, tg)) if off < len(wire) else 'unknown'
                named[('comb', reg)] = max(named.get(('comb', reg), 'same'), d, key=RANK.get)
            for via in ('data', 'control'):
                sel = sorted(o for o, v in offs.items() if v == via)
                if sel:
                    reads.append((proc, reg, sel, via))
        for (kind, name), bs in leaves.items():
            d = 'same'
            for b in bs:
                d = max(d, 'unknown' if kind in ('memory', 'other') else self.bit_delta(b, t, tg), key=RANK.get)
            named[(kind, name)] = d
        return reads, named

    def expand(self, node, offs):
        """record the immediate inputs of node for the bits in offs (once per bit)."""
        new = sorted(set(offs) - node['expanded'])
        if not new:
            return []
        node['expanded'].update(new)
        wire = self.D.m['netnames'].get(node['reg'], {}).get('bits', [])
        bits = [wire[o] for o in new if o < len(wire)]
        comb, leaves = self.inputs(bits, node['t'], True)
        for name in self.forwarded(node):
            # an earlier blocking write in the same block that this statement reads: Yosys substitutes its
            # expression, so the netlist path does not pass through the variable's net; read the net here
            width = len(self.D.m['netnames'][name]['bits'])
            comb.setdefault((node['proc'], name), {}).update({o: 'data' for o in range(width)})
        tg = self.golden_time(node['t'])
        reads, named = self.classify_inputs(comb, leaves, node['t'], tg)
        for k, d in named.items():
            node['leaf_inputs'][k] = max(node['leaf_inputs'].get(k, 'same'), d, key=RANK.get)
        return reads

    def finish(self, node):
        """value, reference value and delta of the node's bits; input counts (recomputed: bits can grow)."""
        D, t = self.D, node['t']
        tg = self.golden_time(t)
        wire = D.m['netnames'].get(node['reg'], {}).get('bits', [])
        offs = sorted(o for o in node['offsets'] if o < len(wire))
        run = ''.join(D.bit(wire[o], t) for o in reversed(offs))
        ref = None
        if tg is not None:
            g = [self.golden_bit(node['reg'], o, tg) for o in reversed(offs)]
            ref = None if any(x is None for x in g) else ''.join(g)
        node.update(value_bits=run, ref_bits=ref, delta=compare(run, ref) if offs else 'unknown',
                    width=len(wire))
        vals = node['leaf_inputs'].values()
        node.update(inputs=len(node['leaf_inputs']), diff_inputs=sum(v == 'different' for v in vals),
                    unknown_inputs=sum(v == 'unknown' for v in vals))
        return node

    def cone(self, bits, t):
        """CombWrite nodes read directly by a write whose input bits are `bits` at sample time t: [(node, via)].

        Every node reached is expanded; node['children'] = {(child key, via)} records which CombWrite nodes it
        reads. Nodes are shared between writes through node_memo (keyed by variable, sample time and line)."""
        comb, _ = self.inputs(list(bits), t, False)
        direct, todo = [], []
        for (proc, reg), offs in comb.items():
            for via in ('data', 'control'):
                sel = [o for o, v in offs.items() if v == via]
                for node, nb in self.nodes_for(proc, reg, sel, t) if sel else ():
                    direct.append((node, via))
                    todo.append((node, nb))
        while todo:
            node, offs = todo.pop()
            for proc, reg, sel, via in self.expand(node, offs):
                for child, nb in self.nodes_for(proc, reg, sel, t):
                    node['children'].add((key_of(child), via))
                    todo.append((child, nb))
        return direct

    def reachable(self, direct):
        """all nodes reachable from the given nodes through children."""
        out, stack = {}, [n for n, _ in direct]
        while stack:
            n = stack.pop()
            k = key_of(n)
            if k in out:
                continue
            out[k] = n
            stack.extend(self.node_memo[ck] for ck, _ in n['children'])
        return out


def constants(lines):
    """name -> integer value of `parameter` / `localparam` declarations whose value is a plain literal."""
    out = {}
    text = re.sub(r'//[^\n]*', '', '\n'.join(lines))
    for m in re.finditer(r'\b(?:localparam|parameter)\b([^;]*);', text):
        for name, value in re.findall(r'(\w+)\s*=\s*([^,;]+)', m.group(1)):
            lit = LITERAL.fullmatch(value.strip())
            if lit:
                base, digits, dec = lit.groups()
                try:
                    out[name] = int(dec) if dec else int(digits.replace('_', ''), {'b': 2, 'd': 10, 'h': 16}[base.lower()])
                except ValueError:
                    pass
    return out


def key_of(node):
    return (node['reg'], node['t'], node['line'])


RANK = {'same': 0, 'unknown': 1, 'different': 2}
