#!/usr/bin/env python3
"""Offline checks for attribution-only metadata. No traffic or network needed."""
import ctypes
import importlib.util
import ipaddress
import json
from pathlib import Path
import socket
import struct
import tempfile
import unittest
from contextlib import ExitStack
from datetime import datetime
from unittest.mock import MagicMock, patch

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


class HostStatusTests(unittest.TestCase):
    def slot(self, frames, *, lab=True, drops=0, pressure=False, limit=6000, interrupt=False):
        # Exercise main and the actual socket loop without root or a network.
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            root = Path(folder)
            (root / "leases").write_text(f"0 synthetic {client} fixture *\n")
            lines = tproxy_lines(udp=False, port=443) + tproxy_lines(key=101)
            (root / "log").write_text("\n".join(lines))
            def local_open(path, *args, **kwargs):
                if interrupt and path == root / "log":
                    raise SystemExit(3)
                if path == "/var/lib/misc/dnsmasq.leases":
                    path = root / "leases"
                return open(path, *args, **kwargs)

            clock = stack.enter_context(patch.object(hosts.time, "monotonic", return_value=0))
            def receive(_):
                frame = frames.pop()
                if not frames:
                    clock.return_value = 301
                    hosts.flush = pressure
                return frame

            sock = MagicMock()
            sock.recv.side_effect = receive
            sock.getsockopt.side_effect = lambda *args: (struct.pack("=II", len(frames), drops)
                                                         if len(args) == 3 else 1048576)
            stack.enter_context(patch.object(hosts.socket, "AF_PACKET", 17, create=True))
            stack.enter_context(patch.object(hosts.socket, "socket")).return_value.__enter__.return_value = sock
            stack.enter_context(patch("runpy.run_path", side_effect=ImportError))
            stack.enter_context(patch.object(hosts.time, "time", return_value=stamp))
            stack.enter_context(patch.object(hosts.signal, "signal"))
            stack.enter_context(patch.object(hosts.os, "nice"))
            stack.enter_context(patch.object(hosts.os, "umask"))
            stack.enter_context(patch.object(hosts.os, "lstat", return_value=MagicMock(st_uid=0, st_mode=0o40700)))
            stack.enter_context(patch.dict(hosts.os.environ, GHOSTROUTE_EVIDENCE_DEADLINE=str(stamp + 290)))
            stack.enter_context(patch.multiple(hosts, STATE=folder, LOG=root / "log", LAB=lab, LIMIT=limit,
                                               flush=False, open=local_open, json=json, create=True))
            if interrupt:
                with self.assertRaises(SystemExit):
                    hosts.main()
            else:
                hosts.main()
            status = root / "lan-flow-hosts.status"
            if not lab:
                self.assertFalse(status.exists())
                return
            self.assertEqual(status.stat().st_mode & 0o777, 0o600)
            self.assertFalse((root / "lan-flow-hosts.status.tmp").exists())
            text = status.read_text()
            for private in (client, remote, "example.invalid", "23456", "8443", "fixture"):
                self.assertNotIn(private, text)
            counts = json.loads(text)
            self.assertEqual(counts["published"], len((root / "lan-flow-hosts.tsv").read_text().splitlines()))
            return counts

    def test_only_lab_counts_wire_and_proxy_without_duplicates(self):
        self.slot([packet()], lab=False)
        stats = self.slot([packet()])
        self.assertEqual((stats["packets"], stats["wire_hosts"], stats["proxy_candidates"],
                          stats["proxy_added"], stats["published"]), (1, 1, 2, 1, 2))
        self.assertEqual((stats["wire_reason"], stats["proxy_reason"]), ("ok", "ok"))

    def test_short_trial_skips_log_read(self):
        with patch.dict(hosts.os.environ, GHOSTROUTE_LAB_TRIAL="1"):
            stats = self.slot([packet()])
        self.assertEqual((stats["proxy_reason"], stats["published"], stats["proxy_added"],
                          stats["receive_queue_bytes"]), ("trial", 1, 0, 1048576))

    def test_receive_queue_requests_are_bounded_and_optional(self):
        sock = MagicMock()
        sock.getsockopt.side_effect = [2097152, 524288, 786432, OSError()]
        self.assertEqual(hosts.receive_queue(sock), 2097152)
        sock.setsockopt.assert_not_called()
        self.assertEqual(hosts.receive_queue(sock), 786432)
        sock.setsockopt.assert_called_once_with(socket.SOL_SOCKET, socket.SO_RCVBUF, 524288)
        self.assertIsNone(hosts.receive_queue(sock))

    def test_interrupted_proxy_cannot_erase_checked_wire_batch_or_revive_drops(self):
        for drops, expected in ((0, 1), (2, 0)):
            stats = self.slot([packet()], drops=drops, interrupt=True)
            self.assertEqual(stats["proxy_reason"], "not_completed")
            self.assertEqual(stats["published"], expected)
            self.assertEqual(stats["wire_discarded"], 1 - expected)

    def test_drops_pressure_and_event_limit_are_distinct(self):
        stats = self.slot([packet()], drops=2)
        self.assertEqual((stats["wire_reason"], stats["kernel_drops"], stats["wire_discarded"],
                          stats["wire_hosts"], stats["proxy_added"]), ("kernel_drops", 2, 1, 0, 2))
        stats = self.slot([packet()], pressure=True)
        self.assertEqual((stats["wire_reason"], stats["proxy_reason"], stats["published"]),
                         ("pressure", "pressure", 1))
        stats = self.slot([packet()], limit=2)
        self.assertTrue(stats["event_limit"])
        self.assertEqual(stats["published"], 0)
        stats = self.slot([b""] * 12000 + [packet()])
        self.assertEqual((stats["wire_reason"], stats["packets"], stats["wire_discarded"],
                          stats["wire_hosts"], stats["kernel_drops"]), ("packet_limit", 12001, 1, 0, None))

    def test_pending_tls_counters(self):
        data = packet()[40:]
        stats = hosts.slot_stats(stamp)
        tcp = hosts.TcpHellos(stats)
        with patch.object(hosts.time, "monotonic", return_value=0) as clock:
            for port in (23456, 23457):
                hosts.host_event(segment(data[:40], 0, sport=port), {client}, stamp, tcp=tcp)
            hosts.host_event(segment(data[40:], 40), {client}, stamp, tcp=tcp)
            clock.return_value = 4
            tcp.budget = 0
            hosts.host_event(segment(data[:40], 0), {client}, stamp, tcp=tcp)
        self.assertEqual((stats["tls_pending_started"], stats["tls_pending_completed"],
                          stats["tls_pending_expired"], stats["tls_pending_limited"]), (2, 1, 1, 1))
        self.assertEqual((stats["tls_pending_tails"], stats["tls_pending_no_name"]), (1, 0))
        hidden = packet(extra=b"\xfe\x0d\x00\x00")[40:]
        tcp = hosts.TcpHellos(stats)
        for start, data in [(0, hidden[:40]), (40, hidden[40:])]:
            self.assertIsNone(hosts.host_event(segment(data, start), {client}, stamp, tcp=tcp))
        self.assertEqual((stats["tls_pending_tails"], stats["tls_pending_no_name"]), (2, 1))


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

    def test_only_final_opaque_key_bytes_may_be_missing(self):
        x25519 = b"\0\x1d" + vector(bytes(32))
        p256 = b"\0\x17" + vector(b"\4" + bytes(64))
        def share(entries):
            return b"\0\x33" + vector(vector(entries))
        for entries in (x25519, p256 + x25519):
            prefix = packet(extra=share(entries))[40:-18]
            self.assertEqual(hosts.tcp_hello(prefix), ("cdn.example.invalid", 0))
        for bad in (x25519[:2] + b"\0\x1f" + bytes(32),
                    x25519[:2] + b"\0\x21" + bytes(32),
                    p256 + p256, x25519 + b"\0\0", b"\0\x17\0\0" + x25519):
            self.assertIsNone(hosts.tcp_hello(packet(extra=share(bad))[40:-18])[0])
        # A further entry exists, or its key length is incomplete.
        for cut in (33, 40):
            self.assertIsNone(hosts.tcp_hello(packet(extra=share(p256 + x25519))[40:-cut])[0])

    def test_terminal_key_share_spans_handshake_records(self):
        share = b"\0\x33" + vector(vector(b"\x11\xec" + vector(bytes(1216))))
        def first(extra):
            return b"\x16\x03\x03" + vector(packet(extra=extra)[45:-300])
        prefix = first(share)
        self.assertEqual(hosts.tcp_hello(prefix), ("cdn.example.invalid", 0))
        for invalid in (prefix + b"\x17\x03\x03\0\1x", prefix + b"\x16\x03",
                        first(share + b"\xfe\x0d\0\0"), first(b"\xfe\x0d\0\0" + share),
                        first(share[:8] + b"\0\x01" + share[10:])):
            self.assertIsNone(hosts.tcp_hello(invalid)[0])

    def test_partial_final_psk_requires_all_identity_and_binder_lengths(self):
        identity = vector(bytes(32)) + bytes(4)
        binder = vector(bytes(32), 1)
        final = vector(bytes(48), 1)
        def psk(ids, binders):
            return b"\0\x29" + vector(vector(ids) + vector(binders))
        single = psk(identity, binder)
        pair = psk(identity * 2, binder + final)
        for extra in (single, pair):
            tcp = hosts.TcpHellos()
            prefix = segment(packet(extra=extra)[40:-12], 100)
            self.assertEqual(hosts.host_event(prefix, {client}, stamp, tcp=tcp)[-1], "cdn.example.invalid")
            self.assertFalse(tcp.pending)
            self.assertFalse(tcp.changed)
        for malformed in (psk(bytes(6), binder), psk(identity + b"x", binder),
                          psk(identity * 2, binder), psk(identity, binder * 2),
                          psk(identity, vector(bytes(31), 1)), psk(identity, binder[:-1]),
                          single[:-35] + b"\0\0" + single[-33:]):
            self.assertIsNone(hosts.tcp_hello(packet(extra=malformed)[40:-12])[0])
        for cut in (49, 50, 82, 92):
            self.assertIsNone(hosts.tcp_hello(packet(extra=pair)[40:-cut])[0])

    def test_partial_tail_rejects_duplicate_or_unseen_extensions(self):
        share = b"\0\x33" + vector(vector(b"\0\x1d" + vector(bytes(32))))
        psk = b"\0\x29" + vector(vector(vector(bytes(32)) + bytes(4)) + vector(vector(bytes(32), 1)))
        for tail in (share, psk):
            for other in (tail, b"\xfe\x0d\0\0", b"\0\0" + vector(vector(b"\0" + vector(b"b.invalid")))):
                for extra in (tail + other, other + tail):
                    self.assertIsNone(hosts.tcp_hello(packet(extra=extra)[40:-12])[0])

    def test_mail_tls_opt_in_admits_tcp_993_only_and_keeps_443(self):
        data = packet()[40:]
        def seg(payload, seq, port=993, sport=23456):
            frame = bytearray(segment(payload, seq, sport=sport))
            struct.pack_into("!H", frame, 22, port)
            return bytes(frame)
        first, tail = seg(data[:40], 500), seg(data[40:], 540)
        udp = first[:9] + b"\x11" + first[10:24] + struct.pack("!HHBI", 1208, 0, 0xc3, 1)
        filt, tcp = Filter(), hosts.TcpHellos()
        hosts.hello_filter(filt, True, tcp.pending)
        self.assertEqual(filt.run(first), 0)
        self.assertIsNone(hosts.host_event(first, {client}, stamp, tcp=tcp))
        self.assertFalse(tcp.pending)
        hosts.hello_filter(filt, False, tcp.pending, mail_tls=True)
        with self.assertRaises(ValueError):
            hosts.hello_filter(filt, True, mail_tls=True)
        self.assertEqual(filt.run(udp), 0)
        self.assertNotEqual(filt.run(first), 0)
        for port in (465, 8443):
            self.assertEqual(filt.run(seg(data[:40], 500, port=port)), 0)
        for pos in (6, 7):
            frag = bytearray(first)
            frag[pos] = 1
            self.assertEqual(filt.run(frag), 0)
        self.assertIsNone(hosts.host_event(first, {client}, stamp, tcp=tcp, mail_tls=True))
        hosts.hello_filter(filt, False, tcp.pending, mail_tls=True)
        self.assertEqual(filt.run(tail + bytes(300)), len(tail))
        self.assertEqual(filt.run(seg(data[40:], 540, port=443)), 0)
        self.assertEqual(filt.run(seg(data[40:], 541)), 0)
        self.assertEqual(filt.run(seg(data[40:], 540, sport=23457)), 0)
        for pos in (6, 7, 20, 22, 24, 28):
            wrong = bytearray(tail)
            wrong[pos] ^= 0x20
            self.assertEqual(filt.run(wrong), 0)
        event = hosts.host_event(tail, {client}, stamp + 1, tcp=tcp, mail_tls=True)
        self.assertEqual(event, (stamp, client, remote, 993, "tcp", 23456, "cdn.example.invalid"))
        self.assertFalse(tcp.pending)
        hosts.hello_filter(filt, False, tcp.pending, mail_tls=True)
        self.assertEqual(filt.run(tail), 0)
        self.assertNotEqual(filt.run(segment(data[:40], 500)), 0)
        self.assertEqual(hosts.host_event(packet(), {client}, stamp, mail_tls=True),
                         (stamp, client, remote, 443, "tcp", 23456, "cdn.example.invalid"))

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

    def test_guarded_filter_copies_only_selected_udp_initials(self):
        filt = Filter()
        tcp = packet()
        udp = tcp[:9] + b"\x11" + tcp[10:24] + struct.pack("!HHBI", 1208, 0, 0xc3, 1)
        hosts.hello_filter(filt, True, selected={client, "192.0.2.200"})
        self.assertEqual(filt.run(tcp), 0)
        self.assertEqual(filt.run(udp), 4124)
        self.assertEqual(filt.run(udp[:12] + socket.inet_aton("192.0.2.200") + udp[16:]), 4124)
        self.assertEqual(filt.run(udp[:12] + socket.inet_aton("192.0.2.201") + udp[16:]), 0)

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
