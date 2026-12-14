#!/opt/bin/python3
"""Short-lived child only. Verify at most three direct IPv4 UDP NAT paths."""
import ctypes
import errno
import fcntl
import re
import socket
import struct
import subprocess
import time

HEADER = struct.Struct("=IHHII")
ETH_P_ALL, ETH_P_IP = 3, 0x800
PACKET_HOST, PACKET_OUTGOING = 0, 4
MAX_PACKETS = 4096


def _wan():
    # Match the sole active IPv4 default in the main table to Merlin's
    # configured WAN. Fail closed for a VPN default, ambiguous routes or PPP
    # when the actual and configured interfaces differ.
    name = None
    with open("/proc/net/route") as routes:
        for i, line in enumerate(routes):
            if i >= 4096 or len(line) > 1024:
                return None
            row = line.split()
            if len(row) >= 8 and row[1] == row[7] == "00000000" and int(row[3], 16) & 1:
                if name is not None:
                    return None
                name = row[0]
    if not name or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}", name):
        return None
    configured = subprocess.run(["nvram", "get", "wan0_ifname"], timeout=1, check=True,
                                env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin"},
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout.strip()
    if configured != name.encode() or name == "lo" or re.fullmatch(r"br[0-9]+", name):
        return None
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as control:
        # SIOCGIFADDR, sockaddr_in.sin_addr
        ip = fcntl.ioctl(control.fileno(), 0x8915, struct.pack("256s", configured))[20:24]
    if len(ip) != 4 or ip[0] in (0, 127) or ip[0] >= 224:
        return None
    return name, socket.if_nametoindex(name), ip


def _attr(kind, data):
    return struct.pack("=HH", 4 + len(data), kind) + data + bytes(-len(data) % 4)


def _attrs(data):
    result = {}
    while data:
        length, key = struct.unpack_from("=HH", data)
        key &= 0x3fff
        if length < 4 or length > len(data) or key in result:
            raise ValueError
        result[key] = data[4:length]
        data = data[(length + 3) & ~3:]
    return result


def _encode(flow):
    src, dst, sport, dport = flow
    ip = _attr(1, src) + _attr(2, dst)
    udp = _attr(1, b"\x11") + _attr(2, sport) + _attr(3, dport)
    return _attr(0x8001, _attr(0x8001, ip) + _attr(0x8002, udp))


def _decode(data):
    fields = _attrs(data)
    ip, proto = _attrs(fields[1]), _attrs(fields[2])
    if fields.get(3, bytes(2)) != bytes(2) or proto[1] != b"\x11":
        raise ValueError
    flow = ip[1], ip[2], proto[2], proto[3]
    if tuple(map(len, flow)) != (4, 4, 2, 2) or bytes(2) in flow:
        raise ValueError
    return flow


def _mapping(data, sequence, original, wan_ip):
    length, kind, flags, seq, _ = HEADER.unpack_from(data)
    # Linux 4.19 also marks a single CT_GET reply NLM_F_MULTI. This
    # operation unicasts exactly one record and has no NLMSG_DONE trailer.
    if seq != sequence or flags & 0x10 or length != len(data):
        raise ValueError
    body = data[HEADER.size:]
    if kind == 2 and struct.unpack_from("=i", body)[0] == -errno.ENOENT:
        return None
    if kind != 0x100 or len(body) < 4 or body[0] != socket.AF_INET:
        raise ValueError
    fields = _attrs(body[4:])
    if _decode(fields[1]) != original or fields.get(18, bytes(2)) != bytes(2):
        raise ValueError
    ident = fields[12]
    status, = struct.unpack("!I", fields[3])
    reply = _decode(fields[2])
    src, remote, _, dport = original
    # IPS_SRC_NAT required, IPS_DST_NAT excluded. Reply's destination port
    # is the translated source port, which may differ from the LAN port.
    if (len(ident) != 4 or status & 0x230 != 0x10 or wan_ip in (src, remote) or
            reply[:3] != (remote, wan_ip, dport)):
        return None
    return ident, reply


def _snapshot(originals, wan_ip):
    # NFNL_SUBSYS_CTNETLINK / IPCTNL_MSG_CT_GET. No dump or subscription.
    result = {}
    with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 12) as sock:
        sock.bind((0, 0))
        sock.settimeout(0.25)
        for i, original in enumerate(originals, 1):
            body = bytes([socket.AF_INET, 0, 0, 0]) + _encode(original)
            query = HEADER.pack(HEADER.size + len(body), 0x101, 1, i, 0) + body
            if sock.sendto(query, (0, 0)) != len(query):
                raise ValueError
            data, _, flags, sender = sock.recvmsg(8192)
            if sender != (0, 0) or flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC):
                raise ValueError
            result[original] = _mapping(data, i, original, wan_ip)
    return result


class _Instruction(ctypes.Structure):
    _fields_ = [("code", ctypes.c_ushort), ("jt", ctypes.c_ubyte),
                ("jf", ctypes.c_ubyte), ("k", ctypes.c_uint32)]


class _Program(ctypes.Structure):
    _fields_ = [("count", ctypes.c_ushort), ("code", ctypes.POINTER(_Instruction))]


def _program(flows):
    # SOCK_DGRAM strips L2. Check SKF_AD_PROTOCOL before reading IPv4 fields.
    # Admit only fixed IPv4 headers and non-fragmented UDP. Copy no payload.
    n = 7 * len(flows)
    code = [
        (0x20, 0, 0, 0xfffff000), (0x15, 0, n + 6, ETH_P_IP),
        (0x30, 0, 0, 0), (0x15, 0, n + 4, 0x45),
        (0x28, 0, 0, 6), (0x45, n + 2, 0, 0x3fff),
        (0x30, 0, 0, 9), (0x15, 0, n, 17),
    ]
    for src, dst, sport, dport in flows:
        for offset, skip, word in ((12, 5, src), (16, 3, dst), (20, 1, sport + dport)):
            code.extend([(0x20, 0, 0, offset), (0x15, 0, skip, int.from_bytes(word, "big"))])
        code.append((0x06, 0, 0, 28))
    return code + [(0x06, 0, 0, 0)]


def _attach(sock, flows):
    code = _program(flows)
    array = (_Instruction * len(code))(*(_Instruction(*row) for row in code))
    sock.setsockopt(socket.SOL_SOCKET, 26, bytes(_Program(len(array), array)))  # SO_ATTACH_FILTER


def _observe(name, replies, seconds):
    pending = {}
    for reply in replies:
        remote, wan_ip, dport, port = reply
        pending[reply] = PACKET_HOST, reply
        pending[wan_ip, remote, port, dport] = PACKET_OUTGOING, reply
    seen = {reply: set() for reply in replies}
    if not pending:
        return seen
    # Protocol zero keeps the socket inactive until the filter is attached.
    with socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, 0) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 32768)
        _attach(sock, pending)
        sock.bind((name, ETH_P_ALL))
        deadline = time.monotonic() + seconds
        for _ in range(MAX_PACKETS):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            sock.settimeout(remaining)
            try:
                data, meta = sock.recvfrom(28)
            except socket.timeout:
                break
            if len(data) != 28 or meta[:2] != (name, ETH_P_IP):
                continue
            size = int.from_bytes(data[2:4], "big")
            if size < 28 or size != 20 + int.from_bytes(data[24:26], "big"):
                continue
            flow = data[12:16], data[16:20], data[20:22], data[22:24]
            if flow in pending and meta[2] == pending[flow][0]:
                direction, reply = pending.pop(flow)
                seen[reply].add(direction)
                if not pending:
                    break
                _attach(sock, pending)  # Stop receiving this direction immediately.
    return seen


def _original(key):
    client, remote, dport, transport, sport = key
    if transport != "udp" or not all(isinstance(s, str) and re.fullmatch(r"[0-9]{1,5}", s)
                                     and 0 < int(s) <= 65535 for s in (sport, dport)):
        raise ValueError
    src, dst = (socket.inet_pton(socket.AF_INET, ip) for ip in (client, remote))
    if src == dst or any(ip[0] in (0, 127) or ip[0] >= 224 for ip in (src, dst)):
        raise ValueError
    return src, dst, struct.pack("!H", int(sport)), struct.pack("!H", int(dport))


def collect(keys, seconds):
    """Return only positive packet observations for unchanged NAT bindings."""
    if not isinstance(keys, (list, tuple)) or len(keys) > 3:
        return dict(status="invalid", paths=[])
    unknown = ["unknown"] * len(keys)
    if not keys or type(seconds) not in (int, float) or not 0 < seconds <= 15:
        return dict(status="invalid", paths=unknown)
    try:
        originals = [_original(key) for key in keys]
    except (ValueError, TypeError, OSError):
        return dict(status="invalid", paths=unknown)
    if len(set(originals)) != len(keys):
        return dict(status="invalid", paths=unknown)
    try:
        wan = _wan()
        if not wan:
            return dict(status="wan_unavailable", paths=unknown)
        before = _snapshot(originals, wan[2])
        replies = [pair[1] for pair in before.values() if pair]
        if len(replies) != len(set(replies)):
            return dict(status="ambiguous", paths=unknown)
        seen = _observe(wan[0], replies, seconds)
        after = _snapshot(originals, wan[2])
        final_replies = [pair[1] for pair in after.values() if pair]
        if len(final_replies) != len(set(final_replies)):
            return dict(status="ambiguous", paths=unknown)
        if _wan() != wan:
            return dict(status="wan_changed", paths=unknown)
        paths = unknown.copy()
        for index, key in enumerate(originals):
            if before[key] and before[key] == after[key]:
                paths[index] = ("unknown", "wan_one", "wan_both")[len(seen[before[key][1]])]
        return dict(status="ok", paths=paths)
    except (OSError, ValueError, TypeError, KeyError, struct.error, subprocess.SubprocessError,
            AttributeError, OverflowError):
        return dict(status="unavailable", paths=unknown)
