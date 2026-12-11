"""Check peer matches against native stores and single-field counterexamples."""
from contextlib import closing
from pathlib import Path
import unittest

import relate

ROOT = Path(__file__).resolve().parents[1]
QUERY = (ROOT / 'onboard/queries/compare_recorded_writes.cypher').read_text()


class CompareRecordedWritesTest(unittest.TestCase):
    def test_check_with_its_own_recorded_inputs(self):
        with closing(relate.connect(str(ROOT / 'stores/picorv32-m01.rl'), read_only=True)) as con:
            source = 'p03_branches:mem_addr:174'
            other = 'p03_branches:trap:172'
            self.assertEqual([dict(row) for row in con.execute(QUERY, {'obs': source})], [{
                'other_check': other, 'signal': 'cpu_state', 'edge': 171, 'line': 1623,
                'inputs': 0, 'peer_inputs': 58, 'selected_event': 953, 'other_event': 1,
            }])
            self.assertEqual(list(con.execute(QUERY, {'obs': other})), [])

    def test_only_compatible_failed_checks_and_keep_ties(self):
        fixture = (ROOT / 'tests/comparable_writes_fixture.cypher').read_text()
        with closing(relate.connect(':memory:')) as con:
            con.execute(fixture, {'numeric_owner': False})
            rows = list(con.execute(QUERY, {'obs': 'selected'}))
            self.assertEqual([row['other_check'] for row in rows], ['peer-a', 'peer-b'])
            con.execute("MATCH (w:Event {kind:'assign'}) REMOVE w.pre_value")
            self.assertEqual(list(con.execute(QUERY, {'obs': 'selected'})), [])
