// As origin_with_comb, plus guards: for a combinational statement, the if / case lines of the branches taken to
// reach it (CombWrite.guards); for a write, the condition lines of its control CAUSED_BY edges. A 'condition'
// row has the same guards as the statement or write it leads to. Candidate writes are chosen as in origin_with_comb;
// diff_inputs, lines_named and confidence are as there.
MATCH (o:Obs {id: $obs})-[:ROOT_EVENT]->(r:Event)
OPTIONAL MATCH (r)-[:CAUSED_BY]->*(x:Event) WHERE x.delta IN ['no_ref', 'unknown']
WITH r, count(DISTINCT x) AS weak
OPTIONAL MATCH (m:CaseMeta)
WITH r, weak, size(coalesce(m.folded_constants, [])) AS folded
MATCH p = ANY SHORTEST (r)-[:CAUSED_BY]->*(e:Event {delta: 'different'})
WHERE (EXISTS { (e)-[:CAUSED_BY]->(:Event) }
       OR EXISTS { (e)-[:READS_COMB]->+(:CombWrite {delta: 'different', diff_inputs: 0, unknown_inputs: 0}) }
       OR (e.kind IN ['assign', 'mem_write'] AND e.budget > 0 AND e.uncertainty IS NULL))
  AND NOT EXISTS { MATCH (e)-[:CAUSED_BY]->(x:Event) WHERE x.delta <> 'same' }
WITH collect({e: e, hops: length(p)}) AS cands, weak, folded
WITH cands, weak, folded, reduce(m = 1000000, c IN cands | CASE WHEN coalesce(c.e.diff_inputs, 0) < m
                                                 THEN coalesce(c.e.diff_inputs, 0) ELSE m END) AS best
UNWIND cands AS cand
WITH cand.e AS e, cand.hops AS hops, best, weak, folded WHERE coalesce(e.diff_inputs, 0) = best
MATCH (e)-[:AT]->(w:Line)
OPTIONAL MATCH (e)-[:READS_COMB]->+(c:CombWrite {delta: 'different', diff_inputs: 0, unknown_inputs: 0})-[:COMB_AT]->(cl:Line)
OPTIONAL MATCH (e)-[g:CAUSED_BY {via_kind: 'control'}]->(:Event)
WITH e, w, c, cl, hops, best, weak, folded, collect(DISTINCT g.via_line) AS write_guards
WITH e, w, c, cl, hops, best, weak, folded, write_guards,
     CASE WHEN c IS NULL THEN coalesce(e.changed_guards, []) ELSE coalesce(c.changed_guards, []) END AS cg
UNWIND CASE WHEN size(cg) > 0 THEN cg ELSE [coalesce(cl.no, w.no)] END AS line
WITH DISTINCT coalesce(c.signal, e.signal) AS signal, coalesce(c.edge, e.edge) AS edge, line,
       CASE WHEN size(cg) > 0 THEN 'condition' WHEN c IS NULL THEN 'write' ELSE 'comb' END AS kind,
       CASE WHEN c IS NULL THEN write_guards ELSE coalesce(c.guards, []) END AS guards,
       hops, e.n AS n, e.diff_inputs AS diff_inputs, e.budget AS budget,
       e.uncertainty IS NOT NULL AS uncertain, best, weak, folded,
       c IS NULL AND EXISTS { (e)-[:READS_COMB]->(:CombWrite {delta: 'different'}) } AS comb_unresolved
WITH collect({signal: signal, edge: edge, line: line, kind: kind, guards: guards, hops: hops, n: n,
              diff_inputs: diff_inputs, budget: budget, uncertain: uncertain,
              comb_unresolved: comb_unresolved}) AS rows, best, weak, folded
WITH rows, best, weak, folded, reduce(acc = [], x IN rows | CASE WHEN x.line IN acc THEN acc ELSE acc + x.line END) AS lines
UNWIND rows AS x
RETURN x.signal AS signal, x.edge AS edge, x.line AS line, x.kind AS kind, x.guards AS guards, x.hops AS hops, x.n AS n, x.diff_inputs AS diff_inputs, size(lines) AS lines_named,
       CASE WHEN x.budget IS NULL THEN 'unrated'
            WHEN best > 0 THEN 'inputs_differ'
            WHEN x.uncertain OR weak > 0 OR folded > 0 THEN 'partial'
            WHEN x.comb_unresolved THEN 'comb_unresolved'
            WHEN size(lines) > 1 THEN 'tied'
            ELSE 'clean' END AS confidence
ORDER BY hops, edge DESC, line
