// Two source nodes have the same line number to catch matches across different source locations.
CREATE (:Line {file: 'dut', no: 12}), (:Line {file: 'other', no: 12})
WITH ['selected', 'peer-a', 'peer-b', 'other-test', 'other-subcase', 'other-file', 'other-signal',
      'other-edge', 'other-time', 'other-mask', 'other-value', 'other-ref', 'other-prev',
      'passing', 'hold', 'not-divergent', 'no-input'] AS tags
UNWIND range(0, size(tags)-1) AS i
WITH i, tags[i] AS tag
WITH i, tag, CASE WHEN $numeric_owner THEN i ELSE tag END AS owner
MATCH (line:Line) WHERE line.file = CASE tag WHEN 'other-file' THEN 'other' ELSE 'dut' END
CREATE (o:Obs {n: i, id: tag, test: CASE tag WHEN 'other-test' THEN 'b' ELSE 'a' END,
               subcase: CASE tag WHEN 'other-subcase' THEN 'part2' ELSE 'part1' END, fail: tag <> 'passing'}),
       (root:Event {n: i*3, obs: owner, kind: 'pin_mismatch'}),
       (w:Event {n: i*3+1, obs: owner, kind: CASE tag WHEN 'hold' THEN 'hold' ELSE 'assign' END,
                 delta: CASE tag WHEN 'not-divergent' THEN 'same' ELSE 'different' END,
                 signal: CASE tag WHEN 'other-signal' THEN 'out2' ELSE 'out' END,
                 edge: CASE tag WHEN 'other-edge' THEN 9 ELSE 8 END,
                 time_ns: CASE tag WHEN 'other-time' THEN 81 ELSE 80 END,
                 bit_mask: CASE tag WHEN 'other-mask' THEN '0x3' ELSE '0x1' END,
                 value: CASE tag WHEN 'other-value' THEN '0x9' ELSE '0x1' END,
                 pre_value: CASE tag WHEN 'other-prev' THEN '0x9' ELSE '0x0' END,
                 ref_value: CASE tag WHEN 'other-ref' THEN '0x9' ELSE '0x0' END}),
       (o)-[:ROOT_EVENT]->(root), (root)-[:CAUSED_BY]->(w), (w)-[:AT]->(line)
WITH tag, owner, i, w
UNWIND CASE WHEN tag IN ['selected', 'no-input'] THEN [] ELSE [1] END AS emit
CREATE (w)-[:CAUSED_BY]->(:Event {n: i*3+2, obs: owner, delta: 'same'})
