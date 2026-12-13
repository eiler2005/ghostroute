#!/opt/bin/python3
"""Optional LAN name observer. Never exports frames, byte counters or URLs."""
from datetime import datetime
import ctypes
import fcntl
import ipaddress
import os
import re
import socket
import stat
import struct
import time

STATE = "/tmp/ghostroute-traffic-evidence"
LOG = "/opt/var/log/sing-box.log"
LIMIT = 6000
NAME = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]")


def field(data, offset, width=2):
    start = offset + width
    end = start + int.from_bytes(data[offset:start], "big")
    if end > len(data):
        raise ValueError("truncated")
    return data[start:end], end


def server_name(record):
    """Only a complete visible SNI. Skip ECH, IP literals and ambiguous fragments."""
    if record[:2] != b"\x16\x03" or record[5:6] != b"\x01":
        return
    if len(record) < 44:
        return
    record_end = 5 + int.from_bytes(record[3:5], "big")
    hello_end = 9 + int.from_bytes(record[6:9], "big")
    if record_end != hello_end or record_end > 16389:
        return
    body = record[9:record_end]
    _, pos = field(body, 34, 1)
    _, pos = field(body, pos)
    _, pos = field(body, pos, 1)
    extent = int.from_bytes(body[pos:pos+2], "big")
    if pos + 2 + extent != hello_end - 9:
        return
    extensions = body[pos+2:]
    pos = 0
    name = None
    while pos < len(extensions):
        kind = extensions[pos:pos+2]
        if kind == b"\x00\x33" and name and pos + 6 <= len(extensions):
            # A large TLS 1.3 key_share often crosses a segment boundary.
            # The entire name was already parsed. Only skip the remainder
            # when the inner vector length agrees and no further
            # extension could hide a second name or ECH.
            length, vector = struct.unpack_from("!HH", extensions, pos + 2)
            stop = pos + 4 + length
            if (length >= 1024 and length == vector + 2 and stop > len(extensions)
                    and stop == extent):
                break
        value, pos = field(extensions, pos + 2)
        if kind == b"\xfe\x0d":
            return
        if kind == b"\0\0":
            listing, last = field(value, 0)
            if name or last != len(value) or listing[:1] != b"\0":
                return
            host, last = field(listing, 1)
            if last != len(listing) or not 1 <= len(host) <= 253:
                return
            name = host.decode("ascii").lower()
    if pos == len(extensions) and len(extensions) < extent:
        return
    return name if name and NAME.fullmatch(name) else None


def host_event(packet, leases, now, quic=None):
    if (len(packet) < 46 or packet[0] != 0x45 or packet[9] not in (6, 17)
            or int.from_bytes(packet[6:8], "big") & 0x3fff):
        return
    client, remote = socket.inet_ntoa(packet[12:16]), socket.inet_ntoa(packet[16:20])
    sport, dport = struct.unpack_from("!HH", packet, 20)
    if client not in leases:
        return
    address = ipaddress.IPv4Address(remote)
    if not address.is_global:
        return
    end = int.from_bytes(packet[2:4], "big")
    if len(packet) < end:
        return
    try:
        if packet[9] == 17:
            if (not quic or not sport or not dport or address.is_multicast
                    or int.from_bytes(packet[24:26], "big") != end - 20):
                return
            record = quic.initial(packet[28:end], (client, remote, sport, dport))
        else:
            offset = 20 + (packet[32] >> 4) * 4
            if dport != 443 or offset < 40:
                return
            record = packet[offset:end]
        name = server_name(record) if record else None
    except (ValueError, struct.error):
        return
    if name:
        return now, client, remote, dport, "udp" if packet[9] == 17 else "tcp", sport, name


def hello_filter(sock, udp=False):
    # IPv4 datagrams without options/fragments. Only copy a packet to user
    # space if it starts with a TCP ClientHello or a QUIC Initial.
    class Instruction(ctypes.Structure):
        _fields_ = [("code", ctypes.c_ushort), ("jt", ctypes.c_ubyte),
                    ("jf", ctypes.c_ubyte), ("k", ctypes.c_uint32)]

    class Filter(ctypes.Structure):
        _fields_ = [("length", ctypes.c_ushort), ("instructions", ctypes.POINTER(Instruction))]

    # QUIC may use any nonzero port. Check the version and Initial type,
    # ignoring only the greasable 0x40 bit and protected low bits.
    udp_checks = [
        (0x28, 0, 0, 20), (0x15, 16, 0, 0),     # source port
        (0x28, 0, 0, 22), (0x15, 14, 0, 0),     # destination port
        (0x30, 0, 0, 16), (0x35, 12, 0, 224),   # no multicast or reserved
        (0x28, 0, 0, 24), (0x35, 10, 0, 4105),  # at most 4096 payload bytes
    ] if udp else [(0x06, 0, 0, 0)]
    program = [
        (0x30, 0, 0, 0), (0x15, 0, 15, 0x45),    # version & IPv4 header length
        (0x28, 0, 0, 6), (0x45, 13, 0, 0x3fff),   # drop fragments
        (0x30, 0, 0, 9), (0x15, 0, 12 if udp else 11, 6),
        (0x28, 0, 0, 22), (0x15, 0, 9, 443),     # TCP destination port
        (0x30, 0, 0, 32), (0x54, 0, 0, 0xf0),
        (0x74, 0, 0, 2), (0x07, 0, 0, 0),        # X = TCP header length
        (0x48, 0, 0, 20), (0x15, 0, 3, 0x1603),
        (0x50, 0, 0, 25), (0x15, 0, 1, 1),
        (0x06, 0, 0, 16469), (0x06, 0, 0, 0),
        (0x15, 0, 10 + len(udp_checks), 17), *udp_checks, (0x35, 0, 9, 1208),
        (0x30, 0, 0, 28), (0x54, 0, 0, 0xb0),
        (0x15, 0, 2, 0x80), (0x20, 0, 0, 29), (0x15, 3, 4, 1),
        (0x15, 0, 3, 0x90), (0x20, 0, 0, 29), (0x15, 0, 1, 0x6b3343cf),
        (0x06, 0, 0, 4124), (0x06, 0, 0, 0),
    ]
    code = (Instruction * len(program))(*program)
    sock.setsockopt(socket.SOL_SOCKET, 26, bytes(Filter(len(code), code)))  # SO_ATTACH_FILTER


def proxy_events(lines, leases, now):
    """Keep names only for a unique LAN tuple and transport per log ID."""
    redirect = "inbound/redirect[redirect-in]"
    selected = "inbound/tproxy[channel-a-selected-lan-full-vps-in]"
    active, candidates = {}, []
    generation = 0
    for line in lines:
        if "sing-box started" in line:
            generation += 1
            continue
        if len(line) > 4096:
            continue
        match = re.search(r"\[(\d+) [^\]]+\] (.+)$", line)
        if not match:
            continue
        key, msg = (generation, match[1]), match[2]
        if msg.startswith("inbound/") and ("connection from " in msg or "connection to " in msg):
            seen, source = key in active, active.get(key)
            active[key] = None
            tag, _, action = msg.partition(": ")
            info = re.fullmatch(r"inbound (packet )?connection (from|to) ([^:\s]+):([0-9]{1,5})", action)
            if not info or tag not in (redirect, selected) or (tag == redirect and info[1]):
                continue
            proto, address, port = "udp" if info[1] else "tcp", info[3], int(info[4])
            if not 0 < port <= 65535:
                continue
            if info[2] == "from":
                if seen or address not in leases:
                    continue
                try:
                    zone, day, clock = line.split()[:3]
                    stamp = int(datetime.strptime(day + clock + zone, "%Y-%m-%d%H:%M:%S%z").timestamp())
                except ValueError:
                    continue
                if 0 <= now - stamp <= 330:
                    active[key] = (tag, proto, stamp, address, port)
            else:
                # The selected DNS rule overrides the original destination.
                if (not source or len(source) != 5 or source[:2] != (tag, proto)
                        or (tag == selected and port == 53)):
                    continue
                try:
                    remote = ipaddress.IPv4Address(address)
                except ValueError:
                    continue
                if remote.is_global and not remote.is_multicast:
                    active[key] = (*source, address, port)
        elif active.get(key) and len(active[key]) == 7:
            _, proto, stamp, client, sport, remote, port = active[key]
            if msg.startswith("outbound/") and "connection to " in msg:
                target = re.fullmatch(r"outbound (packet )?connection to ([^:\s]+):([0-9]{1,5})",
                                      msg.partition(": ")[2])
                if not target or bool(target[1]) != (proto == "udp") or target[3] != str(port):
                    active[key] = None
                    continue
                name = target[2]
            elif proto == "tcp" and "sniffed protocol: tls, domain: " in msg:
                name = msg.split()[-1]
            else:
                continue
            name = name.lower().rstrip(".")
            if len(name) <= 253 and NAME.fullmatch(name):
                candidates.append((key, (stamp, client, remote, port, proto, sport, name)))
    # A second tuple on the same ID invalidates even an earlier name.
    for key, event in candidates:
        if active.get(key):
            yield event


def observe(leases, deadline, events):
    # No protocol is bound before installing the filter. Failure disables
    # this source, never falls back to an unfiltered socket.
    import runpy
    try:
        module = runpy.run_path(os.path.join(os.path.dirname(__file__), "lan-quic-initial.py"))
        quic = module["InitialReader"]()
    except (OSError, AttributeError, ImportError):
        quic = None
    with socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, 0) as sock:
        hello_filter(sock, quic is not None)
        sock.bind(("br0", 0x0800))
        sock.settimeout(1)
        packets = 0
        while time.monotonic() < deadline and len(events) < LIMIT:
            try:
                packet = sock.recv(16469)
                packets += 1
                if packets > 12000:
                    raise OSError("handshake batch limit")
                event = host_event(packet, leases, int(time.time()), quic)
            except socket.timeout:
                if quic:
                    quic.expire()
                continue
            if event:
                events.add(event)
        _, drops = struct.unpack("=II", sock.getsockopt(263, 6, 8))
        if drops:
            raise OSError("incomplete handshakes")


def main():
    os.umask(0o077)
    directory = os.lstat(STATE)
    if directory.st_uid or directory.st_mode != (stat.S_IFDIR | 0o700):
        return
    os.nice(10)
    path = STATE + "/lan-flow-hosts.tsv"
    with open(path + ".lock", "a", opener=lambda p, flags: os.open(p, flags | os.O_NOFOLLOW, 0o600)) as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with open("/var/lib/misc/dnsmasq.leases") as source:
            leases = {parts[2] for parts in map(str.split, source) if len(parts) >= 3}
        if not leases:
            return
        events = set()
        # The production job runs at minute 1 modulo 5. A manual start
        # outside its slot uses a conservative fixed collection duration.
        start = int(time.time())
        offset = (start - 60) % 300
        fallback = start + (290 - offset if offset <= 30 else 280)
        duration = int(os.environ.get("GHOSTROUTE_EVIDENCE_DEADLINE", fallback)) - start
        if not 0 < duration <= 295:
            return
        deadline = time.monotonic() + duration
        try:
            observe(leases, deadline, events)
        except (OSError, AttributeError, struct.error):
            events.clear()
            time.sleep(max(0, deadline - time.monotonic()))
        try:
            with open(LOG, "rb") as source:
                source.seek(max(0, os.fstat(source.fileno()).st_size - 524288))
                lines = source.read(524288).decode("utf-8", "replace").splitlines()
            events.update(proxy_events(lines[-5000:], leases, int(time.time())))
        except OSError:
            pass
        with open(path + ".tmp", "w", opener=lambda p, flags: os.open(p, flags | os.O_NOFOLLOW, 0o600)) as out:
            # Dropping part of a tuple could make conflicting names appear unique.
            for event in sorted(events) if len(events) < LIMIT else ():
                print(*event, sep="|", file=out)
        os.replace(path + ".tmp", path)


if __name__ == "__main__":
    main()
