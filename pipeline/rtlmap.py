"""Light structural map of a Verilog always-block: the then/else region of every `if`, and the label line and
region of every case item. Used to attribute a register write to the statement that actually executed
(the side of the if that was taken, the case item that matched) - Yosys src ranges stop at the condition."""
import re

TOK = re.compile(r"\d+'[bBdDhH][0-9a-fA-F_xXzZ]+|[A-Za-z_][A-Za-z0-9_$]*|\d+|<=|==|!=|>=|&&|\|\||[()\[\]{};:,?]|\S")
LABEL = re.compile(r"(\d+)'([bBdDhH])([0-9a-fA-F_]+)")

class RtlMap:
    def __init__(self, text, defines=()):
        self.lines = text.split('\n')
        self.toks = []                      # (text, line, col)
        active, stack, incomment = True, [], False
        for ln, raw in enumerate(self.lines, 1):
            s = raw.strip()
            if s.startswith('`ifdef') or s.startswith('`ifndef'):
                name = s.split()[1]; on = (name in defines) == s.startswith('`ifdef')
                stack.append((active, on)); active = active and on; continue
            if s.startswith('`else'):
                outer, on = stack[-1]; stack[-1] = (outer, not on); active = outer and not on; continue
            if s.startswith('`endif'):
                active = stack.pop()[0]; continue
            if not active: continue
            code = raw
            if incomment:
                j = code.find('*/')
                if j < 0: continue
                code = ' ' * (j + 2) + code[j + 2:]; incomment = False
            code = re.sub(r'/\*.*?\*/', lambda m: ' ' * len(m.group()), code)
            if '/*' in code:
                code = code[:code.find('/*')]; incomment = True
            if '//' in code: code = code[:code.find('//')]
            for m in TOK.finditer(code):
                self.toks.append((m.group(), ln, m.start() + 1))
        self.codelines = {ln for _, ln, _ in self.toks}
        self.task_regs = {}                 # task name -> registers it assigns
        for i, (t, ln, col) in enumerate(self.toks):
            if t == 'task' and i + 1 < len(self.toks):
                name, regs = self.toks[i + 1][0], set()
                for j in range(i + 2, len(self.toks)):
                    if self.toks[j][0] == 'endtask': break
                    if self.toks[j][0] == '<=' and j > 0:
                        k = j - 1
                        while k > i and self.toks[k][0] == ']':      # skip a bit-select
                            while k > i and self.toks[k][0] != '[': k -= 1
                            k -= 1
                        regs.add(self.toks[k][0])
                self.task_regs[name] = regs
        self.pos = {}
        for i, (t, ln, col) in enumerate(self.toks):
            self.pos.setdefault(ln, []).append(i)
        self.if_cache, self.case_cache = {}, {}

    # statement end: index just past the statement that starts at token i
    def stmt_end(self, i):
        t = self.toks[i][0]
        if t == 'begin':
            depth = 0
            for j in range(i, len(self.toks)):
                w = self.toks[j][0]
                if w in ('begin',): depth += 1
                elif w == 'end':
                    depth -= 1
                    if depth == 0: return j + 1
            return len(self.toks)
        if t == 'if':
            j = self.paren_end(i + 1)
            j = self.stmt_end(j)
            if j < len(self.toks) and self.toks[j][0] == 'else':
                j = self.stmt_end(j + 1)
            return j
        if t == 'case':
            depth = 0
            for j in range(i, len(self.toks)):
                w = self.toks[j][0]
                if w == 'case': depth += 1
                elif w == 'endcase':
                    depth -= 1
                    if depth == 0: return j + 1
            return len(self.toks)
        for j in range(i, len(self.toks)):
            if self.toks[j][0] == ';': return j + 1
        return len(self.toks)

    def paren_end(self, i):            # i at '(' -> index after matching ')'
        depth = 0
        for j in range(i, len(self.toks)):
            w = self.toks[j][0]
            if w == '(': depth += 1
            elif w == ')':
                depth -= 1
                if depth == 0: return j + 1
        return len(self.toks)

    def if_regions(self, line, col):
        """for the `if` whose condition starts at (line, col): ((then_lo, then_hi), (else_lo, else_hi) or None)."""
        key = (line, col)
        if key in self.if_cache: return self.if_cache[key]
        res = None
        cand = [i for i in self.pos.get(line, []) if self.toks[i][0] == 'if' and self.toks[i][2] < col]
        if cand:
            i = cand[-1]
            j = self.paren_end(i + 1)
            k = self.stmt_end(j)
            then = (self.toks[j][1], self.toks[k - 1][1])
            els = None
            if k < len(self.toks) and self.toks[k][0] == 'else':
                e = self.stmt_end(k + 1)
                els = (self.toks[k][1], self.toks[e - 1][1])
            res = (then, els)
        self.if_cache[key] = res
        return res

    def case_items(self, line):
        """items of the `case` on this line: list of (values or None for default, label_line, (lo, hi))."""
        if line in self.case_cache: return self.case_cache[line]
        items = []
        cand = [i for i in self.pos.get(line, []) if self.toks[i][0] == 'case']
        if cand:
            i = self.paren_end(cand[0] + 1)
            end = self.stmt_end(cand[0]) - 1          # index of endcase
            while i < end:
                # label list up to ':'
                vals, j, depth = [], i, 0
                while j < end:
                    token = self.toks[j][0]
                    if token == ':' and depth == 0: break
                    depth += (token in ('(', '[', '{')) - (token in (')', ']', '}'))
                    m = LABEL.fullmatch(self.toks[j][0])
                    if m: vals.append(int(m.group(3).replace('_', ''), {'b': 2, 'd': 10, 'h': 16}[m.group(2).lower()]))
                    elif self.toks[j][0].isdigit(): vals.append(int(self.toks[j][0]))
                    j += 1
                if j >= end: break
                # Preserve source label spellings for comparisons to RTLIL signals.
                text = ''.join(t[0] for t in self.toks[i:j])
                vals.extend(text.split(','))
                is_default = self.toks[i][0] == 'default'
                k = self.stmt_end(j + 1)
                items.append((None if is_default else vals, self.toks[i][1], (self.toks[i][1], self.toks[k - 1][1])))
                i = k
        self.case_cache[line] = items
        return items

    def assignment_reads(self, name, line):
        """Names in a simple assignment RHS, from tokens (including multiline RHS)."""
        for i in self.pos.get(line, ()):
            if self.toks[i][0] != name:
                continue
            j = i + 1
            if j < len(self.toks) and self.toks[j][0] == '[':
                while j < len(self.toks) and self.toks[j][0] != ']':
                    j += 1
                j += 1
            if j >= len(self.toks) or self.toks[j][0] not in ('=', '<='):
                continue
            names = set()
            for k in range(j+1, len(self.toks)):
                word = self.toks[k][0]
                if word == ';':
                    return names
                if word == '?':
                    # The selected arm is traversed by the synthesized mux.
                    return set()
                if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_$]*', word):
                    names.add(word)
        return set()

    def find_assign(self, reg, lo, hi, skip=(), strict=False, blocking=False):
        """first line in [lo, hi] that assigns reg (or calls a task that does); lines in skip (nested
        if/case bodies, which belong to deeper branches) are tried only if nothing else matches."""
        reg = reg.rsplit('.', 1)[-1]                   # flattened hierarchy: source text has the leaf name only
        pat = re.compile(r'\b' + re.escape(reg) + r'\s*(\[[^\]]*\])?\s*' + (r'=(?!=)' if blocking else r'<='))
        ranges = [[ln for ln in range(lo, hi + 1) if ln not in skip]]
        if not strict:
            ranges.append(range(lo, hi + 1))
        for rng in ranges:
            for ln in rng:
                if ln in self.codelines and pat.search(self.lines[ln - 1]): return ln
            for ln in rng:                             # assigned inside a task called from this branch
                for name, regs in self.task_regs.items():
                    if reg in regs and ln in self.codelines and re.search(r'\b' + name + r'\s*(\(|;)', self.lines[ln - 1]):
                        return ln
        return None
