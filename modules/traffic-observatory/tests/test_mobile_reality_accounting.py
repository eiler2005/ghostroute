import fcntl
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch


SCRIPT = Path(__file__).resolve().parents[1] / "router/mobile-reality-accounting-refresh"
READER = SCRIPT.read_text().split("<<'PY'\n", 1)[1].split("\nPY\n", 1)[0]
DAY = "2026-01-02"
YESTERDAY = "2026-01-01"


def line(ip, day=DAY, ending=":9999\n"):
    return f"+0000 {day} 12:00:00 INFO [1 0ms] inbound/vless[reality-in]: inbound connection from {ip}{ending}"


class MobileAccountingTests(unittest.TestCase):
    def setUp(self):
        private = tempfile.TemporaryDirectory()
        self.addCleanup(private.cleanup)
        self.root = Path(private.name)
        self.log = self.root / "source.log"
        self.state = self.root / "state"
        self.state.mkdir(mode=0o700)
        self.enabled = self.state / "enabled"
        self.enabled.touch(mode=0o600)
        self.calls = self.root / "calls"
        self.meminfo = self.root / "meminfo"
        self.meminfo.write_text("MemAvailable: 524288 kB\nSwapTotal: 0 kB\n")
        for name, script in {
            "date": 'printf "%s\\n" "$FIXTURE_DAY"',
            "iptables": '[ "$3" = "-C" ] && exit 1\nprintf "%s\\n" "$*" >> "$RULE_CALLS"',
        }.items():
            path = self.root / name
            path.write_text("#!/bin/sh\n" + script + "\n")
            path.chmod(0o700)
        self.env = dict(os.environ, PATH=f"{self.root}:{os.environ['PATH']}", FIXTURE_DAY=DAY,
                        GHOSTROUTE_RUNTIME_ENV=str(self.root / "no-runtime-env"),
                        HOME_REALITY_PORT="1", SINGBOX_LOG=str(self.log),
                        MOBILE_REALITY_CURSOR_DIR=str(self.state),
                        MOBILE_REALITY_CURSOR_PYTHON=sys.executable,
                        MOBILE_REALITY_MEMINFO=str(self.meminfo), RULE_CALLS=str(self.calls))
        self.reader = {"__name__": "fixture"}
        exec(compile(READER, str(SCRIPT), "exec"), self.reader)

    def refresh(self):
        self.calls.write_text("")
        subprocess.run(["sh", str(SCRIPT)], env=self.env, check=True, timeout=10)
        return self.calls.read_text().splitlines()

    def equivalent(self, ips):
        actual = self.refresh()
        self.enabled.unlink()
        try:
            baseline = self.refresh()
        finally:
            self.enabled.touch(mode=0o600)
        self.assertEqual(actual, baseline)
        self.assertEqual([rule.split()[5] for rule in actual if " -A " in rule and " -s " in rule],
                         [ip + "/32" for ip in sorted(ips)])

    def cursor(self):
        return json.loads((self.state / "cursor").read_bytes().split(b"\n", 1)[1])

    def receipt(self):
        return (self.state / "last-refresh").read_text()

    def test_receipt_fields_cold_append_noop_and_truncation(self):
        self.log.write_text(line("192.0.2.1"))
        end = self.log.stat().st_size
        before = int(time.time())
        self.equivalent(["192.0.2.1"])
        self.assertRegex(self.receipt(), r"^[0-9]+ 0 [0-9]+ [0-9]+\n$")
        stamp = int(self.receipt().split()[0])
        self.assertTrue(before <= stamp <= int(time.time()))
        self.assertEqual(self.receipt().split()[2:], [str(end), str(end)])
        info = (self.state / "last-refresh").stat()
        self.assertEqual((stat.S_IMODE(info.st_mode), info.st_nlink), (0o600, 1))
        with self.log.open("a") as stream:
            stream.write(line("192.0.2.2"))
        appended = self.log.stat().st_size
        self.equivalent(["192.0.2.1", "192.0.2.2"])
        self.assertEqual(self.receipt().split()[1:], ["1", str(appended), str(appended - end)])
        (self.state / "last-refresh").write_text("stale\n")
        self.equivalent(["192.0.2.1", "192.0.2.2"])
        self.assertEqual(self.receipt().split()[1:], ["1", str(appended), "0"])
        self.log.write_text(line("192.0.2.3"))
        self.equivalent(["192.0.2.3"])
        size = self.log.stat().st_size
        self.assertEqual(self.receipt().split()[1:], ["0", str(size), str(size)])

    def test_receipt_stays_stale_on_fallback_and_expiry(self):
        self.log.write_text(line("192.0.2.1"))
        self.equivalent(["192.0.2.1"])
        receipt = self.state / "last-refresh"
        before = b"stale\n"
        receipt.write_bytes(before)
        self.enabled.chmod(0o644)
        self.assertTrue(any("192.0.2.1/32" in rule for rule in self.refresh()))
        self.assertEqual(receipt.read_bytes(), before)
        self.enabled.chmod(0o600)
        past = time.time() - 3661
        os.utime(self.enabled, (past, past))
        with self.log.open("a") as stream:
            stream.write(line("192.0.2.2"))
        self.assertTrue(any("192.0.2.2/32" in rule for rule in self.refresh()))
        self.assertEqual(receipt.read_bytes(), before)

    def test_failed_receipt_publication_never_blocks_rules(self):
        self.log.write_text(line("192.0.2.1"))
        (self.state / "last-refresh").mkdir()
        self.assertTrue(any("192.0.2.1/32" in rule for rule in self.refresh()))
        self.assertTrue((self.state / "cursor").exists())
        self.assertTrue((self.state / "last-refresh").is_dir())
        self.assertFalse((self.state / ".last-refresh").exists())

    def test_receipt_failure_keeps_output_and_cursor_without_fallback(self):
        self.log.write_text(line("192.0.2.1"))
        fd = os.open(self.state, os.O_RDONLY)
        self.addCleanup(os.close, fd)
        ips, stats = self.reader["refresh"](fd, self.log, DAY)
        for error in (OSError, MemoryError):
            with self.subTest(error=error), patch("sys.stdout", new_callable=io.StringIO) as out, \
                    patch.dict(self.reader, publish=Mock(side_effect=error)):
                self.reader["emit"](fd, ips, stats)
                self.assertEqual(out.getvalue(), "192.0.2.1\n")
                self.assertEqual(self.cursor()["ips"], ["192.0.2.1"])

    def test_failed_output_has_no_fresh_receipt(self):
        self.log.write_text(line("192.0.2.1"))
        fd = os.open(self.state, os.O_RDONLY)
        self.addCleanup(os.close, fd)
        with patch("sys.stdout") as out:
            out.flush.side_effect = OSError
            with self.assertRaises(OSError):
                self.reader["emit"](fd, *self.reader["refresh"](fd, self.log, DAY))
        self.assertFalse((self.state / "last-refresh").exists())

    def test_cold_incremental_and_rebuilt_chains(self):
        self.log.write_text(line("192.0.2.1") + line("192.0.2.2", YESTERDAY)
                            + line("192.0.2.1") + line("999.0.0.1") + line("2001:db8::1"))
        self.equivalent(["192.0.2.1"])
        offset = self.cursor()["offset"]
        self.assertEqual(offset, self.log.stat().st_size)
        with self.log.open("a") as stream:
            stream.write(line("192.0.2.3"))
        self.equivalent(["192.0.2.1", "192.0.2.3"])
        self.assertGreater(self.cursor()["offset"], offset)
        self.equivalent(["192.0.2.1", "192.0.2.3"])

    def test_rollover_missing_and_renamed_logs(self):
        self.log.write_text(line("192.0.2.1") + line("192.0.2.2", YESTERDAY))
        self.equivalent(["192.0.2.1"])
        self.env["FIXTURE_DAY"] = YESTERDAY
        self.equivalent(["192.0.2.2"])
        inode = self.log.stat().st_ino
        self.log.rename(self.root / "rotated")
        self.equivalent([])
        self.assertFalse((self.state / "cursor").exists())
        self.log.write_text(line("192.0.2.3", YESTERDAY) + line("192.0.2.4"))
        self.assertNotEqual(self.log.stat().st_ino, inode)
        self.equivalent(["192.0.2.3"])
        # Also rotate directly from one populated inode to another.
        self.log.rename(self.root / "rotated-again")
        self.log.write_text(line("192.0.2.5", YESTERDAY))
        self.equivalent(["192.0.2.5"])

    def test_same_size_rewrite_shrink_and_truncate_regrow(self):
        self.log.write_text("x" * 5000 + "\n" + line("192.0.2.1") + "z" * 5000 + "\n")
        before = self.log.stat()
        self.equivalent(["192.0.2.1"])
        # Only the middle changes. A size/anchor-only check would miss this.
        with self.log.open("r+") as stream:
            stream.seek(5001)
            stream.write(line("192.0.2.2"))
        self.assertEqual(self.log.stat().st_size, before.st_size)
        self.equivalent(["192.0.2.2"])
        self.log.write_text("x" * 5000 + "\n" + line("192.0.2.3") + "w" * 6000 + "\n")
        self.assertEqual(self.log.stat().st_ino, before.st_ino)
        self.equivalent(["192.0.2.3"])
        self.log.write_text(line("192.0.2.4"))
        self.equivalent(["192.0.2.4"])

    def test_partial_record_is_replayed_without_stale_prefix(self):
        complete = line("192.0.2.1")
        self.log.write_text(complete + line("192.0.2.2", ending=""))
        self.equivalent(["192.0.2.1", "192.0.2.2"])
        self.assertEqual(self.cursor()["offset"], len(complete))
        self.assertEqual(self.cursor()["ips"], ["192.0.2.1"])
        with self.log.open("a") as stream:
            stream.write("0:9999\n")
        self.equivalent(["192.0.2.1", "192.0.2.20"])
        self.assertEqual(int(self.receipt().split()[3]), self.log.stat().st_size - len(complete))

    def test_corruption_restart_crash_and_overlap(self):
        self.log.write_text(line("192.0.2.1"))
        self.equivalent(["192.0.2.1"])
        cursor = self.state / "cursor"
        cursor.write_bytes(b"bad")
        self.equivalent(["192.0.2.1"])
        before = cursor.read_bytes()
        with self.log.open("a") as stream:
            stream.write(line("192.0.2.2"))
        fd = os.open(self.state, os.O_RDONLY)
        self.addCleanup(os.close, fd)
        with patch.object(os, "replace", side_effect=OSError("interrupted publication")):
            with self.assertRaises(OSError):
                self.reader["refresh"](fd, self.log, DAY)
        self.assertEqual(cursor.read_bytes(), before)
        self.assertTrue((self.state / ".cursor").exists())
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            self.assertEqual(self.refresh(), [])
            self.assertEqual(cursor.read_bytes(), before)
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
        self.equivalent(["192.0.2.1", "192.0.2.2"])
        cursor.unlink()
        self.equivalent(["192.0.2.1", "192.0.2.2"])

    def test_hot_reader_skips_multi_megabyte_body(self):
        self.log.write_text(("not a connection " + "x" * 100 + "\n") * 30000 + line("192.0.2.1"))
        end = self.log.stat().st_size
        fd = os.open(self.state, os.O_RDONLY)
        self.addCleanup(os.close, fd)
        with patch.dict(self.reader, scan=Mock(wraps=self.reader["scan"])) as reader:
            reader["refresh"](fd, self.log, DAY)
            self.assertEqual(reader["scan"].call_args.args[2:4], (0, end))
            with self.log.open("a") as stream:
                stream.write(line("192.0.2.2"))
            with patch.object(os, "pread", wraps=os.pread) as pread:
                ips, stats = reader["refresh"](fd, self.log, DAY)
                self.assertEqual(ips, {"192.0.2.1", "192.0.2.2"})
                self.assertEqual(stats, (1, self.log.stat().st_size, self.log.stat().st_size - end))
            self.assertLessEqual(sum(call.args[1] for call in pread.call_args_list), 16384)
            self.assertEqual(reader["scan"].call_args.args[2:4], (end, self.log.stat().st_size))

    def test_rotation_during_scan_keeps_previous_cursor(self):
        self.log.write_text(line("192.0.2.1"))
        self.equivalent(["192.0.2.1"])
        cursor = self.state / "cursor"
        before = cursor.read_bytes()
        (self.state / "last-refresh").write_text("stale\n")
        fd = os.open(self.state, os.O_RDONLY)
        self.addCleanup(os.close, fd)

        def rotate(*args):
            result = scan(*args)
            self.log.rename(self.root / "rotated")
            self.log.write_text(line("192.0.2.2"))
            return result

        scan = self.reader["scan"]
        with patch.dict(self.reader, scan=rotate):
            with self.assertRaises(OSError):
                self.reader["emit"](fd, *self.reader["refresh"](fd, self.log, DAY))
        self.assertEqual(self.receipt(), "stale\n")
        self.assertEqual(cursor.read_bytes(), before)
        self.equivalent(["192.0.2.2"])

    def test_memory_preflight_and_oversized_line_preserve_fallback(self):
        self.meminfo.write_text("MemAvailable: 65536 kB\nSwapTotal: 0 kB\n")
        self.log.write_text(line("192.0.2.1"))
        self.equivalent(["192.0.2.1"])
        self.assertFalse((self.state / "cursor").exists())
        self.meminfo.write_text("MemAvailable: 524288 kB\nSwapTotal: 0 kB\n")
        self.log.write_text("x" * 65537 + "\n" + line("192.0.2.2"))
        self.equivalent(["192.0.2.2"])
        self.assertFalse((self.state / "cursor").exists())

    def test_unsafe_marker_uses_legacy_scan(self):
        self.log.write_text(line("192.0.2.1"))
        with self.subTest("wide permissions"):
            self.enabled.chmod(0o644)
            self.assertTrue(any("192.0.2.1/32" in rule for rule in self.refresh()))
            self.assertFalse((self.state / "cursor").exists())
        self.enabled.unlink()
        other = self.root / "other-marker"
        other.touch(mode=0o600)
        with self.subTest("symbolic link"):
            self.enabled.symlink_to(other)
            self.assertTrue(any("192.0.2.1/32" in rule for rule in self.refresh()))
            self.assertFalse((self.state / "cursor").exists())
        self.enabled.unlink()
        with self.subTest("hard link"):
            os.link(other, self.enabled)
            self.assertTrue(any("192.0.2.1/32" in rule for rule in self.refresh()))
            self.assertFalse((self.state / "cursor").exists())

    def test_mobile_marker_expires_and_rejects_future_or_nonempty_files(self):
        self.log.write_text(line("192.0.2.1"))
        start = time.time()
        attempted = self.root / "python-attempted"
        wrapper = self.root / "fixture-python"
        wrapper.write_text('#!/bin/sh\ntouch "$ATTEMPT"\nexec "$REAL_PYTHON" "$@"\n')
        wrapper.chmod(0o700)
        self.env.update(MOBILE_REALITY_CURSOR_PYTHON=str(wrapper),
                        ATTEMPT=str(attempted), REAL_PYTHON=sys.executable)
        os.utime(self.enabled, (start - 3661, start - 3661))
        self.assertTrue(any("192.0.2.1/32" in rule for rule in self.refresh()))
        self.assertFalse(attempted.exists())
        self.assertFalse((self.state / "cursor").exists())

        # A BusyBox build without -mmin still enforces the limit in the reader.
        find = self.root / "find"
        find.write_text("#!/bin/sh\nexit 1\n")
        find.chmod(0o700)
        for marker_time in (start - 3600, start + 60):
            with self.subTest(marker_time=marker_time):
                os.utime(self.enabled, (marker_time, marker_time))
                self.assertTrue(any("192.0.2.1/32" in rule for rule in self.refresh()))
                self.assertTrue(attempted.exists())
                attempted.unlink()
                self.assertFalse((self.state / "cursor").exists())
        self.enabled.write_text("not empty")
        self.assertTrue(any("192.0.2.1/32" in rule for rule in self.refresh()))
        self.assertFalse(attempted.exists())
        self.enabled.write_bytes(b"")
        self.assertTrue(any("192.0.2.1/32" in rule for rule in self.refresh()))
        self.assertTrue(attempted.exists())
        self.assertTrue((self.state / "cursor").exists())


if __name__ == "__main__":
    unittest.main()
