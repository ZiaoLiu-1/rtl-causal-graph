"""Unit tests for copy-on-write workspace Relate store & workflow API (E3.3, M4.1, M7.1, F2)."""
import hashlib
import shutil
import sys
import tempfile
import unittest
from contextlib import closing
from time import perf_counter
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

    def test_m06_cluster_duplicates_preserve_exact_overlap(self):
        case = 'picorv32-m06'
        source = ROOT / 'stores' / f'{case}.rl'
        state = workspace_store.get_workflow_state(case, source)
        obs_ids = next(row['obs_ids'] for row in state['dv_clusters'] if row['fail_count'] == 68)
        self.assertEqual(len(set(obs_ids)), 68)
        first, second = obs_ids[:2]

        def file(ids, title):
            return workspace_store.create_bug(case, source, {
                'actor': 'dv_tester', 'role': 'DV', 'title': title, 'obs_ids': ids,
            })

        self.assertEqual(file(obs_ids, 'Entire cluster')['bug']['id'], 'BUG-1')
        workspace = workspace_store.workspace_store_path(case, source)
        workspace_sha = _sha256(workspace)
        start = perf_counter()
        exact = workspace_store.find_duplicate_bugs(case, source, obs_ids)
        elapsed = perf_counter() - start
        self.assertLess(elapsed, 5, f'68-observation duplicate check took {elapsed:.3f}s')
        self.assertEqual(_sha256(workspace), workspace_sha)
        self.assertEqual([(d['bug_id'], d['overlap_count'], d['overlap_obs_ids']) for d in exact],
                         [('BUG-1', 68, sorted(obs_ids))])
        self.assertGreater(exact[0]['shared_sites'], 0)
        subset = workspace_store.find_duplicate_bugs(case, source, [first, second, first])
        self.assertEqual([(d['bug_id'], d['overlap_count'], d['overlap_obs_ids']) for d in subset],
                         [('BUG-1', 2, sorted([first, second]))])

        filed = file([first], 'Same site, different observation from the next lookup')
        self.assertEqual(filed['bug']['id'], 'BUG-2')
        self.assertEqual(filed['possible_duplicates'][0]['overlap_obs_ids'], [first])
        site_only = workspace_store.find_duplicate_bugs(case, source, [second])
        by_id = {row['bug_id']: row for row in site_only}
        self.assertEqual(by_id['BUG-1']['overlap_obs_ids'], [second])
        self.assertEqual(by_id['BUG-2']['overlap_count'], 0)
        self.assertEqual(by_id['BUG-2']['overlap_obs_ids'], [])
        self.assertGreater(by_id['BUG-2']['shared_sites'], 0)

        with closing(workspace_store._require_relate().connect(str(workspace), read_only=True)) as db:
            no_site = workspace_store._q(db, """
                MATCH (o:Obs {fail: false}) RETURN o.id AS id ORDER BY o.n LIMIT 1
            """)[0]['id']
        self.assertEqual(workspace_store.find_duplicate_bugs(case, source, [no_site]), [])
        self.assertEqual(file([no_site], 'Disjoint observation')['possible_duplicates'], [])
        direct_only = workspace_store.find_duplicate_bugs(case, source, [no_site])
        self.assertEqual([(d['bug_id'], d['shared_sites'], d['overlap_obs_ids']) for d in direct_only],
                         [('BUG-3', 0, [no_site])])
        self.assertEqual({d['bug_id'] for d in workspace_store.find_duplicate_bugs(case, source, [second])},
                         {'BUG-1', 'BUG-2'})
        print(f'm06 duplicate check: {elapsed:.3f}s, 68 exact observations, '
              f'{exact[0]["shared_sites"]} shared lines', flush=True)

    def test_m06_duplicate_match_kinds(self):
        case = 'picorv32-m06'
        source = ROOT / 'stores' / f'{case}.rl'
        state = workspace_store.get_workflow_state(case, source)
        cluster = next(row['obs_ids'] for row in state['dv_clusters'] if row['fail_count'] == 68)

        def file(ids):
            return workspace_store.create_bug(case, source, {
                'actor': 'dv_tester', 'role': 'DV', 'title': 'Duplicate kind', 'obs_ids': ids,
            })

        cluster_bug = file(cluster)['bug']['id']
        single_bug = file(cluster[:1])['bug']['id']
        workspace = workspace_store.workspace_store_path(case, source)
        with closing(workspace_store._require_relate().connect(str(workspace), read_only=True)) as db:
            passing = workspace_store._q(db, """
                MATCH (o:Obs {fail: false}) RETURN o.id AS id ORDER BY o.n LIMIT 1
            """)[0]['id']
        passing_bug = file([passing])['bug']['id']

        for ids, bug_id, kinds, overlap in (
            (cluster, cluster_bug, ['same_observations', 'shared_upstream_site'], 68),
            ([passing], passing_bug, ['same_observations'], 1),
            (cluster[1:2], single_bug, ['shared_upstream_site'], 0),
        ):
            for operation, rows in (
                ('lookup', workspace_store.find_duplicate_bugs(case, source, ids)),
                ('file', file(ids)['possible_duplicates']),
            ):
                with self.subTest(kinds=kinds, operation=operation):
                    match = next(row for row in rows if row['bug_id'] == bug_id)
                    self.assertEqual(match['overlap_count'], overlap)
                    self.assertEqual(match.get('match_kinds'), kinds)

    def test_duplicate_shared_site_matches_previous_cypher(self):
        case = 'picorv32-m01'
        ids = ['p03_branches:trap:172', 'p03_branches:mem_addr:174']
        workspace_store.create_bug(case, self.src_m01, {
            'actor': 'dv_tester', 'role': 'DV', 'title': 'Archive mismatch', 'obs_ids': ids,
        })
        workspace = workspace_store.workspace_store_path(case, self.src_m01)
        keys = ('bug_id', 'title', 'status', 'shared_sites')
        with closing(workspace_store._require_relate().connect(str(workspace), read_only=True)) as db:
            for selected in (ids, ['p03_branches:mem_valid:174']):
                old = workspace_store._q(db, """
                    MATCH (o1:Obs)-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY]->*(e1:Event)-[:AT]->(l:Line)
                    WHERE o1.id IN $obs_ids AND e1.delta = 'different'
                    MATCH (b:Bug)-[:EVIDENCED_BY]->(o2:Obs)-[:ROOT_EVENT]->(:Event)-[:CAUSED_BY]->*(e2:Event)-[:AT]->(l)
                    WHERE b.status IN ['filed', 'confirmed', 'fixed_unverified'] AND e2.delta = 'different'
                    RETURN DISTINCT b.id AS bug_id, b.title AS title, b.status AS status,
                                    count(DISTINCT l) AS shared_sites
                    ORDER BY shared_sites DESC, b.id ASC
                """, {'obs_ids': selected})
                self.assertTrue(old)
                actual = workspace_store._find_duplicate_bugs_in_db(db, selected)
                self.assertEqual([{key: row[key] for key in keys} for row in actual], old)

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

        # Client-supplied verified claim (server_verified=False) MUST stay fixed_unverified!
        fx_spoof = workspace_store.create_fix_and_run('picorv32-m01', self.src_m01, {
            'bug_id': 'BUG-1',
            'summary': 'Unverified client claim',
            'patch_diff': '- bad\n+ good',
            'rtl_sha': '2' * 64,
            'actor': 'rtl_bob',
            'role': 'RTL',
            'total_obs': 886,
            'fail_obs': 0,
            'passed': True,
        }, server_verified=False)
        self.assertEqual(fx_spoof['bug_status'], 'fixed_unverified')

        # Positive fix via internal server regression engine (server_verified=True): 0 failures verifies Bug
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
        }, server_verified=True)
        self.assertEqual(fx_ok['bug_status'], 'verified')

        # Verify evidence digest and shipped store are 100% immutable!
        post = workspace_store.get_workflow_state('picorv32-m01', self.src_m01)
        self.assertTrue(post['workspace_exists'])
        self.assertEqual(post['evidence_digest']['sha256'], pre_ev_sha)
        self.assertEqual(len(post['bugs']), 2)
        self.assertEqual(len(post['verdicts']), 1)
        self.assertEqual(len(post['counterfactuals']), 1)
        self.assertEqual(len(post['fixes']), 3)
        self.assertTrue(any(r['kind'] == 'archived_suite' and r['revision_id'] for r in post['runs']))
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

    def test_multi_probe_rehydration_preserves_canonical_ids(self):
        def mk_delta(tname):
            return {
                'test': tname,
                'fail_count': 1,
                'pass_count': 1,
                'obs': [
                    [0, f'{tname}:trap:10', tname, 'r', 'trap', '0x0', 10, 11, 10, 100.0, '0x0', '0x0', False],
                    [1, f'{tname}:mem_addr:12', tname, 'r', 'mem_addr', '0x4', 12, 13, 12, 120.0, '0x10', '0x14', True],
                ],
                'events': [
                    [0, 1, 'pin_mismatch', 'mem_addr', 12, 120.0, 12, '0x14', '0x10', '0x10', 0, '0xffffffff', '0x10', 'different'],
                ],
                'root': [[1, 0]],
                'caused': [],
                'at': [],
                'touch': [],
                'wave': {'cols': ['test', 'edge', 'rel_edge', 'time_ns'], 'rows': [[tname, 12, 12, 120.0]]},
                'passing_line_increments': [],
            }

        p1 = workspace_store.append_probe_to_workspace('picorv32-m01', self.src_m01, mk_delta('probe_a'), {'asm': 'ebreak'})
        self.assertFalse(p1['deduplicated'])
        self.assertEqual(p1['delta']['obs'][0][0], 886)
        self.assertEqual(p1['delta']['obs'][1][0], 887)

        # Idempotent retry must return exact persisted canonical IDs
        p1_dup = workspace_store.append_probe_to_workspace('picorv32-m01', self.src_m01, mk_delta('probe_a'), {'asm': 'ebreak'})
        self.assertTrue(p1_dup['deduplicated'])
        self.assertEqual(p1_dup['delta']['obs'][1][0], 887)

        p2 = workspace_store.append_probe_to_workspace('picorv32-m01', self.src_m01, mk_delta('probe_b'), {'asm': 'ebreak'})
        self.assertFalse(p2['deduplicated'])
        self.assertEqual(p2['delta']['obs'][0][0], 888)
        self.assertEqual(p2['delta']['obs'][1][0], 889)

        state = workspace_store.get_workflow_state('picorv32-m01', self.src_m01, include_probes=True)
        self.assertEqual(state['counts']['total_tests'], 9)
        self.assertEqual(state['counts']['total_obs'], 890)
        self.assertEqual([p['test'] for p in state['probes']], ['probe_a', 'probe_b'])
        self.assertEqual(state['probes'][0]['delta']['obs'][1][0], 887)
        self.assertEqual(state['probes'][1]['delta']['obs'][1][0], 889)
        self.assertEqual(workspace_store.list_active_workspace_cases({'picorv32-m01': self.src_m01}), ['picorv32-m01'])

    def test_legacy_probe_reconstruction_recovers_passing_reads(self):
        import relate
        delta = {
            'test': 'legacy_probe',
            'fail_count': 1,
            'pass_count': 1,
            'obs': [
                [0, 'legacy_probe:trap:10', 'legacy_probe', 'r', 'trap', '0x0', 10, 11, 10, 100.0, '0x0', '0x0', False],
                [1, 'legacy_probe:mem_addr:12', 'legacy_probe', 'r', 'mem_addr', '0x4', 12, 13, 12, 120.0, '0x10', '0x14', True],
            ],
            'events': [
                [0, 1, 'pin_mismatch', 'mem_addr', 12, 120.0, 12, '0x14', '0x10', '0x10', 0, '0xffffffff', '0x10', 'different'],
            ],
            'root': [[1, 0]],
            'caused': [],
            'at': [],
            'touch': [],
            'wave': {'cols': ['test', 'edge', 'rel_edge', 'time_ns'], 'rows': [['legacy_probe', 12, 12, 120.0]]},
            'passing_line_increments': [[10, 5], [12, 7]],
        }
        workspace_store.append_probe_to_workspace('picorv32-m01', self.src_m01, delta, {'asm': 'ebreak'})
        # Simulate a legacy workspace written before delta_json existed
        ws = workspace_store.workspace_store_path('picorv32-m01', self.src_m01)
        db = relate.connect(str(ws))
        try:
            list(db.execute("MATCH (r:Run {test: 'legacy_probe'}) REMOVE r.delta_json"))
        finally:
            db.close()
        state = workspace_store.get_workflow_state('picorv32-m01', self.src_m01, include_probes=True)
        self.assertEqual(len(state['probes']), 1)
        self.assertEqual(state['probes'][0]['delta']['passing_line_increments'], [[10, 5], [12, 7]])

        # Deduplicated retry of the legacy probe must also return recovered passing reads
        retry = workspace_store.append_probe_to_workspace('picorv32-m01', self.src_m01, delta, {'asm': 'ebreak'})
        self.assertTrue(retry['deduplicated'])
        self.assertEqual(retry['delta']['passing_line_increments'], [[10, 5], [12, 7]])

        # Two legacy probes without delta_json must still recover aggregate passing reads across lines
        delta2 = dict(delta, test='legacy_probe_2', obs=[
            [0, 'legacy_probe_2:trap:10', 'legacy_probe_2', 'r', 'trap', '0x0', 10, 11, 10, 100.0, '0x0', '0x0', False],
            [1, 'legacy_probe_2:mem_addr:12', 'legacy_probe_2', 'r', 'mem_addr', '0x4', 12, 13, 12, 120.0, '0x10', '0x14', True],
        ], wave={'cols': ['test', 'edge', 'rel_edge', 'time_ns'], 'rows': [['legacy_probe_2', 12, 12, 120.0]]},
            passing_line_increments=[[10, 3], [15, 4]])
        workspace_store.append_probe_to_workspace('picorv32-m01', self.src_m01, delta2, {'asm': 'ebreak'})
        db = relate.connect(str(ws))
        try:
            list(db.execute("MATCH (r:Run {test: 'legacy_probe_2'}) REMOVE r.delta_json"))
        finally:
            db.close()
        state2 = workspace_store.get_workflow_state('picorv32-m01', self.src_m01, include_probes=True)
        self.assertEqual(len(state2['probes']), 2)
        total_rec = {}
        for p in state2['probes']:
            for ln, inc in p['delta'].get('passing_line_increments') or []:
                total_rec[ln] = total_rec.get(ln, 0) + inc
        self.assertEqual(total_rec, {10: 8, 12: 7, 15: 4})

    def test_dv_clusters_are_rtl_free_and_seed_demo_bug_links_cluster(self):
        import json as _json
        import re as _re
        st = workspace_store.get_workflow_state('picorv32-m01', self.src_m01)
        self.assertFalse(st['workspace_exists'])
        clusters = st['dv_clusters']
        self.assertGreaterEqual(len(clusters), 1)
        blob = _json.dumps(clusters)
        self.assertIsNone(_re.search(r'\bL\d{2,4}\b', blob))
        for sig in ('pc', 'rdata', 'state', 'instr_blt', 'reg_out', 'cpu_state'):
            self.assertIsNone(_re.search(rf'\b{sig}\b', blob, _re.I), f'Leaked internal signal {sig} in dv_clusters')

        seeded = workspace_store.seed_demo_bug('picorv32-m01', self.src_m01)
        self.assertTrue(seeded['ok'])
        bug = seeded['bug']
        self.assertEqual(bug['role'], 'DV')
        self.assertEqual(set(bug['obs_ids']), set(clusters[0]['obs_ids']))
        self.assertIn('cd examples/picorv32/cases/m01/p03_branches && yosys -q -s run.ys', bug['replay_command'])
        dups = workspace_store.find_duplicate_bugs('picorv32-m01', self.src_m01, [clusters[0]['obs_ids'][0]])
        self.assertTrue(any(d['bug_id'] == bug['id'] for d in dups))

    def test_custom_store_renamed_as_bundled_never_inherits_bundled_provenance(self):
        import shlex
        import shutil
        import tempfile
        with tempfile.TemporaryDirectory() as tmpd:
            # Copy m01 store to an external path WITH SPACES named DV handoff/picorv32-m06.rl (Codex E4.1 + quoting control!)
            spaced_dir = Path(tmpd) / 'DV handoff'
            spaced_dir.mkdir(parents=True, exist_ok=True)
            renamed = spaced_dir / 'picorv32-m06.rl'
            shutil.copy2(self.src_m01, renamed)
            try:
                st = workspace_store.get_workflow_state('picorv32-m06', renamed)
                rev = st['default_revision']
                self.assertTrue(rev.get('is_custom'))
                self.assertEqual(rev['rtl_sha'], '')
                self.assertIn('Custom .rl store', rev['oracle'])
                self.assertIn('--store', rev['replay_command'])
                self.assertNotIn('78add3a1', rev['id'])
                self.assertNotIn('run.ys', rev['replay_command'])
                # Shell-quoted path with spaces must parse back to exact resolved path in shlex.split!
                argv = shlex.split(rev['replay_command'])
                self.assertEqual(argv[-1], str(renamed.resolve()))

                # Filing a bug against the renamed external store must persist identical rev-custom-* ID & quoted command
                obs0 = st['dv_clusters'][0]['obs_ids'][0]
                created = workspace_store.create_bug('picorv32-m06', renamed, {
                    'title': 'Custom store test bug',
                    'obs_ids': [obs0],
                    'actor': 'dv_custom',
                    'role': 'DV',
                })
                self.assertTrue(created['ok'])
                self.assertIn('Custom .rl store', created['bug']['oracle'])
                self.assertEqual(shlex.split(created['bug']['replay_command'])[-1], str(renamed.resolve()))
                st2 = workspace_store.get_workflow_state('picorv32-m06', renamed)
                self.assertEqual(st2['revisions'][0]['rtl_sha'], '')
                self.assertEqual(st2['revisions'][0]['id'], rev['id'])
            finally:
                workspace_store.reset_workspace_store('picorv32-m06', renamed)


if __name__ == '__main__':
    unittest.main()
