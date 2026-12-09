# Usage: model setup, browser, local install, CLI and tests

[Back to README](../README.md)

> Moved from the main README. Section names in parentheses, such as Guarantees and limits, refer to [EVIDENCE.md](EVIDENCE.md).

## Docker details

Requires Docker with Compose v2.

```bash
git clone https://github.com/ZiaoLiu-1/rtl-causal-graph.git
cd rtl-causal-graph
docker compose up --build
```

The image contains Icarus Verilog, Yosys, Python 3, Node 22 and the Relate CLI v1.5.0 (see the `Dockerfile`). The first build downloads packages and takes several minutes. `docker compose up` serves the app on <http://127.0.0.1:8000> and runs the self-tests in the background. Check the `selftest` field at `/api/status` for progress. Without `OPENAI_API_KEY`, the browser runs guided mode without a model. Stop with Ctrl+C, then run `docker compose down`.

Run the full test suite in the image: `docker run --rm rtl-causal-graph:latest self-test`.

## AI model: what judges need

The server uses OpenAI's Responses API. In `agent/server.py`, `OPENAI_BASE_URL` defaults to `https://api.openai.com/v1` and `OPENAI_MODEL` defaults to `gpt-6.1-terra` (OpenAI retires the earlier default, `gpt-5-mini`, on December 11, 2026). An empty `OPENAI_MODEL` also uses the default.

Set `OPENAI_API_KEY` in the environment of the process running `agent/server.py`. With Compose, export it in the shell before `docker compose up`. The `docker-compose.yml` passes `OPENAI_API_KEY` and `OPENAI_MODEL` into the container. With `docker run`, add `-e OPENAI_API_KEY -e OPENAI_MODEL`. Only the server reads the key for `responses_call`. `/api/status` reports agent and draft availability, the model name, the workflow role, whether the testcase runner is available, local source paths, supported runner cases, any custom store, the self-test state and workspace cases. It does not include the key.

| Mode | How to run | What it shows | Model call |
|---|---|---|---|
| Scripted | `agent/server.py --scripted` (see the [DV → RTL → DV walkthrough](WALKTHROUGH.md)) | A fixed tool sequence. Answers start with “Scripted test run, no language model.” | None |
| Mocked | `npm test` (`test_mocked_openai_wrong_and_unsupported_claims_remain_verbatim` in `tests/test_claim_validator.py`) | Replaces `responses_call` in-process and checks that wrong and unsupported model claims are kept verbatim and rejected. | None (no network) |
| Real model | Set `OPENAI_API_KEY` and start the server without `--scripted`. | Open-ended questions and AI-drafted testcases. | Yes, paid by the key owner |

The acceptance runs for the walkthrough used scripted mode or mocked tests. One real-model round trip is recorded for one m06 example; its scope and result are in [AI agent and Claim Validator](../README.md#ai-agent-and-claim-validator). Without a key, the browser's guided mode and all graph queries work.

For Codex or Claude Code workflows via MCP, see [`skills/codex-rtl-testcase/SKILL.md`](../skills/codex-rtl-testcase/SKILL.md). `rtl-graph mcp <store.rl> --print-config` only prints the client configuration; the server starts when the command runs without `--print-config`.

## Browser UI

- **Triage** queries the pass/fail matrix and offers **Show planted change** to reveal the reference diff. The header's **Planted diff** control reveals it too. Both fetch the reveal file only after the click.
- **Browse RTL** shows the selected case's DUT source and queries line coverage when you select a line. For m06 that is `examples/picorv32/cases/m06/project.v`, where L1806 subtracts; the golden `examples/picorv32/src/picorv32.v` adds.
- **Graph** offers Custom, Dagre and ELK layouts. **Exclude L###** re-ranks remaining hubs through parameterized Cypher without mutating evidence.
- **Debug** follows recorded writes and shows the four m06 intervention arms described in [Guarantees and limits](EVIDENCE.md#guarantees-and-limits). In m22 every failing check's trace ends at the pin driver L585. For `p01_alu:mem_instr:103` and the Edge 103 checks of the six other programs, the pin's input from L1950 matches the reference (`delta = 'same'`), so the trace does not stop there.
- **+ Test** runs RV32I probes with Icarus Verilog and Yosys and appends the results.
- **DV and RTL desks** show the bug and verdict workflow.

The browser imports a compact export into a fresh **in-memory Relate WASM graph**. The export retains observation and event numbers, failing-check relationships and waveform samples. The browser sets `Line.passing_reads` from the export's passing-read counts; native `.rl` Line nodes have no such property. Browser WASM does not directly open `.rl` here. Relate WASM supports persistence through OPFS, which this application leaves unused. [Relate storage and bindings](https://neo4j.com/labs/genai-ecosystem/relate/)

| Capability | Local CLI / server |
|---|---|
| Triage, waveform, causal graph, guided trace and Cypher console | In-tab WASM |
| Load a custom native store | `rtl-graph open <store.rl>` exports it for the browser |
| Copy the focused file and line | Yes, with a VS Code link for verified local source |
| Run RV32I probes and append results | Supported bundled cases with Icarus Verilog and Yosys |
| Open-ended agent and AI-drafted probes | Optional, server-side `OPENAI_API_KEY` (see [AI model: what judges need](#ai-model-what-judges-need)) |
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

`rtl-graph build` writes a new store at the specified output path. The example leaves `stores/` untouched, and the rebuild can differ from the frozen store (see [Guarantees and limits](EVIDENCE.md#guarantees-and-limits)).

## Verification

```bash
npm test                                   # WASM Cypher checks + Python unittest
python3 tests/witness_gate.py quick         # six gates incl. the m06 counterfactual and a real relate MCP stdio session (skipped if the Relate CLI is not on PATH)
docker run --rm rtl-causal-graph:latest self-test   # all of the above inside the image
```

- **WASM and layout checks** (`tests/test_web_queries.mjs`) exercise Relate WASM Cypher across the bundles, Dagre and ELK layouts, co-located Edge 174 events, the m06 write at Edge 121 (1200 ns), m22 rejecting L1950 (`delta = 'same'`), the four line metrics, reversible Pin/Exclude queries, the absence of the three reference fields and of `at L<n>` names from the main bundles, and the contents of the `.reveal.json` sidecars. These tests read the files from disk; the fetch on reveal happens in the browser.
- **Slicer and MCP snapshot redaction tests** exercise non-monotonic VCD timestamp guards, four-state `$mux` selector branching, `$pmux` multi-hot `parallel_case` conflicts, unsupported sequential cell guards, native `.rl` CaseMeta redaction, and live RV32I testcase simulation.
- **Witness gate** (`tests/witness_gate.py` and `tests/test_witness_wasm.mjs`) checks native Relate 1.5.0 and WASM diamond parity, edge deletion and degree-preserving edge rewiring, the four-arm m06 Icarus intervention, and a real `relate serve --mcp stdio` session that checks the three removed CaseMeta keys are absent.

## Out of scope

- Generic testbenches and UVM
- Coverage collection
- Regression managers
- Designs without a reviewed config
- Forcing memory arrays in interventions
- Commercial simulators and FSDB waveforms
- Live simulation outside the bundled PicoRV32 testbench (`examples/picorv32/tb/picorv32_tb.v`)

The oracle is a golden RTL run; archived programs use open-loop Yosys pin replay. Every checked value needs a golden reference run.
