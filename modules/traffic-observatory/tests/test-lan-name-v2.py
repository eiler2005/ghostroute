"""Offline checks for bounded name-observation scheduling and handoff."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import mock_open, patch

ROUTER = Path(__file__).resolve().parents[1] / "router"
CONTROL = runpy.run_path(str(ROUTER / "lan-name-v2.py"))
DNS = runpy.run_path(str(ROUTER / "lan-dns-answers.py"))
EVENTS = runpy.run_path(str(ROUTER / "lan-flow-events.py"))
FIRST = 1_800_000_060


class ArmTest(unittest.TestCase):
    def arm(self, kind, ram, *options, swap=0, load=6):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "pilot"
            dns = dict(GuardedDNS=lambda _: SimpleNamespace(configuration=lambda: None),
                       STATE=directory, FACTS=directory, directory_fd=lambda path: os.open(path, os.O_RDONLY),
                       guard_resources=lambda: (ram, swap, 0, load, 0, 0))
            main = CONTROL["main"]
            with patch.dict(main.__globals__, ROOT=str(root), OWNER=os.getuid(),
                            open=mock_open(read_data="300.0 0.0\n"),
                            sys=SimpleNamespace(argv=["lan-name-v2.py", "arm", kind, *options], platform="linux")), \
                    patch.object(os, "geteuid", return_value=0), patch.object(os, "umask"), \
                    patch.object(runpy, "run_path", return_value=dns), \
                    patch.object(CONTROL["time"], "time", return_value=FIRST):
                try:
                    result = main()
                except ValueError:
                    self.assertFalse(root.exists())
                    raise
            if result == 0:
                self.assertEqual((root / "plan").read_text().split()[0], kind)
            else:
                self.assertFalse(root.exists())
            return result

    def test_admission_arm_accepts_exact_prelaunch_and_python_minima(self):
        options = ("--prelaunch-ram-kib", "204800")
        self.assertEqual(self.arm("admission", 184320, *options), 0)
        with self.assertRaisesRegex(ValueError, "insufficient initial resources"):
            self.arm("admission", 184319, *options)
        for resources in (dict(swap=1), dict(load=6.01)):
            with self.subTest(resources=resources), self.assertRaisesRegex(ValueError, "insufficient initial resources"):
                self.arm("admission", 204800, *options, **resources)

    def test_arm_requires_valid_prelaunch_to_use_lower_floor(self):
        for value in ("204799", "-1", "unknown", "204800.0", "２０４８００"):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "invalid prelaunch memory"):
                self.arm("admission", 204800, "--prelaunch-ram-kib", value)
        self.assertEqual(self.arm("admission", 204800, "--prelaunch-ram-kib"), 2)
        for kind in CONTROL["KINDS"]:
            with self.subTest(kind=kind):
                self.assertEqual(self.arm(kind, 204800), 0)
                with self.assertRaisesRegex(ValueError, "insufficient initial resources"):
                    self.arm(kind, 204799)
                if kind != "admission":
                    self.assertEqual(self.arm(kind, 204800, "--prelaunch-ram-kib", "204800"), 2)


class PlanTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        os.chmod(self.root, 0o700)
        self.globals = CONTROL["plan"].__globals__
        root = patch.dict(self.globals, ROOT=str(self.root), OWNER=os.getuid())
        root.start()
        self.addCleanup(root.stop)
        private = patch.dict(self.globals, private=lambda path, limit: Path(path).read_bytes()[:limit])
        private.start()
        self.addCleanup(private.stop)

    def plan(self, kind, count):
        (self.root / "plan").write_text(f"{kind} {FIRST} {FIRST + count * 300} 600 {600 + count * 300}\n")

    def test_fixed_lengths_and_abba_mode(self):
        for kind, count in (("admission", 12), ("abba", 24), ("validate-dns", 9), ("validate-hosts", 9)):
            self.plan(kind, count)
            self.assertEqual(CONTROL["plan"](), (kind, FIRST, FIRST + count * 300))
            modes = [CONTROL["planned"](kind, index) for index in range(count)]
            expected = (["dns"] * 6 + ["hosts"] * 12 + ["dns"] * 6 if kind == "abba"
                        else ["hosts" if kind == "validate-hosts" else "dns"] * count)
            self.assertEqual(modes, expected)
        self.plan("abba", 25)
        with self.assertRaises(ValueError):
            CONTROL["plan"]()

    def test_receipt_join_and_automatic_expiry(self):
        self.plan("admission", 12)
        first = self.root / str(FIRST)
        first.mkdir()
        (first / "shell").write_text("memory|200000|15|0|0\n")
        end = FIRST + 12 * 300
        final = self.root / str(end)
        final.mkdir()
        (final / "shell").write_text("disabled|225000|12|0|0\n")
        with patch.object(CONTROL["time"], "time", return_value=end + 10):
            CONTROL["report"]()
        status = json.loads((self.root / "status.json").read_text())
        rows = [json.loads(row) for row in (self.root / "intervals.jsonl").read_text().splitlines()]
        self.assertEqual((status["phase"], status["slots"], len(rows)), ("finished", 12, 12))
        self.assertEqual(status["final_handoff"], dict(facts=12, input_capped=0, dropped_groups=0))
        self.assertEqual(rows[0]["reason"], "memory")
        self.assertEqual(rows[0]["pre_python_ram_kib"], 200000)
        self.assertEqual(rows[-1]["reason"], "scheduler_missing")

    def test_profile_changes_only_admission_threshold(self):
        for kind, count, minimum in (("admission", 12, 180), ("abba", 24, 200)):
            self.plan(kind, count)
            slot = self.root / str(FIRST)
            slot.mkdir(exist_ok=True)
            (slot / "shell").write_text("launch|210000|15|0|0\n")
            guard = DNS["GuardedV2"](FIRST, CONTROL)
            self.assertEqual(guard.start_minimum, minimum * 1024)
            self.assertEqual(guard.mode, "dns")

    def test_host_handoff_rejects_missed_and_late_poll(self):
        host_rows = EVENTS["v2_host_rows"]
        with patch.dict(host_rows.__globals__, NAME_V2=str(self.root)):
            self.assertEqual(host_rows(FIRST + 299, {(): FIRST}, True, "", ""), [])
            self.assertEqual(host_rows(FIRST + 331, {(): FIRST}, True, "", ""), [])
            self.assertEqual(host_rows(FIRST + 301, {}, True, "", ""), [])

    def test_host_handoff_requires_each_lease_token_and_the_whole_batch(self):
        slot = self.root / str(FIRST)
        slot.mkdir(mode=0o700)
        leases = self.root / "leases"
        clients = ("192.0.2.10", "192.0.2.11")
        leases.write_text("0 00:01:02:03:04:05 192.0.2.10\n0 00:01:02:03:04:06 192.0.2.11\n")
        key = lambda ip: (ip, "198.51.100.10", "443", "udp", "18000")
        opened = {key(ip): FIRST + 10 for ip in clients}
        tokens = [hashlib.sha256(f"{FIRST}|{ip}|".encode() + bytes((0, 1, 2, 3, 4, last))).hexdigest()
                  for ip, last in zip(clients, (5, 6))]
        handoff = slot / "hosts.tsv"
        receipt = dict(epoch=FIRST, planned_mode="hosts", outcome="complete", kernel_drops=0,
                       loss_reason=None, rows=2)
        actual_lstat = os.lstat
        host_rows = EVENTS["v2_host_rows"]
        globals_ = host_rows.__globals__

        def fake_lstat(path):
            return SimpleNamespace(st_uid=0, st_mode=0o40700) if path == str(slot) else actual_lstat(path)

        def read_rows(values):
            handoff.write_text("".join(
                "|".join((str(FIRST + 11), *key(ip), "media.invalid", token)) + "\n"
                for ip, token in zip(clients, values)))
            os.utime(handoff, (FIRST + 293, FIRST + 293))
            return host_rows(FIRST + 304, opened, (0, 0), "", "")

        controller = dict(plan=lambda: ("validate-hosts", FIRST, FIRST + 2700),
                          planned=CONTROL["planned"], private=lambda *_: json.dumps(receipt),
                          selected_clients=lambda: set(clients))
        with patch.dict(globals_, NAME_V2=str(self.root), DHCP_LEASES=str(leases),
                        trusted_reader=lambda _: True, dns_opt_in=lambda: (0, 0),
                        observers_disabled=lambda _: False, complete_batch=lambda *_: True,
                        private_file_version=globals_["file_version"]), \
                patch.object(os, "lstat", side_effect=fake_lstat), \
                patch.object(runpy, "run_path", return_value=controller):
            self.assertEqual(len(read_rows(tokens)), 2)
            self.assertEqual(read_rows(tokens[::-1]), [])
            self.assertEqual(read_rows(tokens[:1]), [])

    def test_dns_transition_veto_ignores_live_old_names_and_only_removes_duplicates(self):
        answer = (FIRST + 291, "expired.invalid", 601)
        allowed = (FIRST + 291, "valid.invalid", 601)
        reassigned = (FIRST + 293, "prior-owner.invalid", 601)
        old = [(FIRST + 290, "expired.invalid", 1), (FIRST + 290, "valid.invalid", 60)]
        unowned = [(FIRST + 292, "prior-owner.invalid", 60)]
        veto = EVENTS["transition_veto"]
        self.assertEqual(veto([answer, allowed, reassigned], old, unowned, FIRST + 310),
                         [(*answer[:2], 0), allowed, (*reassigned[:2], 0)])
        self.assertEqual(veto([answer, allowed], old, [], FIRST + 290), [answer, allowed])
        self.assertEqual(veto([], old, unowned, FIRST + 310), [])

    def test_existing_cron_enforces_shell_memory_expiry_and_rollback(self):
        state = self.root / "state"
        state.mkdir(mode=0o700)
        pilot = self.root / "pilot"
        pilot.mkdir(mode=0o700)
        mode = self.root / "mode"
        mode.write_text("dns\n")
        for script, markers in {
            "lan-flow-events.py": "# guarded-dns-consumer-v1\n# guarded-name-consumer-v2\n",
            "lan-dns-answers.py": "# guarded-dns-v1\n# guarded-name-v2\n",
        }.items():
            (self.root / script).write_text(markers)
        (self.root / "loadavg").write_text("0.50 0.40\n")
        clock = self.root / "clock"
        calls = self.root / "calls"
        python = self.root / "python"
        python.write_text(f'#!/bin/sh\nprintf "%s\\n" "${{5:-listener}}" >> "{calls}"\n')
        python.chmod(0o700)
        sampler = self.root / "lan-flow-facts-snapshot"
        sampler.write_text(
            f'#!/bin/sh\nprintf "%s|ok|reason=sampled|facts=2|input_capped=0|dropped_groups=0\\n" '
            f'"$(cat "{clock}")" > "{state}/lan-flow-facts.status"\n')
        sampler.chmod(0o700)
        source = (ROUTER / "cron-traffic-evidence").read_text()
        for path, target in (("/tmp/ghostroute-lan-flow", state), ("/opt/bin/python3", python),
                             ("/jffs/configs/traffic-name-observer", mode),
                             ("/tmp/ghostroute-name-v2", pilot), ("/proc/", str(self.root) + "/")):
            source = source.replace(path, str(target))
        source = source.replace("date +%s", f'cat "{clock}"').replace("$3 == 0", f"$3 == {os.getuid()}")
        scheduler = self.root / "cron-traffic-evidence"
        scheduler.write_text(source)
        end = FIRST + 12 * 300
        plan = pilot / "plan"
        plan.write_text(f"admission {FIRST} {end} 600 4200\n")
        plan.chmod(0o600)

        def run(epoch, uptime, ram):
            clock.write_text(str(epoch + 3))
            (self.root / "uptime").write_text(f"{uptime + 3}.99 0.00\n")
            (self.root / "meminfo").write_text(f"MemAvailable: {ram} kB\n")
            calls.write_text("")
            subprocess.run(["sh", "-c", '. "$0"; wait', str(scheduler)], check=True,
                           capture_output=True, timeout=5)
            return sorted(calls.read_text().splitlines())

        self.assertEqual(run(FIRST, 600, 204799), ["listener"])
        self.assertTrue((pilot / str(FIRST) / "shell").read_text().startswith("memory|204799|"))
        self.assertEqual(run(FIRST + 300, 900, 204800), ["--guarded-v2", "listener"])
        self.assertEqual(run(end, 4200, 204800), ["--guarded", "listener"])
        self.assertTrue((pilot / "expired").is_file())
        self.assertEqual(run(FIRST + 600, 4500, 204800), ["--guarded", "listener"])


if __name__ == "__main__":
    unittest.main()
