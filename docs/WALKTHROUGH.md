# DV → RTL → DV walkthrough (command line)

[Back to README](../README.md)

> Moved from the main README. Section names in parentheses, such as Guarantees and limits, refer to [EVIDENCE.md](EVIDENCE.md).

## One verified DV → RTL → DV flow

This walk-through uses m06, a planted bug in the jump-target computation, and the observation `p03_branches:mem_addr:122`. The agent runs in scripted mode with a fixed tool sequence, without a language model or API key. Every output below was recorded from a run of these commands. Outputs are shortened with `…` where noted. Timestamps and tokens differ per run.

Run these Bash commands from the repo directory after building the image with Docker (see [Try it](../README.md#try-it)). Steps 3 to 5 also need `jq` on the host. Stop the Compose server with `docker compose down` first to free port 8000.

### Step 0. Start a scripted server

```bash
docker run -d --rm --name rtl-scripted -p 8000:8000 rtl-causal-graph:latest \
  python3 agent/server.py --host 0.0.0.0 --port 8000 --scripted
until curl -sf http://127.0.0.1:8000/api/status >/dev/null; do sleep 1; done
```

### Step 1. DV files a bug from the failing pin check

```bash
curl -s -X POST http://127.0.0.1:8000/api/workflow/bug -H 'Content-Type: application/json' \
  -d '{"case":"picorv32-m06","obs_ids":["p03_branches:mem_addr:122"],"actor":"DV engineer","title":"mem_addr mismatch in p03_branches"}'
```

```text
{"ok": true, "bug": {"id": "BUG-1", "title": "mem_addr mismatch in p03_branches", "status": "filed", "actor": "DV engineer", "role": "DV", "owner_role": "RTL", … "disposition": "needs_rtl_review", … "obs_ids": ["p03_branches:mem_addr:122"], "event_ns": []}, "possible_duplicates": []}
```

### Step 2. RTL queries the evidence with the read-only Relate CLI

```bash
docker exec rtl-scripted relate --read-only -d stores/picorv32-m06.rl --markdown \
  'MATCH (e:Event {obs: $id, n: 1})-[:AT]->(l:Line) OPTIONAL MATCH (e)-[r:CAUSED_BY]->(p:Event) RETURN e.signal AS signal, e.edge AS edge, e.time_ns AS time_ns, e.value AS value, e.ref_value AS ref_value, l.no AS line, r.via_kind AS via, p.signal AS parent, p.value AS parent_value, p.delta AS parent_delta ORDER BY parent' \
  --param id=p03_branches:mem_addr:122
```

```text
| signal    | edge | time_ns | value        | ref_value    | line | via       | parent        | parent_value | parent_delta |
|-----------|------|---------|--------------|--------------|------|-----------|---------------|--------------|--------------|
| "reg_out" | 121  | 1200.0  | "0x00000004" | "0x00000014" | 1806 | "control" | "cpu_state"   | "0x08"       | "same"       |
| "reg_out" | 121  | 1200.0  | "0x00000004" | "0x00000014" | 1806 | "data"    | "decoded_imm" | "0x00000008" | "same"       |
| "reg_out" | 121  | 1200.0  | "0x00000004" | "0x00000014" | 1806 | "data"    | "reg_pc"      | "0x0000000c" | "same"       |
```

Event 1 is the write of `reg_out` at Edge 121 (1200 ns) by L1806. It holds `0x00000004` where the reference holds `0x00000014`, while all three recorded parents (`reg_pc`, `decoded_imm`, `cpu_state`) match the reference (`delta = 'same'`). The recorded dependency points to L1806 as the place to inspect, with causation still to be established.

The Relate CLI prints a one-line notice about anonymous usage metrics. Run `relate telemetry off` to disable collection.

### Step 3. RTL asks the scripted agent

```bash
curl -s -X POST http://127.0.0.1:8000/api/ask -H 'Content-Type: application/json' \
  -d '{"case":"picorv32-m06","question":"Why is mem_addr wrong here?","page":{"obs":334}}' > ask.json
jq -r .answer ask.json
jq -c '{answer_kind, steps: [.steps[] | {tool, queries: (.queries | length)}]}' ask.json
jq -c '.proposed_claim | .provenance_token = "…"' ask.json
jq -c '.claim_validation | del(.evidence_rows)' ask.json
```

The value `334` is the `Obs.n` for `p03_branches:mem_addr:122` (`MATCH (o:Obs {id: $id}) RETURN o.n`).

```text
Scripted test run, no language model. `mem_addr` read 0x00000004 at Edge 122, expected 0x00000014. The recorded trace ends at `reg_out` at Edge 121 (L1806). …
{"answer_kind":"hypothesis","steps":[{"tool":"trace_value","queries":7},{"tool":"show_failure","queries":1},{"tool":"show_path","queries":2},{"tool":"highlight_lines","queries":0},{"tool":"submit_claim","queries":0}]}
{"claim":{"case_id":"picorv32-m06","revision_sha":"78add3a1edbfab93929d0d6fc04e84aca0961e8a8e9e0cd5b54f4cf68f162626","run_id":"run-archived-picorv32-m06","obs_id":"p03_branches:mem_addr:122","kind":"event_value","event_n":1,"field":"value","value":"0x00000004"},"input_source":"scripted_model","model":"scripted test sequence","provenance_token":"…"}
{"status":"supported","reason":"VALUE_MATCH","query_id":"claim.event_value.v1"}
```

The free-text answer is labelled a hypothesis and is not validated. Validation applies to the structured `proposed_claim`. The graph tools list the Cypher queries they ran; `highlight_lines` runs none. `submit_claim` lists none because the validator reads the store through its own connection, and its query is named by `query_id`. The server signs each proposal with a `provenance_token`, using a key generated when the server starts. Step 5 forwards the proposal with its token, so the saved verdict records that the claim came unchanged from this agent run. The `jq` commands print `…` in place of the token. `ask.json` holds the real token, so keep it out of shared logs.

### Step 4. The Claim Validator checks the cited value

```bash
jq -c '{case: "picorv32-m06", claim: .proposed_claim.claim}' ask.json |
  curl -s -X POST http://127.0.0.1:8000/api/workflow/claim/validate -H 'Content-Type: application/json' -d @-
BAD='{"kind":"event_value","case_id":"picorv32-m06","revision_sha":"78add3a1edbfab93929d0d6fc04e84aca0961e8a8e9e0cd5b54f4cf68f162626","run_id":"run-archived-picorv32-m06","obs_id":"p03_branches:mem_addr:122","event_n":1,"field":"value","value":"0x00000014"}'
curl -s -X POST http://127.0.0.1:8000/api/workflow/claim/validate -H 'Content-Type: application/json' -d "{\"case\":\"picorv32-m06\",\"claim\":$BAD}"
```

The first request validates the agent's proposal from Step 3. `BAD` is a claim typed by hand with an altered value, kept as a negative control. Its `revision_sha` is the DUT RTL digest; read it from `default_revision.rtl_sha` in `GET /api/workflow/state?case=picorv32-m06`.

```text
{"status": "supported", "reason": "VALUE_MATCH", "query_id": "claim.event_value.v1", "evidence_rows": [{"obs_id": "p03_branches:mem_addr:122", "obs_n": 334, "test": "p03_branches", "event_id": "p03_branches:mem_addr:122#1", "event_n": 1, "kind": "assign", "signal": "reg_out", "edge": 121, "time_ns": 1200.0, "line": 1806, "value": "0x00000004", "pre_value": "0x00000004", "ref_value": "0x00000014", "sample_phase": "DUT post-edge sample before next posedge", "sample_time_ps": 1209999, "bit_width": 32}]}
{"status": "contradicted", "reason": "VALUE_MISMATCH", "query_id": "claim.event_value.v1", "evidence_rows": [ …same row… ]}
```

The validator rejects `0x00000014` even though it is exactly the reference value, because the claim is about what the DUT wrote. Here `pre_value` equals `value`, making this a same-value write (see [Guarantees and limits](EVIDENCE.md#guarantees-and-limits)).

### Step 5. The RTL verdict carries the agent's citation

Submit the negative control first. Then forward the agent's proposal from Step 3 unchanged, adding only the bug, the actor and the verdict kind.

```bash
curl -s -w '\nHTTP %{http_code}\n' -X POST http://127.0.0.1:8000/api/workflow/verdict -H 'Content-Type: application/json' \
  -d "{\"case\":\"picorv32-m06\",\"bug_id\":\"BUG-1\",\"kind\":\"confirmed_rtl_bug\",\"actor\":\"RTL engineer\",\"summary\":\"altered value, negative control\",\"input_source\":\"manual_negative_control\",\"claim\":$BAD}"
jq -c '.proposed_claim + {case: "picorv32-m06", bug_id: "BUG-1", kind: "confirmed_rtl_bug", actor: "RTL engineer"}' ask.json |
  curl -s -w '\nHTTP %{http_code}\n' -X POST http://127.0.0.1:8000/api/workflow/verdict -H 'Content-Type: application/json' -d @-
```

```text
{"reason": "VALUE_MISMATCH"}
HTTP 422
{"ok": true, "verdict": {"id": "VER-1", "bug_id": "BUG-1", "kind": "confirmed_rtl_bug", "actor": "RTL engineer", "role": "RTL", "summary": "", … }, "bug_status": "confirmed", "claim_receipt": {"claim": {…}, "input_source": "scripted_model", "model": "scripted test sequence", "status": "supported", "reason": "VALUE_MATCH", "query_id": "claim.event_value.v1", "evidence_rows": [ … ]}}
HTTP 200
```

A rejected citation writes nothing. The accepted verdict stores the claim receipt in the workspace store: the claim and evidence rows from Step 3's proposal, its source `scripted_model` with the model label, and the status, reason and query ID. The verdict response does not contain the token. The server accepts a scripted source only with a matching token: a proposal without its token, with a different token or with a changed claim is refused with `CLAIM_SOURCE_UNVERIFIED`. The evidence check runs before the source check: a changed claim that the evidence still supports is refused with `CLAIM_SOURCE_UNVERIFIED`, while a changed DUT value fails the evidence check first and returns `VALUE_MISMATCH`. A claim sent without `input_source`, such as one typed by hand, is recorded as `manual_input`.

### Step 6. DV reads the result back

```bash
curl -s 'http://127.0.0.1:8000/api/workflow/state?case=picorv32-m06&role=DV'
```

```text
"bugs": [{"id": "BUG-1", … "status": "confirmed", …}]
"verdicts": [{"id": "VER-1", "bug_id": "BUG-1", "kind": "confirmed_rtl_bug", "actor": "RTL engineer", "role": "RTL", "created_at": "…"}]
```

The DV view omits the verdict summary, the claim receipt and RTL source line numbers. It keeps pin-level facts: cluster pins, sample observation, and actual and expected pin values. Here `role=DV` selects the DV view on a server started in the default RTL role. A server started with `--workflow-role DV` enforces that role and refuses the RTL endpoints (`/api/ask`, `/api/workflow/claim/validate`, `/api/workflow/verdict`) with `ROLE_FORBIDDEN` (see `agent/server.py`).

### Step 7. Check the shipped evidence and stop the server

```bash
docker exec rtl-scripted sha256sum stores/picorv32-m06.rl
docker stop rtl-scripted
```

```text
1cd50ac127a1664cccb740c57f0bf473038bba4a15ca223596035ef86335472c  stores/picorv32-m06.rl
```

Workflow writes (bugs, verdicts and receipts) go to `workspace/picorv32-m06.rl` inside the container, a copy-on-write workspace store. The shipped evidence stays unchanged and `--rm` discards the workspace when the container stops.

The browser follows the same path in the DV and RTL desks, where DV files a bug from a failing check, RTL writes a verdict and DV sees the result.
