import gzip
import html
import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from xml.etree import ElementTree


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
                "assets/landing.css", "assets/rtl-chip.svg", "favicon.svg",
                "vendor/relate/relate_bg.wasm", *NOTICE_FILES,
            ):
                with self.subTest(file=file):
                    self.assertTrue((site / file).is_file())
            # Landing assets are served from the same tree under the Pages project subpath.
            index = (site / "index.html").read_text(encoding="utf-8")
            stylesheet = site / "assets/landing.css"
            self.assertIn("assets/landing.css", index)
            css_urls = re.findall(r"""url\(\s*['"]?([^)'"]+)['"]?\s*\)""", stylesheet.read_text())
            self.assertTrue(any(url.endswith("rtl-chip.svg") for url in css_urls))
            for url in css_urls:
                with self.subTest(landing_asset=url):
                    self.assertTrue((stylesheet.parent / url).is_file())
            for font in set(re.findall(r"fonts/[\w-]+\.woff2", index)):
                with self.subTest(font=font):
                    self.assertTrue((site / font).is_file())
            self.assertEqual((site / "LICENSE").read_bytes(), (REPO / "LICENSE").read_bytes())
            self.assertEqual((site / "media/m06-live-claim-check.mp4").read_bytes(), (REPO / "docs/media/m06-live-claim-check.mp4").read_bytes())
            self.assertRegex(result.stdout, r"(?m)^git-tree: [0-9a-f]{40}$")
            self.assertRegex(result.stdout, r"(?m)^manifest-sha256: [0-9a-f]{64}$")
            self.assertTrue((Path(tempdir) / "site.sha256").is_file())
            self.assertFalse(any(path.is_file() for path in site.rglob("*.rl")))
            self.assertFalse(any(path.is_dir() for path in site.rglob("tests")))
        self.assertFalse(Path(tempdir).exists())

    def test_landing_m06_waveform_and_source_match_the_case(self):
        index = (WEB / "index.html").read_text(encoding="utf-8")
        with gzip.open(WEB / "data/picorv32-m06.json.gz", "rt", encoding="utf-8") as archive:
            case = json.load(archive)

        def rows(name):
            table = case[name]
            return (dict(zip(table["cols"], values)) for values in table["rows"])

        chart = re.search(r'<svg\b[^>]*\bid="m06-waveform".*?</svg>', index, re.DOTALL)
        self.assertIsNotNone(chart)
        svg = ElementTree.fromstring(chart.group())
        # Each address-bus row labels two consecutive constant runs, across five samples.
        axis = [int(node.text) for node in svg.findall(".//g[@class='axis-label']/text")]
        labels = [node.text.strip() for node in svg.findall(".//g[@class='bus-values']/text")]
        self.assertEqual(axis, list(range(119, 124)))
        self.assertEqual(len(labels), 4)
        samples = {row["edge"]: row for row in rows("wave") if row["test"] == "p03_branches"}
        for signal, displayed in (("mem_addr", labels[:2]), ("exp_mem_addr", labels[2:])):
            with self.subTest(signal=signal):
                expected = [int(samples[edge][signal], 16) for edge in axis]
                before, after = (int(value, 16) for value in displayed)
                self.assertEqual([before] * 3 + [after] * 2, expected)

        code = re.search(r'<code\b[^>]*\bid="m06-source"[^>]*>(.*?)</code>', index, re.DOTALL)
        self.assertIsNotNone(code)
        displayed_source = html.unescape(re.sub(r"<[^>]+>", "", code.group(1)))
        source_line = next(row["text"] for row in rows("lines") if row["no"] == 1806)
        self.assertEqual(displayed_source.split(), source_line.split())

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
