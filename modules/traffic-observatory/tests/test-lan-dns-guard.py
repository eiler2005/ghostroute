"""Offline checks for the production DNS capture guard."""

import fcntl
import importlib.util
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "router" / "lan-dns-answers.py"
SPEC = importlib.util.spec_from_file_location("lan_dns_answers", SCRIPT)
DNS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(DNS)
EPOCH = 1_800_000_060
CLIENT = "192.0.2.2"
MAC = bytes(6)
ROW = (EPOCH + 12, CLIENT, "198.51.100.1", "fixture.invalid", 60)


class Clock:
    def __init__(self, elapsed=4):
        self.elapsed = elapsed
        self.health = lambda _: (220, 0, 12, 1, 0)
        self.tick = lambda _: None
        self.wait = 0

    def time(self):
        return EPOCH + self.elapsed

    def monotonic(self):
        return self.elapsed

    def sleep(self, seconds):
        self.elapsed += seconds
        self.wait += self.health(self.elapsed)[4] * seconds
        self.tick(self.elapsed)

    def resources(self):
        ram, swap, rss, load, _ = self.health(self.elapsed)
        return ram * 1024, swap * 1024, rss * 1024, load, int(self.elapsed * 100), int(self.wait)


class FixtureSocket:
    def __init__(self, clock, idle):
        self.clock, self.idle = clock, idle

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def fileno(self):
        return 42

    def bind(self, addr):
        pass

    def settimeout(self, seconds):
        self.timeout = seconds

    def recvfrom(self, size):
        self.clock.sleep(self.timeout)
        if self.idle:
            raise socket.timeout
        return b"fixture", (0, 0, 0, 0, MAC)

    def getsockopt(self, *_):
        return struct.pack("=II", 0, 0)


class GuardedDNSTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name)
        self.state, self.facts, self.trial, self.mode = (
            base / name for name in ("evidence", "facts", "trial", "mode"))
        self.state.mkdir(mode=0o700)
        self.facts.mkdir(mode=0o700)
        self.clock = Clock()
        self.guard = DNS.GuardedDNS(EPOCH, self.clock)
        self.facts_file = self.facts / "lan-flow-facts.status"
        self.write(self.facts_file, b"timestamp|ok|reason=sampled|facts=2\n")
        os.utime(self.facts_file, (EPOCH, EPOCH))
        self.write(self.mode, b"dns\n")
        self.output = self.state / "lan-dns-answers.tsv"
        self.lock = self.state / "lan-dns-answers.tsv.lock"
        self.status_file = self.state / DNS.GUARD_STATUS
        self.history_file = self.state / DNS.GUARD_HISTORY
        patcher = patch.multiple(DNS, STATE=str(self.state), FACTS=str(self.facts),
                                 TRIAL=str(self.trial), NAME_V2=str(base / "v2"),
                                 MODE=str(self.mode), OWNER=os.getuid(),
                                 guard_resources=lambda: self.clock.resources())
        patcher.start()
        self.addCleanup(patcher.stop)

    def write(self, path, data):
        path.write_bytes(data)
        path.chmod(0o600)

    def status(self):
        return json.loads(self.status_file.read_text())

    def observe(self, _leases, deadline, check, checkpoint=None):
        while self.clock.monotonic() < deadline:
            check()
            self.clock.sleep(1)
        return {ROW}

    def run_reader(self, observe=None):
        with patch.object(DNS, "observe", side_effect=observe or self.observe) as observer:
            with patch.object(DNS, "read_leases", return_value={CLIENT: MAC}):
                return self.guard.run(), observer.call_count

    def reset_slot(self, epoch):
        self.clock = Clock(epoch - EPOCH + 4)
        self.guard = DNS.GuardedDNS(epoch, self.clock)
        os.utime(self.facts_file, (epoch, epoch))

    def test_complete_publish_and_anonymous_history(self):
        self.assertEqual(self.run_reader(), (0, 1))
        status = self.status()
        self.assertEqual(status["outcome"], "complete")
        self.assertEqual(status["rows"], 1)
        self.assertEqual((status["start_s"], status["stop_s"]), (5, 293))
        self.assertEqual(status["min_ram_kib"], 220 * 1024)
        self.assertEqual(status["peak_rss_kib"], 12 * 1024)
        self.assertIn("fixture.invalid", self.output.read_text())
        for data in (self.status_file.read_text(), self.history_file.read_text()):
            self.assertNotIn("fixture.invalid", data)
            self.assertNotIn(CLIENT, data)
        self.assertEqual(self.status_file.stat().st_mode & 0o777, 0o600)

    def test_only_complete_previous_poll_counts_reach_the_journal(self):
        counts = b"facts=23|input_capped=0|dropped_groups=1"
        for suffix, expected in (
            (counts, dict(facts=23, input_capped=0, dropped_groups=1)),
            (counts + b"|facts=99", None),
            (b"facts=23|input_capped=0", None),
            (counts + b"x", None),
        ):
            with self.subTest(suffix=suffix):
                self.write(self.facts_file, b"time|ok|reason=sampled|name=fixture.invalid|" + suffix + b"\n")
                os.utime(self.facts_file, (EPOCH, EPOCH))
                self.guard = DNS.GuardedDNS(EPOCH, self.clock)
                self.guard.confirm_facts()
                self.guard.finish()
                line = self.history_file.read_text().splitlines()[-1]
                self.assertEqual(json.loads(line)["handoff"], expected)
                self.assertNotIn("fixture.invalid", line)

    def test_marker_change_removes_previous_own_batch(self):
        self.assertEqual(self.run_reader(), (0, 1))
        previous_lock = self.lock.stat().st_ino
        self.reset_slot(EPOCH + 300)

        def tick(at):
            if at == 309:
                self.write(self.mode, b"off\n")
        self.clock.tick = tick
        self.assertEqual(self.run_reader(), (1, 1))
        self.assertEqual(self.status()["reason"], "mode_disabled")
        self.assertFalse(self.output.exists())
        self.assertEqual(self.lock.stat().st_ino, previous_lock)

    def test_resume_after_rename_with_interrupted_final_status(self):
        self.assertEqual(self.run_reader(), (0, 1))
        previous = self.status()
        previous.update(outcome="committing", candidate=previous["batch"], batch=None)
        self.write(self.status_file, json.dumps(previous).encode())
        self.reset_slot(EPOCH + 300)
        self.assertEqual(self.run_reader(), (0, 1))
        self.assertEqual(self.status()["outcome"], "complete")

    def test_foreign_output_and_active_lock_stay_untouched(self):
        self.write(self.output, b"foreign")
        self.assertEqual(self.run_reader(), (1, 0))
        self.assertEqual(self.status()["reason"], "output_conflict")
        self.assertEqual(self.output.read_bytes(), b"foreign")
        self.output.unlink()
        self.write(self.lock, b"foreign lock")
        with self.lock.open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.run_reader(), (1, 0))
        self.assertEqual(self.status()["reason"], "lock_conflict")
        self.assertEqual(self.lock.read_bytes(), b"foreign lock")

    def test_configuration_conflicts_do_not_create_reader_lock(self):
        self.trial.mkdir(mode=0o700)
        self.assertEqual(self.run_reader(), (1, 0))
        self.assertEqual(self.status()["reason"], "trial_conflict")
        self.trial.rmdir()
        hosts = self.state / "lan-flow-hosts.tsv.lock"
        self.write(hosts, b"foreign")
        self.assertEqual(self.run_reader(), (1, 0))
        self.assertEqual(self.status()["reason"], "hosts_conflict")
        self.assertEqual(hosts.read_bytes(), b"foreign")
        hosts.unlink()
        for name in ("events.disabled", "hosts.disabled", "dns.disabled"):
            flag = self.facts / name
            flag.touch()
            self.assertEqual(self.run_reader(), (1, 0))
            self.assertEqual(self.status()["reason"], "disabled_flag")
            flag.unlink()
        self.mode.chmod(0o640)
        self.assertEqual(self.run_reader(), (1, 0))
        self.assertEqual(self.status()["reason"], "mode_disabled")
        self.assertFalse(self.lock.exists())

    def test_stale_facts_rejected(self):
        os.utime(self.facts_file, (EPOCH - 300, EPOCH - 300))
        self.assertEqual(self.run_reader(), (1, 0))
        self.assertEqual(self.status()["reason"], "facts_unavailable")
        self.assertFalse(self.lock.exists())

    def test_waits_until_25_seconds_for_safe_start(self):
        self.clock.health = lambda at: (190 if at < 25 else 200, 0, 12, 1, 11 if at < 25 else 0)
        self.assertEqual(self.run_reader(), (0, 1))
        self.assertEqual(self.status()["start_s"], 25)
        self.reset_slot(EPOCH + 300)
        self.clock.health = lambda _: (199, 0, 12, 1, 0)
        self.assertEqual(self.run_reader(), (1, 0))
        self.assertEqual(self.status()["reason"], "start_memory")
        self.assertEqual(self.status()["stop_s"], 25)
        self.assertFalse(self.output.exists())

    def preflight_reader(self, receipt, anon=b"8192 kB", ram=192, wait=0):
        self.reset_slot(EPOCH)
        directory = self.state / "proc" / "self"
        directory.mkdir(parents=True, exist_ok=True)
        self.write(directory / "status", b"VmRSS:\t12288 kB\nRssAnon:\t" + anon + b"\n")
        self.clock.health = lambda at: (ram, 0, 12, 1, wait if at <= 7 else 0)
        self.guard = DNS.GuardedDNS(EPOCH, self.clock, preflight=receipt)
        with patch.object(DNS, "PROC", str(directory.parent)):
            return self.run_reader()

    def test_credit_is_limited_to_anonymous_memory_and_the_fresh_launch(self):
        receipt = f"{EPOCH + 2}:204800"
        self.assertEqual(self.preflight_reader(receipt), (0, 1))
        status = self.status()
        self.assertEqual(status["start_s"], 5)
        self.assertEqual(status["min_ram_kib"], 192 * 1024)
        self.assertEqual(status["admission"]["credit_kib"], 8192)
        self.assertFalse(self.guard.prefix_headroom)
        self.assertEqual(self.preflight_reader(receipt, b"12288 kB", 190), (0, 1))
        self.assertEqual(self.status()["admission"]["credit_kib"], 10240)
        for anon, ram in ((b"12288 kB", 189), (b"8191 kB", 192), (b"12289 kB", 192),
                          (b"0 kB", 199), (b"8192 MB", 192), (b"?", 192)):
            with self.subTest(anon=anon, ram=ram):
                self.assertEqual(self.preflight_reader(receipt, anon, ram), (1, 0))
                self.assertEqual(self.status()["reason"], "start_memory")

    def test_unverified_preflight_falls_back_to_the_unadjusted_threshold(self):
        for receipt in (None, "", "garbage", f"{EPOCH}:204799", f"{EPOCH - 1}:204800",
                        f"{EPOCH + 5}:204800", f"{EPOCH + 1}:204800\n", f"{EPOCH}:204800:0"):
            with self.subTest(receipt=receipt):
                self.assertEqual(self.preflight_reader(receipt), (1, 0))
                self.assertEqual(self.status()["reason"], "start_memory")
        self.assertEqual(self.preflight_reader("invalid", ram=200), (0, 1))

    def test_absent_status_or_kernel_without_anonymous_rss_never_gets_credit(self):
        receipt = f"{EPOCH + 1}:204800"
        directory = self.state / "self"
        directory.mkdir()
        with patch.object(DNS, "PROC", str(self.state)):
            self.assertEqual(DNS.launch_budget(receipt, EPOCH, EPOCH + 3), (0, 0))
            self.write(directory / "status", b"VmRSS: 12288 kB\n")
            self.assertEqual(DNS.launch_budget(receipt, EPOCH, EPOCH + 3), (0, 0))

    def test_launch_credit_expires_and_cannot_override_resource_guards(self):
        receipt = f"{EPOCH + 2}:204800"
        # I/O pressure clears after the receipt expires. Do not retain the credit.
        self.assertEqual(self.preflight_reader(receipt, wait=10), (1, 0))
        self.assertEqual(self.status()["reason"], "start_memory")
        self.assertEqual(self.preflight_reader(receipt, ram=99), (1, 0))
        self.assertEqual(self.status()["reason"], "memory_below_100_mib")
        self.assertEqual(self.preflight_reader(receipt, ram=149), (1, 0))
        self.assertEqual(self.status()["reason"], "memory")

    def test_clock_correction_and_capture_do_not_extend_launch_credit(self):
        directory = Path(DNS.STATE) / "proc" / "self"
        directory.mkdir(parents=True)
        self.write(directory / "status", b"RssAnon: 8192 kB\n")
        with patch.object(DNS, "PROC", str(directory.parent)):
            for delayed in (True, False):
                self.reset_slot(EPOCH)
                self.guard = DNS.GuardedDNS(EPOCH, self.clock, preflight=f"{EPOCH + 1}:204800")
                if delayed:
                    self.clock.time = lambda: EPOCH + self.clock.elapsed - (2 if self.clock.elapsed >= 6 else 0)
                    self.clock.health = lambda at: (192, 0, 12, 1, 10 if at <= 6 else 0)
                    self.assertEqual(self.run_reader(), (1, 0))
                    self.assertEqual(self.status()["reason"], "start_memory")
                else:
                    self.clock.health = lambda at: (192 if at < 12 else 175, 0, 12, 1, 0)
                    self.assertEqual(self.run_reader(), (1, 1))
                    self.assertEqual(self.status()["reason"], "memory")
                    self.assertEqual(self.status()["stop_s"], 22)
                    self.assertFalse(self.output.exists())

    def test_late_wakeup_preserves_the_last_admission_failure(self):
        for reason, sample in (("start_memory", (199, 0, 12, 1, 0)),
                               ("iowait", (220, 0, 12, 1, 12)),
                               ("load", (220, 0, 12, 7, 0))):
            with self.subTest(reason=reason):
                self.reset_slot(EPOCH)
                self.clock.health = lambda _: sample
                self.clock.tick = lambda at: setattr(self.clock, "elapsed", at + 0.001)
                self.assertEqual(self.run_reader(), (1, 0))
                self.assertEqual(self.status()["reason"], reason)
                self.assertIsNone(self.status()["start_s"])
                admission = self.status()["admission"]
                self.assertEqual(admission["ram_kib"], sample[0] * 1024)
                self.assertEqual(admission["load"], sample[3])
                self.assertAlmostEqual(admission["iowait_pct"], sample[4], delta=0.2)

    def test_memory_limits_also_apply_while_waiting_for_admission(self):
        for ram, stop in ((149, 4), (179, 14)):
            with self.subTest(ram=ram):
                self.reset_slot(EPOCH)
                self.clock.health = lambda _: (ram, 0, 12, 1, 0)
                self.assertEqual(self.run_reader(), (1, 0))
                self.assertEqual(self.status()["reason"], "memory")
                self.assertEqual(self.status()["stop_s"], stop)

    def test_memory_caps_and_handoff_window(self):
        for start, stop, ram, reason in ((20, 20, 149, "memory"), (20, 20, 99, "memory_below_100_mib"),
                                          (20, 30, 179, "memory"), (282, 287, 179, "memory")):
            with self.subTest(start=start, ram=ram):
                self.reset_slot(EPOCH)
                self.clock.health = lambda at: (ram if at >= start else 220, 0, 12, 1, 0)
                self.assertEqual(self.run_reader(), (1, 1))
                self.assertEqual(self.status()["reason"], reason)
                self.assertEqual(self.status()["stop_s"], stop)
                self.assertFalse(self.output.exists())

    def test_iowait_caps_and_short_burst(self):
        for start, pressure, stop in ((20, 10, 39), (20, 35, 34), (20, 60, 29),
                                      (281, 10, 292), (281, 35, 288), (281, 60, 287)):
            with self.subTest(start=start, pressure=pressure):
                self.reset_slot(EPOCH)
                self.clock.health = lambda at: (220, 0, 12, 1, pressure if at >= start else 0)
                self.assertEqual(self.run_reader(), (1, 1))
                self.assertEqual(self.status()["reason"], "iowait")
                self.assertEqual(self.status()["stop_s"], stop)
        self.reset_slot(EPOCH)
        self.clock.health = lambda at: (173 if 20 <= at < 22 else 220, 0, 12, 1,
                                             85 if 20 <= at < 22 else 0)
        self.assertEqual(self.run_reader(), (0, 1))
        self.assertEqual(self.status()["min_ram_kib"], 173 * 1024)

    def test_swap_rss_and_load_caps(self):
        for reason, after in (("swap_enabled", (220, 1, 12, 1, 0)),
                              ("rss_limit", (220, 0, 33, 1, 0)),
                              ("load", (220, 0, 12, 6.1, 0))):
            with self.subTest(reason=reason):
                self.reset_slot(EPOCH)
                self.clock.health = lambda at: (220, 0, 12, 1, 0) if at < 20 else after
                self.assertEqual(self.run_reader(), (1, 1))
                self.assertEqual(self.status()["reason"], reason)
                self.assertEqual(self.status()["stop_s"], 20)

    def test_idle_socket_and_packet_flow_check_pressure(self):
        for idle in (True, False):
            with self.subTest(idle=idle):
                self.reset_slot(EPOCH)
                self.clock.health = lambda at: (149 if at >= 8 else 220, 0, 12, 1, 0)
                with patch.object(DNS, "time", self.clock), patch.object(
                    socket, "AF_PACKET", 17, create=True
                ), patch.object(
                    socket, "socket", return_value=FixtureSocket(self.clock, idle)
                ), patch.object(DNS, "dns_filter"), patch.object(
                    DNS.fcntl, "ioctl", return_value=bytes(24)
                ), patch.object(DNS, "consume", return_value=[]), patch.object(
                    DNS, "read_leases", return_value={CLIENT: MAC}
                ):
                    self.assertEqual(self.guard.run(), 1)
                self.assertEqual(self.status()["reason"], "memory")
                self.assertEqual(self.status()["stop_s"], 8)

    def timed_reader(self, *, idle=False, drops=(0, 0), changed=False, stop=180, memory=False):
        offset = self.guard.epoch - EPOCH
        stop += offset
        self.clock.health = lambda at: (149 if memory and at >= stop else 220, 0, 12, 1,
                                        15 if not memory and at >= stop else 0)
        reader = FixtureSocket(self.clock, idle)
        losses = iter(drops)
        reader.getsockopt = lambda *_: struct.pack("=II", 10, next(losses))
        def leases(*_):
            return {CLIENT: bytes([1]) * 6 if changed and self.clock.elapsed >= 150 + offset else MAC}
        row = (ROW[0] + offset, *ROW[1:])
        with patch.object(DNS, "time", self.clock), patch.object(
            socket, "AF_PACKET", 17, create=True
        ), patch.object(socket, "socket", return_value=reader), patch.object(
            DNS, "dns_filter"
        ), patch.object(DNS.fcntl, "ioctl", return_value=bytes(24)), patch.object(
            DNS, "consume", return_value=[row, (*row[:3], "zero.invalid", 0),
                                          (*row[:3], "zero.invalid", 120)]
        ), patch.object(DNS, "read_leases", side_effect=leases):
            self.guard.run()
        return self.status()

    def test_interrupted_slot_keeps_verified_prefix_and_anonymous_history(self):
        for idle in (False, True):
            with self.subTest(idle=idle):
                self.reset_slot(EPOCH)
                status = self.timed_reader(idle=idle)
                self.assertEqual((status["reason"], status["outcome"]), ("iowait", "skipped"))
                self.assertEqual(status["prefix"], dict(end_s=150, clients=int(not idle),
                                                       positive=int(not idle), zero=int(not idle)))
                self.assertIsNone(status["rows"])
                self.assertFalse(self.output.exists())
                self.assertEqual(status.get("partial", False), not idle)
                if not idle:
                    prefix = self.state / "lan-dns-prefix.tsv"
                    self.assertEqual(prefix.read_text().splitlines(), [
                        "|".join(map(str, ROW)), "|".join(map(str, (*ROW[:3], "zero.invalid", 0)))])
                    self.assertEqual(prefix.stat().st_mode & 0o777, 0o600)
                for text in (self.status_file.read_text(), self.history_file.read_text()):
                    self.assertNotIn(".invalid", text)
                    self.assertNotIn(CLIENT, text)

    def test_memory_stop_uses_only_an_existing_checkpoint(self):
        for stop in (80, 180):
            with self.subTest(stop=stop):
                self.reset_slot(EPOCH)
                status = self.timed_reader(memory=True, stop=stop)
                self.assertEqual(status["reason"], "memory")
                self.assertEqual(status["stop_s"], stop)
                self.assertEqual(status.get("partial", False), stop > 150)
                self.assertEqual(status["outcome"], "skipped")
                self.assertFalse(self.output.exists())

    def test_prefix_preserves_verified_history_but_never_carries_itself(self):
        self.assertEqual(self.run_reader(), (0, 1))
        self.reset_slot(EPOCH + 300)
        status = self.timed_reader()
        prefix = self.state / "lan-dns-prefix.tsv"
        self.assertTrue(status["partial"])
        self.assertEqual(status["prefix_pair"], [
            DNS.evidence_signature(str(prefix)), DNS.evidence_signature(str(prefix) + ".lock")])
        self.assertEqual(len(prefix.read_text().splitlines()), 3)
        self.reset_slot(EPOCH + 600)
        self.assertTrue(self.timed_reader()["partial"])
        self.assertEqual(len(prefix.read_text().splitlines()), 2)

    def test_optional_prefix_never_truncates_or_overlaps_a_pilot(self):
        with patch.object(DNS, "PREFIX_LIMIT", 2):
            self.assertNotIn("partial", self.timed_reader())
        for flag in (self.facts / "dns.partial.disabled", Path(DNS.NAME_V2)):
            self.reset_slot(EPOCH)
            flag.touch()
            self.assertNotIn("partial", self.timed_reader())
            flag.unlink()
        self.assertFalse((self.state / "lan-dns-prefix.tsv").exists())

    def test_foreign_prefix_cannot_block_a_complete_observation(self):
        prefix = self.state / "lan-dns-prefix.tsv"
        self.write(prefix, b"unrelated")
        status = self.timed_reader(stop=400)
        self.assertEqual(status["outcome"], "complete")
        self.assertEqual(prefix.read_bytes(), b"unrelated")
        self.assertTrue(self.output.exists())

    def test_checkpoint_never_hides_packet_loss_or_claims_a_full_slot(self):
        for first, last in ((1, 0), (0, 1)):
            with self.subTest(first=first):
                self.reset_slot(EPOCH)
                status = self.timed_reader(drops=(first, last), stop=400)
                self.assertEqual((status["outcome"], status["reason"]), ("skipped", "kernel_drops"))
                self.assertNotIn("partial", status)
                self.assertFalse((self.state / "lan-dns-prefix.tsv").exists())
                if first:
                    self.assertNotIn("prefix", status)
                self.assertFalse(self.output.exists())
        self.reset_slot(EPOCH)
        full = self.timed_reader(stop=400)
        self.assertEqual((full["outcome"], full["rows"]), ("complete", 2))
        self.assertNotIn("prefix", full)
        self.assertFalse((self.state / "lan-dns-prefix.tsv").exists())

    def test_checkpoint_requires_stable_leases_and_live_guard(self):
        self.assertNotIn("prefix", self.timed_reader(changed=True))
        self.reset_slot(EPOCH)
        self.assertNotIn("prefix", self.timed_reader(stop=40))

    def test_large_history_evicts_only_whole_lines(self):
        line = json.dumps({"epoch": 1, "pad": "a" * 640}).encode() + b"\n"
        size = 128 * 1024
        self.write(self.history_file, line * (size // len(line)))
        self.timed_reader()
        blob = self.history_file.read_bytes()
        self.assertLessEqual(len(blob), size)
        rows = [json.loads(row) for row in blob.splitlines()]
        self.assertGreater(len(rows), 170)
        self.assertEqual(rows[-1]["prefix"]["positive"], 1)
        self.assertTrue(all(row["epoch"] == 1 for row in rows[:-1]))

    def test_abort_after_staging_never_publishes(self):
        original = self.guard.prepare_commit

        def disable_after_prepare(path):
            original(path)
            self.write(self.mode, b"invalid")
        with patch.object(self.guard, "prepare_commit", side_effect=disable_after_prepare):
            self.assertEqual(self.run_reader(), (1, 1))
        self.assertEqual(self.status()["reason"], "mode_disabled")
        self.assertFalse(self.output.exists())
        self.assertFalse(Path(str(self.output) + ".guard.tmp").exists())

    def test_guard_reuses_rows_and_filters_changed_owners_without_relaxing_ttl(self):
        long = (*ROW[:4], 1500)
        capped = (*ROW[:4], 600)
        veto = (*ROW[:4], 0)
        other = "192.0.2.3"
        moved = (ROW[0], other, *ROW[2:])
        events = {long, capped, veto, moved, ROW}
        with patch.object(DNS, "publish", return_value=1) as publish:
            DNS.publish_observations("dummy", events, EPOCH, EPOCH + 293,
                                     {CLIENT: MAC, other: MAC}, {CLIENT: MAC, other: b"moved!"},
                                     lambda: None)
            self.assertIs(publish.call_args.args[1], events)
            self.assertEqual(events, {ROW, capped, veto})

    def test_lab_keeps_unmodified_lifetimes_and_never_uses_carried_rows(self):
        original = (*ROW[:4], 1200)
        events = {original}
        with patch.object(DNS, "LAB", True), patch.object(DNS, "publish", return_value=1) as publish, \
                patch.object(DNS, "publish_lifetimes") as lifetimes:
            DNS.publish_observations("dummy", events, EPOCH, EPOCH + 293,
                                     {CLIENT: MAC}, {CLIENT: MAC}, lambda: None)
            self.assertIsNot(publish.call_args.args[1], events)
            self.assertEqual(publish.call_args.args[1], {(*ROW[:4], 600)})
            self.assertEqual(lifetimes.call_args.args[1], {original})

    def test_oversized_carried_batch_stops_at_first_excess_record(self):
        import io
        line = "|".join(map(str, ROW)) + "\n"
        prior = io.StringIO(line.replace("fixture", "another") + line + "invalid\n")
        with patch.object(DNS, "HISTORY", 1), self.assertRaisesRegex(DNS.GuardStopped, "history_limit"):
            DNS.carry(prior, {ROW}, EPOCH + 15, {CLIENT}, lambda: None)
        self.assertEqual(prior.tell(), len(line))

    def test_history_is_limited_and_carry_overflow_is_not_complete(self):
        self.write(self.history_file, b'{"epoch":1,"outcome":"skipped"}\n' * 400)
        self.assertEqual(self.run_reader(), (0, 1))
        self.assertEqual(len(self.history_file.read_bytes().splitlines()), 288)
        self.reset_slot(EPOCH + 300)

        def observer(leases, deadline, check, checkpoint=None):
            events = self.observe(leases, deadline, check)
            return {(stamp + 300, client, remote, name, ttl)
                    for stamp, client, remote, name, ttl in events}
        with patch.object(DNS, "HISTORY", 1):
            self.assertEqual(self.run_reader(observer), (1, 1))
        self.assertEqual(self.status()["reason"], "history_limit")
        self.assertFalse(self.output.exists())

    @unittest.skipUnless(sys.platform == "linux", "requires Linux statfs")
    def test_non_tmpfs_directory_rejected(self):
        try:
            fd = DNS.directory_fd(str(self.state))
        except DNS.GuardStopped as exc:
            self.assertEqual(str(exc), "not_tmpfs")
        else:
            os.close(fd)
            self.skipTest("test temporary directory is itself tmpfs")

    def test_cli_fails_closed_without_a_valid_environment(self):
        env = os.environ.copy()
        env["GHOSTROUTE_EVIDENCE_DEADLINE"] = "invalid"
        result = subprocess.run([sys.executable, "-I", "-S", "-B", str(SCRIPT), "--guarded"],
                                env=env, capture_output=True, timeout=5)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stderr, b"")

    def test_cli_dispatches_guard_failure_without_traceback(self):
        source = SCRIPT.read_text().replace("OWNER = 0", "OWNER = os.geteuid()")
        source = source.replace("started = time.time()", f"started = {EPOCH}")
        source = source.replace("fd = directory_fd(STATE)", 'raise GuardStopped("fixture")')
        fixture = self.state / "dns-cli.py"
        fixture.write_text(source)
        env = os.environ.copy()
        env["GHOSTROUTE_EVIDENCE_DEADLINE"] = str(EPOCH + 293)
        result = subprocess.run([sys.executable, "-I", "-S", "-B", str(fixture), "--guarded"],
                                env=env, capture_output=True, timeout=5)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stderr, b"")


if __name__ == "__main__":
    unittest.main()
