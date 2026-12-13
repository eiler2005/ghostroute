#!/usr/bin/env python3
"""Verify the control-side packer with synthetic wheels and router scripts."""
import gzip
import hashlib
import io
from pathlib import Path
import runpy
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import warnings
import zipfile


TOOL = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/bin/traffic-lab-bundle"
PACK = runpy.run_path(str(TOOL))
SCRIPTS = {
    "lan-flow-facts-snapshot", "lan-flow-events.py", "lan-flow-hosts.py", "lan-quic-initial.py",
    "lan-dns-answers.py", "lan-lab-sample", "lan-flow-ndpi.py", "lan-flow-accel.py", "lan-asus-labels.py",
    "lan-asus-hourly.py", "lan-traffic-lab.py", "lan-lab-run", "lan-fc-check.py", "lan-client-intervals.py",
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


class Bundle(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.directory = Path(work.name)
        self.router = self.directory / "router"
        self.router.mkdir()
        self.expected = {name: name.encode() for name in SCRIPTS}
        for name, data in self.expected.items():
            (self.router / name).write_bytes(data)
        (self.router / "unlisted").write_bytes(b"excluded")
        self.pins = []
        for wheel, _, member, _, target in PACK["WHEELS"]:
            data = member.encode()
            self.expected[target] = data
            path = self.directory / wheel
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr(member, data)
                archive.writestr("nested/" + member, b"wrong")
                archive.writestr("../unlisted", b"excluded")
            self.pins.append((wheel, digest(path.read_bytes()), member, digest(data), target))

    def bundle(self):
        build = PACK["bundle"]
        with patch.dict(build.__globals__, ROUTER=self.router, WHEELS=self.pins):
            return build(self.directory)

    def test_exact_members_and_reproducible_ustar(self):
        raw = self.bundle()
        self.assertEqual(raw, self.bundle())
        self.assertEqual(gzip.decompress(raw)[257:265], b"ustar\x0000")
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as archive:
            self.assertCountEqual(archive.getnames(), SCRIPTS | {"_lib_engine.abi3.so", "_cffi_backend.so"})
            for entry in archive:
                self.assertTrue(entry.isfile())
                self.assertEqual((entry.mode, entry.uid, entry.gid, entry.mtime), (0o700, 0, 0, 0))
                self.assertEqual(archive.extractfile(entry).read(), self.expected[entry.name])

    def test_wheel_and_member_are_pinned_separately(self):
        for index, pin in enumerate(self.pins):
            wheel, _, member, checksum, target = pin
            path = self.directory / wheel
            original = path.read_bytes()
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr(member, b"modified")
            with self.assertRaisesRegex(ValueError, wheel):
                self.bundle()
            self.pins[index] = (wheel, digest(path.read_bytes()), member, checksum, target)
            with self.assertRaisesRegex(ValueError, member):
                self.bundle()
            path.write_bytes(original)
            self.pins[index] = pin

    def test_missing_or_duplicate_member_cannot_be_substituted(self):
        wheel, _, member, checksum, target = self.pins[0]
        path = self.directory / wheel
        for count in (0, 2):
            with warnings.catch_warnings(), zipfile.ZipFile(path, "w") as archive:
                warnings.simplefilter("ignore", UserWarning)
                archive.writestr("nested/" + member, member.encode())
                for _ in range(count):
                    archive.writestr(member, member.encode())
            self.pins[0] = (wheel, digest(path.read_bytes()), member, checksum, target)
            with self.assertRaisesRegex(ValueError, "missing or duplicate"):
                self.bundle()

    def test_missing_script_and_symlink_are_rejected(self):
        script = self.router / "lan-lab-run"
        script.unlink()
        with self.assertRaises(OSError):
            self.bundle()
        script.symlink_to(self.router / "unlisted")
        with self.assertRaises(OSError):
            self.bundle()

    def test_cli_rejects_bad_arguments_and_unpinned_wheels_before_output(self):
        for args in ([], [self.directory, self.directory], [self.directory]):
            result = subprocess.run([TOOL, *args], capture_output=True, timeout=5)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, b"")
            self.assertIn(b"SHA-256" if len(args) == 1 else b"Usage", result.stderr)


if __name__ == "__main__":
    unittest.main()
