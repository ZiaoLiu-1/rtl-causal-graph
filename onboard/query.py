#!/usr/bin/env python3
"""Run a .cypher file read-only against a Relate store and print one JSON object per row.

Lines starting with // are dropped before the query runs. When the store has a line-map sidecar
(<store>.files.json, written by build_store.py), a `line` column gets a `source` column (file:line in the
original source file) and a `guards` column gets `guards_source`.

Usage:
  python3 onboard/query.py STORE.rl onboard/queries/lines_in_every_failing_check.cypher
  python3 onboard/query.py STORE.rl onboard/queries/origin_for_check.cypher --param obs=t02_binary:txd:73
  python3 onboard/query.py STORE.rl onboard/queries/origin_for_check.cypher --each-failing obs
"""
import argparse
import json
import os
import sys
from pathlib import Path


def load_query(path):
    return '\n'.join(ln for ln in Path(path).read_text().splitlines() if not ln.lstrip().startswith('//')).strip()


def load_linemap(store):
    store = Path(store)
    side = store.with_name(store.name[:-3] + '.files.json') if store.name.endswith('.rl') else None
    if side and side.is_file():
        return json.loads(side.read_text())['files']
    return None


def source_of(linemap, no):
    if not isinstance(no, int):
        return None
    for e in linemap:
        if e['first'] <= no <= e['last']:
            return f'{e["file"]}:{no - e["offset"]}'
    return None


def annotate(row, linemap):
    if not linemap:
        return row
    out = dict(row)
    if 'line' in row:
        out['source'] = source_of(linemap, row['line'])
    if isinstance(row.get('guards'), list):
        out['guards_source'] = [source_of(linemap, g) for g in row['guards']]
    return out


def failing_checks(con):
    """Ids of failing observations, earliest clock edge first (ids end in :<edge>)."""
    ids = [dict(r)['id'] for r in con.execute('MATCH (o:Obs) WHERE o.fail = true RETURN o.id AS id')]
    return sorted(ids, key=lambda i: (int(i.rsplit(':', 1)[1]), i))


def run(con, query, params, linemap=None):
    return [annotate(dict(r), linemap) for r in con.execute(query, params)]


def parse_value(v):
    try:
        return json.loads(v)
    except json.JSONDecodeError:
        return v


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('store', type=Path)
    ap.add_argument('query', type=Path, help='.cypher file')
    ap.add_argument('--param', action='append', default=[], metavar='NAME=VALUE',
                    help='query parameter; VALUE is parsed as JSON when it can be, else taken as a string')
    ap.add_argument('--each-failing', metavar='NAME',
                    help='run once per failing check, binding its Obs.id to parameter NAME')
    a = ap.parse_args(argv)
    if not a.store.is_file():
        sys.exit(f'error: store not found: {a.store}')
    if not a.query.is_file():
        sys.exit(f'error: query file not found: {a.query}')
    params = {}
    for p in a.param:
        if '=' not in p:
            sys.exit(f'error: --param needs NAME=VALUE, got {p!r}')
        k, v = p.split('=', 1)
        params[k] = parse_value(v)
    try:
        import relate
    except ImportError:
        sys.exit('error: python package relate-db is not installed')
    q = load_query(a.query)
    lm = load_linemap(a.store)
    con = relate.connect(str(a.store), read_only=True)
    try:
        if a.each_failing:
            ids = failing_checks(con)
            print(f'# {len(ids)} failing checks')
            for oid in ids:
                rows = run(con, q, dict(params, **{a.each_failing: oid}), lm)
                print(f'# {a.each_failing}={oid}: {len(rows)} rows')
                for r in rows:
                    print(json.dumps(r))
        else:
            rows = run(con, q, params, lm)
            print(f'# {len(rows)} rows')
            for r in rows:
                print(json.dumps(r))
    finally:
        con.close()


if __name__ == '__main__':
    try:
        main()
    except BrokenPipeError:            # output piped into head: stop quietly
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        sys.exit(0)
