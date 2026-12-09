# uart_loop mutation campaign, seed 20261209, 40 mutants

Reproduce (about 2.5 minutes on 2 vCPUs; overwrites the two result files):

```sh
python3 onboard/campaign.py examples/uart/uart_loop.json --seed 20261209 --n 40 --out examples/uart/campaign
```

Files: `uart_loop-seed20261209-n40.json` (headline, one row per mutant), `uart_loop-seed20261209-n40.csv`
(the rows). In the rows, `line`, `every_lines`, `origin_lines` and `guard_lines` are store line numbers
(`project.v`, the four sources joined with one marker line before each); `file` and `file_line` give the
planted line in its source file. Store line = `uart_tx.v` line + 1 = `uart_rx.v` line + 117.
The rows also have `comb_lines` and `comb_guard_lines` (lines of `origin_with_comb` and
`origin_with_comb_guards`). `before/` holds the same campaign run with the builder of commit `9d28c16`, which
records no `CombWrite` nodes, and the current `campaign.py` (see "Before and after" below); apart from the new
columns and the timings it equals the result file committed at `9d28c16`.

Design: `uart_tx.v`, `uart_rx.v`, `uart.v` (verilog-uart, unmodified) in the loopback wrapper
`harness/uart_loop.v`, flattened; 4 hand-written stimuli; 8 checked outputs. Mutations: single-line edits of
statements inside the always blocks of `uart_tx.v` and `uart_rx.v`. For localisation, each detected mutant is
judged on its earliest failing check.

## Numbers

| | count |
|---|---|
| distinct candidates | 110 |
| mutants run (all compiled, no pipeline errors) | 40 |
| detected (at least one failing check) | 39 / 40 |
| planted line in "lines in every failing check" | 10 / 39 |
| planted line is an origin line | 10 / 39 |
| planted line is the first origin row | 9 / 39 |
| planted line is an origin line or a guard line of the origin | 18 / 39 |
| candidate lines (median): every failing check / origin / origin + guards | 0 / 1 / 2 |
| candidate lines, origin + guards, maximum | 4 |

By kind of planted line (detected mutants):

| | assignment | condition |
|---|---|---|
| detected | 20 | 19 |
| every failing check | 10 | 0 |
| origin | 9 | 1 |
| origin + guards | 9 | 9 |

## Misses

The undetected mutant is x22 (`uart_rx.v:127`, `frame_error_reg <= 1;` -> `<= 0;`): no stimulus produces a
framing error, so the changed write never reaches an output.

The 21 detected mutants whose planted line is neither an origin line nor a guard line, by reason:

| reason | count | mutants |
|---|---|---|
| `no_origin:write_without_cause_edges` | 7 | x02 x08 x10 x26 x30 x35 x36 |
| `no_event_at_planted_line` | 6 | x11 x17 x18 x23 x32 x37 |
| `no_origin:other` | 5 | x15 x24 x25 x29 x39 |
| `origin_elsewhere` | 3 | x04 x14 x16 |

- `no_origin:write_without_cause_edges`: divergent writes are attributed to the planted line, but they read only
  constants or top-level inputs (for example `prescale_reg <= (prescale << 2)-2;`), so they have no `CAUSED_BY`
  edge, and the origin query requires at least one recorded input. All seven are assignments.
- `no_event_at_planted_line`: no divergent write is attributed to the planted line and it is no guard on any
  cause edge. Five are changed conditions whose effect shows up in writes under other branches; x23
  (`bit_cnt <= bit_cnt - 1;` -> `bit_cnt <= bit_cnt;`) turns a write into a hold, so there is no write to record.
- `no_origin:other`: the origin query returns no row for the check and the planted line has no divergent write.
- `origin_elsewhere`: the origin is another line. x04 and x14 change `uart_rx.v:118` and the origin is the
  neighbouring `uart_rx.v:117` (`bit_cnt <= bit_cnt - 1;`) in the same branch; x16 changes the condition at
  `uart_rx.v:101`, which is a guard on 5 cause edges in the store, but not on the origin's edges for this check.

## Before and after the builder changes

The builder now also records `CombWrite` nodes, decisions compared with the reference run, `Event.budget` and
`Event.diff_inputs` (`pipeline/comb_writes.py`), and `campaign.py` also runs `origin_with_comb` and
`origin_with_comb_guards`. The same 40 mutants were run with the builder of commit `9d28c16` (`before/`) and with
the current one. The four older columns are the same. The uart sources have no `always @*` block; the gain of
`origin_with_comb` comes from writes that read only constants or top-level inputs (4 of the 7
`write_without_cause_edges` misses above are now named; x08, x26 and x30, `prescale_reg <= (prescale << 2)-2;`,
still get no row) and from changed conditions named as `kind: condition` (14 of 19).

| | before | after |
|---|---|---|
| detected (at least one failing check) | 39 / 40 | 39 / 40 |
| planted line in "lines in every failing check" | 10 / 39 | 10 / 39 |
| planted line is an origin line (`origin_for_check`) | 10 / 39 | 10 / 39 |
| planted line is an origin line or a guard line (`origin_with_guards`) | 18 / 39 | 18 / 39 |
| planted line is a line of `origin_with_comb` | 10 / 39 | 28 / 39 |
| planted line is a line or guard line of `origin_with_comb_guards` | 18 / 39 | 28 / 39 |
| candidate lines (median): every / origin / origin + guards | 0 / 1 / 2 | 0 / 1 / 2 |
| candidate lines, origin + guards, maximum | 4 | 4 |
| candidate lines (median / maximum): `origin_with_comb` | 1 / 2 | 1 / 1 |
| candidate lines (median / maximum): `origin_with_comb_guards` | 2 / 4 | 1 / 3 |

Misses of `origin_with_comb` (line column), by reason (before / after):

| reason | before | after |
|---|---|---|
| `no_divergent_write_at_planted_line` | 7 | 3 |
| `no_origin` | 12 | 7 |
| `origin_elsewhere` | 2 | 1 |
| `planted_is_guard` | 8 | 0 |

By kind of planted line, after (detected mutants):

| | assignment | condition |
|---|---|---|
| detected | 20 | 19 |
| every failing check | 10 | 0 |
| origin | 9 | 1 |
| origin + guards | 9 | 9 |
| `origin_with_comb` | 14 | 14 |
| `origin_with_comb_guards` | 14 | 14 |

The numbers in the first part of this file are the same before and after.

## Compared with the earlier trial

The earlier trial (scripts outside the repo, same seed, same design and stimuli, `rtlmap.py` patched) reported
39/40 detected, origin line 10/39, origin + guards 18/39. The shipped script draws the same 40 mutants in the
same order and gets the same three numbers. Differences: the trial also counted guard lines of every event on the
path from the check to the origin, which added no hits (its largest such set had 5 lines; origin + guards here
has at most 4). The miss reasons are new.
