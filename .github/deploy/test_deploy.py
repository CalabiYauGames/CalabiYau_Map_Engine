"""Exercise publication and rollback against a temporary site on Linux."""
import hashlib
import io
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("deploy.sh").resolve()


class DeploymentTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.site = Path(self.temp.name) / "site"
        self.root = self.site / "index"
        for name in ("artifacts", "v1", "assets", ".well-known"):
            (self.root / name).mkdir(parents=True)
        self.preserved = {
            "artifacts/items-v1.json": b'{"items":[]}',
            "v1/index.html": b"legacy site",
            "assets/old.js": b"old bundle",
            ".well-known/acme-token": b"certificate token",
            "404.html": b"custom error page",
        }
        for name, value in self.preserved.items():
            (self.root / name).write_bytes(value)
        (self.root / "index.html").write_bytes(b"old index")
        self.archive = self.site / ".deploy/incoming/123-1.tar.gz"
        self.archive.parent.mkdir(parents=True)
        self.bin = Path(self.temp.name) / "bin"
        self.bin.mkdir()
        curl = self.bin / "curl"
        curl.write_text("""#!/usr/bin/env bash
set -euo pipefail
if [ "${FAIL_HEALTH:-0}" = 1 ] && grep -q new.js "$TEST_SITE/index.html"; then exit 22; fi
url=''
output=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) output=$2; shift 2 ;;
    https://*) url=$1; shift ;;
    *) shift ;;
  esac
done
case "$url" in
  */index.html?*)
    cp "$TEST_SITE/index.html" "$output"
    if [ "${REWRITE_HTML:-0}" = 1 ]; then printf 'injected script' >> "$output"; fi
    ;;
  */artifacts/items-v1.json) cp "$TEST_SITE/artifacts/items-v1.json" "$output" ;;
  *) exit 2 ;;
esac
""", encoding="utf-8")
        curl.chmod(0o755)

    def package(self, extra=None):
        files = {
            "index.html": b'<script src="/assets/new.js"></script>',
            "assets/new.js": b"new bundle",
            "map-engine-logo.png": b"logo",
            "map-engine-mark.png": b"mark",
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

    def deploy(self, checksum, fail_health=False, rewrite_html=False):
        return subprocess.run(
            ["bash", str(SCRIPT), str(self.root), "123-1", checksum,
             "https://example.test"],
            env={**os.environ, "PATH": f"{self.bin}:{os.environ['PATH']}",
                 "TEST_SITE": str(self.root), "FAIL_HEALTH": str(int(fail_health)),
                 "REWRITE_HTML": str(int(rewrite_html))},
            text=True, capture_output=True, timeout=15,
        )

    def assert_preserved(self):
        for name, value in self.preserved.items():
            self.assertEqual((self.root / name).read_bytes(), value, name)

    def test_publish_preserves_existing_content(self):
        result = self.deploy(self.package())
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(b"new.js", (self.root / "index.html").read_bytes())
        self.assertEqual((self.root / "assets/new.js").read_bytes(), b"new bundle")
        self.assertEqual((self.site / ".deploy/releases/123-1/previous-index.html").read_bytes(), b"old index")
        self.assert_preserved()
        self.assertFalse(self.archive.exists())

    def test_failed_health_restores_previous_index(self):
        result = self.deploy(self.package(), fail_health=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("restored the previous index", result.stderr)
        self.assertEqual((self.root / "index.html").read_bytes(), b"old index")
        self.assert_preserved()

    def test_checksum_failure_leaves_site_untouched(self):
        self.package()
        result = self.deploy("0" * 64)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((self.root / "index.html").read_bytes(), b"old index")
        self.assertFalse((self.root / "assets/new.js").exists())
        self.assert_preserved()

    def test_existing_response_rewrite_blocks_publication(self):
        result = self.deploy(self.package(), rewrite_html=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Origin modifies index.html", result.stderr)
        self.assertEqual((self.root / "index.html").read_bytes(), b"old index")
        self.assertFalse((self.root / "assets/new.js").exists())
        self.assert_preserved()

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
