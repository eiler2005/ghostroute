#!/opt/bin/python3
"""Match IPv4 DNS exchanges on the LAN in RAM. Never export queries or packets."""
# guarded-dns-v1
# guarded-name-v2
import ctypes
import fcntl
import os
import re
import signal
import stat
import struct
import sys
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
    # Keep packet and publication dependencies out of the admission wait.
    import ipaddress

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
    import ipaddress
    import socket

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
    import socket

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


def observe(leases, deadline, check=None, stats=None, checkpoint=None):
    import socket

    events, pending = set(), {}
    count = 0
    inspect_prefix = checkpoint is not None
    prefix_due = deadline - (CAPTURE_END - PREFIX_END)
    # Protocol 0 receives nothing before filter installation. ETH_P_ALL
    # after bind is necessary to receive the router's own outgoing replies.
    with socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, 0) as sock:
        local = fcntl.ioctl(sock.fileno(), 0x8915, b"br0" + bytes(253))[20:24]  # SIOCGIFADDR
        dns_filter(sock)
        sock.bind(("br0", 3))
        sock.settimeout(0.25 if check is not None else 1)
        while not flush and time.monotonic() < deadline:
            if check is not None:
                check()
            if checkpoint is not None and time.monotonic() >= prefix_due:
                # Reading PACKET_STATISTICS resets it. Reject any earlier loss
                # immediately and still check the remaining span on exit.
                if struct.unpack("=II", sock.getsockopt(263, 6, 8))[1]:
                    raise GuardStopped("kernel_drops")
                checkpoint(events, leases)
                checkpoint = None
            try:
                packet, addr = sock.recvfrom(MAX_PACKET)
            except socket.timeout:
                continue
            count += 1
            if stats is not None:
                stats["packets"] = count
            now = time.time()
            if count % 256 == 0:
                pending = {key: pair for key, pair in pending.items() if 0 <= now - pair[0] <= 10}
            events.update(consume(packet, addr[2], addr[4], local, leases, pending, now))
            if len(events) > LIMIT or count > 40000:
                if stats is not None:
                    stats["loss_reason"] = "capture_limit"
                raise OverflowError("DNS batch limit")
        _, drops = struct.unpack("=II", sock.getsockopt(263, 6, 8))  # SOL_PACKET, PACKET_STATISTICS
        if stats is not None:
            stats["kernel_drops"] = drops
        if drops:
            if stats is not None:
                stats["loss_reason"] = "kernel_drops"
            if inspect_prefix:
                raise GuardStopped("kernel_drops")
            raise ValueError("incomplete DNS batch")
    return events


def private_file(path, flags):
    return os.open(path, flags | os.O_NOFOLLOW, 0o600)


def lease_tokens(batch, stable):
    import hashlib

    # Bind each lease to one atomic TSV publication without exposing MACs.
    info = os.fstat(batch.fileno())
    prefix = f"{info.st_ino}|{info.st_mtime_ns}|{info.st_size}|".encode()
    return {ip: hashlib.sha256(prefix + ip.encode("ascii") + b"|" + mac).digest()
            for ip, mac in stable.items()}


def carry_batch(path, marker, events, start, stable, check, *, limit=None):
    size = os.fstat(marker.fileno()).st_size
    if not 0 < size <= (limit or HISTORY) * 32 or size % 32:
        if limit is not None and os.stat(path).st_size:
            raise ValueError("invalid prefix history")
        return
    marker.seek(0)
    with open(path, opener=private_file) as previous:
        # Bound the match table by current leases, even for a long old marker.
        owners = {digest: ip for ip, digest in lease_tokens(previous, stable).items()}
        clients = set()
        for _ in range(size // 32):
            digest = marker.read(32)
            if len(digest) != 32:
                raise ValueError("short DNS lease marker")
            if digest in owners:
                clients.add(owners[digest])
        carry(previous, events, start, clients, check, limit=limit)


def publish(path, events, start, stable, check=None, ready=None, *, prefix=False):
    # The existing private tmpfs lock stays held by main. A missing, old or
    # interrupted marker can lose history but cannot name a new lease.
    with open(path + ".lock", "a+b", opener=private_file) as marker:
        info = os.fstat(marker.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o077:
            raise ValueError("unsafe DNS lease marker")
        if prefix:
            fcntl.flock(marker, fcntl.LOCK_EX | fcntl.LOCK_NB)
        elif stable and os.path.exists(path):
            carry_batch(path, marker, events, start, stable, check)
        if check is not None and len(events) > HISTORY:
            raise GuardStopped("history_limit")
        staged = path + (".guard.tmp" if check is not None else ".tmp")
        count = 0
        out = open(staged, "x" if check is not None else "w", opener=private_file)
        try:
            with out:
                if len(events) <= HISTORY:
                    previous = None
                    for row in sorted(events):
                        if check is not None:
                            check()
                        # Sorting puts the shortest TTL first for identical evidence.
                        if row[:-1] != previous:
                            print(*row, sep="|", file=out)
                            count += 1
                            previous = row[:-1]
                out.flush()
                tokens = ()
                if events and len(events) <= HISTORY:
                    active = {row[1] for row in events}
                    tokens = lease_tokens(out, {ip: stable[ip] for ip in active}).values()
                if check is not None:
                    check(force=True)
                    if ready is not None:
                        ready(staged)
                    check(force=True)
                # The marker is bound to the staged inode. An interrupted
                # commit invalidates carry-over from the old publication.
                marker.truncate(0)
                marker.writelines(tokens)
                marker.flush()
            os.replace(staged, path)
        finally:
            if check is not None and os.path.exists(staged):
                os.unlink(staged)
        return count


def carry(previous, events, start, clients, check=None, *, limit=None):
    # Keep expiry information for the full DNS log join window. Otherwise
    # its TTL-less duplicate could revive an already expired answer.
    if not clients:
        return
    # Reuse the bounded lease strings across the retained ten minutes.
    owners = {ip: ip for ip in clients}
    for index, line in enumerate(iter(lambda: previous.readline(321), "")):
        if check is not None:
            check()
        if index >= (limit or HISTORY) or len(line) > 320 or not line.endswith("\n"):
            raise ValueError("invalid prior DNS batch")
        stamp, client, remote, name, ttl = line.rstrip("\n").split("|")
        if 0 <= start - int(stamp) <= 600 and client in clients:
            events.add((int(stamp), owners[client], remote, name, int(ttl)))
            if check is not None and limit is None and len(events) > HISTORY:
                raise GuardStopped("history_limit")


def publish_lifetimes(path, events, start, end, stable):
    import ipaddress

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


def publish_observations(path, events, start, end, leases, final, check=None, ready=None):
    stable = {ip: mac for ip, mac in leases.items() if final.get(ip) == mac}
    if check is not None and not LAB:
        # The guarded capture owns this set until publication. Keep the existing
        # tuples and let carry-over use the same table. Prefix snapshots are separate.
        for row in tuple(events):
            if row[1] not in stable:
                events.remove(row)
            elif row[4] > 600:
                events.remove(row)
                events.add((*row[:4], 600))
        rows = events
    else:
        rows = {(*row[:4], min(row[4], 600)) for row in events if row[1] in stable}
    count = publish(path, rows, start, stable, check, ready)
    if LAB:
        lifetimes = os.path.join(os.path.dirname(path), "lan-dns-lifetimes.tsv")
        publish_lifetimes(lifetimes, events, start, end, stable)
    return count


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



FACTS = "/tmp/ghostroute-lan-flow"
TRIAL = "/tmp/ghostroute-name-trial"
MODE = "/jffs/configs/traffic-name-observer"
PROC = "/proc"
GUARD_STATUS = "lan-dns-guard.status.json"
GUARD_HISTORY = "lan-dns-guard.history.jsonl"
CAPTURE_END = 293
PREFIX_END = 150
PREFIX_LIMIT = 1024
NAME_V2 = "/tmp/ghostroute-name-v2"
IOWAIT_LIMITS = ((10, 20, 12), (35, 15, 8), (60, 10, 7))
MIB = 1024
OWNER = 0


class GuardStopped(Exception):
    """Fixed reason codes for the aggregate journal."""


def directory_fd(path):
    if sys.platform != "linux":
        raise GuardStopped("not_linux")
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if info.st_uid != OWNER or info.st_mode != (stat.S_IFDIR | 0o700):
            raise GuardStopped("unsafe_directory")
        # Linux statfs starts with a native long f_type.
        fs = (ctypes.c_long * 32)()
        if ctypes.CDLL(None).fstatfs(fd, ctypes.byref(fs)) or fs[0] != 0x01021994:
            raise GuardStopped("not_tmpfs")
        return fd
    except BaseException:
        os.close(fd)
        raise


def private_info(info):
    return (info.st_uid == OWNER and info.st_mode == (stat.S_IFREG | 0o600)
            and info.st_nlink == 1)


def evidence_signature(path):
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return None
    if not private_info(info):
        raise GuardStopped("output_conflict")
    return [info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size]


def read_private(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(source.fileno())
        if not private_info(info):
            raise GuardStopped("unsafe_private_file")
        return source.read(limit), info


def guard_resources():
    def values(file, names):
        result = {}
        with open(PROC + "/" + file) as source:
            for line in source:
                key, _, tail = line.partition(":")
                if key in names:
                    value, unit = tail.split()
                    if unit != "kB":
                        raise ValueError
                    result[key] = int(value)
        return [result[name] for name in names]

    ram, swap = values("meminfo", ("MemAvailable", "SwapTotal"))
    rss, = values("self/status", ("VmRSS",))
    with open(PROC + "/loadavg") as source:
        one, five = map(float, source.readline(128).split()[:2])
    with open(PROC + "/stat") as source:
        fields = source.readline(256).split()
    ticks = list(map(int, fields[1:9]))
    if (fields[0] != "cpu" or len(ticks) < 5 or min(ram, swap, *ticks) < 0
            or rss <= 0 or not (0 <= one < float("inf") and 0 <= five < float("inf"))):
        raise ValueError
    return ram, swap, rss, max(one, five), sum(ticks), ticks[4]


def launch_budget(preflight, epoch, now):
    """Only the current cron slot may account for the reader's own startup."""
    match = re.fullmatch(r"([0-9]{10}):([0-9]{1,10})", preflight or "")
    if not match:
        return 0, 0
    stamp, available = map(int, match.groups())
    if not epoch <= stamp <= now <= stamp + 5 or available < 200 * MIB:
        return 0, 0
    # VmRSS includes shared code pages. Only consider anonymous resident
    # memory, once, before capture. Older kernels keep the strict threshold.
    try:
        with open(PROC + "/self/status", "rb") as source:
            for line in source:
                if line.startswith(b"RssAnon:"):
                    value = re.fullmatch(rb"RssAnon:\s+([0-9]{1,10})\s+kB\n", line)
                    if value:
                        return stamp + 5, int(value[1])
                    break
    except OSError:
        pass
    return 0, 0


class GuardedDNS:
    start_minimum = 200 * MIB

    def __init__(self, epoch, clock=time, *, preflight=None):
        self.preflight = preflight
        self.credit_until = self.startup_anon = 0
        self.epoch, self.clock = epoch, clock
        self.wall, self.mono = clock.time(), clock.monotonic()
        self.sample_time = None
        self.last_cpu = None
        self.iowait = None
        self.iowait_runs = dict.fromkeys((pct for pct, _, _ in IOWAIT_LIMITS), 0)
        self.low_since = None
        self.interrupted = False
        self.batch = None
        self.prefix_pair = None
        self.row = dict(epoch=epoch, outcome="skipped", reason="", rows=None, handoff=None, min_ram_kib=None,
                        peak_rss_kib=0, max_iowait_pct=0, start_s=None, stop_s=None)

    def stop(self, *_):
        self.interrupted = True

    def configuration(self):
        try:
            enabled, _ = read_private(MODE, 5)
        except (OSError, GuardStopped):
            raise GuardStopped("mode_disabled") from None
        if enabled != b"dns\n":
            raise GuardStopped("mode_disabled")
        if os.path.lexists(TRIAL):
            raise GuardStopped("trial_conflict")
        for directory in (STATE, FACTS):
            if any(os.path.lexists(directory + "/" + flag)
                   for flag in ("dns.disabled", "hosts.disabled", "events.disabled")):
                raise GuardStopped("disabled_flag")
        if any(os.path.lexists(STATE + "/lan-flow-hosts.tsv" + suffix)
               for suffix in ("", ".lock", ".tmp")):
            raise GuardStopped("hosts_conflict")

    def confirm_facts(self):
        try:
            line, info = read_private(FACTS + "/lan-flow-facts.status", 1024)
        except (OSError, GuardStopped):
            raise GuardStopped("facts_unavailable") from None
        fields = line.split(b"|", 3)
        if (not self.epoch <= info.st_mtime <= self.clock.time()
                or len(fields) != 4 or fields[2] not in (
                    b"reason=sampled", b"reason=baseline_initialized", b"reason=no_new_deltas")):
            raise GuardStopped("facts_unavailable")
        # This poll publishes the previous slot. Keep only the three counts
        # needed to reconcile it with the VPS after the RAM status rotates.
        metrics = {}
        if len(line) < 1024:
            for field in fields[3].rstrip(b"\n").split(b"|"):
                key, _, value = field.partition(b"=")
                if key in (b"facts", b"input_capped", b"dropped_groups"):
                    if key in metrics or not 0 < len(value) <= 10 or not value.isdigit():
                        return
                    metrics[key] = int(value)
        if len(metrics) == 3:
            self.row["handoff"] = {key.decode("ascii"): value for key, value in metrics.items()}

    def check(self, *, force=False, starting=False):
        if self.interrupted:
            raise GuardStopped("signal")
        now = self.clock.monotonic()
        if not force and self.sample_time is not None and now - self.sample_time < 1:
            return ""
        wall = self.clock.time()
        if abs(wall - self.wall - (now - self.mono)) > 3:
            raise GuardStopped("clock_changed")
        if wall >= self.epoch + 298:
            raise GuardStopped("publication_timeout")
        self.configuration()
        try:
            ram, swap, rss, load, total, wait = guard_resources()
        except (OSError, ValueError, KeyError, IndexError):
            raise GuardStopped("resource_probe_failed") from None
        if self.last_cpu is None:
            self.last_cpu = now, total, wait
        old_at, old_total, old_wait = self.last_cpu
        if now - old_at >= 1:
            elapsed = now - old_at
            diff, held = total - old_total, wait - old_wait
            self.iowait = 100 * held / diff if diff > 0 and 0 <= held <= diff else None
            if self.iowait is None:
                raise GuardStopped("iowait_unavailable")
            for pct, seconds in self.iowait_runs.items():
                self.iowait_runs[pct] = seconds + elapsed if self.iowait >= pct else 0
            self.last_cpu = now, total, wait
        self.sample_time = now
        self.prefix_headroom = ram >= self.start_minimum and rss <= 30 * MIB
        previous = self.row["min_ram_kib"]
        self.row["min_ram_kib"] = ram if previous is None else min(previous, ram)
        self.row["peak_rss_kib"] = max(self.row["peak_rss_kib"], rss)
        if self.iowait is not None:
            self.row["max_iowait_pct"] = max(self.row["max_iowait_pct"], round(self.iowait))
        if starting:
            self.row["admission"] = dict(ram_kib=ram, load=load, iowait_pct=self.iowait)
        if swap:
            raise GuardStopped("swap_enabled")
        if rss > 32 * MIB:
            raise GuardStopped("rss_limit")
        if ram < 100 * MIB:
            raise GuardStopped("memory_below_100_mib")
        # Waiting for the first safe sample also consumes memory.
        if ram < 150 * MIB:
            raise GuardStopped("memory")
        if ram >= 180 * MIB:
            self.low_since = None
        elif self.low_since is None:
            self.low_since = now
        handoff = wall >= self.epoch + 280
        if self.low_since is not None and now - self.low_since >= (5 if handoff else 10):
            raise GuardStopped("memory")
        if starting:
            credit = 0
            # A small backward clock correction must never prolong the receipt.
            checked_at = max(wall, self.wall + (now - self.mono))
            if checked_at <= self.credit_until and 0 < self.startup_anon <= rss <= 30 * MIB:
                credit = min(self.startup_anon, 10 * MIB)
                self.row["admission"]["credit_kib"] = credit
            if ram + credit < self.start_minimum:
                return "start_memory"
            if load > 6:
                return "load"
            return "iowait" if self.iowait is None or self.iowait >= 10 else ""
        if load > 6:
            raise GuardStopped("load")
        if any(self.iowait_runs[pct] >= (late if handoff else normal)
               for pct, normal, late in IOWAIT_LIMITS):
            raise GuardStopped("iowait")
        return ""

    def admission(self):
        self.credit_until, self.startup_anon = launch_budget(self.preflight, self.epoch, self.wall)
        launch_until = self.epoch + 25
        reason = "start_window_elapsed"
        while self.clock.time() <= launch_until:
            reason = self.check(force=True, starting=True)
            if not reason:
                break
            remaining = launch_until - self.clock.time()
            if remaining <= 0:
                break
            self.clock.sleep(min(1, remaining))
        # A normal wakeup just past the deadline must not mask the guard
        # that kept the observer idle. Never start a late capture.
        if reason:
            raise GuardStopped(reason)
        started = self.clock.time()
        if started > launch_until:
            raise GuardStopped("start_window_elapsed")
        return started

    def capture(self, path):
        started = self.admission()
        self.row["start_s"] = int(started - self.epoch)
        duration = self.epoch + CAPTURE_END - started
        deadline = self.clock.monotonic() + duration
        leases = read_leases(int(started), duration)
        if not leases:
            raise GuardStopped("no_leases")
        self.check(force=True)
        events = self.capture_dns(leases, deadline)
        ended = self.clock.time()
        if self.clock.monotonic() < deadline or flush:
            raise GuardStopped("incomplete_observation")
        final = read_leases(int(ended), 0)
        self.check(force=True)
        self.dns_counts(events, leases, final)
        return publish_observations(path, events, int(started), int(ended), leases, final,
                                    self.check, self.prepare_commit)

    def capture_dns(self, leases, deadline):
        return observe(leases, deadline, self.check, checkpoint=self.checkpoint)

    def checkpoint(self, events, leases):
        # Stage a bounded, separate generation while the resource guard is
        # healthy. No packet processing or publication after a pressure stop.
        self.check(force=True)
        end = int(self.clock.time())
        if not PREFIX_END <= end - self.epoch < PREFIX_END + 10:
            return
        try:
            current = read_leases(end, 0)
        except (OSError, ValueError):
            return
        # Match the publisher's shortest lifetime for the same answer.
        previous = None
        positive = zero = 0
        clients = set()
        for row in sorted(events):
            client = row[1]
            if client not in leases or leases[client] != current.get(client):
                return
            clients.add(client)
            if row[:-1] != previous:
                previous = row[:-1]
                if row[-1]:
                    positive += 1
                else:
                    zero += 1
        self.check(force=True)
        self.row["prefix"] = dict(end_s=end - self.epoch, clients=len(clients),
                                  positive=positive, zero=zero)
        if (not events or len(events) > PREFIX_LIMIT or not self.prefix_headroom
                or self.iowait is None or self.iowait >= 10 or os.path.lexists(NAME_V2)
                or os.path.lexists(FACTS + "/dns.partial.disabled")):
            return
        path = STATE + "/lan-dns-prefix.tsv"
        try:
            if evidence_signature(path) is not None:
                return
            evidence_signature(path + ".lock")
        except (OSError, GuardStopped):
            return
        try:
            staged = set(events)
            stable = {ip: mac for ip, mac in leases.items() if current.get(ip) == mac}
            start = self.epoch + self.row["start_s"]
            if self.batch:
                # Retain earlier conflicts and TTL vetoes from the full
                # generation. Never read or promote an older prefix.
                prior = STATE + "/lan-dns-answers.tsv"
                if not self.previous_complete or evidence_signature(prior) != self.batch:
                    return
                with open(prior + ".lock", "rb", opener=private_file) as marker:
                    carry_batch(prior, marker, staged, start, stable, self.check, limit=PREFIX_LIMIT)
                if len(staged) > PREFIX_LIMIT:
                    return
            publish(path, staged, start, stable, self.check, prefix=True)
            self.prefix_pair = [evidence_signature(path), evidence_signature(path + ".lock")]
        except (OSError, ValueError):
            return

    def discard_prefix(self, pair):
        if not pair:
            return
        path = STATE + "/lan-dns-prefix.tsv"
        try:
            if pair == [evidence_signature(path), evidence_signature(path + ".lock")]:
                os.unlink(path)
        except (OSError, GuardStopped):
            pass

    def dns_counts(self, events, leases, final):
        pass

    def artifact(self, name, data):
        path = STATE + "/" + name
        evidence_signature(path)
        stage = path + ".tmp"
        if evidence_signature(stage) is not None:
            os.unlink(stage)
        with open(stage, "xb", opener=private_file) as output:
            output.write(data)
        os.replace(stage, path)

    def status(self, outcome, candidate=None):
        import json

        payload = dict(self.row, outcome=outcome, batch=self.batch, candidate=candidate)
        if self.row.get("partial"):
            payload["prefix_pair"] = self.prefix_pair
        self.artifact(GUARD_STATUS, json.dumps(payload, separators=(",", ":")).encode("ascii") + b"\n")

    def prepare_commit(self, stage):
        # A SIGKILL between TSV rename and final status must not make a
        # correctly completed batch look foreign to the next cron slot.
        self.status("committing", evidence_signature(stage))

    def finish(self):
        import json

        self.row["stop_s"] = max(0, int(self.clock.time() - self.epoch))
        line = json.dumps(self.row, separators=(",", ":")).encode("ascii") + b"\n"
        self.status(self.row["outcome"])
        try:
            history, _ = read_private(STATE + "/" + GUARD_HISTORY, 128 * 1024 + 1)
        except FileNotFoundError:
            history = b""
        if len(history) > 128 * 1024:
            history = b""
        lines = history.splitlines(keepends=True)
        retained = b"".join(lines[-287:]) + line
        if len(retained) > 128 * 1024:
            retained = retained[-128 * 1024 - 1:].partition(b"\n")[2]
        self.artifact(GUARD_HISTORY, retained)

    def run(self):
        import json

        path = STATE + "/lan-dns-answers.tsv"
        prior = {}
        try:
            status, _ = read_private(STATE + "/" + GUARD_STATUS, 2048)
            prior = json.loads(status)
            if not isinstance(prior, dict):
                raise ValueError
        except FileNotFoundError:
            pass
        except (OSError, GuardStopped, ValueError, KeyError, TypeError):
            raise GuardStopped("status_conflict") from None
        try:
            observed = evidence_signature(path)
            if observed not in (None, prior.get("batch"), prior.get("candidate")):
                raise GuardStopped("output_conflict")
            self.batch = observed
            self.previous_complete = prior.get("outcome") == "complete" and "planned_mode" not in prior
            self.confirm_facts()
            self.configuration()
            # The stock DNS lock doubles as the lease marker.
            with open(path + ".lock", "a+b",
                      opener=lambda p, flags: private_file(p, flags | os.O_NONBLOCK)) as lock:
                if not private_info(os.fstat(lock.fileno())):
                    raise GuardStopped("lock_conflict")
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    raise GuardStopped("lock_conflict") from None
                try:
                    if os.path.lexists(path + ".tmp") or evidence_signature(path) != observed:
                        raise GuardStopped("output_conflict")
                    if evidence_signature(path + ".guard.tmp") is not None:
                        os.unlink(path + ".guard.tmp")
                    self.discard_prefix(prior.get("prefix_pair"))
                    self.status("running")
                    self.row["rows"] = self.capture(path)
                    self.batch = evidence_signature(path)
                    self.row.pop("prefix", None)
                    self.row["outcome"] = "complete"
                finally:
                    if (self.row["outcome"] != "complete" and self.batch is not None
                            and evidence_signature(path) == self.batch):
                        os.unlink(path)
                        self.batch = None
        except GuardStopped as exc:
            self.row["reason"] = str(exc)
            if self.prefix_pair and str(exc) in ("memory", "iowait"):
                self.row["partial"] = True
        except (OSError, ValueError, OverflowError, AttributeError, struct.error):
            self.row["reason"] = "observer_error"
        if not self.row.get("partial"):
            self.discard_prefix(self.prefix_pair)
        self.finish()
        return 0 if self.row["outcome"] == "complete" else 1


class GuardedV2(GuardedDNS):
    def __init__(self, epoch, controller):
        super().__init__(epoch)
        self.controller = controller
        self.root = controller["ROOT"]
        self.plan = controller["plan"]()
        kind, first, end = self.plan
        self.slot = f"{self.root}/{epoch}"
        if not first <= epoch < end or controller["shell_row"](epoch, None)["reason"] != "reader_no_receipt":
            raise GuardStopped("plan_inactive")
        self.mode = controller["planned"](kind, (epoch - first) // 300)
        if kind == "admission":
            self.start_minimum = 180 * MIB
        self.row.update(planned_mode=self.mode, packets=0, kernel_drops=None, source_rows=None,
                        loss_reason=None, eligible_clients=None, eligible_dns_rows=None,
                        post_run_ram_kib=None)

    def configuration(self):
        super().configuration()
        if (os.path.lexists(self.root + "/stop") or os.path.lexists(self.root + "/expired") or
                self.controller["plan"]() != self.plan):
            raise GuardStopped("plan_inactive")

    def selected(self):
        try:
            return self.controller["selected_clients"]()
        except (OSError, ValueError, TimeoutError):
            raise GuardStopped("policy_unavailable") from None

    def capture_dns(self, leases, deadline):
        self.selected_at_start = self.selected()
        self.row["eligible_clients"] = len(self.selected_at_start.intersection(leases))
        return observe(leases, deadline, self.check, self.row)

    def dns_counts(self, events, leases, final):
        selected = self.selected()
        stable = {ip for ip in leases if leases[ip] == final.get(ip)}
        self.row["source_rows"] = sum(row[1] in stable for row in events)
        self.row["eligible_dns_rows"] = sum(
            row[1] in stable and row[1] in self.selected_at_start and row[1] in selected for row in events)

    def capture_hosts(self):
        import hashlib

        import runpy

        self.admission()
        scripts = os.path.dirname(__file__)
        for filename in ("lan-flow-hosts.py", "lan-quic-initial.py"):
            info = os.lstat(os.path.join(scripts, filename))
            if info.st_uid != OWNER or not stat.S_ISREG(info.st_mode) or info.st_mode & 0o022:
                raise GuardStopped("reader_conflict")
        hosts = runpy.run_path(os.path.join(scripts, "lan-flow-hosts.py"))
        initial = runpy.run_path(os.path.join(scripts, "lan-quic-initial.py"))["InitialReader"]()
        selected = self.selected()
        started = self.admission()
        self.row["start_s"] = int(started - self.epoch)
        duration = self.epoch + CAPTURE_END - started
        deadline = self.clock.monotonic() + duration
        leases = {ip: mac for ip, mac in read_leases(int(started), duration).items() if ip in selected}
        self.row["eligible_clients"] = len(leases)
        if not leases:
            raise GuardStopped("no_eligible_leases")
        events = set()
        stats = hosts["slot_stats"](int(started))
        try:
            hosts["observe"](leases, deadline, events, stats, check=self.check, initial=initial)
        finally:
            loss = stats["wire_reason"]
            self.row.update(packets=stats["packets"], kernel_drops=stats["kernel_drops"],
                            loss_reason=loss if loss in ("kernel_drops", "packet_limit", "event_limit") else None)
        if self.clock.monotonic() < deadline:
            raise GuardStopped("incomplete_observation")
        final = read_leases(int(self.clock.time()), 0)
        stable = {ip for ip in self.selected() if ip in leases and leases[ip] == final.get(ip)}
        accepted = [row for row in events if row[1] in stable]
        self.row["source_rows"] = len(accepted)
        self.check(force=True)
        stage = self.slot + "/hosts.tmp"
        with open(stage, "x", opener=private_file) as output:
            for row in sorted(accepted):
                ip = row[1]
                lease_digest = hashlib.sha256(f"{self.epoch}|{ip}|".encode() + leases[ip]).hexdigest()
                print(*row, lease_digest, sep="|", file=output)
        self.check(force=True)
        os.replace(stage, self.slot + "/hosts.tsv")
        self.row["rows"] = len(accepted)

    def finish(self):
        if self.row["reason"] == "observer_error" and self.row["loss_reason"]:
            self.row["reason"] = self.row["loss_reason"]
        try:
            self.row["post_run_ram_kib"] = guard_resources()[0]
        except (OSError, ValueError, KeyError, IndexError):
            pass
        self.row["stop_s"] = max(0, int(self.clock.time() - self.epoch))
        self.controller["atomic"](self.slot + "/reader.json", self.controller["encode"](
            dict(self.row, publication=self.batch if self.mode == "dns" else None)))
        if self.mode == "dns":
            super().finish()

    def run(self):
        if self.mode == "dns":
            return super().run()
        try:
            self.confirm_facts()
            self.configuration()
            # Share the stock DNS lease lock as well as the scheduler lock.
            # An independently started older DNS reader must not overlap.
            path = STATE + "/lan-dns-answers.tsv.lock"
            with open(path, "a+b",
                      opener=lambda p, flags: private_file(p, flags | os.O_NONBLOCK)) as lock:
                if not private_info(os.fstat(lock.fileno())):
                    raise GuardStopped("lock_conflict")
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    raise GuardStopped("lock_conflict") from None
                self.capture_hosts()
            self.row["outcome"] = "complete"
        except GuardStopped as exc:
            self.row["reason"] = str(exc)
        except (OSError, ValueError, OverflowError, AttributeError, ImportError, struct.error):
            self.row["reason"] = self.row["loss_reason"] or "observer_error"
        finally:
            if os.path.lexists(self.slot + "/hosts.tmp"):
                os.unlink(self.slot + "/hosts.tmp")
        self.finish()
        return 0 if self.row["outcome"] == "complete" else 1


def guarded_main(v2=False):
    if LAB or os.geteuid() != OWNER:
        return 1
    started = time.time()
    epoch = int(started) - (int(started) - 60) % 300
    if (started > epoch + 25
            or os.environ.get("GHOSTROUTE_EVIDENCE_DEADLINE") != str(epoch + CAPTURE_END)):
        return 1
    fd = directory_fd(STATE)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        os.close(directory_fd(FACTS))
        if v2:
            import runpy

            helper = os.path.join(os.path.dirname(__file__), "lan-name-v2.py")
            info = os.lstat(helper)
            if info.st_uid != OWNER or not stat.S_ISREG(info.st_mode) or info.st_mode & 0o022:
                return 1
            controller = runpy.run_path(helper)
            os.close(directory_fd(controller["ROOT"]))
            guard = GuardedV2(epoch, controller)
        else:
            guard = GuardedDNS(epoch, preflight=os.environ.get("GHOSTROUTE_DNS_PREFLIGHT"))
        signal.signal(signal.SIGTERM, guard.stop)
        signal.signal(signal.SIGINT, guard.stop)
        os.nice(10)
        return guard.run()
    finally:
        os.close(fd)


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
        if sys.argv[1:] in (["--guarded"], ["--guarded-v2"]):
            os.umask(0o077)
            raise SystemExit(guarded_main(sys.argv[1] == "--guarded-v2"))
        if len(sys.argv) != 1:
            raise SystemExit(2)
        main()
    except (OSError, ValueError, OverflowError, AttributeError, struct.error, GuardStopped):
        raise SystemExit(1)
