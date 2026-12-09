// Source lines that carry a divergent write ('different' event) in every failing check.
MATCH (o:Obs) WHERE o.fail = true WITH count(o) AS failing MATCH (e:Event {delta: 'different'})-[:AT]->(l:Line) WITH failing, l, count(DISTINCT e.obs) AS checks WHERE checks = failing RETURN l.no AS line, trim(l.text) AS statement, checks, failing ORDER BY line
