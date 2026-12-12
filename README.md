# RTL Causal Graph

**A chip test fails: an output should be 20 and it is 4. The simulator shows what is wrong, not why. RTL Causal Graph stores the failing run as a Relate graph, and one Cypher query walks back from the wrong output to the line of code that wrote it.**

**Why a graph.** Hardware has no stack trace: in this example 226 earlier values could be the cause. The cause is the nearest value that is wrong although everything it was computed from is right. That is a shortest-path question over `CAUSED_BY` relationships, so it is one Cypher statement on a graph of 28,349 nodes and 214,327 relationships. The same statement runs in the native store (Python, `relate-db`) and in the browser (Relate WASM).

It is for verification (DV) engineers, who find the failure, and RTL designers, who fix the code. Both read the same graph file, and so can an AI agent whose citations the server checks against that graph.

**[Open the live demo](https://ziaoliu-1.github.io/rtl-causal-graph/?app=1&case=picorv32-m06&view=debug&obsId=p03_branches%3Amem_addr%3A122)** (the view from the video: no install, read-only, Relate WASM in your browser) · [Watch the 2-minute video](https://youtu.be/nMIz0uzqjuE) · [Command-line walkthrough](docs/WALKTHROUGH.md)

![Debug view of m06: the failing mem_addr check at Edge 122, the selected reg_out write at Edge 121 by L1806 with its three recorded inputs matching the reference, and the Verilog source](docs/screenshot.png)

*The Debug view on the live demo's m06 link, after choosing **E121** under "Multiple timed writes at L1806". The m06 graph is about eight times larger than m01, so it takes longer to open in the browser.*

## Judge path (about 8 minutes)

1. **Watch** the [2-minute video](https://youtu.be/nMIz0uzqjuE).
2. **Open the same view in your browser** (no install; the graph takes 10 to 20 seconds to load): [live demo](https://ziaoliu-1.github.io/rtl-causal-graph/?app=1&case=picorv32-m06&view=debug&obsId=p03_branches%3Amem_addr%3A122). The line highlighted on the right, line 1806, is the write the graph traces the wrong value back to. Tick **Planted diff** in the top bar to see the bug that was planted there. Prefer to be walked through it? Open the [guided demo](https://ziaoliu-1.github.io/rtl-causal-graph/?demo=1): nine steps over the same failing check.
3. **Run the query from the video**: click **Queries** in the top bar, load **the query in the video** from **Load example query…** if it is not already in the box, and click **Run Cypher**. One row comes back: `reg_out`, edge 121, line 1806. The graph is read-only, so edit the query and run your own.
4. **Run it locally** (Python 3.11 or newer, about 10 seconds, no Docker, no API key):
   ```bash
   git clone https://github.com/ZiaoLiu-1/rtl-causal-graph.git && cd rtl-causal-graph
   python3 -m venv .venv && source .venv/bin/activate
   pip install -r requirements.txt
   python3 onboard/query.py stores/picorv32-m06.rl onboard/queries/origin_for_check.cypher --param obs=p03_branches:mem_addr:122
   ```
   Expected: one row, `"signal": "reg_out", "edge": 121, "line": 1806`. It is the same query on the persistent store, `stores/picorv32-m06.rl`.
5. **Ask the AI agent** (optional, needs your own OpenAI key):
   ```bash
   OPENAI_API_KEY=your-key python3 agent/server.py
   ```
   Open <http://127.0.0.1:8000/?app=1&case=picorv32-m06&view=debug&obsId=p03_branches%3Amem_addr%3A122> and type "What is the data path of this error?" in the **Ask** box under the three buttons. After about 30 seconds the answer shows **Model citation** next to **Server validation** marked `supported`: the server has checked the value the model cited against the graph. You can also start the server without a key and paste one under **Model** in the page.
6. **Explore.** A second planted bug that the same query finds: [case m22](https://ziaoliu-1.github.io/rtl-causal-graph/?app=1&case=picorv32-m22&view=debug&obsId=p01_alu%3Amem_instr%3A103) (line 585). A case it does **not** solve: [m01](https://ziaoliu-1.github.io/rtl-causal-graph/?app=1&case=picorv32-m01&view=debug), where the query returns no row; see [What the evidence does and does not show](#what-the-evidence-does-and-does-not-show). The graph's schema is under [How Relate is used](#how-relate-is-used). `python3 tests/witness_gate.py quick` runs the quick checks in about a minute.

## Check that Relate is really running

Three ways to query the shipped graph yourself, from least to most setup:

- **In the browser.** Open the [live demo](https://ziaoliu-1.github.io/rtl-causal-graph/?app=1&case=picorv32-m06&view=debug&obsId=p03_branches%3Amem_addr%3A122) and click **Queries**. Every statement listed there ran on Relate WASM in your tab; type your own read-only Cypher and click **Run Cypher**.
- **In Python**, after `pip install -r requirements.txt` (the only core dependency is `relate-db`):
  ```python
  import relate
  con = relate.connect('stores/picorv32-m06.rl', read_only=True)
  print(list(con.execute('MATCH (n) RETURN labels(n)[0] AS label, count(*) AS n ORDER BY n DESC')))
  ```
  Expected: 23,838 `Event`, 3,050 `Line`, 911 `Obs`, 549 `WaveSample` and 1 `CaseMeta` nodes, 28,349 in total.
- **With the Relate CLI**, if you have it installed (the Docker image includes it):
  ```bash
  relate --read-only -d stores/picorv32-m06.rl --markdown 'MATCH ()-[r]->() RETURN type(r) AS type, count(*) AS n ORDER BY n DESC'
  ```
  Expected: 154,202 `TOUCHES`, 38,045 `CAUSED_BY`, 22,012 `AT` and 68 `ROOT_EVENT` relationships.

## Try it

**1. In the browser, no install.** The links above open the static GitHub Pages build. It runs Triage, Debug, Graph, Browse RTL, the Cypher console and Guided trace on an in-browser Relate WASM graph. It has no server, so bug filing, verdicts, live probes and the AI agent are unavailable there; those screens say they need the local server.

**2. Locally with Python** (Python 3.11 or newer, no Docker, no API key):

```bash
git clone https://github.com/ZiaoLiu-1/rtl-causal-graph.git
cd rtl-causal-graph
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
python3 agent/server.py
```

Open <http://127.0.0.1:8000/?app=1&case=picorv32-m06&view=debug&obsId=p03_branches%3Amem_addr%3A122>. This is the same Debug view as the live demo and the video; add `&tour=1` for a guided tour. The role-based desks are a second interface whose filing and verdict steps need the local server: [DV Desk](http://127.0.0.1:8000/?app=1&case=picorv32-m06&role=dv) files a bug, [RTL Desk](http://127.0.0.1:8000/?app=1&case=picorv32-m06&role=rtl) records a verdict. Running new test programs (**+ Test**) needs Icarus Verilog and Yosys, which the Docker image includes.

**3. With Docker, everything included** (Icarus Verilog, Yosys, the Relate CLI and the self-tests):

```bash
docker compose up --build   # the first build takes several minutes
```

Open the same address. Stop with Ctrl+C, then `docker compose down`. More options are in [docs/USAGE.md](docs/USAGE.md).

### What each mode does

| Mode | How to run | What it adds | Model call |
|---|---|---|---|
| Static Guided mode | The Pages links above, or any static host of `web/` | Triage, Debug, Graph, Browse RTL, Cypher console. Ask answers from preset Relate queries in the tab (Guided mode). Bug filing, verdicts and probes show a notice that they need the local server. | None |
| DV and RTL report workflow | `python3 agent/server.py` or Docker | DV files a bug from a failing check, RTL writes a verdict, the Claim Validator checks any structured citation before the verdict is saved, and DV reads the result back. Works without a key; `--scripted` runs the agent's tool sequence with no model. | None |
| Server-side model | The same server, with a key pasted under **Model** in the page or `OPENAI_API_KEY` in its environment | Open-ended Ask with graph tools, and AI-drafted testcases. See [Run Ask with your own key](#run-ask-with-your-own-key). | Yes, paid by the key owner |

## The problem

A test fails because an output pin has the wrong value. The waveform shows that `mem_addr` is wrong, but not which of the CPU's 3,049 Verilog lines produced it. Engineers usually trace it back by hand, signal by signal and clock edge by clock edge.

RTL Causal Graph replays the failing simulation next to a golden (unmodified) copy of the design. For each failing check it records the register and memory writes on the failure's recorded dependency path, within the slicer's budgets, and the Verilog lines behind them, and stores the result as a single-file [Relate](https://relatedb.ai) graph (`.rl`). You can query it with Cypher, walk it in the browser, or hand it to an AI agent.

## What one query finds

The bundled example is the [PicoRV32](https://github.com/YosysHQ/picorv32) RISC-V CPU with three planted one-line bugs (cases m01, m06 and m22). Each case runs seven RV32I programs and compares the output pins with the golden run.

This query lists the Verilog lines linked to a divergent event (an event whose recorded value differs from the golden run, `delta = 'different'`) in every failing observation:

```cypher
MATCH (o:Obs) WHERE o.fail = true
WITH count(o) AS failing
MATCH (e:Event {delta: 'different'})-[:AT]->(l:Line)
WITH failing, l, count(DISTINCT e.obs) AS checks
WHERE checks = failing
RETURN l.no AS line, trim(l.text) AS statement, checks, failing
ORDER BY line
```

| Case | Failing checks | Lines linked to a divergent event in every failing observation | Planted bug |
|---|---|---|---|
| m06 | 68 of 911 | L575 `mem_addr <= mem_la_addr;`, matched only through the failing pin's own `pin_mismatch` events (L575 drives the pin), and **L1806** `reg_out <= reg_pc - decoded_imm;`, through register-write (`assign`) events | L1806: `+` became `-` |
| m22 | 53 of 911 | **L585** `mem_instr <= mem_do_prefetch && mem_do_rinst;`, matched only through the failing pin's own `pin_mismatch` events | L585: `\|\|` became `&&`. It drives the failing pin itself |
| m01 | 37 of 886 | L1623 `cpu_state <= cpu_state_trap;`, through register-write events | L1042, a branch-decode slice. **Not found by this query:** L1042 has events in only 2 of the 37 failing observations, one with `delta = 'same'` and one with `delta = 'different'` |

From the repository root, the Python environment from **Try it** can run this query directly against the shipped store in read-only mode:

```bash
python3 onboard/query.py stores/picorv32-m06.rl onboard/queries/lines_in_every_failing_check.cypher
```

The Docker image also includes the Relate CLI. If you have that CLI, you can run the same query with `relate --read-only -d stores/picorv32-m06.rl --markdown '<query>'`.

The one-row result in the video is the origin query for a single failing check:

```bash
python3 onboard/query.py stores/picorv32-m06.rl onboard/queries/origin_for_check.cypher --param obs=p03_branches:mem_addr:122
```

```text
# 1 rows
{"signal": "reg_out", "edge": 121, "line": 1806, "value": "0x00000004", "golden": "0x00000014", "inputs": 3, "hops": 1, "n": 1}
```

In the live demo it is in **Queries** under **Load example query…**, marked as the query in the video.

"Divergent" compares each recorded event with the same signal in the golden run, so it needs a golden reference. A line in this table is a place to look, not proof of cause: see [What the evidence does and does not show](#what-the-evidence-does-and-does-not-show).

If the origin query returns no rows, click **Inspect recorded differences** beside its receipt in **Queries**. The same diagnostic runs locally:

```bash
python3 onboard/query.py stores/picorv32-m01.rl onboard/queries/recorded_differences.cypher --param obs=p03_branches:trap:172
```

Each row shows a divergent event and how many of its recorded inputs match or differ from the reference. A null line number means the graph has no source mapping for that event. Zero inputs means the trace stops there and the cause remains unresolved.

In m01, first select the `p03_branches` failure on `mem_addr` at Edge 174. Open **Queries**, choose **Other checks with inputs for a matching write** from **Load example query…**, then click **Run Cypher**. For each divergent register write with a source mapping and no recorded inputs, it looks for another failing check that captured inputs for a matching sample. Run the same query locally with this command.

```bash
python3 onboard/query.py stores/picorv32-m01.rl onboard/queries/compare_recorded_writes.cypher --param obs=p03_branches:mem_addr:174
```

The `inputs` column counts recorded inputs in the selected check. `peer_inputs` counts them in `other_check`. Use that check ID as `obs` in the recorded-differences command above to inspect its evidence. The graph's `Event.obs` identifies the observation that owns each record. The comparison requires the same test and subcase, source line, signal, edge, time, bit mask, and previous, actual and reference values. Equal fields can describe distinct write instances. The recorded input edges belong only to the check that captured them.

## A two-minute tour

The tour uses the workbench tabs in the top bar (**Triage**, **Graph**, **Debug**). Open the [live demo](https://ziaoliu-1.github.io/rtl-causal-graph/?app=1&case=picorv32-m06&view=debug&obsId=p03_branches%3Amem_addr%3A122), or the same address on `127.0.0.1:8000`.

| Step | What you see |
|---|---|
| ![Triage view of m06](web/assets/img/step-counterfactual-640.webp) | **1. Triage.** In m06, 2 of the 7 programs fail, with 68 of 911 output checks mismatched. **Relate causal grouping** groups failing checks by the write sites they share, using Cypher on the in-browser graph. |
| ![Suite convergence graph of m06](web/assets/img/step-dag-640.webp) | **2. Graph.** **Suite convergence** connects the failing programs, the `mem_addr` pin, the signals and the Verilog statements their failing checks pass through. **Event graph** shows one check's recorded dependencies within two `CAUSED_BY` hops of its failed pin. |
| ![Debug view of m06 at the E121 write](web/assets/img/step-debugger-640.webp) | **3. Debug.** Pick `p03_branches · mem_addr @ E122`: `mem_addr` read `0x00000004`, expected `0x00000014`. The cone holds two recorded writes at L1806, at E120 and E121. Choose **E121**: its recorded inputs (`reg_pc`, `decoded_imm`, `cpu_state`) all match the reference while its value does not. The path and the Verilog source annotation follow the selection, and **Queries** lists the Cypher the views ran. Tick **Planted diff** in the top bar to see the one-character change that was planted (`+` became `-`); the tool itself never reads it. |

4. **Ask and hand off** (local server). RTL asks *"What is the data path of this error?"*. Without a key, Guided mode traces the same path in the browser. With a key, the agent calls graph tools and proposes a structured claim, which the Claim Validator re-reads against the store before it can enter a bug verdict. DV reads the result back without RTL internals.

[docs/WALKTHROUGH.md](docs/WALKTHROUGH.md) runs the DV → RTL → DV flow from the command line, with every output recorded.

## How Relate is used

- **Mode:** single file. Each case is one persistent Relate file.
- **Why this mode:** a failing run is one self-contained piece of evidence, so one file is the natural unit. It can be attached to a bug, sent to a colleague, and opened read-only by the Relate CLI, by Python (`relate-db`), by Relate's MCP server and by an agent, with no database server. The browser demo loads an export of the same store into Relate WASM in memory.
- **What the graph models:** every recorded value of the failing run is a node, what it was computed from is a `CAUSED_BY` relationship, and each value links to the line of Verilog behind it.
- **Where the data lives:** `stores/picorv32-m06.rl` (the demo case), `stores/picorv32-m01.rl` and `stores/picorv32-m22.rl`. Bugs and verdicts go to a separate copy-on-write store under `workspace/`, so the shipped evidence never changes.

Each failing check becomes a small causal graph:

```mermaid
flowchart LR
  O["Obs<br/>failing pin check"] -->|ROOT_EVENT| P["Event<br/>wrong pin value"]
  P -->|CAUSED_BY| W["Event<br/>register write"]
  W -->|CAUSED_BY| X["Event<br/>upstream write"]
  W -->|AT| L["Line<br/>Verilog statement"]
  O -->|TOUCHES| L
```

- `CAUSED_BY` points from an effect to a recorded cause at the same or an earlier clock edge, and is labelled `data` or `control`. An event can have several parents, so paths that split and rejoin are kept.
- Each event stores the design's value, the golden value and `delta` (`same`, `different`, `unknown` or `no_ref`).
- `AT` links an event to the Verilog line behind it. Not every event has one: in m01 the pin mismatches, the holds and some assignments have none.
- `TOUCHES` links each check to the lines its slice read. Counts over passing and failing checks give a ranking hint (Ochiai).

Debugging questions are path and cross-failure questions, which is why the evidence is a graph. For the m06 check `p03_branches:mem_addr:122`, following `CAUSED_BY` one or more hops from the root event reaches 226 upstream events. Those events and the root are joined by 399 recorded `CAUSED_BY` dependency links, the 399 the workbench panel shows:

```cypher
MATCH (:Obs {id: 'p03_branches:mem_addr:122'})-[:ROOT_EVENT]->(r:Event)
MATCH (r)-[:CAUSED_BY]->+(e:Event)
RETURN count(DISTINCT e) AS causes
```

Counted other ways for the same check: those 226 events have `AT` links to 147 distinct lines (148 with the root's own L575), and the check's slice (`TOUCHES`) covers 260 lines.

The shortest recorded path from the wrong pin to a write at L1806 is one hop, `mem_addr @ E122` back to `reg_out @ E121`:

```cypher
MATCH (:Obs {id: 'p03_branches:mem_addr:122'})-[:ROOT_EVENT]->(r:Event)
MATCH (b:Event)-[:AT]->(:Line {no: 1806}) WHERE b.obs = r.obs
MATCH p = ANY SHORTEST (r)-[:CAUSED_BY]->+(b)
RETURN [n IN nodes(p) | n.signal + ' @ E' + toString(n.edge)] AS path, length(p) AS hops
ORDER BY hops LIMIT 1
```

This path is a dependency recorded in the graph. The separate intervention check below covers this one m06 observation.

One evidence file has several readers:

| Reader | How it reads the evidence |
|---|---|
| Relate CLI | `relate --read-only -d stores/picorv32-m06.rl '<cypher>'` |
| Python: server, agent tools, Claim Validator | `relate-db` 1.5 with read-only connections |
| Browser | An in-memory Relate WASM graph loaded from a compact export (`web/data/*.json.gz`) |
| Any MCP client | `rtl-graph mcp stores/picorv32-m06.rl` serves a read-only snapshot through Relate's MCP server. Add `--print-config` to print the client configuration instead; that flag starts no server. |

The origin answer is one Cypher statement, [`onboard/queries/origin_with_comb.cypher`](onboard/queries/origin_with_comb.cypher): a quantified shortest path from the failing check's root event, `EXISTS` subqueries for the candidate test, a list `reduce` to keep the candidates with the fewest differing inputs, and an `OPTIONAL MATCH` over the `CombWrite` layer. The same file runs unchanged in the native reader and in the browser's WASM build: on the m06 export both `origin_for_check` and `origin_with_comb` return line 1806 in WASM ([docs/evidence/matrix/wasm_m06.txt](docs/evidence/matrix/wasm_m06.txt); the independent scorer ran the same check on an earlier version of the query). The agent's `find_origin` tool executes that file.

The m06 store holds 28,349 nodes and 214,327 relationships: 38,045 `CAUSED_BY`, 22,012 `AT`, 68 `ROOT_EVENT` and 154,202 `TOUCHES`. The browser export keeps every `CAUSED_BY`, `AT` and `ROOT_EVENT` relationship and 18,941 of the `TOUCHES` links, so the live demo reports 79,066 relationships. Bugs, verdicts and claim receipts go to a separate copy-on-write store under `workspace/`, so the shipped evidence stays unchanged. The full data model is in [docs/EVIDENCE.md](docs/EVIDENCE.md#data-model).

## AI agent and Claim Validator

### Run Ask with your own key

1. Start the app with no key: `docker compose up --build` or `python3 agent/server.py`.
2. Open <http://127.0.0.1:8000/?app=1&case=picorv32-m06> and click **Model** in the header.
3. Paste your OpenAI API key and click **Test connection**. The panel lists which models the key can use.
4. Choose a model, close the panel and use **Ask**.

![The Model panel after Test connection: the key came from the page, gpt-6.2-sol is selected, and the three suggested models are marked available](docs/media/model-panel-connected.png)

The key goes only to the server on your machine and stays in its memory until you click **Forget key** or stop the server. `OPENAI_API_KEY` in the server's environment still works; a key pasted in the page replaces it until **Forget key**. The hosted demo has no server and does not take a key. Details and security notes: [docs/USAGE.md](docs/USAGE.md#ai-model-what-judges-need).

- **Provider and model:** the OpenAI Responses API. The default model is `gpt-6.2-sol`; the panel also suggests `gpt-6.1-terra` and `gpt-6-luna` and accepts any other model id. `OPENAI_MODEL` sets the starting model.
- **Without a key:** Guided mode and every graph query still work. `python3 agent/server.py --scripted` runs the agent's tool sequence without a model, in the same order (`find_origin` first).
- **What the validator checks:** a structured claim (an event's value, or an upstream path) must resolve to the right store, revision, run and observation, and match the recorded value at its bit width. A wrong value is refused with `VALUE_MISMATCH` and writes nothing, even when the wrong value equals the golden value. Free-text answers are labelled as hypotheses and are not validated.
- **Two scopes:** every result after the scope check carries `scope.kind` and `scope.store_sha256`.
  - `archived_suite`: the three shipped PicoRV32 stores. Their file SHA-256 and DUT RTL SHA-256 are pinned in `agent/claim_validator.py`, and event values are also checked against the archived netlist width and clock edges.
  - `local_store`: the one store the server was started on with `--store`. At start the server pins the file's SHA-256 and the SHA-256 of the store's `Line` texts; the claim must cite these (`revision_sha`, and `run_id` = `run-local-<store SHA-256>`, both shown as `claim_scope` in `/api/status`), and the file is hashed again before and after every check. The claim rules and reason codes are the same. The store is the only reference: a `supported` result says the claim matches what the store recorded, not that the store itself is a correct simulation of the design, and the bit width is taken from the recorded hex digits rather than a netlist. A store whose name is a bundled case id (`picorv32-m01`, `-m06`, `-m22`) gets no local scope, and its claims stay `SCOPE_UNVERIFIED`.
- **Origin first:** for "why is this output wrong", the agent calls `find_origin` first. It runs the origin queries in `onboard/queries/` on the failing check and returns one answer: the if/case condition that took another branch, the combinational statement, or the register write where the value first differs from the reference run while its inputs match, with file:line, values and hop count, and a ready first sentence. The model starts its answer with that sentence and cites the clocked write of that value with `submit_claim`; for a condition or combinational line it says that this line comes from the graph and is not itself validated. The older `trace_value` narrative is only supporting detail, or the fallback when the query finds no origin. The first sentence also carries the query's confidence label: a `tied`, `inputs_differ`, `partial` or `comb_unresolved` answer is worded as uncertain (for `inputs_differ` the line is called a place to start reading, not the cause), the result lists up to three build warnings, and the cited value is still validated.
- **What the agent can see:** the shipped stores name the planted change in `CaseMeta` so results can be checked. The agent tools and the MCP server read a snapshot without it (`mutated_lines`, `mutant_note`, and case names with line hints). Values, golden values and `delta` stay queryable, so this is a diagnostic mode that relies on the golden run, not a blind evaluation.

**Recorded real-model run** ([26-second recording](https://ziaoliu-1.github.io/rtl-causal-graph/media/m06-live-claim-check.mp4), plays in the browser; source file [docs/media/m06-live-claim-check.mp4](docs/media/m06-live-claim-check.mp4)). One example, the m06 check `p03_branches:mem_addr:122`, on commit `95a3713b`, with OpenAI Responses `gpt-5-mini`:

- The model submitted m06 E121 `reg_out.value = 0x00000004` verbatim and got `VALUE_MATCH`.
- Changing only the value to the golden `0x00000014` in the RTL Desk gave HTTP 422 `VALUE_MISMATCH`. BUG-1 stayed filed with 0 verdicts.
- Restoring the signed original proposal gave HTTP 200. VER-1's claim, its `live_model` source and its `evidence_rows` match, and DV reads back confirmed.

An earlier attempt with the same question on commit `5e7f286e` failed: the model attached a `path` to an `event_value` claim, and the server returned `INVALID_CLAIM`. Commit `95a3713b` then stated in the `submit_claim` tool description which claim fields go together. The walkthrough and the tests use scripted mode or a local stub of the model API.

**Measured real-model runs** (origin-first agent, `scripts/live_model_check.py --asks 3`, one failing check per store): on m06, the UART store and the I2C store, 27 of 27 Asks across `gpt-6.2-sol`, `gpt-6.1-terra` and `gpt-6-luna` gave a validator-supported claim and began the answer with the origin line (m06 line 1806, `rtl/uart_tx.v:97`, `rtl/i2c_master.v:524`). With `gpt-6.1-terra`, m22 gave 3 of 3 supported and led by line 585; m01's check has no origin row, and all 3 answers said so before giving the trace (3 of 3 supported). This is a small sample: one check per store and three Asks per model. The table and the key-free result files are in [docs/EVIDENCE.md](docs/EVIDENCE.md#real-model-runs-of-the-ask-agent).

## What the evidence does and does not show

- A recorded path is a dynamic dependency, not proof of cause. A write whose value differs from the golden run while its recorded inputs match it is a strong place to look.
- One intervention backs m06, for one observation. In Icarus, flipping `reg_out` bit 4 at 1200.001 ns restores the expected `0x14`. The same flip at the earlier write (1190.001 ns) and a flip of bit 0 do not. No other case has an intervention receipt.
- What a slice records is bounded: by default it follows two control decisions (`--hops 2`), spends at most 20,000 work items, and instance compression can omit intermediate writes. Causes outside these bounds are missing, and a missing edge does not establish independence.
- In m01 the planted line L1042 is linked to events in only 2 of the 37 failing observations. The data shows that; it does not show which of the bounds above, or anything else, kept it off the other 35.
- Every checked value needs a golden reference run. Designs without one are out of scope.
- The line ranking (Ochiai) is a hint. In an earlier evaluation with an older slicer, 13 of 30 random single-line mutations were detected. The changed line was on the recorded cause tree for all 13, and ranked in the top three for 1 of 13.
- The shipped `.rl` stores name the planted change in `CaseMeta` (for example the case name), so a person opening a store can see the answer. The agent tools and MCP read a snapshot without it, as described above.

The full table of guarantees and limits is in [docs/EVIDENCE.md](docs/EVIDENCE.md#guarantees-and-limits), with the [historical measurements](docs/EVIDENCE.md#historical-measurements-earlier-slicer) and their denominators.

## Beyond PicoRV32

The second design is [alexforencich/verilog-uart](https://github.com/alexforencich/verilog-uart) (MIT, commit `1b867e5`): `uart_tx.v`, `uart_rx.v` and `uart.v` unmodified in `examples/uart/rtl/`, plus a loopback wrapper we wrote. One planted line, `data_reg <= {1'b1, s_axis_tdata & 8'h7f};` in `uart_tx.v:97`, clears bit 7 of every transmitted byte. The stimuli are hand-written.

```bash
python3 onboard/build_store.py examples/uart/uart_loop.json --out /tmp/uart_loop-h01.rl
```

Result: 182 observations, 8 failing. For each of the 8 failing checks, the origin query (`onboard/queries/origin_for_check.cypher`) names `rtl/uart_tx.v:97`; the shipped store is `examples/uart/stores/uart_loop-h01.rl`.

**Twelve more designs.** An agent following the onboarding skill built stores for 12 open-source designs (one with an include file inlined, see the list) and planted 40 single-line changes that make checks fail; a separate agent that did not write the code scored the results. A change counts as found when the query names the changed line on at least half of its failing checks:

| Changed line | `origin_with_comb` | earlier origin query |
|---|---|---|
| Clocked data write | 12 of 15 | 9 of 15 |
| Combinational data | 8 of 13 | 1 of 13 |
| Condition | 8 of 12 | 0 of 12 |
| All | 28 of 40 | 10 of 40 |

Per failing check, `origin_with_comb` names the changed line on 1070 of 1594 (earlier query 831); one change accounts for 740 of those checks, and without it the counts are 330 of 854 and 94 of 854. Each answer carries a confidence label; on stores built with the current builder (12 designs, 40 changes), a lead row rated `clean` named the changed line on 968 of 1,038 checks (93.3%); the rule that picks the lead row was chosen on this same matrix, so that figure is in-sample. Designs, commits, licences and the scoring rules: [docs/evidence/matrix/](docs/evidence/matrix/README.md); the full table and the confidence counts: [docs/EVIDENCE.md](docs/EVIDENCE.md#twelve-design-re-measure).

With `gpt-6.1-terra` answering one failing check per change (40 Asks, 0 errors), the first line the answer named was the changed line for 28 of 40; 2 answers named a wrong line without a hedge. One model, one Ask per change, and the rule and labels were developed on this same matrix (in-sample): [docs/EVIDENCE.md](docs/EVIDENCE.md#the-agent-on-the-twelve-design-matrix).

Known limits:
- Memory arrays cut the trace: memory words have no reference value, so the cause tree stops there (the build prints a warning).
- Constants computed only from parameters are folded away by Yosys; the build records them and the answer is rated `partial`.
- Loop compression can hide the first divergent write; the answer is then rated `inputs_differ`.
- SystemVerilog packages are not read by the Yosys front end in use (0.33).
- Stimuli are written by hand; checks only exist where the stimulus drives the change to an output.
- A write to part of a register can be attributed to the whole-register write one line above.

![The viewer's Debug view on the uart_loop store: failing check txd at edge 73, its waveform, and the planted line highlighted in the source](docs/media/uart-loop-debug.png)

A third design, an I2C master, was onboarded by an agent that had only the skill, with no product change. There the agent found that the origin query names the clocked write one step downstream of the changed combinational line, not the changed line. The builder now records combinational writes, and `onboard/queries/origin_with_comb.cypher` names the changed line, alone, for both failing checks; in a 40-mutant campaign on that design it names the changed line for 25 of 26 detected mutants (changed assignments and conditions), against 1 of 26 for the origin query ([examples/i2c/README.md](examples/i2c/README.md)).

Steps, config and stimulus format, queries and limits are in [docs/ONBOARD_A_DESIGN.md](docs/ONBOARD_A_DESIGN.md). A coding agent can follow [skills/onboard-design/SKILL.md](skills/onboard-design/SKILL.md). Numbers and tests are in [docs/EVIDENCE.md](docs/EVIDENCE.md#second-design-verilog-uart).

## Use it on your own design

`rtl-graph` is `node bin/rtl-graph.mjs` locally, or the Docker image's entrypoint.

```bash
rtl-graph init <rtl-dir> --out rtl-graph.config.json   # proposes top, clock, reset and outputs (uses Yosys)
rtl-graph build --config <config> --golden <golden-dir> --cases <cases-dir> --case <id> --out my.rl
rtl-graph open my.rl                                   # exports the store for the browser
rtl-graph mcp my.rl                                    # starts the read-only MCP server on stdio
rtl-graph mcp my.rl --print-config                     # only prints the MCP client configuration
```

A build needs per-test Yosys replay artifacts (`word.json`, `pre.il`, `full.vcd`), golden expectations and a `mutants.json` file in the cases folder (`[]` when nothing is planted). Review what `init` proposes before building. Details and Docker commands are in [docs/USAGE.md](docs/USAGE.md#cli).

## Tests

Run the quick witness checks first (about a minute) with the Python dependencies from **Try it**. The diamond check needs Node.js. The m06 intervention needs both `iverilog` and `vvp` from Icarus Verilog (`brew install icarus-verilog` on macOS or `sudo apt-get install iverilog` on Debian or Ubuntu). The MCP check needs Node.js and the Relate CLI. Quick prints `SKIP` for each check missing a tool and runs the remaining checks. The Docker image includes all the tools.

```bash
python3 tests/witness_gate.py quick
```

For the full WASM and Python test suite, allow about 15 minutes. To run the image's self-test, use the Docker command below.

```bash
npm test
docker run --rm rtl-causal-graph:latest self-test
```

Details are in [docs/USAGE.md](docs/USAGE.md#verification).

## Repository map

| Path | Contents |
|---|---|
| `pipeline/` | Yosys replay, dynamic slicer, graph builder and browser export |
| `agent/` | HTTP server, agent tools, Claim Validator and workspace store |
| `frontend/`, `web/` | React source and the built browser app |
| `stores/` | Shipped evidence stores for m01, m06 and m22 |
| `examples/picorv32/` | PicoRV32 source, planted cases, test programs and golden artifacts |
| `bin/rtl-graph.mjs` | Command-line interface |
| `scripts/build-pages.sh` | Builds the static GitHub Pages tree from `web/` |
| `tests/` | WASM, Python and witness tests |
| `docs/` | [Walkthrough](docs/WALKTHROUGH.md), [evidence guarantees and limits](docs/EVIDENCE.md) and [usage details](docs/USAGE.md) |

## Terms

| Term | Meaning |
|---|---|
| DUT | The design under test: the Verilog being debugged |
| Golden RTL | An unmodified copy of the design, simulated alongside it to give expected values |
| Edge | One rising clock edge, the unit of time here |
| Check (`Obs`) | One output pin compared with the golden run at one edge |
| DV and RTL engineers | DV engineers run tests and triage failures. RTL engineers own and fix the Verilog |

## Related work

<details>
<summary>How this compares with dynamic slicing, spectrum-based localization, FVDebug, RTLDetective and others</summary>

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

</details>

## Hackathon submission and credits

Built for the Relate by Neo4j Hackathon; all work started after November 11, 2026. The persistent Relate stores are in `stores/`. [Contest rules](https://relate.devpost.com/rules)

- **Relate capabilities used:** single-file native stores read through `relate-db` and the Relate CLI, Relate WASM in the browser, Relate's read-only MCP server, and variable-length and shortest-path Cypher.
- **Third-party tools:** Yosys and Icarus Verilog for simulation and replay, PicoRV32 as the example design, and the browser libraries listed below.
- **AI use in development and review.** Under the author's direction, OpenAI Codex (GPT), Anthropic Claude and Google Gemini helped write and test most of the code and documentation. Claude and Codex also reviewed changes by rerunning tests and queries.
- **AI use at runtime:** the optional debugging agent and testcase drafting call OpenAI with the user's own key, pasted in the page or set as `OPENAI_API_KEY` (see [AI agent and Claim Validator](#ai-agent-and-claim-validator)). Guided tracing, graph queries and preset local simulations work without an OpenAI key.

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
