// Divergent samples and the coverage of their recorded immediate inputs for one failing check.
// A missing line or zero recorded inputs is an evidence boundary.
MATCH (:Obs {id: $obs})-[:ROOT_EVENT]->(r:Event)
MATCH p = ANY SHORTEST (r)-[:CAUSED_BY]->*(e:Event {delta: 'different'})
OPTIONAL MATCH (e)-[:AT]->(l:Line)
RETURN e.signal AS signal, e.edge AS edge, l.no AS line,
       COUNT { (e)-[:CAUSED_BY]->(:Event) } AS inputs,
       COUNT { (e)-[:CAUSED_BY]->(:Event {delta: 'same'}) } AS matching_inputs,
       COUNT { (e)-[:CAUSED_BY]->(:Event {delta: 'different'}) } AS differing_inputs,
       e.value AS actual, e.ref_value AS reference, length(p) AS hops, e.n AS event, e.kind AS kind
ORDER BY hops, event
