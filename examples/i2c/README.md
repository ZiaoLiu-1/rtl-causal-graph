# examples/i2c: a third design, onboarded by an agent from the skill alone

`rtl/i2c_master.v` (897 lines) is copied unmodified from [alexforencich/verilog-i2c](https://github.com/alexforencich/verilog-i2c)
at commit `a65be4045e898a52e791c6ee71f8f79a7cd2e129` (MIT, see `rtl/LICENSE` and `rtl/NOTICE`).
Who made it: a separate agent that had read only `skills/onboard-design/SKILL.md` and `onboard/README.md`, on a
design it had not seen, without help and with no change to the product code. The config, the three hand-written
stimuli (`stim/`) and the planted change (`bugs/b01.json`) are its work, copied here; the store was rebuilt with
the shipped script.
Planted change, `rtl/i2c_master.v:524` (inside an `always @*` block): `data_next = s_axis_data_tdata;` becomes
`data_next = s_axis_data_tdata & 8'h7f;`.

```sh
python3 onboard/build_store.py examples/i2c/i2c_master.json --out i2c_master-b01.rl
python3 onboard/query.py examples/i2c/stores/i2c_master-b01.rl onboard/queries/origin_with_comb.cypher --each-failing obs
python3 onboard/query.py examples/i2c/stores/i2c_master-b01.rl onboard/queries/origin_for_check.cypher --each-failing obs
python3 onboard/query.py examples/i2c/stores/i2c_master-b01.rl onboard/queries/origin_with_guards.cypher --each-failing obs
python3 onboard/query.py examples/i2c/stores/i2c_master-b01.rl onboard/queries/lines_in_every_failing_check.cypher
python3 -m unittest tests.test_onboard_i2c -v
```

Result: 270 checks, 2 failing (`t01_write:sda_o:98` and `t01_write:sda_t:98`).

**`origin_with_comb.cypher` names line 524, and only line 524, for both failing checks** (`data_next` at edge 97,
`kind: comb`, `written_at: 836`). The store holds a `CombWrite` for it: value `0x25` against `0xa5` in the
reference run, 5 inputs (`s_axis_data_tdata`, `s_axis_data_tvalid`, `s_axis_data_tready`, `state_reg`,
`phy_state_reg`), none of which differs. `origin_with_comb_guards.cypher` adds its guards 324, 329 and 522.

History: the agent that onboarded the design found that no query named the changed line. The older queries
still answer as they did then. The origin query returns line 836, `data_reg <= data_next;`, value `0x25` against
golden `0xa5`, one step downstream of line 524. The guards query returns lines 522, 329 and 324, which are
conditions. "Lines in every failing check" returns 836 and 861 (`sda_o_reg <= sda_o_next;`). The build's Ochiai
list puts line 524 first, in a three-way tie (`rank 1-3 of 71`).

Why the older queries stop at line 836: the design uses two processes, a combinational block that computes
`*_next` and one clocked block. Events are register writes, so the first divergent write is the clocked
`data_reg <= data_next;`. The builder now also records the values of `always @*` variables that a divergent write
reads (`pipeline/comb_writes.py`), compares each with the reference run, and counts how many of the statement's
inputs differ. A divergent value whose inputs all match the reference run is where the divergence starts; that
is what `origin_with_comb.cypher` names. `tests/test_onboard_i2c.py` asserts the rows of all five queries.

Campaign: 40 seeded single-line mutants (`examples/i2c/campaign/RESULTS.md`), 26 detected. `origin_with_comb`
names the planted line for 16 of 26 (all 16 changed assignments), `origin_for_check` for 1 of 26. Changed
conditions are named only as guard lines (`origin_with_comb_guards`, 9 of 10). Not tried here: other stimuli.
