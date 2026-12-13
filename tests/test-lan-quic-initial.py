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


def datagram(version=1, extensions=b"", offset=0, stop=None, sequence=2):
    # Independent high-level AEAD writer, no session traffic.
    template = helpers["packet"](extra=extensions)
    hello = template[45:][offset:stop]
    frame = b"\x06" + struct.pack("!HH", 0x4000 | offset, 0x4000 | len(hello)) + hello
    cid = bytes(range(8))
    hp, key, iv = quic["client_keys"](version, cid)
    first = 0xc3 if version == 1 else 0xd3
    prefix = struct.pack("!BIB", first, version, 8) + cid + bytes(2)
    length = 1200 - len(prefix) - 2
    prefix += struct.pack("!H", length | 0x4000)
    packet_no = sequence.to_bytes(4, "big")
    nonce = iv[:-1] + bytes([iv[-1] ^ sequence])
    body = AESGCM(key).encrypt(nonce, frame.ljust(length-20, b"\0"), prefix + packet_no)
    mask = Cipher(algorithms.AES(hp), modes.ECB()).encryptor().update(body[:16])
    content = bytes([first ^ (mask[0] & 15)]) + prefix[1:]
    content += bytes(a ^ b for a, b in zip(packet_no, mask[1:5])) + body
    ip = b"\x45\0" + struct.pack("!H", 28+len(content)) + bytes(5) + b"\x11\0\0"
    return ip + template[12:24] + struct.pack("!HH", 8+len(content), 0) + content


class InitialTests(unittest.TestCase):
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

    def test_kernel_filter_only_requests_supported_initials_or_client_hello(self):
        def setsockopt(_, __, data):
            size, pointer = struct.unpack("@HP", data)
            self.program = list(struct.iter_unpack("=HBBI", ctypes.string_at(pointer, size*8)))

        def run(packet, enabled=True):
            hosts.hello_filter(type("Filter", (), {"setsockopt": staticmethod(setsockopt)})(), enabled)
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
        for pos in (0, 6, 9, 23, 40, 45):
            data = bytearray(tcp)
            data[pos] ^= 0x20
            self.assertEqual(run(data), 0)
        prefix = tcp[:9] + b"\x11" + tcp[10:24] + struct.pack("!HH", 1208, 0)
        for marker, version in [(0xc3, 1), (0xd7, 0x6b3343cf)]:
            data = prefix + struct.pack("!BI", marker, version)
            self.assertEqual(run(data), 4124)
            self.assertEqual(run(data, False), 0)
            for pos in (0, 6, 9, 23, 25, 28, 31):
                modified = bytearray(data)
                modified[pos] ^= 0x20
                self.assertEqual(run(modified), 0)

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
            for pos in [2, 6, 9, 23, 24, 28, 29, 33, 35, 44, 49, 80, len(packet)-1]:
                damaged = bytearray(packet)
                damaged[pos] ^= 0x20
                self.assertIsNone(read(bytes(damaged)))
            for end in range(len(packet)):
                self.assertIsNone(read(packet[:end]))


if __name__ == "__main__":
    unittest.main()
