#!/usr/bin/env python3
"""Offline RAM sampler checks. No traffic, socket or router access."""
import json
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

ROUTER = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/router"
READERS = ("lan-flow-events.py", "lan-flow-hosts.py", "lan-dns-answers.py")
LAB = "/tmp/ghostroute-lab"


class LabSample(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.state = self.root / "state"
        self.state.mkdir(mode=0o700)
        self.load = self.root / "loadavg"
        self.load.write_text("0.12 0.06 0.05 1/100 1\n")
        self.memory = self.root / "meminfo"
        self.memory.write_text("MemAvailable: 262144 kB\n")
        self.dns = self.root / "existing-dns.tsv"
        self.dns.write_text("unchanged\n")
        script = (ROUTER / "lan-lab-sample").read_text()
        self.script = self.root / "lan-lab-sample"
        self.script.write_text(script.replace(LAB, str(self.root))
                               .replace("OWNER = 0", "OWNER = " + str(os.geteuid()))
                               .replace("/opt/bin/python3", sys.executable)
                               .replace("/proc/meminfo", str(self.memory))
                               .replace("/proc/loadavg", str(self.load))
                               .replace("/tmp/ghostroute-traffic-evidence/dns-query-facts.tsv", str(self.dns)))
        self.sampler = self.root / "lan-flow-facts-snapshot"
        self.sampler.write_text("""
            set -eu
            test "$GHOSTROUTE_TRAFFIC_STATE_DIR" = "$PWD/state"
            test "$GHOSTROUTE_LAN_FLOW_HOSTS_FILE" = "$PWD/state/lan-flow-hosts.tsv"
            test "$GHOSTROUTE_DNS_QUERY_FACTS_FILE" = "$PWD/existing-dns.tsv"
            test -z "${GHOSTROUTE_LAN_FLOW_FACTS_FILE:-}"
            test "$TMPDIR" = "$PWD/state"
            echo "$GHOSTROUTE_EVIDENCE_DEADLINE" >> state/deadlines
            echo '|reason=baseline_initialized|' > state/lan-flow-facts.status
        """)
        (self.root / "lan-quic-initial.py").touch()
        for filename in READERS:
            (self.root / filename).write_text("""
import os, signal, sys, time
assert os.environ["GHOSTROUTE_LAB_STATE"] == os.getcwd() + "/state"
assert sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode
if os.path.exists("hang"):
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
with open("state/deadlines", "a") as out:
    print(os.environ["GHOSTROUTE_EVIDENCE_DEADLINE"], file=out)
with open("state/" + sys.argv[0], "w") as out:
    print(os.getpid(), file=out)
if os.path.exists("hang"):
    time.sleep(20)
name = "lan-flow-facts.events" if sys.argv[0] == "lan-flow-events.py" else sys.argv[0][:-3] + ".tsv"
if not os.path.exists("skip-" + name):
    with open("state/" + name + ".tmp", "w") as out:
        if name.endswith(".events"):
            print("1|100|200|2026-01-01", file=out)
    os.replace("state/" + name + ".tmp", "state/" + name)
""")

    def start(self, seconds=25, cwd=None, trial=""):
        self.end = int(time.time()) + seconds
        child = subprocess.Popen(["/bin/sh", self.script], cwd=cwd or self.root, env={
            "PATH": "/usr/bin:/bin",
            "GHOSTROUTE_EVIDENCE_DEADLINE": str(self.end),
            "GHOSTROUTE_LAB_TRIAL": trial,
            "GHOSTROUTE_LAN_FLOW_FACTS_FILE": str(self.dns),
            "GHOSTROUTE_LAN_FLOW_HOSTS_FILE": str(self.dns),
            "GHOSTROUTE_TRAFFIC_STATE_DIR": str(self.root),
        })
        self.addCleanup(child.wait, timeout=5)
        self.addCleanup(child.terminate)
        return child

    def test_isolation_and_shared_deadline(self):
        self.assertEqual(self.start().wait(timeout=5), 0)
        self.assertEqual((self.state / "deadlines").read_text().splitlines(), [str(self.end - 3)] * 4)
        self.assertEqual(self.dns.read_text(), "unchanged\n")
        for name in READERS:
            self.assertTrue((self.state / name).is_file())

    def test_real_readers_only_accept_fixed_opt_in(self):
        for filename in READERS:
            source = str(ROUTER / filename)
            default = "/tmp/ghostroute-lan-flow" if filename == READERS[0] else "/tmp/ghostroute-traffic-evidence"
            with patch.dict(os.environ, {}, clear=True):
                self.assertEqual(runpy.run_path(source)["STATE"], default)
                os.environ["GHOSTROUTE_LAB_STATE"] = LAB + "/state"
                with self.assertRaises(SystemExit):
                    runpy.run_path(source)
                with patch.object(os, "getcwd", return_value=LAB):
                    self.assertEqual(runpy.run_path(source)["STATE"], LAB + "/state")
                    os.environ["GHOSTROUTE_LAB_STATE"] = str(self.root)
                    with self.assertRaises(SystemExit):
                        runpy.run_path(source)

    def test_reject_unsafe_location_stale_build_or_bad_deadline(self):
        for seconds in (-1, 2, 299):
            self.assertEqual(self.start(seconds).wait(timeout=5), 3)
        self.assertNotEqual(self.start(cwd=self.state).wait(timeout=5), 0)
        self.state.chmod(0o755)
        self.assertNotEqual(self.start().wait(timeout=5), 0)
        self.state.chmod(0o700)
        alias = self.state / "lan-flow-facts.tsv"
        alias.symlink_to(self.dns)
        self.assertNotEqual(self.start().wait(timeout=5), 0)
        alias.unlink()
        (self.root / READERS[0]).write_text("raise AssertionError()\n")
        self.assertNotEqual(self.start().wait(timeout=5), 0)
        self.assertFalse((self.state / "deadlines").exists())

    def test_skip_under_pressure_or_incomplete_snapshot(self):
        for stop in (self.root / "stop", self.state / "stop"):
            stop.touch()
            self.assertEqual(self.start().wait(timeout=5), 0)
            stop.unlink()
        for load in ("7 1", "1 7", ""):
            self.load.write_text(load)
            self.assertEqual(self.start().wait(timeout=5), 3)
        self.load.write_text("1 1")
        self.memory.write_text("MemAvailable: 131071 kB\n")
        self.assertEqual(self.start().wait(timeout=5), 3)
        self.assertFalse((self.state / "deadlines").exists())
        self.memory.write_text("MemAvailable: 131072 kB\n")
        self.sampler.write_text(self.sampler.read_text().replace("baseline_initialized", "input_capped"))
        self.assertEqual(self.start().wait(timeout=5), 3)
        self.assertEqual(len((self.state / "deadlines").read_text().splitlines()), 1)

    def test_lower_reserve_after_launch(self):
        self.memory.write_text("MemAvailable: 131072 kB\n")
        self.load.write_text("6 6")
        original = self.sampler.read_text()
        self.sampler.write_text(original + 'echo "MemAvailable: 114688 kB" > meminfo\n')
        self.assertEqual(self.start().wait(timeout=5), 0)
        self.memory.write_text("MemAvailable: 131072 kB\n")
        for name in READERS:
            (self.state / name).unlink()
        self.sampler.write_text(original + 'echo "MemAvailable: 98304 kB" > meminfo\n')
        self.assertEqual(self.start().wait(timeout=5), 3)
        self.assertTrue((self.state / READERS[0]).exists())
        self.assertFalse(any((self.state / name).exists() for name in READERS[1:]))
        self.assertEqual(json.loads((self.state / "reader.status").read_text())["reason"], "packet_memory")
        self.memory.write_text("MemAvailable: 131072 kB\n")
        self.sampler.write_text(original + 'echo "MemAvailable: 98303 kB" > meminfo\n')
        self.assertEqual(self.start().wait(timeout=5), 3)

    def test_trial_boundary_consumes_last_snapshot_without_starting_readers(self):
        self.assertEqual(self.start(trial="boundary").wait(timeout=5), 3)
        self.assertEqual(json.loads((self.state / "reader.status").read_text())["reason"], "ledger_missing")
        with self.sampler.open("a") as out:
            out.write('echo "{}" > state/lan-client-intervals.json\n')
        self.assertEqual(self.start(trial="boundary").wait(timeout=5), 0)
        self.assertEqual(json.loads((self.state / "reader.status").read_text())["reason"], "boundary")
        self.assertFalse(any((self.state / name).exists() for name in READERS))
        with (self.root / READERS[1]).open("a") as out:
            out.write('assert os.environ["GHOSTROUTE_LAB_TRIAL"] == "1"\n')
        self.assertEqual(self.start(trial="1").wait(timeout=5), 0)

    def trial_fork(self):
        # The fixture runs in a fresh, isolated single-threaded interpreter.
        original = self.script.read_text()
        self.assertIn('sys.platform == "linux"', original)
        self.script.write_text(original.replace('sys.platform == "linux"', 'True'))

    def test_trial_shared_interpreter_isolates_readers_and_detects_failure(self):
        self.trial_fork()
        for name in READERS:
            with (self.root / name).open("a") as out:
                out.write("""
assert __name__ == "__main__" and __file__ == sys.argv[0]
assert os.getsid(0) == os.getpid()
assert "GHOSTROUTE_LAN_FLOW_FACTS_FILE" not in os.environ
assert signal.getsignal(signal.SIGTERM) == signal.SIG_DFL
assert sys.modules["gc"].isenabled() and sys.modules["gc"].get_freeze_count() > 0
assert all(not os.path.isdir("/proc/self/fd/" + str(fd)) for fd in range(3, 32))
raise SystemExit(0)
""")
        self.assertEqual(self.start(trial="1").wait(timeout=5), 0)
        script = self.root / READERS[2]
        for failure in ("raise SystemExit(7)", "raise RuntimeError()"):
            script.write_text(script.read_text().replace("raise SystemExit(0)", failure))
            self.assertEqual(self.start(trial="1").wait(timeout=5), 1)
            self.assertEqual(json.loads((self.state / "reader.status").read_text())["reason"], "reader_failed")
            script.write_text(script.read_text().replace(failure, "raise SystemExit(0)"))

    def test_trial_hung_readers_are_reaped(self):
        self.trial_fork()
        (self.root / "hang").touch()
        child = self.start(trial="1")
        end = time.monotonic() + 4
        while time.monotonic() < end and not all((self.state / name).exists() for name in READERS):
            time.sleep(.03)
        pids = [int((self.state / name).read_text()) for name in READERS]
        child.terminate()
        self.assertEqual(child.wait(timeout=4), 0)
        for pid in pids:
            with self.assertRaises(ProcessLookupError):
                os.kill(pid, 0)

    def test_trial_cannot_fork_still_keeps_ledger(self):
        self.trial_fork()
        with self.sampler.open("a") as out:
            out.write('echo "{}" > state/lan-client-intervals.json\n')
        self.script.write_text(self.script.read_text().replace("self.pid = os.fork()", "raise OSError()"))
        self.assertEqual(self.start(trial="1").wait(timeout=5), 1)
        status = json.loads((self.state / "reader.status").read_text())
        self.assertTrue(status["ledger"])
        self.assertEqual(status["reason"], "reader_failed")

    def test_optional_launch_failure_preserves_running_readers(self):
        self.trial_fork()
        original = self.script.read_text()
        with self.sampler.open("a") as out:
            out.write('echo "{}" > state/lan-client-intervals.json\n')
        for name in READERS:
            script = self.root / name
            script.write_text(script.read_text().replace("import os, signal, sys, time",
                                                         "import os, signal, sys, time\ntime.sleep(.2)"))
        for trial, call, path, failed in (("1", "self.pid = os.fork()", "path", READERS[1]),
                                          ("", "children.append(subprocess.Popen", "args[-1]", READERS[2])):
            with self.subTest(trial=trial, failed=failed):
                events = self.state / "lan-flow-facts.events"
                events.unlink(missing_ok=True)
                self.script.write_text(original.replace(call,
                    f"if {path} == {failed!r}: raise OSError()\n        " + call))
                self.assertEqual(self.start(trial=trial).wait(timeout=5), 3)
                self.assertTrue(events.is_file())
                self.assertEqual((self.state / "lan-flow-hosts.tsv").exists(), failed == READERS[2])
                self.assertFalse((self.state / "lan-dns-answers.tsv").exists())
                result = json.loads((self.state / "reader.status").read_text())
                self.assertTrue(result["ledger"])
                self.assertEqual(result["reason"], "optional_launch_failed")

    def test_missing_optional_observer_still_publishes_bytes_and_events(self):
        (self.root / READERS[1]).unlink()
        with self.sampler.open("a") as out:
            out.write('echo "{}" > state/lan-client-intervals.json\n')
        self.assertEqual(self.start().wait(timeout=5), 3)
        self.assertTrue((self.state / "lan-flow-facts.events").is_file())
        result = json.loads((self.state / "reader.status").read_text())
        self.assertEqual(result["reason"], "optional_unavailable")
        self.assertTrue(result["ledger"])

    def test_load_flushes_observers_but_preserves_the_new_byte_ledger(self):
        with self.sampler.open("a") as out:
            out.write('echo "{}" > state/lan-client-intervals.json\n')
        for name in READERS:
            script = self.root / name
            script.write_text(script.read_text().replace('if os.path.exists("hang"):\n    time.sleep(20)',
                'signal.signal(signal.SIGUSR1, lambda *_: open("state/saved-" + sys.argv[0], "w").close())\n'
                'open("state/ready-" + sys.argv[0], "w").close()\n'
                'while not os.path.exists("state/saved-" + sys.argv[0]): time.sleep(.02)'))
        proc = self.start()
        limit = time.monotonic() + 4
        while time.monotonic() < limit and not all((self.state / ("ready-" + name)).exists() for name in READERS):
            time.sleep(.03)
        self.load.write_text("8 2")
        self.assertEqual(proc.wait(timeout=4), 3)
        self.assertTrue(all((self.state / ("saved-" + name)).exists() for name in READERS))
        status = json.loads((self.state / "reader.status").read_text())
        self.assertTrue(status["ledger"])
        self.assertEqual(status["reason"], "load")

    def test_shed_packet_readers_before_losing_connection_lifecycle(self):
        self.check_packet_shedding("")

    def test_trial_sheds_only_packet_readers(self):
        self.trial_fork()
        self.check_packet_shedding("1")

    def check_packet_shedding(self, trial):
        for name in READERS:
            script = self.root / name
            script.write_text(script.read_text().replace('if os.path.exists("hang"):\n    time.sleep(20)',
                'signal.signal(signal.SIGUSR1, lambda *_: open("state/saved-" + sys.argv[0], "w").close())\n'
                'open("state/ready-" + sys.argv[0], "w").close()\n'
                'while not os.path.exists("state/saved-" + sys.argv[0]) and not os.path.exists("done"): time.sleep(.02)'))
        proc = self.start(trial=trial)
        limit = time.monotonic() + 4
        while time.monotonic() < limit and not all((self.state / ("ready-" + name)).exists() for name in READERS):
            time.sleep(.03)
        self.memory.write_text("MemAvailable: 110000 kB\n")
        limit = time.monotonic() + 3
        while time.monotonic() < limit and not all((self.state / ("saved-" + name)).exists() for name in READERS[1:]):
            time.sleep(.03)
        (self.root / "done").touch()
        self.assertTrue(all((self.state / ("saved-" + name)).exists() for name in READERS[1:]))
        self.assertFalse((self.state / ("saved-" + READERS[0])).exists())
        self.assertEqual(proc.wait(timeout=4), 3)
        self.assertTrue((self.state / "lan-flow-facts.events").is_file())
        self.assertEqual(json.loads((self.state / "reader.status").read_text())["reason"], "packet_memory")

    def test_quiet_batch_must_replace_every_output(self):
        self.assertEqual(self.start().wait(timeout=5), 0)
        self.assertEqual((self.state / "lan-flow-hosts.tsv").stat().st_size, 0)
        for name in ("lan-flow-hosts.tsv", "lan-dns-answers.tsv", "lan-flow-facts.events"):
            skip = self.root / ("skip-" + name)
            skip.touch()
            self.assertEqual(self.start().wait(timeout=5), 3)
            skip.unlink()
        (self.root / "skip-lan-flow-facts.events").touch()
        self.sampler.write_text(self.sampler.read_text() + 'rm -f state/lan-flow-facts.events\n')
        self.assertEqual(self.start().wait(timeout=5), 3)

    def test_stop_signal_overload_timeout_and_overlapping_invocations(self):
        (self.root / "hang").touch()
        for trigger in ("stop", "signal", "load", "deadline"):
            with self.subTest(trigger=trigger):
                proc = self.start(6 if trigger == "deadline" else 25)
                until = time.monotonic() + 4
                while time.monotonic() < until and not all((self.state / name).exists() for name in READERS):
                    time.sleep(0.03)
                pids = [int((self.state / name).read_text()) for name in READERS]
                if trigger == "stop":
                    self.assertNotEqual(self.start().wait(timeout=3), 0)
                    (self.root / "stop").touch()
                elif trigger == "signal":
                    proc.send_signal(signal.SIGTERM)
                elif trigger == "load":
                    self.load.write_text("1 8")
                self.assertEqual(proc.wait(timeout=7), 3 if trigger in ("deadline", "load") else 0)
                for pid in pids:
                    with self.assertRaises(ProcessLookupError):
                        os.kill(pid, 0)
                for name in READERS:
                    (self.state / name).unlink()
                self.load.write_text("1 1")
                if trigger == "stop":
                    (self.root / "stop").unlink()


if __name__ == "__main__":
    unittest.main()
