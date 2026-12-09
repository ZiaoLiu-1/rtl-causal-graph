"""Model API failures reach the page as a ModelError message, not as a 400 or a stack trace."""
import io
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'agent'))
import server  # noqa: E402


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class ModelErrorTests(unittest.TestCase):
    def call(self, **urlopen):
        with patch.dict(os.environ, {'OPENAI_API_KEY': 'test-key-not-real'}), \
                patch.object(server.urllib.request, 'urlopen', **urlopen):
            return server.responses_call({'model': 'm', 'input': []})

    def test_non_json_reply(self):
        with self.assertRaisesRegex(server.ModelError, 'not JSON'):
            self.call(return_value=FakeResponse(b'<html>bad gateway</html>'))

    def test_read_timeout(self):
        with self.assertRaisesRegex(server.ModelError, 'did not answer'):
            self.call(side_effect=TimeoutError('The read operation timed out'))

    def test_json_reply(self):
        self.assertEqual(self.call(return_value=FakeResponse(b'{"output": []}')), {'output': []})


if __name__ == '__main__':
    unittest.main()
