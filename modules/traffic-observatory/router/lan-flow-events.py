#!/opt/bin/python3
"""Listen between LAN snapshots. Only the snapshot job publishes flow facts."""
# guarded-dns-consumer-v1
# guarded-name-consumer-v2
import fcntl
import ipaddress
import os
import re
import signal
import socket
import stat
import struct
import sys
import time

STATE = "/tmp/ghostroute-lan-flow"
if "GHOSTROUTE_LAB_STATE" in os.environ:
    if os.environ["GHOSTROUTE_LAB_STATE"] != "/tmp/ghostroute-lab/state" or os.getcwd() != "/tmp/ghostroute-lab":
        raise SystemExit(1)
    STATE = "/tmp/ghostroute-lab/state"
BASELINE = STATE + "/lan-flow-facts.prev"
BATCH = STATE + "/lan-flow-facts.events"
MAX_FLOWS = 6000
PRODUCTION_EVIDENCE = "/tmp/ghostroute-traffic-evidence"
DNS_OPT_IN = "/jffs/configs/traffic-name-observer"
NAME_TRIAL = "/tmp/ghostroute-name-trial"
NAME_V2 = "/tmp/ghostroute-name-v2"
DNS_READER = os.path.join(os.path.dirname(__file__), "lan-dns-answers.py")
DHCP_LEASES = "/var/lib/misc/dnsmasq.leases"
WIRE_LIMIT = 20000

# linux/netfilter/nfnetlink_conntrack.h. Netlink headers are native endian,
# addresses, ports and CTA_COUNTERS_BYTES are network endian.
NETLINK_NETFILTER = 12
GROUPS = 1 | 4  # NFNLGRP_CONNTRACK_NEW and NFNLGRP_CONNTRACK_DESTROY
NEW, GET, DELETE = 0x100, 0x101, 0x102
CREATE = 0x400
REQUEST_DUMP = 0x301  # NLM_F_REQUEST | NLM_F_ROOT | NLM_F_MATCH
DUMP_INTR = 0x10
DONE = 3
TUPLE_ORIG, TUPLE_REPLY, COUNTERS_ORIG, COUNTERS_REPLY, ID, ZONE = 1, 2, 9, 10, 12, 18


def records(data, header):
    pos = 0
    while pos < len(data):
        size, kind, *rest = header.unpack_from(data, pos)
        if size < header.size or pos + size > len(data):
            raise ValueError("invalid netlink length")
        yield kind, rest, data[pos + header.size:pos + size]
        pos += (size + 3) & ~3


ATTR = struct.Struct("=HH")
MESSAGE = struct.Struct("=IHHII")


def attrs(data):
    return {key & 0x3fff: value for key, _, value in records(data, ATTR)}


def lan_clients():
    with open("/var/lib/misc/dnsmasq.leases") as leases:
        return {row[2] for row in map(str.split, leases) if len(row) >= 3}


def lan_flow(fields, lan):
    if fields.get(ZONE, b"\0\0") != b"\0\0":
        return None
    original = attrs(fields[TUPLE_ORIG])
    if original.get(3, b"\0\0") != b"\0\0":  # CTA_TUPLE_ZONE
        return None
    addresses, proto = attrs(original[1]), attrs(original[2])
    client = socket.inet_ntoa(addresses[1])
    transport = {b"\x06": "tcp", b"\x11": "udp"}.get(proto[1])
    if client not in lan or not transport:
        return None
    remote = ipaddress.IPv4Address(addresses[2])
    if not remote.is_global or remote.is_multicast:
        return None
    destination = str(remote)
    if destination in lan:
        return None
    # After DNAT the reply source is the translated destination. Require
    # another known client, since REDIRECT also rewrites it to the router.
    if TUPLE_REPLY in fields:
        reply = attrs(fields[TUPLE_REPLY])
        source = attrs(reply.get(1, b"")).get(1)
        if source is not None and source != addresses[1] and socket.inet_ntoa(source) in lan:
            return None
    if len(fields.get(ID, b"")) != 4:
        raise ValueError("missing conntrack identity")
    sport, = struct.unpack("!H", proto[2])
    dport, = struct.unpack("!H", proto[3])
    return client, destination, dport, transport, sport


def baseline_ids(lines):
    """Only track a final counter when an earlier snapshot saw that kernel ID."""
    known = {}
    lines = iter(lines)
    for index, line in enumerate(lines):
        if line.startswith(b"#"):
            # A completed quiet poll is a valid anchor for NEW events but
            # has no prior counters to match against a standalone DESTROY.
            if index or line != b"#empty-v1\n" or next(lines, None) is not None:
                raise ValueError("invalid empty baseline")
            return {}
        row = line.decode("ascii").rstrip("\n").split("|")
        if len(row) >= 12 and row[6] == "1" and row[9].startswith("id-"):
            key = row[0], row[1], int(row[2]), row[3], int(row[8])
            known[key] = row[9][3:]
    return known


def rows(path, limit):
    if not path or os.path.islink(path) or not os.path.isfile(path):
        return
    with open(path, encoding="utf-8", errors="replace") as stream:
        for n, line in enumerate(stream):
            if n >= limit:
                raise ValueError("unbounded evidence")
            if line.endswith("\n") and len(line) <= 4096:
                yield line[:-1].split("|")


def hostname(value):
    name = value.rstrip(".").lower()
    if (len(name) <= 253 and "." in name and name.isascii() and not name.replace(".", "").isdigit()
            and all(0 < len(label) <= 63 and label.strip("-") == label and label.replace("-", "").isalnum()
                    for label in name.split("."))):
        return name
    return ""


def complete_batch(events, baseline, now):
    # The client ledger also reads raw bindings. Do not offer a promotion
    # for a partial, stale or unrelated handoff even before the shell join.
    header = next(rows(events, 1), ())
    if (len(header) != 4 or header[0] != str(os.stat(baseline).st_ino) or
            not all(value.isdigit() and len(value) <= 10 for value in header[1:3])):
        return False
    start, finish = map(int, header[1:3])
    return (int(now) - 330 <= start <= finish <= int(now) <= finish + 45
            and header[3] == time.strftime("%Y-%m-%d", time.localtime(start)))


def valid_shared(key, born, stream, digest, descriptor, previous):
    """Recheck the complete birth set before accepting a late direct proof."""
    import hashlib

    if not 2 <= len(previous) <= 32 or len(descriptor) > 384:
        return False
    for domain, stamp in previous.items():
        suffix = domain.rsplit(".", 1)[-1]
        if (not domain or hostname(domain) != domain or len(suffix) < 2 or
                not suffix[0].isalpha() or not 0 <= born - stamp <= 600):
            return False
    canonical = ",".join(f"{born - previous[name]}:{name}" for name in sorted(previous))
    payload = "|".join(("shared-v1", *key[:4], stream, str(born), canonical))
    return canonical == descriptor and hashlib.sha256(payload.encode("ascii")).hexdigest() == digest


def wire_revoked(previous, born, packets):
    # Match the original observation or a later pre-birth refresh.
    # An older short TTL cannot cancel a valid refresh.
    # A missing packet alone could be rotation, not evidence of expiry.
    latest, confirmed = {}, set()
    for ts, domain, ttl in packets:
        if domain not in previous or not 0 <= born - ts <= 600:
            continue
        if ts < previous[domain] - 1:
            continue
        if ttl or abs(previous[domain] - ts) <= 1:
            confirmed.add(domain)
        # A tie takes the shortest TTL, regardless of packet order.
        latest[domain] = max(latest.get(domain, (-1, False)), (ts, ttl <= born - ts))
    return any(latest[domain][1] for domain in confirmed)


def wire_owners(path, now, leases="/var/lib/misc/dnsmasq.leases"):
    """Recheck the pilot's last publication even when a reader was skipped."""
    try:
        batch = os.lstat(path)
        marker = os.lstat(path + ".lock")
    except FileNotFoundError:
        return set()
    if (not stat.S_ISREG(batch.st_mode) or not stat.S_ISREG(marker.st_mode) or
            marker.st_nlink != 1 or marker.st_mode & 0o077 or
            not 0 < marker.st_size <= 20000 * 32 or marker.st_size % 32):
        return set()
    # The lab holds its state lock across this snapshot. Match the exact
    # generation fingerprint from lan-dns-answers.lease_tokens.
    prefix = f"{batch.st_ino}|{batch.st_mtime_ns}|{batch.st_size}|".encode()
    with open(path + ".lock", "rb", opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW)) as source:
        tokens = {source.read(32) for _ in range(marker.st_size // 32)}
    return current_wire_owners(prefix, tokens, now, leases)


def current_wire_owners(prefix, tokens, now, leases, *, per_ip=False):
    import hashlib

    seen, verified = set(), set()
    with open(leases) as source:
        for row in map(str.split, source):
            if len(row) < 3:
                continue
            expiry, mac, ip = row[:3]
            if ip in seen:
                verified.discard(ip)
                continue
            seen.add(ip)
            if (not expiry.isdecimal() or 10**9 <= int(expiry) <= int(now)
                    or not re.fullmatch(r"(?:[\da-fA-F]{2}:){5}[\da-fA-F]{2}", mac)):
                continue
            digest = hashlib.sha256(prefix + ip.encode("ascii") + b"|" + bytes.fromhex(mac.replace(":", "")))
            matches = tokens.get(ip, ()) if per_ip else tokens
            if digest.digest() in matches:
                verified.add(ip)
    return verified


def nofollow(path, flags):
    return os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK)


def file_version(info):
    return (info.st_dev, info.st_ino, info.st_uid, info.st_mode, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def private_file_version(info):
    if info.st_uid or info.st_mode != (stat.S_IFREG | 0o600) or info.st_nlink != 1:
        raise ValueError("unsafe DNS evidence file")
    return file_version(info)


def dns_opt_in():
    try:
        with open(DNS_OPT_IN, "rb", opener=nofollow) as marker:
            version = private_file_version(os.fstat(marker.fileno()))
            if marker.read(5) == b"dns\n" and file_version(os.lstat(DNS_OPT_IN)) == version:
                return version
    except (OSError, ValueError):
        pass
    return None


def trusted_reader(path):
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return False
    return stat.S_ISREG(info.st_mode) and not info.st_uid and not info.st_mode & 0o022


def active_name_trial(reader):
    try:
        directory = os.open(NAME_TRIAL, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return False
    try:
        info = os.fstat(directory)
        if (info.st_uid or info.st_mode != (stat.S_IFDIR | 0o700) or
                not trusted_reader(os.path.join(NAME_TRIAL, reader)) or
                not os.path.samestat(info, os.lstat(NAME_TRIAL))):
            return False
        try:
            fcntl.flock(directory, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        return False
    finally:
        os.close(directory)


def path_present(path):
    try:
        os.lstat(path)
    except FileNotFoundError:
        return False
    return True


def observers_disabled(directory):
    return any(path_present(os.path.join(state, flag))
               for state in (directory, STATE)
               for flag in ("events.disabled", "hosts.disabled", "dns.disabled"))


def production_wire_allowed(directory, opt_in):
    if observers_disabled(directory):
        return False
    if opt_in:
        return opt_in == dns_opt_in() and trusted_reader(DNS_READER)
    return (not path_present(DNS_OPT_IN) and not path_present(DNS_READER)
            and active_name_trial("lan-dns-answers.py"))


def recent_handoff(info, now):
    # Cron launches at 01,06,...; the counter snapshot can begin later.
    offset = (int(now) - 60) % 300
    slot = int(now) - offset
    return offset <= 30 and slot - 20 <= info.st_mtime < slot


def v2_dns_handoff(now, publication):
    offset = (int(now) - 60) % 300
    epoch = int(now) - offset - 300
    directory = f"{NAME_V2}/{epoch}"
    try:
        root = os.lstat(NAME_V2)
        if root.st_uid or root.st_mode != (stat.S_IFDIR | 0o700):
            return True
        slot = os.lstat(directory)
        if slot.st_uid or slot.st_mode != (stat.S_IFDIR | 0o700):
            return True
        with open(directory + "/shell", "rb", opener=nofollow) as shell:
            private_file_version(os.fstat(shell.fileno()))
            if not shell.read(128).startswith(b"launch|"):
                return True
    except (FileNotFoundError, NotADirectoryError):
        return True
    if path_present(NAME_V2 + "/stop") or path_present(NAME_TRIAL):
        return False
    import json

    try:
        with open(directory + "/reader.json", "rb", opener=nofollow) as source:
            private_file_version(os.fstat(source.fileno()))
            receipt = json.loads(source.read(4096))
        return (receipt["epoch"] == epoch and receipt["planned_mode"] == "dns" and
                receipt["outcome"] == "complete" and receipt["kernel_drops"] == 0 and
                receipt["publication"] == [publication.st_dev, publication.st_ino,
                                            publication.st_mtime_ns, publication.st_size])
    except (FileNotFoundError, ValueError, KeyError, TypeError):
        return False


def prefix_handoff(now):
    """Only a pressure stop may offer an earlier sealed checkpoint."""
    offset = (int(now) - 60) % 300
    epoch = int(now) - offset - 300
    path = PRODUCTION_EVIDENCE + "/lan-dns-guard.status.json"
    try:
        if (offset > 30 or path_present(NAME_V2) or path_present(NAME_TRIAL)
                or path_present(STATE + "/dns.partial.disabled")
                or path_present(PRODUCTION_EVIDENCE + "/lan-dns-answers.tsv")):
            return None
        directory = os.lstat(PRODUCTION_EVIDENCE)
        if directory.st_uid or directory.st_mode != (stat.S_IFDIR | 0o700):
            return None
        import json

        with open(path, "rb", opener=nofollow) as source:
            info = os.fstat(source.fileno())
            version = private_file_version(info)
            if not 0 < info.st_size <= 2048 or not epoch + 150 <= info.st_mtime < epoch + 300:
                return None
            row = json.loads(source.read(2049))
        start, end, stop = row["start_s"], row["prefix"]["end_s"], row["stop_s"]
        if (row["epoch"] != epoch or row["outcome"] != "skipped" or "planned_mode" in row
                or row["reason"] not in ("memory", "iowait") or row.get("partial") is not True
                or any(type(value) is not int for value in (row["epoch"], start, end, stop))
                or not (0 <= start <= 25 and start < end <= stop < 300)
                or row.get("batch") is not None or row.get("candidate") is not None
                or file_version(os.lstat(path)) != version):
            return None
        if "native_rss_kib" in row or "cut_s" in row:
            if (not start or type(row["cut_s"]) is not int or row["cut_s"] != end
                    or end not in range(30, 271, 30) or not 291 <= stop < 300
                    or type(row["native_rss_kib"]) is not int or not 0 < row["native_rss_kib"] <= 5120
                    or info.st_mtime < epoch + 291 or not native_plan(now, epoch, dns_opt_in())):
                return None
            return epoch + start, epoch + end, row["prefix_pair"], version, epoch + 291
        if 150 <= end < 160:
            return (epoch + start, epoch + end, row["prefix_pair"], version)
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        return None


def production_wire(path, now, peers, opt_in, *, handoff_at=None, checkpoint=None):
    directory = os.path.dirname(path)
    lock_path = path + ".lock"
    handoff_at = now if handoff_at is None else handoff_at
    try:
        info = os.lstat(directory)
        if (info.st_uid or info.st_mode != (stat.S_IFDIR | 0o700)
                or not production_wire_allowed(directory, opt_in)):
            return {}, {}
        with open(lock_path, "rb", opener=nofollow) as lock:
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
            with open(path, "rb", opener=nofollow) as batch:
                marker, publication = os.fstat(lock.fileno()), os.fstat(batch.fileno())
                lock_version = private_file_version(marker)
                batch_version = private_file_version(publication)
                limit = 1024 if checkpoint else WIRE_LIMIT
                if checkpoint:
                    pair = [[f.st_dev, f.st_ino, f.st_mtime_ns, f.st_size] for f in (publication, marker)]
                    since, span = (checkpoint[4], 9) if len(checkpoint) == 5 else (checkpoint[1], 10)
                    if (not opt_in or checkpoint[2] != pair or not all(
                            since <= f.st_mtime < since + span for f in (marker, publication))):
                        return {}, {}
                elif not all(recent_handoff(row, handoff_at) for row in (marker, publication)):
                    return {}, {}
                if (not 0 < marker.st_size <= limit * 32 or marker.st_size % 32 or
                        not 0 < publication.st_size <= limit * 320 or
                        (opt_in and publication.st_mtime_ns < opt_in[-2])):
                    return {}, {}
                if opt_in and not v2_dns_handoff(handoff_at, publication):
                    return {}, {}
                token_bytes = lock.read(marker.st_size + 1)
                if len(token_bytes) != marker.st_size:
                    return {}, {}
                tokens = {token_bytes[i:i+32] for i in range(0, len(token_bytes), 32)}
                prefix = f"{publication.st_ino}|{publication.st_mtime_ns}|{publication.st_size}|".encode()
                owners = current_wire_owners(prefix, tokens, now, DHCP_LEASES)
                wire, unowned = {}, {}
                for index in range(limit + 1):
                    line = batch.readline(321)
                    if not line:
                        break
                    if index == limit or len(line) > 320 or not line.endswith(b"\n"):
                        return {}, {}
                    row = wire_row(line[:-1].decode("ascii").split("|"))
                    if row is None:
                        return {}, {}
                    peer, packet = row
                    if (packet[0] > publication.st_mtime or (checkpoint and packet[0] > checkpoint[1])
                            or (checkpoint and len(checkpoint) == 5 and packet[0] == checkpoint[1])):
                        return {}, {}
                    if peer in peers:
                        target = wire if peer[0] in owners else unowned
                        target.setdefault(peer, []).append(packet)
                if (file_version(os.fstat(lock.fileno())) != lock_version or
                        file_version(os.fstat(batch.fileno())) != batch_version or
                        file_version(os.lstat(lock_path)) != lock_version or
                        file_version(os.lstat(path)) != batch_version or
                        current_wire_owners(prefix, tokens, now, DHCP_LEASES) != owners or
                        (checkpoint and prefix_handoff(now) != checkpoint) or
                        (opt_in and not v2_dns_handoff(handoff_at, publication)) or
                        not production_wire_allowed(directory, opt_in)):
                    return {}, {}
                return wire, unowned
    except (OSError, ValueError, OverflowError):
        return {}, {}


def trial_host_rows(now, starts):
    path = os.path.join(PRODUCTION_EVIDENCE, "lan-flow-hosts.tsv")
    reader = "lan-flow-hosts.py"
    accepted = []
    try:
        directory = os.lstat(PRODUCTION_EVIDENCE)
        if (directory.st_uid or directory.st_mode != (stat.S_IFDIR | 0o700)
                or observers_disabled(PRODUCTION_EVIDENCE) or not active_name_trial(reader)):
            return []
        with open(path, "rb", opener=nofollow) as batch:
            info = os.fstat(batch.fileno())
            version = private_file_version(info)
            if not recent_handoff(info, now) or info.st_size > WIRE_LIMIT * 384:
                return []
            for index in range(WIRE_LIMIT + 1):
                line = batch.readline(385)
                if not line:
                    break
                if index == WIRE_LIMIT or len(line) > 384 or not line.endswith(b"\n"):
                    return []
                row = line[:-1].decode("ascii").split("|")
                if len(row) == 7 and tuple(row[1:6]) in starts:
                    accepted.append(row)
            if (file_version(os.fstat(batch.fileno())) == version and
                    file_version(os.lstat(path)) == version and
                    not observers_disabled(PRODUCTION_EVIDENCE) and active_name_trial(reader)):
                return accepted
    except (OSError, ValueError, OverflowError):
        pass
    return []


def v2_host_rows(now, witnessed, opt_in, events, baseline):
    offset = (int(now) - 60) % 300
    epoch = int(now) - offset - 300
    slot = f"{NAME_V2}/{epoch}"
    path = slot + "/hosts.tsv"
    if not opt_in or offset > 30 or not witnessed:
        return []
    try:
        if not path_present(path) or not complete_batch(events, baseline, now):
            return []
        import json
        import runpy

        helper = os.path.join(os.path.dirname(__file__), "lan-name-v2.py")
        if not trusted_reader(helper) or not trusted_reader(DNS_READER):
            return []
        controller = runpy.run_path(helper)

        def enabled():
            return (dns_opt_in() == opt_in and not observers_disabled(PRODUCTION_EVIDENCE)
                    and not path_present(NAME_TRIAL) and not path_present(NAME_V2 + "/stop"))

        if not enabled():
            return []
        kind, first, end = controller["plan"]()
        if not first <= epoch < end or controller["planned"](kind, (epoch - first) // 300) != "hosts":
            return []
        receipt = json.loads(controller["private"](slot + "/reader.json", 4096))
        if (receipt["epoch"] != epoch or receipt["planned_mode"] != "hosts" or
                receipt["outcome"] != "complete" or receipt["kernel_drops"] != 0 or receipt["loss_reason"]):
            return []
        directory = os.lstat(slot)
        if directory.st_uid or directory.st_mode != (stat.S_IFDIR | 0o700):
            return []
        accepted = []
        with open(path, "rb", opener=nofollow) as batch:
            info = os.fstat(batch.fileno())
            version = private_file_version(info)
            if (not recent_handoff(info, now) or info.st_size > 1024 * 385 or
                    info.st_mtime_ns < opt_in[-2]):
                return []
            candidates = {}
            for index in range(1025):
                line = batch.readline(386)
                if not line:
                    if index != receipt["rows"]:
                        return []
                    break
                if index == 1024 or len(line) > 385 or not line.endswith(b"\n"):
                    return []
                row = line[:-1].decode("ascii").split("|")
                if len(row) != 8 or row[4] != "udp" or not row[0].isdigit():
                    return []
                key = tuple(row[1:6])
                if (key in witnessed and epoch <= witnessed[key] < epoch + 300
                        and epoch <= int(row[0]) <= info.st_mtime):
                    candidates.setdefault(row[1], []).append(row)
            tokens = {ip: {bytes.fromhex(row[7]) for row in group} for ip, group in candidates.items()}
            owners = current_wire_owners(f"{epoch}|".encode(), tokens, now, DHCP_LEASES, per_ip=True)
            owners.intersection_update(controller["selected_clients"]())
            owners.intersection_update(current_wire_owners(f"{epoch}|".encode(), tokens, now,
                                                           DHCP_LEASES, per_ip=True))
            for ip in owners.intersection(candidates):
                # Check the token on each row, not merely one row for that IP.
                group = candidates[ip]
                matching = {row[7] for row in group}
                if len(matching) == 1:
                    accepted.extend(row[:7] for row in group)
            if (file_version(os.fstat(batch.fileno())) == version and
                    file_version(os.lstat(path)) == version and enabled()):
                return accepted
    except (OSError, ValueError, OverflowError, KeyError, TypeError):
        pass
    return []


def v2_transition_veto(now, peers, opt_in):
    """Keep only vetoes from the last DNS batch during host washout."""
    if not opt_in:
        return {}, {}
    offset = (int(now) - 60) % 300
    boundary = int(now) - offset
    try:
        if offset > 30 or not path_present(NAME_V2 + "/plan") or path_present(NAME_V2 + "/stop"):
            return {}, {}
        helper = os.path.join(os.path.dirname(__file__), "lan-name-v2.py")
        if not trusted_reader(helper):
            return {}, {}
        import runpy

        kind, first, _ = runpy.run_path(helper)["plan"]()
        switch = first + 6 * 300 if kind == "abba" else first
        if kind not in ("abba", "validate-hosts") or boundary not in (switch + 300, switch + 600):
            return {}, {}
        return production_wire(os.path.join(PRODUCTION_EVIDENCE, "lan-dns-answers.tsv"),
                               now, peers, opt_in, handoff_at=switch)
    except (OSError, ValueError, KeyError):
        return {}, {}


NATIVE_SHADOW = "/tmp/ghostroute-tcp-shadow"


def native_plan(now, epoch, opt_in):
    base = NATIVE_SHADOW
    if not opt_in or path_present(base + "/stop") or path_present("/tmp/ghostroute-native-dns/stop"):
        return None
    try:
        directory = os.lstat(base)
        if directory.st_uid or directory.st_mode != (stat.S_IFDIR | 0o700):
            return None
        with open(base + "/plan", "rb", opener=nofollow) as source:
            plan_version = private_file_version(os.fstat(source.fileno()))
            plan = source.read(97)
            match = re.fullmatch(rb"native ([0-9]{1,10}) (12|288) 0 ([0-9]{1,10})\n", plan)
            if not match or plan_version[-2] < opt_in[-2]:
                return None
            first, slots, boot = map(int, match.groups())
        uptime = time.clock_gettime(time.CLOCK_BOOTTIME)
        if (first % 300 != 60 or not first <= epoch < first + slots * 300 or (epoch - first) % 300
                or abs(uptime - boot - (int(now) - first)) > 5):
            return None
        return plan_version
    except (OSError, ValueError, AttributeError):
        return None


def native_host_rows(now, witnessed, starts, opt_in, events, baseline):
    import hashlib

    base = NATIVE_SHADOW
    offset = (int(now) - 60) % 300
    slot = int(now) - offset
    if not opt_in or offset > 30 or not witnessed or not path_present(base + "/plan"):
        return []
    try:
        if not complete_batch(events, baseline, now):
            return []

        def enabled():
            return (dns_opt_in() == opt_in and not observers_disabled(PRODUCTION_EVIDENCE)
                    and not path_present(NAME_TRIAL) and not path_present(NAME_V2) and not path_present(base + "/stop"))

        if not enabled() or not trusted_reader(DNS_READER):
            return []
        plan_version = native_plan(now, slot - 300, opt_in)
        if not plan_version:
            return []
        epoch = slot - 300
        import json
        path = f"{base}/{epoch}.json"
        with open(path, "rb", opener=nofollow) as source:
            info = os.fstat(source.fileno())
            version = private_file_version(info)
            if (not recent_handoff(info, now) or info.st_size > 256 * 1024
                    or info.st_mtime_ns < opt_in[-2]):
                return []
            receipt = json.loads(source.read(256 * 1024 + 1))
            if (receipt["version"] != 1 or receipt["epoch"] != epoch or receipt["api_reads"] != 0
                    or not isinstance(receipt["records"], list) or len(receipt["records"]) > 512):
                return []
            partial = receipt["status"] == "partial"
            if partial:
                first_s, last_s = receipt["start_s"], receipt["cut_s"]
                if (type(first_s) is not int or type(last_s) is not int or not 1 <= first_s <= 25
                        or last_s not in range(30, 271, 30) or receipt["reason"] not in ("memory", "iowait")
                        or path_present(STATE + "/dns.partial.disabled")):
                    return []
            elif (receipt["status"] != "complete" or receipt["reason"] != "ok"
                  or "cut_s" in receipt or "start_s" in receipt):
                return []
            records = {row["key"]: row for row in receipt["records"]}
            if not records or len(records) != len(receipt["records"]):
                return []
            candidates, tokens = {}, {}
            for key, born in witnessed.items():
                if key[3] != "tcp" or key[2] not in ("443", "993") or not epoch <= born < slot:
                    continue
                stream = hashlib.sha256("|".join((*key, starts[key][0], str(born))).encode("ascii")).hexdigest()[:16]
                if stream not in records:
                    continue
                record = records[stream]
                at, host, lease = record["at"], record["host"], record["lease"]
                proof = hashlib.sha256("|".join((*key[:4], stream, str(born))).encode("ascii")).hexdigest()
                if (stream in candidates or record["source"] != "tls" or record["proof"] != proof
                        or type(record["born"]) is not int or record["born"] != born
                        or (partial and not epoch + first_s + 3 <= born < epoch + last_s - 3)
                        or type(at) is not int or not epoch <= at <= info.st_mtime or abs(at-born) > 3
                        or not isinstance(host, str) or not host or hostname(host) != host
                        or not re.fullmatch(r"[a-f0-9]{64}", lease)):
                    return []
                tokens.setdefault(key[0], set()).add(bytes.fromhex(lease))
                candidates[stream] = [str(at), *key, host]
            prefix = f"{epoch}|".encode()
            owners = current_wire_owners(prefix, tokens, now, DHCP_LEASES, per_ip=True)
            owners.intersection_update(current_wire_owners(prefix, tokens, now, DHCP_LEASES, per_ip=True))
            if (file_version(os.fstat(source.fileno())) == version and
                    file_version(os.lstat(path)) == version and
                    file_version(os.lstat(base + "/plan")) == plan_version and enabled()):
                return [row for row in candidates.values() if row[1] in owners and len(tokens[row[1]]) == 1]
    except (OSError, ValueError, OverflowError, KeyError, TypeError, RecursionError):
        pass
    return []


def transition_veto(answers, expired, unavailable, born):
    blocked = {(int(ts), name) for ts, name, ttl in expired if ttl <= born - ts <= 600}
    blocked.update((int(ts), name) for ts, name, _ in unavailable)
    if not blocked:
        return answers
    return [(ts, name, 0 if ttl == 601 and any((second, name) in blocked and abs(second - ts) <= 1
                                              for second in range(int(ts) - 1, int(ts) + 2)) else ttl)
            for ts, name, ttl in answers]


def wire_row(row):
    if (len(row) != 5 or not row[0].isdigit() or len(row[0]) > 10 or
            not row[4].isdigit() or len(row[4]) > 3 or not 0 <= int(row[4]) <= 600):
        return None
    name = hostname(row[3])
    if name:
        return (row[1], row[2]), (int(row[0]), name, int(row[4]))


def bindings(events, dns_path, hosts_path, now, baseline=""):
    """Resolve each witnessed start before any grouping by destination."""
    import hashlib
    from datetime import datetime

    lab = "GHOSTROUTE_LAB_STATE" in os.environ and baseline == BASELINE
    promote = lab and complete_batch(events, baseline, now)
    starts, pinned, shared, expired_starts = {}, {}, {}, {}
    blank, witnessed = set(), {}
    # Late evidence can name a blank stream or veto an existing attribution.
    # Never substitute a different name or rewrite earlier deltas.
    for row in rows(baseline, MAX_FLOWS):
        if (len(row) in (12, 16) and row[10].isdigit() and row[9].startswith("id-")
                and (len(row) == 12 or row[13] in ("", "dns_answer", "flow_host")
                     or (row[13] == "shared" and row[14])
                     or (promote and row[13] == "expired" and not row[12] and not row[14]))):
            key = (*row[:4], row[8])
            starts[key] = row[9][3:], int(row[10])
            if lab and (len(row) == 12 or not row[13]):
                blank.add(key)
            elif len(row) == 16 and row[13] == "shared":
                shared[key] = row[12], row[14], row[15]
            elif len(row) == 16 and row[13] == "expired":
                expired_starts[key] = row[15]
            elif len(row) == 16 and row[13] and row[14].isdigit():
                pinned[key] = row[12], row[13], int(row[14])
    for row in rows(events, MAX_FLOWS + 1):
        if len(row) in (8, 10) and row[5] in ("open", "close") and row[7].isdigit():
            key = tuple(row[:5])
            pinned.pop(key, None)
            shared.pop(key, None)
            expired_starts.pop(key, None)
            blank.discard(key)
            starts[key] = row[6], int(row[7])
            witnessed[key] = int(row[7])
    if not starts:
        return
    peers = {key[:2] for key in starts}
    dns, hosts = {}, {}
    for key, (name, source, when) in pinned.items():
        if source == "flow_host":
            hosts[key] = {name: when}
    for row in rows(dns_path, 20000):
        if (len(row) != 9 or row[3] != "A" or row[5] != "answer" or row[7] != "ok"
                or row[8] not in ("source_seconds", "source_timestamp") or (row[1], row[4]) not in peers):
            continue
        raw = row[0]
        if len(raw) >= 5 and raw[-5] in "+-" and raw[-4:].isdigit():
            raw = raw[:-2] + ":" + raw[-2:]
        try:
            stamp = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        except ValueError:
            continue
        name = hostname(row[2])
        if name and stamp.tzinfo is not None:
            dns.setdefault((row[1], row[4]), []).append((stamp.timestamp(), name, 601))
    # Verified replies on the local LAN carry an explicit TTL. Do not let
    # a duplicate log line silently extend a known expiry.
    directory = os.path.dirname(hosts_path)
    production = not lab and PRODUCTION_EVIDENCE in (os.path.abspath(directory), os.path.realpath(directory))
    opt_in = dns_opt_in() if production else None
    wire, old_wire, old_unowned = {}, {}, {}
    checkpoint = None
    if production:
        wire, unowned = production_wire(os.path.join(PRODUCTION_EVIDENCE, "lan-dns-answers.tsv"), now, peers, opt_in)
        if opt_in and not wire and not unowned:
            checkpoint = prefix_handoff(now)
            if checkpoint:
                wire, unowned = production_wire(PRODUCTION_EVIDENCE + "/lan-dns-prefix.tsv",
                                                now, peers, opt_in, checkpoint=checkpoint)
        if not wire and not unowned:
            old_wire, old_unowned = v2_transition_veto(now, peers, opt_in)
        for peer, packets in unowned.items():
            # A journal duplicate cannot supply independent lease ownership.
            covered = {(ts, name) for ts, name, ttl in packets}
            dns[peer] = [(ts, name, ttl) for ts, name, ttl in dns.get(peer, ()) if not any(
                (second, name) in covered and abs(second - ts) <= 1
                for second in range(int(ts) - 1, int(ts) + 2))]
    else:
        wire_path = os.path.join(directory, "lan-dns-answers.tsv")
        owners = wire_owners(wire_path, now) if lab else None
        for fields in rows(wire_path, WIRE_LIMIT):
            row = wire_row(fields)
            if row is None:
                continue
            peer, packet = row
            if owners is not None and peer[0] not in owners:
                dns.pop(peer, None)
            elif peer in peers:
                wire.setdefault(peer, []).append(packet)
    # Keep the original journal lists for peers with partial evidence.
    # Their matching packet replaces a log row only inside the checkpoint.
    journal = {peer: dns[peer] for peer in wire if peer in dns} if checkpoint else {}
    for peer, packets in wire.items():
        # Keep actual TTLs separate from the log-only veto below.
        answers = packets.copy()
        covered = {(ts, name) for ts, name, ttl in packets}
        for answer in dns.get(peer, ()):
            ts, name, _ = answer
            # Packet and log timestamps may straddle a second boundary.
            # Keep the suppressed text row as an expiry veto only, so even
            # a start just before the wire observation cannot inherit it.
            if any((second, name) in covered and abs(second - ts) <= 1
                   for second in range(int(ts) - 1, int(ts) + 2)):
                answer = (ts, name, 0)
            answers.append(answer)
        dns[peer] = answers
    host_rows = ([] if opt_in else trial_host_rows(now, starts)) if production else rows(hosts_path, WIRE_LIMIT)
    if production and opt_in:
        host_rows = v2_host_rows(now, witnessed, opt_in, events, baseline)
        if not host_rows:
            host_rows = native_host_rows(now, witnessed, starts, opt_in, events, baseline)
    for row in host_rows:
        key = tuple(row[1:6])
        if len(row) != 7 or key not in starts or not row[0].isdigit():
            continue
        when, name = int(row[0]), hostname(row[6])
        if name and abs(when - starts[key][1]) <= 3 and when <= int(now):
            hosts.setdefault(key, {})[name] = when
    resolved, expired = {}, set()
    for key, (ident, born) in starts.items():
        peer = key[:2], born
        # A partial generation says nothing about starts outside its
        # observed span. Keep the independent journal intact there.
        in_window = not checkpoint or checkpoint[0] <= born < checkpoint[1]
        packets = wire.get(key[:2], ())
        if peer not in resolved:
            names = resolved[peer] = {}
            # A later short or zero TTL can invalidate a previously longer
            # answer for this name. Only wire observations have such proof.
            revoked, confirmed = {}, set()
            for ts, name, ttl in packets:
                if ttl and 0 <= born - ts <= 600:
                    confirmed.add(name)
                if ttl <= born - ts <= 600:
                    revoked[name] = max(revoked.get(name, 0), ts)
            if not in_window and packets:
                # Only the journal can name this start. Veto a duplicate
                # before its answer or after its TTL, never a live candidate.
                unavailable = (row for row in packets if not 0 <= born - row[0] < row[2])
                answers = transition_veto(journal.get(key[:2], ()), (), unavailable, born)
            else:
                answers = transition_veto(dns.get(key[:2], ()), old_wire.get(key[:2], ()),
                                          old_unowned.get(key[:2], ()), born)
            for ts, name, ttl in answers:
                age = born - ts
                if not 0 <= age <= 600:
                    continue
                if ttl <= age:
                    expired.add(peer)
                # A standalone zero TTL vetoes only the duplicate log
                # within one second. A confirmed wire lifetime and its
                # refresh also supersede older TTL-less observations.
                elif ts > revoked.get(name, -1) or (ttl == 601 and name not in confirmed):
                    names[name] = max(names.get(name, 0), int(ts))
                    if len(names) > 32:
                        break
        names = resolved[peer]
        direct = hosts.get(key, {})
        # A discriminator prevents equal-sized parallel streams from collapsing
        # without exposing the client port or conntrack ID in the history.
        stream_key = hashlib.sha256("|".join((*key, ident, str(born))).encode()).hexdigest()[:16]
        name = source = when = ""
        if key in expired_starts and (not direct or stream_key != expired_starts[key]):
            # A text log can never revive an expired answer. A complete
            # host observation from this exact opening is independent.
            continue
        if key in shared:
            # Rotation can remove answers. Never infer a name from a subset.
            digest, descriptor, stream = shared[key]
            previous = {}
            for part in descriptor.split(","):
                age, _, domain = part.partition(":")
                if age.isdigit() and len(age) <= 3:
                    previous[domain] = born - int(age)
            if not (names.keys() | direct.keys()) <= previous.keys() or len(direct) > 1:
                source = "conflict"
            elif wire_revoked(previous, born, packets):
                source = "expired"
            elif promote and direct and stream == stream_key and valid_shared(
                    key, born, stream, digest, descriptor, previous):
                name, when = next(iter(direct.items()))
                source = "flow_host"
            else:
                continue
        elif len(names) > 32 or len(direct) > 1 or (direct and names and direct.keys().isdisjoint(names)):
            # A conflict must survive DNS eviction and cannot imply a family.
            source = "conflict"
        elif direct:
            name, when = next(iter(direct.items()))
            source = "flow_host"
        elif len(names) == 1:
            name, when = next(iter(names.items()))
            source = "dns_answer"
        elif names and key in blank:
            # A late set may already be incomplete. Keep a veto so further
            # eviction cannot turn it into a single-name attribution.
            source = "conflict"
        elif names:
            # A later reader may see fewer names after DNS log rotation.
            # Only the complete set at birth can support a family consensus.
            descriptor = ",".join(f"{born - names[domain]}:{domain}" for domain in sorted(names))
            if len(descriptor) <= 384:
                when = descriptor
                payload = "|".join(("shared-v1", *key[:4], stream_key, str(born), descriptor))
            else:
                # Legacy digest requires the entire set in the reader's log.
                payload = "\n".join(sorted(names))
            name = hashlib.sha256(payload.encode("ascii")).hexdigest()
            source = "shared"
        elif peer in expired:
            # Do not let a later read of the text log revive an expired answer.
            source = "expired"
        if key in pinned:
            old_name, old_source, observed = pinned[key]
            if source in ("conflict", "shared") or (name and name != old_name):
                name, source, when = "", "conflict", ""
            elif not (source == "expired" and old_source == "dns_answer" and
                      wire_revoked({old_name: observed}, born, packets)):
                # Eviction or an unrelated expiry is not a contradiction.
                continue
        yield ("bind", *key, ident, born, name, source, when, stream_key)


def optional_bindings(context):
    # A late read error vetoes the entire name batch, including any pins
    # streamed so far. The complete kernel dump remains independently usable.
    try:
        yield from bindings(*context)
    except (OSError, ValueError, OverflowError):
        yield ("bindings_failed",)


def identities(lan, context=()):
    # A private, unsubscribed socket carries just one read-only IPv4 dump.
    # Publish nothing before a complete, uninterrupted NLMSG_DONE.
    result = {}
    counters = {}
    count = 0
    done = False
    deadline = time.monotonic() + 2
    with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, NETLINK_NETFILTER) as sock:
        sock.bind((0, 0))
        sock.settimeout(2)
        request = MESSAGE.pack(MESSAGE.size + 4, GET, REQUEST_DUMP, 1, 0) + bytes([socket.AF_INET, 0, 0, 0])
        if sock.sendto(request, (0, 0)) != len(request):
            raise ValueError("incomplete dump request")
        while not done:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise ValueError("conntrack dump timeout")
            sock.settimeout(remaining)
            data, _, flags, sender = sock.recvmsg(65536)
            if not data or flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC) or sender != (0, 0):
                raise ValueError("incomplete or non-kernel dump")
            for kind, (flags, seq, _), body in records(data, MESSAGE):
                if done or seq != 1 or flags & DUMP_INTR:
                    raise ValueError("interrupted conntrack dump")
                if kind == DONE and body in (b"", bytes(4)):
                    done = True
                    continue
                count += 1
                if count > MAX_FLOWS or kind != NEW or body[0] != socket.AF_INET:
                    raise ValueError("invalid conntrack dump")
                fields = attrs(body[4:])
                key = lan_flow(fields, lan)
                if key is not None:
                    if key in result:
                        raise ValueError("duplicate conntrack tuple")
                    result[key] = fields[ID].hex()
                    if context and COUNTERS_ORIG in fields and COUNTERS_REPLY in fields:
                        values = [attrs(fields[i]).get(2, b"") for i in (COUNTERS_ORIG, COUNTERS_REPLY)]
                        if all(len(value) == 8 for value in values):
                            counters[key] = tuple(int.from_bytes(value, "big") for value in values)
    if time.monotonic() > deadline:
        raise ValueError("late conntrack dump")
    for key, ident in result.items():
        print(*key, ident, sep="|")
    if context:
        # Keep the byte counters and CTA_ID from the very same netlink record.
        # The completion marker also distinguishes an empty dump from failure.
        print("snapshot", len(result), len(counters), sep="|")
        for key, amounts in counters.items():
            print("counter", *key, result[key], *amounts, sep="|")
        for row in optional_bindings(context):
            print(*row, sep="|")


def observe(data, lan, flows, known=None):
    for kind, (flags, _, _), body in records(data, MESSAGE):
        if kind in (2, 4):  # NLMSG_ERROR or NLMSG_OVERRUN
            raise ValueError("netlink loss")
        if kind not in (NEW, DELETE) or body[0] != socket.AF_INET:
            continue
        if kind == NEW and not flags & CREATE:
            continue
        fields = attrs(body[4:])
        key = lan_flow(fields, lan)
        if key is None:
            continue
        ident = fields[ID].hex()
        if kind == NEW:
            # Tuple reuse within a batch makes a snapshot join ambiguous.
            flows[key] = None if key in flows else ("open", ident, int(time.time()))
        elif key in flows or (known and key in known):
            opened = flows.get(key)
            if (not all(i in fields for i in (COUNTERS_ORIG, COUNTERS_REPLY))
                    or (key in flows and (not opened or opened[:2] != ("open", ident)))
                    or (key not in flows and known[key] != ident)):
                flows[key] = None
                continue
            counters = tuple(struct.unpack("!Q", attrs(fields[i])[2])[0]
                             for i in (COUNTERS_ORIG, COUNTERS_REPLY))
            flows[key] = ("close", ident, opened[2], *counters) if opened else ("end", ident, *counters)
        if len(flows) > MAX_FLOWS:
            raise ValueError("flow limit")


flush = False


def request_flush(*_):
    global flush
    flush = True


def tcp_trial(start):
    """Only the fixed, trusted helper may join this existing event loop."""
    plan = "/tmp/ghostroute-tcp-shadow/plan"
    if "GHOSTROUTE_LAB_STATE" in os.environ or not os.path.isfile(plan):
        return None
    try:
        import runpy
        path = os.path.join(os.path.dirname(__file__), "lan-tcp-shadow.py")
        if trusted_reader(path):
            return runpy.run_path(path)["start_trial"](start)
    except Exception:
        # Optional diagnostics cannot own the accounting handoff.
        return None


def listen(lan, baseline_time, known):
    flows = {}
    with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, NETLINK_NETFILTER) as sock:
        sock.bind((0, GROUPS))
        # Lease lookup, baseline parsing and subscription consume part of
        # the slot. Only the bound socket can witness connection starts.
        start = time.time()
        began = time.monotonic()
        seconds = listen_seconds(baseline_time, start)
        if not seconds or not 0 <= start - baseline_time <= 30:
            return None
        deadline = began + seconds
        trial = tcp_trial(start)
        sock.settimeout(1)
        while not flush:
            left = deadline - time.monotonic()
            if left <= 0:
                break
            if trial is not None and trial.active:
                # The kernel event socket always has priority over TLS.
                if not trial.ready(sock, min(left, 1)):
                    continue
                left = deadline - time.monotonic()
                if left <= 0:
                    break
            if left < 1:
                sock.settimeout(left)
            try:
                data, _, flags, sender = sock.recvmsg(65536)
            except socket.timeout:
                continue
            if flags & socket.MSG_TRUNC or sender[0] != 0:
                raise ValueError("incomplete or non-kernel message")
            observe(data, lan, flows, known)
        end = time.time()
        duration = time.monotonic() - began if flush else seconds
        if not 0 < duration <= seconds + 3 or abs(end - start - duration) > 3:
            return None
    return start, end, flows, trial


def write_batch(out, inode, start, end, flows, partial=False):
    # A fifth field prevents the normal four-column reader from accepting
    # an early handoff as continuous evidence.
    day = time.strftime("%Y-%m-%d", time.localtime(start))
    print(inode, int(start), int(end), day + ("|partial" if partial else ""), sep="|", file=out)
    for key, result in flows.items():
        # Suppress the ordinary delta too if the tuple was reused.
        values = ("skip",) if result is None else result
        print(*key, *values, sep="|", file=out)


def listen_seconds(baseline_time, now):
    # Allow five seconds to publish before the next aligned cron slot.
    # Unscheduled invocations retain the shorter fixed observation window.
    offset = (baseline_time - 60) % 300  # TrafficEvidence runs at 1-59/5
    deadline = baseline_time + (295 - offset if offset <= 30 else 285)
    seconds = int(float(os.environ.get("GHOSTROUTE_EVIDENCE_DEADLINE", deadline)) - now)
    return seconds if 0 < seconds <= 295 else 0


def main():
    os.umask(0o077)
    if "GHOSTROUTE_LAB_STATE" in os.environ:
        signal.signal(signal.SIGUSR1, request_flush)
    directory = os.lstat(STATE)
    if directory.st_uid or directory.st_mode != (stat.S_IFDIR | 0o700):
        return
    os.nice(10)
    with open(BASELINE, "rb") as baseline:
        fcntl.flock(baseline, fcntl.LOCK_EX | fcntl.LOCK_NB)
        prev = os.fstat(baseline.fileno())
        if not prev.st_size or not 0 <= time.time() - prev.st_mtime <= 30:
            return
        lan = lan_clients()
        if not lan:
            return
        batch = listen(lan, prev.st_mtime, baseline_ids(baseline))
        if not batch:
            return
        start, end, flows, trial = batch
        if (not os.path.samestat(prev, os.lstat(BASELINE))
                or os.path.exists(STATE + "/events.disabled")):
            return
        stage = BATCH + ".tmp"
        with open(stage, "w", opener=lambda path, flags: os.open(path, flags | os.O_NOFOLLOW, 0o600)) as out:
            write_batch(out, prev.st_ino, start, end, flows, partial=flush)
        os.replace(stage, BATCH)
        if trial is not None and not flush:
            trial.finish(flows, end)


if __name__ == "__main__":
    try:
        if sys.argv[1:2] == ["--identities"] and len(sys.argv) in (2, 7):
            identities(lan_clients(), sys.argv[2:])
        elif len(sys.argv) == 1:
            main()
        else:
            raise SystemExit(2)
    except (OSError, ValueError, KeyError, IndexError, struct.error):
        # A partial batch, unsupported kernel or receive overrun is unusable.
        # The normal poller continues from its own baseline.
        raise SystemExit(1)
