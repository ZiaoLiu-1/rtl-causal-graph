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
                "assets/landing.css", "assets/scope.css", "assets/scope.js", "favicon.svg",
                "vendor/relate/relate_bg.wasm", *NOTICE_FILES,
            ):
                with self.subTest(file=file):
                    self.assertTrue((site / file).is_file())
            # Landing assets are served from the same tree under the Pages project subpath.
            index = (site / "index.html").read_text(encoding="utf-8")
            for asset in ("landing.css", "scope.css", "scope.js"):
                with self.subTest(landing_asset=asset):
                    self.assertIn("assets/" + asset, index)
            for filename in ("landing.css", "scope.css"):
                stylesheet = site / "assets" / filename
                css_urls = re.findall(r"""url\(\s*['"]?([^)'"\s]+)['"]?\s*\)""", stylesheet.read_text())
                for url in css_urls:
                    with self.subTest(stylesheet=filename, url=url):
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

        embedded = re.search(r"<script[^>]*data-scope-samples[^>]*>(.*?)</script>", index, re.DOTALL)
        self.assertIsNotNone(embedded)
        samples = json.loads(embedded.group(1))
        edges = list(range(119, 124))
        captured = {row["edge"]: row for row in rows("wave") if row["test"] == "p03_branches"}
        expected = []
        for edge in edges:
            row = captured[edge]
            expected.append({
                "edge": edge,
                "time_ns": row["time_ns"],
                "mem_valid": int(row["mem_valid"], 16),
                "actual": f"0x{int(row['mem_addr'], 16):02x}",
                "reference": f"0x{int(row['exp_mem_addr'], 16):02x}",
            })
        self.assertEqual(samples, expected)

        scale = re.search(r'<div class="scope-scale"[^>]*>(.*?)</div>', index, re.DOTALL)
        self.assertIsNotNone(scale)
        self.assertEqual(re.findall(r">E(\d+)<", scale.group(1)), [str(edge) for edge in edges])
        self.assertIn('class="is-current">E122<', scale.group(1))
        for name in ("actual", "reference"):
            before, after = (samples[n][name] for n in (0, 3))
            self.assertEqual([s[name] for s in samples], [before] * 3 + [after] * 2)
            for suffix, value in (("before", before), ("after", after)):
                self.assertIn(f'class="scope-{name[0]}-{suffix}">{value}<', index)
            self.assertIn(f'data-scope-{name}>{after}<', index)
        self.assertIn('data-scope-time>E122 · 1210 ns<', index)
        self.assertRegex(index, r'<input[^>]*class="scope-slider"[^>]*min="119" max="123" step="1" value="122"')
        chart = re.search(r'<svg\b[^>]*\bid="m06-waveform".*?</svg>', index, re.DOTALL)
        self.assertIsNotNone(chart)
        svg = ElementTree.fromstring(chart.group())
        self.assertEqual([s["mem_valid"] for s in samples], [1, 1, 0, 1, 1])
        self.assertEqual(svg.find(".//path[@class='scope-valid-line']").get("d"), "M0 9H400V22H600V9H1000")

        failure = next(r for r in rows("obs") if r["id"] == "p03_branches:mem_addr:122")
        write = next(r for r in rows("events") if r["obs"] == failure["n"] and
                     r["signal"] == "reg_out" and r["edge"] == 121 and r["kind"] == "assign")
        self.assertTrue(failure["fail"])
        initial = samples[edges.index(failure["start_edge"])]
        xor = int(initial["actual"], 16) ^ int(initial["reference"], 16)
        self.assertEqual(xor, int(failure["diff_mask"], 16))
        mask = re.search(r'<span class="scope-bits"[^>]*>(.*?)</span>', index)
        self.assertIsNotNone(mask)
        self.assertEqual("".join(re.findall(r"<i[^>]*>([01])</i>", mask.group(1))), f"{xor & 0xff:08b}")
        self.assertEqual(int(write["value"], 16), int(failure["actual"], 16))
        self.assertIn(1806, [r["l"] for r in rows("at") if r["e"] == write["n"]])
        self.assertRegex(html.unescape(index), r'href="\?app=1&case=picorv32-m06&view=debug&obsId=p03_branches%3Amem_addr%3A122"')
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
