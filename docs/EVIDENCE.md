# Evidence: files, guarantees and limits

[Back to README](../README.md)

> Moved from the main README. Section names in parentheses, such as Guarantees and limits, refer to this page.

## Evidence files

| File | Contents | Who writes it |
|---|---|---|
| `stores/picorv32-{m01,m06,m22}.rl` | Native Relate stores with observations, events, `CAUSED_BY` edges, lines, waveform samples and case metadata. Unchanged since commit `05d63d5b`. | `pipeline/build_graph.py` |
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
| MCP snapshot | See [MCP access and what it hides](#mcp-access-and-what-it-hides). | Snapshot redaction provides no isolation guarantee. |

## Historical measurements (earlier slicer)

These numbers were measured before the changes that followed commit `05d63d5b`, with an earlier version of the slicer and the original pass/fail comparison. The raw evaluation data is absent from this repository, so the measurements cannot be recomputed from it. Each row has its own denominator.

| Question | Result | Denominator |
|---|---|---|
| Did any check detect the mutation? | 13/30 | 30 random single-line PicoRV32 mutations, seven programs |
| Did any failing check's recorded cause tree contain the changed line? | 13/13 | the 13 detected mutations |
| Did the first failing check's tree contain the changed line? | 12/13 | the 13 detected mutations |
| Did Ochiai rank the changed line in the top three? | 1/13 | the 13 detected mutations |
| Tiny Tapeout: detected | 24/30 | 30 mutations |
| Tiny Tapeout: Ochiai top three | 13/24 | the 24 detected mutations |

Containment measures whether the slice includes the planted line. Other lines are on the same tree. The ranking computation in the current code is unchanged.

## MCP access and what it hides

`rtl-graph mcp <store.rl>` starts Relate's read-only stdio MCP server (`relate serve --mcp stdio`) on a disposable snapshot of the store. With `--print-config` it only prints the MCP client configuration (and the skill path) and exits; it starts no server. Run the command without `--print-config`, or let an MCP client run the printed command, to start the server. The snapshot reduces `CaseMeta` to public fields, dropping `mutated_lines`, `mutant_note` and `has_ground_truth`. A case name containing an `at L<n>` line hint is replaced by the case ID (see `pipeline/mcp_blind.py` and `pipeline/case_metadata.py`).

Event values, `ref_value` and `delta` remain queryable. The internal reference run determines `delta`, so an agent can use the reference in this diagnostic mode. The project makes no blind-evaluation claim: isolation of agent tools, HTTP, files and generated client configs has not been verified.

## Data model

| Element | Meaning |
|---|---|
| `(:Obs {n, id, test, out, start_edge, actual, expected, fail})` | One output pin value checked against golden; `fail = true` on mismatch |
| `(:Event {n, obs, kind, signal, edge, time_ns, value, pre_value, ref_value, delta, bit_mask})` | One event on a failure's causal DAG. `kind` is `assign` (register write), `mem_write`, `hold` (the register kept its own bit, see `pipeline/slicer.py`; 36 in m01) or `pin_mismatch` (the failing pin, the root). `delta` compares the whole recorded word with the reference run at the same edge (`bit_mask` is stored separately and not applied): `different`, `same`, `unknown` (an X value prevents the comparison) or `no_ref` (no reference value; in the shipped stores, the memory writes) |
| `(:Line {no, text})` | One line of the Verilog source. The browser adds `passing_reads`, computed from passing `TOUCHES`; native stores have no such property |
| `(Obs)-[:ROOT_EVENT]->(Event)` | Connects each failing check to its wrong pin event |
| `(Event)-[:CAUSED_BY {via_kind, via_line, is_primary, edge_uid}]->(Event)` | Observation-scoped multi-parent causal DAG edges from effect to cause, at the same or an earlier clock edge (`data` or `control` at `via_line`), preserving reconvergent diamond paths. Cause and effect can share a clock edge: m01 has 36 same-edge pairs, such as a `mem_valid` pin mismatch caused by a `hold` |
| `(Event)-[:AT]->(Line)` | The RTL statement behind the event: the line that wrote it, or for a `pin_mismatch` the line that drives the pin (L575 in m06, L585 in m22). Not every event has an AT link: in m01 the 37 pin mismatches, the 36 holds and 198 of 1,494 assignments have none |
| `(Obs)-[:TOUCHES {role, sig, post_val}]->(Line)` | Lines in the dynamic slice; failing vs passing reads compute Ochiai hints |
| `(:WaveSample {test, edge, ...})` | Watched registers and outputs of failing tests at each edge that has a complete following clock interval; the final clock boundary has no sample |
| `(:CaseMeta)` | Case metadata: tests, outputs, watched signals and counts; the MCP snapshot keeps only the public fields |
| `(:Bug)`, `(:Verdict)`, `(:Run)`, `(:Revision)` | Workflow records in the workspace store, with the claim receipt on the verdict |
