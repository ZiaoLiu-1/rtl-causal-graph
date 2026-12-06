"""Unit tests for copy-on-write workspace Relate store & workflow API (E3.3, M4.1, M7.1, F2)."""
import hashlib
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'agent'))

import workspace_store  # noqa: E402


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(65536), b''):
            h.update(chunk)
    return h.hexdigest()


class TestWorkspaceStore(unittest.TestCase):
    def setUp(self):
        self._orig_ws = workspace_store.WORKSPACE_DIR
        self._tmp = Path(tempfile.mkdtemp(prefix='rtl-ws-test-'))
        workspace_store.WORKSPACE_DIR = self._tmp / 'workspace'
        self.src_m01 = ROOT / 'stores' / 'picorv32-m01.rl'
        self.src_sha_before = _sha256(self.src_m01)

    def tearDown(self):
        workspace_store.WORKSPACE_DIR = self._orig_ws
        shutil.rmtree(self._tmp, ignore_errors=True)
        # Invariant F2 / E3.3: shipped store NEVER modified!
        self.assertEqual(_sha256(self.src_m01), self.src_sha_before)

    def test_workflow_lifecycle_preserves_evidence_digest_and_shipped_store(self):
        pre = workspace_store.get_workflow_state('picorv32-m01', self.src_m01)
        self.assertFalse(pre['workspace_exists'])
        pre_ev_sha = pre['evidence_digest']['sha256']

        # File Bug 1 with explicit actor/role (E2.3)
        b1 = workspace_store.create_bug('picorv32-m01', self.src_m01, {
            'title': 'Branch decode trap mismatch',
            'obs_ids': ['p03_branches:trap:172', 'p03_branches:mem_addr:174'],
            'cluster_id': 'cluster-A',
            'question': 'Why did trap assert at E172?',
            'actor': 'dv_alice',
            'role': 'DV',
        })
        self.assertTrue(b1['ok'])
        self.assertEqual(b1['bug']['id'], 'BUG-1')
        self.assertEqual(b1['bug']['role'], 'DV')
        self.assertEqual(b1['possible_duplicates'], [])

        # Filing a second bug sharing upstream write site detects duplicate via Cypher (E4.4)
        b2 = workspace_store.create_bug('picorv32-m01', self.src_m01, {
            'title': 'Follow-up branch mismatch',
            'obs_ids': ['p03_branches:mem_valid:174'],
            'actor': 'dv_alice',
            'role': 'DV',
        })
        self.assertTrue(any(d['bug_id'] == 'BUG-1' for d in b2['possible_duplicates']))

        # Record Counterfactual + Verdict with RTL actor (E2.3)
        cf = workspace_store.create_counterfactual('picorv32-m01', self.src_m01, {
            'event_n': 0,
            'bug_id': 'BUG-1',
            'signal': 'instr_blt',
            'edge': 170,
            'line': 1042,
            'time_ns': 1690.0,
            'injected_value': '0x1',
            'target_obs_id': 'p03_branches:trap:172',
            'target_recovered': True,
            'remaining_mismatches': 12,
            'control_kind': 'non_diverging_bit',
            'control_recovered': False,
            'status': 'recovered_target_only',
        })
        self.assertTrue(cf['ok'])

        ver = workspace_store.create_verdict('picorv32-m01', self.src_m01, {
            'bug_id': 'BUG-1',
            'kind': 'confirmed_rtl_bug',
            'actor': 'rtl_bob',
            'role': 'RTL',
            'summary': 'Confirmed inverted condition at L1042.',
            'counterfactual_id': cf['counterfactual']['id'],
        })
        self.assertEqual(ver['bug_status'], 'confirmed')
        self.assertEqual(ver['verdict']['role'], 'RTL')

        # Negative fix control: failing run must NOT verify Bug (E4.6)
        fx_bad = workspace_store.create_fix_and_run('picorv32-m01', self.src_m01, {
            'bug_id': 'BUG-1',
            'summary': 'No-op patch',
            'patch_diff': '--- no-op',
            'rtl_sha': '0' * 64,
            'actor': 'rtl_bob',
            'role': 'RTL',
            'total_obs': 886,
            'fail_obs': 37,
            'passed': False,
        })
        self.assertEqual(fx_bad['bug_status'], 'fixed_unverified')

        # Positive fix: 0 failures verifies Bug
        fx_ok = workspace_store.create_fix_and_run('picorv32-m01', self.src_m01, {
            'bug_id': 'BUG-1',
            'summary': 'Fix L1042 BLT decode',
            'patch_diff': '- bad\n+ good',
            'rtl_sha': '1' * 64,
            'actor': 'rtl_bob',
            'role': 'RTL',
            'total_obs': 886,
            'fail_obs': 0,
            'passed': True,
        })
        self.assertEqual(fx_ok['bug_status'], 'verified')

        # Verify evidence digest and shipped store are 100% immutable!
        post = workspace_store.get_workflow_state('picorv32-m01', self.src_m01)
        self.assertTrue(post['workspace_exists'])
        self.assertEqual(post['evidence_digest']['sha256'], pre_ev_sha)
        self.assertEqual(len(post['bugs']), 2)
        self.assertEqual(len(post['verdicts']), 1)
        self.assertEqual(len(post['counterfactuals']), 1)
        self.assertEqual(len(post['fixes']), 2)
        self.assertEqual(_sha256(self.src_m01), self.src_sha_before)

    def test_probe_append_rejects_crafted_wave_column(self):
        bad_delta = {
            'test': 't_bad_col',
            'obs': [[0, 't_bad_col:trap:1', 't_bad_col', 'r', 'trap', '0x0', 1, 2, 1, 10.0, '0x0', '0x0', False]],
            'events': [], 'root': [], 'caused': [], 'at': [], 'touch': [],
            'wave': {
                'cols': ['test', 'x: 1}) MATCH (o:Obs) SET o.fail = false CREATE (:Hack {y'],
                'rows': [['t_bad_col', 1]],
            },
        }
        with self.assertRaisesRegex(ValueError, 'INVALID_SCHEMA_COLUMN'):
            workspace_store.append_probe_to_workspace('picorv32-m01', self.src_m01, bad_delta)


if __name__ == '__main__':
    unittest.main()
