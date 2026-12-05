#!/usr/bin/env python3
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
INIT = ROOT / "ansible/roles/singbox_client/templates/S99singbox.j2"


class StrictInitTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.daemon = self.root / "sing-box"
        self.daemon.write_bytes(b"fixture executable\n")
        self.daemon.chmod(0o700)
        self.digest = hashlib.sha256(self.daemon.read_bytes()).hexdigest()
        self.mounts = self.root / "mounts"
        self.mounts.write_text(f"fixture {self.root.resolve()} ext4 rw 0 0\n")
        for name in ("killall", "ip", "logger", "sleep"):
            stub = self.root / name
            stub.write_text("#!/bin/sh\nexit 0\n")
            stub.chmod(0o700)

    def run_init(self, action, digest, *args):
        script = self.root / "init.sh"
        stock = self.root / "stock"
        values = dict(
            singbox_bin_path=str(stock),
            singbox_strict_reality_bin_path=str(self.daemon),
            singbox_strict_reality_sha256=digest,
            singbox_config_path=str(self.root / "config.json"),
            singbox_log_path=str(self.root / "log"),
            singbox_tun_name="unused-test-tun",
        )
        rendered = re.sub(r"{{\s*(\w+)(?:\s*\|\s*default\('[^']*'\))?\s*}}",
                          lambda match: values[match[1]], INIT.read_text())
        self.assertNotIn("{{", rendered)
        self.assertNotIn("{%", rendered)
        for old, new in (("/opt/var/run/sing-box.pid", "pid"),
                         ("/opt/var/run/sing-box.lock", "lock"),
                         ("/proc/mounts", "mounts")):
            rendered = rendered.replace(old, str(self.root / new))
        script.write_text(rendered)
        checked = subprocess.run(["/bin/sh", "-n", str(script)], capture_output=True)
        self.assertEqual(checked.returncode, 0, checked.stderr.decode())
        return subprocess.run(
            ["/bin/sh", str(script), action, *args],
            env=dict(os.environ, GR_EGRESS_GUARD_WRAPPED="1", PATH=f"{self.root}:{os.environ['PATH']}"),
            capture_output=True,
            text=True,
            timeout=10,
        )

    def test_strict_preflight_accepts_pinned_binary(self):
        self.assertEqual(self.run_init("strict-preflight", self.digest).returncode, 0)

    def test_check_config_uses_pinned_runtime_and_candidate_path(self):
        self.daemon.write_text('#!/bin/sh\nprintf "pinned %s\\n" "$@"\n')
        digest = hashlib.sha256(self.daemon.read_bytes()).hexdigest()
        result = self.run_init("check-config", digest, str(self.root / "candidate config.json"))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(),
                         ["pinned check", "pinned -c", "pinned " + str(self.root / "candidate config.json")])
        rejected = self.run_init("check-config", "0" * 64)
        self.assertNotEqual(rejected.returncode, 0)
        self.assertNotIn("pinned", rejected.stdout)

    def test_wrong_digest_aborts_restart_before_stopping_stock(self):
        result = self.run_init("restart", "0" * 64)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("artifact digest mismatch", result.stderr)

    def test_missing_binary_aborts_start(self):
        self.daemon.unlink()
        result = self.run_init("start", self.digest)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("artifact missing", result.stderr)

    def test_opt_out_does_not_require_a_strict_artifact(self):
        self.daemon.unlink()
        self.assertEqual(self.run_init("strict-preflight", "").returncode, 0)

    def test_malformed_digest_is_rejected(self):
        result = self.run_init("strict-preflight", "legacy")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("invalid strict REALITY digest", result.stderr)

    def test_strict_preflight_rejects_a_ram_copy(self):
        self.mounts.write_text(f"fixture {self.root.resolve()} tmpfs rw 0 0\n")
        result = self.run_init("strict-preflight", self.digest)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not on router persistent storage", result.stderr)


if __name__ == "__main__":
    unittest.main()
