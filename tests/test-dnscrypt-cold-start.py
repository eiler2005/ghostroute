#!/usr/bin/env python3
"""Check the DoH template and optionally observe a fresh process using local SOCKS."""

import argparse
import base64
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler
from pathlib import Path
import selectors
import socket
import ssl
import struct
import subprocess
import tempfile
import time
import tomllib
from urllib.parse import parse_qs, urlsplit


TEMPLATE = (
    Path(__file__).resolve().parents[1]
    / "ansible/roles/dnscrypt_proxy/templates/dnscrypt-proxy.toml.j2"
)
FIXTURE_SERVERS = (
    ("resolver-a", "192.0.2.1", "doh-a.example.invalid"),
    ("resolver-b", "192.0.2.2", "doh-b.example.invalid"),
    ("resolver-c", "", "doh-c.example.invalid"),
)
DNS_QUERY = (
    bytes.fromhex("a1b201000001000000000000")
    + b"\x07fixture\x07example\x03com\x00\x00\x01\x00\x01"
)
DNS_ANSWER = bytes.fromhex("c00c000100010000003c0004") + socket.inet_aton("192.0.2.3")


def load_config(listen, socks_port):
    return TEMPLATE.read_text().replace(
        "{{ dnscrypt_listen }}", listen
    ).replace("{{ singbox_dnscrypt_socks_port }}", str(socks_port))


def check_template():
    config = tomllib.loads(load_config("127.0.0.1:0", 1))
    assert config["listen_addresses"] == ["127.0.0.1:0"]
    assert config["proxy"] == "socks5://127.0.0.1:1"
    assert not config.get("http_proxy")
    assert config["doh_servers"] is True and config["dnscrypt_servers"] is False
    assert config["ipv4_servers"] is True and config["ipv6_servers"] is False
    assert len(set(config["server_names"])) == len(config["server_names"]) == 3
    assert not config.get("static")
    source, = config["sources"].values()
    assert source["cache_file"].endswith("/public-resolvers.md")
    assert source["urls"] and all(url.startswith("https://") for url in source["urls"])
    assert source["minisign_key"] and source["refresh_delay"] > 0


def doh_stamp(address, hostname):
    def field(value):
        encoded = value.encode("ascii")
        return bytes([len(encoded)]) + encoded

    # DoH, no-log property, optional address, empty certificate hash list.
    stamp = struct.pack("<BQ", 2, 2) + field(address) + b"\x00"
    stamp += field(hostname) + field("/dns-query")
    return "sdns://" + base64.urlsafe_b64encode(stamp).decode("ascii").rstrip("=")


def fixture_config(listen, socks_port, bootstrap_port):
    settings = {
        "server_names": repr([name for name, _, _ in FIXTURE_SERVERS]),
        "netprobe_timeout": "0",
        "bootstrap_resolvers": repr([f"127.0.0.1:{bootstrap_port}"]),
        "ignore_system_dns": "true",
    }
    # Use synthetic static stamps in this isolated transport fixture. There is
    # no external source fetch. The deployed config still uses its signed list.
    config = load_config(listen, socks_port).split("\n[sources.", 1)[0]
    lines = [line for line in config.splitlines() if line.partition("=")[0].strip() not in settings]
    lines.extend(f"{key} = {value}" for key, value in settings.items())
    for name, address, hostname in FIXTURE_SERVERS:
        lines.extend([f"[static.{name}]", f"stamp = '{doh_stamp(address, hostname)}'"])
    lines.extend(["[doh_client_x509_auth]", "creds = [{server_name='*', root_ca='fixture.pem'}]"])
    return "\n".join(lines) + "\n"


def socks_destination(connection):
    connection.settimeout(1)
    with connection.makefile("rb") as request:
        version, method_count = request.read(2)
        assert version == 5 and 0 in request.read(method_count)
        connection.sendall(b"\x05\x00")
        version, command, reserved, address_type = request.read(4)
        assert (version, command, reserved) == (5, 1, 0)
        if address_type == 1:
            address = socket.inet_ntoa(request.read(4))
        else:
            assert address_type == 3
            address = request.read(request.read(1)[0]).decode("ascii")
        port, = struct.unpack("!H", request.read(2))
        return address, port


def fixture_tls(directory):
    names = ",".join(f"DNS:{hostname}" for _, _, hostname in FIXTURE_SERVERS)
    subprocess.run([
        "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
        "-subj", "/CN=DoH fixture", "-addext", f"subjectAltName={names}",
        "-addext", "basicConstraints=critical,CA:TRUE",
        "-out", "fixture.pem", "-keyout", "fixture.key",
    ], cwd=directory, check=True, capture_output=True, timeout=5)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(directory / "fixture.pem", directory / "fixture.key")
    return context


class DoHFixture(BaseHTTPRequestHandler):
    def do_GET(self):
        encoded = parse_qs(urlsplit(self.path).query)["dns"][0]
        self.reply(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))

    def do_POST(self):
        self.reply(self.rfile.read(int(self.headers["Content-Length"])))

    def reply(self, query):
        assert urlsplit(self.path).path == "/dns-query"
        question_end = query.index(b"\x00", 12) + 5
        question = query[12:question_end]
        answer = DNS_ANSWER if question.lower() == DNS_QUERY[12:] else b""
        # dnscrypt-proxy checks for NXDOMAIN on a random name at startup.
        flags = 0x8183 if question.endswith(b"\x04test\x08dnscrypt\x00\x00\x02\x00\x01") else 0x8180
        response = query[:2] + struct.pack("!5H", flags, 1, bool(answer), 0, 0) + question + answer
        self.send_response(200)
        self.send_header("Content-Type", "application/dns-message")
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        self.wfile.write(response)

    def log_message(self, _format, *_args):
        pass


def check_cold_start(binary):
    expected = {(address or hostname, 443) for _, address, hostname in FIXTURE_SERVERS}
    with ExitStack() as stack:
        directory = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        socks = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_STREAM))
        dns_tcp = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_STREAM))
        dns_udp = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_DGRAM))
        client = stack.enter_context(socket.socket(socket.AF_INET, socket.SOCK_DGRAM))
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listen_socket:
            listen_socket.bind(("127.0.0.1", 0))
            listen = listen_socket.getsockname()
        client.connect(listen)
        socks.bind(("127.0.0.1", 0))
        dns_tcp.bind(("127.0.0.1", 0))
        dns_udp.bind(dns_tcp.getsockname())
        socks.listen()
        dns_tcp.listen()
        selector = stack.enter_context(selectors.DefaultSelector())
        for endpoint in (socks, dns_tcp, dns_udp, client):
            selector.register(endpoint, selectors.EVENT_READ)

        tls = fixture_tls(directory)
        config = directory / "dnscrypt-proxy.toml"
        config.write_text(fixture_config(
            f"127.0.0.1:{listen[1]}", socks.getsockname()[1], dns_tcp.getsockname()[1]
        ))
        log = stack.enter_context((directory / "dnscrypt-proxy.log").open("w+"))
        process = subprocess.Popen(
            [binary, "-config", str(config)], cwd=directory, stdout=log, stderr=subprocess.STDOUT
        )
        seen = set()
        answered = False
        next_query = 0
        try:
            deadline = time.monotonic() + 8
            while not answered and time.monotonic() < deadline and process.poll() is None:
                if seen == expected and time.monotonic() >= next_query:
                    client.send(DNS_QUERY)
                    next_query = time.monotonic() + 0.1
                for event, _ in selector.select(0.1):
                    if event.fileobj is client:
                        response = client.recv(4096)
                        query_id, flags, _, answer_count = struct.unpack_from("!4H", response)
                        answered = (
                            query_id == int.from_bytes(DNS_QUERY[:2], "big")
                            and flags & 0x800F == 0x8000
                            and answer_count == 1
                            and response.endswith(DNS_ANSWER[-4:])
                        )
                        continue
                    assert event.fileobj is socks, "dnscrypt-proxy contacted plaintext bootstrap DNS"
                    connection, peer = socks.accept()
                    with connection:
                        target = socks_destination(connection)
                        assert target in expected, f"unexpected SOCKS target: {target!r}"
                        # Terminate TLS on the loopback SOCKS socket itself.
                        connection.sendall(b"\x05\x00\x00\x01" + bytes(6))
                        with tls.wrap_socket(connection, server_side=True) as secure_connection:
                            DoHFixture(secure_connection, peer, None)
                        seen.add(target)
            assert seen == expected, f"unexpected SOCKS targets: {seen!r}, expected {expected!r}"
            assert answered, "dnscrypt-proxy returned no usable DoH answer"
            assert all(event.fileobj in (socks, client) for event, _ in selector.select(0)), (
                "dnscrypt-proxy contacted plaintext bootstrap DNS"
            )
        except AssertionError:
            log.seek(0)
            print(log.read())
            raise
        finally:
            process.terminate()
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, help="local dnscrypt-proxy executable")
    args = parser.parse_args()
    check_template()
    print("DoH-only signed-source template check passed")
    if args.binary:
        check_cold_start(args.binary.resolve())
        print("DoH cold start reached SOCKS for all three stamps and answered without plaintext bootstrap")
