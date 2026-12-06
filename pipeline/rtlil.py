"""Branch structure of always-blocks, read from Yosys RTLIL dumped *before* `proc`
(`read_verilog; hierarchy; write_rtlil pre.il`). There every if/case is still a `switch` with its source range,
every branch a `case` with its compare values and the register bits it assigns directly
(`assign $0\\reg[W-1:0] [slice] <rhs>`). `proc -noopt` later turns each switch into $mux/$pmux cells whose src
attribute ends with the switch's src, so a mux can be traced back to the exact if/case it came from.
This replaces guessing that structure from the source text (and the `!`-absorption heuristic)."""
import re

SRC = re.compile(r'(\d+)\.(\d+)-(\d+)\.(\d+)')
LHS = re.compile(r'\$\d+\\([^\s\[{}]+)\[(\d+):(\d+)\](?:\s+\[(\d+)(?::(\d+))?\])?')
CONST = re.compile(r"(\d+)'([01xz\-]+)")

def constant_pattern(label):
    match = CONST.fullmatch(label)
    if match:
        return match[2]
    # Yosys also prints an unsized (32-bit signed) RTLIL integer in decimal.
    if re.fullmatch(r'-?\d+', label):
        return format(int(label) & 0xffffffff, '032b')
    return None

def parse_src(text):
    """first real range (line > 0, non-empty) of a src attribute, as (l0, c0, l1, c1)."""
    for m in SRC.finditer(text or ''):
        a = tuple(int(x) for x in m.groups())
        if a[0] > 0 and (a[0], a[1]) != (a[2], a[3]): return a
    return None

def src_parts(text):
    """the ranges of a src attribute without file names: 'f.v:1.2-3.4|f.v:5.6-7.8' -> ['1.2-3.4', '5.6-7.8']"""
    return [p.rsplit(':', 1)[-1] for p in (text or '').split('|') if p]

class Case:
    def __init__(self, switch, labels, src, index):
        self.switch, self.labels, self.src, self.index = switch, labels, src, index
        self.comparisons = [(constant_pattern(label), label) for label in labels]
        self.patterns = [p for p, _ in self.comparisons if p is not None]
        self.signal_labels = [label for p, label in self.comparisons if p is None]
        self.assigns = {}          # reg -> set of bit offsets assigned directly by this branch
        self.references = {}       # public wires read by each direct RTLIL assignment
        self.blocking = set()      # named destinations represented by numbered branch temporaries
        self.switches = []         # nested if/case inside this branch
    @property
    def is_default(self): return not self.labels
    @property
    def values(self):
        """compare values as ints (None for a wildcard pattern)."""
        return [int(p, 2) if all(ch in '01' for ch in p) else None for p in self.patterns]
    def assigns_bit(self, reg, bit): return bit in self.assigns.get(reg, ())
    def key(self): return (self.switch.index, self.index)
    def __repr__(self):
        return f"Case({','.join(self.labels) or 'default'} of {self.switch})"

class Process(Case):
    """Direct statements, switches and sync rules of one elaborated process."""
    def __init__(self, index, src):
        super().__init__(None, [], src, index)
        self.syncs = set()

    def key(self):
        return ('process', self.index)


class Switch:
    def __init__(self, parent, sig, srctext, index):
        self.parent, self.sig, self.srctext, self.index = parent, sig, srctext, index
        self.src = parse_src(srctext)
        self.cases = []
    @property
    def default(self): return next((c for c in self.cases if c.is_default), None)
    @property
    def is_if(self):
        nd = [c for c in self.cases if not c.is_default]
        return len(nd) == 1 and nd[0].labels == ["1'1"]
    def case_for(self, values):
        """the non-default case whose compare values cover `values` (ints)."""
        vs = set(values)
        for c in self.cases:
            if not c.is_default and vs and vs <= set(v for v in c.values if v is not None): return c
        return None
    def body(self, case):
        """source lines (lo, hi) of a branch of an if: from the end of the condition to the `else`, or from the
        `else` to the end of the if. None for a case-statement item (located by the caller from the labels)."""
        if not self.is_if or not self.src: return None
        d = self.default
        if case.is_default:
            return (case.src[0], self.src[2]) if case.src else None
        hi = d.src[0] if d is not None and d.src else self.src[2]
        return ((case.src[2] if case.src else self.src[0]), hi)
    def __repr__(self):
        return f"Switch#{self.index}({self.sig} @{self.src[0] if self.src else '?'})"

TWINE = re.compile(r'^\s*(root|suffix)\s+(\d+)\s+(?:(\d+)\s+)?"((?:[^"\\]|\\.)*)"\s*$')
REF = re.compile(r'\$(pub|priv)@(\d+)')

def readable_lines(path):
    """lines of an RTLIL file with human-readable names. Yosys >= 0.6x writes a `metadata twines` table and
    refers to every name as $pub@N / $priv@N (unless `write_rtlil -readable`); rebuild the names from the
    table (`root N "name"`, `suffix N parent "tail"`) so both formats parse the same way."""
    with open(path) as _rf:
        text = _rf.read().split('\n')
    names, in_meta = {}, False
    for ln in text:
        st = ln.strip()
        if st == 'metadata': in_meta = True; continue
        if in_meta:
            if ln.startswith('end'): break
            m = TWINE.match(ln)
            if m:
                kind, n, parent, val = m.groups()
                val = re.sub(r'\\(.)', r'\1', val)
                names[n] = (names.get(parent, '') + val) if kind == 'suffix' else val
    if not names:
        yield from text; return
    def sub(m):
        nm = names.get(m.group(2))
        if nm is None: return m.group(0)
        return ('\\' + nm) if m.group(1) == 'pub' else nm
    skip = False
    for ln in text:
        if ln.strip() == 'metadata': skip = True
        if skip:
            if ln.startswith('end'): skip = False
            continue
        if not ln.lstrip().startswith('attribute'):
            ln = re.sub(r'\s+#\s.*$', '', ln)            # trailing `# name` comments
        yield REF.sub(sub, ln)

class Rtlil:
    def __init__(self, path):
        self.switches, self.by_src = [], {}       # by_src: '71.9-249.12' -> [Switch, ...]
        self.processes = []
        self.label_drivers = {}
        self.cell_connections = {}
        cell = None
        stack, pending, in_proc = [], None, False
        for raw in readable_lines(path):
            s = raw.strip()
            if s.startswith('attribute \\src'):
                pending = s.split('"')[1]; continue
            if s.startswith('attribute '):
                continue  # src may precede parallel_case or full_case on the same switch
            if s.startswith('process '):
                proc = Process(len(self.processes), parse_src(pending))
                self.processes.append(proc)
                in_proc = True; stack = [proc]; pending = None; continue
            if not in_proc:
                if s.startswith('cell '):
                    _, kind, name = s.split(maxsplit=2)
                    ports = self.cell_connections.setdefault(name, {})
                    cell = (kind, parse_src(pending), ports)
                elif cell is not None and s.startswith('connect '):
                    _, port, spec = s.split(None, 2)
                    cell[2][port.lstrip('\\')] = spec
                elif cell is not None and s == 'end':
                    if cell[0] in ('$logic_and', '$logic_or', '$logic_not', '$reduce_or') and 'Y' in cell[2]:
                        self.label_drivers[cell[2]['Y']] = cell
                    cell = None
                pending = None; continue
            if s.startswith('sync '):
                proc.syncs.add(s[5:].split()[0])
                stack = stack[:1]; pending = None; continue
            if s == 'end':
                if len(stack) > 1:
                    while not isinstance(stack[-1], Switch): stack.pop()
                    stack.pop()
                else:
                    in_proc = False
                pending = None; continue
            if s.startswith('switch '):
                while not isinstance(stack[-1], Case): stack.pop()
                sw = Switch(stack[-1], s[7:].strip(), pending or '', len(self.switches))
                stack[-1].switches.append(sw); self.switches.append(sw)
                for part in src_parts(pending):
                    self.by_src.setdefault(part, []).append(sw)
                stack.append(sw); pending = None; continue
            if s.startswith('case'):
                while not isinstance(stack[-1], Switch): stack.pop()
                sw = stack[-1]
                labels = re.split(r'\s+,\s+', s[4:].strip()) if s[4:].strip() else []
                c = Case(sw, labels, parse_src(pending), len(sw.cases))
                sw.cases.append(c); stack.append(c); pending = None; continue
            if s.startswith('assign '):
                m = LHS.match(s[7:])                 # lhs is the first sigspec
                if m:
                    reg, hi, lo = m.group(1), int(m.group(2)), int(m.group(3))
                    if not s[7:].startswith('$0'):
                        stack[-1].blocking.add(reg)
                    if len(stack) == 1:
                        rhs = s[7 + m.end():].strip()
                        if rhs == '\\' + reg or re.match(r'^\$\d+\\', rhs):
                            continue
                    rhs = s[7 + m.end():].strip()
                    stack[-1].references.setdefault(reg, set()).add(rhs)
                    if m.group(4) is not None:
                        shi = int(m.group(4)); slo = int(m.group(5)) if m.group(5) is not None else shi
                        bits = range(slo, shi + 1)
                    else:
                        bits = range(0, hi - lo + 1)
                    stack[-1].assigns.setdefault(reg, set()).update(bits)
            pending = None

    def switches_for(self, srcattr):
        """candidate switches a proc-generated $mux/$pmux came from (its src ends with the switch's src)."""
        for part in reversed(src_parts(srcattr)):
            if part in self.by_src: return self.by_src[part]
        return []
