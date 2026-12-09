// As origin_for_check, plus guards: the condition lines (via_line) of the origin's control CAUSED_BY edges.
MATCH (:Obs {id: $obs})-[:ROOT_EVENT]->(r:Event)
MATCH p = ANY SHORTEST (r)-[:CAUSED_BY]->*(e:Event {delta: 'different'})
WHERE EXISTS { (e)-[:CAUSED_BY]->(:Event) }
  AND NOT EXISTS { MATCH (e)-[:CAUSED_BY]->(x:Event) WHERE x.delta <> 'same' }
MATCH (e)-[:AT]->(l:Line)
OPTIONAL MATCH (e)-[g:CAUSED_BY {via_kind: 'control'}]->(:Event)
WITH e, l, p, collect(DISTINCT g.via_line) AS guards
RETURN e.signal AS signal, e.edge AS edge, l.no AS line, guards, length(p) AS hops, e.n AS n
ORDER BY hops, edge DESC
