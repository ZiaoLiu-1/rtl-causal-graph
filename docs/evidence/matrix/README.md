# Twelve-design re-measure: text results

These files are the text results of a re-measure of the origin queries on twelve open-source designs. The
designs were onboarded, the single-line changes planted and the stores built by agents following
`skills/onboard-design/SKILL.md`; the scoring was done by a separate agent that did not write the code under test.
No third-party RTL and no store is copied here.

| File | What it holds |
|---|---|
| `table.txt` | One line per planted change: design/change, kind (`clk`, `comb`, `cond`), failing checks `N`, then for each query the number of failing checks whose rows name the changed line (`old` = the stored result of the earlier query, `oc` = `origin_for_check`, `comb` = `origin_with_comb`, with `ex` exact single-line answers and `z` checks with no row). A leading `*` marks a hand-edited variant. |
| `scores.json` | The scorer's full output: per change, per query, the counts above and the raw rows for every failing check. |
| `lead_policy.json` | Output of `python3 scripts/lead_row_matrix.py` on the same stores: which `origin_with_comb` row should lead `find_origin`'s answer, and how the confidence label of that row compares with the known changed line. Measured on stores rebuilt with the current builder (12 designs, 40 changes, 1,594 failing checks): a lead row rated `clean` names the changed line on 968 checks and another line on 70; rows with any other rating: right 102, wrong 329; no row: 125. The lead-row rule was chosen on this same matrix, so these figures are in-sample. |

## Scoring

- A failing check is a **hit** for a query when the expected `file:line` (the planted change) is among that check's
  returned `source` values.
- **Headline set:** changes that make at least one check fail, excluding the two hand-edited variants
  (`spi_master`, the async reset turned into a sync reset; `common_cells_counter_syncrst`, the reset made
  synchronous in the register macro). That leaves 40 changes on 12 designs.
- A change counts as **found** when it is a hit on at least half of its failing checks.
- Check-weighted totals are dominated by one change, `i2c_slave/b01_clocked`, with 740 failing checks, so they are
  also given without it.

| | `origin_with_comb` | earlier query |
|---|---|---|
| Changes found (hit on at least half the failing checks) | 28 of 40 | 10 of 40 |
| Clocked data changes | 12 of 15 | 9 of 15 |
| Combinational data changes | 8 of 13 | 1 of 13 |
| Condition changes | 8 of 12 | 0 of 12 |
| Failing checks hit | 1070 of 1594 | 831 of 1594 |
| Failing checks hit, without `i2c_slave/b01_clocked` | 330 of 854 | 94 of 854 |

The earlier query's numbers are its stored results (`old` in `table.txt`, `old_origin` in `scores.json`).

## Designs

| Design | Repository | Commit | Licence | Changed before building |
|---|---|---|---|---|
| arbiter | https://github.com/alexforencich/verilog-axis | `48ff7a7e2ef782cf778d47910cf85835c64b1bce` | MIT | no |
| axis_register | https://github.com/alexforencich/verilog-axis | `48ff7a7e2ef782cf778d47910cf85835c64b1bce` | MIT | no |
| axis_fifo | https://github.com/alexforencich/verilog-axis | `48ff7a7e2ef782cf778d47910cf85835c64b1bce` | MIT | no |
| axis_async_fifo | https://github.com/alexforencich/verilog-axis | `48ff7a7e2ef782cf778d47910cf85835c64b1bce` | MIT | no (second clock driven as a stimulus column) |
| i2c_slave | https://github.com/alexforencich/verilog-i2c | `a65be4045e898a52e791c6ee71f8f79a7cd2e129` | MIT | no |
| simpleuart | https://github.com/YosysHQ/picorv32 | `ef203c2b0a3fb793280f5114941416c425c5b461` | ISC | no |
| spimemio | https://github.com/YosysHQ/picorv32 | `ef203c2b0a3fb793280f5114941416c425c5b461` | ISC | no |
| siphash_core | https://github.com/secworks/siphash | `5e83b2914a53c53b5bf82b2e637a17f1669a4075` | BSD-2-Clause | no |
| siphash_full | https://github.com/secworks/siphash | `5e83b2914a53c53b5bf82b2e637a17f1669a4075` | BSD-2-Clause | no |
| spi_master_orig | https://github.com/nandland/spi-master | `1ab581969f8ea2f794072a144b55cd74e5a54f34` | MIT | no |
| common_cells_counter | https://github.com/pulp-platform/common_cells | `e73baaec2ca665cd80c3c384e9258e35242b829c` | Solderpad Hardware License v0.51 | the include file `registers.svh` was inlined, because the builder then had no include-directory option |
| serv_sub | https://github.com/olofk/serv | `f200eb2ed7b69ac1c6b8eddd47654522aeee5ce8` | ISC | no (a sub-hierarchy, `serv_alu` and `serv_bufreg`, with a wrapper written for the test) |

Stimuli were written by hand (for `serv_sub`, generated from known operands by a small script). Two further attempts
are not in the table: the full `serv` core (the build timed out at 30 minutes with the long stimuli) and
`common_cells` FIFO and LZC (Yosys 0.33 could not read the SystemVerilog package).
