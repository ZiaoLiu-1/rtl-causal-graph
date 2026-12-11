"""Quick skips missing optional tools; a check that starts must still succeed."""
import io
import os
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

import witness_gate as gate


class QuickWitnessToolsTest(unittest.TestCase):
    checks = ('vcd_monotonic', 'm22_soundness', 'm06_write_instance', 'diamond', 'counterfactual_m06', 'mcp_stdio')

    def test_only_checks_with_missing_tools_are_skipped(self):
        scenarios = [
            (set(), {}),
            ({'vvp'}, {'counterfactual_m06': ['vvp']}),
            ({'iverilog'}, {'counterfactual_m06': ['iverilog']}),
            ({'node'}, {'diamond': ['node'], 'mcp_stdio': ['node']}),
            ({'relate'}, {'mcp_stdio': ['relate']}),
            ({'node', 'relate', 'iverilog', 'vvp'},
             {'diamond': ['node'], 'counterfactual_m06': ['iverilog', 'vvp'], 'mcp_stdio': ['node', 'relate']}),
        ]
        for missing, skipped in scenarios:
            with self.subTest(missing=missing):
                calls = {name: Mock() for name in self.checks}
                output = io.StringIO()
                with (patch.multiple(gate, **{'check_' + k: f for k, f in calls.items()}),
                      patch.object(gate.shutil, 'which', side_effect=lambda tool: None if tool in missing else tool),
                      patch.object(gate.sys, 'argv', ['witness_gate.py', 'quick']), redirect_stdout(output)):
                    gate.main()
                self.assertEqual({k for k, f in calls.items() if not f.called}, set(skipped))
                self.assertEqual(len(output.getvalue().splitlines()), len(skipped))
                for check, tools in skipped.items():
                    self.assertIn(f"SKIP {check}: {', '.join(tools)} not on PATH (install ", output.getvalue())

    def test_installed_node_failure_propagates_from_quick(self):
        with tempfile.TemporaryDirectory() as td:
            node = Path(td) / 'node'
            node.write_text('#!/bin/sh\nexit 17\n')
            node.chmod(0o755)
            with (patch.dict(os.environ, {'PATH': td}),
                  patch.multiple(gate, check_vcd_monotonic=Mock(), check_m22_soundness=Mock(),
                                 check_m06_write_instance=Mock()),
                  patch.object(gate.sys, 'argv', ['witness_gate.py', 'quick']),
                  self.assertRaises(subprocess.CalledProcessError) as failed):
                gate.main()
            self.assertEqual(failed.exception.returncode, 17)

    def test_missing_counterfactual_data_fails_quick(self):
        with (tempfile.TemporaryDirectory() as td,
              patch.multiple(gate, ROOT=Path(td), check_vcd_monotonic=Mock(), check_m22_soundness=Mock(),
                             check_m06_write_instance=Mock(), check_diamond=Mock()),
              patch.object(gate.shutil, 'which', return_value='/available'),
              patch.object(gate.sys, 'argv', ['witness_gate.py', 'quick']),
              self.assertRaisesRegex(AssertionError, 'Missing PicoRV32 counterfactual inputs')):
            gate.main()
