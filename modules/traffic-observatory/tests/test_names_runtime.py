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

        def read(at, up=None, slots=60):
            (root / "clock").write_text(str(BOOT + (at if up is None else up)) + ".00 0\n")
            body = P["read_command"](FIRST, BOOT, ID, slots).replace(P["ROOT"], str(root))
            body = body.replace("/proc/uptime", "clock").replace("/proc/sys/kernel/random/boot_id", "boot")
            body = body.replace("$(date +%s)", str(FIRST + at)).replace("$3==0", "$3==" + str(os.getuid()))
            return subprocess.run(["sh", "-ec", body], capture_output=True).stdout

        self.assertEqual(read(87299, slots=288), b"test")
        self.assertFalse(read(87300, slots=288))
        self.assertFalse(read(87299, 87300, 288))
        self.assertFalse(read(87300, 87299, 288))
        for slots in (0, 61, 287, 289, 288.0):
            with self.assertRaises(ValueError):
                read(1, slots=slots)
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
        self.rolling(60, "names-v2")

    def test_daily_handoff(self):
        self.rolling(288, "names-v3")

    def test_lease_clock_formats_and_ambiguous_owners(self):
        shell = (OBS / "router/names-pilot").read_text()
        body = shell[shell.index("lease_snapshot()"):shell.index("collect() {")]
        body = body.replace("/var/lib/misc/dnsmasq.leases", "leases").replace("$(date +%s)", "1700000000")

        def snapshot(value):
            (self.base / "leases").write_text(value)
            return subprocess.run(["sh", "-ec", body + "lease_snapshot"], cwd=self.base, capture_output=True)

        client = "02:00:00:00:00:01 192.0.2.1"
        for life in ("0", "86400", "999999999", "1700000001"):
            result = snapshot(f"{life} {client} host *\n")
            self.assertEqual(result.returncode, 0, (life, result.stderr))
            self.assertEqual(result.stdout.strip(), b"192.0.2.1 02:00:00:00:00:01")
        for bad in ("", "abc", "1000000000", "1700000000", "1699999999"):
            self.assertNotEqual(snapshot(f"{bad} {client} * *\n").returncode, 0)
        self.assertNotEqual(snapshot(f"0 {client}\n600 {client}\n").returncode, 0)
        self.assertNotEqual(snapshot("3600 aa:bb:cc 192.0.2.1\n").returncode, 0)

    def test_paired_handoff(self):
        self.rolling(288, "names-v4")

    def rolling(self, count, header):
        paired = header == "names-v4"
        mod, rem = (2, 0) if paired else (5, 2)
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
        lib = lib.replace("/var/lib/misc/dnsmasq.leases", "leases")
        pre += f"slots={count} header={header} mod={mod} rem={rem}\n"
        pre += 'extra=" 208000 196000"\n' if paired else 'extra=""\n'
        script = pre + r'''
idx=0
while [ "$idx" -lt "$slots" ]; do
  epoch=$((first+idx*300))
  echo "$epoch|v|reason=sampled|facts=2|input_capped=0|dropped_groups=0" >status
  if [ "$idx" = 286 ]; then echo "86400 02:00:00:00:00:01 192.0.2.1" >leases; fi
  if [ "$((idx % mod))" -eq "$rem" ]; then
    echo "$epoch complete 1 190000 500 1$extra" >>native.log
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
        self.assertEqual(lines[:2], ["io 12 12 12", header + " " + str(FIRST)])
        self.assertEqual(len(lines), 9)
        epochs = [int(s.split()[1]) for s in lines if s.startswith("@ ")]
        self.assertEqual(epochs, [FIRST + i * 300 for i in range(count - 3, count)])
        dns = next(i for i in range(count - 3, count) if i % mod == rem)
        self.assertTrue(any(s.startswith(f"D {FIRST + dns * 300} complete 1 ") for s in lines))
        if paired:
            self.assertTrue(any(s.startswith("D ") and s.endswith(" 208000 196000") for s in lines))
            self.assertEqual([s.split()[-1] for s in lines if s.startswith("@ ")], ["0", "0", "1"])
            self.assertNotIn("02:00:", result.stdout)
        self.assertTrue(any("app.example.invalid" in s for s in lines))
        self.assertEqual([json.loads(s)["epoch"] for s in lines if s.startswith("{")],
                         [e for e in epochs if e != FIRST + dns * 300])
        for bad in ["initial|v|reason=sampled|facts=2|input_capped=0|dropped_groups=0",
                    "later|v|reason=busy|facts=2|input_capped=0|dropped_groups=0",
                    "later|v|reason=sampled|facts=2|input_capped=1|dropped_groups=0",
                    "later|v|reason=sampled|facts=2|facts=2|input_capped=0|dropped_groups=0"]:
            f.write_text(bad + "\n")
            self.assertNotEqual(subprocess.run(["sh","-ec",lib + pre.replace("mkdir native shadow",":") +
                                "\nidx=59 epoch=77 collect"], cwd=self.base, capture_output=True).returncode, 0)


if __name__ == "__main__":
    unittest.main()
