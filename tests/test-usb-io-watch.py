"""Check the passive USB experiment without a router or an actual USB device."""
import fcntl
import io
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1] / "modules/traffic-observatory"
W = runpy.run_path(str(ROOT / "router/usb-io-watch.py"))
U = W["usb"]
G = W["run"].__globals__
CLI = runpy.run_path(str(ROOT / "bin/traffic-usb-io"))


def point(n):
    return dict(session="0" * 64, epoch=1000 + n, uptime=100 + n,
                reads=100 + n, read_sectors=100 + 10 * n, writes=100 + n // 2,
                sectors=200 + n * 2, swap=False, errors=0, flushes=None)


class Watch(unittest.TestCase):
    def day_inputs(self, n=1440, status="finished"):
        rows = [[i, 1000+(i-1)*60, 60, 60, 600, 30, 120, 150000, 0, 100] for i in range(1, n+1)]
        counters = dict(confirmed=n//10, attempts=n//10, errors=0, pending=False,
                        logical_bytes=220*(n//10), confirmed_windows=n, confirmed_end=1000+n*60)
        report = dict(start=1000, first=point(0), last=point(n*60), minutes=rows, windows=n,
                      intervals=n, missed=0, usb=counters, status=status, age_s=1)
        checkpoint = W["unpack"](W["Meter"].pack(report))
        space = dict(level="ok", ext4_errors=0, swap=False, total_bytes=16 << 30,
                     used_bytes=1 << 30, available_bytes=14 << 30, inodes=100000, available_inodes=90000)
        return [report, checkpoint, point(-5), point(n*60+2), space, space.copy()]

    def test_watch_review_distinguishes_checkpoint_and_day(self):
        review = CLI["review"]
        report, *rest = self.day_inputs(330, "observing")
        # A stale projection from a file is not independent proof of elapsed time.
        report["io"] = {"at_least_24h": True}
        result = review(report, *rest)
        self.assertEqual(result["status"], "in_progress")
        self.assertEqual(result["seconds"], 19800)
        self.assertFalse(result["full_series"])
        self.assertEqual(review(*self.day_inputs())["status"], "pass")
        for state in ("stopped", "stale", "finished"):
            self.assertEqual(review(dict(report, status=state), *rest)["status"], "blocked")

    def test_watch_review_denies_faults_and_mixed_captures(self):
        review = CLI["review"]
        report, cp, first, last, before, after = self.day_inputs()
        for changes in (dict(attempts=145), dict(logical_bytes=65536*144+1),
                        dict(attempts=144, confirmed=143)):
            self.assertEqual(review(dict(report, usb=dict(report["usb"], **changes)),
                                    cp, first, last, before, after)["status"], "blocked")
        for point_change in (dict(errors=1), dict(swap=True)):
            self.assertEqual(review(report, cp, first, dict(last, **point_change),
                                    before, after)["status"], "blocked")
        for change in (dict(level="critical"), dict(available_bytes=100), dict(available_inodes=0)):
            self.assertEqual(review(report, cp, first, last, before,
                                    dict(after, **change))["status"], "blocked")
        for end in (dict(last, session="1"*64), point(86399), dict(last, writes=200)):
            with self.assertRaises(ValueError):
                review(report, cp, first, end, before, after)
        # A valid receipt on a prefix cannot turn a joint or missing series into a clean day.
        with self.assertRaises(ValueError):
            review(dict(report, traffic_start=1000), cp, first, last, before, after)
        with self.assertRaises(ValueError):
            review(dict(report, usb=dict(report["usb"], uncertain=True)), cp, first, last, before, after)

    def test_watch_review_cli_requires_explicit_complete_result(self):
        with tempfile.TemporaryDirectory() as tmp:
            for n, state, code in ((330, "observing", 2), (330, "stopped", 1), (1440, "finished", 0)):
                args = []
                for i, value in enumerate(self.day_inputs(n, state)):
                    path = Path(tmp) / str(i)
                    path.write_text(json.dumps(value))
                    args.append(path)
                proc = subprocess.run([sys.executable, "-B", ROOT/"bin/traffic-usb-io",
                                       "watch-review", *args], capture_output=True, text=True)
                self.assertEqual(proc.returncode, code, proc.stderr)
                self.assertEqual(json.loads(proc.stdout)["full_series"], code == 0)
                self.assertNotIn("session", proc.stdout)

    def test_watch_review_hour_requires_the_confirmed_final_checkpoint(self):
        review = CLI["review"]
        report, checkpoint, first, last, before, after = self.day_inputs(60)
        report.update(mode="hour", usb=dict(report["usb"], confirmed=2, attempts=2, logical_bytes=440))
        result = review(report, checkpoint, first, last, before, after)
        self.assertEqual((result["status"], result["issues"]), ("diagnostic", []))
        self.assertEqual(result["mode"], "hour")
        self.assertEqual(result["remaining_slots"], 0)
        self.assertFalse(result["full_series"])
        # A confirmed prefix or any lingering doubt is incomplete, even with visible content.
        for bad in (dict(confirmed=1, attempts=1, logical_bytes=220), dict(deferred=True)):
            outcome = review(dict(report, usb=dict(report["usb"], **bad)), checkpoint,
                             first, last, before, after)
            self.assertEqual(outcome["status"], "blocked")
            self.assertIn("incomplete_checkpoint", outcome["issues"])
        prefix, early, *_ = self.day_inputs(30)
        prefix.update(mode="hour", status="observing",
                      usb=dict(prefix["usb"], confirmed=1, attempts=1, logical_bytes=220))
        self.assertEqual(review(prefix, early, first, last, before, after)["status"], "in_progress")
        outcome = review(dict(report, usb=prefix["usb"]),
                         early, first, last, before, after)
        self.assertEqual(outcome["status"], "blocked")
        self.assertIn("incomplete_checkpoint", outcome["issues"])
        gap_row = [4, 1120, 120, 120, 1200, 60, 240, 150000, 0, 100]
        gapped = dict(report, missed=1, intervals=59,
                      minutes=report["minutes"][:2] + [gap_row] + report["minutes"][4:])
        gapped_cp = W["unpack"](W["Meter"].pack(gapped))
        self.assertIn("incomplete_checkpoint", review(gapped, gapped_cp, first, last, before, after)["issues"])
        for bad in (dict(pending=True, attempts=3, attempt_windows=60, attempt_end=4600),
                    dict(errors=1), dict(uncertain=True)):
            with self.assertRaises(ValueError):
                review(dict(report, usb=dict(report["usb"], **bad)), checkpoint, first, last, before, after)
        report["usb"].update(attempts=3, confirmed=3)
        self.assertEqual(review(report, checkpoint, first, last, before, after)["issues"],
                         ["write_budget", "incomplete_checkpoint"])
        day, *rest = self.day_inputs()
        with self.assertRaises(ValueError):
            review(dict(day, mode="hour"), *rest)

    def test_ram_audit_requires_the_same_window_and_its_receipt(self):
        state = dict(start=1000, windows=10, first=point(0), last=point(600),
                     missed=0, intervals=10)
        rows = [[n, 1000 + (n-1)*60, 60, 60, 600, 30, 120, 150000, 0, 100] for n in range(1, 11)]
        disk = dict(state, minutes=rows, traffic_start=999, traffic_gaps=0)
        counters = dict(confirmed=1, errors=0, pending=False, confirmed_windows=10, confirmed_end=1600)
        traffic = dict(start=999, sample_start=1000, sample_end=1600, observed_s=600, windows=10,
                       gaps=0, missing=0, wan_windows=10, wan_tx=99, wan_rx=51,
                       bytes=dict(measured=90, up=12, down=78, udp=90, named=11, app_named=5,
                                  dns=8, app=12, unnamed_udp=79, private=99), io_series=state, usb=counters)
        checkpoint = U.unpack(U.pack(traffic))
        with tempfile.TemporaryDirectory() as tmp:
            files = [Path(tmp)/name for name in ("traffic", "disk", "checkpoint")]
            for path, obj in zip(files, (traffic, disk, checkpoint)):
                path.write_text(json.dumps(obj))
            result = CLI["main"](["ram-audit", *map(str, files)])
            self.assertEqual(result["confirmed_windows"], 10)
            self.assertEqual(result["matched_rows"], 10)
            self.assertNotIn("private", json.dumps(result))
        audit = CLI["ram_audit"]
        for bad in (dict(counters, errors=1), dict(counters, pending=True),
                    dict(counters, uncertain=True), dict(counters, confirmed_end=1599)):
            with self.assertRaises(ValueError):
                audit(dict(traffic, usb=bad), disk, checkpoint)
        for bad in (dict(disk, traffic_start=998), dict(disk, traffic_gaps=1),
                    dict(disk, last=dict(point(600), uptime=701)), dict(disk, windows=11)):
            with self.assertRaises(ValueError):
                audit(traffic, bad, checkpoint)
        for bad in (None, dict(checkpoint, start=998), dict(checkpoint, wan_rx=99),
                    dict(checkpoint, bytes=dict(checkpoint["bytes"], named=10))):
            with self.assertRaises(ValueError):
                audit(traffic, disk, bad)

        deferred = dict(traffic, updated=1600, usb=dict(confirmed=0, attempts=0,
                        pending=False, errors=0, deferred=True))
        later = dict(traffic, updated=1662, sample_end=1660, windows=11,
                     io_series=dict(state, windows=11, last=point(660), intervals=11),
                     usb=dict(counters, attempts=1, attempt_windows=10, attempt_end=1600))
        with self.assertRaises(ValueError):
            audit(deferred, disk, checkpoint)
        with tempfile.TemporaryDirectory() as tmp:
            files = [Path(tmp)/name for name in ("traffic", "disk", "checkpoint", "receipt")]
            for path, obj in zip(files, (deferred, disk, checkpoint, later)):
                path.write_text(json.dumps(obj))
            result = CLI["main"](["ram-audit", *map(str, files)])
            self.assertEqual((result["matched_rows"], result["receipt_windows"]), (10, 11))
        for bad in (dict(later, start=998), dict(later, updated=1599),
                    dict(later, windows=9), dict(later, sample_start=1001),
                    dict(later, io_series=dict(later["io_series"], first=point(1))),
                    dict(later, usb=dict(later["usb"], attempt_end=1599)),
                    dict(later, usb=dict(later["usb"], errors=1)),
                    dict(later, usb=dict(later["usb"], pending=True)),
                    dict(later, usb=dict(later["usb"], uncertain=True)),
                    dict(later, usb=dict(later["usb"], confirmed=2))):
            with self.assertRaises(ValueError):
                audit(deferred, disk, checkpoint, bad)
        for bad in (dict(deferred, usb=dict(deferred["usb"], errors=1)),
                    dict(deferred, usb=dict(deferred["usb"], uncertain=True)),
                    dict(deferred, usb=dict(deferred["usb"], attempts=1)),
                    dict(deferred, usb=dict(deferred["usb"], pending=True)),
                    dict(deferred, wan_rx=99)):
            with self.assertRaises(ValueError):
                audit(bad, disk, checkpoint, later)
        pending = dict(deferred, usb=dict(deferred['usb'], attempts=1, pending=True,
                       attempt_windows=10, attempt_end=1600, deferred=False))
        self.assertEqual(audit(pending, disk, checkpoint, later)["matched_rows"], 10)
        # A previous deferral pushes the next due time beyond a boundary.
        # The next snapshot can be staged before either flag is set.
        staged = dict(deferred, usb=dict(counters, attempts=1, confirmed_windows=5,
                                         confirmed_end=1300, deferred=False))
        delayed = dict(later, usb=dict(later['usb'], attempts=2, confirmed=2))
        self.assertEqual(audit(staged, disk, checkpoint, delayed)["receipt_windows"], 11)
        with self.assertRaises(ValueError):
            audit(dict(staged, usb=dict(staged['usb'], confirmed_end=1600)), disk, checkpoint, delayed)
        with self.assertRaises(ValueError):
            audit(dict(staged, usb=dict(staged['usb'], confirmed_windows=10)), disk, checkpoint, delayed)

    def test_inline_report_reads_only_consistent_prefix_without_traffic_details(self):
        state = dict(start=1000, windows=1, first=point(0), last=point(60), missed=0, intervals=1)
        report = dict(io_series=state, start=999, windows=1, updated=1060, gaps=0,
                      status="trial", apps={"private": 1})
        def remote(command):
            self.assertIn("root=/tmp/ghostroute-ram-pilot", command)
            return (b"live\n1063\n" + json.dumps(report).encode()
                    + b"\n[1,1000,60,60,600,30,120,150000,0,100]\n[2")
        pilot = runpy.run_path(str(ROOT / "lib/usb_io_remote.py"))
        with patch("runpy.run_path", return_value=dict(pilot, remote=remote)):
            result = CLI["main"](["ram-io-report"])
            self.assertEqual((result["traffic_start"], result["age_s"]), (999, 3))
            self.assertEqual(result["io"]["host_bytes"], 61440)
            self.assertNotIn("apps", result)
            report["windows"] = 2
            with self.assertRaises(ValueError):
                CLI["main"](["ram-io-report"])

    def test_inline_ledger_has_no_writer_and_keeps_real_elapsed_time(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(G, MINUTES=Path(d)/"minutes"), \
                patch.object(U, "sample", side_effect=[point(n) for n in (0, 60, 211, 240)]), \
                patch.object(U, "Writer") as writer, patch("os.fork") as fork:
            meter = W["Inline"]()
            meter.observe(139000, dict(one=2.5, five=2.1, blocked=1))
            meter.observe(119000, dict(one=1, five=3, blocked=4))
            meter.close_window(1)
            meter.observe(145000, dict(one=2.5, five=1, blocked=0))
            meter.close_window(2)
            rows = list(map(json.loads, G["MINUTES"].read_bytes().splitlines()))
            self.assertEqual(rows[0][7:], [119000, 4, 300])
            self.assertEqual(rows[1][7:], [145000, 0, 250])
            output = CLI["summarize"](meter.data, rows)
            self.assertEqual(output["io"]["seconds"], 211)
            self.assertEqual(output["io"]["completed_reads"], 211)
            with self.assertRaises(ValueError):
                meter.close_window(2)
            writer.assert_not_called()
            fork.assert_not_called()

    def test_device_failure_and_counter_resets_are_not_deltas(self):
        for change in (dict(session="1"*64), dict(errors=1), dict(swap=True),
                       dict(reads=0), dict(sectors=0), dict(epoch=1060 + 31), dict(uptime=80)):
            with self.assertRaises(ValueError):
                W["deltas"](point(0), dict(point(60), **change))

    def test_ledger_and_delayed_boundary(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(G, MINUTES=Path(d)/"minutes"):
            report = dict(first=point(0), last=point(0), start=1000, windows=0, missed=0,
                          intervals=0, max_blocked=0, max_load_100=0, min_kib=140000)
            for n in (1, 2, 4, 5, 10):
                W["record"](report, point(60*n), n, (130000, 2, 280))
            rows = list(map(json.loads, G["MINUTES"].read_bytes().splitlines()))
            checked = CLI["summarize"](report, rows)
            self.assertEqual((checked["missed"], checked["intervals"]), (5, 5))
            self.assertEqual(checked["io"]["read_bytes"], 6000 * 512)
            raw = W["Meter"].pack(report)
            self.assertEqual(W["unpack"](raw)["reads"], 600)
            with self.assertRaises(ValueError):
                U.unpack(raw)
            for modified in (raw[:-1], raw.replace(b'"reads":600', b'"reads":100'),
                             U.wrap(dict(W["unpack"](raw), extra="unexpected"))):
                with self.assertRaises(ValueError):
                    W["unpack"](modified)
            for bad in (rows[:-1], rows + rows[-1:], rows[::-1], rows[:1] + rows[:1] + rows[2:],
                        [[]] + rows[1:], rows[:-1] + [[1]]):
                with self.assertRaises(ValueError):
                    CLI["summarize"](report, bad)
            # A shifted timestamp leaves both the row counts and byte totals intact.
            for index, wrong in ((0, 990), (1, rows[0][1]), (2, rows[2][1]+40)):
                changed = [list(row) for row in rows]
                changed[index][1] = wrong
                with self.assertRaises(ValueError):
                    CLI["summarize"](report, changed)
            rows[1][3] += 1
            with self.assertRaises(ValueError):
                CLI["summarize"](report, rows)

    def test_abort_records_the_rejected_reading_outside_closed_minutes(self):
        readings = ((150000, 0), (98303, 0), (150000, 1024))
        def fake_proc(path):
            if path == "/proc/stat":
                return io.StringIO("procs_blocked 2\n")
            return io.StringIO(f"MemAvailable: {free} kB\nSwapTotal: {swap} kB\n")
        for free, swap in readings:
            with patch.dict(G, open=fake_proc), patch.object(W["resource"], "getrusage",
                    return_value=SimpleNamespace(ru_maxrss=18000)):
                if free == 150000 and not swap:
                    self.assertEqual(W["health"]()[:2], (free, 2))
                    continue
                with self.assertRaises(RuntimeError) as raised:
                    W["health"]()
            self.assertEqual(str(raised.exception), "swap" if swap else "memory")
            self.assertEqual(raised.exception.sample["available_kib"], free)
            self.assertEqual(raised.exception.sample["swap_kib"], swap)
            self.assertEqual(raised.exception.sample["blocked"], 2)

        free, swap = 131071, 0
        with patch.dict(G, open=fake_proc), patch.object(W["resource"], "getrusage",
                return_value=SimpleNamespace(ru_maxrss=18000)):
            with self.assertRaises(W["HealthStop"]) as raised:
                W["health"](131072)
            self.assertEqual(str(raised.exception), "memory")
            free = 131072
            self.assertEqual(W["health"](131072)[:2], (131072, 2))

    def test_real_clock_loop_with_simulated_day_and_pressure(self):
        for busy, stop, expected in ((False, False, 144), (True, False, 0), (False, True, 0)):
            with self.subTest(busy=busy, stop=stop), tempfile.TemporaryDirectory() as d:
                now = [0]
                clock = SimpleNamespace(monotonic=lambda: now[0], sleep=lambda t: now.__setitem__(0, now[0]+t))
                def health():
                    if stop and now[0] >= 100:
                        raise W["HealthStop"]("memory", dict(available_kib=97000, swap_kib=0, blocked=2))
                    return (150000, int(busy and now[0] > 0), 200)
                with patch.dict(G, time=clock, health=health, publish=lambda r: last.update(r),
                                MINUTES=Path(d)/"minutes", STOP=Path(d)/"stop"), \
                        patch.object(U, "inspect", return_value=(None, None)) as inspect, \
                        patch.object(W["Meter"], "idle", return_value=True), \
                        patch.object(U, "sample", side_effect=lambda: point(int(now[0]))), \
                        patch("os.nice"), patch("os.umask"), patch("os.fork", return_value=42) as fork, \
                        patch("os.waitpid", return_value=(42, 0)):
                    last = {}
                    W["run"]()
                self.assertEqual(inspect.call_args.args[0], U.IO_NAME)
                self.assertNotEqual(U.IO_NAME, U.NAME)
                self.assertEqual(fork.call_count, expected)
                self.assertEqual(last["usb"]["confirmed"], expected)
                self.assertEqual(last.get("reason"), "memory" if stop else None)
                if stop:
                    self.assertEqual(last["rejected"]["available_kib"], 97000)
                    self.assertEqual((last["windows"], last["min_kib"]), (1, 150000))
                else:
                    self.assertEqual((last["windows"], last["missed"]), (1440, 0))
                    self.assertEqual(last["status"], "finished")
                    self.assertLessEqual(last["usb"]["logical_bytes"], 144*65536)
                    self.assertEqual(bool(last["usb"]["pressure_skips"]), busy)

    def test_hour_finishes_and_never_bypasses_checkpoint_guards(self):
        scenarios = (
            ("quiet", lambda _: False, (1800, 3600)),
            ("jitter", lambda _: False, (1800.25, 3600.25)),
            ("jitter_pressure", lambda t: t > 3600, (1800.25,)),
            ("deferred", lambda t: 1800 <= t < 2110, (2130,)),
            ("terminal_pressure", lambda t: t >= 3600, (1800,)),
            ("no_quiet_write", lambda t: t >= 1800, ()),
            ("failed_second_write", lambda _: False, (1800, 3600)),
            ("late_first", lambda t: 1800 <= t < 1850, (1860, 3660)),
            ("drain_pressure_clears", lambda t: t >= 3600 and t < 3610, (1800, 3630)),
            ("drain_sustained", lambda t: t >= 3600, (1800,)),
            ("drain_stop", lambda t: t >= 3600, (1800,)),
            ("drain_memory", lambda t: t >= 3600, (1800,)),
            ("drain_storage", lambda t: t >= 3600, (1800,)),
        )
        for name, busy, expected in scenarios:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as d:
                now = [0]
                samples = [0]
                def sleep(seconds):
                    now[0] += seconds
                    if name.startswith("jitter") and now[0] == 1800:
                        now[0] += 0.25
                clock = SimpleNamespace(monotonic=lambda: now[0], sleep=sleep)
                def health(min_free=98304):
                    self.assertEqual(min_free, 131072 if now[0] else 98304)
                    if name == "drain_stop" and now[0] >= 3610:
                        (Path(d)/"stop").touch()
                    if name == "drain_memory" and now[0] >= 3620:
                        raise W["HealthStop"]("memory", dict(at=0, available_kib=97000,
                                                             swap_kib=0, rss_peak_kib=18000, blocked=2))
                    if name == "drain_storage" and now[0] >= 3620:
                        raise RuntimeError("storage")
                    return (196608, int(busy(now[0])), 200)
                def sample():
                    samples[0] += 1
                    return point(int(now[0]))
                sent = []
                def fork():
                    sent.append(now[0])
                    return 42
                def waitpid(*_):
                    return 42, 256 if name == "failed_second_write" and len(sent) == 2 else 0
                last = {}
                with patch.dict(G, time=clock, health=health, publish=lambda r: last.update(r),
                                MINUTES=Path(d)/"minutes", STOP=Path(d)/"stop"), \
                        patch.object(U, "inspect", return_value=(None, None)), \
                        patch.object(W["Meter"], "idle", return_value=True), \
                        patch.object(U, "sample", side_effect=sample), \
                        patch("os.nice"), patch("os.umask"), patch("os.fork", fork), patch("os.waitpid", waitpid):
                    W["run"](hour=True)
                    rows = list(map(json.loads, G["MINUTES"].read_bytes().splitlines()))
                self.assertEqual(tuple(sent), expected)
                # No extra sample or slot, and no write starts after the 90s drain budget.
                self.assertEqual(samples[0], 61)
                self.assertLessEqual(now[0], 3690)
                self.assertTrue(all(t < 3690 for t in sent))
                self.assertEqual((last["mode"], last["windows"], last["missed"]), ("hour", 60, 0))
                self.assertEqual(CLI["summarize"](last, rows)["io"]["seconds"], 3600)
                if name == "failed_second_write":
                    self.assertEqual((last["status"], last["reason"]), ("stopped", "write"))
                    self.assertTrue(last["usb"]["uncertain"])
                    self.assertEqual(last["usb"]["confirmed_windows"], 30)
                elif name in ("drain_stop", "drain_memory", "drain_storage"):
                    self.assertEqual(last["status"], "stopped")
                    self.assertEqual(last["reason"], {"drain_stop": "stop", "drain_memory": "memory",
                                                      "drain_storage": "storage"}[name])
                    self.assertEqual(last["usb"]["confirmed"], 1)
                    if name == "drain_memory":
                        self.assertEqual(last["rejected"]["available_kib"], 97000)
                else:
                    self.assertEqual(last["status"], "finished")
                    self.assertEqual(last["usb"]["confirmed"], len(expected))
                self.assertFalse(last["usb"]["pending"])
                if name == "drain_sustained":
                    space = dict(level="ok", ext4_errors=0, swap=False, total_bytes=16 << 30,
                                 used_bytes=1 << 30, available_bytes=14 << 30,
                                 inodes=100000, available_inodes=90000)
                    # The durable checkpoint is still the confirmed 30-window prefix.
                    checkpoint = W["unpack"](W["Meter"].pack(dict(last, windows=30, last=point(1800))))
                    outcome = CLI["review"](dict(last, minutes=rows, age_s=1), checkpoint,
                                            point(-5), point(3602), space, space.copy())
                    self.assertEqual(outcome["status"], "blocked")
                    self.assertIn("incomplete_checkpoint", outcome["issues"])
                    self.assertFalse(outcome["full_series"])

    def test_hour_preflight_checks_memory_before_opening_writer(self):
        with patch.dict(G, health=lambda: (196607, 0, 200)), patch.object(U, "inspect") as inspect, \
                patch("os.nice"), patch("os.umask"), self.assertRaisesRegex(SystemExit, "busy"):
            W["run"](hour=True)
        inspect.assert_not_called()

    def test_audit_matches_only_the_confirmed_prefix(self):
        rows = [[n, 1000 + (n-1)*60, 60, 60, 600, 30, 120, 150000, 0, 100] for n in range(1, 21)]
        counters = dict(confirmed=1, errors=0, pending=False, confirmed_windows=10, confirmed_end=1600)
        report = dict(start=1000, first=point(0), last=point(1200), minutes=rows, windows=20,
                      intervals=20, missed=0, usb=counters, status="observing")
        checkpoint = W["unpack"](W["Meter"].pack(dict(report, windows=10, last=point(600))))
        result = CLI["audit"](report, checkpoint)
        self.assertEqual(result["matched_rows"], 10)
        self.assertEqual(result["remaining_slots"], 10)
        self.assertFalse(result["full_series"])
        uncertain = dict(report, status="stopped", usb=dict(
            counters, errors=1, pending=True, paused="timeout", uncertain=True))
        latest = W["unpack"](W["Meter"].pack(report))
        result = CLI["reconcile"](uncertain, latest)
        self.assertEqual(result["content_windows"], 20)
        self.assertEqual(result["confirmed_windows"], 10)
        self.assertFalse(result["durability_confirmed"])
        with self.assertRaises(ValueError):
            CLI["audit"](uncertain, latest)
        with self.assertRaises(ValueError):
            CLI["reconcile"](uncertain, dict(latest, writes=0))
        for bad in (None, dict(checkpoint, start=900), dict(checkpoint, sample_end=1500),
                    dict(checkpoint, windows=20), dict(checkpoint, reads=1200), dict(checkpoint, missed=1)):
            with self.assertRaises(ValueError):
                CLI["audit"](report, bad)
        for bad in (dict(counters, pending=True), dict(counters, errors=1), dict(counters, confirmed=0)):
            with self.assertRaises(ValueError):
                CLI["audit"](dict(report, usb=bad), checkpoint)

    def test_fixed_payload_and_read_only_report(self):
        responses = []
        def remote(command, payload=b""):
            responses.append((command, payload))
            if payload:
                return b"started\n"
            return b'ended\n1001\n{"status":"observing","updated":1000,"windows":0,"intervals":0,"missed":0}\n'
        pilot = runpy.run_path(str(ROOT / "lib/usb_io_remote.py"))
        with patch("runpy.run_path", return_value=dict(pilot, remote=remote)):
            started = CLI["main"](["watch-start"])
            self.assertTrue(started["started"])
            self.assertIn("mkdir -m 700", responses[0][0])
            self.assertIn("ghostroute-ram-pilot", responses[0][0])
            with tarfile.open(fileobj=io.BytesIO(responses[0][1])) as tar:
                self.assertEqual(set(tar.getnames()), {"lan-ram-usb.py", "usb-io-watch.py"})
                for entry in tar:
                    self.assertEqual(entry.mode, 0o600)
                    self.assertEqual(tar.extractfile(entry).read(), (ROOT/"router"/entry.name).read_bytes())
            self.assertEqual(CLI["main"](["watch-report"])["reason"], "interrupted")
            self.assertFalse(responses[1][1])
            self.assertNotIn("mkdir", responses[1][0])
            hour = CLI["main"](["watch-hour"])
            command, payload = responses[2]
            self.assertEqual(hour, started)
            self.assertIn("minimum=196608", command)
            self.assertIn("usb-io-watch.py run-hour", command)
            self.assertIn("ghostroute-ram-pilot /tmp/ghostroute-udp-pilot", command)
            self.assertEqual(subprocess.run(["sh", "-n"], input=command, text=True).returncode, 0)
            with tarfile.open(fileobj=io.BytesIO(payload)) as tar:
                self.assertEqual(sorted(tar.getnames()), sorted(started["sha256"]))
            with self.assertRaises(SystemExit):
                CLI["main"](["watch-hour", "unexpected"])

    def test_remote_helper_is_standalone_and_targets_io_watch(self):
        path = ROOT / "lib/usb_io_remote.py"
        helper = runpy.run_path(str(path))
        with patch.dict(os.environ, {}, clear=True), patch("subprocess.run") as run:
            run.return_value.returncode = 0
            run.return_value.stdout = b"ready"
            self.assertEqual(helper["remote"]("sample", b"probe"), b"ready")
            self.assertEqual(run.call_args.args[0][-2:],
                             [str(ROOT.parent / "shared/lib/router-health-common.sh"), "sample"])
            self.assertEqual(run.call_args.kwargs["input"], b"probe")
        self.assertIn("root=/tmp/ghostroute-io-watch", helper["BASE"])
        self.assertIn("root=/tmp/ghostroute-ram-pilot", helper["RAM_BASE"])
        self.assertNotIn("traffic-udp-pilot", path.read_text())
        self.assertNotIn("traffic-udp-pilot", (ROOT / "bin/traffic-usb-io").read_text())

    def test_watch_start_shell_syntax_and_existing_lab_guard(self):
        responses = []
        def remote(command, payload=b""):
            responses.append(command)
            return b"started\n"
        pilot = runpy.run_path(str(ROOT / "lib/usb_io_remote.py"))
        with patch("runpy.run_path", return_value=dict(pilot, remote=remote)):
            CLI["main"](["watch-start"])
        command = responses[0]
        proc = subprocess.run(["sh", "-n"], input=command, capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("if test -e /tmp/ghostroute-lab", command)
        self.assertLess(command.index("/tmp/ghostroute-lab"), command.index("mkdir -m 700"))
        code = command.split("<<'PY' || exit 1\n", 1)[1].split("\nPY\n", 1)[0]
        with tempfile.TemporaryDirectory() as tmp:
            lab = Path(tmp) / "lab"
            lab.mkdir()
            lab.chmod(0o700)
            script = compile(code.replace("/tmp/ghostroute-lab", str(lab)), "lab-guard", "exec")
            real_fstat = os.fstat
            def root_owned(fd):
                info = real_fstat(fd)
                return SimpleNamespace(st_uid=0, st_mode=info.st_mode)
            with patch("os.fstat", root_owned):
                exec(script)
                fd = os.open(lab, os.O_DIRECTORY | os.O_RDONLY)
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    with self.assertRaises(OSError):
                        exec(script)
                finally:
                    os.close(fd)
                lab.chmod(0o755)
                with self.assertRaises(SystemExit):
                    exec(script)
                lab.chmod(0o700)
            with patch("os.fstat", return_value=SimpleNamespace(st_uid=1, st_mode=0o700)):
                with self.assertRaises(SystemExit):
                    exec(script)
            link = Path(tmp) / "link"
            link.symlink_to(lab)
            with self.assertRaises(OSError):
                exec(compile(code.replace("/tmp/ghostroute-lab", str(link)), "lab-guard", "exec"))


if __name__ == "__main__":
    unittest.main()
