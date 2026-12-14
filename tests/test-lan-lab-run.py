#!/usr/bin/env python3
"""Exercise the ash launcher with an accelerated clock and local dummy workers."""
import fcntl
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

ROUTER = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/router"
CLOCK = """
class time:
    now = 10000

    @classmethod
    def time(cls):
        return cls.now

    monotonic = time

    @classmethod
    def sleep(cls, seconds):
        cls.now += seconds
        if cls.now > 200000:
            raise RuntimeError
"""


class LabRun(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.state = self.root / "state"
        self.state.mkdir(mode=0o700)
        self.status = self.state / "slot.status"
        self.load = self.root / "loadavg"
        self.load.write_text("6.00 6.00 12 1/100 1\n")
        self.memory = self.root / "meminfo"
        self.memory.write_text("MemAvailable: 163840 kB\n")
        self.script = self.root / "lan-lab-run"
        self.source = ((ROUTER / self.script.name).read_text()
                       .replace("/tmp/ghostroute-lab", str(self.root))
                       .replace("OWNER = 0", "OWNER = " + str(os.geteuid()))
                       .replace("/opt/bin/python3", sys.executable)
                       .replace("/proc/meminfo", str(self.memory))
                       .replace("/proc/loadavg", str(self.load))
                       .replace("\nimport time\n", CLOCK))
        self.sample = self.root / "lan-lab-sample"
        self.sample.write_text("""
            set -e
            test "$TMPDIR" = "$PWD/state"
            test -z "$GHOSTROUTE_TRAFFIC_STATE_DIR"
            mkdir state/running
            echo "$GHOSTROUTE_EVIDENCE_DEADLINE" >> state/deadlines
            echo '{"slot":'$(($GHOSTROUTE_EVIDENCE_DEADLINE - 295))',"ledger":true,"reason":"ok"}' > state/reader.status
            for tick in 1 2 3 4 5; do
                if test -f state/measured; then
                    rm state/measured
                    rmdir state/running
                    exit 0
                fi
                sleep 0.1
            done
            exit 1
        """)
        self.measure = self.root / "lan-traffic-lab.py"
        self.measure.write_text("""
import os, sys, time
assert sys.argv[1:] == ["measure"]
assert sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode
assert os.umask(0o077) == 0o077
assert os.environ["TMPDIR"] == os.getcwd() + "/state"
assert "GHOSTROUTE_EVIDENCE_DEADLINE" not in os.environ
assert os.environ["TZ"] == "UTC"
for _ in range(50):
    if os.path.isdir("state/running"):
        break
    time.sleep(0.01)
else:
    sys.exit(1)
open("state/measured", "w").close()
""")

    def launch(self, slots=1, success=True, trial=""):
        content = self.source if slots is None else self.source.replace("SLOTS = 576", f"SLOTS = {slots}")
        self.script.write_text(content)
        proc = subprocess.run(["/bin/sh", self.script], cwd=self.root.parent, timeout=8,
                              env={"TZ": "UTC", "GHOSTROUTE_TRAFFIC_STATE_DIR": "outside",
                                   "GHOSTROUTE_EVIDENCE_DEADLINE": "0", "GHOSTROUTE_LAB_TRIAL": trial},
                              capture_output=True)
        self.assertEqual(proc.returncode == 0, success, proc)
        self.assertEqual(proc.stdout + proc.stderr, b"")

    def test_schedule_and_isolation(self):
        self.launch(slots=3)
        self.assertEqual((self.state / "deadlines").read_text().splitlines(), ["10295", "10595", "10895"])
        self.assertEqual(json.loads(self.status.read_text()),
                         dict(slot=10600, at=10840, status="ok", sample=0, measure=0,
                              reason="ok", ledger=True, measure_reason="ok"))
        self.assertEqual(stat.S_IMODE(self.status.stat().st_mode), 0o600)
        slots = self.state / "slots.jsonl"
        self.assertEqual(stat.S_IMODE(slots.stat().st_mode), 0o600)
        self.assertEqual([json.loads(r)["slot"] for r in slots.read_text().splitlines()], [10000, 10300, 10600])

    def test_resume_keeps_original_deadline_and_does_not_replay(self):
        self.source = self.source.replace('os.environ.get("GHOSTROUTE_LAB_FIRST", now)', "9590")
        self.launch(slots=3)
        self.assertEqual((self.state / "deadlines").read_text().splitlines(), ["10485"])

    def test_short_trial_needs_five_slots_disables_probes_and_preserves_original_grid(self):
        self.source = self.source.replace('os.environ.get("GHOSTROUTE_LAB_FIRST", now)', "9590")
        self.sample.write_text('echo "$GHOSTROUTE_LAB_TRIAL" >> state/modes\n')
        self.measure.write_text('open("state/probed","w").close()\n')
        self.launch(slots=6, trial="1", success=False)
        self.assertFalse(self.status.exists())
        self.launch(slots=20, trial="1")
        rows = [json.loads(r) for r in (self.state / "slots.jsonl").read_text().splitlines()]
        self.assertEqual([r["slot"] for r in rows], [10190, 10490, 10790, 11090, 11390])
        self.assertTrue(all(r["measure"] is None and r["measure_reason"] == "trial" for r in rows))
        self.assertFalse((self.state / "probed").exists())
        self.assertEqual((self.state / "modes").read_text().splitlines(), ["1"] * 4 + ["boundary"])

    def test_day_comparison_needs_opt_in_and_stops_on_storage_failure(self):
        mounts = self.root / "mounts"
        mounts.write_text("test /volume ext4 rw,relatime 0 0\n")
        self.source = self.source.replace("/proc/mounts", str(mounts)).replace(
            "/tmp/ghostroute-dns-rescue", str(self.state / "rescue"))
        self.launch(slots=289, trial="day", success=False)
        (self.state / "comparison.enabled").touch()
        self.launch(slots=288, trial="day", success=False)
        self.sample.write_text('echo "$GHOSTROUTE_LAB_TRIAL" >> state/modes\n'
                               'echo "test /volume ext4 ro,relatime 0 0" > mounts\n')
        self.launch(slots=289, trial="day")
        self.assertEqual((self.state / "modes").read_text().splitlines(), ["1"])
        self.assertEqual(json.loads(self.status.read_text())["reason"], "storage")

    def test_transient_load_retries_once_on_original_grid(self):
        self.load.write_text("7 1")
        self.source = self.source.replace("cls.now += seconds", """cls.now += seconds
        if cls.now == 10015:
            with open(%r, 'w') as f:
                f.write('1 1')""" % str(self.load))
        self.launch(slots=2)
        self.assertEqual((self.state / "deadlines").read_text().splitlines(), ["10295", "10595"])
        slots = [json.loads(r) for r in (self.state / "slots.jsonl").read_text().splitlines()]
        self.assertEqual([r["at"] for r in slots], [10240, 10540])

    def test_headroom_is_reserved_for_active_readers(self):
        self.memory.write_text("MemAvailable: 163839 kB\n")
        self.launch()
        result = json.loads(self.status.read_text())
        self.assertTrue(result["ledger"])
        self.assertIsNone(result["measure"])
        self.assertEqual(result["measure_reason"], "memory")

    def test_skip_on_load_and_missing_or_low_memory(self):
        for load, memory in (("6.01 0", "131072 kB"), ("0 6.01", "131072 kB"),
                             ("bad", "131072 kB"), ("0 0", "131071 kB"), ("0 0", "invalid")):
            with self.subTest(load=load, memory=memory):
                self.load.write_text(load)
                self.memory.write_text("MemAvailable: " + memory)
                self.launch()
                self.assertEqual(json.loads(self.status.read_text())["status"], "skipped")
                self.assertIn(json.loads(self.status.read_text())["reason"], ("memory", "load", "resources"))
        self.memory.unlink()
        self.launch(slots=None)
        self.assertEqual(json.loads(self.status.read_text())["slot"], 10000 + 575 * 300)
        self.assertFalse((self.state / "deadlines").exists())

    def test_sticky_stop(self):
        for directory in (self.root, self.state):
            sentinel = directory / "stop"
            sentinel.touch()
            self.launch(slots=2)
            self.assertFalse(self.status.exists())
            self.assertFalse((self.state / "deadlines").exists())
            sentinel.unlink()
        with self.measure.open("a") as out:
            out.write('open("stop", "w").close()\n')
        self.launch(slots=2)
        self.launch(slots=2)
        self.assertEqual((self.state / "deadlines").read_text(), "10295\n")
        self.assertEqual(json.loads(self.status.read_text())["status"], "stopped")

    def test_lock_survives_contention_and_releases(self):
        lock = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.launch(success=False)
            self.assertFalse(self.status.exists())
        finally:
            os.close(lock)
        self.launch()
        self.assertEqual(json.loads(self.status.read_text())["status"], "ok")

    def test_unsafe_inputs(self):
        for directory in (self.root, self.state):
            directory.chmod(0o755)
            self.launch(success=False)
            directory.chmod(0o700)
        self.state.rmdir()
        self.state.symlink_to(self.root)
        self.launch(success=False)
        self.state.unlink()
        self.state.mkdir(mode=0o700)
        (self.root / "report.json.tmp").symlink_to(self.memory)
        self.launch(success=False)
        self.assertFalse(self.status.exists())

    def test_measure_failure_is_recorded(self):
        with self.measure.open("a") as out:
            out.write("sys.exit(9)\n")
        self.launch()
        self.assertEqual(json.loads(self.status.read_text()),
                         dict(slot=10000, at=10240, status="partial", sample=0, measure=9,
                              ledger=True, reason="ok", measure_reason="failed"))


if __name__ == "__main__":
    unittest.main()
