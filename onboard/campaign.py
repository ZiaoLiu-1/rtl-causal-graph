#!/usr/bin/env python3
"""Seeded single-line mutation campaign over a design config: how often is a planted change detected and localised?

1. Candidates: single-line edits of statements inside always blocks of the config's "mutate" files (operator
   swaps, constant off-by-one, inverted condition, dropped negation or term). Deduplicated, shuffled with --seed.
2. In shuffled order, mutants that compile (iverilog, yosys) are kept until there are --n of them.
3. Golden runs are produced once. For each mutant: DUT runs, a store from the unchanged builder, and three
   read-only queries (onboard/queries/):
     lines_in_every_failing_check  is the planted line among the lines with a divergent write in every failing check?
     origin_for_check              for the earliest failing check: is the planted line an origin line?
     origin_with_guards            same check: is it an origin line or one of the origin's control guard lines?
   Misses (detected, planted line not in origin + guards) are classified:
     no_origin:write_without_cause_edges   the origin query returns nothing for the check, and the divergent
                                   writes at the planted line have no CAUSED_BY edge (they read only constants or
                                   top-level inputs; the origin query requires at least one recorded input)
     no_origin:other               the origin query returns nothing for the check, other cases
     no_event_at_planted_line      no divergent write is attributed to the planted line, and it is no guard
                                   on any cause edge in the store
     origin_elsewhere              origin rows exist and name other lines
   Misses of origin_with_comb (planted line not in its line column) are classified as no_origin,
   planted_is_guard (a guard line of origin_with_guards or origin_with_comb_guards),
   no_divergent_write_at_planted_line (no divergent Event or CombWrite at the line) or origin_elsewhere.
4. Writes <out>/<tag>.json (headline numbers + one row per mutant + discarded candidates) and <out>/<tag>.csv.

Usage:
  python3 onboard/campaign.py examples/uart/uart_loop.json --seed 20261209 --n 40 --out examples/uart/campaign
"""
import argparse
import csv
import json
import random
import re
import shutil
import statistics
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_store as bs  # noqa: E402
from query import failing_checks, load_query  # noqa: E402

QDIR = Path(__file__).resolve().parent / 'queries'


# ------------------------------------------------------------------ mutant generation
def ops_for(line):
    """Candidate (op, new_line) single edits for one source line; each edit changes one occurrence."""
    out = []

    def sub_each(op, pat, repl):
        for m in re.finditer(pat, line):
            new = line[:m.start()] + m.expand(repl) + line[m.end():]
            if new != line:
                out.append((op, new))

    code = line.split('//', 1)[0]
    if not code.strip():
        return out
    sub_each('ARITH -/+', r' - 1\b', ' + 1')
    sub_each('ARITH -/+', r'\)-([12])\b', r')+\1')
    sub_each('ARITH +/-', r'(DATA_WIDTH)\+([12])\b', r'\1-\2')
    sub_each('CONST off-by-one', r'\)-1\b', ')-2')
    sub_each('CONST off-by-one', r'\)-2\b', ')-1')
    sub_each('CONST off-by-one', r'(DATA_WIDTH)\+1\b', r'\1+2')
    sub_each('CONST off-by-one', r'(DATA_WIDTH)\+2\b', r'\1+1')
    sub_each('CONST off-by-one', r'<< 3\b', '<< 4')
    sub_each('CONST off-by-one', r'<< 2\b', '<< 3')
    for m in re.finditer(r'(>|==) ([012])\)', line):
        out.append(('CONST off-by-one', line[:m.start(2)] + str(int(m.group(2)) + 1) + line[m.end(2):]))
    sub_each('CONST flip', r'<= 0;', '<= 1;')
    sub_each('CONST flip', r'<= 1;', '<= 0;')
    sub_each('CONST flip', r"(?<![<>=!])= 1'b0;", "= 1'b1;")   # blocking writes in `always @*` blocks
    sub_each('CONST flip', r"(?<![<>=!])= 1'b1;", "= 1'b0;")
    sub_each('REL ==/!=', r'==', '!=')
    sub_each('REL >/>=', r'(?<![<>=])> ', '>= ')
    sub_each('REL >/<=', r'(?<![<>=])> ', '<= ')
    sub_each('LOGIC &&/||', r'&&', '||')
    sub_each('BIT &/|', r'(?<!&)&(?!&)', '|')
    m = re.search(r'\bif \((.*)\) begin', line)
    if m:
        out.append(('INVERT condition', line[:m.start(1)] + '!(' + m.group(1) + ')' + line[m.end(1):]))
    sub_each('DROP negation', r'!(\w)', r'\1')
    sub_each('DROP term', r'\((\w+) && (\w+)\)', r'(\1)')
    sub_each('DROP term', r'<= (\w+) - 1;', r'<= \1;')
    sub_each('DROP term', r"\{1'b1, (\w+)\}", r"{1'b0, \1}")
    return out


def procedural_lines(text):
    """1-based numbers of statement lines from an `always` line to the end of its module (a text heuristic)."""
    res, inside = [], False
    for i, ln in enumerate(text.split('\n'), 1):
        s = ln.strip()
        if s.startswith('always'):
            inside = True
            continue
        if s.startswith('endmodule'):
            inside = False
        if inside and s and s not in ('end', 'begin', 'end else begin') and not s.startswith('//'):
            res.append(i)
    return res


def kind_of(before):
    s = before.strip()
    return 'condition' if re.match(r'(end\s+)?(else\s+)?(if|case)\b', s) else 'assignment'


def candidates(design, seed):
    cands = []
    for rel in design['mutate']:
        text = design['source_paths'][design['sources'].index(rel)].read_text()
        lines = text.split('\n')
        for no in procedural_lines(text):
            for op, new in ops_for(lines[no - 1]):
                cands.append(dict(file=rel, file_line=no, op=op, before=lines[no - 1].strip(), after=new.strip()))
    seen, uniq = set(), []
    for c in cands:
        k = (c['file'], c['file_line'], c['after'])
        if k not in seen:
            seen.add(k)
            uniq.append(c)
    random.Random(seed).shuffle(uniq)
    return uniq


def compiles(design, texts, td):
    """(ok, first error line) with iverilog and yosys (hierarchy -check; proc; flatten) on the joined sources."""
    td.mkdir(parents=True, exist_ok=True)
    cat = td / 'cat.v'
    bs.concat(design['sources'], [texts[s] for s in design['sources']], cat)
    sv = bool(design.get('systemverilog'))
    r = bs.subprocess.run(['iverilog'] + (['-g2012'] if sv else []) + ['-o', str(td / 'c.vvp'), '-s', design['top'],
                          str(cat)], capture_output=True, text=True)
    if r.returncode != 0:
        return False, (r.stderr or r.stdout).strip().split('\n')[0]
    r = bs.subprocess.run(['yosys', '-q', '-p', f'{bs.read_cmd(design)} "{cat}"; hierarchy -check -top {design["top"]}; '
                           'proc; flatten'], capture_output=True, text=True)
    if r.returncode != 0:
        return False, (r.stderr or r.stdout).strip().split('\n')[-1]
    return True, ''


# ------------------------------------------------------------------ measuring one store
QUERIES = {}


def queries():
    if not QUERIES:
        for k in ('lines_in_every_failing_check', 'origin_for_check', 'origin_with_guards', 'origin_with_comb',
                  'origin_with_comb_guards'):
            QUERIES[k] = load_query(QDIR / f'{k}.cypher')
    return QUERIES


def measure(store, planted, all_checks_cap=60):
    """Detection and localisation numbers for one store; planted = store line (Line.no) of the change."""
    import relate
    q = queries()
    con = relate.connect(str(store), read_only=True)
    try:
        obs = [dict(x) for x in con.execute('MATCH (o:Obs) RETURN o.test AS test, o.fail AS fail')]
        tests = {o['test'] for o in obs}
        fail_tests = {o['test'] for o in obs if o['fail']}
        failing = failing_checks(con)
        row = dict(tests=len(tests), failing_tests=len(fail_tests), checks=len(obs), failing_checks=len(failing),
                   detected=bool(failing))
        if not failing:
            return row
        every = [dict(x)['line'] for x in con.execute(q['lines_in_every_failing_check'])]
        check = failing[0]
        orig = [dict(x) for x in con.execute(q['origin_for_check'], {'obs': check})]
        guarded = [dict(x) for x in con.execute(q['origin_with_guards'], {'obs': check})]
        origin_lines = sorted({x['line'] for x in orig})
        comb = [dict(x) for x in con.execute(q['origin_with_comb'], {'obs': check})]
        comb_lines = sorted({x['line'] for x in comb})
        combg = [dict(x) for x in con.execute(q['origin_with_comb_guards'], {'obs': check})]
        comb_guard_set = sorted({x['line'] for x in combg} | {g for x in combg for g in x['guards'] if g is not None})
        guard_set = sorted({x['line'] for x in guarded} | {g for x in guarded for g in x['guards'] if g is not None})
        hops = [x['hops'] for x in orig if x['line'] == planted]
        n_all = min(len(failing), all_checks_cap)
        all_hit = sum(any(dict(x)['line'] == planted for x in con.execute(q['origin_for_check'], {'obs': f}))
                      for f in failing[:n_all])
        ev_at = [dict(x)['n'] for x in con.execute(
            "MATCH (e:Event {delta: 'different'})-[:AT]->(:Line {no: $no}) RETURN count(e) AS n", {'no': planted})][0]
        ev_at_caused = [dict(x)['n'] for x in con.execute(
            "MATCH (e:Event {delta: 'different'})-[:AT]->(:Line {no: $no}) WHERE EXISTS { (e)-[:CAUSED_BY]->() } "
            "RETURN count(e) AS n", {'no': planted})][0]
        as_guard = [dict(x)['n'] for x in con.execute(
            'MATCH ()-[c:CAUSED_BY]->() WHERE c.via_line = $no RETURN count(c) AS n', {'no': planted})][0]
        row.update(every_lines=every, every_n=len(every), every_hit=planted in every,
                   check=check, origin_lines=origin_lines, origin_n=len(origin_lines), origin_hit=planted in origin_lines,
                   origin_top_hit=bool(orig) and orig[0]['line'] == planted, origin_hops=min(hops) if hops else None,
                   guard_lines=guard_set, guard_n=len(guard_set), guard_hit=planted in guard_set,
                   all_checks_origin_hit=all_hit, all_checks_tried=n_all,
                   diff_events_at_planted=ev_at, diff_events_at_planted_with_causes=ev_at_caused,
                   planted_as_guard=as_guard,
                   comb_lines=comb_lines, comb_n=len(comb_lines), comb_hit=planted in comb_lines,
                   comb_guard_lines=comb_guard_set, comb_guard_n=len(comb_guard_set),
                   comb_guard_hit=planted in comb_guard_set)
        cw_at = [dict(x)['n'] for x in con.execute(
            "MATCH (c:CombWrite {delta: 'different'})-[:COMB_AT]->(:Line {no: $no}) RETURN count(c) AS n", {'no': planted})][0]
        row['comb_writes_at_planted'] = cw_at
        if not row['comb_hit']:
            row['comb_miss'] = ('no_origin' if not comb else
                                'planted_is_guard' if row['comb_guard_hit'] or row['guard_hit'] else
                                'no_divergent_write_at_planted_line' if ev_at == 0 and cw_at == 0 else
                                'origin_elsewhere')
        if not row['guard_hit']:
            if not orig:
                row['miss_reason'] = ('no_origin:write_without_cause_edges' if ev_at and not ev_at_caused
                                      else 'no_origin:other')
            elif ev_at == 0 and as_guard == 0:
                row['miss_reason'] = 'no_event_at_planted_line'
            else:
                row['miss_reason'] = 'origin_elsewhere'
        return row
    finally:
        con.close()


# ------------------------------------------------------------------ campaign
def summarize(rows, discarded, n_cands, seed, golden_s):
    ok = [r for r in rows if r['status'] == 'ok']
    det = [r for r in ok if r['detected']]
    med = lambda xs: statistics.median(xs) if xs else None

    def block(rs):
        return dict(detected=len(rs), every_hit=sum(r['every_hit'] for r in rs),
                    origin_hit=sum(r['origin_hit'] for r in rs), origin_top_hit=sum(r['origin_top_hit'] for r in rs),
                    origin_or_guard_hit=sum(r['guard_hit'] for r in rs),
                    median_every_n=med([r['every_n'] for r in rs]), median_origin_n=med([r['origin_n'] for r in rs]),
                    median_guard_n=med([r['guard_n'] for r in rs]), max_guard_n=max([r['guard_n'] for r in rs], default=None),
                    comb_hit=sum(r['comb_hit'] for r in rs), comb_guard_hit=sum(r['comb_guard_hit'] for r in rs),
                    median_comb_n=med([r['comb_n'] for r in rs]), max_comb_n=max([r['comb_n'] for r in rs], default=None),
                    median_comb_guard_n=med([r['comb_guard_n'] for r in rs]),
                    max_comb_guard_n=max([r['comb_guard_n'] for r in rs], default=None))
    reasons, comb_reasons = {}, {}
    for r in det:
        if 'miss_reason' in r:
            reasons[r['miss_reason']] = reasons.get(r['miss_reason'], 0) + 1
        if not r['comb_hit']:
            comb_reasons[r['comb_miss']] = comb_reasons.get(r['comb_miss'], 0) + 1
    return dict(
        seed=seed, candidates_distinct=n_cands, tried=len(rows) + len(discarded), discarded_not_compiling=len(discarded),
        mutants=len(rows), pipeline_ok=len(ok), pipeline_errors=len(rows) - len(ok),
        detected=len(det), undetected=len(ok) - len(det),
        fail_every_test=sum(r['failing_tests'] == r['tests'] for r in det),
        **{k: v for k, v in block(det).items() if k != 'detected'},
        by_kind={k: block([r for r in det if r['kind'] == k]) for k in ('assignment', 'condition')},
        miss_reasons=dict(sorted(reasons.items())), comb_misses=dict(sorted(comb_reasons.items())),
        golden_s=round(golden_s, 2), median_mutant_s=med([r['wall_s'] for r in rows]),
        total_s=round(golden_s + sum(r['wall_s'] for r in rows), 1))


CSV_COLS = ['id', 'file', 'file_line', 'line', 'kind', 'op', 'before', 'after', 'status', 'tests', 'failing_tests',
            'checks', 'failing_checks', 'detected', 'every_n', 'every_hit', 'every_lines', 'check', 'origin_n',
            'origin_hit', 'origin_top_hit', 'origin_hops', 'origin_lines', 'guard_n', 'guard_hit', 'guard_lines',
            'all_checks_origin_hit', 'all_checks_tried', 'diff_events_at_planted', 'diff_events_at_planted_with_causes',
            'planted_as_guard', 'miss_reason', 'comb_n', 'comb_hit', 'comb_lines', 'comb_guard_n', 'comb_guard_hit',
            'comb_guard_lines', 'comb_writes_at_planted', 'comb_miss',
            'wall_s', 'error']


def run_campaign(design, seed, n, out, tag, work=None, log=print, keep_stores=False):
    bs.check_tools()
    cands = candidates(design, seed)
    log(f'{len(cands)} distinct candidates in {len(design["mutate"])} file(s), seed {seed}')
    tmp = None
    if work is None:
        tmp = tempfile.TemporaryDirectory(prefix='onboard-campaign-')
        work = tmp.name
    work = Path(work)
    try:
        t = time.time()
        golden = bs.Golden(design, work / 'g', log=log)
        golden_s = time.time() - t
        base = {rel: p.read_text() for rel, p in zip(design['sources'], design['source_paths'])}
        rows, discarded = [], []
        for c in cands:
            if len(rows) >= n:
                break
            texts = dict(base)
            lines = texts[c['file']].split('\n')
            old = lines[c['file_line'] - 1]
            lines[c['file_line'] - 1] = old[:len(old) - len(old.lstrip())] + c['after']
            texts[c['file']] = '\n'.join(lines)
            ok, err = compiles(design, texts, work / 'cc')
            if not ok:
                discarded.append(dict(c, error=err))
                continue
            mid = f'x{len(rows) + 1:02d}'
            row = dict(id=mid, **c, kind=kind_of(c['before']))
            t0 = time.time()
            try:
                bug = dict(c, id=mid, line=c['file_line'])
                cases, lm, mut = golden.case(mid, texts, bug)
                row['line'] = mut['line']
                store = work / 'stores' / f'{mid}.rl'
                store.parent.mkdir(exist_ok=True)
                golden.build(mid, cases, store, lm, mut)
                row.update(status='ok', **measure(store, mut['line']))
                if not keep_stores:
                    store.unlink()
                shutil.rmtree(cases)
            except bs.OnboardError as e:
                row.update(status='pipeline_error', error=str(e)[-400:])
            row['wall_s'] = round(time.time() - t0, 2)
            rows.append(row)
            log(f'{mid} {c["file"]}:{c["file_line"]} {c["op"]:<16} {row["status"]} failing={row.get("failing_checks")} '
                f'every={row.get("every_hit")} origin={row.get("origin_hit")} +guards={row.get("guard_hit")} '
                f'{row.get("miss_reason", "")} {row["wall_s"]}s')
        head = summarize(rows, discarded, len(cands), seed, golden_s)
        head['design'] = design['name']
        head['n_requested'] = n
        result = dict(headline=head, rows=rows, discarded=discarded)
        if out is not None:
            out = Path(out)
            out.mkdir(parents=True, exist_ok=True)
            (out / f'{tag}.json').write_text(json.dumps(result, indent=1) + '\n')
            with open(out / f'{tag}.csv', 'w', newline='') as fh:
                w = csv.DictWriter(fh, fieldnames=CSV_COLS, extrasaction='ignore')
                w.writeheader()
                for r in rows:
                    w.writerow({k: (json.dumps(v) if isinstance(v, list) else v) for k, v in r.items()})
        return result
    finally:
        if tmp is not None:
            tmp.cleanup()


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('config', type=Path, help='design config JSON')
    ap.add_argument('--seed', type=int, default=20261209)
    ap.add_argument('--n', type=int, default=40, help='number of compiling mutants to run')
    ap.add_argument('--out', type=Path, required=True, help='folder for <tag>.json and <tag>.csv')
    ap.add_argument('--tag', help='output file stem (default: <design name>-seed<seed>-n<n>)')
    ap.add_argument('--work', type=Path, help='keep intermediate files here (default: a temporary folder)')
    a = ap.parse_args(argv)
    try:
        design = bs.load_design(a.config)
        tag = a.tag or f'{design["name"]}-seed{a.seed}-n{a.n}'
        res = run_campaign(design, a.seed, a.n, a.out, tag, work=a.work)
    except bs.OnboardError as e:
        sys.exit(f'error: {e}')
    print(json.dumps(res['headline'], indent=1))
    print(f'wrote {a.out / (tag + ".json")} and {tag}.csv')


if __name__ == '__main__':
    main()
