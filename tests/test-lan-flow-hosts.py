#!/usr/bin/env python3
"""Offline checks for attribution-only metadata. No traffic or network needed."""
import ctypes
import importlib.util
import ipaddress
from pathlib import Path
import socket
import struct
import unittest
from datetime import datetime
from unittest.mock import patch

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


def segment(data, seq, ack=777, sport=23456):
    head = bytearray(packet()[:40])
    struct.pack_into("!H", head, 2, 40 + len(data))
    struct.pack_into("!H", head, 20, sport)
    struct.pack_into("!II", head, 24, seq & 0xffffffff, ack)
    head[33] = 0x10
    return bytes(head) + data


class Filter:
    """Run the actual socket filter on synthetic frames without a socket."""
    def setsockopt(self, level, option, argument):
        assert (level, option) == (socket.SOL_SOCKET, 26)
        size, pointer = struct.unpack("@HP", argument)
        self.program = list(struct.iter_unpack("=HBBI", ctypes.string_at(pointer, size * 8)))

    def run(self, data):
        pc = acc = x = 0
        while pc < len(self.program):
            op, yes, no, arg = self.program[pc]
            pc += 1
            if op in (0x20, 0x28, 0x30, 0x48, 0x50):
                length = {0x20: 4, 0x28: 2, 0x30: 1, 0x48: 2, 0x50: 1}[op]
                offset = arg + (x if op in (0x48, 0x50) else 0)
                if offset + length > len(data):
                    return 0
                acc = int.from_bytes(data[offset:offset+length], "big")
            elif op in (0x15, 0x35, 0x45):
                match = {0x15: acc == arg, 0x35: acc >= arg, 0x45: acc & arg}[op]
                pc += yes if match else no
            elif op == 0x54:
                acc &= arg
            elif op == 0x74:
                acc >>= arg
            elif op == 4:
                acc += arg
            elif op == 7:
                x = acc
            elif op in (6, 0x16):
                return arg if op == 6 else acc
            else:
                raise AssertionError(op)
        raise AssertionError("unterminated filter")


def tproxy_lines(key=100, udp=True, sport=23456, port=8443, name="cdn.example.invalid"):
    prefix = f"+0000 2026-03-16 08:30:25 INFO [{key} 1ms] "
    packet_type = "packet " if udp else ""
    ingress = prefix + "inbound/tproxy[channel-a-selected-lan-full-vps-in]: inbound " + packet_type
    return [ingress + f"connection from {client}:{sport}",
            ingress + f"connection to {remote}:{port}",
            prefix + f"outbound/vless[reality-out]: outbound {packet_type}connection to {name}:{port}"]


class HostTests(unittest.TestCase):
    def test_fragmented_clienthello_and_records(self):
        body = packet()[45:]
        def records(first):
            return b"".join(b"\x16\x03\x03" + vector(part)
                            for part in (body[:first], body[first:-10], body[-10:]))
        for data in (packet()[40:], records(2), records(10)):
            self.assertEqual(hosts.host_event(segment(data, 0), {client}, stamp)[-1],
                             "cdn.example.invalid")
            for cut in range(6, len(data)):
                tcp = hosts.TcpHellos()
                seq = 0xfffffff0
                self.assertIsNone(hosts.host_event(segment(data[:cut], seq), {client}, stamp, tcp=tcp))
                event = hosts.host_event(segment(data[cut:], seq + cut), {client}, stamp + 1, tcp=tcp)
                self.assertEqual(event, (stamp, client, remote, 443, "tcp", 23456, "cdn.example.invalid"))
                self.assertFalse(tcp.pending)

    def test_tcp_conflicts_limits_and_expiry(self):
        data = packet()[40:]
        def read(payload, start=0, **kw):
            return hosts.host_event(segment(payload, start, **kw), {client}, stamp, tcp=tcp)
        for extra in [b"\xfe\x0d\0\0", b"\0\0" + vector(vector(b"\0" + vector(b"b.invalid")))]:
            tcp = hosts.TcpHellos()
            raw = packet(extra=extra)[40:]
            self.assertIsNone(read(raw[:-4]))
            self.assertIsNone(read(raw[-4:], len(raw)-4))
            self.assertFalse(tcp.pending)
        for start, ack in [(39, 777), (41, 777), (40, 778)]:
            tcp = hosts.TcpHellos()
            self.assertIsNone(read(data[:40]))
            self.assertIsNone(read(data[40:], start, ack=ack))
            self.assertIsNone(read(data[40:], 40))
        tcp = hosts.TcpHellos()
        self.assertIsNone(read(data[:40]))
        self.assertIsNone(read(data[:39] + b"\xff"))
        self.assertIsNone(read(data[40:], 40))
        with patch.object(hosts.time, "monotonic", return_value=0) as clock:
            tcp = hosts.TcpHellos()
            for port in range(23456, 23476):
                read(data[:40], sport=port)
            self.assertLessEqual(len(tcp.pending), 8)
            clock.return_value = 4
            self.assertIsNone(read(data[40:], 40))
            self.assertFalse(tcp.pending)
        tcp = hosts.TcpHellos()
        self.assertIsNone(read(data[:6]))
        for i in range(6, 16):
            self.assertIsNone(read(data[i:i+1], i))
        self.assertIsNone(read(data[16:], 16))
        self.assertFalse(tcp.pending)

    def test_only_bounded_contiguous_handshake_records_can_name_a_stream(self):
        body = packet()[45:]
        first = b"\x16\x03\x01" + vector(body[:24])
        last = b"\x16\x03\x03" + vector(body[24:])
        for bad in (first + b"\x17" + last[1:], first + b"\x16\x03\x04" + last[3:],
                    first + b"\x16\x03\x03\0\0" + last,
                    first + b"\x16\x03\x03" + vector(body[24:] + b"x"),
                    b"\x16\x03\x01\x40\x01\x01\0\x40\0",
                    b"".join(b"\x16\x03\x03" + vector(body[i:i+8]) for i in range(0, len(body), 8))):
            self.assertIsNone(hosts.host_event(segment(bad, 0), {client}, stamp))
        tcp = hosts.TcpHellos()
        tcp.budget = 1
        prefix = segment(first, 200)
        tail = segment(last, 200 + len(first))
        for _ in range(2):
            self.assertIsNone(hosts.host_event(prefix, {client}, stamp, tcp=tcp))
        self.assertEqual(hosts.host_event(tail, {client}, stamp, tcp=tcp)[-1], "cdn.example.invalid")
        self.assertIsNone(hosts.host_event(prefix, {client}, stamp, tcp=tcp))
        self.assertFalse(tcp.pending)
        self.assertEqual(hosts.host_event(packet(), {client}, stamp, tcp=tcp)[-1], "cdn.example.invalid")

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

    def test_filter_admits_only_the_next_tcp_segment_and_bounds_its_length(self):
        tcp, filt = hosts.TcpHellos(), Filter()
        data = packet()[40:]
        first = segment(data[:40], 500)
        tail = segment(data[40:], 540)
        udp = first[:9] + b"\x11" + first[10:24] + struct.pack("!HHBI", 1208, 0, 0xc3, 1)
        hosts.hello_filter(filt)
        self.assertEqual(filt.run(tail), 0)
        for port in range(23456, 23464):
            hosts.host_event(segment(data[:40], 500, sport=port), {client}, stamp, tcp=tcp)
        for enabled in (False, True):
            hosts.hello_filter(filt, enabled, tcp.pending)
            self.assertEqual(filt.run(udp), 4124 if enabled else 0)
            self.assertEqual(filt.run(first), 16469)
            self.assertEqual(filt.run(tail + bytes(300)), len(tail))
            self.assertEqual(filt.run(segment(data[40:], 540, sport=23463)), len(tail))
            for pos in (0, 6, 9, 12, 16, 20, 22, 24, 28):
                wrong = bytearray(tail)
                wrong[pos] ^= 0x20
                self.assertEqual(filt.run(wrong), 0)
        self.assertEqual(hosts.host_event(tail, {client}, stamp, tcp=tcp)[-1], "cdn.example.invalid")
        hosts.hello_filter(filt, True, tcp.pending)
        self.assertEqual(filt.run(tail), 0)

    def test_filter_clipped_tail_can_complete_only_its_exact_pending_hello(self):
        data = packet()[40:]
        first = segment(data[:40], 500)
        # A following TLS record is present on the wire but deliberately
        # absent from the capture returned by the handshake socket filter.
        tail = segment(data[40:] + b"\x17\x03\x03\x00\x02xx", 540)
        for change in (None, "short", "seq", "ack", "port", "missing"):
            tcp, filt = hosts.TcpHellos(), Filter()
            hosts.host_event(first, {client}, stamp, tcp=tcp)
            hosts.hello_filter(filt, False, tcp.pending)
            clipped = bytearray(tail[:filt.run(tail)])
            self.assertLess(len(clipped), len(tail))
            if change == "missing":
                tcp = hosts.TcpHellos()
            elif change == "short":
                clipped.pop()
            elif change:
                clipped[{"seq": 24, "ack": 28, "port": 20}[change]] ^= 1
            result = hosts.host_event(bytes(clipped), {client}, stamp + 1, tcp=tcp)
            self.assertEqual(result, None if change else hosts.host_event(packet(), {client}, stamp))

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

    def test_proxy_destination_and_outbound_must_belong_to_the_observed_start(self):
        for udp in (False, True):
            for index in (1, 2):
                for second in ("24", "29", "45"):
                    lines = tproxy_lines(udp=udp)
                    lines[index] = lines[index].replace("08:30:25", "08:30:" + second)
                    self.assertFalse(list(hosts.proxy_events(lines, {client}, stamp + 10)))

    def test_proxy_tls_name_only_applies_to_the_tcp_tuple(self):
        sniff = "+0000 2026-03-16 08:30:25 INFO [100 1ms] router: sniffed protocol: tls, domain: cdn.example.invalid"
        def events(udp):
            return list(hosts.proxy_events(tproxy_lines(udp=udp)[:2] + [sniff], {client}, stamp))
        self.assertEqual(events(False), [(stamp, client, remote, 8443, "tcp", 23456, "cdn.example.invalid")])
        self.assertFalse(events(True))

    def test_proxy_sniff_requires_real_log_format_protocol_and_consistent_name(self):
        prefix = "+0000 2026-03-16 08:30:25 DEBUG [100 2ms] router: sniffed "
        for udp, proto in [(False, "protocol: http"), (True, "packet protocol: quic")]:
            src, dst, out = tproxy_lines(udp=udp)
            sniff = prefix + proto + ", domain: cdn.example.invalid"
            def events(*messages):
                return list(hosts.proxy_events([src, dst, *messages], {client}, stamp + 10))
            self.assertEqual(events(sniff), events(out))
            self.assertEqual(events(sniff + ", client: chromium", out), events(out))
            self.assertFalse(events(sniff, out.replace("cdn.", "different.")))
            for bad in [sniff.replace("router:", "unknown:"), sniff + " bad.invalid",
                        sniff.replace("08:30:25", "08:30:34"), sniff + ":8443",
                        sniff.replace("packet protocol: quic", "protocol: quic") if udp else
                        sniff.replace("protocol: http", "packet protocol: http"),
                        sniff.replace("quic", "tls") if udp else sniff.replace("http", "quic")]:
                self.assertFalse(events(bad))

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
