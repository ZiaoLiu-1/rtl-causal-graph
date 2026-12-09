// Divergence origin for one failing check ($obs = Obs.id), down to combinational statements. The origin write is
// found as in origin_for_check. When that write reads a value of an `always @*` variable (a CombWrite) that
// differs from the reference run while every input of its statement matches the reference run, the row names
// that statement (kind 'comb'); otherwise it names the write (kind 'write'). written_at is the write's line.
// A write with no CAUSED_BY edge counts as an origin only through such a CombWrite.
MATCH (:Obs {id: $obs})-[:ROOT_EVENT]->(r:Event)
MATCH p = ANY SHORTEST (r)-[:CAUSED_BY]->*(e:Event {delta: 'different'})
WHERE (EXISTS { (e)-[:CAUSED_BY]->(:Event) }
       OR EXISTS { (e)-[:READS_COMB]->+(:CombWrite {delta: 'different', diff_inputs: 0, unknown_inputs: 0}) })
  AND NOT EXISTS { MATCH (e)-[:CAUSED_BY]->(x:Event) WHERE x.delta <> 'same' }
MATCH (e)-[:AT]->(w:Line)
OPTIONAL MATCH (e)-[:READS_COMB]->+(c:CombWrite {delta: 'different', diff_inputs: 0, unknown_inputs: 0})-[:COMB_AT]->(cl:Line)
RETURN DISTINCT coalesce(c.signal, e.signal) AS signal, coalesce(c.edge, e.edge) AS edge, coalesce(cl.no, w.no) AS line,
       CASE WHEN c IS NULL THEN 'write' ELSE 'comb' END AS kind, w.no AS written_at, length(p) AS hops, e.n AS n
ORDER BY hops, edge DESC, line
