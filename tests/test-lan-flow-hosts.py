#!/usr/bin/env python3
"""Offline checks for attribution-only metadata. No traffic or network needed."""
import importlib.util
import ipaddress
from pathlib import Path
import socket
import struct
import unittest
from datetime import datetime

path = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/router/lan-flow-hosts.py"
spec = importlib.util.spec_from_file_location("hosts", path)
hosts = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hosts)

client = "192.0.2.15"
# Synthesize an address with the public-address property, without a network lookup.
remote = str(ipaddress.IPv4Address(0x08080808))
stamp = int(datetime.fromisoformat("2026-03-16T08:30:25+00:00").timestamp())


def vector(body, size=2):
    return len(body).to_bytes(size, "big") + body


def packet(name=b"cdn.example.invalid", extra=b""):
    sni = b"\0\0" + vector(vector(b"\0" + vector(name)))
    body = b"\3\3" + bytes(33) + vector(b"\0\x2f") + vector(b"\0", 1) + vector(sni + extra)
    hello = b"\x16\3\1" + vector(b"\1" + vector(body, 3))
    ip = b"\x45\0" + struct.pack("!H", 40 + len(hello)) + bytes(5) + b"\6\0\0"
    ip += socket.inet_aton(client) + socket.inet_aton(remote)
    return ip + struct.pack("!HH", 23456, 443) + bytes(8) + b"\x50" + bytes(7) + hello


def tproxy_lines(key=100, udp=True, sport=23456, port=8443, name="cdn.example.invalid"):
    prefix = f"+0000 2026-03-16 08:30:25 INFO [{key} 1ms] "
    packet_type = "packet " if udp else ""
    ingress = prefix + "inbound/tproxy[channel-a-selected-lan-full-vps-in]: inbound " + packet_type
    return [ingress + f"connection from {client}:{sport}",
            ingress + f"connection to {remote}:{port}",
            prefix + f"outbound/vless[reality-out]: outbound {packet_type}connection to {name}:{port}"]


class HostTests(unittest.TestCase):
    def test_only_a_complete_unambiguous_name_survives(self):
        actual = hosts.host_event(packet(), {client}, stamp)
        self.assertEqual(actual, (stamp, client, remote, 443, "tcp", 23456, "cdn.example.invalid"))
        self.assertIsNone(hosts.host_event(packet(), set(), stamp))
        for bad in [packet(b"bad|line.invalid"), packet(b"192.0.2.3"), packet(extra=b"\xfe\x0d\0\0"),
                    packet(b"bad\xff.invalid"), packet(extra=b"\0\0\0\1x"), packet()[:-1]]:
            self.assertIsNone(hosts.host_event(bad, {client}, stamp))
        for end in range(len(packet())):
            self.assertIsNone(hosts.host_event(packet()[:end], {client}, stamp))

    def test_large_key_share_after_complete_name(self):
        share = b"\0\x33" + vector(vector(bytes(1200)))
        final = b"\0\x15" + vector(bytes(25))
        hello = packet(extra=share)
        def segment(frame):
            part = frame[:-300]
            return part[:2] + struct.pack("!H", len(part)) + part[4:]
        self.assertEqual(hosts.host_event(segment(hello), {client}, stamp)[-1], "cdn.example.invalid")
        for extra in [share + final, share + final + final, b"\xfe\x0d\0\0" + share,
                      share[:4] + b"\0\0" + share[6:], b"\0\x34" + share[2:]]:
            self.assertIsNone(hosts.host_event(segment(packet(extra=extra)), {client}, stamp))

    def test_filter_attaches_before_binding(self):
        class Fake:
            def setsockopt(self, level, option, argument):
                self.args = (level, option, argument)
        fake = Fake()
        hosts.hello_filter(fake)
        self.assertEqual(fake.args[:2], (socket.SOL_SOCKET, 26))
        self.assertEqual(struct.unpack_from("H", fake.args[-1])[0], 31)

    def test_proxy_events_never_cross_clients_restarts_or_destinations(self):
        prefix = "+0000 2026-03-16 08:30:25 INFO [100 1ms] "
        lines = [prefix + f"inbound/redirect[redirect-in]: inbound connection from {client}:23456",
                 prefix + f"inbound/redirect[redirect-in]: inbound connection to {remote}:443",
                 prefix + "outbound/direct[direct-out]: outbound connection to cdn.example.invalid:443"]
        def events(data=lines, now=stamp):
            return list(hosts.proxy_events(data, {client}, now))
        self.assertEqual(events(), [hosts.host_event(packet(), {client}, stamp)])
        self.assertFalse(events(lines[1:]))
        self.assertFalse(events(now=stamp+331))
        self.assertFalse(events(lines[:2] + ["sing-box started"] + lines[2:]))
        self.assertFalse(events([lines[0].replace("redirect", "other")] + lines[1:]))
        self.assertFalse(events(lines[:2] + [lines[2].replace("443", "80")]))

    def test_selected_tproxy_preserves_parallel_tcp_and_udp_tuples(self):
        udp = tproxy_lines()
        tcp = tproxy_lines(101, udp=False, sport=23457, name="other.example.invalid")
        lines = [entry for pair in zip(udp, tcp) for entry in pair]
        self.assertCountEqual(hosts.proxy_events(lines, {client}, stamp), [
            (stamp, client, remote, 8443, "udp", 23456, "cdn.example.invalid"),
            (stamp, client, remote, 8443, "tcp", 23457, "other.example.invalid")])
        restarted = udp[:2] + ["sing-box started"] + tproxy_lines(100, udp=False, sport=23457, name="other.example.invalid")
        self.assertEqual(list(hosts.proxy_events(restarted, {client}, stamp)),
                         [(stamp, client, remote, 8443, "tcp", 23457, "other.example.invalid")])

    def test_proxy_tls_name_only_applies_to_the_tcp_tuple(self):
        sniff = "+0000 2026-03-16 08:30:25 INFO [100 1ms] router: sniffed protocol: tls, domain: cdn.example.invalid"
        def events(udp):
            return list(hosts.proxy_events(tproxy_lines(udp=udp)[:2] + [sniff], {client}, stamp))
        self.assertEqual(events(False), [(stamp, client, remote, 8443, "tcp", 23456, "cdn.example.invalid")])
        self.assertFalse(events(True))

    def test_proxy_events_reject_mixed_or_reused_tuples(self):
        src, dst, out = tproxy_lines()
        other_src, other_dst, other_out = tproxy_lines(101, sport=23457, port=9443)
        tcp_src, tcp_dst, tcp_out = tproxy_lines(udp=False)
        tag = "tproxy[channel-a-selected-lan-full-vps-in]"
        for lines in [
                [src, tcp_dst, out], [tcp_src, dst, out], [src, dst, tcp_out], [tcp_src, tcp_dst, out],
                [src, dst, out.replace(":8443", ":9443")],
                [src, dst.replace(tag, "redirect[redirect-in]"), out],
                [tcp_src, tcp_dst.replace(tag, "redirect[redirect-in]"), tcp_out],
                [line.replace(tag, "redirect[redirect-in]") for line in (src, dst, out)],
                [line.replace(tag, "tproxy[unrelated]") for line in (src, dst, out)],
                [src, "sing-box started", dst, out], [src, dst, "sing-box started", out],
                [src, other_dst, out], [other_src, dst, out], [src, dst, other_out],
                [src.replace(client, "192.0.2.16"), dst, out],
                [src, dst.replace(remote, "192.0.2.17"), out],
                [src, src.replace(":23456", ":23457"), dst, out],
                [src, dst, dst.replace(":8443", ":9443"), out],
                [src, dst, out, dst.replace(":8443", ":9443")],
                [src, dst, out, out.replace(":8443", ":9443")],
                tproxy_lines(port=53), tproxy_lines(udp=False, port=53),
                tproxy_lines(sport=0), tproxy_lines(port=65536)]:
            with self.subTest(lines=lines):
                self.assertFalse(list(hosts.proxy_events(lines, {client}, stamp)))


if __name__ == "__main__":
    unittest.main()
