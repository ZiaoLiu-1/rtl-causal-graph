# i2c_master mutation campaign, seed 20261209, 40 mutants

Reproduce (about 10 minutes on 2 vCPUs; overwrites the two result files):

```sh
python3 onboard/campaign.py examples/i2c/i2c_master.json --seed 20261209 --n 40 --out examples/i2c/campaign
```

Files: `i2c_master-seed20261209-n40.json` (headline, one row per mutant) and `.csv` (the rows), built with
the builder that records `CombWrite` nodes ("after"). `before/` holds the same campaign with the builder of
commit `9d28c16` (no `CombWrite`; same `campaign.py` and queries, so `origin_with_comb` returns the rows of
`origin_for_check` there). Line numbers are `rtl/i2c_master.v` lines (one source, so store line = file line).

Design: `rtl/i2c_master.v` (verilog-i2c, unmodified), two-process style: two `always @*` blocks (lines 293 and
599) compute `*_next` and other combinational variables, one clocked block (line 829) does `reg <= next`.
3 stimuli, 13 checked outputs (`examples/i2c/i2c_master.json`). Mutations: single-line edits of statements in
the always blocks. `campaign.py` was given one more operator for this design, `CONST flip` on blocking writes
(`= 1'b0;` <-> `= 1'b1;`): with the uart operators alone, 64 of the 76 candidates were conditions. The uart
candidates are unchanged by it. Each detected mutant is judged on its earliest failing check.

148 distinct candidates; the first 40 all compiled; 26 of 40 were detected (3 fail every test).

## Numbers

| | before | after |
|---|---|---|
| detected (at least one failing check) | 26 / 40 | 26 / 40 |
| planted line in "lines in every failing check" | 1 / 26 | 1 / 26 |
| planted line is an origin line (`origin_for_check`) | 1 / 26 | 1 / 26 |
| planted line is an origin line or a guard line (`origin_with_guards`) | 5 / 26 | 5 / 26 |
| planted line is a line of `origin_with_comb` | 1 / 26 | 25 / 26 |
| planted line is a line or guard line of `origin_with_comb_guards` | 5 / 26 | 25 / 26 |
| candidate lines (median): every / origin / origin + guards | 1 / 1 / 5 | 1 / 1 / 5 |
| candidate lines, origin + guards, maximum | 7 | 7 |
| candidate lines (median / maximum): `origin_with_comb` | 1 / 2 | 1 / 3 |
| candidate lines (median / maximum): `origin_with_comb_guards` | 5 / 7 | 4.5 / 10 |

Misses of origin + guards, by reason (before / after):

| reason | before | after |
|---|---|---|
| `no_event_at_planted_line` | 17 | 17 |
| `no_origin:other` | 1 | 1 |
| `origin_elsewhere` | 3 | 3 |

Misses of `origin_with_comb` (line column), by reason (before / after):

| reason | before | after |
|---|---|---|
| `no_divergent_write_at_planted_line` | 20 | 1 |
| `no_origin` | 1 | 0 |
| `planted_is_guard` | 4 | 0 |

By kind of planted line, after (detected mutants):

| | assignment | condition |
|---|---|---|
| detected | 16 | 10 |
| every failing check | 1 | 0 |
| origin | 1 | 0 |
| origin + guards | 1 | 4 |
| `origin_with_comb` | 16 | 9 |
| `origin_with_comb_guards` | 16 | 9 |

## Reading the numbers

- The four older columns are the same before and after: the new nodes and properties do not change
  `origin_for_check`, `origin_with_guards` or "lines in every failing check".
- "after" is the builder of round 2: `CombWrite` for `always @*` variables and continuous assigns, decisions
  compared with the reference run (`changed_guards`), writes with no recorded cause, and candidate writes
  preferred by their differing data inputs (`onboard/queries/origin_with_comb.cypher`).
- All 16 detected assignment mutants are named by `origin_with_comb` (1 of 16 by `origin_for_check`); 15 of
  them are in the `always @*` blocks, x40 (`busy_reg <= ...`, line 866) is in the clocked block.
- 9 of the 10 changed conditions are named by the line column of `origin_with_comb` (`kind: condition`): the if
  took another branch than in the reference run while the signals it reads matched. The other, x16
  (`delay_reg > 0` to `>= 0`, line 629), has its origin at the clocked write `delay_reg <= delay_next;` (843).
- `origin_with_comb` names at most 3 lines per check (median 1).
- The 14 undetected mutants change values that no stimulus carries to a checked output. The stimuli are the three
  hand-written ones from the onboarding; none was added for the campaign.
