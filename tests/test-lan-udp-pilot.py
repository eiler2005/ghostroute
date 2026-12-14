#!/usr/bin/env python3
"""Offline integration of the private operator pilot and its reporting boundary."""
import io
import json
from pathlib import Path
import runpy
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch, Mock

ROOT = Path(__file__).resolve().parents[1] / "modules/traffic-observatory"
P = runpy.run_path(str(ROOT / "router/lan-udp-pilot.py"))
REPORT = runpy.run_path(str(ROOT / "tools/attribution/udp_summary.py"))["summarize"]
CLI = runpy.run_path(str(ROOT / "bin/traffic-udp-pilot"))
RUN = P["run"]
GLOBALS = RUN.__globals__
KEY = ("192.0.2.3", "198.51.100.5", "5000", "udp", "5010")
IP = KEY[0]


def snapshot(n=0):
    return dict(at=100+n, stamp=100.1+n, conflicts=set(), owners={IP: "verified"},
                devices={IP: ("device", (0,)*6)}, cache=None, names=None,
                labels={KEY: (1, (3, 19), "Zoom")}, wan=("wan", (n, 2*n)),
                flows={KEY: (("abc", (KEY[1], "203.0.113.1", KEY[2], "8000")),
                             (12+n, 2*n), (0, 0))})


def rows():
    return dict(wan=dict(status="ok", paths=["wan_both"]),
                ndpi=dict(status="ok", labels={"0": "STUN.RTP"}),
                stun=dict(status="ok", pairs=[2]))


class Pilot(unittest.TestCase):
    def test_select_top_public_non_https_udp(self):
        a, b = snapshot(), snapshot(1)
        for port, protocol in [("53", "udp"), ("443", "udp"), ("8888", "tcp"),
                               ("7", "udp"), ("8", "udp"), ("9", "udp")]:
            key = IP, KEY[1], port, protocol, KEY[-1]
            a["flows"][key] = a["flows"][KEY]
            b["flows"][key] = (b["flows"][KEY][0], (100+int(port), 0), (0, 0))
        self.assertEqual([k[2] for k in P["select"](a, b)], ["9", "8", "7"])

    def test_reject_reuse_remap_owner_reset_or_collision(self):
        for failure in ("id", "nat", "owner", "reset", "conflict"):
            a, b = snapshot(), snapshot(2)
            (identity, reply), counters, flags = b["flows"][KEY]
            if failure == "id":
                identity = "new"
            if failure == "nat":
                reply = (*reply[:-1], "8001")
            if failure == "owner":
                b["owners"][IP] = "other"
            if failure == "reset":
                counters = (0, 999)
            if failure == "conflict":
                b["conflicts"].add(KEY)
            b["flows"][KEY] = ((identity, reply), counters, flags)
            self.assertEqual(P["select"](a, b), [], failure)

    def test_one_delta_sensors_are_not_additive(self):
        with patch.object(P["asus"], "load_categories", return_value={}):
            sample = P["summarize"](0, snapshot(), snapshot(10), [KEY], rows())
        self.assertNotIn(IP, json.dumps(sample))
        summary = REPORT([json.dumps(sample)])
        self.assertEqual(summary["stable_bytes"], 30)
        self.assertEqual(summary["selected_of_eligible_pct"], 100)
        self.assertEqual(summary["eligible_udp_bytes"], 30)
        with self.assertRaises(ValueError):
            REPORT([json.dumps(dict(sample, eligible_bytes=29))])
        del sample["eligible_bytes"]
        self.assertIsNone(REPORT([json.dumps(sample)])["selected_of_eligible_pct"])
        self.assertEqual(summary["wan"]["rx_bytes"], 20)
        selected = summary["selected"]
        for field in ("firmware_label_bytes", "ndpi_label_bytes", "stun_pair_bytes", "bytes"):
            self.assertEqual(selected[field], 30, field)
        self.assertEqual(selected["path_bytes"], {"wan_both": 30})
        self.assertEqual(selected["protocol_bytes"], {"STUN.RTP": 30})
        self.assertEqual(selected["app_only_bytes"], 0)
        self.assertIsNone(selected["dns_pct"])
        self.assertEqual(selected["unassessed_bytes"], 30)
        self.assertIsNone(summary["fc_agreement_pct"])

    def test_same_id_and_name_required(self):
        a, b = snapshot(), snapshot(10)
        a["labels"] = {}
        a["names"] = b["names"] = {("|".join(KEY), "abc"): ("dns_answer", "site.example", 50)}
        signals = {k: {"status": "unavailable"} for k in rows()}
        row = P["target"](KEY, 15, a, b, signals, 0)
        self.assertEqual((row["source"], row["path"], row["app"]), ("dns_answer", "unknown", ""))
        b["names"] = {("|".join(KEY), "new"): ("dns_answer", "site.example", 50)}
        self.assertFalse(P["target"](KEY, 15, a, b, signals, 0)["name"])

    def test_interrupted_and_idle(self):
        self.assertEqual(REPORT([], "ended")["reason"], "interrupted")
        self.assertEqual(P["observe"]("wan", [], None)["status"], "idle")

    def test_stun_child_avoids_loading_the_snapshot_readers(self):
        with patch.object(P["subprocess"], "Popen") as launch:
            proc = launch.return_value.__enter__.return_value
            proc.poll.return_value = proc.returncode = 0
            proc.stdout.read.return_value = b'{"status":"ok","pairs":[0]}'
            check = Mock()
            self.assertEqual(P["observe"]("stun", [KEY], check)["status"], "ok")
            check.assert_called_once_with(131072)
            self.assertEqual(launch.call_args.args[0][1:],
                             ["-I", "-S", "-B", P["ROOT"] / "lan-udp-observer.py"])
            self.assertEqual(json.loads(proc.stdin.write.call_args.args[0]), [list(KEY)])

    def test_four_samples_and_span(self):
        t = [0]
        events = []
        clock = SimpleNamespace(monotonic=lambda: t[0], time=lambda: 100+t[0],
                                sleep=lambda seconds: t.__setitem__(0, t[0]+seconds))
        with tempfile.TemporaryDirectory() as tmp, patch.dict(
                GLOBALS, ROOT=Path(tmp), time=clock, pressure=Mock(), dns=Mock(), environment=Mock(),
                observe=lambda sensor, *args: rows()[sensor], snapshot=lambda: snapshot(t[0]),
                publish=events.append), patch.object(P["accel"], "_wan", lambda x: ("wan", (0, t[0]))), \
                patch.object(P["asus"], "load_categories", return_value={}):
            RUN(False)
        s = REPORT(map(json.dumps, events), "ended")
        self.assertEqual((t[0], s["samples"], s["status"]), (1200, 4, "finished"))
        self.assertEqual(s["wan_span"]["rx_bytes"], 1200)
        self.assertEqual(s["observed_seconds"], 200)
        self.assertEqual(s["selected"]["bytes"], 600)

    def test_halt_before_sampling(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(
                GLOBALS, ROOT=Path(tmp), pressure=Mock(), environment=Mock(side_effect=[(), ("error",)])):
            with self.assertRaisesRegex(P["Halt"], "storage"):
                RUN(False)
            (Path(tmp) / "stop").touch()
            with patch.dict(GLOBALS, environment=Mock()):
                with self.assertRaisesRegex(P["Halt"], "stop"):
                    RUN(False)

    def test_day_denied_on_missing_or_readonly_storage(self):
        for mount in ["", "usb /disk ext4 ro 0 0\n", "usb /disk ext4 rw 0 0\n"]:
            with patch("builtins.open", return_value=io.StringIO("ram /tmp tmpfs rw 0 0\n"+mount)), \
                    patch.object(P["os"], "statvfs", return_value=SimpleNamespace(f_bavail=100000, f_frsize=4096)), \
                    patch.object(Path, "glob", return_value=[]):
                with self.assertRaisesRegex(P["Halt"], "storage"):
                    P["environment"](True)

    def test_setup_and_boundaries(self):
        import subprocess
        cmd = Mock(return_value=b"ready\nstarted\n")
        install = CLI["install"]
        with patch.dict(install.__globals__, remote=cmd, archive=lambda d: (b"payload", {"a": "ab"})), \
                patch("builtins.print"):
            install("day", None)
        shell, body = cmd.call_args.args
        self.assertEqual(body, b"payload")
        self.assertIn("check-day", shell)
        self.assertLess(shell.index("check-day"), shell.index("exec /opt"))
        self.assertLess(shell.index("ghostroute-dns-rescue"), shell.index("tar -x"))
        self.assertIn("sha256sum", shell)
        subprocess.run(["sh", "-n"], input=shell, text=True, check=True)


if __name__ == "__main__":
    unittest.main()
