#!/usr/bin/env python3
"""Synthetic STUN observations. No packet sockets, live clients or privilege changes."""
import importlib.util
import socket
import struct
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import mock_open, patch

path = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/router/lan-udp-observer.py"
spec = importlib.util.spec_from_file_location("observer", path)
observer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(observer)
KEYS = [("192.0.2.1", "198.51.100.1", "4321", "udp", str(53001 + n)) for n in range(3)]


def packet(key=KEYS[0], reply=False, transaction_id=1, reverse=False, kind=None, cookie=observer.COOKIE):
    left, right, dport, _, sport = key
    if reply != reverse:
        left, right, sport, dport = right, left, dport, sport
    body = bytes.fromhex("002000080001aabb11223344") if reply else b""
    if kind is None:
        kind = 0x101 if reply else 1
    return (struct.pack("!BBHHHBBH4s4sHHHHHHI12s", 0x45, 0, 48 + len(body), 0, 0x4000,
                        64, 17, 0, socket.inet_aton(left), socket.inet_aton(right),
                        int(sport), int(dport), 28 + len(body), 0, kind, len(body),
                        cookie, transaction_id.to_bytes(12, "big")) + body)


def apply_filter(code, data, protocol=0x800):
    """Small interpreter for just the cBPF instructions emitted by this observer."""
    pc = a = x = 0
    while True:
        op, jt, jf, k = code[pc]
        pc += 1
        if op == 0x20 and k == 0xfffff000:
            a = protocol
        elif op in (0x20, 0x28, 0x30):
            size = {0x20: 4, 0x28: 2, 0x30: 1}[op]
            if len(data) < k + size:
                return 0
            a = int.from_bytes(data[k:k + size], "big")
        elif op == 0x80:
            a = len(data)
        elif op == 0x07:
            x = a
        elif op in (0x15, 0x45, 0x3d):
            pc += jt if {0x15: a == k, 0x45: a & k, 0x3d: a >= x}[op] else jf
        elif op == 0x06:
            return k
        else:
            raise AssertionError("unrecognised opcode")


def run(packets, keys=KEYS, dropped=0, pending=0, pressure=None, delay=0.1):
    events = list(packets)
    received = 0
    now = 90

    def recv(size):
        nonlocal received, now
        if not events:
            now += 0.5
            raise socket.timeout()
        received += 1
        now += delay
        return events.pop(0)[:size]

    with ExitStack() as stack:
        stack.enter_context(patch.object(observer, "_pressure", side_effect=pressure, return_value=""))
        stack.enter_context(patch.object(observer.time, "monotonic", side_effect=lambda: now))
        stack.enter_context(patch.object(observer.resource, "setrlimit"))
        stack.enter_context(patch.object(observer.socket, "AF_PACKET", 17, create=True))
        for op in ("setgroups", "setgid", "setuid"):
            stack.enter_context(patch.object(observer.os, op))
        factory = stack.enter_context(patch.object(observer.socket, "socket"))
        sock = factory.return_value.__enter__.return_value
        sock.recv.side_effect = recv
        sock.getsockopt.side_effect = lambda *_: struct.pack("=II", received + pending, dropped)
        result = observer.collect(keys, 30)
        if factory.called:
            factory.assert_called_once_with(17, socket.SOCK_DGRAM, 0)
            assert [call[0] for call in sock.method_calls[:4]] == ["setsockopt"] * 3 + ["bind"]
            assert [call[1][1] for call in sock.method_calls[1:3]] == [26, 44]
            sock.bind.assert_called_once_with(("br0", 3))
        return result


class ObserverTests(unittest.TestCase):
    def test_refuse_swap_missing_memory_and_high_load(self):
        with patch.object(observer.os, "getloadavg", return_value=(1, 1, 1)):
            for text, reason in (("SwapTotal: 12 kB\nMemAvailable: 999999 kB", "swap"),
                                 ("SwapTotal: 0 kB", "memory"),
                                 ("MemAvailable: 200000 kB\nSwapTotal: 0 kB", "")):
                with patch("builtins.open", mock_open(read_data=text)):
                    self.assertEqual(observer._pressure(131072), reason)
        with patch.object(observer.os, "getloadavg", return_value=(7, 1, 1)):
            self.assertEqual(observer._pressure(131072), "load")

    def test_filter_both_directions_all_slots_copies_header_only(self):
        for size in (1, 2, 3):
            program = observer._program(observer._tuples(KEYS[:size]))
            for i, key in enumerate(KEYS):
                for response in (False, True):
                    self.assertEqual(apply_filter(program, packet(key, response)), 48 if i < size else 0)

    def test_filter_rejects_nonbinding_wrong_ports_and_fragments(self):
        program = observer._program(observer._tuples(KEYS))
        key = KEYS[0]
        self.assertEqual(apply_filter(program, packet(), protocol=0x86dd), 0)
        for data in (packet(cookie=1), packet(kind=0x111), packet(kind=0x003),
                     packet(("192.0.2.2", *key[1:])), packet((key[0], "198.51.100.2", *key[2:])),
                     packet((*key[:2], "9999", *key[3:])), packet((*key[:4], "53005")),
                     packet(reply=True)[:-1], packet()[:7]):
            self.assertEqual(apply_filter(program, data), 0)
        for offset, value in ((0, 0x46), (6, 0x20), (7, 1), (9, 6)):
            data = bytearray(packet())
            data[offset] = value
            self.assertEqual(apply_filter(program, data), 0)

    def test_reverse_requests_and_duplicates_on_one_tuple(self):
        tx = [packet(), packet(), packet(reply=True), packet(reply=True),
              packet(transaction_id=2, reverse=True), packet(reply=True, transaction_id=2, reverse=True),
              packet(KEYS[2]), packet(KEYS[2], True)]
        self.assertEqual(run(tx), {"status": "ok", "pairs": [2, 0, 1]})

    def test_foreign_reversed_malformed_and_expired_pairs(self):
        for incoming in (packet(KEYS[1], True), packet(reply=True, transaction_id=2),
                         packet(reply=True, reverse=True), packet(reply=True, kind=0x111),
                         packet(reply=True, cookie=0)):
            self.assertEqual(run([packet(), incoming])["pairs"], [0] * 3)
        for offset in (3, 25, 31):
            data = bytearray(packet(reply=True))
            data[offset] += 1
            self.assertEqual(run([packet(), data])["pairs"], [0] * 3)
        self.assertEqual(run([packet(), packet(reply=True)], delay=11)["pairs"], [0] * 3)
        self.assertEqual(run([packet(transaction_id=0), packet(reply=True, transaction_id=0)])["pairs"], [0] * 3)
        self.assertEqual(run([packet(reply=True), packet()])["pairs"], [0] * 3)

    def test_resource_limits_and_losses_invalidate_previous_success(self):
        tx = [packet(), packet(reply=True)]
        for reason, kwargs in (("loss", dict(dropped=1)), ("loss", dict(pending=1)),
                               ("memory", dict(pressure=["memory"])),
                               ("load", dict(pressure=["", "", "load"])),
                               ("deadline", dict(delay=16))):
            self.assertEqual(run(tx, **kwargs), dict(status=reason, pairs=[0] * 3))
        self.assertEqual(run(tx + [b""])["status"], "truncated")
        self.assertEqual(run(tx + [packet(KEYS[2])], KEYS[:1])["status"], "filter")
        with patch.object(observer, "MAX_PACKETS", 3):
            self.assertEqual(run(tx + [packet()]), dict(status="limit", pairs=[0] * 3))

    def test_invalid_key_or_duration_never_opens_socket(self):
        key = KEYS[0]
        with patch.object(observer.socket, "socket") as factory:
            for keys in ([], KEYS * 2, [key, key], [key, (key[1], key[0], key[4], "udp", key[2])],
                         [(*key[:3], "tcp", key[4])], [(*key[:4], "53")],
                         [(*key[:4], "65536")], [("127.0.0.1", *key[1:])]):
                self.assertEqual(observer.collect(keys, 30)["status"], "invalid")
            for duration in (29, 46, True, 31.2):
                self.assertEqual(observer.collect(KEYS, duration)["status"], "invalid")
            factory.assert_not_called()


if __name__ == "__main__":
    unittest.main()
