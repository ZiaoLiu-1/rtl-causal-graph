import hashlib
from contextlib import closing
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import relate

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'pipeline'))
from case_metadata import LINE_HINT, PUBLIC_FIELDS, REFERENCE_FIELDS
from mcp_blind import blind_snapshot


def digest(path):
    return hashlib.md5(path.read_bytes()).hexdigest()


class BlindSnapshotTests(unittest.TestCase):
    def test_check_only_preserves_each_original(self):
        for store in sorted((ROOT / 'stores').glob('*.rl')):
            with self.subTest(case=store.stem), tempfile.TemporaryDirectory(dir=ROOT) as directory:
                original = digest(store)
                result = subprocess.run(
                    [sys.executable, str(ROOT / 'pipeline/mcp_blind.py'), str(store), '--check-only'],
                    env={**os.environ, 'TMPDIR': directory}, capture_output=True, text=True)
                self.assertEqual(digest(store), original)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, '')
                self.assertEqual(list(Path(directory).iterdir()), [])

    def test_snapshot_projects_only_public_metadata_and_preserves_relationships(self):
        store = ROOT / 'stores/picorv32-m01.rl'
        with blind_snapshot(store) as snapshot:
            data = snapshot.read_bytes()
            for field in REFERENCE_FIELDS:
                self.assertNotIn(field.encode(), data)
            with closing(relate.connect(str(snapshot), read_only=True)) as db:
                row = next(iter(db.execute('MATCH (m:CaseMeta) RETURN properties(m) AS meta')))['meta']
                self.assertEqual(set(row), set(PUBLIC_FIELDS))
                self.assertFalse(LINE_HINT.search(row['name']))
                row_d = next(iter(db.execute("""
                    MATCH (:Obs {out: 'mem_valid', start_edge: 174})-[:ROOT_EVENT]->(p:Event)
                          -[:CAUSED_BY]->(h:Event {kind: 'hold'})-[:CAUSED_BY]->(d:Event)-[:AT]->(l:Line)
                    RETURN d.edge AS edge, l.no AS line LIMIT 1""")))
                self.assertEqual((row_d['edge'], row_d['line']), (173, 570))
        self.assertFalse(snapshot.exists())

    def test_missing_case_metadata_fails_closed(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            store = Path(directory) / 'empty.rl'
            with closing(relate.connect(str(store))) as db:
                db.execute('CREATE (:Line {no: 1})')
                db.commit()
            result = subprocess.run(
                [sys.executable, str(ROOT / 'pipeline/mcp_blind.py'), str(store), '--check-only'],
                env={**os.environ, 'TMPDIR': directory}, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, '')
            self.assertEqual(list(Path(directory).glob('rtl-graph-blind-*')), [])

    def test_custom_export_without_reference_removes_stale_sidecar(self):
        with tempfile.TemporaryDirectory(dir=ROOT) as directory:
            target = Path(directory) / 'custom.json'
            sidecar = target.with_suffix('.reveal.json')
            sidecar.write_text('{}')
            with blind_snapshot(ROOT / 'stores/picorv32-m01.rl') as clean:
                subprocess.run([sys.executable, str(ROOT / 'pipeline/export_web.py'), str(clean), str(target)],
                               capture_output=True, check=True)
            self.assertFalse(sidecar.exists())
            case = json.loads(target.read_text())['case']
            self.assertEqual(set(case), set(PUBLIC_FIELDS))
            self.assertFalse(LINE_HINT.search(case['name']))
