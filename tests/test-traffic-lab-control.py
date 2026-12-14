#!/usr/bin/env python3
"""Exercise trusted-lab control without sourcing operator credentials or using SSH."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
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
        shutil.copy(ROOT / OBS / "router/lan-client-intervals.py", self.root)
        (self.root / "modules/traffic-intelligence").symlink_to(
            ROOT / "modules/traffic-intelligence", target_is_directory=True)
        shared = self.root / "modules/shared/lib"
        shared.mkdir(parents=True)
        (shared / "router-health-common.sh").write_text("""
router_ssh() {
  printf '%s\\n' "$1" >> "$TMPDIR/commands"
  case "$1" in
    *'exec "$py" -I -S -B -') python3 -I -S -B - ;;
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

    def day(self, gaps=(), *, warm=False, age=0):
        state = self.root / "state"
        state.mkdir(exist_ok=True)
        end = int(time.time()) - age
        start = end - 86400
        slots = [dict(slot=start + i*300, at=start + i*300 + 295, ledger=i not in gaps,
                      reason="ok", status="ok", measure_reason="ok") for i in range(288)]
        if warm:
            slots.pop(0)
        (state / "slots.jsonl").write_text("".join(json.dumps(s) + "\n" for s in slots))
        history = [dict(start=s["slot"], end=s["slot"]+300, events=False, missing_counters=0,
                        rejected={}, clients=[dict(ip="192.0.2.1", owner="fixture", up=1, down=10,
                                                   names=[["flow_host", "private.invalid", 11]])])
                   for i, s in enumerate(slots) if i not in gaps and i+1 not in gaps]
        path = state / "lan-client-intervals.json"
        path.write_text(json.dumps(dict(history=history, at=end, owners={})))
        return path

    def interval_result(self):
        result = self.invoke("continuity", "--intervals")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotRegex(result.stdout, r"192\.0\.2|private\.invalid|fixture")
        command = (self.root / "commands").read_text()
        self.assertIn("MemAvailable", command)
        return json.loads(result.stdout)

    def test_isolated_publication_gaps_also_lose_the_next_delta(self):
        self.day(gaps=(1, 120))
        data = self.interval_result()
        self.assertEqual(data["publication"]["status"], "pass")
        self.assertEqual(data["publication"]["ledger_pct"], 99.31)
        self.assertEqual(data["intervals"]["observed_seconds"], 284*300)
        self.assertEqual(data["intervals"]["observed_pct"], 98.61)
        self.assertEqual(data["intervals"]["status"], "fail")
        self.day(gaps=(1,))
        self.assertEqual(self.interval_result()["intervals"]["status"], "pass")

    def test_interval_warmup_staleness_and_missing_ledger_cannot_pass(self):
        for kwargs in (dict(warm=True), dict(age=331)):
            self.day(**kwargs)
            self.assertEqual(self.interval_result()["intervals"]["status"], "insufficient")
        path = self.day()
        path.unlink()
        self.assertEqual(self.interval_result()["intervals"]["status"], "insufficient")
        path.symlink_to(self.root / "state/slots.jsonl")
        self.assertNotEqual(self.invoke("continuity", "--intervals").returncode, 0)

    def test_interval_replay_and_fresh_baseline_without_a_delta(self):
        path = self.day()
        data = json.loads(path.read_text())
        del data["history"][-2:]
        path.write_text(json.dumps(data))
        self.assertEqual(self.interval_result()["intervals"]["status"], "insufficient")
        data["history"].append(data["history"][-1])
        path.write_text(json.dumps(data))
        self.assertNotEqual(self.invoke("continuity", "--intervals").returncode, 0)

    def test_trial_uses_only_four_grid_intervals_and_never_exports_clients(self):
        path = self.day(age=60)
        data = json.loads(path.read_text())
        first = data["at"] - 1500
        # A delayed middle snapshot stretches one interval and shortens the next.
        data["history"][-4]["end"] += 15
        data["history"][-3]["start"] += 15
        path.write_text(json.dumps(data))
        def trial():
            return self.invoke("trial", str(first), "abcd" * 10)
        result = trial()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotRegex(result.stdout + result.stderr, r"192\.0\.2|private\.invalid|fixture|clients")
        row = json.loads(result.stdout)
        self.assertEqual(row["trial"], {"first_slot": first, "last_boundary": first + 1200,
                                        "expected_intervals": 4})
        self.assertEqual(row["intervals"], 4)
        self.assertEqual(row["observed_seconds"], 1200)
        self.assertEqual(row["coverage"]["bytes"], 44)
        self.assertIn("MemAvailable", (self.root / "commands").read_text())
        del data["history"][-4:-2]
        path.write_text(json.dumps(data))
        row = json.loads(trial().stdout)
        self.assertEqual(row["intervals"], 2)
        self.assertEqual(row["observed_seconds"], 600)
        self.assertEqual(row["coverage"]["bytes"], 22)
        data["history"].append(data["history"][-1])
        path.write_text(json.dumps(data))
        self.assertNotEqual(trial().returncode, 0)

    def test_slow_final_snapshot_is_not_a_missing_interval_until_the_scheduler_finishes(self):
        path = self.day(age=60)
        data = json.loads(path.read_text())
        last = data["at"]
        def trial():
            return self.invoke("trial", str(last - 1200), "abcd" * 10)
        # A published boundary is conclusive before the scheduler exits.
        self.assertEqual(json.loads(trial().stdout)["intervals"], 4)
        data["history"].pop()
        data["at"] -= 300
        path.write_text(json.dumps(data))
        pending = trial()
        self.assertNotEqual(pending.returncode, 0)
        self.assertEqual(pending.stdout, "")
        # A terminal skip must remain visible as an incomplete trial.
        with (path.parent / "slots.jsonl").open("a") as out:
            out.write(json.dumps(dict(slot=last, at=last + 15, status="skipped", ledger=False)) + "\n")
        self.assertEqual(json.loads(trial().stdout)["intervals"], 3)

    def test_trial_rejects_input_before_ssh_and_refuses_unfinished_windows(self):
        rev = "abcd" * 10
        for args in [(), ("0", rev), ("1700000000;", rev), ("1700000000", "head")]:
            self.assertNotEqual(self.invoke("trial", *args).returncode, 0)
        self.assertFalse((self.root / "commands").exists())
        path = self.day(age=10)
        first = json.loads(path.read_text())["at"] - 1200
        for start in [first, first - 601, first - 86400]:
            self.assertNotEqual(self.invoke("trial", str(start), rev).returncode, 0)

    def test_preflight_guards_and_rejected_install(self):
        calls = self.root / "commands"
        self.assertNotEqual(self.invoke("install", str(self.root)).returncode, 0)
        self.assertNotEqual(self.invoke("install-trial", str(self.root)).returncode, 0)
        self.assertFalse(calls.exists())
        self.assertEqual(self.invoke("preflight").returncode, 0)
        guard = calls.read_text()
        for word in ("tmpfs", "SwapTotal", "MemAvailable", "loadavg", "geteuid", "statvfs"):
            self.assertIn(word, guard)
        self.assertNotIn("mkdir", guard)

    def test_trial_install_explicitly_opts_in_after_bundle_validation(self):
        pack = self.command.parent / "traffic-lab-bundle"
        pack.write_text("#!/bin/sh\nexit 0\n")
        for action in ("install", "install-trial", "install-comparison", "install-comparison-day"):
            result = self.invoke(action, str(self.root))
            self.assertEqual(result.returncode, 0, result.stderr)
            calls = self.root / "commands"
            command = calls.read_text()
            self.assertIn("lan-lab-run", command)
            self.assertIn("SwapTotal", command)
            self.assertEqual("export GHOSTROUTE_LAB_TRIAL=1" in command, action in ("install-trial","install-comparison"))
            self.assertEqual("export GHOSTROUTE_LAB_TRIAL=day" in command, action.endswith("-day"))
            self.assertEqual("comparison.enabled" in command, "comparison" in action)
            self.assertEqual("ghostroute-dns-rescue" in command, "comparison" in action)
            calls.unlink()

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
