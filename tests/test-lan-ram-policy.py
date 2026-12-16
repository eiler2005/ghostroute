#!/usr/bin/env python3
"""Synthetic selected-source traffic on an otherwise ordinary LAN."""
from pathlib import Path
import ipaddress
import json
import runpy
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

P = runpy.run_path(str(Path(__file__).resolve().parents[1] /
                       "modules/traffic-observatory/router/lan-ram-pilot.py"))
A, B, C = "192.0.2.1", "192.0.2.2", "192.0.2.3"
TCP = (A, "198.51.100.11", "443", "tcp", "5001")
UDP = (B, "198.51.100.11", "443", "udp", "5002")
OTHER = (C, *UDP[1:])
SNAP = dict(at=120, leases={A: b"lease1", B: b"lease2", C: b"lease3"},
            full_vps={A, B}, flows={}, labels={})
CAT = SimpleNamespace(family=lambda name: "Video" if name else "")
SET = "create GR_A_FULL_VPS hash:ip family inet hashsize 1024 maxelem 65536\n"


class PolicyTest(unittest.TestCase):
    def setUp(self):
        self.p = P["policy"]
        public = patch.object(ipaddress.IPv4Address, "is_global", True)
        public.start()
        self.addCleanup(public.stop)

    def test_strict_membership_and_missing_or_changing_policy(self):
        for raw, expected in ((SET, set()), (SET + "add GR_A_FULL_VPS " + A + "\n", {A}),
                              ("", None), (SET + "add OTHER " + A, None),
                              (SET + "add GR_A_FULL_VPS xxx", None),
                              (SET.replace("inet", "inet6"), None)):
            with patch.object(self.p.subprocess, "run", return_value=SimpleNamespace(stdout=raw)):
                self.assertEqual(self.p.members(), expected)
        with patch.object(self.p.subprocess, "run", side_effect=OSError):
            self.assertIsNone(self.p.members())
        for new in (dict(SNAP, full_vps=None), dict(SNAP, full_vps={B}),
                    dict(SNAP, leases={A: b"lease2"})):
            self.assertEqual(self.p.group(A, SNAP, new), "policy_unknown")
            self.assertEqual(self.p.group(A, new, SNAP), "policy_unknown")
        self.assertEqual(self.p.group(C, SNAP, SNAP), "standard")
        self.assertEqual(self.p.group(A, SNAP, SNAP), "full_vps")

    def test_multiple_devices_ingress_and_public_path_are_independent(self):
        rows = [(TCP, "a", 10, 90, "video.example", "tls"),
                (UDP, "b", 20, 180, "", ""), (OTHER, "c", 1, 49, "", "")]
        after = dict(SNAP, proxy_seen={(UDP, "b"), (OTHER, "c")})
        c, apps, _ = P["account"](rows, SNAP, after, [], {}, CAT)
        self.assertEqual(c["measured"], 350)
        self.assertEqual(c["full_vps"], 300)
        self.assertEqual(c["full_vps_udp"], 200)
        self.assertEqual(c["full_vps_named"], 100)
        self.assertEqual(c["full_vps_proxy"], 200)
        self.assertEqual(c["full_vps_app_named"], 100)
        self.assertEqual(c["full_vps_app"], 100)
        self.assertEqual(c["standard"], 50)
        self.assertEqual(c["full_vps"] + c["standard"] + c["policy_unknown"], c["measured"])
        self.assertEqual(apps, {"Video": 100})
        self.assertEqual(c["selected"], 0)  # Existing UDP sample denominator.
        hours = {}
        P["add_hour"](hours, 120, c, False)
        self.assertEqual(hours["0"]["full_vps_proxy"], 200)
        self.assertNotIn(TCP[1], json.dumps(hours))
        self.assertNotIn("video.example", json.dumps(hours))

    def test_fresh_log_only_identity_rotation_and_no_replay(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "proxy"
            log.write_text("old\n")
            monitor = self.p.Monitor(P["hosts"], {}, log)
            monitor.begin(SNAP)
            monitor.opening(TCP, "a", 121.1)
            monitor.opening(UDP, "b", 121.9)
            # Fake names never become application evidence from this source.
            with log.open("a") as out:
                out.write(pair(TCP, 1) + pair(UDP, 2))
            new = dict(SNAP, at=180, flows={UDP: ("b", 1, 2)})
            active = {(TCP, "a"), (UDP, "b")}
            monitor.finish(SNAP, new, active, False)
            self.assertEqual(new["proxy_seen"], active)
            follow = dict(SNAP, at=240, full_vps={B}, flows={UDP: ("b", 2, 3)})
            monitor.finish(new, follow, {(UDP, "b")}, False)
            self.assertEqual(follow["proxy_seen"], {(UDP, "b")})
            monitor.opening(UDP, "new", 241)
            log.rename(log.with_suffix(".old"))
            log.write_text(pair(UDP, 3, 4))
            last = dict(follow, at=300)
            monitor.finish(follow, last, {(UDP, "new")}, False)
            self.assertFalse(last["proxy_seen"])

    def test_device_policy_partition_after_scope_and_client_rollup(self):
        with tempfile.TemporaryDirectory() as tmp:
            diag = P["boundary"].Diagnostics(Path(tmp))
            scope = P["boundary"].Scope(None)
            book = P["ledger"].Ledger()
            local = (B, C, *UDP[2:])
            rows = [(local, "x", 5, 95, "", ""), (TCP, "a", 9, 1, "video.example", "dns"),
                    (UDP, "b", 7, 23, "", ""), (OTHER, "c", 1, 2, "", "")]
            for key, ident, *_ in rows:
                scope.paths[key, ident] = "peer" if key == local else "public_unconfirmed"
                book.unnamed[key, ident] = "no_name"
            end = dict(SNAP, full_vps={A, B, C}, proxy_seen={(UDP, "b")})
            selected, _ = diag.split(rows, scope, book, SNAP, end, (2, 4))
            c, _, _ = P["account"](selected, SNAP, end, [], {}, CAT, diag)
            self.assertEqual((c["measured"], c["full_vps"], c["policy_unknown"]), (43, 40, 3))
            self.assertEqual(diag.total["peer"], 100)
            self.assertEqual(diag.total["public_unconfirmed"], c["measured"])
            for field in ("full_vps", "full_vps_proxy", "full_vps_named", "full_vps_tcp",
                          "full_vps_udp", "full_vps_app", "policy_unknown"):
                self.assertEqual(sum(r[field] for r in diag.clients.values()), c[field])
            for secret in (A, B, C, TCP[1], "video.example", "lease1"):
                self.assertNotIn(secret, json.dumps(diag.report()))

    def test_reuse_wrong_tuple_stale_or_duplicate_evidence_never_match(self):
        for payload in (pair(UDP, 1), pair(TCP, 2, 0), pair(TCP, 3)*2,
                        pair(TCP, 4)+pair(TCP, 5), pair(TCP, 6).replace("5001", "5555")):
            with self.subTest(payload=payload), tempfile.TemporaryDirectory() as tmp:
                log = Path(tmp) / "proxy"
                log.touch()
                m = self.p.Monitor(P["hosts"], {}, log)
                m.begin(SNAP)
                m.opening(TCP, "a", 121.1)
                log.write_text(payload)
                end = dict(SNAP, at=180)
                m.finish(SNAP, end, {(TCP, "a")}, False)
                self.assertFalse(end["proxy_seen"])

    def test_new_owner_reuse_and_pressure_invalidate_opening(self):
        for case in ("owner", "pressure", "reuse", "mode", "overflow"):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                log = Path(tmp) / "proxy"
                log.touch()
                m = self.p.Monitor(P["hosts"], {}, log)
                m.begin(SNAP)
                m.opening(TCP, "a", 121.1)
                if case == "reuse":
                    m.opening(TCP, "b", 121.8)
                log.write_text(pair(TCP, 1) + ("x" * self.p.MAX_LOG if case == "overflow" else ""))
                end = dict(SNAP, at=180)
                if case == "owner":
                    end["leases"] = {A: b"other1"}
                if case == "mode":
                    end["full_vps"] = set()
                m.finish(SNAP, end, {(TCP, "a")}, case == "pressure")
                self.assertFalse(end["proxy_seen"])
                self.assertFalse(m.seen)


def pair(key, identity, minute=2):
    host, remote, port, proto, sport = key
    packet = "packet " if proto == "udp" else ""
    prefix = (f"+0000 1970-01-01 00:{minute:02}:01 INFO [{identity} 0ms] "
              f"inbound/tproxy[channel-a-selected-lan-full-vps-in]: inbound {packet}connection ")
    return f"{prefix}from {host}:{sport}\n{prefix}to {remote}:{port}\n"


if __name__ == "__main__":
    unittest.main()
