# RTL causal graph

Debugging a failing hardware simulation means tracing a wrong output back, clock edge by clock edge, to the line of RTL that produced it. In commercial flows that tracing happens by hand in a waveform viewer, one driver at a time. This project records pin checks, waveform samples and their observed dependencies in a single Relate database. Select a failing pin to follow its recorded writes and guards back to Verilog, inspecting the Cypher behind each step. [Relate](https://relatedb.ai)

The bundled example is [PicoRV32](https://github.com/YosysHQ/picorv32), an open-source RISC-V CPU, running seven test programs across three planted-bug cases.

<details>
<summary>Show a worked example in the debugger</summary>

![A failing memory-address check with its cause path, waveform and source](docs/screenshot.png)

</details>

## Quick start — one-command Docker (recommended for judging)

No host installation of Icarus Verilog, Yosys, Python packages, or the Relate CLI is required. One command builds or starts the pre-packaged Linux container (`iverilog 12.0` + `yosys 0.33` + `Python 3.12` + `Node 22` + `Relate v1.5.0`), automatically runs the live EDA & Relate verification suite, and opens the web app on `http://127.0.0.1:8000`:

```bash
# Option A: Docker Compose (runs automated self-tests, then serves the UI)
docker compose up

# Option B: via npm CLI wrapper (works after `npm install` / `npx`)
npx rtl-causal-graph docker

# Option C: auto-clone and scan any public Verilog repository inside Docker
docker run --rm -p 8000:8000 rtl-causal-graph:latest serve --repo https://github.com/YosysHQ/picorv32
```

Inside the browser at `http://127.0.0.1:8000`, click **Start 60-second tour** (or **Guide** in the top bar) for a non-blocking 5-step interactive walkthrough across all four views.

## What it does

1. **Overview & Onboarding Guide.** Plain-English project intro, hardware glossary, and pass/fail testcase matrix queried live from Relate WASM. Use **Show planted change** to reveal the sealed reference diff after blind debugging.
2. **Original RTL Source.** Browse the complete unmodified 3,049-line `picorv32.v` organized into 6 clickable hardware blocks with live signal/line search. Clicking any line queries its live Relate failure coverage (`write fails`, `slice touches`, `control guards`, `passing reads`) and jumps into the Debugger.
3. **Graph (Suite Convergence & Event Graph).** Explore multi-parent `CAUSED_BY` convergence across all failing checks with Custom, Dagre, and ELK layouts. Use **Exclude L###** in the inspector to re-rank remaining hubs live via parameterized Relate Cypher without mutating base evidence.
4. **Debugger & Counterfactual Proof.** Follow a wrong output pin back to the exact diverging register write, bit mask, and clock edge (`delta = 'different'` vs. `'same'`). On `m06` (`Jump target`), inspect the 4-arm **independent Icarus Verilog counterfactual proof** showing that forcing `reg_out[4]` at `Edge 121 (1200.0 ns, L1806)` restores `0x04 -> 0x14`, while the earlier overwritten `Edge 120 (1190.0 ns)` write has no effect. On `m22` (`Fetch flag`), see Relate reject the equal-value false attribution on `L1950` (`delta = 'same'`) and stop at `L585`. Use **Pin write impact** to query every failing test impacted by any write in memory.
5. **Additional tests & Blind MCP.** In **+ Test**, run custom RV32I probes against unmodified PicoRV32 RTL in Icarus Verilog + Yosys and append them to the live graph, or expose read-only `.rl` stores to AI agents via `rtl-graph mcp` (`relate serve --mcp stdio`).

## Measured results

Seven PicoRV32 programs were run against 30 random single-line mutations in a blind evaluation.

| Question | Result | Population |
|---|---:|---|
| Did any check detect the mutation? | 13/30 | All mutations |
| Did any failing check's recorded cause tree contain the changed line? | 13/13 | Detected mutations |
| Did the first failing check's tree contain the changed line? | 12/13 | Detected mutations |
| Did the Ochiai spectrum rank the changed line in the top three? | 1/13 | Detected mutations |

Containment measures whether the dynamic slice includes the planted line. Other lines can occur on the same tree. Cross-failure support counts repeated observations of a dependency and does not establish formal causation. In a separate Tiny Tapeout evaluation, tests detected 24/30 mutations and Ochiai ranked the changed line in the top three for 13/24 detected mutations.

## Storage and execution

Native CLI and Python tools open the native single-file `.rl` database. The MCP command reads that file and serves a disposable read-only native snapshot with public case metadata. Its client config routes through the same blind wrapper.

The browser imports a compact export into a fresh **in-memory Relate WASM graph**. The export retains observation and event numbers, failing-check relationships and waveform samples. Passing reads are aggregated into `Line.passing_reads`. Browser WASM does not directly open `.rl` here. Relate WASM supports persistence through OPFS, which this application leaves unused. [Relate storage and bindings](https://neo4j.com/labs/genai-ecosystem/relate/)

| Capability | Hosted static demo | Local CLI / server |
|---|---|---|
| Overview, waveform, causal graph, guided trace and Cypher console | In-tab WASM | In-tab WASM |
| Load a custom native store | Bundled exports only | `rtl-graph open <store.rl>` exports it for the browser |
| Copy the focused file and line | Yes | Yes, with a VS Code link for verified local source |
| Run RV32I probes and append results | Requires local runner | Supported bundled cases with Icarus Verilog and Yosys |
| Open-ended agent and AI-drafted probes | Guided questions only | Optional, using your server-side OpenAI key |
| Native MCP access | Requires local CLI | `rtl-graph mcp <store.rl>` with the Relate CLI |

Select **Causal graph** for recorded dependencies within two `CAUSED_BY` relationships of a failed pin (`*0..2`). Arrows point from driver to consumer. The slicer's separate budget allows two **control** hops plus intervening data dependencies, so stored cause trees can reach depths of 14–16. The waveform and datapath can follow these longer paths.

Primary browser bundles and agent tools expose public observations. Browser reference diffs live in separate `.reveal.json` sidecars fetched only by **Show planted change**. Once opened, the attempt stays marked as revealed until you switch cases. The MCP snapshot strips ground-truth fields and line hints from the case name before the read-only server starts.

## Quick start

Requirements: Python 3.10+ (`pip install -r requirements.txt`), Node.js 20+ (optional, for the CLI), and `iverilog` + `yosys` (optional, for live testcase simulation and `rtl-graph init` repo scanning).

```bash
cd rtl-causal-graph
pip install -r requirements.txt

# Option A: launch via npm CLI (or `npm link` to install `rtl-graph` globally)
node bin/rtl-graph.mjs open

# Option B: launch directly with Python
python3 agent/server.py
```

Open `http://127.0.0.1:8000`. Select **Trace first failure** on the Overview page to inspect the first mismatching pin, its actual and expected values, and the writes on its cause path.

## CLI and custom .rl stores

`rtl-graph open <store.rl>` opens a pre-built RTL causal graph store in the debugger. `rtl-graph mcp <store.rl>` runs Relate’s read-only MCP stdio server when the Relate CLI is installed. Add `--print-config` to print its client configuration.

For a new design, `rtl-graph init <dir>` scans Verilog modules and ports with Yosys to draft an initial config. Review the selected signals and testbench scopes. To run `rtl-graph build`, supply the config, Yosys replay artifacts for each test (`word.json`, `pre.il` for the case RTL, and `full.vcd`), and reference expectations for the checked outputs.

```bash
# Draft an initial config from the RTL
node bin/rtl-graph.mjs init ./your-verilog-repo

# Build from the bundled replay and reference data
node bin/rtl-graph.mjs build \
  --config configs/picorv32.json \
  --golden examples/picorv32/golden \
  --cases examples/picorv32/cases \
  --case m06 \
  --out picorv32-example.rl

# Open a pre-built store
node bin/rtl-graph.mjs open stores/picorv32-m06.rl

# Print the MCP client configuration
node bin/rtl-graph.mjs mcp stores/picorv32-m06.rl --print-config
```

You can also install the CLI globally via `npm install -g .` (or `npm link`) to invoke `rtl-graph` from any directory.

## Live OpenAI Agent & Codex Skill

The built-in Guided Mode works with zero API keys. To enable open-ended LLM debugging and LLM-drafted testcases, export `OPENAI_API_KEY` in the shell running the server (never sent to the browser):

```bash
export OPENAI_API_KEY=sk-...
export OPENAI_MODEL=gpt-5-mini   # optional, shown with its default value
node bin/rtl-graph.mjs open
```

For Codex / Claude Code workflows driven through Relate MCP, see [`skills/codex-rtl-testcase/SKILL.md`](skills/codex-rtl-testcase/SKILL.md). The terminal runner accepts the same RV32I programs and uses the same unmodified PicoRV32 RTL reference scoreboard as **+ Test**.

```bash
python3 pipeline/run_testcase.py --case picorv32-m06 --name t_bne_probe --asm-file probe.s
```

## How Relate is used

| Element | Meaning |
|---|---|
| `(:Obs {n, id, test, out, start_edge, actual, expected, fail})` | One output pin value checked against golden; `fail = true` on mismatch |
| `(:Event {n, obs, kind, signal, edge, time_ns, value, pre_value, ref_value, delta, bit_mask})` | One register or memory write on a failure's causal DAG; `delta` records whether the event differs from (`different`) or matches (`same`) the reference run |
| `(:Line {no, text, passing_reads})` | One line of the Verilog source |
| `(Obs)-[:ROOT_EVENT]->(Event)` | Connects each failing check to its wrong pin event |
| `(Event)-[:CAUSED_BY {via_kind, via_line, is_primary, edge_uid}]->(Event)` | Observation-scoped multi-parent causal DAG edges from effect to earlier cause (`data` or `control` at `via_line`), preserving reconvergent diamond paths |
| `(Event)-[:AT]->(Line)` | The RTL statement that performed the write |
| `(Obs)-[:TOUCHES {role, sig, post_val}]->(Line)` | Lines in the dynamic slice; failing vs passing reads compute Ochiai hints |
| `(:WaveSample {test, edge, ...})` | Watched registers and outputs at every edge of failing tests |
| `(:CaseMeta)` | Public case metadata, test counts, outputs and watched signals in the browser and blind snapshot |

## Verification & Falsifiable Witness Gate

```bash
# Run all JS WASM tests, Python unit tests, and the 6-gate scientific witness suite
node bin/rtl-graph.mjs self-test

# Or inside Docker (zero host dependencies)
docker run --rm rtl-causal-graph:latest self-test

# Run only the witness & 4-arm Icarus counterfactual gate
python3 tests/witness_gate.py quick --write-receipt
```

The verification suite exercises:
1. **WASM & layout checks** (`tests/test_web_queries.mjs`): real Relate WASM Cypher across all three bundles, Dagre/ELK vendor layouts, co-located Edge 174 events, `m06` write-instance `Edge 121 (1200 ns)`, `m22` rejecting `L1950` (`delta = 'same'`), unified 4-metric line counts, reversible Pin/Exclude queries, and blind bundle/sidecar isolation.
2. **Slicer & blind snapshot tests** (`unittest`): non-monotonic VCD timestamp guard, `$mux` 4-state `X/Z` selector branching, `$pmux` multi-hot `parallel_case` conflict detection, unsupported sequential cell guards, native `.rl` blind scrubbing, and live RV32I testcase simulation.
3. **Falsifiable witness gate** (`tests/witness_gate.py` + `tests/test_witness_wasm.mjs`): Native Relate 1.5.0 ↔ WASM diamond parity, edge-deletion & degree-preserving edge-rewiring falsification, independent 4-arm Icarus Verilog counterfactual intervention on `m06`, and real `relate serve --mcp stdio` blind verification.

## Limitations

- Open-source Verilog flow (`iverilog` + `yosys`); commercial simulators/FSDB waveforms are not supported.
- Live testcase simulation uses the bundled PicoRV32 testbench (`examples/picorv32/tb/picorv32_tb.v`) and takes its expected pin values from the unmodified PicoRV32 RTL.
- Each checked value requires a golden reference run (or scoreboard reference).

## Hackathon submission and credits

Developed for the Relate by Neo4j Hackathon after November 11, 2026. The persistent stores in `stores/` and the debugger are available for judging. The public submission repository must carry the GitHub topic `relate`. The submission deadline is December 11, 2026 at 6 PM Pacific. [Contest rules](https://relate.devpost.com/rules)

AI assisted with engineering and review, including implementation, interface copy and verification. The optional runtime debugging agent and testcase drafting use the submitter's or user's own server-side `OPENAI_API_KEY`. Guided tracing, graph queries and preset local simulations work without an OpenAI key.

| Component | Role | License |
|---|---|---|
| Project code | RTL slicing pipeline, debugger and CLI | [MIT](LICENSE) |
| [@dagrejs/dagre 3.1.4](https://github.com/dagrejs/dagre/tree/496afb7f9b567f9c39cc83124f067ae30d3ffa31), including [@dagrejs/graphlib 4.0.8](https://github.com/dagrejs/graphlib/tree/d8066578ee45dd3c9c2853463b3b64f54f8aabae) | Layered graph layout | [MIT](web/vendor/dagre/LICENSE) |
| [elkjs 0.12.2](https://github.com/kieler/elkjs/tree/4ef2a1def157aab8a5ba6ae0807f888c982f8f7d) | Orthogonal graph layout, vendored with its embedded worker and a local ES module wrapper | [EPL-2.0](web/vendor/elk/LICENSE) |
| Relate | Native and WASM graph engines | [Apache 2.0](https://github.com/relatedb/relate) |
| PicoRV32 | Reference RISC-V core and case RTL | [ISC](examples/picorv32/src/COPYING) |
| Yosys | RTL elaboration and replay artifacts | [ISC](https://github.com/YosysHQ/yosys/blob/main/README.md) |
| Icarus Verilog | Verilog compilation and simulation | [GNU GPL v2 or later](https://github.com/steveicarus/iverilog) |
| Geist Sans and Geist Mono | Browser interface fonts | [SIL OFL 1.1, Sans](web/fonts/OFL-Geist.txt) and [Mono](web/fonts/OFL-GeistMono.txt) |
