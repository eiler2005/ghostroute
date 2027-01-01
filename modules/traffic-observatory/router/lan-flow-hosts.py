#!/opt/bin/python3
"""Optional LAN name observer. Never exports frames, byte counters or URLs."""
from collections import namedtuple
import ctypes
import fcntl
import ipaddress
import os
import re
import signal
import socket
import stat
import struct
import time

STATE = "/tmp/ghostroute-traffic-evidence"
LAB = "GHOSTROUTE_LAB_STATE" in os.environ
flush = False
if LAB:
    if os.environ["GHOSTROUTE_LAB_STATE"] != "/tmp/ghostroute-lab/state" or os.getcwd() != "/tmp/ghostroute-lab":
        raise SystemExit(1)
    import json
    STATE = "/tmp/ghostroute-lab/state"
LOG = "/opt/var/log/sing-box.log"
LIMIT = 6000
MAX_HELLO = 16384
MAX_PARTS = 8
Partial = namedtuple("Partial", "deadline stamp seq ack segments data remaining")
NAME = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]")


def field(data, offset, width=2):
    start = offset + width
    end = start + int.from_bytes(data[offset:start], "big")
    if start > len(data) or end > len(data):
        raise ValueError("truncated")
    return data[start:end], end


def final_key_bytes(data, pos, end):
    """Only the key_exchange bytes of the last entry may still be missing."""
    groups = set()
    while pos + 4 <= len(data) and len(groups) < 16:
        group, size = struct.unpack_from("!HH", data, pos)
        if not group or group in groups or not size:
            return False
        groups.add(group)
        pos += 4 + size
        if pos > len(data):
            return pos == end
    return False


def final_binder_bytes(data, pos, end):
    # Read lengths only. Each identity includes a four-byte age and has
    # exactly one binder. No identity or binder value is needed here.
    stop = pos + 2 + struct.unpack_from("!H", data, pos)[0]
    if stop + 2 > len(data):
        return False
    pos += 2
    count = 0
    while pos + 6 <= stop and count < 16:
        size = struct.unpack_from("!H", data, pos)[0]
        if not size:
            return False
        pos += 6 + size
        count += 1
    if not count or pos != stop or pos + 2 + struct.unpack_from("!H", data, pos)[0] != end:
        return False
    pos += 2
    for _ in range(count):
        if pos >= len(data) or data[pos] not in (32, 48):
            return False
        pos += 1 + data[pos]
    return pos == end


def server_name(record, *, boundary=False):
    """Only a complete visible SNI. Skip ECH, IP literals and ambiguous fragments."""
    if record[:2] != b"\x16\x03" or record[5:6] != b"\x01":
        return
    if len(record) < 44:
        return
    record_end = 5 + int.from_bytes(record[3:5], "big")
    hello_end = 9 + int.from_bytes(record[6:9], "big")
    if record_end != hello_end or record_end > MAX_HELLO + 5:
        return
    body = record[9:record_end]
    session, pos = field(body, 34, 1)
    ciphers, pos = field(body, pos)
    compression, pos = field(body, pos, 1)
    if len(session) > 32 or not ciphers or len(ciphers) % 2 or not compression:
        return
    extent = int.from_bytes(body[pos:pos+2], "big")
    if pos + 2 + extent != hello_end - 9:
        return
    extensions = body[pos+2:]
    pos = 0
    seen = set()
    name = None
    while pos < len(extensions):
        kind = bytes(extensions[pos:pos+2])
        if kind in seen or len(seen) >= 128 or kind == b"\xfe\x0d":
            return
        seen.add(kind)
        if name and pos + 6 <= len(extensions) < extent and kind in (b"\x00\x33", b"\x00\x29"):
            # The extension must end exactly at the declared ClientHello
            # boundary. No unseen extension may hide ECH or another SNI.
            length, vector = struct.unpack_from("!HH", extensions, pos + 2)
            if pos + 4 + length == extent:
                if kind == b"\x00\x33" and length == vector + 2:
                    if (not boundary and length >= 1024) or final_key_bytes(extensions, pos + 6, extent):
                        break
                if kind == b"\x00\x29" and not boundary and final_binder_bytes(extensions, pos + 4, extent):
                    break
        value, pos = field(extensions, pos + 2)
        if kind == b"\x00\x29" and pos != extent:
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


def tcp_hello(data):
    """Return a visible name or the maximum bytes still needed for this hello."""
    if data[:2] != b"\x16\x03" or data[5:6] != b"\x01" or len(data) > MAX_HELLO + 5 * MAX_PARTS:
        return None, 0
    hello = bytearray()
    pos, size = 0, MAX_HELLO
    for part in range(MAX_PARTS):
        if pos + 5 > len(data):
            # The next segment may contain several handshake records.
            return None, size + 5 * MAX_PARTS - len(data)
        kind, version, length = struct.unpack_from("!BHH", data, pos)
        if kind != 22 or not 0x0301 <= version <= 0x0303 or not length:
            return None, 0
        end = pos + 5 + length
        hello.extend(data[pos+5:end])
        missing = max(0, end - len(data))
        if len(hello) >= 4:
            size = 4 + int.from_bytes(hello[1:4], "big")
        if not 44 <= size <= MAX_HELLO or len(hello) + missing > size:
            return None, 0
        final = len(hello) + missing == size
        # Try a terminal key_share at an exact TLS record boundary only.
        # If any of the next header is present, validate that record first.
        if final or (end == len(data) and part + 1 < MAX_PARTS and len(hello) >= 44):
            try:
                name = server_name(b"\x16\x03\x03" + struct.pack("!H", size) + hello, boundary=not final)
            except ValueError:
                name = None
            if final or name:
                return name, 0 if name else missing
        if missing:
            return None, size + 5 * MAX_PARTS - len(data)
        pos = end
    return None, 0


class TcpHellos:
    """Only contiguous segments following a witnessed handshake prefix."""
    def __init__(self, stats=None):
        self.stats = stats
        self.pending = {}
        self.changed = False
        self.budget = 256
        self.second, self.left = -1, 0

    def expire(self):
        now = time.monotonic()
        for key in list(self.pending):
            if self.pending[key].deadline <= now:
                del self.pending[key]
                self.changed = True
                if self.stats is not None:
                    self.stats["tls_pending_expired"] += 1
        return now

    def read(self, packet, data, stamp):
        now = self.expire()
        # IPv4 source, destination and both TCP ports, in wire order.
        key = struct.unpack_from("!III", packet, 12)
        seq, ack = struct.unpack_from("!II", packet, 24)
        following = (seq + len(data)) & 0xffffffff
        old = self.pending.get(key)
        # A coalesced later record remains outside the socket filter. The
        # IP length still describes both records. Require exactly the full
        # pending allowance and check sequence and ACK below.
        if len(packet) < int.from_bytes(packet[2:4], "big") and (
                not old or len(data) != old.remaining):
            return stamp, None
        count, deadline = 1, now + 3
        if old:
            if following == old.seq and ack == old.ack and old.data.endswith(data):
                return stamp, None
            del self.pending[key]
            self.changed = True
            if seq != old.seq or ack != old.ack or len(data) > old.remaining:
                return stamp, None
            if self.stats is not None:
                self.stats["tls_pending_tails"] += 1
            stamp, deadline, count = old.stamp, old.deadline, old.segments + 1
            data = old.data + data
        name, remaining = tcp_hello(data)
        if self.stats is not None and old and not remaining:
            # A terminal parse without a name is not proof of valid TLS.
            self.stats["tls_pending_completed" if name else "tls_pending_no_name"] += 1
        # Limit the cost of replacing socket filters, including under bursts
        # of incomplete handshakes. Whole hellos never spend this budget.
        if int(now) != self.second:
            self.second, self.left = int(now), 8
        if (remaining and count < MAX_PARTS and len(self.pending) < 8 and
                self.budget and self.left):
            self.budget -= 1
            self.left -= 1
            self.pending[key] = Partial(deadline, stamp, following, ack, count, data, remaining)
            self.changed = True
            if self.stats is not None and not old:
                self.stats["tls_pending_started"] += 1
        elif self.stats is not None and remaining:
            self.stats["tls_pending_limited"] += 1
        return stamp, name


def host_event(packet, leases, now, quic=None, tcp=None, *, mail_tls=False):
    if (len(packet) < 41 or packet[0] != 0x45 or packet[9] not in (6, 17)
            or int.from_bytes(packet[6:8], "big") & 0x3fff):
        return
    client, remote = socket.inet_ntoa(packet[12:16]), socket.inet_ntoa(packet[16:20])
    sport, dport = struct.unpack_from("!HH", packet, 20)
    if client not in leases:
        return
    address = ipaddress.IPv4Address(remote)
    if not address.is_global or address.is_multicast or not sport or not dport:
        return
    end = int.from_bytes(packet[2:4], "big")
    if len(packet) < end and (packet[9] != 6 or not tcp):
        return
    try:
        if packet[9] == 17:
            if not quic or int.from_bytes(packet[24:26], "big") != end - 20:
                return
            record = quic.initial(packet[28:end], (client, remote, sport, dport))
            name = server_name(record) if record else None
        else:
            offset = 20 + (packet[32] >> 4) * 4
            if (dport != 443 and not (mail_tls and dport == 993)) or not 40 <= offset < end or packet[33] & 7:
                return
            if tcp:
                now, name = tcp.read(packet, packet[offset:end], now)
            else:
                name, _ = tcp_hello(packet[offset:end])
    except (ValueError, struct.error):
        return
    if name:
        return now, client, remote, dport, "udp" if packet[9] == 17 else "tcp", sport, name


class Instruction(ctypes.Structure):
    _fields_ = [("code", ctypes.c_ushort), ("jt", ctypes.c_ubyte),
                ("jf", ctypes.c_ubyte), ("k", ctypes.c_uint32)]


class Filter(ctypes.Structure):
    _fields_ = [("length", ctypes.c_ushort), ("instructions", ctypes.POINTER(Instruction))]


def hello_filter(sock, udp=False, pending=None, *, selected=None, https_only=False, mail_tls=False):
    # Never open a general TCP capture. For each partial hello admit only
    # its exact next sequence, ACK and endpoint tuple. Cap the copied bytes
    # at IP + variable TCP header + the remaining handshake length.
    follow = []
    for (src, dst, ports), part in (pending or {}).items():
        follow.extend([
            (0x20, 0, 0, 24), (0x15, 0, 13, part.seq),
            (0x20, 0, 0, 28), (0x15, 0, 11, part.ack),
            (0x20, 0, 0, 20), (0x15, 0, 9, ports),
            (0x20, 0, 0, 12), (0x15, 0, 7, src),
            (0x20, 0, 0, 16), (0x15, 0, 5, dst),
            (0x30, 0, 0, 32), (0x54, 0, 0, 0xf0), (0x74, 0, 0, 2),
            (0x04, 0, 0, 20 + part.remaining), (0x16, 0, 0, 0),
        ])
    # The paired trial is TCP-only. The extra comparison jumps over the
    # IMAPS check for HTTPS. All pre-port reject offsets include its length.
    if mail_tls and (udp or selected is not None):
        raise ValueError("mail TLS needs a TCP-only socket")
    extra = [(0x15, 1, 0, 443)] if mail_tls else []
    n = len(follow) + len(extra)

    # QUIC may use any nonzero port. Check the version and Initial type,
    # ignoring only the greasable 0x40 bit and protected low bits.
    udp_checks = [
        (0x28, 0, 0, 20), (0x15, 16, 0, 0),     # source port
        (0x28, 0, 0, 22), (0x15, 14, 0, 0),     # destination port
        (0x30, 0, 0, 16), (0x35, 12, 0, 224),   # no multicast or reserved
        (0x28, 0, 0, 24), (0x35, 10, 0, 4105),  # at most 4096 payload bytes
    ] if udp else [(0x06, 0, 0, 0)]
    program = [
        (0x30, 0, 0, 0), (0x15, 0, 15 + n, 0x45),   # version & IPv4 header length
        (0x28, 0, 0, 6), (0x45, 13 + n, 0, 0x3fff),  # drop fragments
        (0x30, 0, 0, 9), (0x15, 0, n + (12 if udp else 11), 6),
        (0x28, 0, 0, 22), *extra, (0x15, 0, 9 + len(follow), 993 if mail_tls else 443),
        *follow,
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
    if selected is not None:
        # Replace the TCP true branch with the existing reject instruction.
        program[5] = (0x15, 11, 12, 6)
        if https_only:
            # Drop other destination ports in the kernel, before copying.
            program = [(0x28, 0, 0, 22), (0x15, 1, 0, 443), (0x06, 0, 0, 0), *program]
        sources = sorted(int(ipaddress.IPv4Address(ip)) for ip in selected)
        if not 1 <= len(sources) <= 128:
            raise ValueError("invalid selected source count")
        # Reject unselected source addresses before copying packet bytes.
        program = [(0x20, 0, 0, 12), *[
            (0x15, len(sources) - index, 0, source)
            for index, source in enumerate(sources)
        ], (0x06, 0, 0, 0), *program]
    code = (Instruction * len(program))(*program)
    sock.setsockopt(socket.SOL_SOCKET, 26, bytes(Filter(len(code), code)))  # SO_ATTACH_FILTER


def log_time(line):
    from datetime import datetime

    try:
        zone, day, clock = line.split()[:3]
        return int(datetime.strptime(day + clock + zone, "%Y-%m-%d%H:%M:%S%z").timestamp())
    except (ValueError, OverflowError, OSError):
        return None


def proxy_events(lines, leases, now):
    """Keep names only for a unique LAN tuple and transport per log ID."""
    redirect = "inbound/redirect[redirect-in]"
    selected = "inbound/tproxy[channel-a-selected-lan-full-vps-in]"
    active, candidates = {}, {}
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
                stamp = log_time(line)
                if stamp is not None and 0 <= now - stamp <= 330:
                    active[key] = (tag, proto, stamp, address, port)
            else:
                # The selected DNS rule overrides the original destination.
                if (not source or len(source) != 5 or source[:2] != (tag, proto)
                        or (tag == selected and port == 53)):
                    continue
                observed = log_time(line)
                if observed is None or not source[2] <= observed <= min(source[2] + 3, now):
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
                observed = log_time(line)
                if (not target or bool(target[1]) != (proto == "udp") or target[3] != str(port)
                        or observed is None or not stamp <= observed <= min(stamp + 3, now)):
                    active[key] = None
                    continue
                name = target[2]
            elif msg.startswith("router: sniffed "):
                sniff = re.fullmatch(r"router: sniffed (packet )?protocol: (tls|http|quic), "
                                     r"domain: ([a-zA-Z0-9.-]{1,254})(?:, client: [a-zA-Z0-9_-]{1,32})?", msg)
                if not sniff or bool(sniff[1]) != (proto == "udp") or (sniff[2] == "quic") != (proto == "udp"):
                    continue
                observed = log_time(line)
                if observed is None or not stamp <= observed <= min(stamp + 3, now):
                    continue
                name = sniff[3]
            else:
                continue
            name = name.lower()
            if name.endswith("."):
                name = name[:-1]
            if len(name) <= 253 and NAME.fullmatch(name):
                event = (stamp, client, remote, port, proto, sport, name)
                if key in candidates and candidates[key] != event:
                    active[key] = None
                else:
                    candidates[key] = event
    # A second tuple on the same ID invalidates even an earlier name.
    for key, event in candidates.items():
        if active.get(key):
            yield event


flush = False


def request_flush(*_):
    global flush
    flush = True


def receive_queue(sock):
    # SO_RCVBUF is doubled by Linux. Do not force kernel limits or
    # shrink a larger existing queue. Packet loss still vetoes the batch.
    try:
        current = sock.getsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF)
        if current < 1024 * 1024:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 512 * 1024)
            current = sock.getsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF)
        return current
    except OSError:
        return None


def observe(leases, deadline, events, stats=None, *, check=None, initial=None):
    # No protocol is bound before installing the filter. Failure disables
    # this source, never falls back to an unfiltered socket.
    import runpy
    guarded = check is not None
    quic = initial
    if not guarded:
        try:
            module = runpy.run_path(os.path.join(os.path.dirname(__file__), "lan-quic-initial.py"))
            quic = module["InitialReader"]()
        except (OSError, AttributeError, ImportError):
            quic = None
    with socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, 0) as sock:
        if stats is not None:
            stats["receive_queue_bytes"] = receive_queue(sock)
        tcp = None if guarded else TcpHellos(stats)
        if guarded:
            hello_filter(sock, quic is not None, selected=leases)
        else:
            hello_filter(sock, quic is not None)
        sock.bind(("br0", 0x0800))
        sock.settimeout(0.25 if guarded else 1)
        packets = 0
        limit = 1024 if guarded else LIMIT
        while not flush and time.monotonic() < deadline and len(events) < limit:
            if guarded:
                check()
            try:
                if guarded:
                    packet, source = sock.recvfrom(4124)
                else:
                    packet = sock.recv(80 + MAX_HELLO + 5 * MAX_PARTS)
                packets += 1
                if stats is not None:
                    stats["packets"] = packets
                if packets > 12000:
                    if stats is not None:
                        stats["wire_reason"] = "packet_limit"
                    raise OSError("handshake batch limit")
                if guarded and (len(packet) < 20 or source[2] == 4 or
                                leases.get(socket.inet_ntoa(packet[12:16])) != source[4]):
                    continue
                event = host_event(packet, leases, int(time.time()), quic, tcp)
            except socket.timeout:
                if quic:
                    quic.expire()
                event = None
            if tcp and tcp.pending:
                tcp.expire()
            if tcp and tcp.changed:
                # Replace atomically. An early continuation can be missed,
                # but it must never be guessed or requested without a filter.
                hello_filter(sock, quic is not None, tcp.pending)
                tcp.changed = False
            if event:
                events.add(event)
        _, drops = struct.unpack("=II", sock.getsockopt(263, 6, 8))
        if stats is not None:
            stats["kernel_drops"] = drops
            stats["wire_reason"] = "kernel_drops" if drops else "pressure" if flush else "ok"
        if drops:
            raise OSError("incomplete handshakes")
        if guarded and len(events) >= limit:
            stats["wire_reason"] = "event_limit"
            raise OSError("host batch limit")


def slot_stats(start):
    return dict(started=start, packets=0, kernel_drops=None, wire_reason="reader_error",
                proxy_reason="unavailable", wire_discarded=0, proxy_candidates=0,
                tls_pending_started=0, tls_pending_completed=0, tls_pending_expired=0,
                tls_pending_tails=0, tls_pending_no_name=0, receive_queue_bytes=None,
                tls_pending_limited=0)


def publish(path, events, stats, *, write_events=True):
    limited = len(events) >= LIMIT
    if write_events:
        with open(path + ".tmp", "w", opener=lambda p, flags: os.open(p, flags | os.O_NOFOLLOW, 0o600)) as out:
            # Dropping part of a tuple could make conflicting names appear unique.
            if not limited:
                for event in sorted(events):
                    print(*event, sep="|", file=out)
        os.replace(path + ".tmp", path)
    if stats is not None:
        # A proxy ID may confirm an existing wire event.
        stats.update(at=int(time.time()), event_limit=limited,
                     proxy_added=len(events) - stats["wire_hosts"],
                     published=0 if limited else len(events))
        status = STATE + "/lan-flow-hosts.status"
        with open(status + ".tmp", "w", opener=lambda p, flags: os.open(p, flags | os.O_NOFOLLOW, 0o600)) as out:
            json.dump(stats, out, separators=(",", ":"))
        os.replace(status + ".tmp", status)


def main():
    os.umask(0o077)
    if LAB:
        signal.signal(signal.SIGUSR1, request_flush)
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
        started = time.time()
        start = int(started)
        offset = (start - 60) % 300
        fallback = start + (290 - offset if offset <= 30 else 280)
        duration = int(os.environ.get("GHOSTROUTE_EVIDENCE_DEADLINE", fallback)) - start
        if not 0 < duration <= 295:
            return
        deadline = time.monotonic() + duration - (started - start)
        stats = slot_stats(start) if LAB else None
        try:
            observe(leases, deadline, events, stats)
        except (OSError, AttributeError, struct.error):
            if LAB:
                stats["wire_discarded"] = len(events)
            events.clear()
            while not flush and time.monotonic() < deadline:
                time.sleep(min(1, max(0, deadline - time.monotonic())))
        # Do not start a log read while the router is under pressure.
        if LAB:
            stats["wire_hosts"] = len(events)
            # Only a complete, drop-checked set (or an empty rejection)
            # may survive a timeout in the independent proxy log read.
            stats["proxy_reason"] = "pressure" if flush else "not_completed"
            if not flush and os.environ.get("GHOSTROUTE_LAB_TRIAL") == "1":
                stats["proxy_reason"] = "trial"
            publish(path, events, stats)
            if flush or stats["proxy_reason"] == "trial":
                return
        if not flush:
            try:
                with open(LOG, "rb") as source:
                    source.seek(max(0, os.fstat(source.fileno()).st_size - 524288))
                    lines = source.read(524288).decode("utf-8", "replace").splitlines()
                for event in proxy_events(lines[-5000:], leases, int(time.time())):
                    events.add(event)
                    if LAB:
                        stats["proxy_candidates"] += 1
                if LAB:
                    stats["proxy_reason"] = "ok"
            except OSError:
                if LAB:
                    stats["proxy_reason"] = "unavailable"
        publish(path, events, stats, write_events=not LAB or len(events) != stats["wire_hosts"])


if __name__ == "__main__":
    main()
