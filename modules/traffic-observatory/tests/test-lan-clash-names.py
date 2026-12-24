#!/usr/bin/env python3
"""Fixture and opt-in loopback sing-box tests for the TCP names shadow."""

import http.client
import ipaddress
import json
import os
import runpy
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path
from secrets import token_urlsafe
from unittest.mock import patch


SAMPLER = runpy.run_path(str(Path(__file__).resolve().parents[1] / "router/lan-clash-names.py"))
FETCH = SAMPLER["fetch"]
NOW = 1770000000
CLIENT = "192.0.2.17"
REMOTE = "198.51.100.10"
LEASES = {CLIENT: b"\x00" * 6}
TEST_BINARY = os.getenv("SING_BOX_TEST_BINARY")


def setUpModule():
    original = ipaddress.IPv4Address.is_global
    override = patch.object(ipaddress.IPv4Address, "is_global",
                            property(lambda ip: str(ip) == REMOTE or original.fget(ip)))
    override.start()
    unittest.addModuleCleanup(override.stop)


def connection(**changes):
    return {
        "start": "2026-02-02T02:39:59.702040608Z",
        "metadata": {
            "type": "redirect/redirect-in",
            "network": "tcp",
            "sourceIP": CLIENT,
            "destinationIP": REMOTE,
            "sourcePort": "51985",
            "destinationPort": "443",
            "host": "Service.Example.Invalid.",
            **changes,
        },
    }


def private_file(path, contents):
    with path.open("x") as file:
        path.chmod(0o600)
        file.write(contents)


class FixtureTests(unittest.TestCase):
    def test_exact_tuple_and_rejections(self):
        selected = connection(type=SAMPLER["TPROXY"], sourcePort=52631)
        cases = [
            connection(network="udp"),
            connection(type="redirect/different"),
            connection(sourceIP="192.0.2.18"),
            connection(destinationIP="127.0.0.1"),
            connection(destinationIP="224.0.0.123"),
            connection(destinationIP="2001:db8::1"),
            connection(type=SAMPLER["TPROXY"], destinationPort="53"),
            connection(sourcePort=False),
            connection(destinationPort="65536"),
            connection(sourcePort=51986, host="192.0.2.1"),
            connection(sourcePort=51987, host="https://example.invalid"),
            connection(sourcePort=51988, host="other..example.invalid"),
            connection(sourcePort=51989, host="é.example.invalid"),
            dict(connection(sourcePort=51990), start="2026-02-02T02:40:01Z"),
            dict(connection(sourcePort=51991), start="2026-02-02T02:39:59"),
        ]
        rows = SAMPLER["snapshot_rows"]({"connections": [connection(), selected] + cases}, LEASES, NOW)
        self.assertEqual(rows, tuple(
            (NOW - 1, CLIENT, REMOTE, 443, "tcp", port, "service.example.invalid")
            for port in (51985, 52631)
        ))

    def test_duplicate_flow_rejected_even_when_duplicate_has_no_name(self):
        for duplicate in (connection(), connection(host=""), dict(connection(), start=None)):
            for rows in ([connection(), duplicate], [duplicate, connection()]):
                self.assertEqual(SAMPLER["snapshot_rows"]({"connections": rows}, LEASES, NOW), ())

    def test_record_limit_and_malformed_schema(self):
        for payload in (
            {"connections": [connection()] * (SAMPLER["RECORD_LIMIT"] + 1)},
            {"connections": [connection(), None]},
            {"connections": {}},
        ):
            self.assertEqual(SAMPLER["snapshot_rows"](payload, LEASES, NOW), ())


def selected_udp(**changes):
    return connection(**{"type": SAMPLER["TPROXY"], "network": "udp", **changes})


class SelectedUdpTests(unittest.TestCase):
    def summary(self, *rows):
        return SAMPLER["selected_udp_summary"]({"connections": list(rows)}, LEASES, NOW)

    def test_scoped_counts_never_enter_tcp_names(self):
        rows = [selected_udp(), selected_udp(sourcePort=51986, host=""),
                connection(network="udp"), selected_udp(destinationPort=53),
                selected_udp(destinationPort="8443"), selected_udp(sourceIP="192.0.2.18"),
                selected_udp(destinationIP="127.0.0.1"), selected_udp(sourcePort=True)]
        self.assertEqual(self.summary(*rows, connection()),
                         {"eligible": 2, "with_name": 1, "ambiguous": 0, "unusable": 1})
        self.assertEqual(SAMPLER["snapshot_rows"]({"connections": rows}, LEASES, NOW), ())

    def test_duplicates_cannot_restore_an_ambiguous_tuple(self):
        for other in (selected_udp(host=""), selected_udp(host="other.example.invalid"),
                      dict(selected_udp(), start=None), selected_udp()):
            for pair in ((selected_udp(), other), (other, selected_udp())):
                self.assertEqual(self.summary(*pair, selected_udp()),
                                 {"eligible": 1, "with_name": 0, "ambiguous": 1, "unusable": 0})

    def test_unusable_records_stay_in_denominator(self):
        for row in (selected_udp(host=REMOTE), selected_udp(host="bad..name"),
                    dict(selected_udp(), start=None), dict(selected_udp(), start="2030-01-01T00:00:00Z")):
            self.assertEqual(self.summary(row), {"eligible": 1, "with_name": 0, "ambiguous": 0, "unusable": 1})

    def test_missing_input_is_distinct_from_no_eligible_connections(self):
        self.assertEqual(self.summary(), {"eligible": 0, "with_name": 0, "ambiguous": 0, "unusable": 0})
        for rows in ([selected_udp(), None], [{}], [selected_udp()] * (SAMPLER["RECORD_LIMIT"] + 1)):
            self.assertIsNone(self.summary(*rows))
        for leases, now in (({}, NOW), (CLIENT, NOW), (True, NOW), (LEASES, False),
                            (LEASES, float("nan")), (LEASES, float("inf"))):
            self.assertIsNone(SAMPLER["selected_udp_summary"]({"connections": []}, leases, now))
            probe = SAMPLER["probe_selected_udp"]
            with patch.dict(probe.__globals__, load_config=lambda _: self.fail("unexpected config read")):
                self.assertIsNone(probe(None, leases, now))


class TransportTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.config = Path(directory.name) / "sampler.json"
        self.token_file = Path(directory.name) / "bearer"
        self.bearer = token_urlsafe(24)
        private_file(self.token_file, self.bearer + "\n")

    def config_for(self, port, host="127.0.0.1", token_file=None):
        self.config.unlink(missing_ok=True)
        private_file(self.config, json.dumps({
            "host": host, "port": port, "token_file": str(token_file or self.token_file),
        }))

    def test_private_files_and_numeric_loopback(self):
        for host in ("localhost", "localhost.", "127.1", "::ffff:127.0.0.1", "192.0.2.5"):
            self.config_for(80, host)
            self.assertEqual(FETCH(self.config, LEASES, NOW), ())
        self.config_for(80, "::1")
        self.assertEqual(str(SAMPLER["load_config"](self.config)[0]), "::1")
        self.token_file.chmod(0o640)
        self.assertEqual(FETCH(self.config, LEASES, NOW), ())
        self.token_file.chmod(0o600)
        symlink = self.token_file.with_name("link")
        symlink.symlink_to(self.token_file)
        self.config_for(80, token_file=symlink)
        self.assertEqual(FETCH(self.config, LEASES, NOW), ())
        self.config_for(80)
        self.token_file.write_text(self.bearer + "\r\nAuthorization: Other")
        self.assertEqual(FETCH(self.config, LEASES, NOW), ())

    def query(self, response, *, trickle=False, fetch=FETCH):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            listener.settimeout(2)
            self.config_for(listener.getsockname()[1])
            requests = []

            def serve():
                with listener.accept()[0] as peer:
                    peer.settimeout(2)
                    with peer.makefile("rb") as stream:
                        lines = []
                        for line in stream:
                            if line == b"\r\n":
                                break
                            lines.append(line)
                        requests.append(lines)
                    try:
                        if trickle:
                            for item in response:
                                peer.sendall(bytes([item]))
                                time.sleep(0.02)
                        else:
                            peer.sendall(response)
                    except (BrokenPipeError, ConnectionResetError):
                        pass

            server = threading.Thread(target=serve, daemon=True)
            server.start()
            started = time.monotonic()
            rows = fetch(self.config, LEASES, NOW)
            elapsed = time.monotonic() - started
            server.join(timeout=3)
            self.assertFalse(server.is_alive())
            self.assertTrue(requests and requests[0][0] == b"GET /connections HTTP/1.1\r\n")
            self.assertTrue(f"Authorization: Bearer {self.bearer}\r\n".encode() in requests[0])
            return rows, elapsed

    def test_selected_udp_probe_returns_counts_only(self):
        fetch = SAMPLER["probe_selected_udp"]
        body = json.dumps({"connections": [connection(), selected_udp()]}).encode()
        header = f"HTTP/1.1 200 OK\r\nContent-Length: {len(body)}\r\n\r\n".encode()
        result, _ = self.query(header + body, fetch=fetch)
        self.assertEqual(result, {"eligible": 1, "with_name": 1, "ambiguous": 0, "unusable": 0})
        self.assertIsNone(self.query(b"HTTP/1.1 503 Unavailable\r\n\r\n", fetch=fetch)[0])

    def test_json_response_and_proxy_environment(self):
        body = json.dumps({"connections": [connection()]}).encode()
        content_length = f"Content-Length: {len(body)}\r\n\r\n".encode()
        with patch.dict(os.environ, {"HTTP_PROXY": "http://127.0.0.1:0", "NO_PROXY": ""}):
            rows, _ = self.query(b"HTTP/1.1 200 OK\r\n" + content_length + body)
        self.assertEqual(rows[0], (NOW - 1, CLIENT, REMOTE, 443, "tcp", 51985, "service.example.invalid"))
        with_chunk = (
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"
            + f"{len(body):x}\r\n".encode() + body + b"\r\n0\r\n\r\n"
        )
        self.assertEqual(self.query(with_chunk)[0], rows)

    def test_response_limits_and_status(self):
        for wire in (
            b"HTTP/1.1 302 Found\r\nLocation: /connections\r\n\r\n",
            b"HTTP/1.1 401 Unauthorized\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nX-Fill: " + b"a" * SAMPLER["HEADER_LIMIT"] + b"\r\n\r\n",
            b"HTTP/1.1 200 OK\r\n\r\n" + b"x" * (SAMPLER["BODY_LIMIT"] + 1),
            b'HTTP/1.1 200 OK\r\n\r\n{"connections":[{"metadata":{},"metadata":{}}]}',
        ):
            self.assertEqual(self.query(wire)[0], ())

    def test_deadline_is_absolute(self):
        rows, elapsed = self.query(b"HTTP/1.1 200 OK\r\nX-Fill: " + b"x" * 180, trickle=True)
        self.assertEqual(rows, ())
        self.assertLess(elapsed, SAMPLER["TIME_LIMIT"] + 0.4)


@unittest.skipUnless(TEST_BINARY, "set SING_BOX_TEST_BINARY to a reviewed lab binary with clash_api")
class SingBoxTests(unittest.TestCase):
    def test_authenticated_loopback_api_and_real_tls_sni(self):
        binary = str(Path(TEST_BINARY).resolve())
        version = subprocess.run([binary, "version"], capture_output=True, check=True, timeout=5).stdout
        self.assertRegex(version, rb"(?m)^sing-box version 1\.14\.(?:4|7-ghr-strict)$")
        self.assertRegex(version, rb"(?m)^Tags: (?:\w+,)*with_clash_api(?:,|$)")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bearer = token_urlsafe(24)
            token_file = root / "bearer"
            config = root / "sing-box.json"
            private_file(token_file, bearer)
            with socket.socket() as backend, socket.socket() as api, socket.socket() as inbound:
                for listener in (backend, api, inbound):
                    listener.bind(("127.0.0.1", 0))
                backend.listen()
                backend.settimeout(4)
                api_port, inbound_port = api.getsockname()[1], inbound.getsockname()[1]
                probe = root / "probe.json"
                private_file(probe, json.dumps({
                    "host": "127.0.0.1", "port": api_port, "token_file": str(token_file),
                }))
                private_file(config, json.dumps({
                    "log": {"disabled": True},
                    "inbounds": [{
                        "type": "direct", "tag": "redirect-in", "listen": "127.0.0.1",
                        "listen_port": inbound_port, "override_address": "127.0.0.1",
                        "override_port": backend.getsockname()[1], "network": "tcp",
                    }],
                    "outbounds": [{"type": "direct", "tag": "loopback-only"}],
                    "route": {
                        "rules": [{"inbound": "redirect-in", "action": "sniff", "sniffer": ["tls"]}],
                        "final": "loopback-only",
                    },
                    "experimental": {"clash_api": {
                        "external_controller": f"127.0.0.1:{api_port}", "secret": bearer,
                    }},
                }))
                api.close()
                inbound.close()
                with subprocess.Popen(
                    [binary, "run", "-c", str(config), "-D", directory], cwd=directory,
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                ) as process:
                    try:
                        self.check_live_api(process, api_port, inbound_port, backend, probe)
                    finally:
                        process.terminate()
                        try:
                            process.wait(timeout=3)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait()

    def check_live_api(self, process, api_port, inbound_port, backend, probe):
        deadline = time.monotonic() + 4
        while True:
            self.assertIsNone(process.poll(), "isolated sing-box failed to start")
            unauth = http.client.HTTPConnection("127.0.0.1", api_port, timeout=0.25)
            try:
                unauth.request("GET", "/connections")
                with unauth.getresponse() as response:
                    self.assertEqual(response.status, 401)
                break
            except OSError:
                self.assertLess(time.monotonic(), deadline)
                time.sleep(0.03)
            finally:
                unauth.close()

        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        wrong = http.client.HTTPConnection("127.0.0.1", api_port, timeout=1)
        try:
            wrong.request("GET", "/connections", headers={"Authorization": "Bearer " + token_urlsafe(24)})
            with wrong.getresponse() as response:
                self.assertEqual(response.status, 401)
        finally:
            wrong.close()

        encrypted = ssl.MemoryBIO()
        tls = context.wrap_bio(ssl.MemoryBIO(), encrypted, server_hostname="observed.example.invalid")
        with self.assertRaises(ssl.SSLWantReadError):
            tls.do_handshake()
        hello = encrypted.read()
        with socket.create_connection(("127.0.0.1", inbound_port), timeout=2) as client:
            client.sendall(hello)
            with backend.accept()[0] as peer:
                peer.settimeout(2)
                self.assertTrue(peer.recv(len(hello)).startswith(b"\x16\x03"))
                payload = SAMPLER["request_snapshot"](*SAMPLER["load_config"](probe))
                self.assertEqual(len(payload["connections"]), 1)
                record, = payload["connections"]
                metadata = record["metadata"]
                self.assertEqual(metadata["type"], "direct/redirect-in")
                self.assertEqual(metadata["network"], "tcp")
                self.assertEqual(metadata["sourceIP"], "127.0.0.1")
                self.assertEqual(int(metadata["sourcePort"]), client.getsockname()[1])
                self.assertEqual(metadata["destinationIP"], "127.0.0.1")
                self.assertEqual(int(metadata["destinationPort"]), backend.getsockname()[1])
                self.assertEqual(metadata["host"], "observed.example.invalid")
                self.assertIsNotNone(SAMPLER["tracker_start"](record["start"], time.time()))
                self.assertEqual(FETCH(probe, {"127.0.0.1"}, time.time()), ())
        deadline = time.monotonic() + 2
        while SAMPLER["request_snapshot"](*SAMPLER["load_config"](probe))["connections"]:
            self.assertLess(time.monotonic(), deadline, "closed flow remained in the API snapshot")
            time.sleep(0.03)


if __name__ == "__main__":
    unittest.main()
