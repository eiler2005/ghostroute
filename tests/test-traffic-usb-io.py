import contextlib
import io
import json
import os
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch


MODULE = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/bin/traffic-usb-io"
tool = runpy.run_path(str(MODULE))
compare = tool["compare"]
START = dict(session="a" * 64, epoch=1000, uptime=100, writes=100, sectors=800,
             flushes=None, errors=0, swap=False)
END = dict(START, epoch=1600, uptime=700, writes=103, sectors=808)


class UsbIO(unittest.TestCase):
    def test_completed_requests_and_bytes_are_separate(self):
        result = compare(START, END)
        self.assertEqual((result["seconds"], result["completed_writes"], result["host_bytes"]),
                         (600, 3, 4096))
        self.assertIsNone(result["flushes"])
        self.assertNotIn("session", result)
        self.assertEqual(compare(START, dict(END, sectors=800, writes=100))["host_bytes"], 0)

    def test_report_optional_flushes_and_health(self):
        row = compare(dict(START, flushes=12, errors=2), dict(END, flushes=14, errors=3, swap=True))
        self.assertEqual((row["flushes"], row["ext4_errors_added"], row["ext4_errors_total"]), (2, 1, 3))
        self.assertTrue(row["swap_seen"])

    def test_reject_incomparable_or_corrupt_samples(self):
        for change in (dict(session="b"*64), dict(uptime=50), dict(epoch=1020), dict(errors=-1),
                       dict(sectors=799), dict(writes=99), dict(writes=True), dict(writes=101.2),
                       dict(flushes=0), dict(device="private"), dict(session=None)):
            with self.subTest(change=change), self.assertRaises((ValueError, TypeError)):
                compare(START, dict(END, **change))
        with self.assertRaises(ValueError):
            compare(dict(START, flushes=12), dict(END, flushes=11))

    def test_remote_probe_reads_parent_device_once_and_rejects_recovery_mounts(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            def put(name, value):
                p = root / name
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(value)
                return p
            volume = put("sys/block/disk/part/partition", "1").parent
            put("sys/block/disk/stat", "1 2 3 4 5 6 7 8 9 10 11")
            put("sys/block/disk/part/stat", "99 " * 11)
            bus = root / "devices/usb1"
            (bus / "storage").mkdir(parents=True)
            (bus / "subsystem").symlink_to(root / "sys/bus/usb")
            (volume.parent / "device").symlink_to(bus / "storage")
            put("sys/fs/ext4/part/errors_count", "0")
            mount = put("proc/self/mountinfo", "84 1 8:1 / /mnt rw - ext4 /dev/part rw")
            put("proc/sys/kernel/random/boot_id", "private-boot-id")
            put("proc/swaps", "header\n")
            (root / "sys/dev/block").mkdir(parents=True)
            (root / "sys/dev/block/8:1").symlink_to(volume)
            real_stat = os.stat
            def stat(path, *args, **kwargs):
                if path == "/opt":
                    return SimpleNamespace(st_dev=os.makedev(8, 1))
                return real_stat(path, *args, **kwargs)
            def read():
                output = io.StringIO()
                with patch("os.stat", stat), contextlib.redirect_stdout(output), patch(
                        "pathlib.Path", lambda p, *rest: root / p.lstrip("/") / Path(*rest)):
                    exec(tool["PROBE"], {})
                return output.getvalue()
            raw = read()
            self.assertNotIn("private-boot-id", raw)
            row = tool["validate"](json.loads(raw))
            self.assertEqual((row["writes"], row["sectors"], row["flushes"]), (5, 7, None))
            for mode in ("rw - tmpfs tmpfs rw", "ro - ext4 /dev/part ro"):
                mount.write_text("84 1 8:1 / /mnt " + mode)
                with self.assertRaises(ValueError):
                    read()
            mount.write_text("84 1 8:1 / /mnt rw - ext4 /dev/part rw")
            (bus / "subsystem").unlink()
            with self.assertRaises(ValueError):
                read()


if __name__ == "__main__":
    unittest.main()
