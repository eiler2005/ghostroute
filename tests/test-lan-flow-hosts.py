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


if __name__ == "__main__":
    unittest.main()
