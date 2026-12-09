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
| Claim Validator | Supports `event_value` and `upstream_path`. The run, revision SHA and observation must resolve to a store bound by digest, in one of two scopes named in each result (`scope.kind`, with `scope.store_sha256`): `archived_suite` (the three stores above, pinned in code; values also checked against the archived netlist width and DUT clock edges) or `local_store` (the one `--store` file the server was started on; its file SHA-256 and the SHA-256 of its `Line` texts are pinned at start, the claim's `revision_sha` and `run_id` = `run-local-<store SHA-256>` must match them, and the file is hashed again before and after each check). Values are compared at the recorded bit width. | Probes, other revisions or unprovable membership return `SCOPE_UNVERIFIED`. In `local_store` the store is the only reference: the bit width comes from the recorded hex digits (which must agree across the event's value fields) and the sample phase is as recorded, so a `supported` result shows agreement with the store, not that the store matches the design. A store named as a bundled case id never gets a local scope. The claimed field decides: a field holding X cannot support a determinate value (`insufficient_evidence`, `INDETERMINATE_VALUE`). For m06 event 12569 (`p07_loop:mem_addr:138`), a claim that its DUT `pre_value` is `0x00000001` is supported, while the same value claimed for its X `ref_value` is not. `supported` means the cited fact matches recorded evidence. Causal interpretation remains separate. |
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

## Second design: verilog-uart

Source for every number below: `examples/uart/campaign/RESULTS.md` and `examples/uart/campaign/uart_loop-seed20261209-n40.json` (campaign), `tests/test_onboard_uart.py` (store rows, `EXPECTED`), `tests/test_claim_probes.py` and `tests/test_model_panel.py`. How to reproduce: [ONBOARD_A_DESIGN.md](ONBOARD_A_DESIGN.md).

**Design and stores.** `uart_tx.v`, `uart_rx.v` and `uart.v` from alexforencich/verilog-uart at commit `1b867e5` (MIT, `examples/uart/rtl/`, unmodified), plus `examples/uart/harness/uart_loop.v` (ours). One planted line, `rtl/uart_tx.v:97`, `data_reg <= {1'b1, s_axis_tdata};` changed to `data_reg <= {1'b1, s_axis_tdata & 8'h7f};`. Stimuli are hand-written.

| Store | Checks | Failing | Tests with failing checks | Rows of `lines_in_every_failing_check.cypher` |
|---|---|---|---|---|
| `examples/uart/stores/uart_tx-u01.rl` (one module, 3 stimuli) | 70 | 2 | `t02_binary`, `t03_mixed` | L69 (declaration of `data_reg`), L74 (`assign txd = txd_reg;`), L97 (planted line) |
| `examples/uart/stores/uart_loop-h01.rl` (three modules flattened, 4 stimuli) | 182 | 8 | `t02_binary` (4), `t03_overrun` (4) | store L70 (declaration), store L98 (planted line, `rtl/uart_tx.v:97`) |

`origin_for_check.cypher` returns exactly one row for each failing check, naming the planted line: 2 of 2 in `uart_tx-u01` (L97; edges 9 and 185) and 8 of 8 in `uart_loop-h01` (store L98; edges 9, 105 and 201; 9 hops from a `txd` check, 12 from an `m_axis_tdata` check). `tests/test_onboard_uart.py` asserts every row, for the shipped stores and for stores rebuilt from source (`RebuildFromSource`). The line-map sidecars `*.files.json` map store lines back to source files. On the flattened store the planted line's Ochiai rank is 4 to 6 of 47 (the build prints `planted change L98: rank 4-6 of 47`); on the single module it is 1 to 3 of 20.

**Campaign.** `python3 onboard/campaign.py examples/uart/uart_loop.json --seed 20261209 --n 40`: 110 distinct single-line candidates in `uart_tx.v` and `uart_rx.v`, 40 run, all compiled, no pipeline errors.

| | Count |
|---|---|
| Detected (at least one failing check) | 39 of 40 |
| Planted line in `lines_in_every_failing_check.cypher` | 10 of 39 |
| Planted line is an origin line | 10 of 39 (first origin row: 9 of 39) |
| Planted line is an origin line or a guard line of the origin | 18 of 39 |
| Median candidate lines: every failing check / origin / origin + guards | 0 / 1 / 2 (maximum for origin + guards: 4) |

| By kind of planted line (detected) | Assignment | Condition |
|---|---|---|
| Detected | 20 | 19 |
| In every failing check | 10 | 0 |
| Origin | 9 | 1 |
| Origin + guards | 9 | 9 |

Misses: x22 (`uart_rx.v:127`, `frame_error_reg <= 1;` to `<= 0;`) is undetected, because no stimulus produces a framing error. The other 21 detected mutants have a planted line that is neither an origin nor a guard line:

| Reason | Count | Mutants |
|---|---|---|
| `no_origin:write_without_cause_edges` | 7 | x02 x08 x10 x26 x30 x35 x36 |
| `no_event_at_planted_line` | 6 | x11 x17 x18 x23 x32 x37 |
| `no_origin:other` | 5 | x15 x24 x25 x29 x39 |
| `origin_elsewhere` | 3 | x04 x14 x16 |

The mutation operators are regular expressions tuned to this coding style. The campaign tests one design with 40 mutants chosen by one seed; it is not an estimate for other designs.

**Claim probes** (`tests/test_claim_probes.py`, case m06, store opened read-only and its SHA-256 checked unchanged): 13 adversarial claims are each rejected by the Claim Validator with a recorded `(status, reason)`, and 1 positive control (the true claim) returns `supported`, `VALUE_MATCH`. The 13: 7 value probes in `test_value_probes` (golden value claimed as the DUT value, value wider than the signal, X digits, an event cited under another observation, an event of another observation cited under this one, wrong run id, boolean event number) and 6 path probes in `test_path_probes` (empty path, reversed hop, duplicated node, wrong edge role, skipped hop through another observation's event, path ending in another observation's event). The probes cover these forms only.

**Local-store claims** (`tests/test_claim_validator_local.py`, UART `uart_loop-h01` and I2C `i2c_master-b01`, shipped stores opened read-only and their SHA-256 checked unchanged; copies in a temporary directory wherever a file is changed or a server is started): a true `event_value` claim (and its `pre_value` and `ref_value`) and a true `upstream_path` claim are `supported` with `scope.kind` `local_store` and the store's SHA-256; the same 13 probes give the same `(status, reason)` as on m06, 14 more claim shapes (space-padded, negated or numeric values, unknown keys, string or out-of-range event numbers, a path step with an unknown key, and others) give the same result as the same shape on m06 (a zero-padded value is the same number and is `supported` in both scopes), and a path that skips a recorded hop is refused with `HOP_MISMATCH`. Scope attacks return `SCOPE_UNVERIFIED`: another store's hash or revision, archived scope fields, a store changed after start (also between the scope check and the final hash), a local store copied under a bundled case id (even with a pin forced into the table), the m06 store copied and cited with archived fields, and a bug binding to another bug. Over HTTP with the stub model, Ask on a UART copy returns a `supported` local-scope claim, a false value is refused with 422 `VALUE_MISMATCH`, the saved receipt keeps the label, and after one byte is appended to the file the same claim is refused; scripted Ask on an I2C copy is `supported` under `local_store`.

**Model panel and key handling** (`tests/test_model_panel.py`, 14 tests). Each server runs as a subprocess against a local OpenAI stub (`tests/openai_stub.py`) on 127.0.0.1 with fake keys, so no real key and no network are used. `assert_no_secret` searches every response body and header, the server log, every file the server wrote (including the workspace `.rl`) and every request path for the key and for each 12-character piece of it. The tests show, for these fake keys:

- a key pasted in the page is used for Ask and testcase drafting and appears nowhere in responses, logs or files; a rejected key is not echoed (`[redacted]`) and not kept; **Forget key** returns to the no-key state (`PageKeyTests`);
- a key from `OPENAI_API_KEY` works, a pasted key overrides it until forgotten, and an environment key keeps its earlier behaviour from LAN and cross-origin requests (`EnvironmentKeyTests`);
- malformed keys and model names are refused (400), and the model endpoints refuse wrong methods (405) and content types (415);
- the `Host` and `Origin` guards refuse requests from other hosts and origins on the key endpoints (403), and while the key came from the page, `/api/ask` and `/api/testcase/draft` refuse them too; a refused request never reaches the model API;
- scripted mode refuses a key (409) and calls no model; a DV session keeps the live model off (403 `ROLE_FORBIDDEN`).

They do not test a real OpenAI key or the real API. They do not show that a deployment reachable from a network is safe.

### Third design, onboarded by an agent from the skill alone

**`origin_with_comb.cypher` names the changed line.** In `examples/i2c` the planted line (`rtl/i2c_master.v:524`, `data_next = s_axis_data_tdata;` changed to `... & 8'h7f;`, inside an `always @*` block) is the only row of `origin_with_comb.cypher` for both failing checks. The design is in the two-process style (a combinational `*_next` block and one clocked block), and events are register writes.

History: the agent that onboarded the design found that no query named line 524. `origin_for_check.cypher` returned, and still returns, line 836, `data_reg <= data_next;`, the clocked write one step downstream. The builder now also records `CombWrite` nodes: for each divergent write of a failing check, the values of `always @*` variables it reads at the sample before its clock edge, with the statement that executed, the value in the reference run, and how many of that statement's inputs differ (`pipeline/comb_writes.py`). `origin_with_comb.cypher` keeps the origin rule of `origin_for_check.cypher` and, inside the origin write, names a divergent `CombWrite` whose inputs all match the reference run.

Facts, from `examples/i2c/stores/i2c_master-b01.rl` (rebuilt with the current builder) and a rebuild with `python3 onboard/build_store.py examples/i2c/i2c_master.json` (asserted by `tests/test_onboard_i2c.py`):

| | |
|---|---|
| Design | `rtl/i2c_master.v` from alexforencich/verilog-i2c at commit `a65be4045e898a52e791c6ee71f8f79a7cd2e129` (MIT), 897 lines, unmodified, single clock |
| Who | An agent that had read only `skills/onboard-design/SKILL.md` and `onboard/README.md`; no change to the product code. Config, 3 hand-written stimuli and the planted change are its work. |
| Checks | 270, 2 failing: `t01_write:sda_o:98` and `t01_write:sda_t:98` (`t02_idle` and `t03_read`: 0 failing) |
| `origin_with_comb.cypher` | each failing check: one row, `data_next` at edge 97, line 524, `kind: comb`, `written_at: 836` |
| `CombWrite` at line 524 | `0x25` against `0xa5`; 5 inputs, 0 differ |
| `origin_for_check.cypher` | each failing check: `data_reg` at edge 97, line 836, `0x25` against golden `0xa5`, 3 inputs, 2 hops (unchanged) |
| `origin_with_guards.cypher` | the same row, guards lines 522, 329, 324 (conditions; unchanged) |
| `lines_in_every_failing_check.cypher` | line 836 `data_reg <= data_next;` and line 861 `sda_o_reg <= sda_o_next;` (unchanged) |
| Ochiai (build output) | `planted change L524: rank 1-3 of 71`; L524, L528 and L540 tie at 0.378 |

A seeded campaign of 40 single-line mutants on this design (seed 20261209, `examples/i2c/campaign/RESULTS.md`) detected 26. The planted line is a line of `origin_with_comb` for 25 of 26: all 16 changed assignments and 9 of the 10 changed conditions (`kind: condition`); before the CombWrite and decision changes it was 1 of 26, which is also the `origin_for_check` count. `origin_with_comb` names at most 3 lines per check (median 1). The older queries give the same numbers before and after. On the uart campaign `origin_with_comb` names the planted line for 28 of 39 (10 of 39 for `origin_for_check`, unchanged): writes that read only constants or inputs, and changed conditions.

On PicoRV32 m06, built from `examples/picorv32` into a temporary folder with the old and the new builder (both with `PYTHONHASHSEED=0`), every named query of `web/js/graph.js` and the three older onboard queries return the same rows (lists compared as sets), except `totalNodes` and `totalRels`, which count every node and relationship and so include the 658 `CombWrite` nodes and their relationships. `origin_with_comb` gives line 1806 (`kind: write`) for `p03_branches:mem_addr:122`. The shipped stores and the web data were not rebuilt. The fixed hash seed matters: without it, two m06 builds with the same builder (old or new) differ in event numbers and in some cause edges, because Python's string hashing changes the order in which ties are visited; this is older than the change.

## Twelve-design re-measure

Twelve open-source designs, 40 single-line changes that make at least one check fail (the two hand-edited variants left out). Designs, commits, licences, scoring rules and the raw results are in [docs/evidence/matrix/](evidence/matrix/README.md) (`table.txt`, `scores.json`); the stores were built by agents following the onboarding skill and scored by an agent that did not write the code. A change is *found* when the query names the changed line on at least half of its failing checks; a check counts when the changed `file:line` is among the check's returned `source` values.

| Design / change | Changed line | Kind | Failing checks | Earlier query | `origin_with_comb` | Found |
|---|---|---|---|---|---|---|
| arbiter / b01_clocked | `rtl/arbiter.v:146` | clocked data | 13 | 13 | 13 | yes |
| arbiter / b02_comb | `rtl/arbiter.v:137` | combinational | 2 | 0 | 2 | yes |
| arbiter / b02b_comb_assign | `rtl/priority_encoder.v:88` | combinational | 11 | 0 | 10 | yes |
| arbiter / b03_cond | `rtl/arbiter.v:114` | condition | 6 | 0 | 6 | yes |
| arbiter / b03b_cond_ternary | `rtl/priority_encoder.v:80` | condition | 16 | 0 | 16 | yes |
| axis_register / b01_clocked | `rtl/axis_register.v:166` | clocked data | 22 | 22 | 22 | yes |
| axis_register / b02_comb | `rtl/axis_register.v:144` | combinational | 4 | 0 | 4 | yes |
| axis_register / b03_cond | `rtl/axis_register.v:142` | condition | 26 | 0 | 26 | yes |
| simpleuart / b01_clocked | `rtl/simpleuart.v:126` | clocked data | 1 | 1 | 1 | yes |
| simpleuart / b02_comb | `rtl/simpleuart.v:53` | combinational | 2 | 2 | 2 | yes |
| simpleuart / b03_cond | `rtl/simpleuart.v:130` | condition | 10 | 0 | 10 | yes |
| siphash_core / b01_clocked | `rtl/siphash_core.v:193` | clocked data | 4 | 0 | 4 | yes |
| siphash_core / b02_comb | `rtl/siphash_core.v:296` | combinational | 4 | 0 | 0 | no |
| siphash_core / b03_cond | `rtl/siphash_core.v:409` | condition | 10 | 0 | 0 | no |
| siphash_full / b01_clocked | `rtl/siphash.v:216` | clocked data | 6 | 0 | 0 | no |
| siphash_full / b01b_clocked | `rtl/siphash.v:228` | clocked data | 2 | 2 | 2 | yes |
| siphash_full / b02_comb | `rtl/siphash.v:154` | combinational | 6 | 0 | 0 | no |
| siphash_full / b02b_comb | `rtl/siphash.v:275` | combinational | 1 | 0 | 1 | yes |
| siphash_full / b03_cond | `rtl/siphash.v:265` | condition | 6 | 0 | 0 | no |
| spi_master_orig / b01_clocked | `rtl/SPI_Master.v:156` | clocked data | 2 | 0 | 2 | yes |
| spi_master_orig / b02_comb | `rtl/SPI_Master.v:74` | combinational | 51 | 0 | 0 | no |
| spi_master_orig / b03_cond | `rtl/SPI_Master.v:216` | condition | 6 | 0 | 6 | yes |
| spimemio / b01_clocked | `rtl/spimemio.v:225` | clocked data | 9 | 7 | 7 | yes |
| spimemio / b02_comb | `rtl/spimemio.v:467` | combinational | 39 | 0 | 0 | no |
| spimemio / b03b_cond | `rtl/spimemio.v:310` | condition | 334 | 0 | 0 | no |
| axis_async_fifo / b01_sclk | `rtl/axis_async_fifo.v:565` | clocked data | 13 | 12 | 13 | yes |
| axis_async_fifo / b02_mclk | `rtl/axis_async_fifo.v:727` | clocked data | 7 | 6 | 7 | yes |
| axis_fifo / b01_clocked | `rtl/axis_fifo.v:338` | clocked data | 13 | 0 | 0 | no |
| axis_fifo / b02_comb | `rtl/axis_fifo.v:222` | combinational | 13 | 0 | 0 | no |
| axis_fifo / b03_cond | `rtl/axis_fifo.v:394` | condition | 14 | 0 | 6 | no |
| axis_fifo / b04_clocked | `rtl/axis_fifo.v:368` | clocked data | 17 | 14 | 17 | yes |
| common_cells_counter / b01_clocked | `rtl/cc_delta_counter.sv:313` | clocked data | 43 | 0 | 43 | yes |
| common_cells_counter / b02_comb | `rtl/cc_delta_counter.sv:308` | combinational | 26 | 0 | 26 | yes |
| common_cells_counter / b03_cond | `rtl/cc_delta_counter.sv:305` | condition | 34 | 0 | 34 | yes |
| i2c_slave / b01_clocked | `rtl/i2c_slave.v:454` | clocked data | 740 | 737 | 740 | yes |
| i2c_slave / b02_comb | `rtl/i2c_slave.v:345` | combinational | 2 | 0 | 2 | yes |
| i2c_slave / b03_cond | `rtl/i2c_slave.v:343` | condition | 2 | 0 | 2 | yes |
| serv_sub / b01b_clocked | `rtl/serv_alu.v:81` | clocked data | 7 | 0 | 0 | no |
| serv_sub / b02_comb | `rtl/serv_alu.v:45` | combinational | 34 | 0 | 27 | yes |
| serv_sub / b03_cond | `rtl/serv_alu.v:51` | condition | 36 | 15 | 19 | yes |

Totals: found 28 of 40 (earlier query 10 of 40); clocked data 12 of 15 (9), combinational 8 of 13 (1), condition 8 of 12 (0). Failing checks: 1070 of 1594 (earlier query 831 of 1594); without `i2c_slave/b01_clocked` (740 checks) 330 of 854 (94 of 854).

**Which row leads the agent's answer.** `origin_with_comb` can return several rows for one check. `find_origin` leads with one of them. The rules below were compared on every failing check of these 40 changes with `scripts/lead_row_matrix.py` (output: [`lead_policy.json`](evidence/matrix/lead_policy.json)):

| Rule for the lead row | Checks where the lead row is the changed line | Changes found | Without `i2c_slave/b01_clocked` |
|---|---|---|---|
| query order (hops, edge descending, line) | 1062 of 1594 | 27 of 40 | 322 of 854 |
| kind: condition > comb > write, then query order (find_origin) | 1070 of 1594 | 28 of 40 | 330 of 854 |
| clean confidence first, then kind, then query order | 1070 of 1594 | 28 of 40 | 330 of 854 |
| fewest hops, then kind | 1064 of 1594 | 27 of 40 | 324 of 854 |
| most hops, then query order | 1070 of 1594 | 28 of 40 | 330 of 854 |
| earliest edge, then query order | 1070 of 1594 | 28 of 40 | 330 of 854 |
| kind, then earliest edge | 1070 of 1594 | 28 of 40 | 330 of 854 |
| any row names it (upper bound) | 1070 of 1594 | 28 of 40 | 330 of 854 |

Several rules reach the upper bound (the lead row names the changed line whenever any row does). `find_origin` uses the simplest of them: a condition row, then a combinational row, then a write, each in query order. The rule was chosen on this matrix, so the matrix numbers for the lead row are in-sample. One check outside it: on an I2C change built for the tests (condition `rtl/i2c_master.v:537`, `> 0` to `> 1`), the rule leads with the condition on 11 of the 14 checks that have a row, against 5 of 14 for query order.

**Confidence of the lead row** (`origin_with_comb`'s `confidence` column, same 1594 checks):

| Lead row | Names the changed line | Does not |
|---|---|---|
| rated `clean` | 968 | 70 |
| any other label | 102 | 329 |
| no row | – | 125 |

These counts are for stores rebuilt with this branch's builder, which records a constant that Yosys folds away and rates such an answer `partial` (`tests/test_constructs.py`, `test_folded_constant_is_recorded_and_the_answer_is_partial`; this moved the 48 checks of `spi_master_orig/b02_comb` out of the `clean` row). A `clean` lead row names the changed line on 968 of 1,038 checks (93.3%); the lead-row rule was chosen on this same matrix, so that figure is in-sample. The 70 clean-but-wrong checks, with what the result files record about them:

- `spimemio/b02_comb`, 39 checks: the change is `rtl/spimemio.v:467` (`flash_io0_do = obuffer[7]` to `obuffer[6]`, in an `always @*` block); the clean answer names `rtl/spimemio.v:453`, a combinational statement in the same block. Why that statement qualifies was not established.
- `spimemio/b03b_cond`, 25 checks: the change is the state-register write at `rtl/spimemio.v:310`; clean answers name `rtl/spimemio.v:226`, `:567` and `:334`. The flash input is driven open loop with a fixed pattern; the cause was not established.
- `serv_sub/b01b_clocked`, 5 checks: the change is the partial-bit write `add_cy_r[0] <= ...` at `rtl/serv_alu.v:81`; the answer names the whole-register default write one line above (`rtl/serv_alu.v:80`).
- `arbiter/b02b_comb_assign`, 1 check: the change is an `assign` in the submodule (`rtl/priority_encoder.v:88`); for this check the answer names the clocked write two hops downstream (`rtl/arbiter.v:144`); the other 10 checks name the changed line.

## Real-model runs of the Ask agent

`scripts/live_model_check.py --asks 3` against the OpenAI Responses API, after the origin-first change (`find_origin` called first, its answer sentence leading the reply). One failing check per store, the same question each time ("Why is the output in the failing check open in the page wrong? …"), which names no tool. *Supported* = the Claim Validator returned `supported` for the cited claim; *origin* = the line the origin queries return for the check, computed by `onboard/query.py` and not by the model; *named* = the answer mentions it; *leads* = the first source line the answer mentions is the origin. Mean seconds are wall time per Ask, mean tokens are input plus output per Ask.

| Model | Store (check) | Origin | Supported | Named | Leads | Mean s | Mean tokens |
|---|---|---|---|---|---|---|---|
| gpt-6.2-sol | m06 (`p03_branches:mem_addr:122`) | line 1806 | 3/3 | 3/3 | 3/3 | 20.9 | 13898 |
| gpt-6.1-terra | m06 | line 1806 | 3/3 | 3/3 | 3/3 | 22.1 | 13149 |
| gpt-6-luna | m06 | line 1806 | 3/3 | 3/3 | 3/3 | 7.8 | 9389 |
| gpt-6.2-sol | uart_loop-h01 (`t02_binary:m_axis_tdata:86`) | `rtl/uart_tx.v:97` | 3/3 | 3/3 | 3/3 | 15.7 | 18924 |
| gpt-6.1-terra | uart_loop-h01 | `rtl/uart_tx.v:97` | 3/3 | 3/3 | 3/3 | 27.4 | 13190 |
| gpt-6-luna | uart_loop-h01 | `rtl/uart_tx.v:97` | 3/3 | 3/3 | 3/3 | 8.8 | 12577 |
| gpt-6.2-sol | i2c_master-b01 (`t01_write:sda_o:98`) | `rtl/i2c_master.v:524` (combinational) | 3/3 | 3/3 | 3/3 | 16.5 | 18132 |
| gpt-6.1-terra | i2c_master-b01 | `rtl/i2c_master.v:524` | 3/3 | 3/3 | 3/3 | 17.8 | 12710 |
| gpt-6-luna | i2c_master-b01 | `rtl/i2c_master.v:524` | 3/3 | 3/3 | 3/3 | 8.2 | 13317 |
| gpt-6.1-terra | m01 (`p03_branches:trap:172`) | no origin row | 3/3 | – | – | 20.5 | 15783 |
| gpt-6.1-terra | m22 (`p01_alu:mem_instr:103`) | line 585 | 3/3 | 3/3 | 3/3 | 14.6 | 9554 |

On m01 the origin query returns no row for this check; all three answers began "The origin query returned no row for this check." and then reported the trace. On the I2C store the cited event is the clocked write at `rtl/i2c_master.v:836`, and the answers said that the combinational line is not itself validated. Every run's negative control (the first supported claim with its value changed by one bit) was refused with HTTP 422 `VALUE_MISMATCH`. The sample is small: one check per store, three Asks per model and store, on one day. Before the change (same script, older prompt and a question that asked for `trace_value`), the I2C answers named line 524 in 0 of 9 Asks.

Result files, key-free (the script scans them for every 12-character piece of the key before writing, and they contain no `sk-` string): [`docs/evidence/live-model/agent2-final.json`](evidence/live-model/agent2-final.json) (m06, UART, I2C) and [`docs/evidence/live-model/agent2-final-m01-m22.json`](evidence/live-model/agent2-final-m01-m22.json). Each result keeps the answer, the tools called, the claims with their validation, and the `find_origin` output the model received. They were produced on branch `fable/agent2` (commit `9624f48`); the `find_origin` lead format has since gained the condition kind, which these runs do not exercise.

**Confirmation runs** on `fable/round2` (commit `b8c2582`, `--asks 2`, the lead format with condition, combinational and write kinds, before the confidence labels; each store with its known changed line given by `--expect`):

| Model | Store (check) | Expected line | Supported | Leads with the expected line | Mean s | Mean tokens |
|---|---|---|---|---|---|---|
| gpt-6.2-sol | m06 (`p03_branches:mem_addr:122`) | line 1806 | 2/2 | 2/2 | 26.6 | 16194 |
| gpt-6.1-terra | m06 | line 1806 | 2/2 | 2/2 | 12.9 | 13040 |
| gpt-6.2-sol | uart_loop-h01 (`t02_binary:m_axis_tdata:86`) | `rtl/uart_tx.v:97` | 2/2 | 2/2 | 14.1 | 17522 |
| gpt-6.1-terra | uart_loop-h01 | `rtl/uart_tx.v:97` | 2/2 | 2/2 | 12.6 | 13644 |
| gpt-6.2-sol | i2c_master-b01 (`t01_write:sda_o:98`) | `rtl/i2c_master.v:524` | 2/2 | 2/2 | 14.9 | 17266 |
| gpt-6.1-terra | i2c_master-b01 | `rtl/i2c_master.v:524` | 2/2 | 2/2 | 14.0 | 11558 |
| gpt-6.1-terra | i2c_master-c01, a condition change built for this run (`t01_write:sda_o:171`) | `rtl/i2c_master.v:537` | 2/2 | 2/2 | 14.4 | 12766 |

The condition store (`rtl/i2c_master.v:537`, `if (bit_count_reg > 0)` changed to `> 1`) was built from `examples/i2c` with `onboard/build_store.py --bug` into a temporary folder and is not shipped. Both of its answers began with the condition and said that the condition line is not itself validated. Result files, key-free and without an `sk-` string: [`round2-main.json`](evidence/live-model/round2-main.json) and [`round2-condition.json`](evidence/live-model/round2-condition.json). No real-model run has yet exercised the confidence labels.

### The agent on the twelve-design matrix

`scripts/live_model_check.py --models gpt-6.1-terra --expect-file <manifest>` on the 40 changes of the twelve-design matrix, with stores rebuilt by this branch's builder (commit `4046885`), normal (not scripted) mode, one Ask per store about one failing check. 40 Asks, 0 errors, mean 16.1 s and 12.8k tokens per Ask, 742 s in all. The Claim Validator's final verdict was `supported` for 39 of 40 answers. The exception is `serv_sub/b03_cond` (the origin query has no row for its check): its claims were `INVALID_PATH`, `PATH_MATCH` and `INDETERMINATE_VALUE`, and the last one is the final verdict. (On `spimemio/b01_clocked` a first claim was `SCOPE_UNVERIFIED`; the final one was `supported`.)

The first line the answer names is the known changed line for 28 of 40: clocked data 12 of 15, combinational data 8 of 13, condition 8 of 12, the same totals as the query alone. By the confidence the tool gave the model:

| Lead row's confidence | Answers | Right | Hedged in the answer text |
|---|---|---|---|
| `clean` | 27 | 25 | 0 |
| any other rating | 8 | 2 | 8 |
| no origin row | 5 | 1 | – (all 5 begin "The origin query returned no row for this check.") |

So 2 of 40 answers state a wrong line without a hedge: `spimemio/b02_comb` and `serv_sub/b01b_clocked`, both listed above as clean-but-wrong. For the no-row answers, one still names the right line from the trace (`spimemio/b01_clocked`).

Caveats: one model, one Ask and one failing check per change. The lead-row rule and the confidence vocabulary were developed on this same matrix, so this is in-sample. The stimuli and the changes were written by agents. Result file, key-free: [`docs/evidence/live-model/matrix-terra.json`](evidence/live-model/matrix-terra.json) (store paths removed).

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
| `Event.budget`, `Event.diff_inputs`, `Event.changed_guards` | Stores built after round 2 only. `budget`: control hops still traced from the event (0: its conditions were not followed). `diff_inputs`: for a divergent write, how many registers and top-level inputs on its data paths differ from the reference run at its sample. `changed_guards`: if / case / `?:` lines on its D path that took another branch than in the reference run while the signals they read matched (needs the reference run's `pre.il`) |
| `(:CombWrite {id, obs, signal, edge, value, ref_value, delta, bit_mask, inputs, diff_inputs, unknown_inputs, guards, changed_guards})` | Stores built after the two-process change only (none of the shipped PicoRV32 stores). A value of an `always @*` variable, or of a wire driven by a continuous `assign` (round 2), that a divergent event reads at the sample before its clock edge, kept only when it is not the same as in the reference run. `inputs` counts the immediate inputs of the statement (other combinational variables, registers, top-level inputs), `diff_inputs` and `unknown_inputs` how many of them differ or cannot be compared; `guards` are the if / case lines on the taken branch (`pipeline/comb_writes.py`) |
| `(Event)-[:READS_COMB {via_kind}]->(CombWrite)`, `(CombWrite)-[:READS_COMB {via_kind}]->(CombWrite)` | Which kept combinational values a write, or another combinational value, reads (`data` or `control`) |
| `(CombWrite)-[:COMB_AT]->(Line)` | The combinational statement that executed. A separate type from `AT`, so queries over `AT` give the same results as before |
| `(:WaveSample {test, edge, ...})` | Watched registers and outputs of failing tests at each edge that has a complete following clock interval; the final clock boundary has no sample |
| `(:CaseMeta)` | Case metadata: tests, outputs, watched signals and counts; the MCP snapshot keeps only the public fields |
| `(:Bug)`, `(:Verdict)`, `(:Run)`, `(:Revision)` | Workflow records in the workspace store, with the claim receipt on the verdict |
