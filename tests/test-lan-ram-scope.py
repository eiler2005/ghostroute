#!/usr/bin/env python3
"""Synthetic LAN, router, DNAT and public flows on the same ledger."""
import ipaddress
import json
from pathlib import Path
import runpy
import socket
import tempfile
import unittest
from unittest.mock import patch

TESTS = Path(__file__).parent
CT = runpy.run_path(str(TESTS / "test-lan-flow-events.py"))
P = runpy.run_path(str(CT["ROUTER"] / "lan-ram-pilot.py"))
B = P["boundary"]
MAC = bytes.fromhex("020000000001")
CLIENT = "192.0.2.5"
GW = "192.0.2.1"
WAN = "203.0.113.1"
PUBLIC = "198.51.100.11"
NETWORK = (ipaddress.ip_network("192.0.2.0/24"), {socket.inet_aton(GW), socket.inet_aton(WAN)},
           socket.inet_aton(WAN))
LEASES = {CLIENT: MAC, "192.0.2.6": b"peer12"}
KEY = CLIENT, PUBLIC, "443", "tcp", "10002"


class ScopeTest(unittest.TestCase):
    def setUp(self):
        self.scope = B.Scope(NETWORK)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.diag = B.Diagnostics(Path(self.temp.name))

    def test_same_selector_keeps_production_exclusions(self):
        ct = P["ct"]
        with patch.object(ipaddress.IPv4Address, "is_global", True):
            for dst, reply, target, expected, legacy in [
                    ("192.0.2.6", "192.0.2.6", CLIENT, "peer", False),
                    ("192.0.2.7", "192.0.2.7", CLIENT, "peer", True),
                    (GW, GW, CLIENT, "router", True), (WAN, WAN, CLIENT, "router", True),
                    (PUBLIC, "192.0.2.6", CLIENT, "hairpin", False),
                    (PUBLIC, "192.0.2.7", GW, "hairpin", True),
                    (PUBLIC, GW, CLIENT, "redirect", True),
                    (PUBLIC, PUBLIC, WAN, "wan_nat", True),
                    (PUBLIC, PUBLIC, CLIENT, "public_unconfirmed", True)]:
                with self.subTest(path=expected):
                    data = CT["message"](extra=CT["reply_tuple"](reply, target))
                    fields = ct.attrs(data[ct.MESSAGE.size + 4:])
                    a = CT["attr"]
                    fields[1] = a(1, a(1, socket.inet_aton(CLIENT)) + a(2, socket.inet_aton(dst))) + a(2, ct.attrs(fields[1])[2])
                    self.assertEqual(bool(ct.lan_flow(fields, LEASES)), legacy)
                    scope = B.Scope(NETWORK)
                    key = ct.lan_flow(fields, LEASES, scope=scope)
                    self.assertEqual(scope.paths[(tuple(map(str, key)), "00000011")], expected)

    def test_real_private_ranges_and_self_never_enter_external_totals(self):
        for addr, expected in (("10.0.0.1", "nonpublic"), ("100.64.0.1", "nonpublic"),
                               ("169.254.1.1", "nonpublic"), (CLIENT, "peer")):
            ip = ipaddress.ip_address(addr)
            self.assertTrue(self.scope.observe(KEY, addr, LEASES, ip, None, None))
            self.assertEqual(self.scope.paths[KEY, addr], expected)
        for src, dst in ((GW, PUBLIC), (CLIENT, "224.0.0.1"), (CLIENT, "192.0.2.255")):
            self.assertFalse(self.scope.observe((src, *KEY[1:]), "x", LEASES, ipaddress.ip_address(dst), None, None))

    def test_partition_and_conservation_with_missing_opening_and_conflict(self):
        b = P["ledger"].Ledger()
        rows = []
        paths = ("peer", "hairpin", "router", "nonpublic", "path_conflict", *B.EXTERNAL)
        for i, path in enumerate(paths):
            key = (*KEY[:3], "udp" if i in (0, 7) else "tcp", str(i))
            self.scope.paths[key, "id"] = path
            b.unnamed[key, "id"] = "no_open"
            rows.append((key, "id", 1, 10, "", ""))
        snap = dict(at=120, leases=LEASES)
        external, missing = self.diag.split(rows, self.scope, b, snap, snap, (3, 5))
        self.assertEqual(len(external), 3)
        self.assertEqual(missing, 11)
        report = self.diag.report()
        self.assertEqual(report["total"]["tcp_no_open"], 22)
        self.assertEqual(report["total"]["wan_rx"], 5)
        self.assertEqual(report["total"]["tcp_down"], 20)
        self.assertEqual(sum(report["total"][k] for k in paths), 88)
        tag = B.client_tag(self.diag.tag_key, MAC)
        self.assertEqual(report["clients"][tag]["measured"], 33)
        self.assertEqual(report["tcp_leaders"]["0"][tag]["unnamed_tcp"], 22)
        self.assertFalse(self.scope.paths)
        self.assertNotEqual(tag, B.client_tag(bytes(32), MAC))
        for private in (CLIENT, MAC.hex(), PUBLIC, self.diag.tag_key.hex()):
            self.assertNotIn(private, json.dumps(report))

    def test_address_change_is_quarantined_per_generation(self):
        with patch.object(ipaddress.IPv4Address, "is_global", True):
            for src in (PUBLIC, "192.0.2.6", PUBLIC):
                self.scope.observe(KEY, "A", LEASES, ipaddress.ip_address(PUBLIC),
                                   socket.inet_aton(src), socket.inet_aton(WAN))
            self.assertEqual(self.scope.paths[KEY, "A"], "path_conflict")
            self.scope.observe(KEY, "B", LEASES, ipaddress.ip_address(PUBLIC),
                               socket.inet_aton(PUBLIC), socket.inet_aton(WAN))
            self.assertEqual(self.scope.paths[KEY, "B"], "wan_nat")

    def test_bounded_full_day_leaders_and_overflow_bucket(self):
        b = P["ledger"].Ledger()
        for hour in range(25):
            for device in range(35):
                mac = bytes([2, 0, 0, 0, 0, device])
                snap = dict(at=3600*hour, leases={CLIENT: mac})
                rows = []
                for i, reason in enumerate(("no_open", "ambiguous_dns", "observer_off", "conflict", "no_name")):
                    ident = str(i)
                    self.scope.paths[KEY, ident] = B.EXTERNAL[i % 3]
                    b.unnamed[KEY, ident] = reason
                    rows.append((KEY, ident, 1024, 10**8, "", ""))
                self.diag.split(rows, self.scope, b, snap, snap, (5, 6))
        d = self.diag.report()
        self.assertEqual(len(d["clients"]), 33)
        self.assertIn("other", d["clients"])
        self.assertEqual(len(d["hours"]), 25)
        self.assertTrue(all(len(item) == 2 for item in d["tcp_leaders"].values()))
        self.assertLess(len(json.dumps(d, separators=(",", ":"))), P["MAX_REPORT"] - 16384)


if __name__ == "__main__":
    unittest.main()
