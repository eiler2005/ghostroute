#!/usr/bin/env python3
"""Synthetic, in-memory checks. Never invoke a router helper or read procfs."""
import importlib.util
import io
import json
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

path = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/router/lan-flow-accel.py"
spec = importlib.util.spec_from_file_location("accel", path)
accel = importlib.util.module_from_spec(spec)
spec.loader.exec_module(accel)

CLIENT, PEER, MAC = "192.0.2.4", "198.51.100.8", "02:00:00:00:00:11"
KEY = CLIENT, PEER, "8443", "udp", "35001"
ID = "00abcdef"
BIG = 2**38
HEADER = "Flow U/M M/C idle:+swhit SW_TotHits: TotalBytes HW_tpl Fhw_idx HW_Hits HW_TotHits L1-Info Prot SourceIpAddress:Port DestinIpAddress:Port\n"
ROUTE = "testwan 00000000 11223344 0003 0 0 0 00000000 0 0 0\n"


def device(step=0, ip=CLIENT, mac=MAC):
    counters = "|".join(str(BIG + i * step) for i in range(1, 7))
    return f"{ip}|private-label|{counters}|{mac}|private-label\n"


def flow(step=0, hw=1, sw=0, key=KEY):
    client, peer, port, proto, sport = key
    head = "udp 17 20" if proto == "udp" else "tcp 6 55 ESTABLISHED"
    return (f"ipv4 2 {head} src={client} dst={peer} sport={sport} dport={port} packets=1 bytes={BIG + step} "
            f"src={peer} dst=203.0.113.11 sport={port} dport=30000 packets=2 bytes={BIG + step * 70} "
            f"[ASSURED] mark=0 iqprio=0 swaccel={sw} hwaccel={hw} use=2\n")


def cache(step=0, slot=671):
    return (f"{slot} U - 5: 1 11: {BIG + step} 0x02 1 9 10 WPHY 1 17 <{CLIENT}:35001> <{PEER}:8443> "
            "0x0 0x0 0 0 0 0x0 0 0 eth1 eth2 0xabc123 0 0 0\n")


class CompareTests(unittest.TestCase):
    def setUp(self):
        self.step = 0
        self.ident = ID
        self.files = {}
        self.enter = patch("builtins.open", side_effect=self.read)
        self.enter.start()
        self.addCleanup(self.enter.stop)
        self.commands = patch.object(accel.subprocess, "run", side_effect=self.command)
        self.commands.start()
        self.addCleanup(self.commands.stop)

    def read(self, filename, mode="r"):
        self.assertEqual(mode, "r")
        sources = {
            "/proc/net/route": ROUTE,
            "/proc/net/nf_conntrack": flow(self.step),
            "/proc/fcache/nflist": "\n" + HEADER + "----\n\n" + cache(self.step),
            "/sys/class/net/testwan/statistics/tx_bytes": str(BIG + 17 * self.step),
            "/sys/class/net/testwan/statistics/rx_bytes": str(BIG + 71 * self.step),
        }
        sources.update(self.files)
        self.assertIn(filename, sources)
        if sources[filename] is None:
            raise FileNotFoundError
        return io.StringIO(sources[filename])

    def command(self, args, **options):
        self.assertTrue(options["check"])
        self.assertLessEqual(options["timeout"], 10)
        self.assertEqual(options["umask"], 0o077)
        if args == ("/jffs/scripts/lan-device-counters-snapshot",):
            output = device(self.step)
        else:
            self.assertEqual(args, ("/opt/bin/python3", "-I", "-S", "-B",
                                    "/jffs/scripts/lan-flow-events.py", "--identities"))
            output = "|".join((*KEY, self.ident)) + "\n"
        return subprocess.CompletedProcess(args, 0, stdout=output.encode())

    def test_anonymous_measurement_keeps_independent_sources_and_directions(self):
        with patch.object(accel.time, "sleep", side_effect=lambda n: setattr(self, "step", 1)), \
                patch.object(accel.time, "monotonic", side_effect=[30, 60]):
            report = accel.measure()
        self.assertEqual(report["seconds"], 30)
        self.assertEqual(report["wan"], {"up_bytes": 17, "down_bytes": 71})
        self.assertEqual(report["fcache_unicast"], {"stable_entries": 1, "total_bytes_delta": 1})
        self.assertEqual(len(report["clients"]), 1)
        row = report["clients"][0]
        self.assertEqual(row["device"], {"vpn": {"up_bytes": 1, "down_bytes": 2},
                                         "wan": {"up_bytes": 3, "down_bytes": 4},
                                         "other": {"up_bytes": 5, "down_bytes": 6}})
        self.assertEqual(row["conntrack"]["udp"], {"hw": {"flows": 1, "up_bytes": 1, "down_bytes": 70}})
        for secret in (CLIENT, PEER, MAC, ID, "35001", "8443", "private-label", "eth1", "testwan", "abc123", "671"):
            self.assertNotIn(secret, json.dumps(report))

    def test_skip_reuse_ambiguous_pairs_resets_and_measure_changed_flags_separately(self):
        before = accel.snapshot()
        self.step = 1
        state = accel.snapshot()
        for flags, bucket in [((0, 0), "neither"), ((0, 1), "sw"), ((1, 1), "both"), ((1, 0), "hw")]:
            before["flows"] = accel._flows([flow(0, *flags)], {KEY: ID})
            state["flows"] = accel._flows([flow(1, *flags)], {KEY: ID})
            self.assertIn(bucket, accel.compare(before, state)["clients"][0]["conntrack"]["udp"])
        state["flows"] = accel._flows([flow(1, 0, 1)], {KEY: ID})
        self.assertIn("changed", accel.compare(before, state)["clients"][0]["conntrack"]["udp"])
        for lines, ident in [([flow(1)], "11111111"), ([flow(1), flow(1)], ID),
                             ([flow(1).replace(str(BIG + 1), "1")], ID),
                             ([flow(1).replace("30000", "30001")], ID),
                             ([flow(1).replace("hwaccel=1", "")], ID)]:
            state["flows"] = accel._flows(lines, {KEY: ident})
            self.assertFalse(accel.compare(before, state)["clients"][0]["conntrack"]["udp"])
        with patch.object(accel, "_identities", side_effect=[{KEY: ID}, {KEY: "11111111"}]):
            self.assertFalse(accel.snapshot()["flows"])
        state["devices"] = accel._devices([device(1, mac="02:00:00:00:00:12")])
        self.assertFalse(accel.compare(before, state)["clients"])
        state["devices"] = accel._devices([device(1).replace(str(BIG + 1), "0")])
        self.assertFalse(accel.compare(before, state)["clients"])

    def test_parallel_clients_and_flows_stay_separate(self):
        other = "192.0.2.5"
        keys = KEY, (*KEY[:4], "35002"), (other, PEER, "8443", "tcp", "35001")
        def capture(step):
            return {"stamp": step, "wan": None, "cache": None,
                    "devices": accel._devices([device(step), device(step, other, "02:00:00:00:00:12")]),
                    "flows": accel._flows([flow(step, key=k) for k in keys], dict.fromkeys(keys, ID))}
        rows = accel.compare(capture(0), capture(1))["clients"]
        self.assertEqual(len(rows), 2)
        self.assertCountEqual([row["conntrack"] for row in rows], [
            {"tcp": {}, "udp": {"hw": {"flows": 2, "up_bytes": 2, "down_bytes": 140}}},
            {"tcp": {"hw": {"flows": 1, "up_bytes": 1, "down_bytes": 70}}, "udp": {}}])

    def test_optional_sources_exclude_churn_and_unknown_formats(self):
        before = accel.snapshot()
        self.step = 4
        for entry in [cache(4, 12346), cache(-1), cache(4).replace("35001", "35002"),
                      cache(4).replace("abc123", "def456"), cache(4) * 2, cache(4).replace(" U ", " M ")]:
            self.files["/proc/fcache/nflist"] = HEADER + entry
            result = accel.compare(before, accel.snapshot())
            self.assertEqual(result["fcache_unicast"], {"stable_entries": 0, "total_bytes_delta": 0})
        self.files["/proc/fcache/nflist"] = HEADER + "0 U - 1: 20\n"
        self.files["/proc/net/route"] = ROUTE * 2
        self.assertIsNone(accel.snapshot()["cache"])
        self.assertIsNone(accel.snapshot()["wan"])
        self.files["/proc/fcache/nflist"] = None
        self.files["/sys/class/net/testwan/statistics/rx_bytes"] = "0"
        self.assertIsNone(accel.compare(before, accel.snapshot("testwan"))["wan"])
        self.assertIsNone(accel.snapshot("../testwan")["wan"])

    def test_bad_sources_never_publish_partial_values(self):
        for rows in [[device(), device()], [device(), device(ip="192.0.2.5")], [device().rstrip()],
                     [device().replace(str(BIG), "-1")], [device(mac="?")]]:
            with self.assertRaises(ValueError):
                accel._devices(rows)
        with patch.object(accel, "MAX_ROWS", 1), self.assertRaises(ValueError):
            accel._flows([flow(), flow()], {KEY: ID})
        for duration in [0, -1, 301, True]:
            with self.assertRaises(ValueError):
                accel.measure(duration)


if __name__ == "__main__":
    unittest.main()
