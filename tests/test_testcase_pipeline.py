import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'pipeline'))
sys.path.insert(0, str(ROOT / 'agent'))

from rv32_asm import assemble  # noqa: E402
from run_testcase import run_pico_testcase  # noqa: E402
from tools import CaseGraph, Tools  # noqa: E402


class TestRv32Assembler(unittest.TestCase):
    def test_basic_encodings(self):
        words = assemble("""
            addi x1, x0, 1
            addi x2, x0, 2
            bne  x1, x2, target
            nop
        target:
            add  x3, x1, x2
            ebreak
        """)
        self.assertEqual(len(words), 6)
        self.assertEqual(words[0], 0x00100093)  # addi x1, x0, 1
        self.assertEqual(words[1], 0x00200113)  # addi x2, x0, 2
        self.assertEqual(words[3], 0x00000013)  # nop
        self.assertEqual(words[4], 0x002081B3)  # add x3, x1, x2
        self.assertEqual(words[5], 0x00100073)  # ebreak

    def test_rejects_bad_instruction(self):
        with self.assertRaises(ValueError):
            assemble('foo_invalid x1, x2, x3')


class TestLiveTestcaseRunner(unittest.TestCase):
    def test_bne_probe_reproduces_m06_and_hits_L1806(self):
        asm = """
            addi x1, x0, 1
            addi x2, x0, 2
            bne  x1, x2, target
            addi x3, x0, 99
        target:
            addi x3, x0, 42
            sw   x3, 0x100(x0)
            ebreak
        """
        res = run_pico_testcase('picorv32-m06', 't_bne_unit', 'Unit probe for L1806', asm, next_obs_n=1000, next_event_n=10000)
        self.assertTrue(res['ok'])
        self.assertFalse(res['passed'], 'BNE probe should fail on m06')
        self.assertGreater(res['fail_obs'], 0)
        self.assertIn(1806, res['causal_lines'], f"Expected L1806 in causal lines, got {res['causal_lines']}")
        self.assertGreater(len(res['delta']['events']), 1)
        self.assertGreater(len(res['delta']['wave']['rows']), 0)

    def test_alu_control_passes_on_m06(self):
        asm = """
            addi x1, x0, 7
            addi x2, x0, 5
            add  x3, x1, x2
            sub  x4, x3, x1
            sw   x4, 0x100(x0)
            ebreak
        """
        res = run_pico_testcase('picorv32-m06', 't_alu_ctrl_unit', 'Control ALU probe', asm)
        self.assertTrue(res['ok'])
        self.assertTrue(res['passed'], f"ALU control probe should PASS on m06, got first_fail={res['first_fail']}")
        self.assertGreater(res['pass_obs'], 0)

    def test_blt_probe_reproduces_m01_trap(self):
        asm = """
            addi x1, x0, 1
            addi x2, x0, 5
            blt  x1, x2, less
            addi x3, x0, 0
        less:
            addi x3, x0, 1
            ebreak
        """
        res = run_pico_testcase('picorv32-m01', 't_blt_unit', 'BLT decode probe for L1042', asm)
        self.assertTrue(res['ok'])
        self.assertFalse(res['passed'], 'BLT probe should fail on m01')
        self.assertIn(1042, res['causal_lines'], f"Expected L1042 in causal lines, got {res['causal_lines']}")


class TestLiveProbeEvidence(unittest.TestCase):
    def test_m06_uncertainty_matches_built_store_and_survives_append(self):
        import shutil
        from contextlib import closing
        from unittest.mock import patch

        import run_testcase
        import workspace_store as ws

        case = 'picorv32-m06'
        test = 't_bne_evidence'
        asm = """
            addi x1, x0, 1
            addi x2, x0, 2
            bne  x1, x2, target
            addi x3, x0, 99
        target:
            addi x3, x0, 42
            sw   x3, 0x100(x0)
            ebreak
        """
        root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='probe-evidence-')))
        golden, cases = root / 'golden', root / 'cases'
        golden.mkdir()
        (cases / 'm06').mkdir(parents=True)
        (cases / 'mutants.json').write_text('[]')
        config_path, _, dut_rtl, _, _ = run_testcase._resolve_case_paths(case)
        shutil.copyfile(dut_rtl, cases / 'm06' / 'project.v')
        config = json.loads(config_path.read_text())
        config['test_scopes'] = {test: 'testbench.uut'}
        cfg = root / 'config.json'
        cfg.write_text(json.dumps(config))
        simulate = run_testcase._simulate_side

        def retain_side(label, *args):
            side = simulate(label, *args)
            shutil.copytree(side, (golden if label == 'golden' else cases / 'm06') / test)
            return side

        with patch.object(run_testcase, '_simulate_side', side_effect=retain_side):
            result = run_pico_testcase(case, test, 'Uncertainty parity probe', asm)
        print(f'm06 BNE probe elapsed: {result["elapsed_s"]:.2f}s', flush=True)
        self.assertGreater(result['fail_obs'], 0)
        delta = result['delta']
        with self.subTest(check='probe delta'):
            self.assertTrue(any(row[14:15] and row[14] for row in delta['events']),
                            'Probe events must carry nonempty uncertainty')

        store = root / 'built.rl'
        subprocess.run([sys.executable, ROOT / 'pipeline' / 'build_graph.py',
                        '--config', cfg, '--golden', golden, '--cases', cases,
                        '--case', 'm06', '--out', store], check=True, capture_output=True, timeout=60)
        query = """
            MATCH (e:Event {obs: $obs})
            RETURN e.kind AS kind, e.signal AS signal, e.edge AS edge,
                   e.uncertainty AS uncertainty, e.input_ports AS input_ports
        """
        fields = ('kind', 'signal', 'edge', 'uncertainty', 'input_ports')

        def evidence(rows):
            return [[row[field] for field in fields] for row in rows]

        with closing(ws._require_relate().connect(str(store), read_only=True)) as db:
            for obs in (row for row in delta['obs'] if row[12]):
                reference = evidence(ws._q(db, query, {'obs': obs[1]}))
                if any(event[3] for event in reference):
                    break
            else:
                self.fail('Built store has no uncertainty for a failing probe observation')
        with self.subTest(check='built store parity'):
            self.assertCountEqual([row[2:5] + row[14:16] for row in delta['events'] if row[1] == obs[0]],
                                  reference)

        self.enterContext(patch.object(ws, 'WORKSPACE_DIR', root / 'workspace'))
        base = ROOT / 'stores' / f'{case}.rl'
        persisted = ws.append_probe_to_workspace(case, base, delta)['delta']
        workspace = ws.workspace_store_path(case, base)
        with closing(ws._require_relate().connect(str(workspace), read_only=True)) as db:
            obs_n, = [row[0] for row in persisted['obs'] if row[1] == obs[1]]
            native = ws._q(db, query, {'obs': obs_n})
        with self.subTest(check='native append'):
            self.assertCountEqual(evidence(native), reference)

        state = ws.get_workflow_state(case, base, include_probes=True)
        self.assertEqual(state['probes'][0]['delta']['events'], persisted['events'])


class TestAgentCoverageTool(unittest.TestCase):
    def test_analyze_test_coverage_m06(self):
        store = ROOT / 'stores' / 'picorv32-m06.rl'
        g = CaseGraph(store)
        self.addCleanup(g.close)
        tools = Tools(g, case_id='picorv32-m06')
        cov = tools.t_analyze_test_coverage(1806)
        self.assertEqual(cov['line'], 1806)
        self.assertEqual(cov['failing_count'], 68)
        self.assertEqual(len(cov['passing_tests']), 5)
        self.assertIn('reg_out <= reg_pc - decoded_imm', cov['code'])

    def test_free_form_queries_and_receipts_are_blind(self):
        g = CaseGraph(ROOT / 'stores' / 'picorv32-m01.rl')
        self.addCleanup(g.close)
        tools = Tools(g)
        public = tools.call('run_cypher', {'query': 'MATCH (m:CaseMeta) RETURN properties(m) AS meta'})
        self.assertEqual(public['rows'][0]['meta']['name'], 'm01')
        for query in ('MATCH (m:CaseMeta) RETURN m.mutated_lines', "RETURN 'mutant_' + 'note' AS field"):
            self.assertIn('error', tools.call('run_cypher', {'query': query}))
        result = json.dumps([public, g.log])
        for field in ('mutated_lines', 'mutant_note', 'has_ground_truth'):
            self.assertNotIn(field, result)


class TestRtlGraphCli(unittest.TestCase):
    def test_init_on_picorv32_src(self):
        with tempfile.TemporaryDirectory(prefix='rtl-cli-test-') as td:
            out_auto = Path(td) / 'picorv32.auto.json'
            subprocess.run(
                ['node', str(ROOT / 'bin' / 'rtl-graph.mjs'), 'init', str(ROOT / 'examples' / 'picorv32' / 'src'), '--out', str(out_auto)],
                capture_output=True, text=True, check=True,
            )
            cfg_auto = json.loads(out_auto.read_text())
            self.assertIn('picorv32', cfg_auto.get('detected_modules', [cfg_auto['top']]))

            out_cfg = Path(td) / 'picorv32.init.json'
            subprocess.run(
                ['node', str(ROOT / 'bin' / 'rtl-graph.mjs'), 'init', str(ROOT / 'examples' / 'picorv32' / 'src'),
                 '--top', 'picorv32', '--out', str(out_cfg)],
                capture_output=True, text=True, check=True,
            )
            cfg = json.loads(out_cfg.read_text())
            self.assertEqual(cfg['top'], 'picorv32')
            self.assertEqual(cfg['clock'], 'clk')
            self.assertIn('mem_addr', cfg['outputs'])
            self.assertIn('trap', cfg['outputs'])
            self.assertEqual(cfg.get('run_start', {}).get('signal'), 'resetn')

    def test_init_on_readonly_external_source(self):
        with tempfile.TemporaryDirectory(prefix='rtl-cli-ext-') as td:
            ext_src = Path(td) / 'external-design' / 'src'
            ext_src.mkdir(parents=True)
            (ext_src / 'fixture_counter.v').write_text(
                'module fixture_counter(input clk, input rst_n, input en, output reg [3:0] count);\n'
                "  always @(posedge clk) if (!rst_n) count <= 4'd0; else if (en) count <= count + 4'd1;\n"
                'endmodule\n'
            )
            (ext_src / 'fixture_top.v').write_text(
                'module fixture_top(input clk, input rst_n, input en, output [3:0] count, output wrap);\n'
                '  fixture_counter u_cnt(.clk(clk), .rst_n(rst_n), .en(en), .count(count));\n'
                '  assign wrap = &count;\n'
                'endmodule\n'
            )
            before = sorted(p.name for p in ext_src.iterdir())
            out_cfg = Path(td) / 'external.init.json'
            ext_src.chmod(0o555)
            try:
                subprocess.run(
                    ['node', str(ROOT / 'bin' / 'rtl-graph.mjs'), 'init', str(ext_src), '--out', str(out_cfg)],
                    capture_output=True, text=True, check=True,
                )
            finally:
                ext_src.chmod(0o755)
            cfg = json.loads(out_cfg.read_text())
            self.assertEqual(cfg['top'], 'fixture_top')
            self.assertEqual(sorted(cfg['outputs']), ['count', 'wrap'])
            self.assertEqual(sorted(p.name for p in ext_src.iterdir()), before, 'Must NOT write inside read-only repo')

    def test_mcp_print_config(self):
        res = subprocess.run(
            ['node', str(ROOT / 'bin' / 'rtl-graph.mjs'), 'mcp', str(ROOT / 'stores' / 'picorv32-m06.rl'), '--print-config'],
            capture_output=True, text=True, check=True,
        )
        server = json.loads(res.stdout)['mcpServers']['rtl-causal-graph']
        self.assertEqual(server, {'command': 'node', 'args': [
            str(ROOT / 'bin' / 'rtl-graph.mjs'), 'mcp', str(ROOT / 'stores' / 'picorv32-m06.rl')]})
        self.assertIn('Codex skill', res.stderr)


if __name__ == '__main__':
    unittest.main()
