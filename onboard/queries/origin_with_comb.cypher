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
// Added columns, to tell a clean answer from a doubtful one: diff_inputs (the origin write's differing data inputs),
// lines_named (distinct lines in this answer) and confidence, the first that applies of:
//   unrated          the store has no Event.budget (built before these properties): no signal
//   inputs_differ    even the best candidate reads registers or inputs that already differ: the change is upstream of
//                    what the graph recorded (loop compression, memories), the named line is downstream of it
//   partial          the cause tree has events without a reference value or with unknown bits (memory words, X), the
//                    origin has uncertainty, or the build found folded constants that differ (CaseMeta.folded_constants)
//   comb_unresolved  the origin write reads a divergent CombWrite but none with matching inputs: the difference is
//                    inside combinational logic the query could not narrow down; the write is downstream of it
//   tied             more than one line qualifies
//   clean            one line, its write's inputs all match the reference run, nothing above applies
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
WITH e, w, hops, best, weak, folded, c, cl, CASE WHEN c IS NULL THEN coalesce(e.changed_guards, []) ELSE coalesce(c.changed_guards, []) END AS cg
UNWIND CASE WHEN size(cg) > 0 THEN cg ELSE [coalesce(cl.no, w.no)] END AS line
WITH DISTINCT coalesce(c.signal, e.signal) AS signal, coalesce(c.edge, e.edge) AS edge, line,
       CASE WHEN size(cg) > 0 THEN 'condition' WHEN c IS NULL THEN 'write' ELSE 'comb' END AS kind,
       w.no AS written_at, hops, e.n AS n, e.diff_inputs AS diff_inputs, e.budget AS budget,
       e.uncertainty IS NOT NULL AS uncertain, best, weak, folded,
       c IS NULL AND EXISTS { (e)-[:READS_COMB]->(:CombWrite {delta: 'different'}) } AS comb_unresolved
WITH collect({signal: signal, edge: edge, line: line, kind: kind, written_at: written_at, hops: hops, n: n,
              diff_inputs: diff_inputs, budget: budget, uncertain: uncertain,
              comb_unresolved: comb_unresolved}) AS rows, best, weak, folded
WITH rows, best, weak, folded, reduce(acc = [], x IN rows | CASE WHEN x.line IN acc THEN acc ELSE acc + x.line END) AS lines
UNWIND rows AS x
RETURN x.signal AS signal, x.edge AS edge, x.line AS line, x.kind AS kind, x.written_at AS written_at,
       x.hops AS hops, x.n AS n, x.diff_inputs AS diff_inputs, size(lines) AS lines_named,
       CASE WHEN x.budget IS NULL THEN 'unrated'
            WHEN best > 0 THEN 'inputs_differ'
            WHEN x.uncertain OR weak > 0 OR folded > 0 THEN 'partial'
            WHEN x.comb_unresolved THEN 'comb_unresolved'
            WHEN size(lines) > 1 THEN 'tied'
            ELSE 'clean' END AS confidence
ORDER BY hops, edge DESC, line
