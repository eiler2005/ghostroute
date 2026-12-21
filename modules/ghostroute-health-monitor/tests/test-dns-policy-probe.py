#!/usr/bin/env python3
"""Offline DNS policy and canary fixtures. All resolver and kernel calls are stubbed."""

import importlib.util
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch


MODULE_FILE = Path(__file__).resolve().parents[1] / "router/dns-policy-probe.py"
SPEC = importlib.util.spec_from_file_location("dns_policy_probe", MODULE_FILE)
probe = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(probe)


class PolicyTest(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        work = Path(fixture.name)
        self.root = work / "dnsmasq.conf"
        manual = work / "manual.conf"
        self.auto = work / "auto.conf"
        self.managed = work / "generated.conf"
        direct = work / "direct.txt"
        self.boundaries = work / "boundaries.txt"
        self.source = work / "rules.json"
        self.config = work / "sing-box.json"
        extra = work / "includes.conf"
        self.root.write_bytes(b"conf-file=includes.conf\r\n")
        extra.write_text(f"conf-file={manual}\nconf-file={self.managed}\n")
        manual.write_text("ipset=/manual.example/STEALTH_DOMAINS\n")
        self.auto.write_bytes(
            b"ipset=/fresh.example/STEALTH_DOMAINS\r\n"
            b"ipset=/.Manual.Example/region.xn--p1ai/STEALTH_DOMAINS\r\n"
            b"ipset=/child.direct.example/STEALTH_DOMAINS # stale\r\n"
            b"ipset=/parent.example/STEALTH_DOMAINS\r\n"
            b"ipset=/ok.example/invalid-.example/STEALTH_DOMAINS\r\n"
            b"ipset=/xx/STEALTH_DOMAINS\r\n")
        direct.write_bytes(b".DIRECT.EXAMPLE # exception\r\nprivate.parent.example\r\n")
        self.boundaries.write_text("shared.example # boundary\n*.wild.example\n")
        self.generated = (
            "ipset=/fresh.example/region.xn--p1ai/STEALTH_DOMAINS\n"
            "server=/fresh.example/manual.example/127.0.0.1#5300\n")
        self.managed.write_text(self.generated)
        self.domains = ["manual.example", "fresh.example", "region.xn--p1ai"]
        self.source.write_text(json.dumps({"rules": [{"domain_suffix": self.domains}]}))
        self.config.write_text(json.dumps({"route": {
            "rule_set": [{"tag": "stealth-domains", "type": "local", "format": "source",
                          "path": str(self.source)}],
            "rules": [{"inbound": "reality-in", "outbound": "reality-out", "rule_set": ["stealth-domains"]}],
        }}))
        for context in (
            patch.dict(os.environ, {
                "HEALTH_MONITOR_DNSMASQ_FILE": str(manual),
                "HEALTH_MONITOR_DNSMASQ_AUTO_FILE": str(self.auto),
                "HEALTH_MONITOR_DNSMASQ_MANAGED_FILE": str(self.managed),
                "HEALTH_MONITOR_NO_VPN_FILE": str(direct),
                "HEALTH_MONITOR_AUTO_BOUNDARIES_FILE": str(self.boundaries),
                "HEALTH_MONITOR_RULESET_FILE": str(self.source),
                "SINGBOX_CONFIG_PATH": str(self.config),
            }),
            patch.object(probe, "dnsmasq_process", return_value=(self.root, work, float("inf"))),
            patch.object(probe, "dnscrypt_settings", return_value={"GHOSTROUTE_DNSCRYPT_PORT": "5300"}),
            patch.object(probe.time, "time_ns", return_value=time.time_ns() + 30_000_000_000),
        ):
            context.start()
            self.addCleanup(context.stop)

    def test_valid_and_filtered(self):
        self.assertEqual(probe.catalog_status(), ("OK", "domains=3"))
        self.assertEqual(probe.policy_status()[0], "OK")

    def test_source_can_pass_while_dnsmasq_lacks_exact_auto_ipset(self):
        self.managed.write_text(self.generated.replace("fresh.example/region", "different.example/region"))
        self.assertEqual(probe.catalog_status()[0], "OK")
        status, evidence = probe.policy_status()
        self.assertEqual(status, "WARN")
        self.assertIn("auto_missing_ipset=1", evidence)
        self.assertIn("auto_unexpected_ipset=1", evidence)
        self.assertNotIn("fresh.example", evidence)

    def test_missing_include_and_rule_set(self):
        self.root.write_text("")
        self.source.write_text('{"rules":[]}')
        self.assertEqual(probe.catalog_status(), ("CRIT", "dnsmasq=3 ruleset=0 only_dns=3 only_rule=0"))
        status, evidence = probe.policy_status()
        self.assertEqual(status, "WARN")
        self.assertIn("missing_include=2", evidence)
        self.assertIn("auto_missing_singbox=3", evidence)

    def test_unintended_forwarding_and_loaded_raw_auto(self):
        with self.root.open("a") as out:
            out.write(f"conf-file={self.auto}\n")
        self.managed.write_text(self.generated.replace("#5300", "#5301") +
                                "server=/region.xn--p1ai/child.direct.example/127.0.0.1#5300\n")
        status, evidence = probe.policy_status()
        self.assertEqual(status, "WARN")
        for expected in ("raw_auto_included=1", "managed_wrong_forwarder=2", "managed_regional_dns=1",
                         "auto_excluded_ipset=2", "auto_excluded_dns=1", "managed_missing_dns=2"):
            self.assertIn(expected, evidence)

    def test_missing_manual_forwarding_without_auto(self):
        self.auto.unlink()
        self.managed.write_text("")
        self.source.write_text('{"rules":[{"domain_suffix":["manual.example"]}]}')
        status, evidence = probe.policy_status()
        self.assertEqual(status, "WARN")
        self.assertIn("managed_missing_dns=1", evidence)

    def test_conflicting_forwarder_in_other_include(self):
        with self.root.open("a") as out:
            out.write("server=/manual.example/127.0.0.1#5301\n")
        status, evidence = probe.policy_status()
        self.assertEqual(status, "WARN")
        self.assertIn("managed_wrong_forwarder=1", evidence)
        self.assertIn("managed_missing_dns=0", evidence)

    def test_stale_dns_rule_in_owned_file(self):
        with self.managed.open("a") as out:
            out.write("server=/retired.example/127.0.0.1#5300\n")
        status, evidence = probe.policy_status()
        self.assertEqual(status, "WARN")
        self.assertIn("managed_unexpected_dns=1", evidence)

    def test_include_skips_large_unrelated_blocklist(self):
        blocklist = self.root.parent / "blocklist.conf"
        blocklist.write_text("address=/blocked.example/\n" * 79580)
        with self.root.open("a") as out:
            out.write(f"conf-file={blocklist}\n")
        original_split = probe.re.split

        def guarded_split(pattern, line, **kwargs):
            self.assertFalse(line.startswith("address="))
            return original_split(pattern, line, **kwargs)

        with patch.object(probe.re, "split", side_effect=guarded_split):
            self.assertEqual(probe.policy_status()[0], "OK")

    def test_recent_update_defers_policy_drift(self):
        self.managed.write_text("")
        self.source.write_text('{"rules":[]}')
        with patch.object(probe.time, "time_ns", return_value=self.source.stat().st_mtime_ns + 1):
            self.assertEqual(probe.policy_status(), ("UNKNOWN", "policy_update_in_progress"))
            self.assertEqual(probe.catalog_status(), ("UNKNOWN", "policy_update_in_progress"))

    def test_policy_requires_active_singbox_reference(self):
        self.config.write_text('{"route":{"rules":[]}}')
        status, evidence = probe.policy_status()
        self.assertEqual(status, "WARN")
        self.assertIn("singbox_source_unreferenced=1", evidence)

    def test_auto_boundaries_exact_and_wildcard(self):
        names = ("shared.example", "ok.shared.example", "wild.example", "x.wild.example", "ok.x.wild.example")
        with self.auto.open("a") as out:
            for name in names:
                out.write(f"ipset=/{name}/STEALTH_DOMAINS\n")
        manual, auto, direct, boundaries, _ = probe.catalog_paths()
        _, _, selected, excluded = probe.catalog_domains(manual, auto, direct, boundaries)
        self.assertEqual(selected & set(names), {names[1], names[4]})
        self.assertEqual(excluded & set(names), {names[0], names[2], names[3]})

    def test_missing_boundaries_prevents_reconciliation(self):
        for empty in (True, False):
            with self.subTest(empty=empty):
                if empty:
                    self.boundaries.write_text("")
                else:
                    self.boundaries.unlink()
                self.assertEqual(probe.policy_status(), ("WARN", "auto_boundaries_missing=1"))
                self.assertEqual(probe.catalog_status(), ("UNKNOWN", "auto_boundaries_missing=1"))


class DnsmasqProcessTest(unittest.TestCase):
    def test_parent_selection_and_ambiguity(self):
        with tempfile.TemporaryDirectory() as work:
            proc = Path(work)
            for pid, parent in (("123", "1"), ("234", "123"), ("345", "1")):
                folder = proc / pid
                folder.mkdir()
                (folder / "stat").write_text(f"{pid} (dnsmasq) S {parent}" + " 0" * 17 + " 5678\n")
            self.assertEqual(probe.main_dnsmasq_process(proc, ["234", "123", "999"]),
                             (proc / "123", 5678))
            with self.assertRaises(ValueError):
                probe.main_dnsmasq_process(proc, ["123", "234", "345"])


class CanaryTest(unittest.TestCase):
    def test_wire_status_and_answer_section(self):
        query = b"\x05probe\x07example\0\0\x01\0\x01"
        target = b"\x04edge\x07example\0"
        def encode_record(owner, kind, value):
            return owner + struct.pack("!HHIH", kind, 1, 60, len(value)) + value

        first = encode_record(b"\xc0\x0c", 5, target)
        second = encode_record(target, 1, socket.inet_aton("9.9.9.9"))
        unrelated = encode_record(b"\x05other\x07example\0", 1, socket.inet_aton("192.0.2.2"))
        for flags, result in ((0x8183, "nxdomain"), (0x8182, "servfail"), (0x8185, "dns_error"), (0x8180, "no_a")):
            with self.subTest(result=result):
                header = struct.pack("!6H", 7, flags, 1, 0, 0, 0)
                self.assertEqual(probe.dns_answer(header + query, 7, b"probe.example"), (result, set()))
        header = struct.pack("!6H", 7, 0x8180, 1, 3, 0, 1)
        packet = header + query + first + second + unrelated + unrelated
        self.assertEqual(probe.dns_answer(packet, 7, b"probe.example"), ("answer", {"9.9.9.9"}))
        with self.assertRaises(ValueError):
            probe.dns_answer(packet, 8, b"probe.example")
        for address in ("0.0.0.0", "10.0.0.1", "127.0.0.1", "169.254.1.1", "192.0.2.1", "224.1.2.3"):
            with self.subTest(address=address):
                extra = encode_record(target, 1, socket.inet_aton(address))
                packet = header + query + first + second + extra
                self.assertEqual(probe.dns_answer(packet, 7, b"probe.example"), ("non_public_a", set()))

    def test_canary_success_uses_only_dnsmasq(self):
        with patch.object(probe, "dnscrypt_settings", return_value={"GHOSTROUTE_DNSCRYPT_PORT": "5300"}), \
                patch.object(probe, "lookup", return_value=("answer", {"192.0.2.1"})) as lookup, \
                patch.object(probe, "ipset_coverage", return_value="ok"):
            self.assertEqual(probe.canary_status()[0], "OK")
        self.assertEqual([call.args[0] for call in lookup.call_args_list], [53, 53])

    def test_timeout_and_partial_ipset_trigger_local_comparison(self):
        answers = [("timeout", set()), ("answer", {"192.0.2.3"}),
                   ("answer", {"192.0.2.1", "192.0.2.2"}), ("nxdomain", set())]
        with patch.object(probe, "dnscrypt_settings", return_value={"GHOSTROUTE_DNSCRYPT_PORT": "5300"}), \
                patch.object(probe, "lookup", side_effect=answers) as lookup, \
                patch.object(probe.subprocess, "run", side_effect=[
                    subprocess.CompletedProcess([], 0),
                    subprocess.CompletedProcess([], 0),
                    subprocess.CompletedProcess([], 1, stderr=b"is NOT in set"),
                ]) as ipset:
            self.assertEqual(probe.canary_status(), (
                "WARN", "canary_1=timeout dnscrypt_1=answer canary_2=ipset_partial dnscrypt_2=nxdomain"))
        self.assertEqual([call.args[0] for call in lookup.call_args_list], [53, 5300, 53, 5300])
        self.assertEqual([call.args[0][-1] for call in ipset.call_args_list[1:]], ["192.0.2.1", "192.0.2.2"])

    def test_local_socket_errors(self):
        for error, outcome in ((socket.timeout, "timeout"), (ConnectionRefusedError, "error")):
            with self.subTest(outcome=outcome), patch.object(probe.socket, "socket") as sock:
                sock.return_value.__enter__.return_value.recv.side_effect = error
                self.assertEqual(probe.lookup(53, "probe.example"), (outcome, set()))

    def test_non_public_answers_skip_kernel_checks(self):
        replies = [("non_public_a", set()), ("servfail", set())]
        with patch.object(probe, "dnscrypt_settings", return_value={"GHOSTROUTE_DNSCRYPT_PORT": "5300"}), \
                patch.object(probe, "lookup", side_effect=replies * 2), \
                patch.object(probe, "ipset_coverage") as coverage:
            status, details = probe.canary_status()
            self.assertEqual(status, "WARN")
            self.assertIn("canary_1=non_public_a dnscrypt_1=servfail", details)
            coverage.assert_not_called()


if __name__ == "__main__":
    unittest.main()
