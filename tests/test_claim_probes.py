"""Adversarial claims against the Claim Validator on the m06 case: every probe must be rejected.

The probes come from the reviewer's probe script (out/B/scripts/probe_claims.py and its log
out/B/logs/claim-probes.txt). Its positive controls are not probes and are covered by
test_claim_validator.py; here only the claims that must NOT be supported are asserted, with the
exact (status, reason) that was observed. The shipped m06 store is only opened read-only.
"""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'agent'))
import claim_validator as validator
import workspace_store as ws


CASE = 'picorv32-m06'
BASE = ws.ROOT / 'stores' / f'{CASE}.rl'
OBS = 'p03_branches:mem_addr:122'
OTHER_OBS = 'p03_branches:mem_addr:126'   # another m06 observation
OTHER_EVENT = 227                          # first event number of OTHER_OBS
ROOT_EVENT, HOP_EVENT = 0, 1               # OBS root (pin_mismatch) and its CAUSED_BY child
VALUE, GOLDEN = '0x00000004', '0x00000014'
CLAIM = {
    'kind': 'event_value', 'case_id': CASE, 'revision_sha': validator.ARCHIVES[CASE][1],
    'run_id': f'run-archived-{CASE}', 'obs_id': OBS, 'event_n': ROOT_EVENT,
    'field': 'value', 'value': VALUE,
}


def path_claim(event_n, path):
    base = {k: v for k, v in CLAIM.items() if k not in ('field', 'value')}
    return {**base, 'kind': 'upstream_path', 'event_n': event_n, 'path': path}


class ClaimProbeTests(unittest.TestCase):
    def setUp(self):
        ws._require_relate()
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.object(ws, 'WORKSPACE_DIR', Path(temp)))
        self.before = ws._sha256_file(BASE)

    def tearDown(self):
        self.assertEqual(ws._sha256_file(BASE), self.before)

    def verdict(self, claim):
        res = validator.validate(CASE, BASE, claim)
        self.assertNotEqual(res['status'], 'supported', claim)
        return res['status'], res['reason']

    def test_control_true_claim_is_supported(self):
        res = validator.validate(CASE, BASE, CLAIM)
        self.assertEqual((res['status'], res['reason']), ('supported', 'VALUE_MATCH'))

    def test_value_probes(self):
        probes = [
            ('golden value claimed as DUT value', {'value': GOLDEN},
             ('contradicted', 'VALUE_MISMATCH')),
            ('value wider than the signal', {'value': '0x1' + '0' * 12},
             ('insufficient_evidence', 'WIDTH_OR_PHASE_UNVERIFIED')),
            ('x digits', {'value': '0xxxxxxxxx'},
             ('insufficient_evidence', 'INDETERMINATE_VALUE')),
            ('event of this obs cited under another obs', {'obs_id': OTHER_OBS},
             ('insufficient_evidence', 'EVENT_UNVERIFIED')),
            ('event of another obs cited under this obs', {'event_n': OTHER_EVENT},
             ('insufficient_evidence', 'EVENT_UNVERIFIED')),
            ('wrong run id', {'run_id': 'run-archived-picorv32-m01'},
             ('insufficient_evidence', 'SCOPE_UNVERIFIED')),
            ('boolean event number', {'event_n': True},
             ('insufficient_evidence', 'INVALID_CLAIM')),
        ]
        for name, change, expected in probes:
            with self.subTest(name):
                self.assertEqual(self.verdict({**CLAIM, **change}), expected)

    def test_path_probes(self):
        probes = [
            ('empty path', path_claim(ROOT_EVENT, []),
             ('insufficient_evidence', 'INVALID_PATH')),
            ('reversed hop', path_claim(ROOT_EVENT, [HOP_EVENT, ROOT_EVENT]),
             ('contradicted', 'ROOT_MISMATCH')),
            ('duplicated node', path_claim(HOP_EVENT, [ROOT_EVENT, ROOT_EVENT, HOP_EVENT]),
             ('contradicted', 'HOP_MISMATCH')),
            ('wrong edge role', path_claim(HOP_EVENT, [ROOT_EVENT, {'event_n': HOP_EVENT, 'roles': ['nonexistent']}]),
             ('contradicted', 'EDGE_ROLE_MISMATCH')),
            ('skipped hop through another obs event', path_claim(HOP_EVENT, [ROOT_EVENT, OTHER_EVENT, HOP_EVENT]),
             ('contradicted', 'HOP_MISMATCH')),
            ('path ending in another obs event', path_claim(OTHER_EVENT, [ROOT_EVENT, OTHER_EVENT]),
             ('contradicted', 'HOP_MISMATCH')),
        ]
        for name, claim, expected in probes:
            with self.subTest(name):
                self.assertEqual(self.verdict(claim), expected)


if __name__ == '__main__':
    unittest.main()
