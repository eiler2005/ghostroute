#!/usr/bin/env python3
"""Replay existing synthetic DNS, netlink and ClientHello vectors in one reader."""
from contextlib import ExitStack
import errno
import io
from pathlib import Path
import runpy
import socket
import struct
import unittest
from unittest.mock import MagicMock, patch

TESTS = Path(__file__).resolve().parent
CT = runpy.run_path(str(TESTS / "test-lan-flow-events.py"))
DNS = runpy.run_path(str(TESTS / "test-lan-dns-answers.py"))
TLS = runpy.run_path(str(TESTS / "test-lan-flow-hosts.py"))
Reader = runpy.run_path(str(CT["ROUTER"] / "lan-ram-stream.py"))["Reader"]
leases = {DNS["CLIENT"]: DNS["MAC"], TLS["client"]: DNS["MAC"]}
KEY = tuple(map(str, CT["KEY"]))
HOST = ("br0", 0x800, 0, 1, DNS["MAC"])
OUT = ("br0", 0x800, 4, 1, bytes(6))
QUERY = DNS["packet"](), HOST
REPLY = DNS["packet"]([DNS["rr"]()]), OUT


class Stream(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(socket, "AF_NETLINK", 16, create=True))
        stack.enter_context(patch.object(socket, "AF_PACKET", 17, create=True))
        stack.enter_context(patch.object(CT["events"]["ipaddress"].IPv4Address, "is_global", True))
        stack.enter_context(patch("fcntl.ioctl", return_value=bytes(20) + DNS["LOCAL"]))
        self.select = stack.enter_context(patch("select.select", side_effect=lambda r, *_: (r[::-1], [], [])))
        self.create = stack.enter_context(patch.object(socket, "socket"))
        self.sockets = [MagicMock() for _ in range(5)]
        for sock in self.sockets:
            sock.__enter__.return_value = sock
            sock.getsockopt.return_value = bytes(8)
            sock.recvmsg.side_effect = BlockingIOError
            sock.recvfrom.side_effect = BlockingIOError
        self.net, self.packets, self.host, self.udp, self.dump = self.sockets
        self.host.getsockopt.side_effect = lambda level, *_: bytes(8) if level == 263 else 1048576
        self.udp.getsockopt.side_effect = self.host.getsockopt.side_effect
        self.create.side_effect = self.sockets
        self.callbacks = []

    def drain(self, reader, owners=leases, until=0):
        reader.drain(owners, lambda *row: self.callbacks.append(("dns", *row)),
                     lambda *row: self.callbacks.append(row), until,
                     lambda *row: self.callbacks.append(("host", *row)))

    def test_subscribe_before_first_dump_and_close_on_exit_or_startup_failure(self):
        with Reader(CT["events"], DNS["dns"]) as reader:
            self.net.bind.assert_called_once_with((0, 5))
            self.net.setblocking.assert_called_once_with(False)
            self.packets.setblocking.assert_called_once_with(False)
            calls = self.packets.method_calls
            self.assertEqual(calls[-2].args[:2], (socket.SOL_SOCKET, 26))
            self.assertEqual(calls[-1].args, (("br0", 3),))
            self.assertFalse(reader.observers)
        self.net.__exit__.assert_called_once()
        self.packets.__exit__.assert_called_once()
        self.udp.bind.side_effect = PermissionError
        with self.assertRaises(PermissionError), Reader(CT["events"], DNS["dns"]):
            self.fail()
        self.host.__exit__.assert_called_once()
        self.udp.__exit__.assert_called_once()

    def test_snapshot_uses_complete_same_record_and_reports_missing_without_stdout(self):
        attr = CT["attr"]
        counts = attr(9, attr(2, struct.pack("!Q", 2**40))) + attr(10, attr(2, struct.pack("!Q", 65)))
        row = CT["message"](seq=1, flags=2, extra=counts)
        missing = CT["message"](seq=1, flags=2, udp=True)
        done = CT["Identities"].done
        self.create.side_effect = [self.dump] * 4
        self.dump.sendto.return_value = 20
        self.dump.recvmsg.side_effect = [CT["packet"](msg) for msg in
                                         (row + missing + done, missing + done, done, row + row + done)]
        reader = Reader(CT["events"], DNS["dns"])
        with patch("sys.stdout", new_callable=io.StringIO) as stdout:
            self.assertEqual(reader.snapshot(leases), {KEY: ("00000011", 2**40, 65)})
            self.assertEqual(reader.missing, 1)
            with self.assertRaises(ValueError):
                reader.snapshot(leases)
            self.assertEqual(reader.missing, 1)
            self.assertEqual(reader.snapshot(leases), {})
            self.assertEqual(reader.missing, 0)
            with self.assertRaises(ValueError):
                reader.snapshot(leases)
            self.assertEqual(stdout.getvalue(), "")

    def test_events_precede_queued_answers_and_never_suppress_tuple_reuse(self):
        data = (CT["message"]() + CT["message"](False, sent=2**42) +
                CT["message"](ident=18) + CT["message"](False, ident=18, received=None))
        self.net.recvmsg.side_effect = [CT["packet"](data, sender=(0, 1)), BlockingIOError]
        self.packets.recvfrom.side_effect = [QUERY, REPLY, BlockingIOError]
        with Reader(CT["events"], DNS["dns"]) as reader, patch("time.time", return_value=100):
            self.drain(reader)
        self.assertEqual(self.callbacks, [
            ("open", KEY, "00000011", None, None), ("close", KEY, "00000011", 2**42, 300),
            ("open", KEY, "00000012", None, None), ("close", KEY, "00000012", None, None),
            ("dns", 100, DNS["CLIENT"], socket.inet_ntoa(DNS["ANSWER"]), "cdn.example.invalid", 20),
        ])
        self.assertEqual(self.select.call_count, 1)
        self.assertEqual(self.select.call_args.args[-1], 0)

    def test_selected_dns_separates_packets_from_paired_answers(self):
        self.packets.recvfrom.side_effect = [REPLY, QUERY, REPLY, BlockingIOError,
                                            QUERY, REPLY, BlockingIOError]
        with Reader(CT["events"], DNS["dns"]) as reader:
            reader.full_vps = {DNS["CLIENT"]}
            self.drain(reader)
            reader.full_vps = set()
            self.drain(reader)
            self.assertEqual(reader.full_vps_dns, dict(queries=1, replies=2, paired_replies=1, addresses=1))
        self.assertEqual(len(self.callbacks), 2)

    def test_missing_lease_or_changed_mac_invalidates_pending_answer(self):
        self.packets.recvfrom.side_effect = [QUERY, BlockingIOError, REPLY, BlockingIOError]
        with Reader(CT["events"], DNS["dns"]) as reader:
            self.drain(reader)
            self.assertEqual(len(reader.pending), 1)
            self.drain(reader, {DNS["CLIENT"]: bytes(6)})
            self.assertFalse(reader.pending)
        self.assertFalse(self.callbacks)

    def test_netlink_overflow_or_truncation_and_dns_drops_invalidate_observation(self):
        with Reader(CT["events"], DNS["dns"]) as reader:
            for bad in [CT["packet"](CT["message"](), socket.MSG_TRUNC),
                        CT["packet"](CT["message"](), sender=(2, 0)),
                        CT["packet"](CT["message"]()[:-1]), CT["packet"](struct.pack("=IHHII", 16, 4, 0, 0, 0)),
                        OSError(errno.ENOBUFS, "queue full")]:
                self.net.recvmsg.side_effect = [bad]
                with self.assertRaises(ValueError):
                    self.drain(reader)
            self.packets.getsockopt.return_value = struct.pack("=II", 1, 1)
            with self.assertRaises(ValueError):
                self.drain(reader)

    def test_busy_streams_share_one_bounded_pass(self):
        self.net.recvmsg.side_effect = lambda _: CT["packet"](CT["message"]())
        self.packets.recvfrom.side_effect = lambda _: QUERY
        with Reader(CT["events"], DNS["dns"]) as reader:
            self.drain(reader)
        self.assertEqual(self.net.recvmsg.call_count, 64)
        self.assertEqual(self.packets.recvfrom.call_count, 64)

    def test_idle_deadline_blocks_without_spinning(self):
        self.select.side_effect = lambda *_: ([], [], [])
        with Reader(CT["events"], DNS["dns"]) as reader, \
                patch("time.monotonic", side_effect=[2, 2, 2.2]):
            self.drain(reader, until=2.1)
        self.assertEqual(self.select.call_count, 1)
        self.assertAlmostEqual(self.select.call_args.args[-1], 0.1)

    def test_optional_filtered_host_with_lan_mac_and_fragment_reassembly(self):
        payload = TLS["packet"]()[40:]
        first, second = TLS["segment"](payload[:19], 0), TLS["segment"](payload[19:], 19)
        self.host.recvfrom.side_effect = [(TLS["packet"](), (*HOST[:4], bytes(6))),
                                          (first, HOST), (second, HOST), BlockingIOError]
        with Reader(CT["events"], DNS["dns"], TLS["hosts"]) as reader, patch("time.time", return_value=777.25):
            self.drain(reader)
            self.assertIs(reader.observers["tcp"].sock, self.host)
            self.assertEqual(self.host.setsockopt.call_count, 3)
            self.host.bind.assert_called_once_with(("br0", 0x800))
        self.assertEqual(self.callbacks,
                         [("host", 777.25, (TLS["client"], TLS["remote"], "443", "tcp", "23456"),
                           "cdn.example.invalid")])

    def test_host_drops_discard_names_only(self):
        self.host.recvfrom.side_effect = [(TLS["packet"](), HOST), BlockingIOError]
        self.host.getsockopt.side_effect = [1048576, struct.pack("=II", 3, 1)]
        self.net.recvmsg.side_effect = [CT["packet"](CT["message"]()), BlockingIOError]
        with Reader(CT["events"], DNS["dns"], TLS["hosts"]) as reader:
            self.drain(reader)
            self.assertIsNone(reader.observers["tcp"].sock)
            self.assertEqual(reader.observers["tcp"].reason, "drops")
            self.host.close.assert_called_once()
        self.assertEqual(self.callbacks, [("open", KEY, "00000011", None, None)])

    def test_reopen_only_handshake_socket_with_fresh_filtered_generation(self):
        quic = MagicMock()
        quic.pending = {"partial": b"bytes"}
        self.dump.getsockopt.side_effect = self.host.getsockopt.side_effect
        with Reader(CT["events"], DNS["dns"], TLS["hosts"], quic) as reader:
            self.host.recvfrom.side_effect = [(TLS["segment"](TLS["packet"]()[40:59], 0), HOST),
                                              BlockingIOError]
            self.packets.recvfrom.side_effect = [QUERY, BlockingIOError]
            self.drain(reader)
            tcp = reader.observers["tcp"]
            self.assertTrue(tcp.tcp.pending)
            self.packets.recvfrom.side_effect = BlockingIOError
            self.host.recvfrom.side_effect = OSError()
            self.drain(reader)
            self.assertEqual(tcp.reason, "receive")
            self.assertTrue(quic.pending)
            self.udp.close.assert_not_called()
            self.assertTrue(reader.pending)
            tcp.open()
            self.assertIs(tcp.sock, self.dump)
            self.assertFalse(tcp.tcp.pending)
            self.assertEqual(self.create.call_args.args[-1], 0)
            self.assertEqual(self.dump.method_calls[-2].args[:2], (socket.SOL_SOCKET, 26))
            self.dump.bind.assert_called_once_with(("br0", 0x800))
            self.packets.recvfrom.side_effect = [REPLY, BlockingIOError]
            self.dump.recvfrom.side_effect = [(TLS["packet"](), HOST), BlockingIOError]
            self.drain(reader)
            self.assertEqual([x[0] for x in self.callbacks], ["dns", "host"])
        self.host.close.assert_called_once()
        self.dump.close.assert_called_once()
        self.net.bind.assert_called_once()
        self.packets.bind.assert_called_once()

    def test_optional_callback_failure_cannot_invalidate_dns(self):
        self.host.recvfrom.side_effect = [(TLS["packet"](), HOST), BlockingIOError]
        self.packets.recvfrom.side_effect = [QUERY, REPLY, BlockingIOError]
        with Reader(CT["events"], DNS["dns"], TLS["hosts"]) as reader:
            paired = MagicMock()
            reader.drain(leases, paired, MagicMock(), 0, MagicMock(side_effect=ValueError))
            paired.assert_called_once()
            self.assertEqual(reader.observers["tcp"].reason, "association")

    def test_failed_select_must_recheck_required_descriptors(self):
        for required in (False, True):
            with self.subTest(required=required):
                self.create.side_effect = self.sockets
                self.select.side_effect = [OSError(), OSError() if required else ([], [], []), OSError()]
                with Reader(CT["events"], DNS["dns"], TLS["hosts"]) as reader:
                    if required:
                        with self.assertRaisesRegex(ValueError, "incomplete observation"):
                            self.drain(reader)
                    else:
                        self.drain(reader)
                        self.assertEqual(reader.observers["tcp"].reason, "select")

    @staticmethod
    def datagram():
        packet = bytearray(TLS["packet"]()[:28] + bytes(1200))
        struct.pack_into("!H", packet, 2, len(packet))
        packet[9] = 17
        struct.pack_into("!H", packet, 24, len(packet) - 20)
        return bytes(packet), HOST

    def test_quic_reader_handoff_and_cpu_budget(self):
        quic = MagicMock()
        quic.initial.return_value = TLS["packet"]()[40:]
        self.udp.recvfrom.side_effect = [self.datagram(), BlockingIOError] * 2
        with Reader(CT["events"], DNS["dns"], TLS["hosts"], quic) as reader:
            udp = reader.observers["udp"]
            udp.decode_left = 1
            self.assertEqual(self.udp.method_calls[-2].args[:2], (socket.SOL_SOCKET, 26))
            self.udp.bind.assert_called_once_with(("br0", 0x800))
            self.drain(reader)
            self.assertEqual(self.callbacks[0][2], (TLS["client"], TLS["remote"], "443", "udp", "23456"))
            self.host.recvfrom.side_effect = [(TLS["packet"](), HOST), BlockingIOError]
            self.packets.recvfrom.side_effect = [QUERY, REPLY, BlockingIOError]
            self.drain(reader)
            self.assertIsNone(udp.sock)
            self.assertEqual(udp.reason, "limit")
            self.host.close.assert_not_called()
            quic.initial.assert_called_once()
            self.assertEqual([x[0] for x in self.callbacks], ["host", "dns", "host"])
            self.assertEqual(self.callbacks[-1][2][3], "tcp")

    def test_outside_opening_and_dropped_batches_cannot_spend_decode_budget(self):
        quic = MagicMock()
        self.udp.recvfrom.side_effect = [self.datagram(), BlockingIOError] * 2
        with Reader(CT["events"], DNS["dns"], TLS["hosts"], quic) as reader:
            udp = reader.observers["udp"]
            udp.decode_left = 1
            reader.drain(leases, MagicMock(), MagicMock(), 0, MagicMock(), lambda *args: False)
            self.assertEqual(udp.stats["outside_opening"], 1)
            self.udp.getsockopt.side_effect = [struct.pack("=II", 2, 1)]
            self.drain(reader)
            self.assertIsNone(udp.sock)
            self.assertEqual(udp.reason, "drops")
            self.assertEqual(udp.decode_left, 1)
            quic.initial.assert_not_called()
            self.host.close.assert_not_called()

    def test_old_udp_burst_does_not_exhaust_quic_or_hide_next_opening(self):
        book = runpy.run_path(str(CT["ROUTER"] / "lan-ram-ledger.py"))["Ledger"]()
        book.boundary({}, leases, 100)
        key = (TLS["client"], TLS["remote"], "443", "udp", "23456")
        query = self.datagram()
        quic = MagicMock()
        quic.initial.return_value = TLS["packet"]()[40:]
        with Reader(CT["events"], DNS["dns"], TLS["hosts"], quic) as reader:
            udp = reader.observers["udp"]
            def receive(at):
                with patch("time.time", return_value=at):
                    reader.drain(leases, MagicMock(), MagicMock(), 0,
                                 lambda *row: book.on_host(*row, batch_start=at),
                                 lambda stamp, k: book.candidate(stamp, k, at))
            self.udp.recvfrom.side_effect = [query] * 320
            for _ in range(40):
                receive(101)
            self.assertEqual(udp.stats["outside_opening"], 320)
            quic.initial.assert_not_called()
            book.on_event("open", key, "new", None, None, stamp=102.05)
            self.udp.recvfrom.side_effect = [query, BlockingIOError]
            receive(102)
            self.assertEqual(udp.stats["attempted"], 1)
            self.assertEqual(udp.stats["visible_name"], 1)
            self.assertEqual(book.boundary({key: ("new", 17, 18)}, leases, 160),
                             [(key, "new", 17, 18, "cdn.example.invalid", "quic")])
            self.assertIsNotNone(udp.sock)

    def test_quic_staging_overflow_is_bounded_and_isolated(self):
        quic = MagicMock()
        self.udp.recvfrom.side_effect = [self.datagram()] * 65
        with Reader(CT["events"], DNS["dns"], TLS["hosts"], quic) as reader:
            udp = reader.observers["udp"]
            batch = []
            for _ in range(9):
                udp.burst(leases, 0, True, batch)
            self.assertEqual(len(batch), 64)
            self.assertEqual(udp.reason, "batch_limit")
            quic.initial.assert_not_called()
            self.host.close.assert_not_called()

    def test_optional_budget_reset_and_filter_failure_do_not_disable_dns(self):
        quic = MagicMock()
        quic.initial.return_value = TLS["packet"]()[40:]
        with Reader(CT["events"], DNS["dns"], TLS["hosts"], quic) as reader:
            tls, udp = reader.observers["tcp"], reader.observers["udp"]
            tls.renew = udp.renew = 0
            tls.left = udp.decode_left = tls.tcp.budget = 0
            self.drain(reader)
            self.assertGreater(min(tls.left, udp.decode_left, tls.tcp.budget), 0)
            quic.expire.assert_called_once()
            tls.left = 0
            self.udp.recvfrom.side_effect = [self.datagram(), BlockingIOError]
            self.host.recvfrom.side_effect = [(TLS["packet"](), HOST)]
            self.packets.recvfrom.side_effect = [QUERY, REPLY, BlockingIOError]
            self.drain(reader)
            self.assertIsNone(tls.sock)
            self.assertEqual(tls.reason, "packet_limit")
            self.udp.close.assert_not_called()
        self.assertEqual([x[0] for x in self.callbacks], ["dns", "host"])
        self.assertEqual(self.callbacks[-1][2][3], "udp")

    def test_optional_filter_install_failure_keeps_mandatory_queues(self):
        self.host.setsockopt.side_effect = PermissionError
        with Reader(CT["events"], DNS["dns"], TLS["hosts"]) as reader:
            self.assertIsNone(reader.observers["tcp"].sock)
            self.assertEqual(reader.observers["tcp"].reason, "filter")
            self.host.bind.assert_not_called()
            self.drain(reader)
            self.assertEqual(len(self.select.call_args.args[0]), 2)


if __name__ == "__main__":
    unittest.main()
