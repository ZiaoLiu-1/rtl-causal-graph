"""Check the labels in the independently simulated witness and its receipt."""
import io
import json
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

import witness_gate


class TestWitnessLabels(unittest.TestCase):
    def test_counterfactual_names_negative_controls(self):
        output = io.StringIO()
        receipts = []
        write_text = Path.write_text

        def capture_receipt(path, content):
            if path.name == 'counterfactual_receipts.json':
                receipts.append(json.loads(content))
                return len(content)
            return write_text(path, content)

        with patch.object(Path, 'write_text', capture_receipt), redirect_stdout(output):
            witness_gate.check_counterfactual_m06(write_receipt=True)

        receipt, = receipts
        self.assertNotIn('decoy', (output.getvalue() + json.dumps(receipt)).lower())
        self.assertIn('earlier-write negative control', output.getvalue())
        m06 = receipt['picorv32-m06']
        self.assertEqual(m06['earlier_write_negative_control_edge'], 120)
        self.assertEqual(m06['earlier_write_negative_control_ns'], 1190.0)
        self.assertIn('same_edge_other_bit_negative_control', [arm['id'] for arm in m06['arms']])
        self.assertIn('golden_bit_reproduces_failure', [arm['id'] for arm in m06['arms']])
