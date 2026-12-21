#!/usr/bin/env python3
"""Exercise the local PSL converter without fetching a suffix list."""

import hashlib
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


COMMAND = Path(__file__).resolve().parents[1] / "bin/build-auto-domain-boundaries"
PSL = """// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// VERSION: 2026-01-02_03-04-05_UTC
// ===BEGIN ICANN DOMAINS===
Example
Z.Example
*.example
!exception.example
Z.example
MÜNCHEN.example
// ===END ICANN DOMAINS===
// ===BEGIN PRIVATE DOMAINS===
CloudFront.NET
private.example
// ===END PRIVATE DOMAINS===
""".encode("utf-8")


def convert(source):
    with TemporaryDirectory() as directory:
        path = Path(directory) / "fixture.dat"
        path.write_bytes(source)
        return subprocess.run([sys.executable, COMMAND, path], capture_output=True, timeout=5)


class BoundariesTest(unittest.TestCase):
    def test_normalizes_and_preserves_provenance(self):
        result = convert(PSL)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.assertEqual(result.stderr, b"")
        lines = result.stdout.decode("ascii").splitlines()
        self.assertIn("# VERSION: 2026-01-02_03-04-05_UTC", lines)
        self.assertIn(f"# Source SHA-256: {hashlib.sha256(PSL).hexdigest()}", lines)
        self.assertEqual(lines[4:7], ["# " + line[3:] for line in PSL.decode().splitlines()[:3]])
        boundary = lines.index("# Additional shared CDN roots outside this PSL snapshot.")
        self.assertEqual(lines[9:boundary], [
            "*.example", "cloudfront.net", "private.example", "xn--mnchen-3ya.example", "z.example",
        ])
        extra = lines[boundary + 1:]
        self.assertIn("cdn77.org", extra)
        self.assertNotIn("cloudfront.net", extra)
        self.assertEqual(extra, sorted(set(extra)))
        self.assertTrue(result.stdout.endswith(b"\n"))

    def test_rejects_invalid_input_without_emitting_output(self):
        cases = {
            b"not a suffix list": b"missing MPL notice",
            PSL.replace(b"2026-01-02", b"2026-02-31"): b"invalid PSL VERSION timestamp",
            PSL.replace(b"03-04-05", b"25-04-05"): b"invalid PSL VERSION timestamp",
            PSL.replace(b"// ===END PRIVATE DOMAINS===", b""): b"incomplete PSL sections",
            PSL.replace(b"// ===END ICANN DOMAINS===", b"// ===END PRIVATE DOMAINS==="): b"unexpected PSL section",
            PSL.replace(b"private.example", b"bad/name.example"): b"invalid PSL rule",
        }
        for source, diagnostic in cases.items():
            with self.subTest(diagnostic=diagnostic):
                result = convert(source)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, b"")
                self.assertIn(diagnostic, result.stderr)


if __name__ == "__main__":
    unittest.main()
