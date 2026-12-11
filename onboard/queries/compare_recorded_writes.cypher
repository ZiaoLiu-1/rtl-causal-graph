// Find a source-mapped divergent assignment with no recorded inputs in the selected check.
// Event.obs identifies the check that owns each record. Only counts from the peer record are compared.
MATCH (selected:Obs {id: $obs, fail: true})-[:ROOT_EVENT]->(r:Event)
MATCH p = ANY SHORTEST (r)-[:CAUSED_BY]->*(leaf:Event {kind: 'assign', delta: 'different'})
WHERE leaf.obs = selected.id
MATCH (leaf)-[:AT]->(l:Line)
WITH selected, leaf, l, COUNT { (leaf)-[:CAUSED_BY]->(:Event) } AS inputs
WHERE inputs = 0
MATCH (l)<-[:AT]-(peer:Event {kind: 'assign', delta: 'different'})
WHERE peer.obs <> leaf.obs AND peer.signal = leaf.signal
  AND peer.edge = leaf.edge AND peer.time_ns = leaf.time_ns AND peer.bit_mask = leaf.bit_mask
  AND peer.value = leaf.value AND peer.ref_value = leaf.ref_value AND peer.pre_value = leaf.pre_value
MATCH (other:Obs {id: peer.obs, fail: true})
WHERE other.test = selected.test AND other.subcase = selected.subcase
WITH other, leaf, l, peer, inputs, COUNT { (peer)-[:CAUSED_BY]->(:Event) } AS peer_inputs
WHERE peer_inputs > 0
RETURN DISTINCT other.id AS other_check, leaf.signal AS signal, leaf.edge AS edge, l.no AS line,
       inputs, peer_inputs, leaf.n AS selected_event, peer.n AS other_event
ORDER BY peer_inputs DESC, other_check, selected_event, other_event, line
