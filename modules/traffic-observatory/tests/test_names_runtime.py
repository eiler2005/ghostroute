"""Offline pilot handoff, expiry, cleanup and forced-command tests."""
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest

OBS = Path(__file__).resolve().parents[1]
P = runpy.run_path(str(OBS / "bin/names-pilot-policy.py"))
GATE = runpy.run_path(str(OBS.parent / "ghostroute-console/router/console-router-readonly.py"))
FIRST = 1770000060
BOOT = 8000
ID = "-".join("0" * n for n in (8, 4, 4, 4, 12))


class Runtime(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        os.chmod(self.base, 0o700)

    def test_literal_only(self):
        base = {"schema_version": 1, "commands": {"normal": "old"}, "scripts": {}}
        changed = P["overlay"](base, FIRST, BOOT, ID)
        self.assertEqual(len(base["commands"]), 1)
        self.assertEqual(GATE["plan"]("normal", b"", changed)[0][-1], "old")
        key = P["COMMAND"]
        argv, data, env = GATE["plan"](key, b"ignored", changed)
        self.assertEqual((argv[-1], data, env), (P["read_command"](FIRST, BOOT, ID), b"", {}))
        for value in (key + " file", key + ";true", key + "\n", "sh -s"):
            with self.assertRaises(GATE["Rejected"]):
                GATE["plan"](value, b"", changed)
        with self.assertRaises(ValueError):
            P["overlay"](changed, FIRST, BOOT, ID)
        for args in [(FIRST + 1, BOOT, ID), (FIRST, 0, ID), (FIRST, BOOT, ID + "'")]:
            with self.assertRaises(ValueError):
                P["read_command"](*args)

    def test_access_deadlines_and_file(self):
        root = self.base
        target = root / "export"
        target.write_text("test")
        target.chmod(0o600)
        (root / "boot").write_text(ID + "\n")

        def read(at, up=None):
            (root / "clock").write_text(str(BOOT + (at if up is None else up)) + ".00 0\n")
            body = P["read_command"](FIRST, BOOT, ID).replace(P["ROOT"], str(root))
            body = body.replace("/proc/uptime", "clock").replace("/proc/sys/kernel/random/boot_id", "boot")
            body = body.replace("$(date +%s)", str(FIRST + at)).replace("$3==0", "$3==" + str(os.getuid()))
            return subprocess.run(["sh", "-ec", body], capture_output=True).stdout

        self.assertEqual(read(18899), b"test")
        for value in (-301, 18900, 20000):
            self.assertFalse(read(value))
        self.assertFalse(read(0, 7))
        (root / "stop").touch()
        self.assertFalse(read(0))
        (root / "stop").unlink()
        target.chmod(0o644)
        self.assertFalse(read(0))
        target.chmod(0o600)
        os.link(target, root / "link")
        self.assertFalse(read(0))
        target.unlink()
        target.symlink_to(root / "link")
        self.assertFalse(read(0))
        target.unlink()
        target.write_bytes(b"a" * 1048577)
        target.chmod(0o600)
        self.assertFalse(read(0))

    def test_rolling_handoff(self):
        f = self.base / "status"
        f.touch(mode=0o600)
        shell = (OBS / "router/names-pilot").read_text()
        # Run the real receipt parser, rotation and exporter on synthetic slots.
        lib = shell[shell.index("private()"):shell.index("\nrun()")]
        lib = lib.replace("$3==0", "$3==" + str(os.getuid()))
        pre = """
set -eu
umask 077
first=1770000060
native=native
shadow=shadow
facts=status
mkdir native shadow
read0=1 write0=2 ops0=3
counters() { echo 13 14 15; }
stamp=initial
"""
        script = pre + r'''
idx=0
while [ "$idx" -lt 60 ]; do
  epoch=$((first+idx*300))
  echo "$epoch|v|reason=sampled|facts=2|input_capped=0|dropped_groups=0" >status
  if [ "$((idx % 5))" -eq 2 ]; then
    echo "$epoch complete 1 190000 500 1" >>native.log
    mkdir "native/$epoch"
    echo "$epoch|192.0.2.1|198.51.100.1|app.example.invalid|30" >"native/$epoch/lan-dns-shadow.tsv"
  else
    echo "{\"epoch\":$epoch}" >"shadow/$epoch.json"
  fi
  collect
  idx=$((idx+1))
done
cat export
'''
        result = subprocess.run(["sh", "-ec", lib + script], cwd=self.base, capture_output=True,
                                text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertEqual(lines[:2], ["io 12 12 12", "names-v2 " + str(FIRST)])
        self.assertEqual(len(lines), 9)
        self.assertTrue(lines[3].startswith(f"D {FIRST + 57 * 300} complete 1 "))
        self.assertIn("app.example.invalid", lines[4])
        self.assertEqual([json.loads(s)["epoch"] for s in lines[6::2]], [FIRST + i * 300 for i in (58, 59)])
        for bad in ["initial|v|reason=sampled|facts=2|input_capped=0|dropped_groups=0",
                    "later|v|reason=busy|facts=2|input_capped=0|dropped_groups=0",
                    "later|v|reason=sampled|facts=2|input_capped=1|dropped_groups=0",
                    "later|v|reason=sampled|facts=2|facts=2|input_capped=0|dropped_groups=0"]:
            f.write_text(bad + "\n")
            self.assertNotEqual(subprocess.run(["sh","-ec",lib + pre.replace("mkdir native shadow",":") +
                                "\nidx=59 epoch=77 collect"], cwd=self.base, capture_output=True).returncode, 0)


if __name__ == "__main__":
    unittest.main()
