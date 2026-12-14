#!/usr/bin/env python3
"""Synthetic Initial datagrams. No customer data or network traffic."""
import ctypes
import ctypes.util
from pathlib import Path
import runpy
import struct
import unittest

helpers = runpy.run_path(str(Path(__file__).with_name("test-lan-flow-hosts.py")))
client, stamp, hosts = (helpers[k] for k in ("client", "stamp", "hosts"))
quic = runpy.run_path(str(helpers["path"].with_name("lan-quic-initial.py")))

# macOS ships an unversioned compatibility stub which aborts on dlopen.
crypto = ctypes.util.find_library("crypto")
if crypto == "/usr/lib/libcrypto.dylib":
    crypto = next((p for p in ("/opt/homebrew/lib/libcrypto.3.dylib",
                               "/usr/local/lib/libcrypto.3.dylib") if Path(p).is_file()), None)

try:
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
except ImportError:
    AESGCM = None


def datagram(version=1, extensions=b"", offset=0, stop=None, sequence=2,
             before=b"", after=b"", greased=False, port=443):
    # Independent high-level AEAD writer, no session traffic.
    template = helpers["packet"](extra=extensions)
    hello = template[45:][offset:stop]
    frame = b"\x06" + struct.pack("!HH", 0x4000 | offset, 0x4000 | len(hello)) + hello
    cid = bytes(range(8))
    hp, key, iv = quic["client_keys"](version, cid)
    first = 0xc3 if version == 1 else 0xd3
    if greased:
        first &= ~0x40
    prefix = struct.pack("!BIB", first, version, 8) + cid + (b"\x00\x01x" if greased else bytes(2))
    length = 1200 - len(prefix) - 2
    prefix += struct.pack("!H", length | 0x4000)
    packet_no = sequence.to_bytes(4, "big")
    nonce = iv[:-1] + bytes([iv[-1] ^ sequence])
    payload = (before + frame + after).ljust(length-20, b"\0")
    body = AESGCM(key).encrypt(nonce, payload, prefix + packet_no)
    mask = Cipher(algorithms.AES(hp), modes.ECB()).encryptor().update(body[:16])
    content = bytes([first ^ (mask[0] & 15)]) + prefix[1:]
    content += bytes(a ^ b for a, b in zip(packet_no, mask[1:5])) + body
    ip = b"\x45\0" + struct.pack("!H", 28+len(content)) + bytes(5) + b"\x11\0\0"
    return ip + template[12:22] + struct.pack("!HHH", port, 8+len(content), 0) + content


class InitialTests(unittest.TestCase):
    def test_byte_identical_retransmission_can_resegment_crypto(self):
        reader = object.__new__(quic["InitialReader"])
        reader.pending = {}
        hello = helpers["packet"]()[45:]
        def part(offset, data):
            return b"\x06" + bytes([offset]) + struct.pack("!H", 0x4000 | len(data)) + data
        for i, chunks in enumerate((
                [(0, hello[:30]), (20, hello[20:])],
                [(20, hello[20:]), (0, hello[:30])],
                [(0, hello[:12]), (34, hello[34:]), (0, hello[:40])])):
            for pos, block in chunks[:-1]:
                self.assertIsNone(reader.assemble(i, part(pos, block)))
            self.assertEqual(reader.assemble(i, part(*chunks[-1])), b"\x16\x03\x03" + helpers["vector"](hello))
        self.assertIsNone(reader.assemble(10, part(0, hello[:30])))
        self.assertIsNone(reader.assemble(10, part(20, b"x" + hello[21:])))
        self.assertIsNone(reader.assemble(10, part(30, hello[30:])))

    def test_fragment_limits_expiry_and_ambiguity(self):
        reader = object.__new__(quic["InitialReader"])
        reader.pending = {}
        msg = helpers["packet"]()[45:]
        head = b"\6\0\4" + msg[:4]
        tail = b"\6\4" + struct.pack("!H", 0x4000 | (len(msg)-4)) + msg[4:]
        self.assertIsNone(reader.assemble(1, tail))
        self.assertIsNone(reader.assemble(2, head))
        self.assertEqual(hosts.server_name(reader.assemble(1, head)), "cdn.example.invalid")
        self.assertIsNone(reader.assemble(2, b"\6\1\1x"))
        self.assertIsNone(reader.assemble(2, tail))
        reader.assemble(3, head)
        reader.pending[3] = (-4, reader.pending[3][1])
        self.assertIsNone(reader.assemble(3, tail))
        for key in range(100):
            reader.assemble(key, head)
        self.assertEqual(len(reader.pending), 64)
        self.assertFalse(quic["fragments"](b"\6\x50\0\1x"))

    def test_rfc9001_appendix_a_public_derivation(self):
        hp, key, iv = quic["client_keys"](1, bytes.fromhex("8394c8f03e515708"))
        self.assertEqual(hp.hex(), "9f50449e04a0e810283a1e9933adedd2")
        self.assertEqual(key.hex(), "1f369613dd76d5467730efcbe3b1a22d")
        self.assertEqual(iv.hex(), "fa044b2f42a3fd3b46fb255c")

    def test_rfc9369_appendix_a_public_derivation(self):
        hp, key, iv = quic["client_keys"](0x6b3343cf, bytes.fromhex("8394c8f03e515708"))
        self.assertEqual(hp.hex(), "45b95e15235d6f45a6b19cbcb0294ba9")
        self.assertEqual(key.hex(), "8b1a0bc121284290a29e0971b5cd045d")
        self.assertEqual(iv.hex(), "91f73e2351d8fa91660e909f")

    def test_kernel_filter_only_requests_supported_initials_or_client_hello(self):
        def setsockopt(_, __, data):
            size, pointer = struct.unpack("@HP", data)
            self.program = list(struct.iter_unpack("=HBBI", ctypes.string_at(pointer, size*8)))

        def run(packet, enabled=True, *, quic_only=False):
            hosts.hello_filter(type("Filter", (), {"setsockopt": staticmethod(setsockopt)})(),
                               enabled, quic_only=quic_only)
            pos = x = acc = 0
            while pos < len(self.program):
                op, yes, no, arg = self.program[pos]
                pos += 1
                if op in (0x20, 0x28, 0x30, 0x48, 0x50):
                    n = {0x20:4, 0x28:2, 0x30:1, 0x48:2, 0x50:1}[op]
                    offset = arg + (x if op in (0x48, 0x50) else 0)
                    if offset+n > len(packet):
                        return 0
                    acc = int.from_bytes(packet[offset:offset+n], "big")
                elif op in (0x15, 0x35, 0x45):
                    hit = {0x15:acc == arg, 0x35:acc >= arg, 0x45:acc & arg}[op]
                    pos += yes if hit else no
                elif op == 0x54:
                    acc &= arg
                elif op == 0x74:
                    acc >>= arg
                elif op == 7:
                    x = acc
                elif op == 6:
                    return arg
                else:
                    self.fail("unexpected filter instruction")
            self.fail("filter did not terminate")

        tcp = helpers["packet"]()
        self.assertEqual(run(tcp), 16469)
        self.assertEqual(run(tcp, quic_only=True), 0)
        for pos in (0, 6, 9, 23, 40, 45):
            data = bytearray(tcp)
            data[pos] ^= 0x20
            self.assertEqual(run(data), 0)
        prefix = tcp[:9] + b"\x11" + tcp[10:24] + struct.pack("!HH", 1208, 0)
        for marker, version in [(0xc3, 1), (0x83, 1), (0xd7, 0x6b3343cf), (0x97, 0x6b3343cf)]:
            data = prefix + struct.pack("!BI", marker, version)
            self.assertEqual(run(data), 4124)
            self.assertEqual(run(data, quic_only=True), 4124)
            self.assertEqual(run(data, False), 0)
            for port in (1, 8443, 65535):
                self.assertEqual(run(data[:22] + struct.pack("!H", port) + data[24:]), 4124)
            for pos in (20, 22):
                self.assertEqual(run(data[:pos] + bytes(2) + data[pos+2:]), 0)
            for length, expected in ((1207, 0), (4104, 4124), (4105, 0)):
                self.assertEqual(run(data[:24] + struct.pack("!H", length) + data[26:]), expected)
            self.assertEqual(run(data[:16] + b"\xe0" + data[17:]), 0)
            for pos in (0, 6, 9, 25, 28, 31):
                modified = bytearray(data)
                modified[pos] ^= 0x20
                self.assertEqual(run(modified), 0)
                self.assertEqual(run(modified, quic_only=True), 0)
            for mask in (0x80, 0x10):
                self.assertEqual(run(data[:28] + bytes([marker ^ mask]) + data[29:]), 0)

    def test_ack_ecn_padding_and_range_checks(self):
        fragments = quic["fragments"]
        frame = b"\6\0\3a\0\0"
        ack = b"\2\x40\x80\x40\x02\2\1\1\2\0\0"
        ecn = b"\3\0\0\0\0\1\x40\x10\0"
        self.assertEqual(fragments(bytes(2000) + ack + frame + ecn + bytes(1000)), {0: b"a\0\0"})
        self.assertFalse(fragments(ack + ecn))
        self.assertFalse(fragments(b"\x40\x02\0\0\0\0" + frame))
        for invalid in [b"\2\0\0\0\1", b"\2\1\0\1\0\0\0", b"\2\4\0\1\0\1\2",
                        b"\2\1\0" + b"\xff"*8 + b"\0", b"\3\0\0\0\0\1\1\x40"]:
            with self.assertRaises(ValueError):
                fragments(frame + invalid)
        for source in (ack, ecn):
            for end in range(1, len(source)):
                with self.assertRaises(ValueError):
                    fragments(frame + source[:end])

    def test_frame_offsets_and_invalid_lengths(self):
        def parse(payload):
            return quic["client_hello"](quic["fragments"](payload) or {})
        tls = helpers["packet"]()[40:]
        msg = tls[5:]
        frame = b"\6\0\4" + msg[:4] + b"\6\4" + struct.pack("!H", 0x4000 | (len(msg)-4)) + msg[4:]
        self.assertEqual(hosts.server_name(parse(frame)), "cdn.example.invalid")
        for bad in [frame[:-1], frame + frame, frame[7:], b"\4" + frame, b"\6\0\x3f"]:
            self.assertIsNone(parse(bad))
        for bad in [b"", b"\x40", b"\xc0" * 7]:
            with self.assertRaises(ValueError):
                quic["varint"](bad, 0)

    @unittest.skipUnless(AESGCM and crypto, "needs independent AES-GCM test writer")
    def test_authenticated_initial_on_alternate_port(self):
        reader = quic["InitialReader"](crypto)
        def read(data):
            return hosts.host_event(data, {client}, stamp, reader)
        for version in (1, 0x6b3343cf):
            metadata = dict(version=version, before=b"\0\2\5\0\1\0\0\1", after=b"\3" + bytes(7),
                            greased=True, port=8443)
            data = datagram(**metadata)
            self.assertEqual(read(data), (stamp, client, helpers["remote"], 8443, "udp", 23456, "cdn.example.invalid"))
            self.assertIsNone(read(datagram(extensions=b"\xfe\x0d\0\0", **metadata)))
            self.assertIsNone(read(datagram(version, after=b"\2\0\0\0\1")))
            self.assertIsNone(read(data[:28] + bytes([data[28] ^ 0x40]) + data[29:]))
            self.assertIsNone(read(data[:16] + b"\xe0" + data[17:]))
            self.assertIsNone(read(data[:22] + bytes(2) + data[24:]))
            self.assertIsNone(read(datagram(version, port=444, stop=28)))
            self.assertIsNone(read(datagram(version, port=445, offset=28)))
        tcp = helpers["packet"]()
        self.assertIsNone(read(tcp[:22] + struct.pack("!H", 8443) + tcp[24:]))

    @unittest.skipUnless(AESGCM and crypto, "needs independent AES-GCM test writer")
    def test_v1_v2_authentication_and_rejected_names(self):
        reader = quic["InitialReader"](crypto)
        def read(packet):
            return hosts.host_event(packet, {client}, stamp, reader)
        for version in [1, 0x6b3343cf]:
            packet = datagram(version)
            self.assertEqual(read(packet), (stamp, client, helpers["remote"], 443, "udp", 23456, "cdn.example.invalid"))
            self.assertIsNone(hosts.host_event(packet, {client}, stamp))
            self.assertIsNone(hosts.host_event(packet, set(), stamp, reader))
            self.assertIsNone(read(datagram(version, b"\xfe\x0d\0\0")))
            first = datagram(version, stop=28, sequence=3)
            last = datagram(version, offset=28, sequence=4)
            self.assertIsNone(read(first))
            self.assertIsNone(read(last[:20] + b"\0\1" + last[22:]))  # different client port
            self.assertEqual(read(last)[-1], "cdn.example.invalid")
            for pos in [2, 6, 9, 24, 28, 29, 33, 35, 44, 49, 80, len(packet)-1]:
                damaged = bytearray(packet)
                damaged[pos] ^= 0x20
                self.assertIsNone(read(bytes(damaged)))
            for end in range(len(packet)):
                self.assertIsNone(read(packet[:end]))


if __name__ == "__main__":
    unittest.main()
