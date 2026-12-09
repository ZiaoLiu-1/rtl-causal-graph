# onboard: build a store for your own Verilog design

Scripts that turn a Verilog design, hand-written stimulus files and a changed copy of the design (one planted
line, or your own changed files) into a Relate store (`.rl`) built by the unchanged `pipeline/build_graph.py`.
The worked example is `examples/uart/`.

Requirements: `python3` with `relate-db` (`pip install -r requirements.txt`), Icarus Verilog (`iverilog`, `vvp`)
and Yosys on `PATH`. The repo Docker image has all of them. Python standard library only otherwise.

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
| `origin_with_comb.cypher` | `obs` | the same origin write, or, when it reads an `always @*` value that differs from the reference run while every input of that statement matches it, that combinational statement (`kind: comb`; `written_at` is the write's line) |
| `origin_with_comb_guards.cypher` | `obs` | as `origin_with_comb`, plus `guards`: the if / case lines on the branch to the combinational statement, or the write's condition lines |

`origin_with_comb` reads `CombWrite` nodes, which the builder adds for the values of `always @*` variables read
by divergent writes (`pipeline/comb_writes.py`); only values that are not the same as in the reference run are
kept. On a store without them it returns the rows of `origin_for_check`, with `kind: write`.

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
| `watch`, `watch_short` | no | registers sampled into `WaveSample` nodes; flattened names look like `inst.sub.reg` |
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

Flattened register names are hierarchical (`uart_inst.uart_tx_inst.data_reg`). Attributing their writes to source
lines relies on the leaf-name lookup in `pipeline/rtlmap.py` `find_assign`; single-module designs do not.

## Limits

- Tried on the three `alexforencich/verilog-uart` modules (single module, and three modules in a wrapper).
  Not tried: multiple clocks, `include` files, generate blocks, memories, inout ports (rejected).
- `systemverilog`: only `logic`, `always_ff` and `always_comb` have been tried.
- Stimuli are written by hand. A planted change must reach a checked output during a stimulus to be detected.
- Writes from a concatenated left-hand side (`{data_reg, txd_reg} <= ...`) carry no Yosys `src` and are
  attributed to the register's declaration line.
- With hierarchy, the same leaf register name in two modules is matched by name only inside the line range the
  builder already selected; the lookup does not check which module a line belongs to.
- Events are register writes. If the changed line is in a combinational block that computes `*_next`,
  `origin_for_check` names the clocked `reg <= next` write one step downstream and not the changed line; an
  agent onboarding `examples/i2c` found this. `origin_with_comb` names the changed combinational statement there
  (line 524, alone, for both failing checks; `examples/i2c/README.md`). It needs a store built with the current
  builder, and only `always @*` variables are looked at: a changed continuous `assign` is not named.
- `campaign.py` mutation operators are regular expressions tuned to the uart sources' coding style, plus one for
  blocking writes of `1'b0` / `1'b1` (added for `examples/i2c/campaign`); another design may yield few or no
  candidates.
