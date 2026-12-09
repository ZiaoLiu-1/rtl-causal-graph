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

The image contains Icarus Verilog, Yosys, Python 3, Node 22 and the Relate CLI v1.5.0 (see the `Dockerfile`). The first build downloads packages and takes several minutes. `docker compose up` serves the app on <http://127.0.0.1:8000> and runs the self-tests in the background. Check the `selftest` field at `/api/status` for progress. Without a key, Ask runs in guided mode without a model; add a key under **Model** in the page (see below). Stop with Ctrl+C, then run `docker compose down`.

Run the full test suite in the image: `docker run --rm rtl-causal-graph:latest self-test`.

## AI model: what judges need

The server uses OpenAI's Responses API. You do not need to edit a config file or set an environment variable.

1. Start the app with no key: `docker compose up --build`, `python3 agent/server.py`, or `rtl-graph open <store.rl>`.
2. Open <http://127.0.0.1:8000/?app=1&case=picorv32-m06>. The header shows **Model: no key**.
3. Click **Model**, paste your OpenAI API key and click **Test connection**. The server calls `GET {OPENAI_BASE_URL}/models` with the key. The panel reports success or the error, marks which suggested models the key can use, and lists the other model ids it returned.
4. Choose a model. If the selected model is not available to the key, the server switches to the first suggested model that is, and the panel says so. **Custom model id…** accepts any other id.
5. Close the panel and use **Ask**. No restart is needed. AI-drafted testcases use the same key.

The suggested models are `gpt-6.2-sol` (the default), `gpt-6.1-terra` and `gpt-6-luna`; the list is `SUGGESTED_MODELS` in `agent/server.py`. `OPENAI_MODEL` sets the starting model, and an empty value uses the default. `OPENAI_BASE_URL` defaults to `https://api.openai.com/v1`.

`OPENAI_API_KEY` in the server's environment still works as before. With Compose, export it in the shell before `docker compose up`; `docker-compose.yml` passes `OPENAI_API_KEY` and `OPENAI_MODEL` into the container. With `docker run`, add `-e OPENAI_API_KEY -e OPENAI_MODEL`. A key pasted in the page replaces the environment key while the server runs. **Forget key** goes back to the environment key, or to no key.

On the hosted demo (GitHub Pages) there is no server, so the Model panel shows no key field. It says that live Ask needs the local server and shows the command to start it.

![The Model panel with no key: password field, model chooser, Test connection and Forget key](media/model-panel-no-key.png)

![The Model panel on the hosted demo: no key field, only the command to start the local server](media/model-panel-hosted.png)

### Where the key goes

- The page sends the key once, in the body of `POST /api/model/connect` to the server that served the page, and clears the field. The page does not keep it in local storage, session storage, cookies or IndexedDB. The field has autocomplete off, but check that your browser's password manager does not offer to save it.
- The server keeps the key in process memory only. It does not write it to the workspace store, verdicts, exports, handoff files or logs, does not print it, and does not put it in a URL. No endpoint returns the key or any part of it; `/api/status` reports only where the key came from (`key_source`: `page`, `environment` or none).
- The key is gone when the server stops or when you click **Forget key**.
- The server sends the key only to `OPENAI_BASE_URL`, as an `Authorization` header. Error text from that API is passed to the page with anything that looks like a key or an `Authorization` header replaced by `[redacted]`.
- `POST /api/model/connect`, `POST /api/model/select` and `DELETE /api/model/key` accept only `Content-Type: application/json`. They refuse a `Host` header other than `localhost`, `127.0.0.1` or `[::1]` (any port) with 403, which blocks DNS-rebinding pages, and refuse a request whose `Origin` is not this page's own origin, which blocks other sites. A key must be 8 to 512 printable characters with no spaces; a model id is up to 100 letters, digits and `. _ : / -`.
- While the key in use is one pasted in the page, `/api/ask` and `/api/testcase/draft` apply the same `Host` and `Origin` checks, so another site cannot spend that key through them. With a key from `OPENAI_API_KEY`, or no key, they work as before, including from a LAN address.
- A key that the API rejects with 401 is not kept. A key that gets 403 on `/models` is kept, because some restricted keys cannot list models but can still call the Responses API.
- In Docker the server listens on `0.0.0.0` inside the container, and `docker-compose.yml` publishes port 8000 on `127.0.0.1` only. Requests from your browser then carry `Host: 127.0.0.1:8000` or `localhost:8000` and pass the check. If you publish the port on another interface and open the page by a LAN address, the Model panel's requests are refused; set `OPENAI_API_KEY` instead.
- Scripted mode (`--scripted`) and DV sessions (`--workflow-role DV`) refuse these endpoints: scripted mode never calls a model, and a DV session has no live Ask.

### Check a real key from the command line

```bash
python3 scripts/live_model_check.py --env-file ~/Desktop/.env
```

The script reads `OPENAI_API_KEY` from the file (or from the environment if you leave out `--env-file`), starts the local server itself with no key in its environment, and then does what the Model panel and Ask do: test the key, list the models, and for each suggested model run one Ask on a failing check of the PicoRV32 m06 case, the UART store and the I2C store, check each claim with the Claim Validator, and send one deliberately false claim that must be refused with 422. It then forgets the key and confirms that the server holds none. That is a handful of small requests per model. `--quick` runs only the first usable model on m06; `--models`, `--stores` and `--out` change the scope and the result file name (`live_model_check.json` by default).

The result file and the table on screen hold no key. Before it finishes, the script searches the file, the table and the server logs for the key and for every 12-character piece of it, and deletes the file with a non-zero exit if it finds any. The exit code is 0 only if every model produced at least one validator-supported claim on at least one store. The UART and I2C stores are not archived runs: their claims are checked under the `local_store` scope (the store file the script's server was started on), and the table's `scope` column shows `archived_suite` or `local_store` for each claim. The `origin` column is the check's origin computed by `onboard/query.py`, not by the model: the first row of `onboard/queries/origin_with_comb.cypher` (a changed condition, a combinational statement or a write), else of `origin_for_check.cypher`. `origin_line_named` says whether the answer names it anywhere (`rtl/x.v:97`, `L98`, `line 98` and ``line `98` `` count); `lead_line` is the first source line the answer mentions and `lead_is_origin` whether that is the origin. Each result keeps the `find_origin` output the model received. `--asks N` repeats each Ask N times and prints, per model and store, k/N supported, naming the origin and leading with it, with mean seconds and tokens.

To measure the agent against known planted changes on many stores, list the stores with `--stores-file` (one per line) and give the changed line with `--expect STORE=FILE:LINE` (repeatable) or a JSON manifest `--expect-file`, for example `{"stores/b07.rl": {"expect": "rtl/i2c_master.v:537", "check": "t01_write:sda_o:171"}}` (`check` picks the failing check to ask about; a plain `"file:line"` value is enough). The table then adds `expected` and `lead_is_expected`, with a per-model total split by the origin query's confidence (`clean` or not). When the store's origin query reports a confidence, the columns `confidence` and `hedged` appear: for a label other than `clean`, `hedged` says whether the answer uses one of the hedge phrases of `find_origin`'s weak leads or does not start with "Divergence origin:". Without these options the output is unchanged. Each store still gets one server.

**Claim scopes.** `archived_suite` covers the three shipped PicoRV32 stores, pinned by store and RTL SHA-256 in `agent/claim_validator.py`. `local_store` covers the single store given with `--store`: the server pins its file SHA-256 and the SHA-256 of its `Line` texts when it starts, reports them as `claim_scope` in `/api/status`, and gives them to the model as the citation scope. A claim must cite exactly these values; if the file changes after start, every claim about it returns `SCOPE_UNVERIFIED`. Both scopes apply the same claim rules. A `local_store` result shows that the claim matches the store's recorded data; it does not check the store against an independent netlist or clock, and it says nothing about whether the store was built correctly.

| Mode | How to run | What it shows | Model call |
|---|---|---|---|
| Scripted | `agent/server.py --scripted` (see the [DV → RTL → DV walkthrough](WALKTHROUGH.md)) | A fixed tool sequence. Answers start with “Scripted test run, no language model.” | None |
| Mocked | `npm test` (`test_mocked_openai_wrong_and_unsupported_claims_remain_verbatim` in `tests/test_claim_validator.py`) | Replaces `responses_call` in-process and checks that wrong and unsupported model claims are kept verbatim and rejected. | None (no network) |
| Real model | Start the server without `--scripted` and paste a key under **Model**, or set `OPENAI_API_KEY`. | Open-ended questions and AI-drafted testcases. | Yes, paid by the key owner |
| Stub model | `npm test` (`tests/test_model_panel.py` with `tests/openai_stub.py`) | Runs the server against a local OpenAI stub with fake keys: key handling, guards, model fallback and a claim-checked Ask. | None (127.0.0.1 only) |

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
| Open-ended agent and AI-drafted probes | Optional: a key pasted under **Model**, or `OPENAI_API_KEY` (see [AI model: what judges need](#ai-model-what-judges-need)) |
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
