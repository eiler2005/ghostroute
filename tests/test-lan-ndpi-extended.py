#!/usr/bin/env python3
"""Offline packet-filter and late STUN tests. No network connection or privileges."""
import importlib.metadata
import importlib.util
import io
from pathlib import Path
import runpy
import struct
import sys
import types
import unittest
from unittest.mock import Mock, patch

SOURCE = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/router/lan-flow-ndpi.py"
spec = importlib.util.spec_from_file_location("ndpi", SOURCE)
dpi = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dpi)
DATA = list(dpi.late_binding_packets())
KEY = dpi.udp_tuple(DATA[0])
CLIENTS = {KEY[0]}


def accepts(program, data, protocol=0x0800):
    """Interpret only the classic BPF opcodes emitted by the reader."""
    pc = 0
    while pc < len(program):
        op, yes, no, arg = program[pc]
        pc += 1
        if op == 6:
            return arg > 0
        if op == 5:
            pc += arg
        elif op == 21:
            pc += yes if value == arg else no
        elif op == 69:
            pc += yes if value & arg else no
        elif op in (48, 40, 32):
            if op == 32 and arg == 0xfffff000:
                value = protocol
                continue
            size = {48: 1, 40: 2, 32: 4}[op]
            if arg + size > len(data):
                return False
            value = int.from_bytes(data[arg:arg + size], "big")
        else:
            raise AssertionError(op)
    raise AssertionError("fell through filter")


def fake_extension():
    ffi, lib = Mock(), Mock()
    ffi.string.return_value = b"5.0.0-1-test"
    ffi.cast.return_value = 123
    return types.SimpleNamespace(ffi=ffi, lib=lib, __file__="/synthetic/_lib_engine.abi3.so")


class Extended(unittest.TestCase):
    def test_exact_three_targets_both_directions_before_userspace(self):
        outgoing, incoming = DATA[-2:]
        def port(packet, pos, number):
            return packet[:pos] + struct.pack("!H", number) + packet[pos+2:]

        packets = [(port(outgoing, 20, p), port(incoming, 22, p)) for p in (1, 2, 3, 4)]
        keys = [dpi.udp_tuple(p) for p, _ in packets[:3]]
        self.assertTrue(dpi.valid_targets(keys, CLIENTS))
        program = dpi.packet_filter(keys)
        for i, pair in enumerate(packets):
            for packet in pair:
                self.assertEqual(accepts(program, packet), i < 3)
                self.assertFalse(accepts(program, packet, protocol=0x86dd))
                self.assertFalse(accepts(program, packet, protocol=0x0806))
                self.assertFalse(accepts(program, packet[:6] + b"\x80" + packet[7:]))
                self.assertFalse(accepts(program, port(packet, 20, 53)))
                self.assertFalse(accepts(program, port(packet, 22, 53)))
                for pos in (0, 6, 9, 15, 19, 21, 23):
                    forged = packet[:pos] + bytes([packet[pos] ^ 16]) + packet[pos+1:]
                    self.assertFalse(accepts(program, forged))
        self.assertTrue(accepts(dpi.packet_filter(), outgoing))

    def test_only_extended_socket_uses_immutable_filter(self):
        sock = Mock()
        dpi.attach(sock)
        self.assertEqual([x.args[1] for x in sock.setsockopt.call_args_list], [26])
        sock.reset_mock()
        dpi.attach(sock, [KEY])
        self.assertEqual([x.args[1] for x in sock.setsockopt.call_args_list], [26, 44])

    def test_userspace_never_adds_unmatched_openings(self):
        engine = Mock(flows={0: True})
        engine.finish.return_value = {0: "STUN.RTP"}
        extra = DATA[0][:20] + b"\x01\x01" + DATA[0][22:]
        result = dpi.scan([KEY], CLIENTS, engine, [extra, *DATA], extended=True)
        self.assertEqual(result, dict(status="ok", seen=1, labels={0: "STUN.RTP"}, openings=[]))
        self.assertEqual([call.args[:2] for call in engine.add.call_args_list], [(0, p) for p in DATA])

    def test_bad_target_never_opens_socket(self):
        client, remote, dport, proto, sport = KEY
        for seconds in (0, 46, True, 0.1):
            with patch.object(dpi.socket, "socket") as sock:
                self.assertEqual(dpi.collect([KEY], CLIENTS, seconds, extended=True)["status"], "unavailable")
                sock.assert_not_called()
        for keys in ([], [KEY, KEY], [(client, remote, dport, proto, str(n)) for n in range(1, 5)],
                     [(client, remote, dport, "tcp", sport)], [(client, client, dport, proto, sport)],
                     [(remote, client, sport, proto, dport)], [(client, remote, "53", proto, sport)],
                     [(client, remote, dport, proto, "0")], [(client, remote, "65536", proto, sport)],
                     [(client, "bad", dport, proto, sport)], [(client, remote)], [None]):
            with self.subTest(keys=keys), patch.object(dpi.socket, "socket") as sock:
                self.assertEqual(dpi.collect(keys, CLIENTS, 1, extended=True),
                                 dict(status="unavailable", reason="invalid_targets"))
                sock.assert_not_called()

    def test_native_config_before_finalize_and_default_unmodified(self):
        extension = fake_extension()
        configure = Mock(return_value=0)
        calls = Mock()
        calls.attach_mock(configure, "option")
        calls.attach_mock(extension.lib.dissector_configure, "finalize")
        with patch.dict(sys.modules, _lib_engine=extension), \
                patch.object(dpi.os, "RTLD_NOLOAD", 4, create=True), \
                patch.object(dpi.ctypes, "CDLL") as loader:
            loader.return_value.ndpi_set_config = configure
            engine = dpi.Engine()
            self.assertEqual(engine.per_flow, 12)
            loader.assert_not_called()
            extended = dpi.Engine(extended=True)
            self.assertEqual(extended.per_flow, 32)
            loader.assert_called_once_with(extension.__file__, mode=4 | dpi.os.RTLD_LOCAL)
        self.assertEqual([call[0] for call in calls.mock_calls], ["finalize", "option", "option", "finalize"])
        self.assertEqual([c.args for c in configure.call_args_list], [
            (123, b"rtp", b"search_for_stun", b"enable"),
            (123, b"stun", b"max_packets_extra_dissection", b"24")])

    def test_configuration_rejection_discards_context(self):
        for result in ([-1], [0, -1], [1]):
            extension = fake_extension()
            with patch.dict(sys.modules, _lib_engine=extension), \
                    patch.object(dpi.os, "RTLD_NOLOAD", 4, create=True), \
                    patch.object(dpi.ctypes, "CDLL") as loader:
                loader.return_value.ndpi_set_config.side_effect = result
                with self.assertRaises(ValueError):
                    dpi.Engine(extended=True)
                extension.lib.dissector_cleanup.assert_called_once()
                extension.lib.dissector_configure.assert_not_called()
        extension = fake_extension()
        with patch.object(dpi.ctypes, "CDLL", side_effect=OSError):
            with self.assertRaisesRegex(ValueError, "API unavailable"):
                dpi.configure_extended(extension, object())
        extension.ffi.string.return_value = b"5.01"
        with self.assertRaisesRegex(ValueError, "ABI"):
            dpi.configure_extended(extension, object())

    def test_packet_limit_and_confidence(self):
        extension = fake_extension()
        packet = extension.ffi.new.return_value
        packet.src_ip = [0]
        packet.dst_ip = [0]
        extension.lib.meter_update_flow.return_value = 0
        with patch.dict(sys.modules, _lib_engine=extension), patch.object(dpi, "configure_extended"):
            for extended, maximum in ((False, 12), (True, 32)):
                engine = dpi.Engine(extended=extended)
                for index in range(40):
                    engine.add(0, DATA[0], index)
                self.assertEqual(engine.flows[0][1], maximum)
                flow = engine.flows[0][0]
                flow.guessed, flow.confidence = extended, 6 if extended else 5
                self.assertEqual(engine.finish(), {})
                self.assertEqual(extension.lib.meter_update_flow.call_args.args[7], maximum)
                self.assertEqual(extension.lib.meter_expire_flow.call_args.args[1], maximum)

    def test_extended_window_ends_before_cleanup_but_rejects_gaps(self):
        for received, dropped, cap, reason in ((1, 0, 10, ""), (2, 0, 10, "queue"),
                                               (2, 1, 10, "drops"), (1, 0, 1, "limit")):
            with self.subTest(reason=reason), patch.object(dpi.resource, "setrlimit"), \
                    patch.object(dpi.socket, "socket") as create, \
                    patch.object(dpi.socket, "AF_PACKET", 17, create=True), \
                    patch.object(dpi, "attach"), patch.object(dpi, "os"), \
                    patch.object(dpi, "Engine") as engine, patch.object(dpi, "MAX_PACKETS", cap), \
                    patch.object(dpi.time, "monotonic", side_effect=[0, 0, 0, 2]):
                sock = create.return_value.__enter__.return_value
                sock.recv.return_value = DATA[0]
                engine.return_value.flows = {0: True}
                finish = engine.return_value.finish
                finish.return_value = {0: "STUN.RTP"}
                # Another packet arrives while the dissector is being freed.
                sock.getsockopt.side_effect = lambda *args: struct.pack("=II", received + int(finish.called), dropped)
                result = dpi.collect([KEY], CLIENTS, 1, extended=True)
                finish.assert_called_once_with()
                sock.getsockopt.assert_called_once_with(263, 6, 8)
                if reason:
                    self.assertEqual(result, {"status": "incomplete", "reason": reason})
                else:
                    self.assertEqual(result["status"], "ok")
                    self.assertEqual(result["labels"], {0: "STUN.RTP"})

    def test_opt_in_filter_precedes_bind_privileges_drop_and_gaps_reject(self):
        for extended, received, dropped, missing in ((False, 1, 0, False), (False, 1, 1, False),
                                                     (True, 0, 0, False),
                                                     (True, 1, 1, False), (True, 1, 0, False),
                                                     (True, 0, 0, True)):
            order = []
            with patch.object(dpi.resource, "setrlimit"), patch.object(dpi.socket, "socket") as create, \
                    patch.object(dpi.socket, "AF_PACKET", 17, create=True), \
                    patch.object(dpi, "attach", side_effect=lambda *args: order.append("filter")) as attach, \
                    patch.object(dpi.os, "setgroups", side_effect=lambda _: order.append("groups")), \
                    patch.object(dpi.os, "setgid", side_effect=lambda _: order.append("gid")), \
                    patch.object(dpi.os, "setuid", side_effect=lambda _: order.append("uid")), \
                    patch.object(dpi, "Engine") as engine, \
                    patch.object(dpi.time, "monotonic", side_effect=[0, 2]):
                sock = create.return_value.__enter__.return_value
                sock.bind.side_effect = lambda _: order.append("bind")
                sock.getsockopt.side_effect = lambda *a: order.append("stats") or struct.pack("=II", received, dropped)
                engine.return_value.finish.side_effect = lambda: order.append("finish") or {}
                if missing:
                    engine.side_effect = ValueError()
                result = dpi.collect([KEY], CLIENTS, 1, extended=extended)
                if missing:
                    self.assertEqual(result, {"status": "unavailable", "reason": "ndpi_extended_unavailable"})
                    sock.bind.assert_not_called()
                    continue
                tail = ["stats", "finish"] if extended else ["finish", "stats"]
                self.assertEqual(order, ["filter", "bind", "groups", "gid", "uid"] + tail)
                attach.assert_called_once_with(sock, [KEY] if extended else ())
                sock.bind.assert_called_once_with(("br0", 3 if extended else 0x0800))
                if not extended and dropped:
                    self.assertEqual(result, {"status": "incomplete"})
                else:
                    self.assertEqual(result["status"], "incomplete" if extended and received else "ok")


def verify_arm_export(directory):
    """Optional offline check of the pinned target wheel without executing it."""
    from elftools.elf.elffile import ELFFile

    pack = runpy.run_path(str(SOURCE.parents[1] / "bin/traffic-lab-bundle"))
    files = dict(pack["files"](Path(directory)))
    elf = ELFFile(io.BytesIO(files["_lib_engine.abi3.so"]))
    symbols = elf.get_section_by_name(".dynsym").get_symbol_by_name("ndpi_set_config") or []
    if elf["e_machine"] != "EM_AARCH64" or not any(
            s["st_shndx"] != "SHN_UNDEF" and s["st_info"]["bind"] == "STB_GLOBAL"
            and s["st_info"]["type"] == "STT_FUNC" and s["st_other"]["visibility"] == "STV_DEFAULT"
            for s in symbols):
        raise RuntimeError("pinned ARM64 wheel does not export the public configuration API")
    print("Verified ARM64 wheel exports ndpi_set_config")


def verify_native():
    dist = importlib.metadata.distribution("nfstream")
    if dist.version != "6.6.0":
        raise RuntimeError("expected NFStream 6.6.0")
    native, = (dist.locate_file(f) for f in dist.files
               if f.name.startswith("_lib_engine") and f.suffix == ".so")
    sys.path.insert(0, str(native.parent))
    dpi.self_test()
    dpi.self_test(extended=True)
    opaque = [packet[:28] + b"\x7e\xa9\x63\x7f" + packet[32:] for packet in DATA[:12]]
    for extended, packets, expected in ((False, DATA, {0: "RTP"}), (True, DATA, {0: "STUN.RTP"}),
                                         (True, opaque + DATA[12:], {}),
                                         (True, DATA[:12], {0: "RTP"})):
        engine = dpi.Engine(extended=extended)
        for i, packet in enumerate(packets):
            engine.add(0, packet, 1000 + i * 10)
        unittest.TestCase().assertEqual(engine.finish(), expected)
    print("Native late STUN controls passed")


if __name__ == "__main__":
    if sys.argv[1:2] == ["--arm-wheels"]:
        verify_arm_export(sys.argv[2])
        del sys.argv[1:3]
    if "--native" in sys.argv:
        sys.argv.remove("--native")
        verify_native()
    unittest.main()
