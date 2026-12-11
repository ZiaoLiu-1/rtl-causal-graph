"""Read the recorded differences and input coverage from each shipped native store."""
import json
import unittest
from pathlib import Path

import relate

ROOT = Path(__file__).resolve().parents[1]


class RecordedDifferencesTest(unittest.TestCase):
    def test_recorded_inputs_by_observation(self):
        example = json.loads((ROOT / 'tests/recorded_differences.json').read_text())
        query = (ROOT / 'onboard/queries/recorded_differences.cypher').read_text()
        for case, checks in example['cases'].items():
            con = relate.connect(str(ROOT / 'stores' / (case + '.rl')), read_only=True)
            try:
                for obs, expected in checks.items():
                    with self.subTest(case=case, obs=obs):
                        rows = con.execute(query, {'obs': obs})
                        actual = [[row[column] for column in example['columns']] for row in rows]
                        self.assertEqual(actual, expected)
            finally:
                con.close()
