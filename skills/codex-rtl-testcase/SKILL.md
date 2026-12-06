---
name: codex-rtl-testcase
description: Query an RTL causal graph (.rl) via Relate MCP or Python, diagnose failing hardware paths via CAUSED_BY relationships, and generate/simulate targeted testcases to confirm root causes or cover untested branches.
---

# Relationship-Driven RTL Debugging & Testcase Generation

Use this workflow when analyzing a Verilog/RTL simulation failure recorded in a portable Relate `.rl` causal graph store.

## 1. Connect to the `.rl` Store

Either configure Relate's read-only MCP server:

```bash
npx rtl-causal-graph mcp stores/picorv32-m06.rl --print-config
```

Or launch stdio MCP directly if `relate` CLI is installed:

```bash
npx rtl-causal-graph mcp stores/picorv32-m06.rl
```

## 2. Run the 4 Core Graph Queries

### A. Per-testcase pass/fail matrix
```cypher
MATCH (o:Obs)
RETURN o.test AS test, count(o) AS total_obs,
       sum(CASE WHEN o.fail THEN 0 ELSE 1 END) AS pass_obs,
       sum(CASE WHEN o.fail THEN 1 ELSE 0 END) AS fail_obs
ORDER BY fail_obs DESC, test ASC
```

### B. Trace a wrong output value back along data-flow `CAUSED_BY` edges
```cypher
MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(r:Event)
WITH o, r ORDER BY o.start_edge ASC LIMIT 1
MATCH p = (r)-[:CAUSED_BY {via_kind: 'data'}]->*(e:Event)
WHERE e.value = r.value
OPTIONAL MATCH (e)-[:AT]->(l:Line)
RETURN o.test AS test, o.out AS output, o.start_edge AS fail_edge,
       [x IN nodes(p) | {sig: x.signal, edge: x.edge, val: x.value}] AS chain,
       l.no AS origin_line, trim(l.text) AS origin_code
ORDER BY length(p) DESC LIMIT 1
```

### C. Coverage gap: which tests hit a suspect line vs which passed, and what branches gate it
```cypher
MATCH (o:Obs {fail: true})-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY]->*(e:Event)-[:AT]->(:Line {no: $line})
WITH o.test AS test, count(DISTINCT o) AS failures
RETURN test, failures ORDER BY failures DESC
```

```cypher
MATCH (e:Event)-[:AT]->(:Line {no: $line})
MATCH (e)-[c:CAUSED_BY {via_kind: 'control'}]->(k:Event)
RETURN c.via_line AS decision_line, k.signal AS gating_signal, count(*) AS times
ORDER BY times DESC LIMIT 8
```

## 3. Synthesize & Run a Minimal Targeted Testcase

Using the gating conditions and input registers from Query B & C, write a minimal RV32I assembly program (no GCC needed — pure-Python assembler in `pipeline/rv32_asm.py`) and run it against Golden vs DUT:

```bash
cat <<'EOF' > /tmp/probe.s
addi x1, x0, 1
addi x2, x0, 2
bne  x1, x2, target
addi x3, x0, 99
target:
addi x3, x0, 42
sw   x3, 0x100(x0)
ebreak
EOF

python3 pipeline/run_testcase.py --case picorv32-m06 --name t_bne_probe --asm-file /tmp/probe.s
```

Verify that:
1. A **confirmation probe** targeting the suspect arithmetic/branch reproduces the mismatch in minimal cycles with the suspect line on its `CAUSED_BY` trail.
2. A **control probe** avoiding that branch passes cleanly (`PASS`) against Golden.

## 4. Visualize Live in the Interactive Debugger

Open the UI (`npx rtl-causal-graph open`) and run the same probe in the **+ Generate Testcase** modal (or let the agent call `run_generated_testcase`) to inspect its live datapath, waveform, and highlighted Verilog lines.
