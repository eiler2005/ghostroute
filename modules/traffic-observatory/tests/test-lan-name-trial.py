"""Offline fixtures for the temporary name-observer supervisor."""

import fcntl
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "router" / "lan-name-trial.py"
SPEC = importlib.util.spec_from_file_location("lan_name_trial", SCRIPT)
trial = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(trial)


class Clock:
    def __init__(self):
        self.wall = 1_800_000_060
        self.elapsed = 0
        self.tick = lambda: None
        self.pulse = lambda: None

    def time(self):
        return self.wall + self.elapsed

    def monotonic(self):
        return self.elapsed

    def sleep(self, seconds):
        self.elapsed += seconds
        self.tick()
        self.pulse()
        time.sleep(0.001)  # let real fake-reader subprocesses run


class TrialTest(unittest.TestCase):
    def setUp(self):
        owner = patch.object(trial, "OWNER", os.getuid())
        owner.start()
        self.addCleanup(owner.stop)
        self.new_fixture()

    def new_fixture(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name)
        self.root, self.state, self.facts, self.scripts, self.proc = (
            base / name for name in ("trial", "evidence", "facts", "scripts", "proc")
        )
        for path in (self.root, self.state, self.facts, self.scripts, self.proc):
            path.mkdir(mode=0o700)
        (self.proc / "self").mkdir()
        rss = patch.object(trial, "resident_kib", return_value=16 * 1024)
        rss.start()
        self.addCleanup(rss.stop)
        self.mounts()
        self.clock = Clock()
        self.runner = trial.Trial(1, self.root, self.state, self.facts, self.scripts, self.proc,
                                  self.clock)
        self.fact_file = self.facts / "lan-flow-facts.status"
        self.ready(self.clock.time())
        self.clock.tick = self.advance
        self.clock.pulse = self.advance_cpu
        self.iowait = 0
        self.cpu_ticks = 0
        self.io_ticks = 0
        self.gauges()
        for name in trial.READERS:
            self.reader(name)

    def advance(self):
        if self.clock.elapsed % trial.SLOT == 2:
            self.ready(self.clock.time())

    def advance_cpu(self):
        self.cpu_ticks += 100 - self.iowait
        self.io_ticks += self.iowait
        (self.proc / "stat").write_text(f"cpu {self.cpu_ticks} 2 3 4 {self.io_ticks} 6 7 8\n")

    def mounts(self, kind="tmpfs"):
        mount = self.root.parent.resolve()
        device = mount.stat().st_dev
        dev_id = f"{os.major(device)}:{os.minor(device)}"
        (self.proc / "self/mountinfo").write_text(f"21 1 {dev_id} / {mount} rw - {kind} none rw\n")

    def ready(self, epoch):
        self.fact_file.write_text(
            "timestamp|ok|reason=sampled|facts=2|input_capped=0|dropped_groups=1|source=fixture\n")
        os.utime(self.fact_file, (epoch, epoch))

    def gauges(self, ram=220, swap=0, load="0.05 0.15", cpu="1 2 3 4 5 6 7 8"):
        (self.proc / "meminfo").write_text(f"MemAvailable: {ram * 1024} kB\nSwapTotal: {swap} kB\n")
        (self.proc / "loadavg").write_text(load + "\n")
        (self.proc / "stat").write_text("cpu " + cpu + "\n")

    def reader(self, name, body=None):
        data, stage = self.runner.files(name)
        script = self.root / (trial.READERS[name] + ".py")
        script.write_text(
            "import os, time\n"
            "from pathlib import Path\n"
            "os.umask(0o077)\n"
            "assert 'GHOSTROUTE_LAB_STATE' not in os.environ\n"
            "assert int(os.environ['GHOSTROUTE_EVIDENCE_DEADLINE']) % 300 == 53\n"
            f"data = Path({str(data)!r})\n"
            f"stage = Path({str(stage)!r})\n"
            + (body or "stage.write_text('fixture\\n')\nstage.replace(data)\n")
        )

    def release_readers_at(self, second, pressure):
        release = self.root / "release"
        for name in trial.READERS:
            self.reader(name, f"while not Path({str(release)!r}).exists():\n"
                        "    time.sleep(0.002)\n"
                        "stage.write_text('fixture\\n')\nstage.replace(data)\n")

        def tick():
            if self.clock.elapsed == second:
                release.touch()
            self.advance()
            pressure(self.clock.elapsed)

        self.clock.tick = tick

    def rows(self):
        return [json.loads(row) for row in (self.root / "intervals.jsonl").read_text().splitlines()]

    def status(self):
        return json.loads((self.root / "status.json").read_text())

    def assert_clean(self):
        self.assertEqual(list(self.state.iterdir()), [])
        self.assertTrue(self.fact_file.is_file())

    def test_schedule(self):
        for cycle in range(6):
            expected = trial.MODES[cycle % 4:] + trial.MODES[:cycle % 4]
            actual = [trial.planned_mode(index)
                      for index in range(cycle * 72, (cycle + 1) * 72)]
            self.assertEqual(actual, [mode for mode in expected for _ in range(18)])
        self.assertEqual(trial.next_slot(self.clock.wall + 1), self.clock.wall + 300)

    def test_complete_then_wait_for_last_facts(self):
        with patch.dict(os.environ, {"GHOSTROUTE_LAB_STATE": "ignore"}):
            self.assertEqual(self.runner.run(), 0)
        row, = self.rows()
        self.assertEqual(row["outcome"], "complete")
        self.assertEqual(row["counts"], {"dns": 1, "hosts": 1})
        self.assertEqual(row["min_ram_kib"], 220 * 1024)
        self.assertEqual(row["handoff"], {"facts": 2, "input_capped": 0, "dropped_groups": 1})
        self.assertEqual(self.clock.elapsed, 302)
        self.assertEqual(self.status()["reason"], "deadline")
        self.assertEqual(self.status()["final_handoff"], row["handoff"])
        self.assert_clean()

    def test_incomplete_handoff_metrics_stay_private(self):
        self.fact_file.write_text(
            "timestamp|ok|reason=sampled|facts=2|input_capped=0|dropped_groups=fixture\n")
        os.utime(self.fact_file, (self.clock.time(), self.clock.time()))
        self.assertEqual(self.runner.run(), 0)
        row, = self.rows()
        self.assertEqual(row["outcome"], "complete")
        self.assertIsNone(row["handoff"])
        self.assertNotIn("fixture", (self.root / "intervals.jsonl").read_text())

    def test_timeout_removes_unpublished_stage(self):
        self.reader("dns", "stage.write_text('partial')\ntime.sleep(30)\n")
        self.assertEqual(self.runner.run(), 0)
        row, = self.rows()
        self.assertEqual(row["outcome"], "incomplete")
        self.assertEqual(row["reader_results"]["dns"], "timeout")
        self.assert_clean()

    def test_soft_pause_then_hard_memory_stop(self):
        self.reader("dns", "time.sleep(30)\n")
        self.reader("hosts", "time.sleep(30)\n")

        def tick():
            if self.clock.elapsed == 10:
                self.gauges(ram=127)

        self.clock.tick = tick
        self.assertEqual(self.runner.run(), 1)
        row, = self.rows()
        self.assertEqual(row["pause_reason"], "memory_below_128_mib_for_10s")
        self.assertEqual(self.status()["reason"], "memory_below_128_mib_for_10s")
        self.assertEqual(self.clock.elapsed, 20)
        self.assert_clean()

    def test_immediate_stop_file_signal_and_critical_ram(self):
        for cause in ("stop_file", "signal", "memory_below_100_mib"):
            with self.subTest(cause=cause):
                self.reader("dns", "time.sleep(30)\n")
                self.reader("hosts", "time.sleep(30)\n")

                def tick():
                    if self.clock.elapsed == 10:
                        if cause == "stop_file":
                            (self.root / "stop").touch()
                        elif cause == "signal":
                            self.runner.stop()
                        else:
                            self.gauges(ram=99)

                self.clock.tick = tick
                self.assertEqual(self.runner.run(), int(cause == "memory_below_100_mib"))
                row, = self.rows()
                self.assertEqual(row["outcome"], "aborted")
                self.assertEqual(row["pause_reason"], cause)
                self.assertEqual(self.status()["reason"], cause)
                self.assertEqual(self.clock.elapsed, 10)
                self.assert_clean()
                self.new_fixture()

    def test_preflight_guards_keep_foreign_files(self):
        for case in ("output_conflict", "installed_reader_conflict", "disabled_flag", "swap_enabled",
                     "start_memory", "start_load"):
            with self.subTest(case=case):
                conflict = None
                if case == "output_conflict":
                    conflict = self.runner.files("dns")[0]
                elif case == "installed_reader_conflict":
                    conflict = self.scripts / "lan-flow-hosts.py"
                elif case == "disabled_flag":
                    conflict = self.facts / "events.disabled"
                elif case == "swap_enabled":
                    self.gauges(swap=1024)
                elif case == "start_memory":
                    self.gauges(ram=199)
                else:
                    self.gauges(load="1.00 6.01")
                if conflict is not None:
                    conflict.write_text("foreign\n")
                self.assertEqual(self.runner.run(), 1)
                self.assertEqual(self.rows(), [])
                self.assertEqual(self.status()["reason"], case)
                if conflict is not None:
                    self.assertEqual(conflict.read_text(), "foreign\n")
                self.new_fixture()

    def test_iowait_and_memory_resume(self):
        runner = self.runner
        self.assertEqual(runner.guard("preflight"), "")
        self.iowait = 50
        self.clock.sleep(1)
        self.assertEqual(runner.guard("start"), "iowait")
        self.iowait = 0
        self.gauges(ram=149)
        self.clock.sleep(1)
        self.assertEqual(runner.guard("active"), "memory")
        self.gauges(ram=190)
        self.clock.sleep(1)
        self.assertEqual(runner.guard("start"), "memory")
        self.gauges(ram=200)
        self.clock.sleep(1)
        self.assertEqual(runner.guard("start"), "")

    def test_running_readers_survive_short_memory_and_iowait_bursts(self):
        def pressure(at):
            self.gauges(ram=172 if 10 <= at < 12 else 205)
            self.iowait = 49 if 13 <= at < 20 else 96 if 22 <= at < 28 else 0

        self.release_readers_at(40, pressure)
        self.assertEqual(self.runner.run(), 0)
        row, = self.rows()
        self.assertEqual(row["outcome"], "complete")
        self.assertEqual(row["min_ram_kib"], 172 * 1024)
        self.assertEqual(row["max_iowait_pct"], 96)
        self.assertGreaterEqual(row["low_mem_s"], 1)
        self.assertLess(row["start_s"], 10)
        self.assertGreaterEqual(row["stop_s"], 40)
        self.assert_clean()

    def test_running_readers_pause_on_memory_thresholds(self):
        for ram, stop in ((149, 10), (179, 20)):
            with self.subTest(ram=ram):
                def pressure(at):
                    self.gauges(ram=ram if 10 <= at < 22 else 220)

                self.release_readers_at(40, pressure)
                self.assertEqual(self.runner.run(), 0)
                row, = self.rows()
                self.assertEqual(row["outcome"], "skipped")
                self.assertEqual(row["pause_reason"], "memory")
                self.assertEqual(row["stop_s"], stop)
                self.assertEqual(row["counts"], {"dns": None, "hosts": None})
                self.assert_clean()
                self.new_fixture()

    def test_running_readers_pause_on_sustained_iowait(self):
        for percent, duration in ((10, 20), (35, 15), (60, 10)):
            with self.subTest(percent=percent):
                def pressure(at):
                    self.iowait = percent if 10 <= at < 30 else 0

                self.release_readers_at(40, pressure)
                self.assertEqual(self.runner.run(), 0)
                row, = self.rows()
                self.assertEqual(row["outcome"], "skipped")
                self.assertEqual(row["pause_reason"], "iowait")
                self.assertEqual(row["max_iowait_pct"], percent)
                self.assertEqual(row["stop_s"], 9 + duration)
                self.assert_clean()
                self.new_fixture()

    def test_repeated_minute_bursts_during_capture_preserve_a_full_slot(self):
        def pressure(at):
            elapsed = at % 60
            self.gauges(ram=154 if elapsed == 1 else 173 if elapsed < 6 else 210)
            self.iowait = 90 if elapsed < 7 else 42 if elapsed < 10 else 16 if elapsed < 13 else 0

        self.release_readers_at(285, pressure)
        self.assertEqual(self.runner.run(), 0)
        row, = self.rows()
        self.assertEqual(row["min_ram_kib"], 154 * 1024)
        self.assertEqual(row["outcome"], "complete")
        self.assertEqual(row["counts"], {"dns": 1, "hosts": 1})
        self.assert_clean()

    def test_handoff_applies_stricter_limits_including_elapsed_pressure(self):
        for ram, percent, duration in ((179, 0, 5), (205, 60, 7), (205, 35, 8), (205, 10, 12)):
            with self.subTest(ram=ram, percent=percent):
                def pressure(at):
                    if at >= 280 - duration:
                        self.gauges(ram=ram)
                        self.iowait = percent

                self.release_readers_at(290, pressure)
                self.assertEqual(self.runner.run(), 0)
                row, = self.rows()
                self.assertEqual(row["outcome"], "skipped")
                self.assertEqual(row["pause_reason"], "iowait" if percent else "memory")
                self.assertEqual(row["stop_s"], 280)
                self.assert_clean()
                self.new_fixture()

    def test_start_waits_for_pressure_to_clear_and_caps_the_window(self):
        for release_at, start in ((9, 9), (25, 25), (26, None)):
            with self.subTest(release_at=release_at):
                def pressure(at):
                    self.gauges(ram=172 if at < release_at else 190)
                    self.iowait = 85 if at < release_at else 0

                self.release_readers_at(40, pressure)
                self.assertEqual(self.runner.run(), 0)
                row, = self.rows()
                self.assertEqual(row["start_s"], start)
                self.assertEqual(row["outcome"], "skipped" if start is None else "complete")
                self.assertEqual(row["pause_reason"], "memory" if start is None else "")
                self.assert_clean()
                self.new_fixture()

    def test_offset_preserves_plan_slot_index(self):
        self.runner.offset = 18
        self.assertEqual(self.runner.run(), 0)
        row, = self.rows()
        self.assertEqual(row["epoch"], self.clock.wall)
        self.assertEqual(row["slot_index"], 18)
        self.assertEqual(row["planned_mode"], "baseline")
        self.assertEqual(self.status()["offset"], 18)
        self.assert_clean()

    def test_facts_unavailable_and_baseline(self):
        self.ready(self.clock.wall - trial.SLOT)
        self.clock.tick = lambda: None
        self.assertEqual(self.runner.run(), 0)
        row, = self.rows()
        self.assertEqual(row["pause_reason"], "facts_unavailable")
        self.assertEqual(row["outcome"], "skipped")
        self.assert_clean()

        self.new_fixture()
        with patch.object(trial, "planned_mode", return_value="baseline"):
            self.assertEqual(self.runner.run(), 0)
        row, = self.rows()
        self.assertEqual(row["outcome"], "complete")
        self.assertEqual(row["counts"], {"dns": None, "hosts": None})
        self.assertEqual(row["reader_results"], {})
        self.assert_clean()

    def test_transition_hands_off_before_baseline(self):
        state_at_facts = []

        def tick():
            if self.clock.elapsed % trial.SLOT == 2:
                state_at_facts.append([self.runner.files(name)[0].is_file() for name in trial.READERS])
                self.ready(self.clock.time())

        self.clock.tick = tick
        self.runner.slots = 2
        with patch.object(trial, "planned_mode", side_effect=("both", "baseline")):
            self.assertEqual(self.runner.run(), 0)
        self.assertEqual(state_at_facts[1:], [[True, True], [False, False]])
        self.assertEqual([row["outcome"] for row in self.rows()], ["complete", "complete"])
        self.assert_clean()

    def test_late_facts_can_consume_prior_results_after_launch_window(self):
        state_at_facts = []

        def tick():
            if self.clock.elapsed == 328:
                state_at_facts.extend(self.runner.files(name)[0].is_file() for name in trial.READERS)
                self.ready(self.clock.time())

        self.clock.tick = tick
        self.runner.slots = 2
        self.assertEqual(self.runner.run(), 0)
        first, late = self.rows()
        self.assertEqual(first["outcome"], "complete")
        self.assertEqual(late["pause_reason"], "facts_unavailable")
        self.assertIsNone(late["start_s"])
        self.assertEqual(late["handoff"]["facts"], 2)
        self.assertEqual(state_at_facts, [True, True])
        self.assert_clean()

    def test_zero_exit_without_batch_is_incomplete(self):
        self.reader("hosts", "pass\n")
        self.assertEqual(self.runner.run(), 0)
        row, = self.rows()
        self.assertEqual(row["outcome"], "incomplete")
        self.assertEqual(row["reader_results"]["hosts"], "missing_publication")
        self.assert_clean()

    def test_separate_lock_does_not_replace_journal(self):
        fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError):
                self.runner.run()
            self.assertFalse((self.root / "intervals.jsonl").exists())
        finally:
            os.close(fd)

    def test_disk_mount_cannot_create_trial_files(self):
        self.mounts(kind="ext4")
        with self.assertRaisesRegex(trial.Abort, "not_tmpfs"):
            self.runner.run()
        self.assertFalse((self.root / "intervals.jsonl").exists())
        self.assertFalse((self.root / "status.json").exists())

    def test_slot_count_cli_is_bounded(self):
        for slots in (0, 433):
            with self.subTest(slots=slots):
                result = subprocess.run(
                    [sys.executable, "-I", "-S", "-B", str(SCRIPT), "--slots", str(slots)],
                    capture_output=True, timeout=5,
                )
                self.assertEqual(result.returncode, 2)
                self.assertIn(b"with at least one slot", result.stderr)

        result = subprocess.run(
            [sys.executable, "-I", "-S", "-B", str(SCRIPT), "--offset", "431", "--slots", "2"],
            capture_output=True, timeout=5,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn(b"must fit in the 432-slot plan", result.stderr)

    def test_live_reader_without_rss_stops_trial(self):
        self.release_readers_at(40, lambda _: None)
        with patch.object(trial, "resident_kib",
                          side_effect=lambda proc, pid: 16384 if pid == os.getpid() else 0):
            self.assertEqual(self.runner.run(), 1)
        self.assertEqual(self.status()["reason"], "rss_unavailable")
        self.assert_clean()

    def test_rss_limit_covers_parent_and_both_children(self):
        self.reader("dns", "time.sleep(30)\n")
        self.reader("hosts", "time.sleep(30)\n")
        rss = {os.getpid(): 21 * 1024}

        def tick():
            if self.clock.elapsed == 10:
                for child in self.runner.children.values():
                    rss[child.pid] = 22 * 1024

        self.clock.tick = tick
        with patch.object(trial, "resident_kib", side_effect=lambda proc, pid: rss.get(pid, 16 * 1024)):
            self.assertEqual(self.runner.run(), 1)
        row, = self.rows()
        self.assertEqual(row["peak_rss_kib"], 65 * 1024)
        self.assertEqual(row["pause_reason"], "trial_rss_limit")
        self.assertEqual(self.status()["reason"], "trial_rss_limit")
        self.assertEqual(self.clock.elapsed, 10)
        self.assert_clean()

    def test_unreaped_child_stops_trial_and_preserves_its_lock(self):
        class StuckChild:
            pid = 12345

            def poll(self):
                return None

            def kill(self):
                pass

            def wait(self, *, timeout):
                raise subprocess.TimeoutExpired("stuck test reader", timeout)

        names = []

        def launch(name, _epoch):
            names.append(name)
            lock = self.runner.files(name)[0].with_suffix(".tsv.lock")
            lock.touch(mode=0o600)
            self.runner.locks[lock] = trial.signature(lock)[:2]
            self.runner.children[name] = StuckChild()

        self.runner.slots = 2
        with patch.object(self.runner, "launch", side_effect=launch):
            self.assertEqual(self.runner.run(), 1)
        row, = self.rows()
        self.assertEqual(row["outcome"], "aborted")
        self.assertEqual(row["reader_results"], {"dns": "unreaped", "hosts": "unreaped"})
        self.assertEqual(self.status()["reason"], "reader_unreaped")
        self.assertEqual(names, ["dns", "hosts"])
        self.assertEqual(len(list(self.state.glob("*.tsv.lock"))), 2)

    @unittest.skipUnless(sys.platform == "linux", "requires Linux parent-death signals")
    def test_linux_child_dies_with_supervisor(self):
        code = (
            "import runpy, subprocess, sys, time\n"
            "trial = runpy.run_path(sys.argv[1])\n"
            "child = subprocess.Popen([sys.executable, '-I', '-S', '-B', '-c',"
            " 'import time; time.sleep(10)'], preexec_fn=trial['child_death_signal'](),"
            " start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n"
            "print(child.pid, flush=True)\n"
            "time.sleep(10)\n"
        )
        with subprocess.Popen([sys.executable, "-I", "-S", "-B", "-c", code, str(SCRIPT)],
                              stdout=subprocess.PIPE, text=True) as supervisor:
            child = supervisor.stdout.readline().strip()
            self.assertTrue(child.isdigit())
            supervisor.send_signal(signal.SIGKILL)
            supervisor.wait(timeout=3)
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                try:
                    state = Path(f"/proc/{child}/stat").read_text().rsplit(")", 1)[1].split()[0]
                except FileNotFoundError:
                    break
                if state == "Z":
                    break
                time.sleep(0.01)
            else:
                self.fail("reader survived SIGKILL of supervisor")


if __name__ == "__main__":
    unittest.main()
