"""Export one case store (.rl, written by build_graph.py) to the compact JSON the web page loads into Relate (WASM).

The page imports this projection into an in-memory Relate graph. Observation and event numbers (n) match the
native store. Passing checks' line reads are aggregated per line. Reference data is written separately for reveal.
Rows are column-ordered arrays to keep the export small.

Usage: python pipeline/export_web.py stores/picorv32-m22.rl web/data/picorv32-m22.json [--name "..."]
"""
import argparse
import gzip
import json
import shutil
from pathlib import Path

import relate

from case_metadata import REFERENCE_FIELDS, cypher_ident, public_case, wave_names

ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
ap.add_argument('store')
ap.add_argument('out')
ap.add_argument('--name', default=None, help='display name in the case switcher')
ap.add_argument('--blurb', default='', help='one-line summary under the name')
args = ap.parse_args()

db = relate.connect(args.store, read_only=True)


def q(s, **p):
    return [dict(r) for r in db.execute(s, p)]


case = q("MATCH (m:CaseMeta) RETURN properties(m) AS m")[0]['m']
outputs, watch = case.get('outputs') or [], case.get('watch') or []
lines = q("MATCH (l:Line) RETURN l.no AS no, l.text AS text, l.is_default AS d, l.block_start AS bs, "
          "l.block_end AS be ORDER BY no")
# passing checks only feed each line's count of passing reads: the page gets the counts, not ~150k edges
ep = {r['no']: r['ep'] for r in q("MATCH (o:Obs {fail: false})-[:TOUCHES]->(l:Line) RETURN l.no AS no, count(o) AS ep")}
for ln in lines:
    ln['ep'] = ep.get(ln['no'], 0)
obs = q("MATCH (o:Obs) RETURN o.n AS n, o.id AS id, o.test AS test, o.subcase AS subcase, o.out AS out, "
        "o.diff_mask AS diff_mask, o.start_edge AS start_edge, o.end_edge AS end_edge, o.rel_edge AS rel_edge, "
        "o.time_ns AS time_ns, o.expected AS expected, o.actual AS actual, o.fail AS fail ORDER BY n")
fail_n = {o['n'] for o in obs if o['fail']}
touch = q("MATCH (o:Obs {fail: true})-[t:TOUCHES]->(l:Line) RETURN o.n AS o, l.no AS l, t.first_edge AS fe, "
          "t.hop AS hop, t.role AS role, t.sig AS sig, t.post_val AS post")
events = q("MATCH (e:Event) MATCH (o:Obs {id: e.obs}) RETURN e.n AS n, o.n AS obs, e.kind AS kind, e.signal AS signal, "
           "e.edge AS edge, e.time_ns AS time_ns, e.rel_edge AS rel_edge, e.value AS value, e.pre_value AS pre_value, "
           "e.expected_value AS expected_value, e.step AS step, e.bit_mask AS bit_mask, "
           "e.ref_value AS ref_value, e.delta AS delta, e.uncertainty AS uncertainty, e.input_ports AS input_ports ORDER BY n")
caused = q("MATCH (a:Event)-[c:CAUSED_BY]->(b:Event) RETURN a.n AS a, b.n AS b, c.hop AS hop, c.via_kind AS vk, "
           "c.via_line AS vl, coalesce(c.is_primary, true) AS pri, c.edge_uid AS uid")
root = q("MATCH (o:Obs)-[:ROOT_EVENT]->(e:Event) RETURN o.n AS o, e.n AS e")
at = q("MATCH (e:Event)-[:AT]->(l:Line) RETURN e.n AS e, l.no AS l")
# Stores built before watched names were made identifier-safe keep the raw property name (`pre_core.v0_reg`):
# read it quoted, hand the page the safe column name.
watch_safe = wave_names(watch)
rcols = ['test', 'edge', 'rel_edge', 'time_ns'] + [f'{p}_{w}' for w in watch for p in ('pre', 'post')] + \
        [x for o in outputs for x in (o, f'exp_{o}')]
wcols = ['test', 'edge', 'rel_edge', 'time_ns'] + [f'{p}_{w}' for w in watch_safe for p in ('pre', 'post')] + \
        [x for o in outputs for x in (o, f'exp_{o}')]
wave = q("MATCH (w:WaveSample) RETURN " + ', '.join(f'w.{cypher_ident(r)} AS {cypher_ident(c)}' for r, c in zip(rcols, wcols)) +
         " ORDER BY test, edge")


def table(rows, cols):
    return {'cols': cols, 'rows': [[r.get(c) for c in cols] for r in rows]}


db.close()
public = public_case(case, args.name)
if 'watch' in public:
    public['watch'] = watch_safe
touch.sort(key=lambda r: (r['o'], r['l']))
data = {
    'version': 2,
    'design': case.get('design', ''),
    'display_name': public['name'],
    'blurb': args.blurb,
    'case': public,
    'watch': watch_safe,
    'lines': table(lines, ['no', 'text', 'd', 'bs', 'be', 'ep']),
    'obs': table(obs, ['n', 'id', 'test', 'subcase', 'out', 'diff_mask', 'start_edge', 'end_edge', 'rel_edge',
                       'time_ns', 'expected', 'actual', 'fail']),
    'touch': table(touch, ['o', 'l', 'fe', 'hop', 'role', 'sig', 'post']),
    'touch_fail_rows': sum(1 for r in touch if r['o'] in fail_n),
    'events': table(events, ['n', 'obs', 'kind', 'signal', 'edge', 'time_ns', 'rel_edge', 'value', 'pre_value',
                             'expected_value', 'step', 'bit_mask', 'ref_value', 'delta', 'uncertainty', 'input_ports']),
    'caused': table(caused, ['a', 'b', 'hop', 'vk', 'vl', 'pri', 'uid']),
    'root': table(root, ['o', 'e']),
    'at': table(at, ['e', 'l']),
    'wave': table(wave, wcols),
}
with open(args.out, 'w') as f:
    json.dump(data, f, separators=(',', ':'), ensure_ascii=False)
with open(args.out, 'rb') as f, gzip.open(args.out + '.gz', 'wb', compresslevel=9) as g:
    shutil.copyfileobj(f, g)
sidecar = Path(args.out).with_suffix('.reveal.json')
if case.get('has_ground_truth'):
    sidecar.write_text(json.dumps({key: case.get(key) for key in REFERENCE_FIELDS}, ensure_ascii=False) + '\n')
else:
    sidecar.unlink(missing_ok=True)
print(f"{args.out}: {len(obs)} observations, {len(touch)} touches from failing checks, {len(events)} events, {len(caused)} caused_by, "
      f"{len(wave)} wave samples")
