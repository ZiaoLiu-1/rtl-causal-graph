# RTL Causal Graph

**A queryable hardware-debugging evidence layer shared by people and AI.** When a simulation check fails, the project records pin checks, waveform samples, the register and memory writes on the failure's recorded dependency path, and the RTL lines behind them in single-file Relate graph databases (`.rl`). A DV engineer, an RTL engineer and an AI agent read the same evidence with Cypher. Before a structured citation (an event value or an upstream path) is written into a bug verdict, the Claim Validator re-reads the evidence and rejects any mismatch. Accepted citations are stored with a receipt. Free-text answers and causal interpretations are not validated.

The bundled example is [PicoRV32](https://github.com/YosysHQ/picorv32), with seven RV32I programs across three planted-bug cases (m01, m06, m22).

<details>
<summary>Show a worked example in the debugger</summary>

![A failing memory-address check with its cause path, waveform and source](docs/screenshot.png)

</details>

## Quick start (Docker)

Requires Docker with Compose v2.

```bash
git clone <this repository> rtl-causal-graph
cd rtl-causal-graph
docker compose up --build
```

The image contains Icarus Verilog, Yosys, Python 3, Node 22 and the Relate CLI v1.5.0 (see the `Dockerfile`). The first build downloads packages and takes several minutes. `docker compose up` serves the app on <http://127.0.0.1:8000> and runs the self-tests in the background. Check the `selftest` field at `/api/status` for progress. Without `OPENAI_API_KEY`, the browser runs guided mode without a model. Stop with Ctrl+C, then run `docker compose down`.

Run the full test suite in the image: `docker run --rm rtl-causal-graph:latest self-test`.

## One verified DV → RTL → DV flow

This walk-through uses m06, a planted bug in the jump-target computation, and the observation `p03_branches:mem_addr:122`. The agent runs in scripted mode with a fixed tool sequence, without a language model or API key. Every output below was recorded from a run of these commands. Outputs are shortened with `…` where noted. Timestamps and tokens differ per run.

Run these Bash commands from the repo directory after building the image in Quick start. Steps 3 to 5 also need `jq` on the host. Stop the Compose server with `docker compose down` first to free port 8000.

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

The validator rejects `0x00000014` even though it is exactly the reference value, because the claim is about what the DUT wrote. Here `pre_value` equals `value`, making this a same-value write (see Guarantees and limits).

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

## Evidence files

| File | Contents | Who writes it |
|---|---|---|
| `stores/picorv32-{m01,m06,m22}.rl` | Native Relate stores with observations, events, `CAUSED_BY` edges, lines, waveform samples and case metadata. Frozen since Day 2 (commit `05d63d5b`). | `pipeline/build_graph.py` |
| `web/data/picorv32-*.json.gz` | Compact exports loaded into the browser's in-memory Relate WASM graph. Frozen with the stores. | `pipeline/export_web.py` |
| `web/data/*.reveal.json` | Planted reference diffs, fetched only after the user opts in with **Show planted change** in Triage or **Planted diff** in the header. The session is then marked as revealed. | `pipeline/export_web.py` |
| `workspace/<case>.rl` | Copy-on-write stores for bugs, verdicts, runs, claim receipts and appended probe results. Shipped stores stay unchanged. | The server |
| `web/data/counterfactual_receipts.json` | Receipt for the four-arm m06 Icarus intervention. It uses the older key names `decoy_edge` and `decoy_ns`; the UI reads the newer names and falls back to these. `wrong_tick` is the ID of one arm. | `python3 tests/witness_gate.py counterfactual --write-receipt` |

The Claim Validator binds the native stores to these SHA-256 digests (`ARCHIVES` in `agent/claim_validator.py`).

| Case | SHA-256 |
|---|---|
| m01 | `bf964bf62fbcf9f111a6717b970a4115d70df1c0e17bbc5f2902bdacad451773` |
| m06 | `1cd50ac127a1664cccb740c57f0bf473038bba4a15ca223596035ef86335472c` |
| m22 | `64c3d2ce0ac7544a7c78f8a90cac7392faf435173c86b77f48845503b9c56d94` |

## Guarantees and limits

| Topic | What holds | Limit |
|---|---|---|
| Control-dependence budget | The `--hops` option in `pipeline/build_graph.py` defaults to 2. At each active if/case mux, memory read address and memory write enable or address, the slicer also follows the deciding signal with one hop less. It follows data dependencies within the slice's work budget. | With the default, the slice omits causes more than two control decisions away, and it can stop earlier when the work budget is spent. A missing edge does not establish independence. |
| Work budget | `configs/picorv32.json` sets `cap` to 20,000 work items per slice. The slicer counts items taken from its work stack, not graph nodes. One item can cover several bits and add several nodes or none: with `cap` set to 1, a slice of a three-input test design completed with 4 nodes. | A slice stops when the budget is spent. The `.rl` carries no truncation marker. |
| Instance compression | With `compress: "instance"`, the slicer skips a register-bit assignment already expanded in that slice with an equal or higher control budget. For a new assignment through an already expanded statement path, it jumps to the latest earlier assignment that went another way (see the docstring in `pipeline/slicer.py`). | Distinct loop iterations can remain in the slice. The stored path can omit intermediate writes. |
| Write events | Events group register bits by edge and statement. A memory read finds each bit's writer using its own write enable (`bit_mask`). | The Yosys RTLIL netlist path supplies inferred assignments, including same-value writes where `value` equals `pre_value`. These writes need not change the waveform. In the shipped stores, 64–72% of assignment events are same-value writes. |
| X and unknown values | When a mux select or a write enable is X, the slicer keeps every candidate arm and tags the event with `uncertainty` (`unknown_select@L<n>`, `unknown_enable@L<n>`) and its `input_ports`. An unknown memory address is tagged `unknown_address@L<n>`. At a known read address, the slicer also follows earlier writes whose uncertain address could match it. At an unknown read address it searches for no writer: the slice keeps the unresolved read and its address dependency, with zero candidate writers. A trace through a tagged event reports `uncertain_dependency` without naming a single source. A read of memory bits with no recorded simulation-time write is tagged `unwritten_memory@L<read line>`. The slicer assigns no probabilities. | Memory preloaded before time 0 (for example by `$readmemh`) has no simulation-time write, so every bit of such a read is marked unwritten. In a one-byte test that read `0xA5` from a `$readmemh` file, all eight bits were marked unwritten. |
| Where uncertainty tags exist | Stores built by `pipeline/build_graph.py` from commit `5a7b827` on and live probes (**+ Test**, Fork) from `fccb08b` on. The `unwritten_memory` tag dates from `6eb3760`. | The shipped frozen stores predate these tags. Readers treat the absent `uncertainty` field as empty, so traces from these stores never report `uncertain_dependency`. |
| Frozen files and rebuilds | The three native stores and three web exports are frozen. The native stores are hash-checkable against the digests above. | A from-scratch rebuild may pick a different primary `CAUSED_BY` parent among equally short candidates. On m06, with the pipeline at `5a7b827` (whose rebuilds match `6eb3760` after renumbering), changing only the Python hash seed changed the primary parent of 3,531 of 26,902 non-root events (13.1%), while edge endpoint pairs, event step values and all 68 failure trace verdicts stayed the same. A rebuild with the current slicer also differs in content, keeping more candidate lines under unknown selects. With the same commit, image and `PYTHONHASHSEED`, two rebuilds of m06 produced a byte-identical web JSON export, but the native `.rl` files still differed byte for byte; the cause is not yet determined. A different hash seed also changes the web JSON export. |
| Claim Validator | Supports `event_value` and `upstream_path`. The run, revision SHA and observation must resolve to an archived store bound by digest. Values are compared at the recorded bit width. | Probes, other revisions or unprovable membership return `SCOPE_UNVERIFIED`. The claimed field decides: a field holding X cannot support a determinate value (`insufficient_evidence`, `INDETERMINATE_VALUE`). For m06 event 12569 (`p07_loop:mem_addr:138`), a claim that its DUT `pre_value` is `0x00000001` is supported, while the same value claimed for its X `ref_value` is not. `supported` means the cited fact matches recorded evidence. Causal interpretation remains separate. |
| Oracle | Differential golden RTL uses the unmodified `examples/picorv32/src/picorv32.v`. Archived programs use open-loop Yosys pin replay, sampled just before the next rising edge. | A check passes when the DUT and reference four-state bit strings are equal. The displayed hex can hide a difference: DUT `x001` against reference `x010` fails although both display as `0xX`. Each shipped store counts 21 checks whose value contains X on both sides as passing. Their slices add 301 passing line incidences to the counts used by Ochiai. |
| Ranking | Ochiai suspiciousness over the lines each observation's slice touches is shown as a hint. | Slice containment cannot establish causation. Shipped ranks come from the frozen stores. A rebuild with the current slicer ranks lines differently. How ranking should treat candidate arms under unknown selects is an open decision. |
| Counterfactual check | On m06, `tests/witness_gate.py` runs four Icarus arms. Flipping `reg_out` bit 4 at 1200.001 ns restores `0x14`. The same flip at 1190.001 ns (earlier-write negative control) and flipping bit 0 at 1200.001 ns (same-edge other-bit negative control) both fail to restore it. Forcing the golden design's bit 4 to 0 reproduces the failure. | The receipt covers one observation in one case. No other case has an intervention receipt. |
| MCP snapshot | See MCP access and what it hides. | Snapshot redaction provides no isolation guarantee. |

## Historical measurements (earlier slicer)

These numbers were measured before the Day 3 changes, with an earlier version of the slicer and the original pass/fail comparison. The raw evaluation data is absent from this repository, so the measurements cannot be recomputed from it. Each row has its own denominator.

| Question | Result | Denominator |
|---|---|---|
| Did any check detect the mutation? | 13/30 | 30 random single-line PicoRV32 mutations, seven programs |
| Did any failing check's recorded cause tree contain the changed line? | 13/13 | the 13 detected mutations |
| Did the first failing check's tree contain the changed line? | 12/13 | the 13 detected mutations |
| Did Ochiai rank the changed line in the top three? | 1/13 | the 13 detected mutations |
| Tiny Tapeout: detected | 24/30 | 30 mutations |
| Tiny Tapeout: Ochiai top three | 13/24 | the 24 detected mutations |

Containment measures whether the slice includes the planted line. Other lines are on the same tree. The ranking computation in the current code is unchanged.

## AI model: what judges need

The server uses OpenAI's Responses API. In `agent/server.py`, `OPENAI_BASE_URL` defaults to `https://api.openai.com/v1` and `OPENAI_MODEL` defaults to `gpt-5-mini`.

Set `OPENAI_API_KEY` in the environment of the process running `agent/server.py`. With Compose, export it in the shell before `docker compose up`. The `docker-compose.yml` passes `OPENAI_API_KEY` and `OPENAI_MODEL` into the container. With `docker run`, add `-e OPENAI_API_KEY -e OPENAI_MODEL`. Only the server reads the key for `responses_call`. `/api/status` reports agent and draft availability, the model name, the workflow role, whether the testcase runner is available, local source paths, supported runner cases, any custom store, the self-test state and workspace cases. It does not include the key.

| Mode | How to run | What it shows | Model call |
|---|---|---|---|
| Scripted | `agent/server.py --scripted` (see the DV → RTL → DV flow) | A fixed tool sequence. Answers start with “Scripted test run, no language model.” | None |
| Mocked | `npm test` (`test_mocked_openai_wrong_and_unsupported_claims_remain_verbatim` in `tests/test_claim_validator.py`) | Replaces `responses_call` in-process and checks that wrong and unsupported model claims are kept verbatim and rejected. | None (no network) |
| Real model | Set `OPENAI_API_KEY` and start the server without `--scripted`. | Open-ended questions and AI-drafted testcases. | Yes, paid by the key owner |

All acceptance runs for this submission used scripted mode or mocked tests. A real-model round trip has not yet been recorded. The real-model run and demo recording wait for an authorized key. Without a key, the browser's guided mode and all graph queries work.

For Codex or Claude Code workflows via MCP, see [`skills/codex-rtl-testcase/SKILL.md`](skills/codex-rtl-testcase/SKILL.md).

## MCP access and what it hides

`rtl-graph mcp <store.rl>` starts Relate's read-only stdio MCP server (`relate serve --mcp stdio`) on a disposable snapshot of the store. Add `--print-config` to print the client configuration. The snapshot reduces `CaseMeta` to public fields, dropping `mutated_lines`, `mutant_note` and `has_ground_truth`. A case name containing an `at L<n>` line hint is replaced by the case ID (see `pipeline/mcp_blind.py` and `pipeline/case_metadata.py`).

Event values, `ref_value` and `delta` remain queryable. The internal reference run determines `delta`, so an agent can use the reference in this diagnostic mode. The project makes no blind-evaluation claim: isolation of agent tools, HTTP, files and generated client configs has not been verified.

## Browser UI

- **Triage** queries the pass/fail matrix and offers **Show planted change** to reveal the reference diff. The header's **Planted diff** control reveals it too. Both fetch the reveal file only after the click.
- **Browse RTL** shows the selected case's DUT source and queries line coverage when you select a line. For m06 that is `examples/picorv32/cases/m06/project.v`, where L1806 subtracts; the golden `examples/picorv32/src/picorv32.v` adds.
- **Graph** offers Custom, Dagre and ELK layouts. **Exclude L###** re-ranks remaining hubs through parameterized Cypher without mutating evidence.
- **Debug** follows recorded writes and shows the four m06 intervention arms described in Guarantees and limits. In m22 every failing check's trace ends at the pin driver L585. For `p01_alu:mem_instr:103` and the Edge 103 checks of the six other programs, the pin's input from L1950 matches the reference (`delta = 'same'`), so the trace does not stop there.
- **+ Test** runs RV32I probes with Icarus Verilog and Yosys and appends the results.
- **DV and RTL desks** show the bug and verdict workflow.

The browser imports a compact export into a fresh **in-memory Relate WASM graph**. The export retains observation and event numbers, failing-check relationships and waveform samples. The browser sets `Line.passing_reads` from the export's passing-read counts; native `.rl` Line nodes have no such property. Browser WASM does not directly open `.rl` here. Relate WASM supports persistence through OPFS, which this application leaves unused. [Relate storage and bindings](https://neo4j.com/labs/genai-ecosystem/relate/)

| Capability | Local CLI / server |
|---|---|
| Triage, waveform, causal graph, guided trace and Cypher console | In-tab WASM |
| Load a custom native store | `rtl-graph open <store.rl>` exports it for the browser |
| Copy the focused file and line | Yes, with a VS Code link for verified local source |
| Run RV32I probes and append results | Supported bundled cases with Icarus Verilog and Yosys |
| Open-ended agent and AI-drafted probes | Optional, server-side `OPENAI_API_KEY` (see AI model: what judges need) |
| Native MCP access | `rtl-graph mcp <store.rl>` with the Relate CLI |

Select **Graph**, then **Event graph**, for the selected observation's cone (Graph opens on **Suite convergence**): recorded dependencies within two `CAUSED_BY` relationships of its failed pin (`*0..2`). Suite-wide views use other traversals. Arrows point from driver to consumer. The slicer's separate budget allows two **control** hops plus intervening data dependencies. The waveform and datapath can follow these longer paths.

## Local install without Docker

Use Python 3.11 or newer with `relate-db` from `requirements.txt`, and Node.js 20+ for the CLI and tests. On Python 3.10 the server starts, but the agent's Ask returns HTTP 500 because `agent/tools.py` calls `hashlib.file_digest`, which Python added in 3.11. The MCP command requires the Relate CLI.

There are three ways to get a store or a config:

- **Build from existing artifacts.** `rtl-graph build` with a reviewed config, the DUT Verilog, per-test Yosys replay artifacts (`word.json`, `pre.il`, `full.vcd`) and reference expectations, plus a `mutants.json` file in the folder passed to `--cases` (a JSON array of planted-change records; write `[]` for a design with none, otherwise the build stops with `FileNotFoundError`) needs Python and `relate-db`, not Icarus or Yosys. With only `python3`, `node` and `which` on PATH, the m06 example in CLI built 911 observations and 26,970 events.
- **Live simulation.** **+ Test** probes and the testcase runner need `iverilog`, `vvp` and `yosys`. Without them `/api/status` reports `runner: false`.
- **Yosys-assisted discovery.** `rtl-graph init` uses Yosys to propose the top module, clock, reset and outputs for review. Without Yosys it writes a draft with no outputs for you to fill in.

```bash
pip install -r requirements.txt
python3 agent/server.py            # http://127.0.0.1:8000
python3 agent/server.py --scripted # scripted agent, no key
```

## CLI

The Docker entrypoint accepts `rtl-graph <args>`. Files written inside the container are lost when `--rm` removes it, so mount a host directory for outputs you want to keep.

```bash
docker run --rm rtl-causal-graph:latest rtl-graph mcp stores/picorv32-m06.rl --print-config
mkdir -p out
docker run --rm -v "$PWD/out:/out" rtl-causal-graph:latest rtl-graph init examples/picorv32/src --out /out/rtl-graph.config.json
docker run --rm -v "$PWD/out:/out" rtl-causal-graph:latest rtl-graph build --config configs/picorv32.json \
  --golden examples/picorv32/golden --cases examples/picorv32/cases --case m06 --out /out/picorv32-m06.rl
```

On Linux the files in `out/` are owned by root. With the local install, use the same arguments with `node bin/rtl-graph.mjs …`. Review what `init` proposes: for the bundled PicoRV32 source it picks `picorv32_wb` as the top module, while the bundled config uses `picorv32`.

`rtl-graph build` writes a new store at the specified output path. The example leaves `stores/` untouched, and the rebuild can differ from the frozen store (see Guarantees and limits).

## How Relate is used

| Element | Meaning |
|---|---|
| `(:Obs {n, id, test, out, start_edge, actual, expected, fail})` | One output pin value checked against golden; `fail = true` on mismatch |
| `(:Event {n, obs, kind, signal, edge, time_ns, value, pre_value, ref_value, delta, bit_mask})` | One event on a failure's causal DAG. `kind` is `assign` (register write), `mem_write`, `hold` (the register kept its own bit, see `pipeline/slicer.py`; 36 in m01) or `pin_mismatch` (the failing pin, the root). `delta` compares the whole recorded word with the reference run at the same edge (`bit_mask` is stored separately and not applied): `different`, `same`, `unknown` (an X value prevents the comparison) or `no_ref` (no reference value; in the shipped stores, the memory writes) |
| `(:Line {no, text})` | One line of the Verilog source. The browser adds `passing_reads`, computed from passing `TOUCHES`; native stores have no such property |
| `(Obs)-[:ROOT_EVENT]->(Event)` | Connects each failing check to its wrong pin event |
| `(Event)-[:CAUSED_BY {via_kind, via_line, is_primary, edge_uid}]->(Event)` | Observation-scoped multi-parent causal DAG edges from effect to earlier cause (`data` or `control` at `via_line`), preserving reconvergent diamond paths. Cause and effect can share a clock edge: m01 has 36 same-edge pairs, such as a `mem_valid` pin mismatch caused by a `hold` |
| `(Event)-[:AT]->(Line)` | The RTL statement behind the event: the line that wrote it, or for a `pin_mismatch` the line that drives the pin (L575 in m06, L585 in m22). Not every event has an AT link: in m01 the 37 pin mismatches, the 36 holds and 198 of 1,494 assignments have none |
| `(Obs)-[:TOUCHES {role, sig, post_val}]->(Line)` | Lines in the dynamic slice; failing vs passing reads compute Ochiai hints |
| `(:WaveSample {test, edge, ...})` | Watched registers and outputs of failing tests at each edge that has a complete following clock interval; the final clock boundary has no sample |
| `(:CaseMeta)` | Case metadata: tests, outputs, watched signals and counts; the MCP snapshot keeps only the public fields |
| `(:Bug)`, `(:Verdict)`, `(:Run)`, `(:Revision)` | Workflow records in the workspace store, with the claim receipt on the verdict |

## Verification

```bash
npm test                                   # WASM Cypher checks + Python unittest
python3 tests/witness_gate.py quick         # six gates incl. the m06 counterfactual and a real relate MCP stdio session (skipped if the Relate CLI is not on PATH)
docker run --rm rtl-causal-graph:latest self-test   # all of the above inside the image
```

- **WASM and layout checks** (`tests/test_web_queries.mjs`) exercise Relate WASM Cypher across the bundles, Dagre and ELK layouts, co-located Edge 174 events, the m06 write at Edge 121 (1200 ns), m22 rejecting L1950 (`delta = 'same'`), the four line metrics, reversible Pin/Exclude queries, the absence of the three reference fields and of `at L<n>` names from the main bundles, and the contents of the `.reveal.json` sidecars. These tests read the files from disk; the fetch on reveal happens in the browser.
- **Slicer and MCP snapshot redaction tests** exercise non-monotonic VCD timestamp guards, four-state `$mux` selector branching, `$pmux` multi-hot `parallel_case` conflicts, unsupported sequential cell guards, native `.rl` CaseMeta redaction, and live RV32I testcase simulation.
- **Witness gate** (`tests/witness_gate.py` and `tests/test_witness_wasm.mjs`) checks native Relate 1.5.0 and WASM diamond parity, edge deletion and degree-preserving edge rewiring, the four-arm m06 Icarus intervention, and a real `relate serve --mcp stdio` session that checks the three removed CaseMeta keys are absent.

## Related work

We have not run or benchmarked any of the tools below. 'Their description' paraphrases each source; 'Here' states only what this repository does.

| Work | Their description | Here |
|---|---|---|
| Agrawal & Horgan, [Dynamic program slicing](https://doi.org/10.1145/93542.93576), PLDI 1990 | Slices a program with respect to one execution. | Applies dynamic slicing to a Yosys word-level netlist and replayed waveform per failing observation, storing events and `CAUSED_BY` edges. |
| Bagbaba, Jenihhin, Raik, Sauer, [Accelerating Transient Fault Injection Campaigns by using Dynamic HDL Slicing](https://arxiv.org/abs/2001.09982), 2020 | Uses dynamic HDL slicing to prune fault lists and injection time steps. | Uses slices as debugging evidence. |
| Abreu, Zoeteweij, van Gemund, [On the Accuracy of Spectrum-based Fault Localization](https://doi.org/10.1109/TAIC.PART.2007.13), TAICPART-MUTATION 2007 | Reports that Ochiai outperformed the other similarity coefficients studied on the Siemens benchmark set. | Uses Ochiai as a ranking hint. It historically placed the changed line in the top three for 1/13 detected PicoRV32 mutations. |
| Wu et al., [Detraque: Dynamic execution tracing techniques for automatic fault localization of hardware design code](https://doi.org/10.1371/journal.pone.0274515), PLOS ONE 2022 | Traces dynamic executions of Verilog test cases and ranks statements by suspiciousness. | Keeps the recorded write events and dependencies of each failing observation as queryable records. |
| Javidnia, Zhang, Koushanfar, [RTLDetective: Agentic RTL Debugging through Dataflow Analysis and Simulation-Guided Fault Localization](https://arxiv.org/abs/2611.31709), 2026 | Builds signal dependency graphs from RTL code, uses targeted simulation interventions and generates repairs in a multi-agent workflow. The authors report an 86.1% fix rate on MEIC. | Records per-observation write events from simulation and runs one intervention check on m06. Repair generation is out of scope. |
| Bai, Bany Hamad, Ho, Suhaib, and Ren, [FVDebug: An LLM-Driven Debugging Assistant for Automated Root Cause Analysis of Formal Verification Failures](https://arxiv.org/abs/2510.15906), 2025 | Structures formal-verification counterexample traces as directed acyclic graphs and uses LLM analysis to find suspicious nodes and propose fixes. | Works on simulation failures against golden RTL and checks agent citations against the stored graph before writing them. |
| Yang, Lobov, Karpati, [Back to the Future: Rethinking EDA Infrastructure for Agentic Systems in Chip Design Verification](https://arxiv.org/abs/2610.06790), 2026 | Distills simulation dumps into SQLite and has agents translate natural-language verification queries into SQL. The authors report 95.33% execution accuracy on a 150-query benchmark. | Stores dependency events in a graph database queried with Cypher. Text-to-query accuracy remains unmeasured here. |
| Synopsys, [Synopsys Verdi Regression Debug Automation](https://www.synopsys.com/content/dam/synopsys/verification/datasheets/synopsys-verdi-rda-datasheet.pdf) | The vendor describes AI-driven regression failure classification and design-under-test root-cause analysis using rollback and waveform comparison (TraceDiff). It claims “2X or more faster root cause analysis.” | This project is open source and runs on Icarus Verilog and Yosys. No comparison was run. |
| [Model Context Protocol specification](https://modelcontextprotocol.io/specification/2025-06-18) | Specifies the protocol agents use to call tools. | `rtl-graph mcp` exposes a store through Relate's MCP server. |
| Relate ([website](https://relatedb.ai), [source](https://github.com/relatedb/relate)) | Embedded graph database with native and WASM engines. | Used for all evidence and workflow stores. |

Vendor and paper results are the authors' own; none were reproduced here.

## Out of scope

- Generic testbenches and UVM
- Coverage collection
- Regression managers
- Designs without a reviewed config
- Forcing memory arrays in interventions
- Commercial simulators and FSDB waveforms
- Live simulation outside the bundled PicoRV32 testbench (`examples/picorv32/tb/picorv32_tb.v`)

The oracle is a golden RTL run; archived programs use open-loop Yosys pin replay. Every checked value needs a golden reference run.

## Hackathon submission and credits

Developed for the Relate by Neo4j Hackathon after November 11, 2026. The persistent stores in `stores/` and the debugger are available for judging. The public submission repository must carry the GitHub topic `relate`. The submission deadline is December 11, 2026 at 6 PM Pacific. [Contest rules](https://relate.devpost.com/rules)

AI assisted with engineering and review, including implementation, interface copy and verification. The optional runtime debugging agent and testcase drafting use the submitter's or user's own server-side `OPENAI_API_KEY`. Guided tracing, graph queries and preset local simulations work without an OpenAI key.

| Component | Role | License |
|---|---|---|
| Project code | RTL slicing pipeline, debugger and CLI | [MIT](LICENSE) |
| [@dagrejs/dagre 3.1.4](https://github.com/dagrejs/dagre/tree/496afb7f9b567f9c39cc83124f067ae30d3ffa31), including [@dagrejs/graphlib 4.0.8](https://github.com/dagrejs/graphlib/tree/d8066578ee45dd3c9c2853463b3b64f54f8aabae) | Layered graph layout | [MIT](web/vendor/dagre/LICENSE) |
| [elkjs 0.12.2](https://github.com/kieler/elkjs/tree/4ef2a1def157aab8a5ba6ae0807f888c982f8f7d) | Orthogonal graph layout, vendored with its embedded worker and a local ES module wrapper | [EPL-2.0](web/vendor/elk/LICENSE) |
| [Relate](https://github.com/relatedb/relate) | Native and WASM graph engines | [Apache 2.0](web/vendor/relate/LICENSE) and [third-party notices](web/vendor/relate/THIRDPARTY-NOTICES.md) |
| PicoRV32 | Reference RISC-V core and case RTL | [ISC](examples/picorv32/src/COPYING) |
| Yosys | RTL elaboration and replay artifacts | [ISC](https://github.com/YosysHQ/yosys/blob/main/README.md) |
| Icarus Verilog | Verilog compilation and simulation | [GNU GPL v2 or later](https://github.com/steveicarus/iverilog) |
| Geist Sans and Geist Mono | Browser interface fonts | [SIL OFL 1.1, Sans](web/fonts/OFL-Geist.txt) and [Mono](web/fonts/OFL-GeistMono.txt) |
| React 19.3.1, Lucide React 0.475.0 and Framer Motion 12.43.0 | Browser interface bundle | [MIT and ISC](web/licenses/THIRD_PARTY_NOTICES.md) |
