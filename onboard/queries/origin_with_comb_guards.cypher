// As origin_with_comb, plus guards: for a combinational statement, the if / case lines of the branches taken to
// reach it (CombWrite.guards); for a write, the condition lines of its control CAUSED_BY edges.
MATCH (:Obs {id: $obs})-[:ROOT_EVENT]->(r:Event)
MATCH p = ANY SHORTEST (r)-[:CAUSED_BY]->*(e:Event {delta: 'different'})
WHERE (EXISTS { (e)-[:CAUSED_BY]->(:Event) }
       OR EXISTS { (e)-[:READS_COMB]->+(:CombWrite {delta: 'different', diff_inputs: 0, unknown_inputs: 0}) }
       OR (e.kind IN ['assign', 'mem_write'] AND e.budget > 0 AND e.uncertainty IS NULL))
  AND NOT EXISTS { MATCH (e)-[:CAUSED_BY]->(x:Event) WHERE x.delta <> 'same' }
MATCH (e)-[:AT]->(w:Line)
OPTIONAL MATCH (e)-[:READS_COMB]->+(c:CombWrite {delta: 'different', diff_inputs: 0, unknown_inputs: 0})-[:COMB_AT]->(cl:Line)
OPTIONAL MATCH (e)-[g:CAUSED_BY {via_kind: 'control'}]->(:Event)
WITH e, w, c, cl, p, collect(DISTINCT g.via_line) AS write_guards
RETURN DISTINCT coalesce(c.signal, e.signal) AS signal, coalesce(c.edge, e.edge) AS edge, coalesce(cl.no, w.no) AS line,
       CASE WHEN c IS NULL THEN 'write' ELSE 'comb' END AS kind,
       CASE WHEN c IS NULL THEN write_guards ELSE coalesce(c.guards, []) END AS guards, length(p) AS hops, e.n AS n
ORDER BY hops, edge DESC, line
