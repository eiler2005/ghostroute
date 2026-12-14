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
HEADER = ("Flow U/M M/C idle:+swhit SW_TotHits: TotalBytes HW_tpl Fhw_idx HW_Hits HW_TotHits "
          "L1-Info Prot SourceIpAddress:Port DestinIpAddress:Port Vlan0(mcast) Vlan1(mcast) "
          "tag# ToS IqPrio SkbMark TCP_PURE_ACK LLC RxDev TxDev nf_conn[0] nf_conn[1] "
          "nf_conn[2] nf_conn[3]\n")
ROUTE = "testwan 00000000 11223344 0003 0 0 0 00000000 0 0 0\n"


def device(step=0, ip=CLIENT, mac=MAC):
    counters = "|".join(str(BIG + i * step) for i in range(1, 7))
    return f"{ip}|private-label|{counters}|{mac}|private-label\n"


class DeviceScopeTests(unittest.TestCase):
    def test_local_forwarding_is_excluded_from_comparison(self):
        new = device().rstrip() + "|9000000000\n"
        self.assertEqual(accel._devices([new]), accel._devices([device()]))


def flow(step=0, hw=1, sw=0, key=KEY):
    client, peer, port, proto, sport = key
    head = "udp 17 20" if proto == "udp" else "tcp 6 55 ESTABLISHED"
    return (f"ipv4 2 {head} src={client} dst={peer} sport={sport} dport={port} packets=1 bytes={BIG + step} "
            f"src={peer} dst=203.0.113.11 sport={port} dport=30000 packets=2 bytes={BIG + step * 70} "
            f"[ASSURED] mark=0 iqprio=0 swaccel={sw} hwaccel={hw} use=2\n")


def cache(step=0, slot=671):
    return (f"{slot} U - 5: 1 11: {BIG + step} 0x02 1 9 10 WPHY 1 17 <{CLIENT}:35001> <{PEER}:8443> "
            "0x0 0x0 0 0 0 0x0 0 0 eth1 eth2 0xabc123 0 0 0\n")


def fc_row(step, slot, down=False, key=KEY, ref="0000000000abc123", ack=0, tos="00"):
    client, peer, port, proto, sport = key
    fields = cache(step, slot).split()
    fields[13] = "6" if proto == "tcp" else "17"
    endpoints = ((peer, port), ("203.0.113.11", "30000")) if down else ((client, sport), (peer, port))
    for i, (ip, number) in enumerate(endpoints, 14):
        octets = ".".join(f"{int(part):03d}" for part in ip.split("."))
        fields[i] = f"<{octets}:{int(number):05d}>"
    fields[19], fields[22], fields[26] = tos, str(ack), ref
    return " ".join(fields) + "\n"


def cached_sample(step, lines, keys=(KEY,), header=HEADER):
    conflicts = set()
    flows = accel._flows([flow(step, key=k) for k in keys], dict.fromkeys(keys, ID), conflicts)
    return {"stamp": step + 1, "wan": None, "cache": accel._fcache([header, *lines]),
            "devices": accel._devices([device(step)]), "flows": flows, "conflicts": conflicts}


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
        self.assertEqual(row["fcache"]["up_bytes"], 1)
        self.assertEqual(row["fcache"]["paired_flows"], 0)
        for secret in (CLIENT, PEER, MAC, ID, "35001", "8443", "private-label", "eth1", "testwan", "abc123", "671"):
            self.assertNotIn(secret, json.dumps(report))

    def test_exact_padded_original_nat_reply_and_disjoint_tcp_classes(self):
        tcp = (*KEY[:3], "tcp", KEY[4])

        def capture(n):
            rows = [fc_row(n * 23, 1, key=tcp), fc_row(n * 2, 2, key=tcp, ack=1),
                    fc_row(n * 6, 3, key=tcp, ack=1, tos="a0"), fc_row(n * 70, 4, True, tcp),
                    fc_row(n * 5, 5, key=KEY, ref="0xbee")]
            return cached_sample(n, rows, (tcp, KEY))

        result = accel.compare(capture(0), capture(1))
        self.assertEqual(result["fcache_unicast"], {"stable_entries": 5, "total_bytes_delta": 106})
        expected = dict(up_bytes=36, down_bytes=70, linked_entries=5, paired_flows=1,
                        paired_conntrack_bytes=71, paired_fc_bytes=101,
                        paired_min_bytes=71, paired_max_bytes=101)
        self.assertEqual(result["clients"][0]["fcache"], expected)
        self.assertEqual(result["fcache_linkage"],
                         dict(expected, unknown_entries=0, unknown_bytes=0, unknown_reasons={},
                              unknown_device_candidate_bytes=0))
        for secret in (CLIENT, PEER, MAC, "203.0.113.11", "30000", "abc123", "eth2", "0xbee"):
            self.assertNotIn(secret, json.dumps(result))

    def test_device_candidate_includes_unidentified_reply_and_excludes_other_origin(self):
        missing = (CLIENT, "198.51.100.10", *KEY[2:])
        local = ("203.0.113.11", "198.51.100.11", *KEY[2:])

        def capture(n):
            self.step = n
            # Only KEY has a CTA_ID. The device reply is visible at one end.
            self.files["/proc/net/nf_conntrack"] = flow(n) + flow(n, key=local)
            if not n:
                self.files["/proc/net/nf_conntrack"] += flow(n, key=missing)
            self.files["/proc/fcache/nflist"] = HEADER + "".join([
                fc_row(n * 6, 1), fc_row(n * 4, 2, True, missing, ref="0xa"),
                fc_row(n * 90, 3, True, local, ref="0xb")])
            return accel.snapshot()

        sums = accel.compare(capture(0), capture(1))["fcache_linkage"]
        self.assertEqual(sums["up_bytes"], 6)
        self.assertEqual(sums["unknown_bytes"], 94)
        self.assertEqual(sums["unknown_device_candidate_bytes"], 4)

    def test_equal_totals_cannot_mask_opposite_errors(self):
        tcp = (*KEY[:3], "tcp", KEY[4])

        def capture(n):
            # Two connections, both with CT deltas (1, 70). FC sums to the
            # same 142 bytes but undercounts one and reverses the other.
            rows = [fc_row(n, 1), fc_row(n * 10, 2, True),
                    fc_row(n * 130, 3, key=tcp, ref="0xbee"),
                    fc_row(n, 4, True, key=tcp, ref="0xbee")]
            return cached_sample(n, rows, (tcp, KEY))

        sums = accel.compare(capture(0), capture(1))["fcache_linkage"]
        self.assertEqual(sums["paired_flows"], 2)
        self.assertEqual(sums["paired_conntrack_bytes"], sums["paired_fc_bytes"])
        self.assertEqual(sums["paired_min_bytes"], 13)
        self.assertEqual(sums["paired_max_bytes"], 271)

    def test_paired_scope_requires_complete_slots_but_allows_one_sided_growth(self):
        for ct, fc, count in [(0, 0, 0), (0, 3, 1), (2, 0, 1)]:
            left = cached_sample(0, [fc_row(0, 1), fc_row(0, 2, True)])
            right = cached_sample(ct, [fc_row(0, 1), fc_row(fc, 2, True)])
            right["stamp"] = 5
            totals = accel.compare(left, right)["fcache_linkage"]
            self.assertEqual(totals["paired_flows"], count)
            self.assertEqual(totals["paired_conntrack_bytes"], ct * 71)
            self.assertEqual(totals["paired_fc_bytes"], fc)
        for rows in ([], [fc_row(1, 3, tos="02")], [fc_row(1, 3, tos="a0")], [fc_row(-1, 3, tos="01")]):
            left = cached_sample(0, [fc_row(0, 1), fc_row(0, 2, True), fc_row(0, 3, tos="01")])
            right = cached_sample(1, [fc_row(2, 1), fc_row(5, 2, True), *rows])
            totals = accel.compare(left, right)["fcache_linkage"]
            self.assertEqual(totals["paired_flows"], 0)
            self.assertEqual(totals["linked_entries"], 2)

    def test_unmatched_rows_and_ambiguous_connections_remain_unknown(self):
        other = (*KEY[:4], "35002")
        for reason, rows, keys in [
                ("unmatched_tuple", lambda n: [fc_row(n, 1, True).replace(":30000>", ":30001>")], (KEY,)),
                ("invalid_endpoint", lambda n: [fc_row(n, 1).replace("192.", "999.")], (KEY,)),
                ("unknown_reference", lambda n: [fc_row(n, 1, ref="0000000000000000")], (KEY,)),
                ("unknown_class", lambda n: [fc_row(n, 1, ack=1)], (KEY,)),
                ("duplicate_class", lambda n: [fc_row(n, 1), fc_row(n, 2)], (KEY,)),
                ("tuple_conflict", lambda n: [fc_row(n, 1, True)], (KEY, other)),
                ("reference_conflict", lambda n: [fc_row(n, 1), fc_row(n, 2, key=other)], (KEY, other)),
                ("reference_conflict", lambda n: [fc_row(n, 1), fc_row(n, 2, True, ref="0xff")], (KEY,))]:
            with self.subTest(reason=reason):
                result = accel.compare(cached_sample(0, rows(0), keys), cached_sample(1, rows(1), keys))
                totals = result["fcache_linkage"]
                self.assertEqual(totals["unknown_bytes"], result["fcache_unicast"]["total_bytes_delta"])
                self.assertEqual(totals["unknown_reasons"], {reason: dict(entries=len(rows(1)), bytes=len(rows(1)))})
                self.assertEqual(totals["linked_entries"], 0)
                self.assertEqual(result["clients"][0]["fcache"]["up_bytes"], 0)

    def test_slot_reuse_and_identity_or_owner_loss(self):
        left = cached_sample(0, [fc_row(0, 1)])
        right = cached_sample(1, [fc_row(2, 1, ref="0xdead")])
        self.assertEqual(accel.compare(left, right)["fcache_unicast"]["stable_entries"], 0)
        right = cached_sample(1, [fc_row(2, 1)])
        right["flows"] = accel._flows([flow(1)], {KEY: "11111111"})
        self.assertIn("connection_changed", accel.compare(left, right)["fcache_linkage"]["unknown_reasons"])
        right = cached_sample(1, [fc_row(2, 1)])
        right["devices"] = {}
        self.assertIn("unmatched_client", accel.compare(left, right)["fcache_linkage"]["unknown_reasons"])
        right["cache"] = None
        result = accel.compare(left, right)
        self.assertIsNone(result["fcache_linkage"])
        header = HEADER.replace("TCP_PURE_ACK", "unknown")
        left = cached_sample(0, [fc_row(0, 1)], header=header)
        right = cached_sample(1, [fc_row(2, 1)], header=header)
        self.assertIn("unknown_layout", accel.compare(left, right)["fcache_linkage"]["unknown_reasons"])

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
        self.assertTrue(all("observations" not in row for row in rows))
        self.assertCountEqual([row["conntrack"] for row in rows], [
            {"tcp": {}, "udp": {"hw": {"flows": 2, "up_bytes": 2, "down_bytes": 140}}},
            {"tcp": {"hw": {"flows": 1, "up_bytes": 1, "down_bytes": 70}}, "udp": {}}])
        notes = [{"kind": "service", "bytes": 71}]
        result = accel.compare(capture(0), capture(1), details={other: notes, PEER: [{"unrelated": True}]})
        for row in result["clients"]:
            self.assertEqual(row["observations"], notes if row["conntrack"]["tcp"] else [])
        for value in (CLIENT, PEER, other, "unrelated"):
            self.assertNotIn(value, json.dumps(result))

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
