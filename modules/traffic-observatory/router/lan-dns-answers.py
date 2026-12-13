#!/opt/bin/python3
"""Match IPv4 DNS exchanges on the LAN in RAM. Never export queries or packets."""
import ctypes
import fcntl
import hashlib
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
if LAB:
    if os.environ["GHOSTROUTE_LAB_STATE"] != "/tmp/ghostroute-lab/state" or os.getcwd() != "/tmp/ghostroute-lab":
        raise SystemExit(1)
    STATE = "/tmp/ghostroute-lab/state"
LIMIT = 6000
HISTORY = 20000
MAX_PACKET = 28 + 4096
HOST, OUTGOING = 0, 4
LABEL = re.compile(rb"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?")


def dns_name(data, pos, suffixes):
    # A pointer can only reference a previously decoded label boundary.
    # No recursion, forward references, pointers into other fields or cycles.
    labels = []
    while True:
        size = data[pos]
        if size == 0:
            tail = ""
            end = pos + 1
            break
        if size >= 192:
            target = ((size & 63) << 8) | data[pos + 1]
            tail = suffixes[target]
            end = pos + 2
            break
        value = data[pos + 1:pos + 1 + size]
        if not LABEL.fullmatch(value) or len(value) != size or len(labels) >= 127:
            raise ValueError("invalid DNS label")
        labels.append((pos, value.decode("ascii").lower()))
        pos += size + 1
    suffixes[pos] = tail
    for offset, label in reversed(labels):
        tail = label + "." + tail if tail else label
        if len(tail) > 253:
            raise ValueError("oversized name")
        suffixes[offset] = tail
    return tail, end


def parse_dns(data, reply):
    ident, flags, questions, answers, authority, extra = struct.unpack_from("!6H", data)
    if (questions != 1 or answers + authority + extra > 96 or
            (reply and (flags & ~0x0430 != 0x8180 or not answers)) or
            (not reply and (flags & ~0x0030 != 0x0100 or answers or authority or extra > 1))):
        raise ValueError("not a complete recursive DNS exchange")
    suffixes = {}
    question, pos = dns_name(data, 12, suffixes)
    if data[pos:pos+4] != b"\x00\x01\x00\x01" or "." not in question or not question.rsplit(".", 1)[1][0].isalpha():
        raise ValueError("expected an IN A question")
    pos += 4
    alias, addresses = {}, {}
    lifetime = 3600 if LAB else 600
    for index in range(answers + authority + extra):
        owner, pos = dns_name(data, pos, suffixes)
        kind, family, ttl, size = struct.unpack_from("!HHIH", data, pos)
        pos += 10
        end = pos + size
        if end > len(data):
            raise ValueError("truncated resource record")
        if index < answers:
            if family != 1 or ttl >= 2**31:
                raise ValueError("invalid answer")
            # Zero is retained solely as an expiry veto for the matching
            # dnsmasq line, which does not include TTL.
            if kind == 5:
                target, last = dns_name(data, pos, suffixes)
                if last != end or owner in alias or not target:
                    raise ValueError("ambiguous CNAME")
                alias[owner] = target, ttl
            elif kind == 1 and size == 4:
                addr = ipaddress.IPv4Address(data[pos:end])
                if LAB:
                    # A non-public sibling can shorten the RRset lifetime
                    # without becoming a publishable destination.
                    lifetime = min(lifetime, ttl)
                if addr.is_global and not addr.is_multicast:
                    addresses.setdefault(owner, []).append((str(addr), ttl))
            elif kind != 46:  # RRSIG is never an address.
                raise ValueError("unexpected answer type")
        elif kind == 41:
            if owner or index < answers + authority or ttl >> 16:
                raise ValueError("unsupported EDNS reply")
        elif not reply:
            raise ValueError("unexpected query record")
        pos = end
    if pos != len(data):
        raise ValueError("trailing bytes")
    owner = question
    while owner in alias:
        if owner in addresses:
            raise ValueError("CNAME also owns an address")
        owner, ttl = alias.pop(owner)
        lifetime = min(ttl, lifetime)
    if alias or (reply and set(addresses) != {owner}):
        raise ValueError("incomplete or unrelated CNAME chain")
    rrset = addresses.get(owner, ())
    # Conflicting TTLs in one A RRset must never prolong an association.
    for _, ttl in rrset:
        lifetime = min(lifetime, ttl)
    return ident, question, [(ip, lifetime) for ip, _ in rrset]


def consume(packet, direction, mac, local, leases, pending, now):
    if (len(packet) < 40 or len(packet) > MAX_PACKET or direction not in (HOST, OUTGOING)
            or packet[0] != 0x45 or packet[9] != 17 or int.from_bytes(packet[6:8], "big") & 0x3fff
            or int.from_bytes(packet[2:4], "big") != len(packet)):
        return ()
    src, dst = packet[12:16], packet[16:20]
    sport, dport, size = struct.unpack_from("!HHH", packet, 20)
    reply = direction == OUTGOING
    if reply:
        src, dst, sport, dport = dst, src, dport, sport
    if dport != 53 or sport in (0, 53) or size != len(packet) - 20:
        return ()
    client = socket.inet_ntoa(src)
    if client not in leases or (not reply and mac != leases[client]):
        return ()
    try:
        if dst != local:
            resolver = ipaddress.IPv4Address(bytes(dst))
            if not resolver.is_global or resolver.is_multicast:
                return ()
        ident, question, answers = parse_dns(packet[28:], reply)
    except (ValueError, KeyError, IndexError, struct.error):
        return ()
    # The same client socket can query several resolvers in parallel.
    key = client, bytes(dst), sport, ident
    if not reply:
        stamp, old = pending.get(key, (now, question))
        pending[key] = now, None if now - stamp <= 10 and old != question else question
        if len(pending) > LIMIT:
            raise OverflowError("query limit")
        return ()
    stamp, old = pending.pop(key, (now, None))
    if old != question or not 0 <= now - stamp <= 10:
        return ()
    return [(int(now), client, addr, question, ttl) for addr, ttl in answers]


def dns_filter(sock):
    class Instruction(ctypes.Structure):
        _fields_ = [("code", ctypes.c_ushort), ("jt", ctypes.c_ubyte),
                    ("jf", ctypes.c_ubyte), ("k", ctypes.c_uint32)]

    class Filter(ctypes.Structure):
        _fields_ = [("length", ctypes.c_ushort), ("instructions", ctypes.POINTER(Instruction))]

    # Match only incoming UDP questions and outgoing replies on the LAN.
    # Resolve the address policy in consume() before parsing a DNS message.
    program = [
        (0x20, 0, 0, 0xfffff000), (0x15, 0, 18, 0x0800),
        (0x30, 0, 0, 0), (0x15, 0, 16, 0x45),
        (0x30, 0, 0, 9), (0x15, 0, 14, 17),
        (0x28, 0, 0, 6), (0x45, 12, 0, 0x3fff),
        (0x20, 0, 0, 0xfffff004), (0x15, 0, 4, HOST),
        (0x28, 0, 0, 22), (0x15, 0, 8, 53),
        (0x30, 0, 0, 30), (0x45, 6, 5, 0x80),  # query
        (0x15, 0, 5, OUTGOING),
        (0x28, 0, 0, 20), (0x15, 0, 3, 53),
        (0x30, 0, 0, 30), (0x45, 0, 1, 0x80),   # answer
        (0x06, 0, 0, MAX_PACKET), (0x06, 0, 0, 0),
    ]
    code = (Instruction * len(program))(*program)
    sock.setsockopt(socket.SOL_SOCKET, 26, bytes(Filter(len(code), code)))  # SO_ATTACH_FILTER


flush = False


def request_flush(*_):
    global flush
    flush = True


def observe(leases, deadline):
    events, pending = set(), {}
    count = 0
    # Protocol 0 receives nothing before filter installation. ETH_P_ALL
    # after bind is necessary to receive the router's own outgoing replies.
    with socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, 0) as sock:
        local = fcntl.ioctl(sock.fileno(), 0x8915, b"br0" + bytes(253))[20:24]  # SIOCGIFADDR
        dns_filter(sock)
        sock.bind(("br0", 3))
        sock.settimeout(1)
        while not flush and time.monotonic() < deadline:
            try:
                packet, addr = sock.recvfrom(MAX_PACKET)
            except socket.timeout:
                continue
            count += 1
            now = time.time()
            if count % 256 == 0:
                pending = {key: pair for key, pair in pending.items() if 0 <= now - pair[0] <= 10}
            events.update(consume(packet, addr[2], addr[4], local, leases, pending, now))
            if len(events) > LIMIT or count > 40000:
                raise OverflowError("DNS batch limit")
        _, drops = struct.unpack("=II", sock.getsockopt(263, 6, 8))  # SOL_PACKET, PACKET_STATISTICS
        if drops:
            raise ValueError("incomplete DNS batch")
    return events


def private_file(path, flags):
    return os.open(path, flags | os.O_NOFOLLOW, 0o600)


def lease_tokens(batch, stable):
    # Bind each lease to one atomic TSV publication without exposing MACs.
    info = os.fstat(batch.fileno())
    prefix = f"{info.st_ino}|{info.st_mtime_ns}|{info.st_size}|".encode()
    return {ip: hashlib.sha256(prefix + ip.encode("ascii") + b"|" + mac).digest()
            for ip, mac in stable.items()}


def publish(path, events, start, stable):
    # The existing private tmpfs lock stays held by main. A missing, old or
    # interrupted marker can lose history but cannot name a new lease.
    with open(path + ".lock", "a+b", opener=private_file) as marker:
        info = os.fstat(marker.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o077:
            raise ValueError("unsafe DNS lease marker")
        if stable and os.path.exists(path) and 0 < info.st_size <= HISTORY * 32 and info.st_size % 32 == 0:
            marker.seek(0)
            tokens = {marker.read(32) for _ in range(info.st_size // 32)}
            with open(path, opener=private_file) as previous:
                owners = lease_tokens(previous, stable)
                carry(previous, events, start, {ip for ip, token in owners.items() if token in tokens})
        with open(path + ".tmp", "w", opener=private_file) as out:
            if len(events) <= HISTORY:
                previous = None
                for row in sorted(events):
                    # Sorting puts the shortest TTL first for identical evidence.
                    if row[:-1] != previous:
                        print(*row, sep="|", file=out)
                        previous = row[:-1]
            out.flush()
            marker.truncate(0)
            if events and len(events) <= HISTORY:
                active = {row[1] for row in events}
                marker.writelines(lease_tokens(out, {ip: stable[ip] for ip in active}).values())
            marker.flush()
        os.replace(path + ".tmp", path)


def carry(previous, events, start, clients):
    # Keep expiry information for the full DNS log join window. Otherwise
    # its TTL-less duplicate could revive an already expired answer.
    if not clients:
        return
    for index, line in enumerate(previous):
        if index >= HISTORY or len(line) > 320 or not line.endswith("\n"):
            raise ValueError("invalid prior DNS batch")
        stamp, client, remote, name, ttl = line.rstrip("\n").split("|")
        if 0 <= start - int(stamp) <= 600 and client in clients:
            events.add((int(stamp), client, remote, name, int(ttl)))


def publish_lifetimes(path, events, start, end, stable):
    """Keep complete lab observations, including expired and zero-TTL answers."""
    rows = {}
    if os.path.exists(path):
        with open(path, encoding="ascii", newline="", opener=private_file) as previous:
            if 0 <= start - os.fstat(previous.fileno()).st_mtime <= 30:
                for index in range(HISTORY + 1):
                    line = previous.readline(321)
                    if not line:
                        break
                    if index >= HISTORY or len(line) > 320 or not line.endswith("\n"):
                        raise ValueError("invalid DNS lifetime batch")
                    stamp, client, remote, name, ttl, mac = line[:-1].split("|")
                    if (not re.fullmatch(r"[0-9]{1,10}", stamp) or
                            not re.fullmatch(r"[0-9]{1,4}", ttl) or int(ttl) > 3600 or
                            not re.fullmatch(r"[0-9a-f]{12}", mac) or not 1 <= len(name) <= 253 or
                            "." not in name or not name.rsplit(".", 1)[1][:1].isalpha() or
                            not all(LABEL.fullmatch(label) for label in name.encode("ascii").split(b"."))):
                        raise ValueError("invalid DNS lifetime")
                    if (client not in stable or mac != stable[client].hex() or
                            not 0 <= end - int(stamp) <= 3600 or int(stamp) > start):
                        continue
                    addr = ipaddress.IPv4Address(remote)
                    if not addr.is_global or addr.is_multicast:
                        raise ValueError("invalid DNS destination")
                    key = (int(stamp), client, remote, name)
                    rows[key] = min(rows.get(key, 3600), int(ttl))
    for stamp, client, remote, name, ttl in events:
        if client in stable and start <= stamp <= end:
            key = (stamp, client, remote, name)
            rows[key] = min(rows.get(key, 3600), ttl)
            if len(rows) > HISTORY:
                # Publishing just a prefix could hide a conflict or expiry.
                rows.clear()
                break
    with open(path + ".tmp", "w", opener=private_file) as out:
        for key in sorted(rows):
            print(*key, rows[key], stable[key[1]].hex(), sep="|", file=out)
    os.replace(path + ".tmp", path)


def publish_observations(path, events, start, end, leases, final):
    stable = {ip: mac for ip, mac in leases.items() if final.get(ip) == mac}
    publish(path, {(*row[:4], min(row[4], 600)) for row in events if row[1] in stable}, start, stable)
    if LAB:
        lifetimes = os.path.join(os.path.dirname(path), "lan-dns-lifetimes.tsv")
        publish_lifetimes(lifetimes, events, start, end, stable)


def lease_map(lines, start, duration):
    # dnsmasq built without a real-time clock persists a duration instead of
    # Unix expiry. Check ownership again after the batch in either mode.
    leases = {}
    seen = set()
    for parts in map(str.split, lines):
        if len(parts) < 3 or not parts[0].isdigit():
            continue
        client = parts[2]
        if client in seen:
            leases.pop(client, None)
            continue
        seen.add(client)
        lifetime = int(parts[0])
        if lifetime and lifetime <= (duration if lifetime < 10**9 else start + duration):
            continue
        if re.fullmatch(r"(?:[\da-fA-F]{2}:){5}[\da-fA-F]{2}", parts[1]):
            leases[client] = bytes.fromhex(parts[1].replace(":", ""))
    return leases


def read_leases(start, duration):
    with open("/var/lib/misc/dnsmasq.leases") as source:
        return lease_map(source, start, duration)


def main():
    os.umask(0o077)
    if LAB:
        signal.signal(signal.SIGUSR1, request_flush)
    directory = os.lstat(STATE)
    if directory.st_uid or directory.st_mode != (stat.S_IFDIR | 0o700):
        return
    os.nice(10)
    path = STATE + "/lan-dns-answers.tsv"
    with open(path + ".lock", "a", opener=private_file) as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        start = int(time.time())
        offset = (start - 60) % 300
        fallback = start + (290 - offset if offset <= 30 else 280)
        duration = int(os.environ.get("GHOSTROUTE_EVIDENCE_DEADLINE", fallback)) - start
        if not 0 < duration <= 295:
            return
        deadline = time.monotonic() + duration
        leases = read_leases(start, duration)
        if not leases:
            return
        events = observe(leases, deadline)
        end = time.time()
        elapsed = duration + time.monotonic() - deadline if flush else duration
        if 0 < elapsed <= duration + 3 and abs(end - start - elapsed) <= 3:
            final = read_leases(int(end), 0)
            publish_observations(path, events, start, int(end), leases, final)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, OverflowError, AttributeError, struct.error):
        raise SystemExit(1)
