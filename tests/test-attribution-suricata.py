#!/usr/bin/env python3
"""Synthetic EVE controls. Neither an installed sensor nor network access is needed."""
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

path = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/tools/attribution/suricata_eve.py"
spec = importlib.util.spec_from_file_location("eve", path)
eve = importlib.util.module_from_spec(spec)
spec.loader.exec_module(eve)


def time(second):
    return "2026-01-01T00:00:%02d.000000+0000" % second


def handshake(quic=False):
    base = dict(flow_id=94561, src_ip="192.0.2.1", dest_ip="198.51.100.1",
                src_port=56000, dest_port=443, proto="UDP" if quic else "TCP")
    flow = dict(base, event_type="flow", timestamp=time(45),
                flow=dict(start=time(12), end=time(43), bytes_toclient=500, bytes_toserver=200))
    hello = dict(base, timestamp=time(13), event_type="quic" if quic else "tls")
    if quic:
        hello["quic"] = dict(sni="test.example.invalid", extensions=[{"type": 0}, {"type": 57}])
    else:
        hello["tls"] = dict(sni="Test.Example.invalid.", ja3={"string": "771,4865,0-13-43,29,0"})
    return flow, hello


def reply(name="test.example.invalid", at=8, ttl=20, target="198.51.100.1"):
    question = dict(rrname=name, rrtype="AAAA" if ":" in target else "A")
    return dict(flow_id=199, proto="UDP", src_ip="192.0.2.53", dest_ip="192.0.2.1",
                src_port=53, dest_port=52000, timestamp=time(at), event_type="dns",
                dns=dict(version=3, id=1, type="answer", qr=True, rcode="NOERROR", queries=[question],
                         answers=[dict(question, ttl=ttl, rdata=target)]))


def candidates(*items):
    return list(eve.read_hosts(map(json.dumps, items)))


class EveTest(unittest.TestCase):
    def test_out_of_order_records_and_replays_emit_one_minimal_candidate(self):
        for quic in (False, True):
            flow, hello = handshake(quic)
            hello["payload"] = "excluded"
            self.assertEqual(candidates(hello, flow, flow, hello), [
                dict(client=flow["src_ip"], address=flow["dest_ip"], sport=56000, dport=443,
                     transport=flow["proto"].lower(), start=1767225612.0, name="test.example.invalid",
                     id="94561")])

    def test_wrong_direction_tuple_and_id_reuse(self):
        flow, hello = handshake()
        for change in (dict(src_ip=flow["dest_ip"], dest_ip=flow["src_ip"], src_port=443, dest_port=56000),
                       dict(src_port=32), dict(proto="UDP"), dict(flow_id=123), dict(flow_id=True)):
            self.assertEqual(candidates(flow, dict(hello, **change)), [])
        self.assertEqual(candidates(flow, hello, dict(flow, dest_port=555)), [])
        self.assertEqual(candidates(flow, hello, dict(flow, flow=dict(start=time(10), end=time(15)))), [])
        self.assertEqual(candidates(flow, hello, dict(hello, tls=dict(hello["tls"], sni="other.invalid"))), [])

    def test_missing_flow_or_invalid_clocks(self):
        flow, hello = handshake()
        with self.assertRaisesRegex(ValueError, "Missing EVE flow"):
            candidates(hello)
        self.assertEqual(candidates(dict(flow, flow_id=123), hello), [])
        for stamp in (time(11), time(16), time(13)[:-5], None, False):
            self.assertEqual(candidates(flow, dict(hello, timestamp=stamp)), [])
        flow["flow"]["end"] = time(12)
        self.assertEqual(candidates(flow, hello), [])

    def test_outer_or_unverified_names_have_no_credit(self):
        flow, hello = handshake()
        for ja3 in (None, {}, {"string": "771,1,65037-0,29,0"}, {"string": "771,1,43,29,0"},
                    {"string": "771,1,0-0,29,0"}):
            self.assertEqual(candidates(flow, dict(hello, tls=dict(hello["tls"], ja3=ja3))), [])
        for name in ("", "a..b", "192.0.2.1", "localhost", "*.example.invalid", "host/abc.invalid",
                     "printer.local", "media.home.arpa", 42):
            self.assertEqual(candidates(flow, dict(hello, tls=dict(hello["tls"], sni=name))), [])
        flow, hello = handshake(True)
        hello["quic"]["extensions"].append({"type": 0xfe0d})
        self.assertEqual(candidates(flow, hello), [])

    def test_multicast_and_local_dns_are_not_host_candidates(self):
        flow, hello = handshake(True)
        for change in (dict(dest_ip="224.0.0.1"), dict(dest_port=53), dict(src_ip="127.0.0.1")):
            self.assertEqual(candidates(dict(flow, flow_id=123), dict(flow, **change), dict(hello, **change)), [])

    def test_dns_agreement_only_on_same_subject_with_live_ttl(self):
        flow, hello = handshake()
        self.assertEqual(candidates(flow, reply()), [])
        for rows, expected in (([reply()], "dns_match"), ([reply(ttl=4)], "dns_unavailable"),
                               ([reply(), reply(at=10, ttl=0)], "dns_unavailable"),
                               ([reply(at=15)], "dns_unavailable"),
                               ([dict(reply(), dest_ip="192.0.2.3")], "dns_unavailable"),
                               ([reply("cdn.example.invalid")], "dns_disagree"),
                               ([reply(), reply("cdn.example.invalid")], "dns_ambiguous")):
            hosts, stats = eve._read(map(json.dumps, [flow, hello, *rows]))
            self.assertEqual(stats.get(expected), 1)
            self.assertEqual(hosts, candidates(flow, hello))

    def test_ipv6_canonical_address(self):
        flow, hello = handshake(True)
        for row in (flow, hello):
            row.update(src_ip="2001:db8:0::1", dest_ip="2001:db8::2")
        dns = dict(reply(target="2001:db8:0::2"), src_ip="2001:db8::53", dest_ip="2001:db8::1")
        hosts, stats = eve._read(map(json.dumps, [dns, flow, hello]))
        self.assertEqual(hosts[0]["client"], "2001:db8::1")
        self.assertEqual(stats["dns_match"], 1)

    def test_long_dns_chain_or_truncation_cannot_create_agreement(self):
        answer = reply()
        answer["dns"]["tc"] = True
        hosts, stats = eve._read(map(json.dumps, [answer, *handshake()]))
        self.assertEqual(stats["dns_unavailable"], 1)
        with patch.object(eve, "MAX_ANSWERS", 1):
            output, stats = eve._read(map(json.dumps, [reply(), reply(), *handshake()]))
        self.assertEqual(stats["dns_overflow"], 1)
        self.assertEqual(output, hosts)

    def test_bounded_input_is_atomic(self):
        for budget in ("MAX_RECORDS", "MAX_LINE", "MAX_INPUT"):
            with patch.object(eve, budget, 1), self.assertRaises(ValueError):
                candidates(*handshake())
        with self.assertRaises(ValueError):
            next(eve.read_hosts([*map(json.dumps, handshake()), "{"]))

    def test_cli_prints_only_aggregates(self):
        data = "\n".join(map(json.dumps, [reply(), *handshake()]))
        run = subprocess.run([sys.executable, "-B", path], input=data, capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(run.stdout), dict(flows=1, candidates=1, rejected_ids=0, tls=1, dns_match=1))
        self.assertEqual(run.stderr, "")


if __name__ == "__main__":
    unittest.main()
