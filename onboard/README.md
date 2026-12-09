# onboard: build a store for your own Verilog design

Scripts that turn a Verilog design, hand-written stimulus files and a changed copy of the design (one planted
line, or your own changed files) into a Relate store (`.rl`) built by the unchanged `pipeline/build_graph.py`.
The worked example is `examples/uart/`.

Requirements: `python3` with `relate-db` (`pip install -r requirements.txt`), Icarus Verilog (`iverilog`, `vvp`)
and Yosys on `PATH`. The repo Docker image has all of them. Python standard library only otherwise.

Tool versions: a build prints one line `tools: <yosys -V>; <iverilog -V first line>` before anything else, so a bug
report can include it. The stores shipped in the repo were built with Yosys 0.33 (git sha1 2584903a060) and Icarus Verilog 12.0, the
versions Ubuntu 24.04 installs and so what the Docker image gets (the image does not pin exact versions). The tests
were also run with Yosys 0.71 on macOS: one secondary row differs (the declaration line `rtl/uart_tx.v:69` is missing
from `lines_in_every_failing_check` on the rebuilt uart_loop store) and every origin answer is the same. The rebuild
tests accept that.

## Commands

```sh
# build the two example stores (about 2 s and 6 s)
python3 onboard/build_store.py examples/uart/uart_tx.json   --out examples/uart/stores/uart_tx-u01.rl
python3 onboard/build_store.py examples/uart/uart_loop.json --out examples/uart/stores/uart_loop-h01.rl

# lines with a divergent write in every failing check
python3 onboard/query.py examples/uart/stores/uart_tx-u01.rl onboard/queries/lines_in_every_failing_check.cypher

# divergence origin for one failing check, or for each failing check in turn
python3 onboard/query.py examples/uart/stores/uart_tx-u01.rl onboard/queries/origin_for_check.cypher --param obs=t02_binary:txd:73
python3 onboard/query.py examples/uart/stores/uart_loop-h01.rl onboard/queries/origin_for_check.cypher --each-failing obs

# the same origin, down to the combinational (always @*) statement where the divergence starts
python3 onboard/query.py examples/i2c/stores/i2c_master-b01.rl onboard/queries/origin_with_comb.cypher --each-failing obs

# open a store in the existing viewer
node bin/rtl-graph.mjs open examples/uart/stores/uart_tx-u01.rl

# seeded single-line mutation campaigns (examples/uart/campaign/RESULTS.md, examples/i2c/campaign/RESULTS.md)
python3 onboard/campaign.py examples/uart/uart_loop.json --seed 20261209 --n 40 --out examples/uart/campaign
python3 onboard/campaign.py examples/i2c/i2c_master.json --seed 20261209 --n 40 --out examples/i2c/campaign
```

Other `build_store.py` options: `--bug FILE` (another planted-bug file), `--dut-dir DIR` (your own changed copies
of the sources, same file names, instead of a planted bug), `--case ID`, `--work DIR` (keep the intermediate
golden and case folders that `pipeline/build_graph.py` reads).

## Queries

| file | parameter | returns |
|---|---|---|
| `lines_in_every_failing_check.cypher` | none | lines with a divergent write in every failing check |
| `origin_for_check.cypher` | `obs` | the nearest divergent write on the cause path whose recorded inputs all match the reference run |
| `origin_with_guards.cypher` | `obs` | the same rows, plus the condition lines (`guards`) of the origin's control edges |
| `origin_with_comb.cypher` | `obs` | the best answer: the origin write (as above, and also a divergent write with no recorded cause when its conditions were traced, preferring writes whose data inputs match the reference run), then inside it the combinational statement (`kind: comb`) or the changed condition (`kind: condition`) where the divergence starts, else the write (`kind: write`); `written_at` is the write's line |
| `origin_with_comb_guards.cypher` | `obs` | as `origin_with_comb`, plus `guards`: the if / case lines on the branch to the combinational statement, or the write's condition lines |

The origin queries also return `n`, the origin write's `Event.n`.

`origin_with_comb` reads what the builder adds (`pipeline/comb_writes.py`), compared with the reference run at the
sample before each divergent write's clock edge:
- `CombWrite` nodes: values of `always @*` variables and of wires driven by continuous `assign`s (also in flattened
  submodules) that a divergent write reads; kept when not the same as in the reference run, with how many of the
  statement's inputs differ;
- `changed_guards` on events and `CombWrite`s: if / case / `?:` lines that took another branch than in the
  reference run while every signal they read matched it (needs the reference run's `pre.il`, which
  `build_store.py` writes);
- `Event.diff_inputs` and `Event.budget`: differing registers and inputs on a write's data paths, and the control
  hops still traced from it.
On a store built before these were added it returns the rows of `origin_for_check`, with `kind: write`.

`origin_with_comb` and `origin_with_comb_guards` also return `diff_inputs` (the origin write's differing data
inputs), `lines_named` (distinct lines in the answer) and `confidence`, the first that applies of:

| confidence | meaning |
|---|---|
| `unrated` | the store has no `Event.budget` (built before these properties, such as the shipped PicoRV32 stores): no signal |
| `inputs_differ` | even the best candidate write already reads differing registers or inputs: the change is upstream of what the graph recorded, the named line is downstream of it |
| `partial` | the cause tree has events without a reference value or with unknown bits (memory words, X), the origin has uncertainty, or `CaseMeta.folded_constants` is not empty |
| `comb_unresolved` | the origin write reads a divergent `CombWrite`, but none whose inputs all match: the difference is in combinational logic the query did not narrow down |
| `tied` | more than one line qualifies |
| `clean` | one line, its write's data inputs all match the reference run, none of the above |

Measured on the 40 headline bugs of the 12-design matrix (stores rebuilt with this builder, earliest-to-latest
failing checks; the lead-row rule was chosen on this same matrix, so the figure is in-sample): `clean` names the
changed line on 968 of 1,038 checks; 102 correct answers carry another label
(mostly `inputs_differ` on the common_cells counter). Wrong `clean` answers remain where nothing in the store
shows the problem: a statement attributed to a neighbouring line (spimemio b02, serv_sub b01b) and part of
spimemio b03b.

`query.py` opens the store read-only, drops `//` comment lines from the `.cypher` file, and prints one JSON object
per row. `bin/rtl-graph.mjs` has no command that runs a Cypher file, hence this script.

## Design config

Paths are relative to the config file.

| key | required | meaning |
|---|---|---|
| `name` | yes | short name; used in the case name and campaign file names |
| `description` | no | shown as the design in the store's `CaseMeta` |
| `sources` | yes | Verilog files, in the order they are joined |
| `top`, `clock` | yes | top module and its clock input (single clock, rising edge) |
| `reset` | no | checked to be an input; the stimulus drives it like any other input |
| `outputs` | yes | top-level outputs compared with the golden run at every clock edge |
| `stimuli` | yes | stimulus files; each file stem is a test id |
| `bug` | no | default planted-bug file |
| `mutate` | no | sources `campaign.py` may change (default: all) |
| `flatten` | no | `"auto"` (default: flatten when the top has submodules), `true`, `false` |
| `systemverilog` | no | `true` reads with `read_verilog -sv` and `iverilog -g2012` |
| `watch`, `watch_short` | no | registers sampled into `WaveSample` nodes; flattened names look like `inst.sub.reg` and are stored and shown as `inst_sub_reg` unless `watch_short` renames them |
| `include_dirs` | no | folders (relative to the config) searched for `` `include `` files, nested includes too; passed to iverilog and Yosys as `-I` |
| `graph` | no | overrides for builder settings: `valid_when`, `defines`, `case_defines`, `cap`, `compress`, `validate_unknowns`, `validation_extra`, `max_truncated_fraction` |

Planted-bug file: `{"id": "u01", "file": "rtl/uart_tx.v", "line": 97, "before": "...", "after": "...", "op": "MASK"}`.
`file` is spelled as in `sources`, `line` is 1-based in that file, `after` replaces the whole statement (indentation
kept), `before` (optional) must match the current line. `id` defaults to the file stem, `op` to `EDIT`.

Stimulus file: a line `inputs: <every top input except the clock>`, then rows `<cycles> <hex value per input>`.
Each row's values are applied on a falling clock edge and held for `<cycles>` cycles; `#` starts a comment.
The generated testbench is open loop: the golden and the changed design get the same input values.

## What the build does

1. Joins the sources into one `project.v` (the builder reads one file). One source is copied unchanged; several
   are each preceded by a `// ==== file: <name> ====` line. The store's `Line.no` numbers lines of `project.v`;
   `<store>.files.json` next to the store maps them back to the source files, and `query.py` adds `source`
   (`file:line`) and `guards_source` columns from it.
2. Per stimulus and per side (golden, changed): Icarus runs a generated testbench `tb` (instance `dut`) and dumps
   the pins; Yosys reads `project.v`, `hierarchy -top`, and with submodules drops `src` attributes on instance
   cells and runs `flatten`; then `write_rtlil pre.il; proc -noopt; opt_clean; write_json word.json` and replays
   the recorded pins with `sim` into `full.vcd`. Flattened process temporaries in `pre.il` are renamed back to the
   unflattened form.
3. `pipeline/build_graph.py` compares the changed run with the golden run and writes the store.
4. The build prints a `warning:` line (also on stderr) for what the trace cannot follow: sequential cell types it
   does not trace (count and source lines), slices stopped at the step cap, memory-word writes without a
   reference value, a planted line with no event, and failing checks with no cause edge. In the last case
   `build_store.py` exits with an error after writing the store. A planted line that Ochiai did not rank is
   printed as `not in the ranked list`. The same lines are stored in `CaseMeta.warnings`; named nets that Yosys
   folded into constants differing from the reference run are in `CaseMeta.folded_constants`; each failing
   `Obs` has `weak_causes` (cause events without a reference value or with unknown bits) and `capped` (the
   slice hit the step cap).

Flattened register names are hierarchical (`uart_inst.uart_tx_inst.data_reg`). Attributing their writes to source
lines relies on the leaf-name lookup in `pipeline/rtlmap.py` `find_assign`; single-module designs do not.

## Limits

- Tried on the uart and i2c examples, and on a matrix of 12 designs onboarded by two independent agents
  (verilog-axis FIFOs, register and arbiter, simpleuart, spimemio, nandland SPI master, siphash, common_cells
  counter, i2c slave, SERV). `inout` ports are rejected.
- One clock, rising edge. Flops with an asynchronous reset or load (`always @(posedge clk or negedge rst)`,
  Yosys `$adff` / `$aldff`) are traced: the reset is a control cause of every write, and a reset seen at the
  sample before an edge or before the next edge gives the reset value. A reset pulse between two samples is not
  seen. Other sequential cells (`$dffsr`, `$sdff`, latches `$dlatch`, ...) are not traced; the build warns.
- Memories (`reg [..] mem [..]`): memory-word writes have no reference value (`delta: no_ref`), so origin queries
  stop before them; the build warns. Giving them a reference value would change the cause deltas that the
  PicoRV32 answers rest on (its register file is a memory), so it was not done.
- `systemverilog`: `logic`, `always_ff`, `always_comb` and macros from included headers have been tried.
  Packages with functions are rejected by Yosys 0.33 (`syntax error`); the build says so.
- Stimuli are written by hand. A planted change must reach a checked output during a stimulus to be detected.
- Writes from a concatenated left-hand side (`{data_reg, txd_reg} <= ...`) carry no Yosys `src` and are
  attributed to the register's declaration line.
- With hierarchy, the same leaf register name in two modules is matched by name only inside the line range the
  builder already selected; the lookup does not check which module a line belongs to.
- Events are register writes. If the changed line is in a combinational block that computes `*_next`,
  `origin_for_check` names the clocked `reg <= next` write one step downstream and not the changed line; an
  agent onboarding `examples/i2c` found this. `origin_with_comb` names the changed statement there (line 524,
  alone, for both failing checks; `examples/i2c/README.md`). It needs a store built with the current builder.
- A changed condition is named only when the reference run's switch at the same source position took another
  branch at the same sample while every signal it read matched; a changed line that shifts other lines (a
  `--dut-dir` with added lines) defeats the position match.
- A change that Yosys folds to a constant (an `assign` of parameters only) leaves no event; the origin is the
  first write that reads the constant.
- Loop compression in the slicer can leave the first divergent write off the recorded cause path; then
  `origin_with_comb` returns nothing or a later write (siphash in the matrix).
- `campaign.py` mutation operators are regular expressions tuned to the uart sources' coding style, plus one for
  blocking writes of `1'b0` / `1'b1` (added for `examples/i2c/campaign`); another design may yield few or no
  candidates.
