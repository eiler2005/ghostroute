#!/opt/bin/python3
"""Short, filtered STUN Binding observation in a disposable child. No byte accounting."""
import ctypes
from ipaddress import IPv4Address
import os
import resource
import socket
import struct
import time

HEADER_SIZE = 48  # IPv4 + UDP + STUN. Never copy attributes or data.
COOKIE = 0x2112A442
MAX_PACKETS = 256
ETH_P_ALL = 3
SKF_AD_PROTOCOL = 0xfffff000


def _tuples(keys):
    lookup = {}
    for slot, (client, remote, dport, proto, sport) in enumerate(keys):
        left, right = IPv4Address(client), IPv4Address(remote)
        if (proto != "udp" or client != str(left) or remote != str(right) or left == right
                or any(addr.is_loopback or addr.is_multicast or addr.is_unspecified
                       or addr.is_reserved or addr.is_link_local for addr in (left, right))
                or not all(isinstance(p, str) and p == str(int(p))
                           and 0 < int(p) <= 65535 and int(p) != 53 for p in (sport, dport))):
            raise ValueError
        for direction, (src, dst, a, b) in enumerate(((left, right, sport, dport),
                                                      (right, left, dport, sport))):
            key = int(src), int(dst), int(a) << 16 | int(b)
            if key in lookup:
                raise ValueError
            lookup[key] = slot, direction
    return lookup


def _program(lookup):
    # SOCK_DGRAM starts at the IP header. First check kernel protocol, no
    # options or fragments, UDP, cookie, Binding request or success response.
    reject = (0x06, 0, 0, 0)
    code = [
        (0x20, 0, 0, SKF_AD_PROTOCOL), (0x15, 1, 0, 0x0800), reject,
        (0x30, 0, 0, 0), (0x15, 1, 0, 0x45), reject,
        (0x28, 0, 0, 6), (0x45, 0, 1, 0xbfff), reject,
        (0x30, 0, 0, 9), (0x15, 1, 0, 17), reject,
        (0x20, 0, 0, 32), (0x15, 1, 0, COOKIE), reject,
        (0x28, 0, 0, 28), (0x15, 2, 0, 1), (0x15, 1, 0, 0x101), reject,
        # Reject truncated IP datagrams before limiting the copy to the header.
        (0x28, 0, 0, 2), (0x07, 0, 0, 0), (0x80, 0, 0, 0), (0x3d, 1, 0, 0), reject,
    ]
    for src, dst, ports in lookup:
        code.extend([
            (0x20, 0, 0, 12), (0x15, 0, 5, src),
            (0x20, 0, 0, 16), (0x15, 0, 3, dst),
            (0x20, 0, 0, 20), (0x15, 0, 1, ports),
            (0x06, 0, 0, HEADER_SIZE),
        ])
    return code + [reject]


def _attach(sock, lookup):
    class Instruction(ctypes.Structure):
        _fields_ = [("code", ctypes.c_ushort), ("jt", ctypes.c_ubyte),
                    ("jf", ctypes.c_ubyte), ("k", ctypes.c_uint32)]

    class Filter(ctypes.Structure):
        _fields_ = [("length", ctypes.c_ushort), ("ins", ctypes.POINTER(Instruction))]

    program = _program(lookup)
    code = (Instruction * len(program))(*program)
    sock.setsockopt(socket.SOL_SOCKET, 26, bytes(Filter(len(code), code)))  # SO_ATTACH_FILTER
    sock.setsockopt(socket.SOL_SOCKET, 44, 1)  # SO_LOCK_FILTER


def _pressure(minimum):
    try:
        one, five, _ = os.getloadavg()
        if not (0 <= one <= 6 and 0 <= five <= 6):
            return "load"
        with open("/proc/meminfo") as source:
            memory = {line.split()[0]: int(line.split()[1]) for line in source
                      if line.startswith(("MemAvailable:", "SwapTotal:"))}
        if memory.get("SwapTotal:") != 0:
            return "swap"
        return "" if memory.get("MemAvailable:", 0) >= minimum else "memory"
    except (OSError, ValueError, IndexError):
        pass
    return "resources"


def _observe(sock, lookup, seconds, pairs):
    # Retain only transaction state in this process, never packet contents.
    transactions = {}
    until = time.monotonic() + seconds
    check = 0
    count = 0
    while (now := time.monotonic()) < until:
        if now >= check:
            reason = _pressure(114688)
            if reason:
                return reason
            check = now + 1
        remaining = until - time.monotonic()
        if remaining <= 0:
            break
        sock.settimeout(min(0.5, remaining))
        try:
            packet = sock.recv(HEADER_SIZE)
        except socket.timeout:
            continue
        seen = time.monotonic()
        count += 1
        if count >= MAX_PACKETS:
            return "limit"
        if seen >= until:
            return "deadline"
        if len(packet) != HEADER_SIZE:
            return "truncated"
        key = struct.unpack_from("!III", packet, 12)
        if key not in lookup:
            return "filter"
        slot, direction = lookup[key]
        ip_len = struct.unpack_from("!H", packet, 2)[0]
        udp_len, _, kind, length, cookie, ident = struct.unpack_from("!HHHHI12s", packet, 24)
        if (cookie != COOKIE or kind not in (1, 0x101) or length % 4
                or ip_len != HEADER_SIZE + length or udp_len != ip_len - 20
                or ident == bytes(12)):
            continue
        transaction = slot, ident
        if kind == 1:
            # Retransmission cannot extend a deadline or reuse a completed ID.
            first, sent = transactions.setdefault(transaction, (direction, seen))
            if first != direction:
                transactions[transaction] = (None, sent)
        elif transaction in transactions and length >= 12:  # Room for a mapped IPv4 address.
            first, sent = transactions[transaction]
            if first is not None and first != direction and 0 <= seen - sent <= 10:
                pairs[slot] += 1
                transactions[transaction] = (None, sent)
    received, dropped = struct.unpack("=II", sock.getsockopt(263, 6, 8))  # PACKET_STATISTICS
    if dropped or received != count:
        return "loss"
    return "ok"


def collect(keys, seconds):
    """Call only in a dedicated child. Require >=2 exchanges and stable ownership externally."""
    n = len(keys) if isinstance(keys, (list, tuple)) else 0
    if not 1 <= n <= 3 or type(seconds) is not int or not 30 <= seconds <= 45:
        return {"status": "invalid", "pairs": [0] * n if n <= 3 else []}
    pairs = [0] * n
    try:
        lookup = _tuples(keys)
    except (ValueError, TypeError):
        return {"status": "invalid", "pairs": pairs}
    reason = _pressure(131072)
    if reason:
        return {"status": reason, "pairs": pairs}
    try:
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        resource.setrlimit(resource.RLIMIT_AS, (80 << 20, 80 << 20))
        resource.setrlimit(resource.RLIMIT_CPU, (4, 5))
        with socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, 0) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 65536)
            _attach(sock, lookup)
            # Linux sends outbound copies to ETH_P_ALL listeners. Bind only
            # after the immutable IPv4 tuple and STUN filter is attached.
            sock.bind(("br0", ETH_P_ALL))
            os.setgroups([])
            os.setgid(65534)
            os.setuid(65534)
            reason = _observe(sock, lookup, seconds, pairs)
    except (OSError, ValueError, AttributeError, MemoryError, struct.error):
        reason = "unavailable"
    return {"status": reason, "pairs": pairs if reason == "ok" else [0] * n}


if __name__ == "__main__":
    # Keep this child independent of the snapshot readers and native engine.
    # The parent validates its private directory and passes at most three keys.
    import json
    import sys

    if (os.geteuid() != 0 or os.getcwd() != "/tmp/ghostroute-udp-pilot" or
            os.stat(".").st_uid or os.stat(".").st_mode & 0o077):
        sys.exit(1)
    os.chdir("/")
    keys = json.loads(sys.stdin.buffer.read(1024))
    print(json.dumps(collect(keys, 30)))
