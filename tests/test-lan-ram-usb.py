"""Exercise the real local commit sequence and a deterministic non-blocking scheduler."""
import os
from pathlib import Path
import runpy
import stat
import tempfile
import unittest
from unittest.mock import patch

U = runpy.run_path(str(Path(__file__).resolve().parents[1] /
                      "modules/traffic-observatory/router/lan-ram-usb.py"))
G = U["pack"].__globals__
REPORT = dict(start=10, sample_start=11, sample_end=611, observed_s=600, windows=10,
              wan_windows=10, wan_tx=99, wan_rx=51, missing=0, gaps=0,
              bytes=dict(measured=90, up=12, down=78, udp=90, named=11, app_named=5,
                         dns=8, app=12, unnamed_udp=79, private=99), diagnostics={"clients": ["private"]},
              apps={"example.invalid": 32})


class Record(unittest.TestCase):
    def test_idle_uses_parent_disk_and_blocked_tasks(self):
        from io import StringIO
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as d:
            disk = Path(d)
            (disk / "vol").mkdir()
            (disk / "vol/partition").write_text("1")
            with patch.dict(G, open=lambda *_: StringIO("procs_blocked 0")) as env, \
                    patch.object(Path, "resolve", return_value=disk/"vol"), \
                    patch.dict(G, os=SimpleNamespace(stat=lambda _: SimpleNamespace(st_dev=1),
                                                     major=os.major, minor=os.minor)):
                for n in (0, 1, 16):
                    (disk/"stat").write_text("0 0 0 0 0 0 0 0 %d 0 0" % n)
                    self.assertEqual(U["Writer"].idle(), not n)
                env["open"] = lambda *_: StringIO("procs_blocked 3")
                (disk/"stat").write_text("0 0 0 0 0 0 0 0 0 0 0")
                self.assertFalse(U["Writer"].idle())

    def test_only_aggregate_roundtrip_and_integrity(self):
        raw = U["pack"](dict(REPORT, gaps=1))
        self.assertLessEqual(len(raw), 65536)
        self.assertNotIn(b"private", raw)
        self.assertNotIn(b"example", raw)
        self.assertTrue(U["unpack"](raw)["diagnostic"])
        for bad in (raw[:-1], raw + b"\n", raw.replace(b'"windows":10', b'"windows":15'), b"x"*65537):
            with self.assertRaises(ValueError):
                U["unpack"](bad)
        for override in (dict(windows=3), dict(missing=-1), dict(wan_tx=True),
                         dict(bytes=dict(REPORT["bytes"], measured=91))):
            with self.assertRaises(ValueError):
                U["pack"](dict(REPORT, **override))

    def test_reject_checksummed_but_impossible_byte_splits(self):
        row = U["unpack"](U["pack"](REPORT))
        for change in (dict(tcp=1), dict(tcp=12, udp=78), dict(named=12),
                       dict(unnamed_udp=78), dict(named=85, unnamed_udp=5),
                       dict(full_vps=91), dict(full_vps=10, full_vps_named=11),
                       dict(full_vps=90, full_vps_named=12),
                       dict(full_vps=90, full_vps_named=10, full_vps_app=12),
                       dict(full_vps=90, full_vps_named=11, full_vps_app=11),
                       dict(full_vps=10, full_vps_app=11), dict(full_vps=90, full_vps_app=13)):
            with self.assertRaises(ValueError):
                U["unpack"](U["wrap"](dict(row, bytes=dict(row["bytes"], **change))))
        valid = dict(row["bytes"], full_vps=90, full_vps_named=11, full_vps_app=12)
        self.assertEqual(U["unpack"](U["wrap"](dict(row, bytes=valid)))["bytes"], valid)
        self.assertEqual(U["unpack"](U["pack"](dict(REPORT, bytes={})))["bytes"],
                         {k: 0 for k in U["BYTES"]})

    def test_reject_device_change_error_or_low_space(self):
        with patch("os.fstat") as info, patch("os.fstatvfs") as space, patch.dict(
                G, sample=lambda fd: sample):
            info.return_value.st_uid = info.return_value.st_mode = 0
            info.return_value.st_ino = 91
            space.return_value.f_bavail, space.return_value.f_frsize = 40000, 4096
            sample = dict(session="before", errors=0, swap=False)
            identity = U["verify"](1)
            for change in (dict(session="after"), dict(swap=True), dict(errors=1)):
                with patch.dict(sample, change), self.assertRaises(ValueError):
                    U["verify"](1, identity)
            space.return_value.f_bavail = 1
            with self.assertRaises(ValueError):
                U["verify"](1, identity)

    def test_private_atomic_replacement_and_failed_sync(self):
        raw = U["pack"](REPORT)
        later = U["pack"](dict(REPORT, wan_rx=80))
        op, write, sync = os.open, os.write, os.fsync
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            name, temp = root / U["NAME"], root / (U["NAME"] + ".next")

            def local(path, *args, **kwargs):
                return op(root if path == "/opt" else path, *args, **kwargs)

            def metadata(fd, fname):
                self.assertEqual(fname, U["NAME"])
                return name.stat().st_ino if name.exists() else None

            with patch("os.open", local), patch.dict(G, verify=lambda *a: None, existing=metadata):
                with patch("os.write", lambda fd, b: write(fd, b[:17])), patch("os.fsync", wraps=sync) as count:
                    U["replace"](raw, None)
                self.assertEqual(count.call_count, 2)
                self.assertEqual(stat.S_IMODE(name.stat().st_mode), 0o600)
                self.assertEqual(U["inspect"]()[1], U["unpack"](raw))
                for func in ("write", "fsync", "replace"):
                    with patch("os." + func, side_effect=OSError()), self.assertRaises(OSError):
                        U["replace"](later, None)
                    self.assertFalse(temp.exists())
                    self.assertEqual(name.read_bytes(), raw)
                with patch("os.fsync", side_effect=[None, OSError()]), self.assertRaises(OSError):
                    U["replace"](later, None)
                self.assertEqual(U["inspect"]()[1], U["unpack"](later))
                temp.symlink_to(name)
                with self.assertRaises(FileExistsError):
                    U["replace"](raw, None)
                with self.assertRaises(ValueError):
                    U["inspect"]()
                self.assertEqual(name.read_bytes(), later)
                temp.unlink()
                name.write_bytes(raw[:-6])
                with self.assertRaises(ValueError):
                    U["inspect"]()


class Scheduler(unittest.TestCase):
    def setUp(self):
        with patch.dict(G, inspect=lambda *_: ("session", {"sample_end": 1})):
            self.w = U["Writer"](100)
        self.w.stage(REPORT)
        self.w.idle = lambda: True

    def test_device_queue_defers_without_fork(self):
        w = self.w
        w.idle = lambda: False
        with patch("os.fork", return_value=42) as fork:
            w.tick(700, True)
            fork.assert_not_called()
            self.assertTrue(w.data["deferred"])
            w.idle = lambda: True
            w.tick(729, True)
            fork.assert_not_called()
            w.tick(730, True)
            fork.assert_called_once()

    def test_timeout_after_rename_freezes_confirmation_and_reaps(self):
        w = self.w
        with patch("os.fork", return_value=42) as fork, patch("os.kill"), \
                patch("os.waitpid", side_effect=[(42, 0), (0, 0), (42, 0)]):
            w.tick(700, True)
            w.tick(701, True)
            w.stage(dict(REPORT, windows=20, sample_end=1211, wan_rx=101))
            w.tick(1300, True)
            w.progress[0] = 3
            w.tick(1315, True)
            w.finish()
            self.assertFalse(w.data["pending"])
            self.assertEqual(w.data["confirmed_windows"], 10)
            self.assertEqual(w.data["attempt_windows"], 20)
            self.assertEqual(w.data["failed_stage"], "directory_sync")
            self.assertEqual(w.data["paused"], "timeout")
            self.assertTrue(w.data["uncertain"])
            w.stage(dict(REPORT, windows=30, sample_end=1811, wan_rx=105))
            w.tick(1950, True)
            self.assertEqual(fork.call_count, 2)

    def test_alarm_before_parent_poll_is_still_a_timeout(self):
        w = self.w
        with patch("os.fork", return_value=42), patch("os.waitpid", return_value=(42, U["signal"].SIGALRM)):
            w.tick(700, True)
            w.tick(716, True)
        self.assertEqual(w.data["paused"], "timeout")
        self.assertFalse(w.data["pending"])
        self.assertEqual(w.data["confirmed"], 0)

    def test_no_catchup_unchanged_or_clock_shortcut(self):
        w = self.w
        with patch("os.fork", return_value=42) as fork, patch("os.waitpid", return_value=(42, 0)):
            self.assertFalse(w.tick(699.99, True))
            self.assertTrue(w.tick(700, True))
            self.assertEqual(w.data["confirmed"], 0)
            self.assertTrue(w.tick(701, True))
            self.assertEqual(w.data["confirmed"], 1)
            self.assertEqual(w.data["logical_bytes"], len(U["pack"](REPORT)))
            w.stage(dict(REPORT, windows=20, sample_end=1211))
            self.assertTrue(w.tick(1300, True))
            self.assertEqual(w.data["unchanged"], 1)
            w.stage(dict(REPORT, windows=30, wan_rx=90))
            self.assertTrue(w.tick(4000, False))
            self.assertEqual(w.data["pressure_skips"], 1)
            w.stage(dict(REPORT, windows=40, wan_rx=93))
            self.assertFalse(w.tick(4001, True))
            fork.assert_called_once()

    def test_failed_or_hung_child_disables_future_writes(self):
        for result in ((42, 256), (0, 0)):
            self.setUp()
            w = self.w
            with patch("os.fork", return_value=42) as fork, patch("os.kill") as kill, \
                    patch("os.waitpid", return_value=result) as wait:
                w.tick(700, True)
                w.tick(716, True)
                wait.assert_called_once_with(42, os.WNOHANG)
                self.assertEqual(kill.called, not result[0])
                self.assertEqual((w.data["errors"], w.data["confirmed"]), (1, 0))
                self.assertTrue(w.data["uncertain"])
                w.stage(dict(REPORT, windows=20, wan_rx=95))
                w.tick(1400, True)
                fork.assert_called_once()

    def test_pressure_defers_without_retrying_failed_io_or_replaying_batches(self):
        w = self.w
        with patch("os.fork", return_value=42) as fork, patch("os.waitpid", return_value=(42, 0)):
            self.assertTrue(w.tick(700, False))
            self.assertFalse(w.tick(701, True))
            self.assertEqual(w.data["attempts"], 0)
            self.assertTrue(w.tick(730, True))
            w.tick(731, True)
            self.assertEqual(w.data["confirmed_windows"], 10)
            w.stage(dict(REPORT, windows=20, wan_rx=92))
            self.assertFalse(w.tick(1300, True))
            self.assertTrue(w.tick(1330, True))
            self.assertEqual(fork.call_count, 2)

    def test_invalid_five_minute_record_does_not_break_ram(self):
        self.w.stage(dict(REPORT, windows=15, wan_rx=-1))
        self.assertEqual(self.w.data["paused"], "format")
        self.assertFalse(self.w.tick(1600, True))


if __name__ == "__main__":
    unittest.main()
