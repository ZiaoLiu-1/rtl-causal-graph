#!/usr/bin/env python3
"""Compare rules for which origin_with_comb row leads find_origin's answer, on stores with a known changed line.

    python3 scripts/lead_row_matrix.py EXPECT.json META.json --out docs/evidence/matrix/lead_policy.json

EXPECT.json maps each store path to {"expect": "file:line", ...}; META.json maps the store name (file name without
.rl) to {"variant": bool, "kind": ...}. Variant stores (hand-edited copies) are left out. For every failing check of
every other store the script runs onboard/queries/origin_with_comb.cypher read-only (with the store's .files.json
line map) and scores each rule: a check counts when the rule's lead row has the expected file:line as its source.
It also counts, for the lead row of the rule find_origin uses, how often each confidence label was right.
Only reads the stores. Standard library plus relate-db.
"""
import argparse
import collections
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'onboard'))
import query as Q  # noqa: E402

KIND = {'condition': 0, 'comb': 1, 'write': 2}
RULES = {
    'query order (hops, edge descending, line)': lambda rows: rows[0],
    'kind: condition > comb > write, then query order (find_origin)': lambda rows: min(rows, key=lambda r: KIND[r['kind']]),
    'clean confidence first, then kind, then query order':
        lambda rows: min(rows, key=lambda r: (r.get('confidence') != 'clean', KIND[r['kind']])),
    'fewest hops, then kind': lambda rows: min(rows, key=lambda r: (r['hops'], KIND[r['kind']])),
    'most hops, then query order': lambda rows: max(rows, key=lambda r: r['hops']),
    'earliest edge, then query order': lambda rows: min(rows, key=lambda r: r['edge']),
    'kind, then earliest edge': lambda rows: min(rows, key=lambda r: (KIND[r['kind']], r['edge'])),
}
CHOSEN = 'kind: condition > comb > write, then query order (find_origin)'


def collect(expect, meta):
    import relate
    query = Q.load_query(ROOT / 'onboard' / 'queries' / 'origin_with_comb.cypher')
    checks = []
    for path, want in sorted(expect.items()):
        name = Path(path).name[:-3]
        if meta.get(name, {}).get('variant'):
            continue
        con = relate.connect(path, read_only=True)
        try:
            linemap = Q.load_linemap(path)
            for obs in Q.failing_checks(con):
                rows = Q.run(con, query, {'obs': obs}, linemap)
                checks.append({'store': name, 'kind': meta.get(name, {}).get('kind'), 'obs': obs,
                               'expect': want['expect'],
                               'rows': [{k: r.get(k) for k in ('kind', 'line', 'source', 'hops', 'edge', 'confidence')}
                                        for r in rows]})
        finally:
            con.close()
    return checks


def score(checks):
    stores = sorted({c['store'] for c in checks})
    big = max(stores, key=lambda s: sum(c['store'] == s for c in checks))
    rules = {}
    for name, pick in [*RULES.items(), ('any row names it (upper bound)', None)]:
        per = collections.defaultdict(lambda: [0, 0])
        for c in checks:
            per[c['store']][1] += 1
            rows = c['rows']
            if pick is None:
                ok = any(r['source'] == c['expect'] for r in rows)
            else:
                ok = bool(rows) and pick(rows)['source'] == c['expect']
            per[c['store']][0] += ok
        hit = sum(v[0] for v in per.values())
        rules[name] = {'checks_hit': hit, 'checks': len(checks),
                       'bugs_at_least_half': sum(1 for v in per.values() if v[0] * 2 >= v[1]), 'bugs': len(per),
                       f'checks_hit_without_{big}': hit - per[big][0], f'checks_without_{big}': len(checks) - per[big][1]}
    table = collections.Counter()
    clean_wrong = collections.Counter()
    labels = collections.Counter()
    for c in checks:
        if not c['rows']:
            table['no_row'] += 1
            continue
        lead = RULES[CHOSEN](c['rows'])
        label = lead.get('confidence') or 'unrated'
        labels[label] += 1
        right = lead['source'] == c['expect']
        table[('clean' if label == 'clean' else 'other') + ('_right' if right else '_wrong')] += 1
        if label == 'clean' and not right:
            clean_wrong[c['store']] += 1
    return {'chosen_rule': CHOSEN, 'rules': rules, 'stores': len(stores), 'failing_checks': len(checks),
            'confidence_of_lead_row': dict(table), 'lead_row_labels': dict(labels),
            'clean_but_wrong_by_store': dict(clean_wrong.most_common())}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('expect', type=Path)
    ap.add_argument('meta', type=Path)
    ap.add_argument('--out', type=Path, required=True)
    a = ap.parse_args(argv)
    result = score(collect(json.loads(a.expect.read_text()), json.loads(a.meta.read_text())))
    a.out.write_text(json.dumps(result, indent=1) + '\n')
    width = max(len(k) for k in result['rules'])
    for name, r in result['rules'].items():
        rest = [k for k in r if k.startswith('checks_hit_without_')][0]
        print(f"{name:{width}s}  {r['checks_hit']}/{r['checks']}  bugs >= half {r['bugs_at_least_half']}/{r['bugs']}"
              f"  {rest.removeprefix('checks_hit_')}: {r[rest]}/{r[rest.replace('checks_hit_', 'checks_')]}")
    print('confidence of the lead row:', result['confidence_of_lead_row'])
    print('clean but wrong:', result['clean_but_wrong_by_store'])


if __name__ == '__main__':
    main()
