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
python3 onboard/query.py examples/i2c/stores/i2c_master-b01.rl onboard/queries/origin_for_check.cypher --each-failing obs
python3 onboard/query.py examples/i2c/stores/i2c_master-b01.rl onboard/queries/origin_with_guards.cypher --each-failing obs
python3 onboard/query.py examples/i2c/stores/i2c_master-b01.rl onboard/queries/lines_in_every_failing_check.cypher
python3 -m unittest tests.test_onboard_i2c -v
```

Result: 270 checks, 2 failing (`t01_write:sda_o:98` and `t01_write:sda_t:98`).

**The changed line is not named.** The origin query returns line 836, `data_reg <= data_next;`, value `0x25`
against golden `0xa5`, one step downstream of line 524. The guards query returns lines 522, 329 and 324, which are
conditions. "Lines in every failing check" returns 836 and 861 (`sda_o_reg <= sda_o_next;`). The build's Ochiai list
does put line 524 first, in a three-way tie (`rank 1-3 of 71`).

Why: the design uses two processes, a combinational block that computes `*_next` and one clocked block. Events are
register writes, so the first divergent write is the clocked `data_reg <= data_next;`. To reach line 524, read the
combinational block that drives `data_next`. `tests/test_onboard_i2c.py` records this as a limit.
Not tried here: other stimuli, other bugs, a campaign. One planted line on one design is one data point.
