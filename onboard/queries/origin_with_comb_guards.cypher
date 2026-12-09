// As origin_with_comb, plus guards: for a combinational statement, the if / case lines of the branches taken to
// reach it (CombWrite.guards); for a write, the condition lines of its control CAUSED_BY edges. A 'condition'
// row has the same guards as the statement or write it leads to. Candidate writes are chosen as in origin_with_comb.
MATCH (:Obs {id: $obs})-[:ROOT_EVENT]->(r:Event)
MATCH p = ANY SHORTEST (r)-[:CAUSED_BY]->*(e:Event {delta: 'different'})
WHERE (EXISTS { (e)-[:CAUSED_BY]->(:Event) }
       OR EXISTS { (e)-[:READS_COMB]->+(:CombWrite {delta: 'different', diff_inputs: 0, unknown_inputs: 0}) }
       OR (e.kind IN ['assign', 'mem_write'] AND e.budget > 0 AND e.uncertainty IS NULL))
  AND NOT EXISTS { MATCH (e)-[:CAUSED_BY]->(x:Event) WHERE x.delta <> 'same' }
WITH collect({e: e, hops: length(p)}) AS cands
WITH cands, reduce(m = 1000000, c IN cands | CASE WHEN coalesce(c.e.diff_inputs, 0) < m
                                                 THEN coalesce(c.e.diff_inputs, 0) ELSE m END) AS best
UNWIND cands AS cand
WITH cand.e AS e, cand.hops AS hops, best WHERE coalesce(e.diff_inputs, 0) = best
MATCH (e)-[:AT]->(w:Line)
OPTIONAL MATCH (e)-[:READS_COMB]->+(c:CombWrite {delta: 'different', diff_inputs: 0, unknown_inputs: 0})-[:COMB_AT]->(cl:Line)
OPTIONAL MATCH (e)-[g:CAUSED_BY {via_kind: 'control'}]->(:Event)
WITH e, w, c, cl, hops, collect(DISTINCT g.via_line) AS write_guards
WITH e, w, c, cl, hops, write_guards,
     CASE WHEN c IS NULL THEN coalesce(e.changed_guards, []) ELSE coalesce(c.changed_guards, []) END AS cg
UNWIND CASE WHEN size(cg) > 0 THEN cg ELSE [coalesce(cl.no, w.no)] END AS line
RETURN DISTINCT coalesce(c.signal, e.signal) AS signal, coalesce(c.edge, e.edge) AS edge, line,
       CASE WHEN size(cg) > 0 THEN 'condition' WHEN c IS NULL THEN 'write' ELSE 'comb' END AS kind,
       CASE WHEN c IS NULL THEN write_guards ELSE coalesce(c.guards, []) END AS guards, hops, e.n AS n
ORDER BY hops, edge DESC, line
