#!/usr/bin/env python3
import runpy
import socket
import struct
import tempfile
import threading
import unittest
from pathlib import Path

probe = runpy.run_path(str(Path(__file__).resolve().parents[1] / "router/reality-kex-probe.py"))
server_group = probe["server_group"]


def record(message):
    return b"\x16\x03\x03" + struct.pack("!H", len(message)) + message


def hello(group, retry=False):
    nonce = probe["HELLO_RETRY_RANDOM"] if retry else b"r" * 32
    share = struct.pack("!H", group)
    if not retry:
        share += b"\x00\x01x"
    extension = struct.pack("!HH", 51, len(share)) + share
    body = b"\x03\x03" + nonce + b"\x00\x13\x01\x00" + struct.pack("!H", len(extension)) + extension
    return b"\x02" + len(body).to_bytes(3, "big") + body


class ObservationTests(unittest.TestCase):
    def test_defers_a_probe_on_memory_or_io_pressure(self):
        ready = probe["resource_ready"]
        disk_pressure = "procs_blocked 42\n"
        normal = "procs_blocked 0\n"
        self.assertFalse(ready("MemAvailable: 30000 kB\n", normal, 60000000))
        self.assertFalse(ready("MemAvailable: 400000 kB\n", disk_pressure, 60000000))
        self.assertFalse(ready("MemAvailable: 400000 kB\n", "", 60000000))
        self.assertTrue(ready("MemAvailable: 400000 kB\n", normal, 60000000))

    def test_distinguishes_hybrid_from_classical(self):
        self.assertEqual(server_group(record(hello(4588))), "X25519MLKEM768")
        self.assertEqual(server_group(record(hello(29))), "X25519")

    def test_staged_probe_keeps_the_memory_and_io_floor(self):
        ready = probe["resource_ready"]
        memory = "MemAvailable: 153600 kB\n"
        self.assertTrue(ready(memory, "procs_blocked 0\n", 0))
        self.assertFalse(ready(memory, "procs_blocked 0\n", 1))
        self.assertFalse(ready(memory, "procs_blocked 5\n", 0))

    def test_staged_probe_requires_a_dedicated_tmp_binary(self):
        staged = probe["staged_engine"]
        with tempfile.TemporaryDirectory(dir="/tmp") as folder:
            engine = Path(folder) / "sing-box-probe"
            engine.touch()
            self.assertEqual(staged(engine), engine.resolve())
            stock_name = Path(folder) / "sing-box"
            stock_name.touch()
            with self.assertRaises(ValueError):
                staged(stock_name)
            outside = Path(folder) / "outside-probe"
            outside.symlink_to("/etc/hosts")
            with self.assertRaises(ValueError):
                staged(outside)

    def test_reads_split_record_and_ignores_retry(self):
        final = hello(4588)
        wire = record(hello(4588, retry=True)) + record(final[:10]) + record(final[10:])
        self.assertIsNone(server_group(wire[:-1]))
        self.assertEqual(server_group(wire), "X25519MLKEM768")

    def test_incomplete_or_plaintext_stays_unclassified(self):
        self.assertIsNone(server_group(record(hello(4588)[:-1])))
        self.assertIsNone(server_group(b"HTTP/1.1 200 OK\r\n\r\n"))

    def run_relay(self, group, require_hybrid):
        response = record(hello(group))
        observed = []
        with socket.socket() as upstream, socket.socket() as listener:
            for server in (upstream, listener):
                server.bind(("127.0.0.1", 0))
                server.listen(1)
                server.settimeout(3)

            def upstream_reply():
                with upstream.accept()[0] as peer:
                    peer.recv(8)
                    peer.sendall(response[:9])
                    peer.sendall(response[9:])

            origin = threading.Thread(target=upstream_reply, daemon=True)
            relay = threading.Thread(target=probe["relay"], args=(listener, upstream.getsockname(), observed, require_hybrid), daemon=True)
            origin.start()
            relay.start()
            with socket.create_connection(listener.getsockname(), timeout=3) as client:
                client.sendall(b"canary")
                with client.makefile("rb") as stream:
                    forwarded = stream.read(len(response))
            origin.join(timeout=3)
            relay.join(timeout=3)
        return forwarded, observed

    def test_loopback_relay_reports_its_own_server_hello(self):
        self.assertEqual(self.run_relay(4588, False), (record(hello(4588)), ["X25519MLKEM768"]))

    def test_strict_relay_forwards_hybrid_and_rejects_classical(self):
        self.assertEqual(self.run_relay(4588, True), (record(hello(4588)), ["X25519MLKEM768"]))
        self.assertEqual(self.run_relay(29, True), (b"", ["X25519"]))


if __name__ == "__main__":
    unittest.main()
