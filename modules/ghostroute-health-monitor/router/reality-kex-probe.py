#!/opt/bin/python3
"""Observe the negotiated TLS group of an authenticated, isolated REALITY request."""

import argparse
import copy
import fcntl
import json
import select
import shutil
import signal
import socket
import struct
import subprocess
import tempfile
import threading
import time
from pathlib import Path

ROLES = ("reality-out", "sensitive-out", "reality-out-d")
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


def relay(listener, target, observed):
    with listener:
        try:
            client, _ = listener.accept()
            with client, socket.create_connection(target, timeout=6) as server:
                client.settimeout(8)
                server.settimeout(8)
                sample = bytearray()
                deadline = time.monotonic() + 22
                while time.monotonic() < deadline:
                    ready, _, _ = select.select([client, server], [], [], 1)
                    for peer in ready:
                        chunk = peer.recv(8192)
                        if not chunk:
                            return
                        if peer is server and not observed and len(sample) < 32768:
                            sample.extend(chunk)
                            group = server_group(sample)
                            if group is not None:
                                observed.append(group)
                        (client if peer is server else server).sendall(chunk)
        except OSError:
            return


def probe(outbound, binary):
    tag = outbound["tag"]
    tls = outbound.get("tls", {})
    if not tls.get("reality", {}).get("enabled") or not tls.get("server_name") or outbound.get("detour"):
        raise ValueError("Only direct REALITY outbounds with an explicit server name are supported")
    target = (outbound["server"], outbound["server_port"])
    observed = []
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
        engine_binary = Path(directory) / "sing-box-pq-probe"
        shutil.copy2(binary, engine_binary)
        path.write_text(json.dumps({
            "log": {"disabled": True},
            "inbounds": [{"type": "socks", "tag": "probe-in", "listen": "127.0.0.1", "listen_port": socks_port}],
            "outbounds": [candidate],
            "route": {"final": tag},
        }))
        with subprocess.Popen([str(engine_binary), "run", "-c", str(path)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL) as engine:
            worker = threading.Thread(target=relay, args=(listener, target, observed), daemon=True)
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
                response = subprocess.run(
                    ["curl", "--silent", "--fail", "--connect-timeout", "6", "--max-time", "14", "--max-filesize", "32768",
                     "--socks5-hostname", f"127.0.0.1:{socks_port}", "https://example.com/"],
                    capture_output=True, timeout=17,
                )
                return {"role": tag, "group": observed[0] if observed else None,
                        "authenticated_https": response.returncode == 0 and b"Example Domain" in response.stdout}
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
            result = probe(candidate, args.binary)
    except BlockingIOError:
        parser.exit(2, "Emergency egress transition holds the lock\n")
    except (ValueError, OSError, RuntimeError, subprocess.SubprocessError):
        parser.exit(2, "Isolated proof could not complete\n")
    print(json.dumps(result))
    return 0 if result["authenticated_https"] and result["group"] is not None else 1


if __name__ == "__main__":
    raise SystemExit(main())
