#!/usr/bin/env python3
"""Exercise trusted-lab control without sourcing operator credentials or using SSH."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
OBS = "modules/traffic-observatory"


class TrafficLabControl(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.command = self.root / OBS / "bin/traffic-lab"
        self.command.parent.mkdir(parents=True)
        for file in ("traffic-lab", "traffic-lab-bundle", "traffic-evidence", "traffic-facts"):
            shutil.copy(ROOT / OBS / "bin" / file, self.command.parent)
        (self.root / OBS / "lib").symlink_to(ROOT / OBS / "lib", target_is_directory=True)
        (self.root / OBS / "router").symlink_to(ROOT / OBS / "router", target_is_directory=True)
        (self.root / "modules/traffic-intelligence").symlink_to(
            ROOT / "modules/traffic-intelligence", target_is_directory=True)
        shared = self.root / "modules/shared/lib"
        shared.mkdir(parents=True)
        (shared / "router-health-common.sh").write_text("""
router_ssh() {
  printf '%s\\n' "$1" >> "$TMPDIR/commands"
  case "$1" in
    *"slots.jsonl"*) sh -c "$(printf '%s' "$1" | sed 's@/tmp/ghostroute-lab/state@.@g;s@/bin/busybox tail@tail@g')" ;;
    *"cat state/lan-flow-facts.tsv"*) cat "$TMPDIR/input" ;;
    *"dns-query-facts.tsv"*) : ;;
  esac
}
""")

    def invoke(self, *args):
        return subprocess.run(["bash", self.command, *args], cwd=self.root, env={
            "PATH": os.environ["PATH"], "TMPDIR": str(self.root),
            "GHOSTROUTE_TRAFFIC_FACTS_EVIDENCE_FILE": "/nonexistent",
        }, capture_output=True, text=True, timeout=20)

    def test_continuity_warmup_and_refused_symlink(self):
        result = self.invoke("continuity")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["status"], "insufficient")
        (self.root / "slots.jsonl").symlink_to(self.root / "absent")
        self.assertNotEqual(self.invoke("continuity").returncode, 0)

    def test_preflight_guards_and_rejected_install(self):
        calls = self.root / "commands"
        self.assertNotEqual(self.invoke("install", str(self.root)).returncode, 0)
        self.assertFalse(calls.exists())
        self.assertEqual(self.invoke("preflight").returncode, 0)
        guard = calls.read_text()
        for word in ("tmpfs", "SwapTotal", "MemAvailable", "loadavg", "geteuid", "statvfs"):
            self.assertIn(word, guard)
        self.assertNotIn("mkdir", guard)

    def test_coverage_is_diagnostic_and_cleans_scratch(self):
        from datetime import datetime
        stamp = datetime.now().astimezone().strftime("%Y-%m-%dT%H:%M:%S%z")
        flow = "|192.0.2.1|198.51.100.1|443|tcp|Direct|100|250|350|1|conntrack_connection_delta"
        (self.root / "input").write_text(stamp + flow + "|observed_delta|ip|ok|policy|direct||||\n")
        result = self.invoke("coverage")
        self.assertEqual(result.returncode, 0, result.stderr)
        output = json.loads(result.stdout)
        self.assertTrue(output["diagnosticOnly"])
        self.assertEqual(output["status"], "insufficient")
        self.assertEqual(output["bytes"], 350)
        self.assertNotIn("192.0.2", result.stdout)
        self.assertFalse(list(self.root.glob("ghostroute-lab.*")))


if __name__ == "__main__":
    unittest.main()
