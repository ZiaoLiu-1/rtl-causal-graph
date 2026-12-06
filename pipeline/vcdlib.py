"""Tiny VCD reader: returns {fullname: [(time, value_str)]} and width map."""
import re


def read_vcd(path):
    ids, widths, sigs = {}, {}, {}
    scope, t, prev_t = [], 0, None
    with open(path) as f:
        header = True
        for line in f:
            line = line.strip()
            if not line:
                continue
            if header:
                if line.startswith('$scope'):
                    scope.append(line.split()[2])
                elif line.startswith('$upscope'):
                    scope.pop()
                elif line.startswith('$var'):
                    p = line.split()
                    w, code, name = int(p[2]), p[3], p[4]
                    full = '.'.join(scope + [name])
                    ids.setdefault(code, []).append(full)
                    widths[full] = w
                    sigs[full] = []
                elif line.startswith('$enddefinitions'):
                    header = False
                continue
            c = line[0]
            if c == '#':
                new_t = int(line[1:])
                if prev_t is not None and new_t < prev_t:
                    raise ValueError(
                        f"{path}: non-monotonic VCD timestamp {new_t} after {prev_t} "
                        f"(possible 32-bit wraparound); refusing silent mis-indexing"
                    )
                t = prev_t = new_t
            elif c in 'bBrR':
                val, code = line[1:].split()
                for n in ids.get(code, []):
                    sigs[n].append((t, val))
            elif c in '01xXzZ':
                code = line[1:]
                for n in ids.get(code, []):
                    sigs[n].append((t, c.lower()))
    return sigs, widths


def value_at(changes, t):
    """last value with time <= t (binary search)."""
    lo, hi, best = 0, len(changes) - 1, None
    while lo <= hi:
        mid = (lo + hi) // 2
        if changes[mid][0] <= t:
            best = changes[mid][1]
            lo = mid + 1
        else:
            hi = mid - 1
    return best


def to_int(v):
    if v is None or any(ch in v for ch in 'xz'):
        return None
    return int(v, 2)
