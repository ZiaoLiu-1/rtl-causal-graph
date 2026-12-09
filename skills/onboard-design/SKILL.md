---
name: onboard-design
description: Build an RTL Causal Graph store (.rl) for a Verilog design that is not PicoRV32 - write a design config and hand-written stimuli, check the golden run, plant or bring one bug, build, run the origin queries, open the viewer and report. For a single-clock design with one top module; stops and reports on unsupported constructs.
---

# Onboard a Verilog design into RTL Causal Graph

Use this when you have a shell and this repository checked out, and you are given a Verilog design (a repo or a folder). The result is a store, three query results and a short report. You write the config and the stimuli by hand. No script writes them for you.

Read `onboard/README.md` once (config keys, bug file, stimulus format). The worked example is `examples/uart/`. Run every command from the repository root. Keep your work in a new folder outside the repo, for example `/tmp/onboard-<name>/`, and refer to it as `$W`.

## 1. Check the tools

```sh
which python3 iverilog vvp yosys node && python3 -c "import relate; print('relate ok')"
```

If anything is missing: `pip install -r requirements.txt` for `relate`; for `iverilog` and `yosys` install them or use the repo Docker image. If you cannot, stop and report which tool is missing.

## 2. Inspect the design before writing anything

Read the Verilog and write down:

- the top module and its ports; the clock (must be one clock, rising edge); the reset, if any;
- every top-level input except the clock (the stimulus must drive all of them) and every output you will compare;
- whether it has submodules (the build flattens them; register names become `inst.sub.reg`).

Stop conditions, decided now. If the design has any of the following, do not patch the pipeline or the scripts: stop and report which construct and where.

- more than one clock, or a negative-edge clock (`@(posedge clk or negedge rst_n)` is an asynchronous reset, which is supported: not a stop);
- `inout` ports (the build refuses them: `inout ports are not handled`);
- SystemVerilog packages with functions (Yosys rejects them) and SystemVerilog beyond `logic`, `always_ff`, `always_comb`: not tried. For those set `"systemverilog": true`.

Not stops, but write them down: `` `include `` files (list their folders under `"include_dirs"`), generate blocks, memories (`reg [..] mem [..]`; the build warns that memory words have no reference value, and an origin query stops there).

Find them with this grep over every source file (it drops `//` comments first; `/* */` comments are not dropped, so read each hit):

```sh
for f in rtl/*.v; do sed 's://.*$::' "$f" | grep -nE '\binout\b|\bgenerate\b|\bgenvar\b|`include|\$readmem|\bnegedge\b|\breg[[:space:]]*(\[[^]]*\])?[[:space:]]*[A-Za-z_][A-Za-z0-9_]*[[:space:]]*\[' | sed "s|^|$f:|"; done
```

A hit inside a comment, or a name that only contains the word (`scl_negedge`, `sda_negedge`), is not a stop condition: `\bnegedge\b` does not match those names. A real hit is `inout`, `generate`, `` `include ``, `$readmem`, `@(negedge ...)` or a memory declaration; only `inout` and a negedge clock stop you. Then also list the clocks: `sed 's://.*$::' rtl/*.v | grep -oE '(pos|neg)edge[[:space:]]+[A-Za-z_0-9]+' | sort | uniq -c`. More than one name besides the clock and a reset means multiple clocks. If only a wrapper has the unsupported construct, set the inner module as `top` and list only the files it needs. If the module you need has it too, stop and report.

## 3. Write the design config

Create `$W/design.json` (paths are relative to it; copy or reference the sources, do not edit them):

```json
{
  "name": "mydesign",
  "description": "what it is, where it came from, licence",
  "sources": ["rtl/a.v", "rtl/b.v"],
  "top": "top_module",
  "clock": "clk",
  "reset": "rst",
  "outputs": ["out_a", "out_b"],
  "stimuli": ["stim/t01_basic.stim", "stim/t02_edge.stim"]
}
```

Required: `name`, `sources`, `top`, `clock`, `outputs`, `stimuli`. List every top-level output you want checked. `watch` (register names to sample) is optional; add a few state registers if you want them in the waveform view. Other keys are in `onboard/README.md`.

## 4. Write the stimulus files

One file per test; the file stem is the test id. Write at least two:

- one that exercises the feature you will change, and
- one that does not touch it, so you can tell a detected change from a broken setup.

Config paths (`sources`, `stimuli`, `bug`) resolve relative to the config file, not to your current directory.

Format: first line `inputs: <every top input except the clock, in column order>`, then rows `<cycles> <hex value per input>`. Each row is applied on a falling edge and held for `<cycles>` cycles. `#` starts a comment. Hold reset high for the first rows. Example:

```
# 0xA5 then 0xFF
inputs: rst s_axis_tdata s_axis_tvalid m_axis_tready prescale
4   1 00 0 1 1
4   0 00 0 1 1
1   0 a5 1 1 1
95  0 00 0 1 1
1   0 ff 1 1 1
140 0 00 0 1 1
```

The testbench is open loop: golden and changed design get identical inputs. Do not make an input depend on an output. Leave idle rows long enough for the response to reach the outputs.

- Inputs that model a reactive external bus or handshake (an I2C `sda_i`, an acknowledge, a slave reply): the stimulus cannot react. Hold them at the idle level, or script a fixed pattern for the whole run. Check that the design does not wait forever on them: it must reach the state you want to test within your rows. In `examples/i2c/stim/t01_write.stim` the slave never acknowledges (`sda_i` stays 1) and the design still reaches the data write.
- `valid`/`ready` pairs: the stimulus cannot wait for `ready`. Hold `valid` (and its data) for several cycles, longer than the design needs to raise `ready`.
- The number of columns must match the `inputs:` line. The build rejects a bad row with an error that names the file and line, for example `error: .../t01_ascii.stim:4: expected <cycles> and 4 values, got 4 fields`, and `value 'zz' for prescale is not hex` for a non-hex value.

## 5. Sanity gate: the unchanged design must pass every check

Copy each source, unmodified, into `$W/same/` (flat, same file names without directories), then:

```sh
python3 onboard/build_store.py $W/design.json --dut-dir $W/same --out $W/same.rl
```

Every line `<test>: N observations (0 failing)` and the final `dut: ... (0 failing), ... 0 events` line must show 0 failing. On `examples/uart/uart_tx.json` this prints `dut: 68 observations (0 failing), 0 + 988 TOUCHES, 0 events, 0 CAUSED_BY, 0 wave samples`. The sanity-gate build prints `0 wave samples` by design: `watch` registers are sampled only for failing checks, so they appear in the build with the bug (for `examples/uart/uart_tx.json`, 558 wave samples) and never when nothing fails. If it fails or prints an `error:` line, fix the config or the stimuli and repeat. Do not go further until it passes. If an `error:` names a construct the tools cannot handle, stop and report it (step 2).

## 6. Plant or bring one bug

Either plant a one-line change. Pick a single assignment inside an `always` block that the first stimulus exercises. Find its number with `grep -n`, then write `$W/bug.json`:

```json
{"id": "b01", "file": "rtl/a.v", "line": 97, "op": "MASK", "before": "data_reg <= {1'b1, din};", "after": "data_reg <= {1'b1, din & 8'h7f};"}
```

`file` is spelled as in `sources`, `line` is 1-based in that file, `before` must match the current line exactly (the build stops otherwise), `after` replaces the whole statement. Choose a change that is not equivalent (a change that no output can see will not be detected).

Or bring your own: put your changed copies of the sources in a folder `$W/dut/`, flat, same file names, and use `--dut-dir` in the next step.

## 7. Build the store

```sh
python3 onboard/build_store.py $W/design.json --bug $W/bug.json --out $W/b01.rl
```

(or `--dut-dir $W/dut` instead of `--bug`). Read the output:

- It must print `<id>: N observations (F failing)` with `F > 0`, and `planted change: <file>:<line> (store line L)`.
- Test lines show which stimulus failed. Expect `0 failing` on the test that does not exercise the change.
- `F = 0` and `0 events`: no stimulus makes the change reach a checked output. The store is empty. Change the stimulus (drive the feature, add rows) or the change, then rebuild. Do not query that store. If three attempts give `F = 0`, stop and report it.
- Write down the store line `L` and the source `file:line`. Store lines number the joined `project.v`; `$W/b01.files.json` maps them back.
- Copy every `warning:` line into your report (they are repeated on stderr): constructs the trace cannot follow (with source lines), memory words without a reference value, a planted line with no event. If the build ends with `error: the changed design has failing checks but the graph has no cause edges`, the store is empty of causes: report the warning above it and do not query further.

## 8. Run the four queries

```sh
python3 onboard/query.py $W/b01.rl onboard/queries/lines_in_every_failing_check.cypher
python3 onboard/query.py $W/b01.rl onboard/queries/origin_for_check.cypher --each-failing obs
python3 onboard/query.py $W/b01.rl onboard/queries/origin_with_guards.cypher --each-failing obs
python3 onboard/query.py $W/b01.rl onboard/queries/origin_with_comb.cypher --each-failing obs
```

Each prints `# N rows` then one JSON row per line, with a `source` field (`file:line`). Read them:

- Query 1: lines with a divergent write in every failing check. The changed line is often here, together with the declaration line of the register it writes. Zero rows is normal when you changed a condition.
- Query 2: per failing check, the nearest divergent write whose recorded inputs all match the golden run. Compare its `source` with your changed line. `value` against `golden` shows the wrong bits.
- Query 3: the same rows plus `guards`: the condition lines the origin depends on (`guards_source` has `file:line`).
- Query 4 (the best answer): the origin write (also one that reads only constants or top-level inputs, which query 2 skips), then inside it the combinational statement (`kind: comb`, an `always @*` variable or a continuous `assign`) or the changed if / case / `?:` (`kind: condition`) where the divergence starts; otherwise the write (`kind: write`). `written_at` is the write's line, `n` its event number.
- Query 4 also returns `confidence`. What to do for each label:
  - `clean`: report the line as the origin, and still open it.
  - `tied`: report every line it names; do not pick one.
  - `inputs_differ`: do not call the line the origin; it is the earliest recorded divergent write and the change is upstream of it.
  - `partial`: report the line and the gap (memory words or unknown values, or a folded constant: see the build's `warning:` lines); the line may be downstream of the change.
  - `comb_unresolved`: report the write and say the change is inside the combinational logic it reads.
  - `unrated`: the store predates the ratings; read the rows without one.
- Two-process designs (`*_next` in a combinational block), changed conditions and continuous `assign`s are handled by query 4 (`kind: comb` or `condition`); queries 2 and 3 name the clocked write downstream in those cases. Worked case: `examples/i2c/README.md`.

Empty or off-target results:

- Query 2 returns `# 0 rows` for a check: run query 3 for that check and read query 1. A write that reads only constants or top-level inputs has no recorded input and is skipped by query 2. Report it as "no origin".
- You changed a condition and no write sits on that line: look for the condition line in `guards` of query 3.
- The origin names another line: report both lines. Do not claim the origin is the cause; it is the nearest divergent write.
- No failing check at all: go back to step 7.
- A single check: `--param obs=<test>:<output>:<edge>` (ids are printed by `--each-failing`).

Do not describe the Ochiai ranking printed by the build as more than a hint.

## 9. Open the viewer

```sh
env -u OPENAI_API_KEY node bin/rtl-graph.mjs open $W/b01.rl --port 8621 --scripted --no-browser &
```

Open `http://127.0.0.1:8621/?app=1&case=b01&view=debug` (`case` is the store file name without `.rl`). `--scripted` needs no model key. The viewer shows the joined `project.v` with store line numbers. Its **+ Test** probes and some wording are specific to PicoRV32; do not use them on this store. When you are done, stop it with `pkill -f -- "--port 8621"` and `pkill -f agent/server.py` (the CLI does not forward SIGTERM to its Python child, so kill both), then confirm that nothing listens: `python3 -c "import socket;s=socket.socket();print('closed' if s.connect_ex(('127.0.0.1',8621)) else 'STILL LISTENING')"`. The viewer also leaves a working copy of the store in the system temp folder (`rtl-graph-store-*`); delete it if you want.

## 10. Report

Reply with this, filled in; add nothing else:

```
Design: <name>, <top>, clock <clk>, <N> sources, submodules: <yes/no>
Stimuli: <list>, hand-written
Sanity gate: <pass/fail>, <total observations>
Bug: <file:line> before -> after (store line L)
Build: <obs> observations, <F> failing; failing tests: <list>
Query 1: <n> rows: <source lines>
Query 2: origin <source> for <k> of <F> failing checks; <list any check with no row>
Query 3: guards <guards_source lines>
Query 4: <source> (<kind>, <confidence>) for <k> of <F> failing checks
Verdict: planted line is the origin / is a guard / is not named (say which), nothing more
Viewer: <url> or "not opened"
Warnings: <every warning: line of the build, or "none">
Not done / limits: <unsupported constructs, anything you skipped>
```

Do not write that the tool found "the bug" unless query 2 or query 4 names the planted line, and do not call a query 4 line the origin when its confidence is `inputs_differ`. State what was run and what each query returned.
