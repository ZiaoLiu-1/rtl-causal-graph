# Onboard a Verilog design: the UART example and your own

[Back to README](../README.md) · Agent version of this page: [skills/onboard-design/SKILL.md](../skills/onboard-design/SKILL.md) · Reference for the scripts: [onboard/README.md](../onboard/README.md)

The scripts in `onboard/` build a Relate store (`.rl`) for a Verilog design that is not PicoRV32. You give them the sources, hand-written stimulus files and a changed copy of the design (one planted line, or your own changed files). They compare the changed run with the golden run clock edge by clock edge and write the store with the unchanged `pipeline/build_graph.py`. The second design is [alexforencich/verilog-uart](https://github.com/alexforencich/verilog-uart) at commit `1b867e5` (MIT): `uart_tx.v`, `uart_rx.v` and `uart.v` unmodified in `examples/uart/rtl/`, plus a loopback wrapper we wrote, `examples/uart/harness/uart_loop.v`.

You need `python3` with `relate-db` (`pip install -r requirements.txt`), Icarus Verilog (`iverilog`, `vvp`) and Yosys on `PATH`, and Node 20+ for the viewer. The repo Docker image has all of them. Commands are run from the repository root. Times are wall time on a 2-vCPU machine.

## Part 1: reproduce the UART example

Build the single-module store (`uart_tx`, planted change at `rtl/uart_tx.v:97`) and the three-module store (`uart_loop`, flattened). The shipped copies are in `examples/uart/stores/`; these commands write to a scratch path so they leave them alone.

```sh
python3 onboard/build_store.py examples/uart/uart_tx.json --out /tmp/uart_tx-u01.rl
python3 onboard/build_store.py examples/uart/uart_loop.json --out /tmp/uart_loop-h01.rl
```

Expected output of the first (about 1.5 s; the per-test `0s` timings can vary):

```
golden: 3 tests, 1 module(s), flatten=False
  t01_ascii: 26 observations (0 failing), 0s
  t02_binary: 25 observations (1 failing), 0s
  t03_mixed: 19 observations (1 failing), 0s
u01: 70 observations (2 failing), 37 + 984 TOUCHES, 81 events, 111 CAUSED_BY, 558 wave samples; slicing 1s, store 0s, 974,848 bytes
top lines by Ochiai: L97 0.302, L69 0.302, L95 0.302, L65 0.232, L103 0.206
planted change L97: rank 1-3 of 20
planted change: rtl/uart_tx.v:97 (store line 97)
wrote /tmp/uart_tx-u01.rl and /tmp/uart_tx-u01.files.json
```

Expected output of the second (about 4.5 s):

```
golden: 4 tests, 4 module(s), flatten=True
  t01_ascii: 41 observations (0 failing), 0s
  t02_binary: 51 observations (4 failing), 0s
  t03_overrun: 51 observations (4 failing), 1s
  t04_slow: 39 observations (0 failing), 0s
h01: 182 observations (8 failing), 257 + 3315 TOUCHES, 442 events, 574 CAUSED_BY, 680 wave samples; slicing 2s, store 0s, 2,523,136 bytes
top lines by Ochiai: L192 0.447, L236 0.447, L240 0.447, L70 0.417, L98 0.417
planted change L98: rank 4-6 of 47
planted change: rtl/uart_tx.v:97 (store line 98)
wrote /tmp/uart_loop-h01.rl and /tmp/uart_loop-h01.files.json
```

The planted change is `data_reg <= {1'b1, s_axis_tdata};` becoming `data_reg <= {1'b1, s_axis_tdata & 8'h7f};`. It clears bit 7 of every transmitted byte. Store line 98 is `rtl/uart_tx.v:97` because the sources are joined into one file with one marker line before each. The rebuilt store files are not byte-identical to the shipped ones; the query rows below are the same.

Now the queries. They run on the shipped stores, which gives the same rows as the rebuilt ones (`tests/test_onboard_uart.py` checks both).

Lines with a divergent write in every failing check:

```sh
python3 onboard/query.py examples/uart/stores/uart_loop-h01.rl onboard/queries/lines_in_every_failing_check.cypher
```
```
# 2 rows
{"line": 70, "statement": "reg [DATA_WIDTH:0] data_reg = 0;", "checks": 8, "failing": 8, "source": "rtl/uart_tx.v:69"}
{"line": 98, "statement": "data_reg <= {1'b1, s_axis_tdata & 8'h7f};", "checks": 8, "failing": 8, "source": "rtl/uart_tx.v:97"}
```

Divergence origin for one failing check:

```sh
python3 onboard/query.py examples/uart/stores/uart_loop-h01.rl onboard/queries/origin_for_check.cypher --param obs=t02_binary:txd:73
```
```
# 1 rows
{"signal": "uart_inst.uart_tx_inst.data_reg", "edge": 9, "line": 98, "value": "0x125", "golden": "0x1a5", "inputs": 2, "hops": 9, "source": "rtl/uart_tx.v:97"}
```

The origin plus the condition lines that guard it:

```sh
python3 onboard/query.py examples/uart/stores/uart_loop-h01.rl onboard/queries/origin_with_guards.cypher --param obs=t02_binary:txd:73
```
```
# 1 rows
{"signal": "uart_inst.uart_tx_inst.data_reg", "edge": 9, "line": 98, "guards": [90, 87], "hops": 9, "source": "rtl/uart_tx.v:97", "guards_source": ["rtl/uart_tx.v:89", "rtl/uart_tx.v:86"]}
```

`--each-failing obs` runs a query once for each of the 8 failing checks (the output starts with `# 8 failing checks`). In this store every check returns the planted line `rtl/uart_tx.v:97` as its origin, with `hops` 9 for `txd` checks and 12 for `m_axis_tdata` checks.

Open the store in the viewer (Debug view; the server stays up until you stop it):

```sh
env -u OPENAI_API_KEY node bin/rtl-graph.mjs open examples/uart/stores/uart_loop-h01.rl --port 8621 --scripted --no-browser
```

Then open <http://127.0.0.1:8621/?app=1&case=uart_loop-h01&view=debug>. `--scripted` makes Ask run a fixed tool sequence, so no model key is needed. Stop the server with Ctrl+C. The CLI does not pass SIGTERM on to its Python child, so to stop it from another shell kill both: `pkill -f -- "--port 8621"` and `pkill -f agent/server.py`. Confirm that nothing listens: `python3 -c "import socket;s=socket.socket();print('closed' if s.connect_ex(('127.0.0.1',8621)) else 'STILL LISTENING')"`. The viewer leaves a working copy of the store in the system temp folder (`rtl-graph-store-*`).

![The viewer's Debug view on the uart_loop store: the failing check txd at edge 73, the waveform, and the planted line 98 highlighted in the source pane](media/uart-loop-debug.png)

## Part 2: bring your own design

### What you need

- The Verilog sources of one design with a single clock (rising edge), and the name of its top module.
- A way to drive every top-level input except the clock, written by hand as stimulus files. They have to include at least one scenario that the change affects and at least one that it does not.
- A changed copy of the design that differs from the golden sources: one planted line (`--bug`), or your own changed files (`--dut-dir`). The golden sources are the reference. There is no other oracle.
- The tools listed at the top.

### The design config

A JSON file; paths are relative to it. This is `examples/uart/uart_tx.json`:

```json
{
  "name": "uart_tx",
  "description": "uart_tx from alexforencich/verilog-uart @1b867e5 (MIT), single module",
  "sources": ["rtl/uart_tx.v"],
  "top": "uart_tx",
  "clock": "clk",
  "reset": "rst",
  "outputs": ["s_axis_tready", "txd", "busy"],
  "stimuli": ["stim/uart_tx/t01_ascii.stim", "stim/uart_tx/t02_binary.stim", "stim/uart_tx/t03_mixed.stim"],
  "bug": "bugs/u01.json",
  "watch": ["bit_cnt", "data_reg", "prescale_reg"],
  "watch_short": {"bit_cnt": "bits", "data_reg": "data", "prescale_reg": "presc"}
}
```

Required keys: `name`, `sources`, `top`, `clock`, `outputs`, `stimuli`. Every top-level output you list is compared with the golden run at every clock edge; each mismatch is a failing check. Optional keys (`reset`, `bug`, `mutate`, `flatten`, `systemverilog`, `watch`, `graph`) are in the table in [onboard/README.md](../onboard/README.md#design-config). With submodules the build flattens by default, and `watch` names then look like `uart_inst.uart_tx_inst.data_reg`; `examples/uart/uart_loop.json` shows this.

### The stimulus file

One file per test; the file stem is the test id. First line: `inputs:` and every top-level input except the clock, in the order the columns follow. Then one row per step: a cycle count and one hex value per input. Values are applied on a falling clock edge and held for that many cycles. `#` starts a comment. From `examples/uart/stim/uart_loop/t02_binary.stim`:

```
# 0xA5, 0xFF, 0x00
inputs: rst s_axis_tdata s_axis_tvalid m_axis_tready prescale
4   1 00 0 1 1
4   0 00 0 1 1
1   0 a5 1 1 1
95  0 00 0 1 1
1   0 ff 1 1 1
95  0 00 0 1 1
1   0 00 1 1 1
140 0 00 0 1 1
```

The generated testbench is open loop: the golden and the changed design receive the same input values. These files are written by hand. Nothing generates them. The number of values in a row must match the `inputs:` line; otherwise the build stops with an error that names the file and line (`expected <cycles> and 4 values, got 4 fields`; `value 'zz' for prescale is not hex`).

Because the testbench is open loop, an input that models a reactive bus or handshake (an I2C `sda_i`, an acknowledge) must be held at its idle level or follow a fixed pattern, and the design must not wait forever on it. `valid` inputs must be held for several cycles; the stimulus cannot wait for `ready`. `examples/i2c/stim/t01_write.stim` holds `sda_i` at 1 for the whole run, and the design still reaches the data write.

### The changed design

`--bug FILE` takes a JSON file (or the config's `bug` key):

```json
{"id": "u01", "file": "rtl/uart_tx.v", "line": 97, "op": "MASK", "before": "data_reg <= {1'b1, s_axis_tdata};", "after": "data_reg <= {1'b1, s_axis_tdata & 8'h7f};"}
```

`file` is spelled as in `sources`, `line` is 1-based in that file, `after` replaces the whole statement with the indentation kept, and `before` (optional) must match the current line or the build stops. `--dut-dir DIR` takes a folder with changed copies of the sources instead, one file per source under the same file name without its directory.

### Build

```sh
python3 onboard/build_store.py examples/uart/uart_tx.json --out my-store.rl
```

Use `--bug` or `--dut-dir` to name another change, `--case ID` to name the case, `--work DIR` to keep the intermediate folders. Check the output before you query:

- Each test line prints `N observations (F failing)`. At least one test must show `F > 0` (the change reaches an output). A test that should not be affected, such as `t01_ascii` above, shows `0 failing`.
- If the total is `0 failing`, the build still succeeds and the store has no events and no `CAUSED_BY` edges. No stimulus makes the change reach a checked output. Example: changing `frame_error_reg <= 1;` to `<= 0;` at `rtl/uart_rx.v:127` in `uart_loop` gives `176 observations (0 failing)`, `0 events`. Change the stimulus or the change; do not read queries on that store.
- Build with your own changed files: the same command with `--dut-dir DIR`. For `uart_tx`, a folder holding only a changed `uart_tx.v` gives the same 70 observations and 2 failing checks as the planted bug.

### Sanity gate before you plant anything

Build once with unchanged copies of the sources. This checks that the tools read the design, the stimuli run, and the golden run agrees with itself. For `uart_tx`, put an unmodified `rtl/uart_tx.v` in a folder `same/` and run:

```sh
python3 onboard/build_store.py examples/uart/uart_tx.json --dut-dir same --out /tmp/same.rl
```
```
golden: 3 tests, 1 module(s), flatten=False
  t01_ascii: 26 observations (0 failing), 0s
  t02_binary: 24 observations (0 failing), 0s
  t03_mixed: 18 observations (0 failing), 0s
dut: 68 observations (0 failing), 0 + 988 TOUCHES, 0 events, 0 CAUSED_BY, 0 wave samples; slicing 0s, store 0s, 163,840 bytes
```

Every test must show `0 failing`. Anything else means the setup is wrong; do not go on to plant a change. This build prints `0 wave samples` by design: the `watch` registers are sampled only for failing checks, so they appear in the build with a bug (558 for `uart_tx` above) and not when nothing fails.

### The queries

All are in `onboard/queries/` and are run with `onboard/query.py STORE QUERY.cypher`. `query.py` opens the store read-only and prints one JSON object per row, with `source` as `file:line` in your original files. `line` is the line of the joined `project.v` that the store and viewer use. Parameters come from `--param NAME=VALUE`; `--each-failing NAME` binds each failing check's `Obs.id` in turn. Failing check ids are `<test>:<output>:<edge>`.

| Query | Needs | Row meaning |
|---|---|---|
| `lines_in_every_failing_check.cypher` | nothing | A source line that has a divergent write (value differs from golden) in every failing check. `checks` equals `failing`. Often the planted line, plus the declaration line of the register it writes. Zero rows is normal when the change is a condition. |
| `origin_for_check.cypher` | `--param obs=ID` or `--each-failing obs` | The nearest divergent write on the recorded cause path from the failing pin whose recorded inputs all equal the golden run's. `signal`, `edge`, `value` against `golden`, `inputs` (how many recorded inputs the write has), `hops` from the pin. That write is the first place the changed design computes something different from the same inputs. |
| `origin_with_guards.cypher` | same | The origin rows plus `guards`: the lines of the conditions (if/case) that the origin's control edges came from. Use it when the origin is empty or elsewhere, because a changed condition shows up here and not in the write. |
| `origin_with_comb.cypher` | same | The best answer. The origin write as in `origin_for_check`, also when it has no recorded input (it reads only constants or top-level inputs) and its conditions were traced, preferring writes whose data inputs match the golden run at their sample. Inside it: a value of an `always @*` variable or `assign` wire (a `CombWrite`) that differs from the golden run while every input of its statement matches (`kind: comb`), or an if / case / `?:` that took another branch than in the golden run while its inputs matched (`kind: condition`); otherwise the write (`kind: write`). `written_at` is the write's line, `n` its event number. |
| `origin_with_comb_guards.cypher` | same | As `origin_with_comb`, plus `guards`: for a combinational statement, the if/case lines of the branches taken to reach it; for a write, its condition lines. |

Reading the rows:

- One origin row on the planted line is the result you want. Look at its `value` and `golden`: for `0x125` against `0x1a5`, bit 7 of the 9-bit register differs.
- A row naming another line is a lead, not proof. Open it and the lines in `guards`.
- No origin row for a check: the divergent write has no recorded input (it reads only constants or top-level inputs), or the effect is under another branch. Run `origin_with_guards.cypher` on the same check and read the lines in `lines_in_every_failing_check.cypher`.
- Everything else, including the Ochiai list at the end of the build, is a hint.

`origin_with_comb` and `origin_with_comb_guards` also return `confidence` (with `diff_inputs` and `lines_named`); the build records its warnings in `CaseMeta.warnings`. The labels, as in [onboard/README.md](../onboard/README.md#queries):

| `confidence` | What it means | What to do |
|---|---|---|
| `clean` | One line, and the write's data inputs all match the reference run. | Report the line as the origin. On the twelve-design re-measure, with stores built by this branch's builder, a `clean` answer named the changed line on 968 of 1,038 checks (93.3%, in-sample: the lead-row rule was chosen on the same matrix; [EVIDENCE](EVIDENCE.md#twelve-design-re-measure)); it can still be wrong, so open the line. |
| `tied` | Several lines qualify (`lines_named` says how many). | Report all of them; do not pick one. |
| `inputs_differ` | Even the best candidate write reads values that already differ from the reference run: the change is upstream of what the graph recorded (loop compression, memories). | Do not call the line the origin. It is the earliest recorded divergent write, a place to start reading; look upstream of it. |
| `partial` | The cause tree has events without a reference value or with unknown bits (memory words, X), the origin has unknown values, or the build folded a constant that differs (`CaseMeta.folded_constants`). | Report the line with the gap; it may be downstream of the change. Read the build warnings. |
| `comb_unresolved` | The write reads combinational logic that differs, but no combinational statement whose inputs all match. | Report the write and say the change is inside the combinational logic it reads; open that logic. |
| `unrated` | The store was built before these ratings (for example the shipped PicoRV32 stores). | Read the rows as before; there is no rating. |

### Open the store in the viewer

```sh
env -u OPENAI_API_KEY node bin/rtl-graph.mjs open my-store.rl --port 8621 --scripted --no-browser
```

Then `http://127.0.0.1:8621/?app=1&case=<store name without .rl>&view=debug`. Without `--no-browser` it opens a tab. The viewer shows the joined `project.v`, so its line numbers are store lines. The sidecar `my-store.files.json` is what maps them to your files in `query.py`.

## Part 3: limits and what was not tried

From [onboard/README.md](../onboard/README.md#limits) and [examples/uart/campaign/RESULTS.md](../examples/uart/campaign/RESULTS.md):

- Tried on the `verilog-uart` modules, the `verilog-i2c` master and a matrix of 12 designs onboarded by two independent agents (verilog-axis FIFOs, register and arbiter, simpleuart, spimemio, nandland SPI master, siphash, common_cells counter, i2c slave, SERV). Not tried: multiple real clocks. `inout` ports are rejected (`error: ... inout ports are not handled: ['b']`).
- Tool versions: the shipped stores were built with Yosys 0.33 and Icarus Verilog 12.0 (Ubuntu 24.04 packages, as in the Docker image, which does not pin exact versions). The tests also ran with Yosys 0.71 on macOS, where one secondary row differs (the declaration line `rtl/uart_tx.v:69` in `lines_in_every_failing_check` on the rebuilt uart_loop store) and the origin answers are the same.
- One clock, rising edge. Asynchronous reset or load flops (`always @(posedge clk or negedge rst_n)`) are traced; a reset pulse that covers no clock-edge sample is not seen. Other sequential cells (`$dffsr`, latches, ...) are not traced, and the build prints a `warning:` naming them and their lines; with failing checks and no cause edge at all it ends with an error. The stimuli are written by hand. A change must reach a checked output during a stimulus to be detected.
- `` `include `` files: list their folders under `"include_dirs"` (nested includes are found). Memories: words written into a `reg [..] mem [..]` have no reference value, so origin queries stop before them; the build warns.
- `"systemverilog": true` has been tried with `logic`, `always_ff`, `always_comb` and macros from included headers. Yosys 0.33 rejects packages with functions; the error says so.
- Writes from a concatenated left-hand side (`{data_reg, txd_reg} <= ...`) carry no Yosys `src` and are attributed to the register's declaration line, which is why `L69`/`L70` appears in the first query.
- With hierarchy, the same leaf register name in two modules is matched by name only inside the line range the builder already selected; the lookup does not check which module a line belongs to.
- The mutation operators in `campaign.py` are regular expressions tuned to the coding style of the uart sources, plus one for blocking writes of `1'b0` / `1'b1` added for the i2c campaign. Another design may give few or no candidates.
- On the flattened example, the fix in commit `58e9f49` (`pipeline/rtlmap.py`, leaf-name lookup) attributes more lines. The planted line's Ochiai rank is 4 to 6 of 47 there (1 to 3 of 20 on the single module), while the origin query still names it.
- Lifted since the first examples: two-process designs (the changed `*_next` assignment), changed conditions, continuous `assign`s and asynchronous reset flops are now named by `origin_with_comb` (`kind: comb` / `condition`), and `` `include `` folders are given in `"include_dirs"`.
- Constants computed only from parameters are folded away by Yosys: the changed line has no event. The build records the folded constant and warns, and the answer is rated `partial`.
- Loop compression can hide the first divergent write; the answer is then rated `inputs_differ`.
- The 40-mutant campaign (seed 20261209) detected 39 of 40. The planted line is the origin line for 10 of 39, and the origin or one of its guard lines for 18 of 39. The other 21 are broken down in `RESULTS.md` (7 writes without cause edges, 6 changes with no event at the planted line, 5 with no origin row, 3 with the origin on another line). Numbers and traces are in [EVIDENCE.md](EVIDENCE.md#second-design-verilog-uart).
- Open-loop stimuli cannot react to the design: reactive bus inputs are held idle or follow a fixed pattern.
- The viewer is built around PicoRV32 in places. The **+ Test** probes run PicoRV32 test programs and do not apply to a store built here. Some labels and wording in the page assume the PicoRV32 cases. The Debug view loads this store (screenshot above). The other views were not checked on it.
