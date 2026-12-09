// Divergence origin for one failing check ($obs = Obs.id), down to the statement or condition where it starts.
// The origin write e: a divergent write on the cause path none of whose recorded causes differs from the
// reference run. It needs at least one recorded cause, or a clean CombWrite (below), or, for a register or memory
// write whose conditions were traced (budget > 0) and whose inputs are all known, no cause at all: such a write
// reads only constants or top-level inputs, so its own statement computed the difference. Among the candidate
// writes, only those with the fewest differing data inputs (Event.diff_inputs, compared at the write's sample) are
// kept: a write whose register inputs already differ is downstream of the change even when the recorded causes
// (which loop compression can take from an older, matching write) all match.
// Inside e: a CombWrite (value of an `always @*` variable) that differs while every input of its statement matches
// the reference run is where the divergence starts (kind 'comb'). If an if / case / ?: on the way to that statement
// (or to the write itself, when there is no such CombWrite) took another branch than in the reference run while
// the signals it reads match, that condition line is named instead (kind 'condition'). Otherwise the write's own
// line is named (kind 'write'). written_at is the write's line, n its event number.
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
WITH e, w, hops, c, cl, CASE WHEN c IS NULL THEN coalesce(e.changed_guards, []) ELSE coalesce(c.changed_guards, []) END AS cg
UNWIND CASE WHEN size(cg) > 0 THEN cg ELSE [coalesce(cl.no, w.no)] END AS line
RETURN DISTINCT coalesce(c.signal, e.signal) AS signal, coalesce(c.edge, e.edge) AS edge, line,
       CASE WHEN size(cg) > 0 THEN 'condition' WHEN c IS NULL THEN 'write' ELSE 'comb' END AS kind,
       w.no AS written_at, hops, e.n AS n
ORDER BY hops, edge DESC, line
