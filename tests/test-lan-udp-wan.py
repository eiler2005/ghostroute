#!/usr/bin/env python3
"""Synthetic headers, conntrack replies and sockets. No packet access."""
import errno
from pathlib import Path
import runpy
import socket
import struct
import unittest
from unittest.mock import MagicMock, mock_open, patch

module = runpy.run_path(str(Path(__file__).resolve().parents[1] /
                            "modules/traffic-observatory/router/lan-udp-wan.py"))
collect = module["collect"]
env = collect.__globals__
KEY = ("192.0.2.10", "203.0.113.1", "5000", "udp", "1000")
WAN = ("wan0", 5, socket.inet_aton("198.51.100.10"))
ORIG = module["_original"](KEY)
REPLY = (ORIG[1], WAN[2], ORIG[3], struct.pack("!H", 30000))
OUT = (REPLY[1], REPLY[0], REPLY[3], REPLY[2])
ID = struct.pack("!I", 123)


def _response(reply=REPLY, status=0x10, extra=b"", flags=2):
    attr, encode = module["_attr"], module["_encode"]
    body = (bytes([socket.AF_INET, 0, 0, 0]) + encode(ORIG) +
            attr(0x8002, encode(reply)[4:]) + attr(3, struct.pack("!I", status)) +
            attr(12, ID) + extra)
    return module["HEADER"].pack(len(body) + 16, 0x100, flags, 1, 0) + body


def packet(flow=OUT, first=0x45, frag=0, proto=17):
    src, dst, sport, dport = flow
    header = struct.pack("!BBHHHBBH", first, 0, 100, 0, frag, 64, proto, 0)
    return header + src + dst + sport + dport + struct.pack("!HH", 80, 0)


def accepted(code, data, protocol=0x800):
    # Execute the small classic BPF subset, including every jump offset.
    pc = 0
    while True:
        op, jt, jf, k = code[pc]
        pc += 1
        if op == 0x06:
            return k
        if op == 0x15:
            pc += jt if value == k else jf
        elif op == 0x45:
            pc += jt if value & k else jf
        elif k == 0xfffff000:
            value = protocol
        else:
            size = {0x20: 4, 0x28: 2, 0x30: 1}[op]
            if len(data) < k + size:
                return 0
            value = int.from_bytes(data[k:k + size], "big")


class WanPath(unittest.TestCase):
    def test_ct_get_original_and_translated_reverse(self):
        mapping = module["_mapping"]
        self.assertEqual(mapping(_response(), 1, ORIG, WAN[2]), (ID, REPLY))
        self.assertNotEqual(OUT[2], ORIG[2])
        for data in (_response(status=0), _response(status=0x30), _response(status=0x210),
                     _response(reply=(ORIG[0], *REPLY[1:])),
                     _response(reply=(*REPLY[:2], ORIG[2], REPLY[3]))):
            self.assertIsNone(mapping(data, 1, ORIG, WAN[2]))
        self.assertIsNone(mapping(_response(), 1, ORIG, ORIG[0]))
        missing = module["HEADER"].pack(20, 2, 0, 1, 0) + struct.pack("=i", -errno.ENOENT)
        self.assertIsNone(mapping(missing, 1, ORIG, WAN[2]))

    def test_malformed_or_ambiguous_ct_get(self):
        mapping, attr = module["_mapping"], module["_attr"]
        for data in (_response(flags=0x10), _response(extra=attr(12, ID)),
                     _response(extra=attr(18, b"\x00\x01")), _response()[:-1]):
            with self.assertRaises(ValueError):
                mapping(data, 1, ORIG, WAN[2])
        with self.assertRaises(ValueError):
            mapping(_response(), 2, ORIG, WAN[2])
        with self.assertRaises(ValueError):
            mapping(_response(), 1, OUT, WAN[2])

    def test_request_is_single_tuple_read_only_and_kernel_response_required(self):
        sock = MagicMock()
        sock.sendto.side_effect = lambda data, _: len(data)
        sock.recvmsg.return_value = (_response(), [], 0, (0, 0))
        with patch.object(socket, "AF_NETLINK", 16, create=True), patch.object(socket, "socket") as ctor:
            ctor.return_value.__enter__.return_value = sock
            self.assertEqual(module["_snapshot"]([ORIG], WAN[2]), {ORIG: (ID, REPLY)})
            query, dst = sock.sendto.call_args.args
            self.assertEqual(dst, (0, 0))
            self.assertEqual(module["HEADER"].unpack_from(query)[1:4], (0x101, 1, 1))
            self.assertEqual(module["_decode"](module["_attrs"](query[20:])[1]), ORIG)
            for flags, sender in [(socket.MSG_TRUNC, (0, 0)), (0, (1, 0))]:
                sock.recvmsg.return_value = (_response(), [], flags, sender)
                with self.assertRaises(ValueError):
                    module["_snapshot"]([ORIG], WAN[2])

    def test_kernel_filter_never_requests_payload(self):
        flows = [OUT, REPLY] + [(OUT[0], OUT[1], struct.pack("!H", p), OUT[3])
                                for p in (1, 2, 3, 4)]
        code = module["_program"](flows)
        for flow in flows:
            self.assertEqual(accepted(code, packet(flow) + bytes(72)), 28)
        for bad in (packet(ORIG), packet(first=0x46), packet(frag=1), packet(frag=0x2000),
                    packet(proto=6), packet()[:18], packet((*OUT[:3], ORIG[2]))):
            self.assertEqual(accepted(code, bad), 0)
        self.assertEqual(accepted(code, packet(), 0x86dd), 0)
        self.assertEqual(accepted(module["_program"]([]), packet()), 0)

    def test_passive_observer_validates_direction_and_binds_after_filter(self):
        sock = MagicMock()
        sock.recvfrom.side_effect = [
            (packet(REPLY), ("br0", 0x800, 0)),
            (packet(REPLY), ("wan0", 0x800, 4)),
            (packet(OUT), ("wan0", 0x800, 4)),
            (packet(REPLY), ("wan0", 0x800, 0)),
        ]
        with patch.object(socket, "AF_PACKET", 17, create=True), patch.object(socket, "socket") as ctor:
            ctor.return_value.__enter__.return_value = sock
            self.assertEqual(module["_observe"]("wan0", [REPLY], 7), {REPLY: {0, 4}})
            ctor.assert_called_once_with(17, socket.SOCK_DGRAM, 0)
        calls = sock.method_calls
        self.assertEqual(calls[1].args[:2], (socket.SOL_SOCKET, 26))
        self.assertEqual(calls[2].args, (("wan0", 3),))
        self.assertEqual(sock.recvfrom.call_count, 4)
        self.assertTrue(all(call.args == (28,) for call in sock.recvfrom.call_args_list))

    def test_three_mappings_preserve_input_order_and_suppress_unstable_ids(self):
        keys = [(*KEY[:4], str(p)) for p in range(1, 4)]
        orig = list(map(module["_original"], keys))
        replies = [(*REPLY[:3], struct.pack("!H", p)) for p in range(5, 8)]
        before = {key: (ID, reply) for key, reply in zip(orig, replies)}
        seen = dict(zip(replies, [{0, 4}, {0}, set()]))
        with patch.dict(env, _wan=lambda: WAN, _observe=lambda *args: seen,
                        _snapshot=lambda *args: before):
            self.assertEqual(collect(keys, 7), {"status": "ok", "paths": ["wan_both", "wan_one", "unknown"]})
            after = {**before, orig[0]: (bytes(4), replies[0]), orig[1]: None}
            env["_snapshot"] = MagicMock(side_effect=[before, after])
            self.assertEqual(collect(keys, 7)["paths"], ["unknown"] * 3)
            env["_snapshot"] = lambda *args: {**before, orig[1]: before[orig[0]]}
            self.assertEqual(collect(keys, 7)["status"], "ambiguous")

    def test_no_observation_does_not_assert_local(self):
        with patch.dict(env, _wan=lambda: WAN, _snapshot=lambda *args: {ORIG: None}):
            self.assertEqual(collect([KEY], 7)["paths"], ["unknown"])
            env["_wan"] = MagicMock(side_effect=[WAN, None])
            self.assertEqual(collect([KEY], 7)["status"], "wan_changed")
            env["_wan"] = MagicMock(side_effect=OSError("private"))
            self.assertEqual(collect([KEY], 7), dict(status="unavailable", paths=["unknown"]))

    def test_silence_rebinding_and_one_way_observations(self):
        baseline = {ORIG: (ID, REPLY)}
        with patch.dict(env, _wan=lambda: WAN, _snapshot=lambda *args: baseline,
                        _observe=lambda *args: {REPLY: set()}):
            self.assertEqual(collect([KEY], 7), dict(status="ok", paths=["unknown"]))
            env["_observe"] = lambda *args: {REPLY: {4}}
            self.assertEqual(collect([KEY], 7)["paths"], ["wan_one"])
            changed = {ORIG: (ID, (*REPLY[:3], ORIG[2]))}
            env["_snapshot"] = MagicMock(side_effect=[baseline, changed])
            self.assertEqual(collect([KEY], 7)["paths"], ["unknown"])

    def test_observer_stops_on_budget_or_timeout(self):
        sock = MagicMock()
        sock.recvfrom.return_value = (packet(REPLY), ("wan0", 0x800, 4))
        with patch.object(socket, "AF_PACKET", 17, create=True), patch.object(socket, "socket") as ctor, \
                patch.dict(env, MAX_PACKETS=3):
            ctor.return_value.__enter__.return_value = sock
            self.assertEqual(module["_observe"]("wan0", [REPLY], 7), {REPLY: set()})
            self.assertEqual(sock.recvfrom.call_count, 3)
            sock.recvfrom.side_effect = socket.timeout
            self.assertEqual(module["_observe"]("wan0", [REPLY], 7), {REPLY: set()})
            self.assertEqual(sock.recvfrom.call_count, 4)

    def test_bad_arguments_use_no_observer(self):
        with patch.dict(env, _wan=MagicMock(side_effect=AssertionError)):
            for keys, seconds in [([KEY], 16), ([KEY], -1), ([KEY], float("nan")), ([KEY] * 2, 1),
                                  ([KEY] * 4, 1), ([(*KEY[:3], "tcp", "1")], 1),
                                  ([(*KEY[:4], "0")], 1)]:
                self.assertEqual(collect(keys, seconds)["status"], "invalid")

    def test_only_unique_default_matching_firmware_wan(self):
        route = "wan0 00000000 00000000 0003 0 0 0 00000000\n"
        with patch("subprocess.run") as nvram, patch.object(socket, "socket"), \
                patch.object(socket, "if_nametoindex", return_value=WAN[1]), \
                patch("fcntl.ioctl", return_value=bytes(20) + WAN[2]):
            nvram.return_value.stdout = b"wan0\n"
            with patch("builtins.open", mock_open(read_data=route)):
                self.assertEqual(module["_wan"](), WAN)
            for routes in (route * 2, route.replace("wan0", "tun0"), route.replace("0003", "0000")):
                with patch("builtins.open", mock_open(read_data=routes)):
                    self.assertIsNone(module["_wan"]())


if __name__ == "__main__":
    unittest.main()
