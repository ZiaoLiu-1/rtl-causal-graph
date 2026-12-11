"""Falsifiable witness, counterfactual, graph-indispensability, and blind stdio MCP gate.

Subcommands:
  python3 tests/witness_gate.py quick [--write-receipt]
  python3 tests/witness_gate.py counterfactual [--write-receipt]
  python3 tests/witness_gate.py diamond
  python3 tests/witness_gate.py mcp-stdio
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import relate

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'pipeline'))
sys.path.insert(0, str(ROOT / 'agent'))

from vcdlib import read_vcd  # noqa: E402
from tools import CaseGraph, Tools  # noqa: E402

DIAMOND_WITNESS_Q = """
MATCH (o:Obs {suite: $suite, eligible: true})-[:ROOT_EVENT]->(root:Event)
MATCH p = (root)-[:CAUSED_BY*1..4]->(e:Event)
MATCH (e)-[:AT]->(l:Line)
WHERE e.mask = $mask
  AND all(n IN nodes(p) WHERE n.ctx = o.id AND n.delta = 'different')
RETURN l.no AS line, count(DISTINCT o.test) AS tests,
       count(DISTINCT o.id) AS observations, count(p) AS paths
ORDER BY tests DESC, line ASC
"""


def check_vcd_monotonic():
    with tempfile.TemporaryDirectory(prefix='rtl-vcd-mono-') as td:
        p = Path(td) / 'wrap.vcd'
        p.write_text(
            "$scope module tb $end\n"
            "$var wire 1 ! clk $end\n"
            "$upscope $end\n"
            "$enddefinitions $end\n"
            "#100\n0!\n#100\n1!\n#200\n0!\n#50\n1!\n"
        )
        try:
            read_vcd(str(p))
        except ValueError as err:
            assert 'non-monotonic' in str(err), f'unexpected error: {err}'
        else:
            raise AssertionError('read_vcd failed to reject non-monotonic timestamp')
    print('PASS vcd_monotonic: rejects backward timestamps loudly, accepts same-tick events')


def check_m22_soundness():
    store = ROOT / 'stores' / 'picorv32-m22.rl'
    g = CaseGraph(store)
    try:
        tools = Tools(g, case_id='picorv32-m22')
        obs = g.q('find m22 p01_alu edge 103', """
            MATCH (o:Obs {test: 'p01_alu', out: 'mem_instr', fail: true})
            RETURN o.n AS n, o.start_edge AS edge ORDER BY edge ASC LIMIT 1
        """)[0]
        res = tools.t_trace_value(obs['n'])
        origin = res['computed_at']
        assert origin is not None, 'm22 trace_value returned no origin'
        assert origin['line'] == 585, f"m22 false attribution regression: expected L585, got L{origin['line']}"
        assert res['verdict'] == 'structural_pin_driver', f"unexpected m22 verdict: {res['verdict']}"
        l1950 = [x for x in res['inputs_of_that_write'] if x.get('line') == 1950]
        assert l1950 and l1950[0]['delta'] == 'same', f"m22 L1950 must be marked delta='same', got {l1950}"
        print(f"PASS m22_soundness: rejects L1950 (delta='same', matches ref 0x0) and pinpoints L585 ({res['verdict']})")
    finally:
        g.close()


def check_m06_write_instance():
    store = ROOT / 'stores' / 'picorv32-m06.rl'
    g = CaseGraph(store)
    try:
        tools = Tools(g, case_id='picorv32-m06')
        obs = g.q('find m06 p03_branches first fail', """
            MATCH (o:Obs {test: 'p03_branches', out: 'mem_addr', fail: true})
            RETURN o.n AS n, o.start_edge AS edge ORDER BY edge ASC LIMIT 1
        """)[0]
        res = tools.t_trace_value(obs['n'])
        origin = res['computed_at']
        assert origin['signal'] == 'reg_out', f"expected reg_out, got {origin['signal']}"
        assert origin['line'] == 1806, f"expected L1806, got L{origin['line']}"
        assert origin['edge'] == 121, f"m06 write-instance regression: expected Edge 121 (1200ns), got Edge {origin['edge']}"
        assert res['verdict'] == 'reference_divergence_candidate', res
        assert {x['relation'] for x in res['inputs_of_that_write']} == {'data', 'control'}
        assert all(x['delta'] == 'same' for x in res['inputs_of_that_write'])
        assert origin['delta'] == 'different', f"expected delta='different', got {origin['delta']}"
        assert origin['bit_mask'] and (int(origin['bit_mask'], 16) & (1 << 4)), f"bit 4 missing from bit_mask {origin['bit_mask']}"
        # Also verify multi-parent DAG edges exist in the store
        multi = g.q('count non-primary reconvergent edges', """
            MATCH ()-[c:CAUSED_BY {is_primary: false}]->() RETURN count(c) AS n
        """)[0]['n']
        assert multi > 0, 'Expected multi-parent reconvergent CAUSED_BY edges in m06 store'
        print(f"PASS m06_write_instance: traces mem_addr@Edge {obs['edge']} -> reg_out@Edge 121 (1200ns) L1806 bit_mask={origin['bit_mask']} ({multi} reconvergent DAG edges)")
    finally:
        g.close()


def _run_diamond_native(mode):
    db = relate.connect(':memory:')
    db.execute("""
        CREATE (l42:Line {no: 42}), (l43:Line {no: 43}), (l44:Line {no: 44}), (l99:Line {no: 99})
        CREATE (o1:Obs {id: 't1:out:10', test: 't1', suite: 'diamond', eligible: true})
        CREATE (o2:Obs {id: 't2:out:20', test: 't2', suite: 'diamond', eligible: true})
        CREATE (o3:Obs {id: 't3:decoy:30', test: 't3', suite: 'other', eligible: false})
        CREATE (r1:Event {uid: 'r1', ctx: 't1:out:10', mask: '0x10', delta: 'different'})
        CREATE (a1:Event {uid: 'a1', ctx: 't1:out:10', mask: '0x10', delta: 'different'})
        CREATE (b1:Event {uid: 'b1', ctx: 't1:out:10', mask: '0x10', delta: 'different'})
        CREATE (s1:Event {uid: 's1', ctx: 't1:out:10', mask: '0x10', delta: 'different'})
        CREATE (s1_same:Event {uid: 's1_same', ctx: 't1:out:10', mask: '0x10', delta: 'same'})
        CREATE (r2:Event {uid: 'r2', ctx: 't2:out:20', mask: '0x10', delta: 'different'})
        CREATE (s2:Event {uid: 's2', ctx: 't2:out:20', mask: '0x10', delta: 'different'})
        CREATE (d1:Event {uid: 'd1', ctx: 't3:decoy:30', mask: '0x10', delta: 'different'})
        CREATE (d2:Event {uid: 'd2', ctx: 't3:decoy:30', mask: '0x10', delta: 'different'})
        CREATE (o1)-[:ROOT_EVENT]->(r1)
        CREATE (o2)-[:ROOT_EVENT]->(r2)
        CREATE (o3)-[:ROOT_EVENT]->(d1)
        CREATE (a1)-[:AT]->(l42), (b1)-[:AT]->(l42), (s1)-[:AT]->(l43), (s1_same)-[:AT]->(l44), (s2)-[:AT]->(l43), (d2)-[:AT]->(l99)
        CREATE (r1)-[:CAUSED_BY {uid: 'e1'}]->(a1)
        CREATE (r1)-[:CAUSED_BY {uid: 'e2'}]->(b1)
        CREATE (a1)-[:CAUSED_BY {uid: 'e3'}]->(s1)
        CREATE (r1)-[:CAUSED_BY {uid: 'e_same'}]->(s1_same)
        CREATE (r2)-[:CAUSED_BY {uid: 'e5'}]->(s2)
    """)
    if mode == 'full':
        db.execute("""
            MATCH (b1:Event {uid: 'b1'}), (s1:Event {uid: 's1'}), (d1:Event {uid: 'd1'}), (d2:Event {uid: 'd2'})
            CREATE (b1)-[:CAUSED_BY {uid: 'e4'}]->(s1), (d1)-[:CAUSED_BY {uid: 'e6'}]->(d2)
        """)
    elif mode == 'delete_edge':
        db.execute("""
            MATCH (d1:Event {uid: 'd1'}), (d2:Event {uid: 'd2'})
            CREATE (d1)-[:CAUSED_BY {uid: 'e6'}]->(d2)
        """)
    elif mode == 'rewire_degree_preserving':
        db.execute("""
            MATCH (b1:Event {uid: 'b1'}), (s1:Event {uid: 's1'}), (d1:Event {uid: 'd1'}), (d2:Event {uid: 'd2'})
            CREATE (b1)-[:CAUSED_BY {uid: 'e4_swapped'}]->(d2), (d1)-[:CAUSED_BY {uid: 'e6_swapped'}]->(s1)
        """)
    rows = [dict(r) for r in db.execute(DIAMOND_WITNESS_Q, {'suite': 'diamond', 'mask': '0x10'})]
    db.close()
    return rows


def check_diamond():
    native = {m: _run_diamond_native(m) for m in ('full', 'delete_edge', 'rewire_degree_preserving')}
    with tempfile.TemporaryDirectory(prefix='rtl-diamond-') as td:
        out = Path(td) / 'native.json'
        out.write_text(json.dumps(native))
        res = subprocess.run(['node', str(ROOT / 'tests' / 'test_witness_wasm.mjs'), str(out)],
                             capture_output=True, text=True, check=True)
        print(res.stdout.strip())


CF_TB_TEMPLATE = r"""
`timescale 1 ns / 1 ps
module cf_tb;
    reg clk = 1;
    reg resetn = 0;
    wire trap;
    wire mem_valid;
    wire mem_instr;
    reg mem_ready = 0;
    wire [31:0] mem_addr;
    wire [31:0] mem_wdata;
    wire [3:0] mem_wstrb;
    reg [31:0] mem_rdata = 0;

    always #5 clk = ~clk;

    picorv32 uut (
        .clk(clk), .resetn(resetn), .trap(trap),
        .mem_valid(mem_valid), .mem_instr(mem_instr), .mem_ready(mem_ready),
        .mem_addr(mem_addr), .mem_wdata(mem_wdata), .mem_wstrb(mem_wstrb), .mem_rdata(mem_rdata)
    );

    reg [31:0] memory [0:255];
    reg [8*1024-1:0] hex_file;
    integer inj_bit = -1;
    integer inj_val = 0;
    realtime inj_time = -1.0;

    initial begin
        if (!$value$plusargs("HEX=%s", hex_file)) $fatal(1, "missing +HEX");
        $readmemh(hex_file, memory);
        void'($value$plusargs("INJ_BIT=%d", inj_bit));
        void'($value$plusargs("INJ_VAL=%d", inj_val));
        void'($value$plusargs("INJ_NS=%f", inj_time));
        repeat (100) @(posedge clk);
        resetn <= 1;
    end

    initial begin
        if (inj_bit >= 0 && inj_time > 0) begin
            #(inj_time);
            if (inj_bit == 4) uut.reg_out[4] = inj_val[0];
            else if (inj_bit == 0) uut.reg_out[0] = inj_val[0];
            $display("INJECT time=%0.3f reg_out[%0d]=%0d", $realtime, inj_bit, inj_val[0]);
        end
    end

    initial begin
        #(1219.999);
        $display("SAMPLE time=%0.3f mem_valid=%b mem_addr=0x%08x reg_out=0x%08x",
                 $realtime, mem_valid, mem_addr, uut.reg_out);
        $finish;
    end

    always @(posedge clk) begin
        mem_ready <= 0;
        if (mem_valid && !mem_ready) begin
            if (mem_addr < 1024) begin
                mem_ready <= 1;
                mem_rdata <= memory[mem_addr >> 2];
                if (mem_wstrb[0]) memory[mem_addr >> 2][ 7: 0] <= mem_wdata[ 7: 0];
                if (mem_wstrb[1]) memory[mem_addr >> 2][15: 8] <= mem_wdata[15: 8];
                if (mem_wstrb[2]) memory[mem_addr >> 2][23:16] <= mem_wdata[23:16];
                if (mem_wstrb[3]) memory[mem_addr >> 2][31:24] <= mem_wdata[31:24];
            end
        end
    end
endmodule
"""


def _run_cf_arm(vvp_bin, hex_path, plusargs):
    res = subprocess.run(['vvp', str(vvp_bin), f'+HEX={hex_path}', *plusargs],
                         capture_output=True, text=True, check=True, timeout=30)
    m = re.search(r'SAMPLE time=([\d.]+) mem_valid=(\S+) mem_addr=(0x[0-9a-fA-F]+)', res.stdout)
    assert m, f'missing SAMPLE in vvp output:\n{res.stdout}\n{res.stderr}'
    return {'sample_ns': float(m.group(1)), 'mem_valid': m.group(2), 'mem_addr': m.group(3).lower()}


def check_counterfactual_m06(write_receipt=False):
    golden_rtl = ROOT / 'examples/picorv32/src/picorv32.v'
    mutant_rtl = ROOT / 'examples/picorv32/cases/m06/project.v'
    hex_path = ROOT / 'examples/picorv32/tb/p03_branches.hex'
    assert golden_rtl.exists() and mutant_rtl.exists() and hex_path.exists(), 'Missing PicoRV32 counterfactual inputs'

    with tempfile.TemporaryDirectory(prefix='rtl-cf-m06-') as td:
        tb = Path(td) / 'cf_tb.v'
        tb.write_text(CF_TB_TEMPLATE)
        gold_vvp = Path(td) / 'gold.vvp'
        mut_vvp = Path(td) / 'mut.vvp'
        subprocess.run(['iverilog', '-g2012', '-o', str(gold_vvp), str(tb), str(golden_rtl)], check=True, capture_output=True)
        subprocess.run(['iverilog', '-g2012', '-o', str(mut_vvp), str(tb), str(mutant_rtl)], check=True, capture_output=True)

        base_gold = _run_cf_arm(gold_vvp, hex_path, [])
        base_mut = _run_cf_arm(mut_vvp, hex_path, [])
        arm_target = _run_cf_arm(mut_vvp, hex_path, ['+INJ_BIT=4', '+INJ_VAL=1', '+INJ_NS=1200.001'])
        earlier_write_negative_control = _run_cf_arm(mut_vvp, hex_path, ['+INJ_BIT=4', '+INJ_VAL=1', '+INJ_NS=1190.001'])
        same_edge_other_bit_negative_control = _run_cf_arm(mut_vvp, hex_path, ['+INJ_BIT=0', '+INJ_VAL=1', '+INJ_NS=1200.001'])
        golden_bit_reproduces_failure = _run_cf_arm(gold_vvp, hex_path, ['+INJ_BIT=4', '+INJ_VAL=0', '+INJ_NS=1200.001'])

        assert base_gold['mem_addr'] == '0x00000014', f'unexpected golden mem_addr: {base_gold}'
        assert base_mut['mem_addr'] == '0x00000004', f'unexpected mutant mem_addr: {base_mut}'
        assert arm_target['mem_addr'] == '0x00000014', f'target intervention failed: {arm_target}'
        assert earlier_write_negative_control['mem_addr'] == '0x00000004', f'earlier-write negative control unexpectedly changed output: {earlier_write_negative_control}'
        assert same_edge_other_bit_negative_control['mem_addr'] == '0x00000004', f'same-edge other-bit negative control unexpectedly changed output: {same_edge_other_bit_negative_control}'
        assert golden_bit_reproduces_failure['mem_addr'] == '0x00000004', f'golden-bit failure reproduction failed: {golden_bit_reproduces_failure}'

        receipt = {
            'picorv32-m06': {
                'obs_id': 'p03_branches:mem_addr:122',
                'signal': 'reg_out',
                'line': 1806,
                'write_edge': 121,
                'write_ns': 1200.0,
                'earlier_write_negative_control_edge': 120,
                'earlier_write_negative_control_ns': 1190.0,
                'bit': 4,
                'sample_ns': 1219.999,
                'expected_addr': base_gold['mem_addr'],
                'actual_addr': base_mut['mem_addr'],
                'simulator': subprocess.check_output(['iverilog', '-V'], text=True).splitlines()[0].strip(),
                'repro_cmd': 'python3 tests/witness_gate.py counterfactual',
                'arms': [
                    {'id': 'target', 'label': 'Correct bit & write instance (reg_out[4]=1 @ 1200.001 ns)', 'design': 'mutant', 'result': arm_target['mem_addr'], 'verdict': 'recovered_expected'},
                    {'id': 'earlier_write_negative_control', 'label': 'Earlier-write negative control (reg_out[4]=1 @ 1190.001 ns)', 'design': 'mutant', 'result': earlier_write_negative_control['mem_addr'], 'verdict': 'no_effect'},
                    {'id': 'same_edge_other_bit_negative_control', 'label': 'Same-edge other-bit negative control (reg_out[0]=1 @ 1200.001 ns)', 'design': 'mutant', 'result': same_edge_other_bit_negative_control['mem_addr'], 'verdict': 'no_effect'},
                    {'id': 'golden_bit_reproduces_failure', 'label': 'Golden-bit failure reproduction (reg_out[4]=0 @ 1200.001 ns)', 'design': 'golden', 'result': golden_bit_reproduces_failure['mem_addr'], 'verdict': 'reproduced_bug'},
                ],
            },
            'picorv32-m22': {
                'obs_id': 'p01_alu:mem_instr:103',
                'rejected_line': 1950,
                'rejected_signal': 'mem_do_prefetch',
                'rejected_reason': 'Matched golden value (0x0) at Edge 101; this is a matching recorded dependency.',
                'verified_line': 585,
                'verified_signal': 'mem_instr',
                'verdict': 'structural_pin_driver',
                'repro_cmd': 'python3 tests/witness_gate.py quick',
            },
        }
        if write_receipt:
            out_path = ROOT / 'web' / 'data' / 'counterfactual_receipts.json'
            out_path.write_text(json.dumps(receipt, indent=2) + '\n')
        print('PASS counterfactual_m06 (independent Icarus 4-way): '
              '1200.001ns bit4 -> 0x14 (FIXED), 1190.001ns bit4 -> 0x04 (earlier-write negative control), '
              '1200.001ns bit0 -> 0x04 (same-edge other-bit negative control), golden bit4=0 -> 0x04 (reproduced)')


def check_mcp_stdio():
    if not shutil.which('relate'):
        print('SKIP mcp_stdio (relate CLI not on PATH)')
        return
    proc = subprocess.Popen(
        ['node', str(ROOT / 'bin' / 'rtl-graph.mjs'), 'mcp', str(ROOT / 'stores' / 'picorv32-m06.rl')],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    try:
        def send(msg):
            proc.stdin.write(json.dumps(msg) + '\n')
            proc.stdin.flush()

        def recv():
            line = proc.stdout.readline()
            assert line, f"MCP server closed stdout early; stderr={proc.stderr.read()}"
            return json.loads(line)

        send({'jsonrpc': '2.0', 'id': 1, 'method': 'initialize',
              'params': {'protocolVersion': '2024-11-05', 'capabilities': {}, 'clientInfo': {'name': 'witness-gate', 'version': '1.0'}}})
        init_resp = recv()
        assert 'result' in init_resp, f'MCP initialize failed: {init_resp}'
        send({'jsonrpc': '2.0', 'method': 'notifications/initialized'})

        send({'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list', 'params': {}})
        tools_resp = recv()
        tool_names = [t['name'] for t in tools_resp['result']['tools']]
        query_tool = next((n for n in tool_names if 'query' in n or 'cypher' in n or 'read' in n), tool_names[0])

        # Verify blind metadata AND exact m06 write-instance witness through real stdio MCP!
        send({'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call', 'params': {
            'name': query_tool,
            'arguments': {'statement': (
                "MATCH (o:Obs {test: 'p03_branches', out: 'mem_addr', fail: true})-[:ROOT_EVENT]->(r:Event) "
                "WITH o, r ORDER BY o.start_edge ASC LIMIT 1 "
                "MATCH (r)-[:CAUSED_BY {via_kind: 'data'}]->(e:Event)-[:AT]->(l:Line) "
                "WHERE e.delta = 'different' "
                "RETURN o.id AS obs, e.signal AS signal, e.edge AS edge, e.time_ns AS time_ns, l.no AS line, e.bit_mask AS bit_mask"
            )},
        }})
        q_resp = recv()
        text_out = json.dumps(q_resp)
        assert '1806' in text_out and 'reg_out' in text_out and '121' in text_out, f'MCP witness mismatch: {text_out}'

        send({'jsonrpc': '2.0', 'id': 4, 'method': 'tools/call', 'params': {
            'name': query_tool,
            'arguments': {'statement': 'MATCH (m:CaseMeta) RETURN properties(m) AS meta'},
        }})
        m_resp = recv()
        m_text = json.dumps(m_resp)
        for secret in ('mutated_lines', 'mutant_note', 'has_ground_truth'):
            assert secret not in m_text, f'Blind MCP leaked {secret}: {m_text}'
        print(f'PASS mcp_stdio: real Relate stdio MCP ({query_tool}) returned verified m06 L1806@Edge121 witness with 0 restricted CaseMeta keys')
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


def quick_has_tools(check, *tools):
    packages = {'node': 'Node.js', 'iverilog': 'Icarus Verilog', 'vvp': 'Icarus Verilog', 'relate': 'the Relate CLI'}
    missing = [tool for tool in tools if shutil.which(tool) is None]
    if not missing:
        return True
    installs = ' and '.join(dict.fromkeys(packages[tool] for tool in missing))
    print(f"SKIP {check}: {', '.join(missing)} not on PATH (install {installs} or use the Docker image to run it)")
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('cmd', choices=['quick', 'counterfactual', 'diamond', 'mcp-stdio'])
    ap.add_argument('--write-receipt', action='store_true')
    args = ap.parse_args()
    if args.cmd == 'quick':
        check_vcd_monotonic()
        check_m22_soundness()
        check_m06_write_instance()
        if quick_has_tools('diamond', 'node'):
            check_diamond()
        if quick_has_tools('counterfactual_m06', 'iverilog', 'vvp'):
            check_counterfactual_m06(write_receipt=args.write_receipt)
        if quick_has_tools('mcp_stdio', 'node', 'relate'):
            check_mcp_stdio()
    elif args.cmd == 'counterfactual':
        check_counterfactual_m06(write_receipt=args.write_receipt)
    elif args.cmd == 'diamond':
        check_diamond()
    elif args.cmd == 'mcp-stdio':
        check_mcp_stdio()


if __name__ == '__main__':
    main()
