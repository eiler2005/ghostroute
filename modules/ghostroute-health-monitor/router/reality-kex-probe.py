#!/opt/bin/python3
"""Observe the negotiated TLS group of an authenticated, isolated REALITY request."""

import argparse
import copy
import errno
import fcntl
import json
import os
import select
import shutil
import signal
import socket
import struct
import ssl
import subprocess
import tempfile
import threading
import time
from pathlib import Path

ROLES = ("reality-out", "sensitive-out", "reality-out-d")
CANARY = "example.com"
GROUPS = {29: "X25519", 4588: "X25519MLKEM768"}
HELLO_RETRY_RANDOM = bytes.fromhex("cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c")


def server_group(records):
    """Return a final ServerHello key share from complete TLS records, if present."""
    data = bytes(records)
    handshake = bytearray()
    while len(data) >= 5:
        size = int.from_bytes(data[3:5], "big")
        if len(data) < size + 5:
            break
        if data[0] == 22:
            handshake.extend(data[5:5 + size])
        data = data[5 + size:]
    while len(handshake) >= 4:
        length = int.from_bytes(handshake[1:4], "big")
        if len(handshake) < length + 4:
            break
        kind = handshake[0]
        body = handshake[4:4 + length]
        del handshake[:4 + length]
        if kind != 2 or len(body) < 38 or body[2:34] == HELLO_RETRY_RANDOM:
            continue
        start = 38 + body[34]
        if start + 2 > len(body):
            continue
        length = int.from_bytes(body[start:start + 2], "big")
        ext = body[start + 2:]
        if len(ext) != length:
            continue
        while len(ext) >= 4:
            tag, length = struct.unpack_from("!HH", ext)
            if len(ext) < length + 4:
                break
            value = ext[4:4 + length]
            ext = ext[4 + length:]
            if tag == 51 and len(value) >= 4:
                group, key_size = struct.unpack_from("!HH", value)
                if key_size and len(value) == key_size + 4:
                    return GROUPS.get(group, f"group-{group}")
    return None


def relay(listener, target, observed, require_hybrid=False, connection=None):
    with listener:
        try:
            client, _ = listener.accept()
            if connection is not None:
                connection.append("downstream-connected")
            with client, socket.create_connection(target, timeout=6) as server:
                if connection is not None:
                    connection.append("upstream-connected")
                client.settimeout(8)
                server.settimeout(8)
                sample = bytearray()
                deadline = time.monotonic() + 22
                approved = not require_hybrid
                while time.monotonic() < deadline:
                    ready, _, _ = select.select([client, server], [], [], 1)
                    for peer in ready:
                        chunk = peer.recv(8192)
                        if not chunk:
                            return
                        if peer is server and not observed:
                            if len(sample) + len(chunk) > 32768:
                                if not approved:
                                    return
                            else:
                                sample.extend(chunk)
                                group = server_group(sample)
                                if group is not None:
                                    observed.append(group)
                                if not approved:
                                    if group is None:
                                        continue
                                    if group != "X25519MLKEM768":
                                        return
                                    approved = True
                                    chunk = bytes(sample)
                        (client if peer is server else server).sendall(chunk)
        except OSError:
            return


def authenticated_https(port):
    with socket.create_connection(("127.0.0.1", port), timeout=12) as raw:
        with raw.makefile("rb") as response:
            raw.sendall(b"\x05\x01\x00")
            if response.read(2) != b"\x05\x00":
                return False
            host = CANARY.encode("ascii")
            raw.sendall(b"\x05\x01\x00\x03" + bytes([len(host)]) + host + b"\x01\xbb")
            reply = response.read(4)
            if len(reply) != 4 or reply[:3] != b"\x05\x00\x00":
                return False
            length = {1: 4, 4: 16}.get(reply[3])
            if reply[3] == 3:
                size = response.read(1)
                length = size[0] if size else None
            if length is None or len(response.read(length + 2)) != length + 2:
                return False
        context = ssl.create_default_context()
        with context.wrap_socket(raw, server_hostname=CANARY) as secured:
            secured.sendall(b"GET / HTTP/1.1\r\nHost: " + host + b"\r\nConnection: close\r\n\r\n")
            with secured.makefile("rb") as response:
                header = response.readline(1024)
                return header.startswith(b"HTTP/1.1 200 ") and b"Example Domain" in response.read(32768)


def resource_ready(memory_info, cpu_info, binary_size):
    fields = dict(line.split(":", 1) for line in memory_info.splitlines() if ":" in line)
    available = int(fields.get("MemAvailable", "0").split()[0]) * 1024
    blocked = next((int(line.split()[1]) for line in cpu_info.splitlines()
                    if line.startswith("procs_blocked ")), None)
    return blocked is not None and blocked <= 4 and available >= 150 * 1024 * 1024 + binary_size


def staged_engine(binary):
    binary = Path(binary).resolve(strict=True)
    if not binary.is_relative_to(Path("/tmp").resolve()) or binary.name == "sing-box" or not binary.is_file():
        raise ValueError("The staged probe requires a dedicated executable under /tmp")
    return binary


def probe(outbound, binary, require_hybrid=False, use_staged_binary=False):
    tag = outbound["tag"]
    tls = outbound.get("tls", {})
    if not tls.get("reality", {}).get("enabled") or not tls.get("server_name") or outbound.get("detour"):
        raise ValueError("Only direct REALITY outbounds with an explicit server name are supported")
    binary = staged_engine(binary) if use_staged_binary else Path(binary).resolve(strict=True)
    copy_reserve = 0 if use_staged_binary else binary.stat().st_size
    if not resource_ready(Path("/proc/meminfo").read_text(), Path("/proc/stat").read_text(), copy_reserve):
        return {"role": tag, "group": None, "authenticated_https": False, "failure": "router-resource-pressure"}
    target = (outbound["server"], outbound["server_port"])
    observed = []
    connection = []
    with socket.socket() as listener, tempfile.TemporaryDirectory(prefix="ghostroute-reality-kex-", dir="/tmp") as directory:
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        listener.settimeout(18)
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            socks_port = reservation.getsockname()[1]
        candidate = copy.deepcopy(outbound)
        candidate.update(server="127.0.0.1", server_port=listener.getsockname()[1])
        path = Path(directory) / "probe.json"
        if use_staged_binary:
            engine_binary = binary
        else:
            engine_binary = Path(directory) / "sing-box-pq-probe"
            try:
                os.link(binary, engine_binary)
            except OSError as exc:
                if exc.errno not in (errno.EXDEV, errno.EPERM, errno.EOPNOTSUPP):
                    raise
                shutil.copy2(binary, engine_binary)
        path.write_text(json.dumps({
            "log": {"disabled": True},
            "inbounds": [{"type": "socks", "tag": "probe-in", "listen": "127.0.0.1", "listen_port": socks_port}],
            "outbounds": [candidate],
            "route": {"final": tag},
        }))
        checked = subprocess.run([str(engine_binary), "check", "-c", str(path)], stdin=subprocess.DEVNULL,
                                 capture_output=True, timeout=10)
        if checked.returncode:
            message = checked.stderr.lower()
            kinds = (b"unknown field", b"legacy", b"not included", b"unknown transport", b"unsupported", b"permission denied",
                     b"invalid", b"no space", b"panic", b"glibc", b"reality", b"grpc")
            failure = next((kind.decode("ascii") for kind in kinds if kind in message), "engine-config")
            if checked.returncode < 0:
                failure = f"engine-signal-{abs(checked.returncode)}"
            return {"role": tag, "group": None, "authenticated_https": False, "failure": failure}
        with subprocess.Popen([str(engine_binary), "run", "-c", str(path)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL) as engine:
            worker = threading.Thread(target=relay, args=(listener, target, observed, require_hybrid, connection), daemon=True)
            try:
                for _ in range(50):
                    if engine.poll() is not None:
                        break
                    try:
                        with socket.create_connection(("127.0.0.1", socks_port), timeout=.2):
                            break
                    except OSError:
                        time.sleep(.1)
                else:
                    raise TimeoutError("Isolated SOCKS listener is unavailable")
                if engine.poll() is not None:
                    raise RuntimeError("Isolated engine exited")
                worker.start()
                try:
                    accepted = authenticated_https(socks_port)
                    failure = None if accepted else "socks-or-http"
                except ssl.SSLError:
                    accepted, failure = False, "tls"
                except OSError:
                    accepted, failure = False, "network"
                return {"role": tag, "group": observed[0] if observed else None,
                        "hybrid_required_in_probe": require_hybrid,
                        "connection": connection[-1] if connection else "no-outbound-connection",
                        "failure": failure, "authenticated_https": accepted}
            finally:
                if engine.poll() is None:
                    engine.terminate()
                    try:
                        engine.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        engine.kill()
                if worker.ident is not None:
                    worker.join(timeout=3)


def main():
    def interrupted(_signal, _frame):
        raise InterruptedError("Probe stopped")

    signal.signal(signal.SIGTERM, interrupted)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("role", choices=ROLES)
    parser.add_argument("--binary", default="/opt/bin/sing-box")
    parser.add_argument("--use-staged-binary", action="store_true",
                        help="Use a dedicated binary already staged in /tmp without a second copy")
    parser.add_argument("--require-hybrid", action="store_true",
                        help="Fail closed in the isolated relay before forwarding a non-hybrid ServerHello")
    args = parser.parse_args()
    try:
        with Path("/tmp/ghostroute-egress-emergency.lock").open("a") as lease:
            fcntl.flock(lease, fcntl.LOCK_SH | fcntl.LOCK_NB)
            if Path("/opt/etc/ghostroute-egress-emergency/transition.json").exists():
                parser.exit(2, "Emergency egress transition is pending\n")
            source = json.loads(Path("/opt/etc/sing-box/config.json").read_text())
            candidate = next((entry for entry in source["outbounds"] if entry.get("tag") == args.role), None)
            if candidate is None:
                parser.exit(2, "Requested role is unavailable\n")
            result = probe(candidate, args.binary, args.require_hybrid, args.use_staged_binary)
    except BlockingIOError:
        parser.exit(2, "Emergency egress transition holds the lock\n")
    except PermissionError:
        parser.exit(2, "Isolated candidate cannot be executed\n")
    except (ValueError, OSError, RuntimeError, subprocess.SubprocessError):
        parser.exit(2, "Isolated proof could not complete\n")
    print(json.dumps(result))
    return 0 if result["authenticated_https"] and result["group"] is not None else 1


if __name__ == "__main__":
    raise SystemExit(main())
