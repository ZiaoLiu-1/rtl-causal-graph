import re
import subprocess
import tempfile
import unittest
from pathlib import Path


REPO = Path(__file__).resolve().parents[1]
WEB = REPO / "web"
NOTICES = "licenses/THIRD_PARTY_NOTICES.md"
NOTICE_FILES = (
    NOTICES,
    "licenses/framer-motion-12.43.0/LICENSE.md",
    "licenses/lucide-react-0.475.0/LICENSE",
    "licenses/motion-dom-12.43.0/LICENSE.md",
    "licenses/motion-utils-12.39.0/LICENSE.md",
    "licenses/react-19.3.1/LICENSE",
    "licenses/react-dom-19.3.1/LICENSE",
    "licenses/scheduler-0.28.0/LICENSE",
    "vendor/relate/LICENSE",
    "vendor/relate/THIRDPARTY-NOTICES.md",
)


class PagesTreeTest(unittest.TestCase):
    def test_published_license_matches_root_license(self):
        self.assertEqual((WEB / "LICENSE.txt").read_bytes(), (REPO / "LICENSE").read_bytes())

    def test_notice_links_resolve_inside_web(self):
        notices = WEB / NOTICES
        targets = re.findall(r"\]\(([^)#:]+)\)", notices.read_text(encoding="utf-8"))
        self.assertTrue(targets)
        for target in targets:
            with self.subTest(target=target):
                path = (notices.parent / target).resolve()
                self.assertTrue(path.is_relative_to(WEB.resolve()))
                self.assertTrue(path.is_file())

    def test_build_pages_tree(self):
        with tempfile.TemporaryDirectory() as tempdir:
            site = Path(tempdir) / "site"
            result = subprocess.run(
                ["bash", "scripts/build-pages.sh", str(site)],
                cwd=REPO,
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            for file in (
                "index.html", "media/m06-live-claim-check.mp4", ".nojekyll", "LICENSE", "LICENSE.txt",
                "vendor/relate/relate_bg.wasm", *NOTICE_FILES,
            ):
                with self.subTest(file=file):
                    self.assertTrue((site / file).is_file())
            self.assertEqual((site / "LICENSE").read_bytes(), (REPO / "LICENSE").read_bytes())
            self.assertEqual((site / "media/m06-live-claim-check.mp4").read_bytes(), (REPO / "docs/media/m06-live-claim-check.mp4").read_bytes())
            self.assertRegex(result.stdout, r"(?m)^git-tree: [0-9a-f]{40}$")
            self.assertRegex(result.stdout, r"(?m)^manifest-sha256: [0-9a-f]{64}$")
            self.assertTrue((Path(tempdir) / "site.sha256").is_file())
            self.assertFalse(any(path.is_file() for path in site.rglob("*.rl")))
            self.assertFalse(any(path.is_dir() for path in site.rglob("tests")))
        self.assertFalse(Path(tempdir).exists())

    def test_build_is_reproducible(self):
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            digests = []
            for tempdir in (first, second):
                result = subprocess.run(
                    ["bash", "scripts/build-pages.sh", str(Path(tempdir) / "site")],
                    cwd=REPO,
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                values = re.findall(
                    r"(?m)^(?:git-tree|manifest-sha256): ([0-9a-f]+)$", result.stdout
                )
                self.assertEqual(len(values), 2, result.stdout)
                digests.append(values)
            self.assertEqual(*digests)
