#!/usr/bin/env python3
"""One local, private Linux socket ownership observation. See docs/local-processes.md."""
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import resource
import signal
import socket
import stat
import struct
import sys
import time

MAX_INPUT, MAX_ROWS, MAX_PIDS, MAX_FDS = 32768, 4096, 4096, 65536
MAX_SECONDS = 5


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError
    return result


def request(line):
    if len(line) > MAX_INPUT or not line.endswith(b"\n"):
        raise ValueError
    data = json.loads(line.decode("utf-8"), object_pairs_hook=unique)
    if not isinstance(data, dict) or set(data) - {"key", "roles"}:
        raise ValueError
    if not re.fullmatch("[0-9a-f]{64}", data["key"]):
        raise ValueError
    key = bytes.fromhex(data["key"])
    roles = data.get("roles", {})
    if len(set(key)) < 16 or not isinstance(roles, dict) or len(roles) > 64:
        raise ValueError
    for path, role in roles.items():
        if (not path.startswith("/") or path.startswith("//") or os.path.normpath(path) != path
                or not path.isprintable() or not re.fullmatch("[a-z][a-z0-9_]{0,31}", role)):
            raise ValueError
    return key, roles


def flow_token(key, flow):
    message = b"ghostroute-flow-v1\0" + struct.pack("!B4sH4sH", *flow)
    return hmac.new(key, message, hashlib.sha256).hexdigest()


def endpoint(field):
    if not re.fullmatch(rb"[0-9A-Fa-f]{8}:[0-9A-Fa-f]{4}", field):
        raise ValueError
    return int(field[:8], 16).to_bytes(4, sys.byteorder), int(field[9:], 16)


def sockets(root):
    rows, seen, duplicate = {}, set(), set()
    uncertain_udp = set()
    total = excluded = 0
    for table, proto in (("tcp", 6), ("udp", 17)):
        with (root / "net" / table).open("rb") as source:
            if source.readline(1024).split()[:2] != [b"sl", b"local_address"]:
                raise ValueError
            while True:
                line = source.readline(1024)
                if not line:
                    break
                total += 1
                if total > MAX_ROWS or not line.endswith(b"\n"):
                    raise ValueError
                fields = line.split()
                local, peer = endpoint(fields[1]), endpoint(fields[2])
                uid, inode = int(fields[7]), int(fields[9])
                if inode in seen:
                    duplicate.add(inode)
                seen.add(inode)
                # TCP ESTABLISHED or UDP connected to one specific peer.
                if (fields[3] != b"01" or not local[1] or not peer[1]
                        or bytes(4) in (local[0], peer[0])):
                    if proto == 17:
                        uncertain_udp.add(local)
                    excluded += 1
                    continue
                flow = (proto, *local, *peer)
                rows[flow] = None if flow in rows or inode <= 0 else (inode, uid)
    for flow, identity in rows.items():
        # A wildcard/sendto socket sharing the port could have sent the same packet.
        if (identity and identity[0] in duplicate) or (flow[0] == 17 and
                (flow[1:3] in uncertain_udp or (bytes(4), flow[2]) in uncertain_udp)):
            rows[flow] = None
    return rows, excluded


def birth(pid):
    # The comm field can itself contain spaces, line breaks and parentheses.
    with (pid / "stat").open("rb") as source:
        return int(source.read(4096).rsplit(b") ", 1)[1].split()[19])


def namespaces(pid):
    return os.readlink(pid / "ns/net"), os.readlink(pid / "ns/mnt")


def identity(pid, start, scope):
    if namespaces(pid) != scope:
        return None
    with (pid / "status").open("rb") as source:
        match = re.search(rb"^Uid:\s+(\d+)\s+\1\s+\1\s+\1$", source.read(4096), re.M)
    exe = pid / "exe"
    path = os.readlink(exe)
    if (not match or not path.startswith("/") or path.endswith(" (deleted)")
            or path.startswith("/memfd:") or len(path) > 4096):
        return None
    info = exe.stat()
    if not stat.S_ISREG(info.st_mode) or start <= 0 or start != birth(pid):
        return None
    return int(match[1]), pid.name, start, info.st_dev, info.st_ino, path


def processes(root):
    with os.scandir(root) as entries:
        for entry in entries:
            if entry.name.isdecimal():
                yield Path(entry.path)


def owners(root, wanted):
    found = {}
    if not wanted:
        return found
    scope = namespaces(root / "self")
    pids = fds = 0
    for pid in processes(root):
        pids += 1
        if pids > MAX_PIDS:
            raise ValueError
        held = set()
        try:
            start = birth(pid)
            with os.scandir(pid / "fd") as files:
                for descriptor in files:
                    fds += 1
                    if fds > MAX_FDS:
                        raise ValueError
                    try:
                        match = re.fullmatch(r"socket:\[(\d+)\]", os.readlink(descriptor.path))
                    except FileNotFoundError:  # Descriptor closed while listed.
                        continue
                    if match and int(match[1]) in wanted:
                        held.add(int(match[1]))
            if not held:
                continue
            owner = identity(pid, start, scope)
        except FileNotFoundError:  # Process disappeared or changed during the scan.
            owner = None
        for inode in held:
            found[inode] = None if inode in found else owner
    return found


def observe(root, key, allow):
    started, tick = time.time(), time.monotonic()
    before, _ = sockets(root)
    wanted = {row[0] for row in before.values() if row}
    first, last = owners(root, wanted), owners(root, wanted)
    after, excluded = sockets(root)
    flows, roles, tokens = {}, {}, {}
    for flow, row in after.items():
        if not row or row != before.get(flow):
            continue
        inode, uid = row
        owner = first.get(inode)
        if not owner or owner != last.get(inode) or owner[0] != uid:
            continue
        path = owner[-1]
        if path not in tokens:
            message = b"ghostroute-process-v1\0" + os.fsencode(path)
            tokens[path] = hmac.new(key, message, hashlib.sha256).hexdigest()
        flows[flow_token(key, flow)] = tokens[path]
        if path in allow:
            roles[tokens[path]] = allow[path]
    ended = time.time()
    if not 0 <= ended - started <= MAX_SECONDS or time.monotonic() - tick > MAX_SECONDS:
        raise TimeoutError
    return dict(schema_version=1, status="ok", started_at=int(started), ended_at=int(ended),
                flows=flows, roles=roles, unknown=len(before.keys() | after.keys()) - len(flows),
                excluded=excluded)


def private_stream(fd):
    mode = os.fstat(fd).st_mode
    if stat.S_ISFIFO(mode):
        return True
    if stat.S_ISSOCK(mode):
        # Some sshd builds use a local socketpair instead of a pipe.
        with socket.socket(fileno=os.dup(fd)) as stream:
            return stream.family == socket.AF_UNIX and not stream.getsockname() and not stream.getpeername()
    return False


def guard(root):
    if (sys.platform != "linux" or len(sys.argv) != 1
            or not all(private_stream(fd) for fd in (0, 1))):
        raise ValueError
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    soft, hard = resource.getrlimit(resource.RLIMIT_AS)
    limit = min(value for value in (soft, hard, 80 << 20) if value != resource.RLIM_INFINITY)
    resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
    with (root / "self/mountinfo").open("rb") as mounts:
        for line in mounts:
            if b" - proc " in line and b"hidepid=" in line:
                raise ValueError
    with (root / "swaps").open("rb") as swaps:
        if not swaps.readline(1024).startswith(b"Filename"):
            raise ValueError
        if swaps.read(1):
            import ctypes
            if ctypes.CDLL(None).mlockall(3):  # MCL_CURRENT | MCL_FUTURE
                raise OSError


def timeout(*_):
    raise TimeoutError


def main():
    root = Path("/proc")
    started = int(time.time())
    try:
        signal.signal(signal.SIGALRM, timeout)
        signal.alarm(MAX_SECONDS)
        guard(root)
        result = observe(root, *request(sys.stdin.buffer.readline(MAX_INPUT + 1)))
    except Exception:  # A traceback may contain a private path or request text.
        result = dict(schema_version=1, status="unavailable", started_at=started, ended_at=int(time.time()),
                      flows={}, roles={}, unknown=0, excluded=0)
    finally:
        signal.alarm(0)
    print(json.dumps(result, separators=(",", ":")))
    return int(result["status"] != "ok")


if __name__ == "__main__":
    sys.exit(main())
