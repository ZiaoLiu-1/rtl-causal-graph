"""Dynamic causal slice of one observed output value, over a Yosys word-level netlist + replayed waveform.

v3: the branch structure comes from the compiler, not from the source text. The flow dumps RTLIL before
`proc` (every if/case is a switch, every branch a case listing the register bits it assigns) and runs
`proc -noopt`, so every $mux keeps the canonical orientation (S=1 selects the case it was built for) and its
src attribute names the switch it came from.

Data dependence: follow the active mux input; a register jumps to its last *assignment* (an edge where its
always-block executed a statement that assigns that bit - writing the same value counts, unlike a waveform
value change); memory reads pair with the write that produced the word; other cells follow all their inputs.
Control dependence (k hops): at every active if/case mux, memory read (address) and memory write
(enable/address), also slice the deciding signal, with one hop less.
Omission faults: at the observation root a register is sliced through its D input one cycle earlier, so a
value that should have changed but was held still explains why it was held.
Statement attribution: the innermost taken branch on the active path that assigns the register bit (exact,
from RTLIL); the assignment line is searched only inside that branch's source range, outside nested branches.
A path that returns to the same bit through a ternary (`x <= c ? x : y`) is a hold, not an assignment.
Each register bit is followed on its own and bits are regrouped by (edge, statement), so bits of one register
that were assigned by different statements or at different times are not represented by bit 0.
Loop compression: a register bit assigned again and again by the same statement through the same path is
expanded once; the slice jumps to the latest earlier assignment that went another way. A read whose last
assignment was expanded with at least as many remaining control hops stops there."""
import re, bisect
from rtlmap import RtlMap

# flops with an asynchronous reset ($adff) or load ($aldff): traced. Others are not; the build warns about them.
ASYNC = ('$adff', '$aldff')
UNSUPPORTED_SEQ = ('$sdff', '$adffe', '$sdffe', '$aldffe', '$dffsr', '$dffsre', '$dlatch', '$adlatch', '$dlatchsr',
                   '$sdffce')
from rtlil import Process, Rtlil, parse_src

class Slicer:
    def __init__(self, D, rtl_text, rtlil_path, defines=(), hops=1, cap=20000, compress='instance'):
        self.D, self.hops, self.cap = D, hops, cap
        # loop compression. 'instance' (default): a read whose last assignment (bit, edge) was already expanded in
        # this slice with an equal or higher control budget adds nothing; a new assignment through an already expanded statement path is skipped and the
        # slice jumps to the latest earlier assignment that went another way. 'branch' (v3a, dev only): skip on
        # the statement path alone, even when that exact assignment was already expanded.
        self.compress = compress
        self.R = RtlMap(rtl_text, defines)
        self.P = Rtlil(rtlil_path)
        self.rng = {cn: parse_src(c['attributes'].get('src', '')) for cn, c in D.cells.items()}
        # proc muxes -> the switch they came from (None: an expression mux, i.e. a ternary)
        self.sw_of, self.ambiguous = {}, 0
        for cn, c in D.cells.items():
            if c['type'] in ('$mux', '$pmux'):
                cands = self.P.switches_for(c['attributes'].get('src', ''))
                self.ambiguous += len(cands) > 1
                self.sw_of[cn] = cands[0] if cands else None
        # memories: write ports per memory id (any number of memories, any number of ports)
        self.memwr = {}
        for cn, c in D.cells.items():
            if c['type'] in ('$memwr', '$memwr_v2'):
                self.memwr.setdefault(c['parameters'].get('MEMID'), []).append(cn)
        # register of each $dff: the public net whose bits all belong to this cell's Q (not an alias
        # concatenation such as bus = {..., flag, ...}); Q index -> bit offset in that net
        self.regname, self.regoff = {}, {}
        assigned = set(r for sw in self.P.switches for cs in sw.cases for r in cs.assigns)
        self.top_writes = {(reg, bit): proc for proc in self.P.processes
                           if 'posedge' in proc.syncs for reg, bits in proc.assigns.items() for bit in bits}
        assigned.update(reg for reg, _ in self.top_writes)
        for cn, c in D.cells.items():
            if c['type'] not in ('$dff', '$adff', '$aldff', '$sdff', '$dffe'): continue
            q = set(b for b in c['connections']['Q'] if not isinstance(b, str))
            best = None                                        # prefer the name the always-block assigns
            for n, v in D.m['netnames'].items():
                if n.startswith('$'): continue
                bs = [b for b in v['bits'] if not isinstance(b, str)]
                if bs and set(bs) <= q:
                    score = (n in assigned, len(bs))
                    if best is None or score > best[1]: best = (n, score)
            self.regname[cn] = best[0] if best else None
            if best:
                pos = {b: i for i, b in enumerate(D.m['netnames'][best[0]]['bits'])}
                self.regoff[cn] = [pos.get(b) for b in c['connections']['Q']]
        self.comb_outputs = {}
        self.aliases = {}
        self.alias_ports = {}
        self.forwarded_cache = {}
        self.comb_cache = {}
        self.branch_cache = {}
        for proc in self.P.processes:
            if 'always' not in proc.syncs:
                continue
            pending = [proc]
            variables = set()
            while pending:
                scope = pending.pop()
                variables.update(scope.assigns)
                pending.extend(case for switch in scope.switches for case in switch.cases)
            for reg in variables:
                wire = D.m['netnames'].get(reg, {})
                if not proc.switches and len(proc.references.get(reg, ())) == 1:
                    rhs = next(iter(proc.references[reg]))
                    bare = re.fullmatch(r'\\(\w+)', rhs)
                    if bare and proc.src:
                        bounds, skip = self.body(proc)
                        line = self.R.find_assign(reg, *bounds, skip, strict=True, blocking=True)
                        if line:
                            self.aliases[reg] = (line, bare.group(1))
                            continue
                for offset, bit in enumerate(wire.get('bits', [])):
                    if isinstance(bit, int):
                        self.comb_outputs.setdefault(bit, []).append((proc, reg, offset))
        if self.aliases:
            for name, ports in self.P.cell_connections.items():
                for port, spec in ports.items():
                    lines = self.referenced_aliases((spec,))
                    if lines:
                        self.alias_ports[name, port] = lines
        self.log = None                                      # set to [] to record (reg, bits, edge, line)
        self.walk_cache, self.vals_cache, self.al_cache, self.label_cache, self.sig_cache = {}, {}, {}, {}, {}
        self.parallel_case_conflicts = []
        self.unsupported_cells = {}        # cell type -> cells the slice reached and could not follow
        self.async_cache = {}

    # ---- structure helpers ----------------------------------------------------
    def width(self, c):
        W = c['parameters']['WIDTH']; return int(W, 2) if isinstance(W, str) else W

    def pmux_k(self, c, t, case=None):
        sv = [self.D.bit(x, t) for x in c['connections']['S']]
        if sv.count('1') > 1:
            self.parallel_case_conflicts.append((c.get('attributes', {}).get('src', ''), t, sv.count('1')))
        # parallel_case produces a pmux with no RTL priority; when more than
        # one item matches, choose the input associated with the first RTL item.
        if case and case.signal_labels and sv.count('1') > 1:
            selector = self.sig_bits(case.switch.sig)
            labels = [self.sig_bits(label) for label in case.labels]
            def matches(bit):
                if selector == ['1'] and [bit] in labels:
                    return True
                driver = self.D.driver.get(bit)
                if driver is None:
                    return False
                gate = self.D.cells[driver[0]]
                conn = gate['connections']
                if gate['type'] in ('$eq', '$eqx'):
                    return ((conn['A'] == selector and conn['B'] in labels) or
                            (conn['B'] == selector and conn['A'] in labels))
                if gate['type'] in ('$reduce_or', '$or', '$logic_or'):
                    return any(matches(b) for port in ('A', 'B') for b in conn.get(port, []))
                return False
            for i, bit in enumerate(c['connections']['S']):
                if sv[i] == '1' and matches(bit):
                    return i
        return sv.index('1') if '1' in sv else None

    def pmux_candidates(self, conn, t):
        """Candidate ports for an unresolved lowered select, or None for known selects."""
        selects = [self.D.bit(bit, t) for bit in conn['S']]
        if all(side in ('0', '1') for side in selects):
            return None
        return ([None] if '1' not in selects else []) + [
            i for i, side in enumerate(selects) if side != '0'
        ]

    def const_values(self, b):
        """values a case-select bit compares against ($eq with a constant, possibly OR-ed)."""
        if b in self.vals_cache: return self.vals_cache[b]
        D, out = self.D, None
        if not isinstance(b, str) and b not in D.inputs and b in D.driver:
            cn = D.driver[b][0]; c = D.cells[cn]; ty = c['type']; conn = c['connections']
            if ty in ('$eq', '$eqx'):
                for p in ('A', 'B'):
                    if all(isinstance(x, str) for x in conn[p]) and all(x in '01' for x in conn[p]):
                        out = [int(''.join(reversed(conn[p])), 2)]
            elif ty in ('$logic_or', '$or', '$reduce_or', '$reduce_bool'):
                acc = []
                for p, dirn in c['port_directions'].items():
                    if dirn == 'input':
                        for x in conn[p]:
                            v = self.const_values(x)
                            if v: acc += v
                out = acc or None
        self.vals_cache[b] = out
        return out

    def case_of_select(self, sw, sbit):
        """the case a proc mux select bit stands for (S=1 means that case was taken)."""
        if sw.is_if: return next(c for c in sw.cases if not c.is_default)
        vals = self.const_values(sbit)
        return sw.case_for(vals) if vals else None

    def sig_bits(self, spec):
        """netlist bits (lsb first) of an RTLIL sigspec such as `\\instruction [15:12]`, `$ne$f.v:147$69_Y`
        or `{ \\a \\b [3] }`; None if a part cannot be found (opt_clean may have renamed a temporary wire,
        then the cell that drives it is used instead)."""
        if spec in self.sig_cache: return self.sig_cache[spec]
        toks = re.findall(r"\{|\}|\[\d+(?::\d+)?\]|\d+'[01xz\-]+|[\\$][^\s\[\]{}]+(?:\[\d+(?::\d+)?\])?(?=\s|$|\})", spec)
        parts, out = [], []                                  # parts: list of bit lists, MSB part first
        i = 0
        while i < len(toks):
            tk = toks[i]; i += 1
            if tk in '{}': continue
            if tk[0].isdigit():
                w, bits = tk.split("'"); parts.append(list(reversed(bits))); continue
            name = tk[1:] if tk[0] == '\\' else tk
            bits = None
            if name in self.D.m['netnames']:
                bits = list(self.D.m['netnames'][name]['bits'])
            elif name.endswith('_Y') and name[:-2] in self.D.cells:
                bits = list(self.D.cells[name[:-2]]['connections']['Y'])
            if bits is None:
                self.sig_cache[spec] = None; return None
            if i < len(toks) and toks[i].startswith('['):
                rg = toks[i][1:-1].split(':'); i += 1
                hi = int(rg[0]); lo = int(rg[1]) if len(rg) > 1 else hi
                bits = bits[lo:hi + 1]
            parts.append(bits)
        for p in reversed(parts): out += p
        self.sig_cache[spec] = out or None
        return self.sig_cache[spec]

    def label_value(self, spec, t):
        bits = self.sig_bits(spec)
        if bits:
            return ''.join(self.D.bit(b, t) for b in reversed(bits))
        driver = self.P.label_drivers.get(spec)
        if driver is None:
            return None
        celltype, _, ports = driver
        values = []
        for port in ('A','B'):
            if port in ports:
                word = self.label_value(ports[port], t)
                value = (None if word is None else '1' if '1' in word else
                         '0' if all(ch=='0' for ch in word) else 'x')
                values.append(value)
        if celltype == '$logic_not':
            return {'0':'1','1':'0','x':'x',None:None}[values[0]]
        decisive = '0' if celltype == '$logic_and' else '1'
        if decisive in values:
            return decisive
        if None in values:
            return None
        return 'x' if 'x' in values else values[0]

    def case_at(self, sw, t):
        """the branch of switch sw that executes at time t, from the value of its switch signal (Verilog
        semantics: first matching item, else default). Signal labels compare exact four-state values."""
        bits = self.sig_bits(sw.sig)
        if not bits: return None
        v = ''.join(self.D.bit(b, t) for b in reversed(bits))
        if any(ch not in '01' for ch in v) and not any(c.signal_labels for c in sw.cases):
            return None  # preserve the original constant-only switch fallback
        for c in sw.cases:
            for p, label in c.comparisons:
                if p is None:
                    p = self.label_value(label, t)
                    if p is None:
                        return None  # cannot rule out an earlier matching label
                p = p[-len(v):].rjust(len(v), '0')
                if all(pc == '-' or pc == vc for pc, vc in zip(p, v)):
                    return c
        return sw.default if sw.default is not None else False

    def taken(self, cn, t):
        """(side, taken case or None, certain) for proc/expression mux cn at time t. For S=0 / no pmux select the
        taken branch is the default if the switch has one: a branch that does not assign the signal is either
        not represented in this mux (then it does not matter here) or, when a default exists that assigns it,
        Yosys puts every branch into the mux. `certain` says whether the case is known for the label line."""
        c = self.D.cells[cn]; conn = c['connections']; sw = self.sw_of.get(cn)
        if sw is not None:                                   # exact: evaluate the switch signal itself
            cs = self.case_at(sw, t)
            if cs is not None:
                side = self.D.bit(conn['S'][0], t) if c['type'] == '$mux' else self.pmux_k(c, t, cs)
                return side, (cs or None), True
        if c['type'] == '$mux':
            s = self.D.bit(conn['S'][0], t)
            if sw is None: return s, None, False
            if s == '1': return s, self.case_of_select(sw, conn['S'][0]), True
            listed = 1
        else:
            s = self.pmux_k(c, t)
            if sw is None: return s, None, False
            if s is not None: return s, self.case_of_select(sw, conn['S'][s]), True
            listed = len(conn['S'])
        nd = sum(1 for x in sw.cases if not x.is_default)
        return s, sw.default, (sw.is_if or listed >= nd)

    def label_line(self, case):
        """source line of a case-statement label (None for if-branches)."""
        if case is None or case.switch.is_if or not case.switch.src: return None
        key = case.key()
        if key not in self.label_cache:
            items = self.R.case_items(case.switch.src[0])
            if case.is_default:
                hit = next(((ln, reg) for v, ln, reg in items if v is None), None)
            elif case.signal_labels:
                # Match simple names to entire source label expressions. For
                # generated expressions the producing cell locates the label.
                hit = self.signal_label_line(case, items)
            else:
                vs = set(v for v in case.values if v is not None)
                hit = next(((ln, reg) for v, ln, reg in items if v and vs & set(v)), None)
            self.label_cache[key] = hit
        return self.label_cache[key]

    def signal_label_line(self, case, items):
        for label in case.signal_labels:
            if label.startswith('\\'):
                name = ''.join(label[1:].split())
                for values, ln, region in items:
                    if values and name in values:
                        return ln, region
            elif label.startswith('$'):
                cell = self.D.cells.get(label.removesuffix('_Y'))
                if cell:
                    src = parse_src(cell['attributes'].get('src'))
                else:
                    driver = self.P.label_drivers.get(label)
                    src = driver[1] if driver else None
                if src:
                    for _, ln, region in items:
                        if ln == src[0]:
                            return ln, region
        return None

    def body(self, case):
        """source lines (lo, hi) of a branch, and the lines of the if/case nested in it."""
        sw = case.switch
        if isinstance(case, Process):
            skip = {ln for child in case.switches if child.src
                    for ln in range(child.src[0], child.src[2]+1)}
            return (case.src[0], case.src[2]) if case.src else None, skip
        rg = sw.body(case)
        if rg is None:
            it = self.label_line(case)
            rg = it[1] if it else None
        skip = set()
        for n in case.switches:
            if n.src: skip.update(range(n.src[0], n.src[2] + 1))
        return rg, skip

    def regbit(self, cn, i):
        offs = self.regoff.get(cn)
        return self.regname.get(cn), (offs[i] if offs and i < len(offs) and offs[i] is not None else i)

    def assign_line(self, reg, dec):
        """the line of the statement behind decision dec = (case key, case, inner mux decision). Cached."""
        if dec is None: return None
        key = (reg, dec[0], dec[2])
        if key not in self.al_cache:
            case, inner = dec[1], dec[2]
            line = None
            if case is not None:
                rg, skip = self.body(case)
                if rg:
                    root = isinstance(case, Process)
                    line = self.R.find_assign(reg, *rg, skip, strict=root, blocking=reg in case.blocking)
                    if root and line is None:
                        line = self.R.find_assign(reg, *rg, skip, strict=True, blocking=True)
            elif inner is not None and inner[1] != 'unknown':  # assignment outside any if/case
                r = self.rng.get(inner[0])
                if r: line = self.R.find_assign(reg, max(1, r[0] - 3), r[0])
            self.al_cache[key] = line
        return self.al_cache[key]

    def forwarded_lines(self, case, reg, line):
        """Earlier blocking writes read in the same straight-line branch as this write.

        Yosys substitutes the RHS of a blocking write directly into subsequent
        reads. Recover those statement lines even if the temporary wire is gone.
        """
        key = (case, reg, line)
        if key in self.forwarded_cache:
            return self.forwarded_cache[key]
        lines = set()
        if case.blocking or isinstance(case, Process):
            inputs = self.R.assignment_reads(reg, line)
            potential = inputs & case.assigns.keys()
            bounds, skip = self.body(case)
            if bounds and potential:
                for name in potential:
                    for ln in range(line-1, bounds[0]-1, -1):
                        if ln in skip:
                            continue
                        if self.R.find_assign(name, ln, ln, strict=True, blocking=True):
                            lines.add(ln)
                            lines.update(self.forwarded_lines(case, name, ln))
                            break
        self.forwarded_cache[key] = lines
        return lines

    def referenced_aliases(self, specs):
        """Recover source identity of aliases that share the same synthesized wire."""
        lines = set()
        for spec in specs:
            for name in re.findall(r'(?:^|\s)\\([^\s\[\]{}]+)', spec):
                while name in self.aliases:
                    line, name = self.aliases[name]
                    if line in lines:
                        break
                    lines.add(line)
        return lines

    def comb_line(self, proc, reg, bit, t):
        """Resolve the active assignment in a combinational process at this sample."""
        key = (proc, reg, bit, t)
        if key in self.comb_cache:
            return self.comb_cache[key]

        def selected(scope):
            # Later RTLIL switches override earlier switches in the same scope.
            for switch in reversed(scope.switches):
                branch_key = (switch, t)
                if branch_key not in self.branch_cache:
                    self.branch_cache[branch_key] = self.case_at(switch, t)
                case = self.branch_cache[branch_key]
                if case:
                    owner = selected(case)
                    if owner is not None:
                        return owner
            return scope if scope.assigns_bit(reg, bit) else None

        owner = selected(proc)
        line = None
        if owner is not None:
            if owner is not proc:
                bounds, skip = self.body(owner)
                if bounds:
                    line = self.R.find_assign(reg, *bounds, skip, strict=True, blocking=True)
            if line is None and proc.src:
                # proc may move a Verilog unconditional default into a generated
                # case with no corresponding source body. Search the enclosing
                # process outside its switch bodies for the original statement.
                bounds, skip = self.body(proc)
                line = self.R.find_assign(reg, *bounds, skip, strict=True, blocking=True)
        aliases = ()
        if self.aliases and owner is not None:
            aliases = self.referenced_aliases(owner.references.get(reg, ()))
        result = (line, aliases)
        self.comb_cache[key] = result
        return result

    def walk(self, cn_dff, b, t, i0):
        """follow the active mux chain from D bit b (bit i0 of register cn_dff) at time t.
        returns (dec, own): dec = (case key, case, innermost mux decision) where case is the innermost taken
        branch that assigns this register bit (None when nothing assigned it); own = the value is this
        register's own bit kept (a hold). Only the SAME bit counts: in a shift register D[k] comes from Q[k-1]."""
        key = (cn_dff, b, t, i0)
        if key in self.walk_cache: return self.walk_cache[key]
        D, inner, own, expr, path = self.D, None, False, False, []
        for _ in range(96):
            if isinstance(b, str) or b in D.inputs or b not in D.driver: break
            cn, port, i = D.driver[b]; c = D.cells[cn]; ty = c['type']; conn = c['connections']
            if cn == cn_dff:
                own = (i == i0); break
            if ty == '$mux':
                s, case, _ = self.taken(cn, t); inner = (cn, s)
                if s not in ('0', '1'):
                    ba, bb = conn['A'][i], conn['B'][i]
                    # Equal arms can establish a held value while leaving its source ambiguous.
                    q = D.cells[cn_dff]['connections']['Q'][i0]
                    own = q in (ba, bb) and D.bit(ba, t) == D.bit(bb, t)
                    break
                if self.sw_of.get(cn) is None: expr = True
                else: path.append(case)
                b = conn['B' if s == '1' else 'A'][i]
            elif ty == '$pmux':
                if self.pmux_candidates(conn, t) is not None:
                    inner = (cn, 'unknown')
                    break
                k, case, _ = self.taken(cn, t); inner = (cn, k); W = self.width(c)
                if self.sw_of.get(cn) is None: expr = True
                else: path.append(case)
                b = conn['A'][i] if k is None else conn['B'][k * W + i]
            else:
                break
        reg, off = self.regbit(cn_dff, i0)
        stmt = next((cs for cs in reversed(path) if cs is not None and cs.assigns_bit(reg, off)), None)
        if stmt is None:
            stmt = self.top_writes.get((reg, off))
            info = self.async_info(cn_dff) if D.cells[cn_dff]['type'] in ASYNC else None
            if info and info['normal'] is not None and info['normal'].assigns_bit(reg, off):
                stmt = info['normal']                          # Yosys took the reset branch out of D
        if own and stmt is not None and not expr: own = False      # an explicit `x <= x` statement ran
        if own: stmt = None
        dec = ((stmt.key() if stmt else None), stmt, inner)
        self.walk_cache[key] = (dec, own)
        return dec, own

    def async_info(self, cn):
        """Asynchronous reset or load of a flop ($adff, $aldff): its control bit, active level, the source
        line of the `if` that tests it, and the branches of that `if` (override, normal). Cached."""
        if cn in self.async_cache:
            return self.async_cache[cn]
        c = self.D.cells[cn]
        port, pol = ('ARST', 'ARST_POLARITY') if c['type'] == '$adff' else ('ALOAD', 'ALOAD_POLARITY')
        level = '1' if str(c['parameters'].get(pol, '1')).lstrip('0') else '0'
        info = dict(bit=c['connections'][port][0], level=level, line=None, override=None, normal=None)
        # the always block: the process whose source range is the flop's (Yosys gives the flop the block's src)
        rg = self.rng.get(cn)
        proc = next((p for p in self.P.processes if rg and p.src and p.src[0] == rg[0] and p.src[2] == rg[2]
                     and p.switches), None)
        sw = next((x for x in proc.switches if x.cases), None) if proc is not None else None
        if sw is not None:
            # Yosys accepts an asynchronous reset only as the first `if` of the block. Which branch is the
            # reset: the one taken when the switch signal equals the active level, when that signal is the
            # control bit itself; else (a negation such as `!rst_n`, removed from the netlist) the `if` arm.
            bits = self.sig_bits(sw.sig)
            arm = next((x for x in sw.cases if not x.is_default), None)
            other = next((x for x in sw.cases if x is not arm), None)
            if bits == [info['bit']] and arm is not None and level not in ''.join(arm.patterns):
                arm, other = other, arm
            info.update(line=(arm.src[0] if arm is not None and arm.src and sw.is_if else sw.src[0] if sw.src else None),
                        override=arm, normal=other)
        self.async_cache[cn] = info
        return info

    def async_time(self, cn, k):
        """A sample time at which the asynchronous control of flop cn is active between edge k and edge
        k+1 (just before edge k, or just before edge k+1), or None. Pulses that cover neither sample are
        not seen: the waveform is read at clock-edge samples."""
        info = self.async_info(cn)
        E = self.D.edges
        for tm in (E[k] - 1, E[k + 1] - 1 if k + 1 < len(E) else E[k] + 1):
            if self.D.bit(info['bit'], tm) == info['level']:
                return tm
        return None

    def async_dec(self, cn, i):
        """decision for an asynchronous override of bit i of flop cn: the reset (or load) branch."""
        case = self.async_info(cn)['override']
        return ((case.key() if case is not None else None), case, ('async', cn))

    def last_assignment(self, cn, i, k, root, branch_seen, hops):
        """(edge index, dec, own) of the assignment that explains bit i of register cn sampled before edge k+1."""
        dbit = self.D.cells[cn]['connections']['D'][i]
        overridable = self.D.cells[cn]['type'] in ASYNC
        if root:
            if overridable and self.async_time(cn, k) is not None:
                return k, self.async_dec(cn, i), False
            dec, own = self.walk(cn, dbit, self.D.edges[k] - 1, i)
            return k, dec, own
        while k >= 0:                                          # last assignment, loop-compressed
            if overridable and self.async_time(cn, k) is not None:
                dec, own = self.async_dec(cn, i), False
            else:
                dec, own = self.walk(cn, dbit, self.D.edges[k] - 1, i)
            inner = dec[2]
            ambiguous_hold = (own and inner is not None and inner[1] not in ('0', '1')
                              and self.D.cells[inner[0]]['type'] == '$mux')
            if not own or ambiguous_hold:
                if self.compress == 'instance' and (cn, i, k) in self.expanded:
                    # The caller can attach the edge to the existing event
                    # even when its dependencies need no further expansion.
                    return k, dec, own
                prev = branch_seen.get((cn, i, dec))
                if prev is None or k > prev[0] or hops > prev[1]:
                    return k, dec, own
            k -= 1
        return -1, None, True

    # ---- slicing --------------------------------------------------------------
    def slice(self, bits, t, record=False, signal=None):
        """lines in the dynamic slice of `bits` sampled at time t. With record=True the traversal is also kept
        as a graph in self.G (nodes: what was visited, edges: parent -> child with 'data' or 'control'),
        without changing what is visited; causal_events() turns it into register-level events."""
        D = self.D
        lines, seen, branch_seen = set(), set(), {}
        self.expanded = {}                                     # maximum control budget used for each (cell, bit, edge)
        G = self.G = dict(nodes={}, edges=set(), root=0) if record else None
        if record: G['nodes'][0] = dict(kind='root', t=t, bits=list(bits), lines=[])
        def node(key, parent, dep, **info):
            """id of the graph node for key, adding the edge parent -> node (dep: 'data' or 'control')."""
            if G is None: return None
            if key not in G['nodes']: G['nodes'][key] = dict(lines=[], **info)
            if parent is not None and parent != key: G['edges'].add((parent, key, dep))
            return key
        expanded_nodes = {}  # previously recorded bit instances, keyed like self.expanded
        event_budgets = {}    # exact bit groups of register events and matching memory writes
        def expand_event(key, hops, nid):
            if hops <= event_budgets.get(key, -1):
                return False
            event_budgets[key] = hops
            if G is not None:
                G['nodes'][nid]['hops'] = hops
            return True

        def touch(nid, ln, role):
            lines.add(ln)
            if G is not None: G['nodes'][nid]['lines'].append((ln, role))
        if self.aliases:
            if signal is None:
                ports = [p for p, info in D.m['ports'].items()
                         if info['direction'] == 'output' and set(bits) <= set(info['bits'])]
                signal = ports[0] if len(ports) == 1 else None
            if signal in self.aliases:
                for line in self.referenced_aliases(('\\' + signal,)):
                    touch(0, line, 'assign')
        stack = [(list(bits), t, self.hops, True, 0 if record else None, 'data')]
        budget, self.truncated = self.cap, False
        while stack:
            if budget <= 0:
                self.truncated = True; break
            budget -= 1
            bits, t, hops, root, parent, via = stack.pop()
            groups, inputs = {}, {}
            for b in bits:
                for proc, reg, offset in self.comb_outputs.get(b, ()):
                    line, aliases = self.comb_line(proc, reg, offset, t)
                    for alias_line in aliases:
                        touch(parent, alias_line, 'assign')
                    if line is not None:
                        touch(parent, line, 'assign')
                if record and b in D.inputs:
                    signal, offset = D.inputs[b]
                    inputs.setdefault(signal, set()).add(offset)
                if isinstance(b, str) or b in D.inputs or b not in D.driver: continue
                groups.setdefault(D.driver[b][:2], []).append(b)
            for signal, offsets in inputs.items():
                offsets = tuple(sorted(offsets))
                node(('input', signal, offsets, t), parent, via, kind='input',
                     signal=signal, bits=list(offsets), t=t)
            for (cn, port), gb in groups.items():
                c = D.cells[cn]; ty = c['type']; conn = c['connections']
                idx = sorted(set(D.driver[b][2] for b in gb))
                r = self.rng.get(cn)
                if ty in UNSUPPORTED_SEQ:
                    self.unsupported_cells.setdefault(ty, set()).add(cn)
                    if G is not None:
                        node((cn, tuple(idx), t, 'unsupported_seq'), parent, via,
                             kind='unsupported_seq', cell=cn, cell_type=ty,
                             reg=self.regname.get(cn) or D.bitname.get(gb[0], ('?', 0))[0],
                             bits=idx, t=t, hops=hops)
                    continue
                if ty in ('$dff', '$dffe') + ASYNC:
                    reg = self.regname.get(cn) or D.bitname.get(gb[0], ('?', 0))[0]
                    k0 = bisect.bisect_right(D.edges, t) - 1
                    if k0 < 0: continue
                    sub = {}                                   # bits regrouped by (edge, statement, hold)
                    for i in idx:
                        k, dec, own = self.last_assignment(cn, i, k0, root, branch_seen, hops)
                        if k < 0: continue                     # never assigned: initial value
                        sub.setdefault((k, dec, own), []).append(i)
                    for (k, dec, own), ii in sub.items():
                        if not root and self.compress == 'instance':
                            needed = set(ii)
                            remaining = []
                            for i in ii:
                                prior = expanded_nodes.get((cn, i, k))
                                if (prior is None or event_budgets[prior] < hops
                                        or not needed.issuperset(prior[1])):
                                    remaining.append(i)
                                elif record and parent != prior:
                                    G['edges'].add((parent, prior, via))
                            ii = remaining
                            if not ii:
                                continue
                        tw = D.edges[k] - 1
                        key = (cn, tuple(ii), tw)
                        nid = node(key, parent, via, kind='hold' if own else 'assign', cell=cn, reg=reg, bits=ii,
                                   k=k, hops=hops)
                        if own or self.compress == 'instance':
                            if not expand_event(key, hops, nid):
                                continue
                        elif key in seen:
                            continue
                        seen.add(key)
                        if not own:
                            for i in ii:
                                prev_bs = branch_seen.get((cn, i, dec))
                                branch_seen[(cn, i, dec)] = (max(k, prev_bs[0]), max(hops, prev_bs[1])) if prev_bs else (k, hops)
                                self.expanded[cn, i, k] = max(hops, self.expanded.get((cn, i, k), -1))
                                expanded_nodes[cn, i, k] = key
                            al = self.assign_line(reg, dec)
                            if al:
                                touch(nid, al, 'assign')
                                if dec[1] is not None:
                                    for forwarded in self.forwarded_lines(dec[1], reg, al):
                                        touch(nid, forwarded, 'assign')
                            if self.aliases and dec[1] is not None:
                                for line in self.referenced_aliases(dec[1].references.get(reg, ())):
                                    touch(nid, line, 'assign')
                            if self.log is not None: self.log.append((reg, tuple(ii), k, al))
                        if ty in ASYNC:
                            # asynchronous reset / load: its signal is a control cause of every write, and an
                            # override takes its value from the constant (reset) or the AD input (load)
                            info = self.async_info(cn)
                            override = dec is not None and dec[2] == ('async', cn)
                            if override and G is not None:
                                G['nodes'][nid]['async'] = True    # the value is the reset / load, not D
                            if info['line']:
                                touch(nid, info['line'], 'decision')
                            if hops > 0:
                                tc = self.async_time(cn, k) if override else tw
                                stack.append(([info['bit']], tc, hops - 1, False, nid, 'control'))
                            if override:
                                if ty == '$aldff':
                                    stack.append(([conn['AD'][i] for i in ii], self.async_time(cn, k), hops,
                                                  False, nid, 'data'))
                                continue
                        stack.append(([conn['D'][i] for i in ii], tw, hops, False, nid, 'data'))
                    continue
                mk = (cn, tuple(idx) if ty in ('$mux', '$pmux', '$memrd', '$memrd_v2') else None, t, hops, root)
                nid = node(mk, parent, via, kind='comb', cell=cn, bits=idx, t=t, hops=hops, root=root)
                if mk in seen: continue
                seen.add(mk)
                if ty in ('$mux', '$pmux'):
                    candidates = self.pmux_candidates(conn, t) if ty == '$pmux' else None
                    s, case, certain = self.taken(cn, t) if candidates is None else ('unknown', None, False)
                    ambiguous = candidates is not None or (ty == '$mux' and s not in ('0', '1'))
                    sw = self.sw_of.get(cn)
                    if sw is not None and sw.src:              # the if / case statement that decided
                        ln = sw.src[0]
                        if sw.is_if:
                            c1 = next(x for x in sw.cases if not x.is_default)
                            ln = c1.src[0] if c1.src else ln
                        touch(nid, ln, 'decision')
                        if certain and not ambiguous:
                            it = self.label_line(case)
                            if it: touch(nid, it[0], 'label')
                    elif r:
                        touch(nid, r[0], 'select')
                    if G is not None:
                        G['nodes'][nid].update(side=s, switch=sw)
                        if ambiguous:
                            G['nodes'][nid]['ambiguous_select'] = True
                    if self.aliases:
                        refs = [sw.sig] if sw is not None and hops > 0 else []
                        for line in self.referenced_aliases(refs):
                            touch(nid, line, 'assign')
                        ports = ['S'] if hops > 0 else []
                        takes_b = (s == '1') if ty == '$mux' else (s is not None)
                        ports.extend(['A', 'B'] if ambiguous else ['B' if takes_b else 'A'])
                        for port in ports:
                            for line in self.alias_ports.get((cn, port), ()):
                                touch(nid, line, 'assign')
                    if ty == '$mux':
                        if hops > 0: stack.append(([conn['S'][0]], t, hops - 1, root, nid, 'control'))
                        if s in ('0', '1'):
                            stack.append(([conn['B' if s == '1' else 'A'][i] for i in idx], t, hops, root, nid, 'data'))
                        else:
                            arms = [conn[port][i] for port in ('A', 'B') for i in idx]
                            stack.append((arms, t, hops, root, nid, 'data'))
                    else:
                        W = self.width(c)
                        if hops > 0:
                            selectors = conn['S'] if ambiguous or s is None else [conn['S'][s]]
                            stack.append((list(selectors), t, hops - 1, root, nid, 'control'))
                        for side in candidates if candidates is not None else [s]:
                            arm = [conn['A'][i] if side is None else conn['B'][side * W + i] for i in idx]
                            stack.append((arm, t, hops, root, nid, 'data'))
                elif ty in ('$memrd', '$memrd_v2'):
                    if r: touch(nid, r[0], 'read')
                    if hops > 0: stack.append((list(conn['ADDR']), t, hops - 1, root, nid, 'control'))
                    addr = D.word(conn['ADDR'], t)
                    if not isinstance(addr, int):
                        if record: G['nodes'][nid]['address_unresolved'] = True
                        continue  # matching two unknown bit strings does not establish a location
                    ports = self.memwr.get(c['parameters'].get('MEMID'), [])
                    remaining = set(idx)
                    for k in range(bisect.bisect_right(D.edges, t) - 1, -1, -1):
                        s_ = D.edges[k] - 1
                        for wr in ports:
                            wc = D.cells[wr]['connections']
                            write_addr = D.word(wc['ADDR'], s_)
                            unknown_address = isinstance(write_addr, str)
                            if unknown_address:
                                target = f'{addr:0{len(write_addr)}b}'
                                if len(target) != len(write_addr) or any(
                                    c in '01' and c != bit for c, bit in zip(write_addr, target)
                                ):
                                    continue
                            elif write_addr != addr:
                                continue
                            writers = {}
                            for i in sorted(remaining):
                                enable = D.bit(wc['EN'][i], s_)
                                if enable == '0':
                                    continue
                                ambiguity = ('unknown_address' if unknown_address else
                                             'unknown_enable' if enable != '1' else None)
                                writers.setdefault(ambiguity, []).append(i)
                            for ambiguity, written in writers.items():
                                if ambiguity is None:
                                    remaining.difference_update(written)
                                key = ('mem', wr, tuple(written), s_)
                                mid_ = node(key, nid, 'data', kind='mem', cell=wr, bits=written, t=s_,
                                            addr=addr, k=k, hops=hops)
                                if record and ambiguity:
                                    G['nodes'][mid_]['ambiguous_write'] = ambiguity
                                if expand_event(key, hops, mid_):
                                    if self.rng.get(wr): touch(mid_, self.rng[wr][0], 'mem_write')
                                    if hops > 0:
                                        stack.append(([wc['EN'][i] for i in written], s_, hops - 1, False, mid_, 'control'))
                                        stack.append((list(wc['ADDR']), s_, hops - 1, False, mid_, 'control'))
                                    stack.append(([wc['DATA'][i] for i in written], s_, hops, False, mid_, 'data'))
                        if not remaining:
                            break
                    if record and remaining:
                        # Requested bits with no definite write in the recorded history.
                        G['nodes'][nid]['unwritten_bits'] = sorted(remaining)
                elif ty == '$shiftx' and c['parameters'].get('B_SIGNED', 0) in (0, '0', '00000000000000000000000000000000'):
                    # variable bit-select x[i]: only the selected bits are data, the index is a control decision
                    if r: touch(nid, r[0], 'index')
                    sh = D.word(conn['B'], t)
                    if hops > 0: stack.append((list(conn['B']), t, hops - 1, root, nid, 'control'))
                    if isinstance(sh, int):
                        stack.append(([conn['A'][sh + i] for i in idx if sh + i < len(conn['A'])], t, hops, root, nid, 'data'))
                    else:
                        stack.append((list(conn['A']), t, hops, root, nid, 'data'))
                else:   # arithmetic / comparison / logic: follow every input
                    if r: touch(nid, r[0], 'expr')
                    ins = []
                    for p, dirn in c.get('port_directions', {}).items():
                        if dirn == 'input':
                            ins += list(conn[p])
                            for line in self.alias_ports.get((cn, p), ()):
                                touch(nid, line, 'assign')
                    stack.append((ins, t, hops, root, nid, 'data'))
        return lines
