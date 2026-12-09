"""The default model must not be a retired one, and every place that names it must agree."""
import os
from pathlib import Path
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parent.parent
DEFAULT = 'gpt-6.2-sol'
RETIRED = 'gpt-5-mini'


class ModelDefaultTests(unittest.TestCase):
    def model(self, **env):
        # A fresh interpreter, so this test never reloads the server module other tests use.
        clean = {k: v for k, v in os.environ.items() if k not in ('OPENAI_MODEL', 'OPENAI_API_KEY')}
        out = subprocess.run([sys.executable, '-c', 'import server; print(server.MODEL)'],
                             cwd=ROOT / 'agent', env={**clean, **env}, capture_output=True, text=True, check=True)
        return out.stdout.strip().splitlines()[-1]

    def test_server_default(self):
        self.assertEqual(self.model(), DEFAULT)
        self.assertEqual(self.model(OPENAI_MODEL=''), DEFAULT)
        self.assertEqual(self.model(OPENAI_MODEL='my-model'), 'my-model')

    def test_config_and_docs_agree(self):
        compose = (ROOT / 'docker-compose.yml').read_text()
        self.assertIn(f'OPENAI_MODEL=${{OPENAI_MODEL:-{DEFAULT}}}', compose)
        for doc in ('README.md', 'docs/USAGE.md'):
            self.assertIn(f'`{DEFAULT}`', (ROOT / doc).read_text(), doc)
        self.assertNotIn(f"'{RETIRED}'", (ROOT / 'agent' / 'server.py').read_text())

    def test_suggested_models_live_in_one_place(self):
        out = subprocess.run([sys.executable, '-c', 'import server; print(*server.SUGGESTED_MODELS)'],
                             cwd=ROOT / 'agent', capture_output=True, text=True, check=True)
        suggested = out.stdout.split()
        self.assertEqual(suggested[0], DEFAULT)
        # The page reads the list from /api/status; no frontend source names a model.
        for src in (ROOT / 'frontend' / 'src').rglob('*.js*'):
            text = src.read_text()
            for model in suggested:
                self.assertNotIn(model, text, src)


if __name__ == '__main__':
    unittest.main()
