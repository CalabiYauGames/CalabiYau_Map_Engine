"""Exercise publication and rollback against a temporary site on Linux."""
import hashlib
import io
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("deploy.sh").resolve()
LEGACY_HTML = b'<!doctype html>\r\n<html><head>\r\n<title>Legacy editor</title></head><body>legacy site</body></html>'
LEGACY_NOINDEX = b'<meta name="robots" content="noindex">'


class DeploymentTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.site = Path(self.temp.name) / "site"
        self.root = self.site / "klbqmap.miyo.wiki"
        for name in ("artifacts", "v1", "assets", ".well-known"):
            (self.root / name).mkdir(parents=True)
        self.preserved = {
            "artifacts/items-v1.json": b'{"items":[]}',
            "v1/assets/legacy.js": b"legacy bundle",
            "assets/old.js": b"old bundle",
            ".well-known/acme-token": b"certificate token",
            "404.html": b"custom error page",
        }
        for name, value in self.preserved.items():
            (self.root / name).parent.mkdir(parents=True, exist_ok=True)
            (self.root / name).write_bytes(value)
        (self.root / "index.html").write_bytes(b"old index")
        (self.root / "v1/index.html").write_bytes(LEGACY_HTML)
        self.archive = self.site / ".deploy/incoming/123-1.tar.gz"
        self.archive.parent.mkdir(parents=True)
        self.bin = Path(self.temp.name) / "bin"
        self.bin.mkdir()
        curl = self.bin / "curl"
        curl.write_text("""#!/usr/bin/env bash
printf 'Unexpected HTTP request\\n' >> "$TEST_SITE/../http-requests.log"
exit 99
""", encoding="utf-8")
        curl.chmod(0o755)
        self.real_mv = shutil.which("mv")
        mv = self.bin / "mv"
        mv.write_text("""#!/usr/bin/env bash
set -euo pipefail
source=${@: -2:1}
destination=${!#}
"$REAL_MV" "$@"
if [[ -n "$CORRUPT_FILE" && "$CORRUPT_FILE" != 'v1/index.html' &&
      "$source" == "$TEST_SITE/.index-deploy-"* && "$destination" == "$TEST_SITE/index.html" ]] ||
   [[ "$CORRUPT_FILE" == 'v1/index.html' &&
      "$source" == "$TEST_SITE/v1/.index-deploy-"* && "$destination" == "$TEST_SITE/v1/index.html" ]]; then
  printf 'corrupted file' > "$TEST_SITE/$CORRUPT_FILE"
fi
""", encoding="utf-8")
        mv.chmod(0o755)

    def package(self, extra=None):
        files = {
            "index.html": b'<script src="/assets/new.js"></script>',
            "guide.html": b'<h1>Map Engine Guide</h1>',
            "manifest.json": b'{"name":"Map Engine"}',
            "assets/new.js": b"new bundle",
            "map-engine-logo.png": b"logo",
            "map-engine-mark.png": b"mark",
            "robots.txt": b"User-agent: *\nAllow: /\n",
            "sitemap.xml": b'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"/>',
        }
        if extra:
            files.update(extra)
        with tarfile.open(self.archive, "w:gz") as archive:
            for name, data in files.items():
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                entry.mode = 0o644
                archive.addfile(entry, io.BytesIO(data))
        return hashlib.sha256(self.archive.read_bytes()).hexdigest()

    def deploy(self, checksum, corrupt_file=""):
        result = subprocess.run(
            ["bash", str(SCRIPT), str(self.root), "123-1", checksum],
            env={**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}",
                 "TEST_SITE": str(self.root), "REAL_MV": self.real_mv,
                 "CORRUPT_FILE": corrupt_file},
            text=True, capture_output=True, timeout=15,
        )
        self.assertFalse((self.site / "http-requests.log").exists(),
                         "Deployment must not make HTTP requests")
        return result

    def assert_preserved(self):
        for name, value in self.preserved.items():
            self.assertEqual((self.root / name).read_bytes(), value, name)

    def test_publish_preserves_existing_content(self):
        result = self.deploy(self.package())
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(b"new.js", (self.root / "index.html").read_bytes())
        self.assertEqual((self.root / "guide.html").read_bytes(), b'<h1>Map Engine Guide</h1>')
        self.assertEqual((self.root / "manifest.json").read_bytes(), b'{"name":"Map Engine"}')
        self.assertEqual((self.root / "assets/new.js").read_bytes(), b"new bundle")
        self.assertEqual((self.root / "map-engine-logo.png").read_bytes(), b"logo")
        self.assertEqual((self.root / "map-engine-mark.png").read_bytes(), b"mark")
        self.assertEqual((self.root / "robots.txt").read_bytes(), b"User-agent: *\nAllow: /\n")
        self.assertEqual((self.root / "sitemap.xml").read_bytes(),
                         b'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"/>')
        self.assertIn("files verified (HTTP not checked)", result.stdout)
        self.assertEqual((self.site / ".deploy/releases/123-1/previous-index.html").read_bytes(), b"old index")
        self.assertEqual((self.root / "v1/index.html").read_bytes(),
                         LEGACY_HTML.replace(b"<head>", b"<head>" + LEGACY_NOINDEX))
        self.assertEqual((self.site / ".deploy/releases/123-1/previous-v1-index.html").read_bytes(), LEGACY_HTML)
        self.assert_preserved()
        self.assertFalse(self.archive.exists())

    def test_legacy_index_directory_is_supported(self):
        legacy_root = self.site / "index"
        self.root.rename(legacy_root)
        self.root = legacy_root
        self.test_publish_preserves_existing_content()

    def assert_file_mismatch_rolls_back(self, name):
        result = self.deploy(self.package(), corrupt_file=name)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("restored the previous index", result.stderr)
        self.assertEqual((self.root / "index.html").read_bytes(), b"old index")
        self.assertEqual((self.root / "v1/index.html").read_bytes(), LEGACY_HTML)
        self.assert_preserved()
        self.assertTrue(self.archive.exists())

    def test_index_mismatch_restores_previous_index(self):
        self.assert_file_mismatch_rolls_back("index.html")

    def test_guide_mismatch_restores_previous_index(self):
        self.assert_file_mismatch_rolls_back("guide.html")

    def test_manifest_mismatch_restores_previous_index(self):
        self.assert_file_mismatch_rolls_back("manifest.json")

    def test_legacy_index_mismatch_restores_both_entry_pages(self):
        self.assert_file_mismatch_rolls_back("v1/index.html")

    def test_legacy_noindex_is_idempotent(self):
        legacy_index = self.root / "v1/index.html"
        marked_html = LEGACY_HTML.replace(b"<head>", b"<head>" + LEGACY_NOINDEX)
        legacy_index.write_bytes(marked_html)
        result = self.deploy(self.package())
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(legacy_index.read_bytes(), marked_html)
        self.assertFalse((self.site / ".deploy/releases/123-1/previous-v1-index.html").exists())

    def test_site_without_legacy_entry_can_still_publish(self):
        legacy_index = self.root / "v1/index.html"
        legacy_index.unlink()
        result = self.deploy(self.package())
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse(legacy_index.exists())
        self.assertIn(b"new.js", (self.root / "index.html").read_bytes())
        self.assert_preserved()

    def test_asset_mismatch_restores_previous_index(self):
        self.assert_file_mismatch_rolls_back("assets/new.js")

    def test_logo_mismatch_restores_previous_index(self):
        self.assert_file_mismatch_rolls_back("map-engine-logo.png")

    def test_mark_mismatch_restores_previous_index(self):
        self.assert_file_mismatch_rolls_back("map-engine-mark.png")

    def test_robots_mismatch_restores_previous_index(self):
        self.assert_file_mismatch_rolls_back("robots.txt")

    def test_sitemap_mismatch_restores_previous_index(self):
        self.assert_file_mismatch_rolls_back("sitemap.xml")

    def test_nested_assets_are_copied_and_verified(self):
        name = "assets/nested/new chunk.js"
        result = self.deploy(self.package({name: b"nested bundle"}))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((self.root / name).read_bytes(), b"nested bundle")
        self.assert_preserved()

    def test_missing_asset_library_restores_previous_index(self):
        (self.root / "artifacts/items-v1.json").unlink()
        result = self.deploy(self.package())
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("restored the previous index", result.stderr)
        self.assertEqual((self.root / "index.html").read_bytes(), b"old index")

    def test_checksum_failure_leaves_site_untouched(self):
        self.package()
        result = self.deploy("0" * 64)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((self.root / "index.html").read_bytes(), b"old index")
        self.assertFalse((self.root / "assets/new.js").exists())
        self.assert_preserved()

    def test_deployment_does_not_depend_on_http(self):
        result = self.deploy(self.package())
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(b"new.js", (self.root / "index.html").read_bytes())
        self.assert_preserved()
        stage = self.site / ".deploy/releases/123-1"
        self.assertFalse((stage / "preflight-index.html").exists())
        self.assertFalse((stage / "served-index.html").exists())

    def test_asset_library_cannot_be_overwritten(self):
        result = self.deploy(self.package({"artifacts/items-v1.json": b"replacement"}))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((self.root / "index.html").read_bytes(), b"old index")
        self.assert_preserved()

    def test_path_traversal_is_rejected(self):
        result = self.deploy(self.package({"assets/../../outside": b"unexpected"}))
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.site / ".deploy/releases/outside").exists())
        self.assertEqual((self.root / "index.html").read_bytes(), b"old index")
        self.assert_preserved()


if __name__ == "__main__":
    unittest.main()
