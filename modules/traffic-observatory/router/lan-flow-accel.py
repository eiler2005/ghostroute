#!/opt/bin/python3
"""Compare two private LAN snapshots. Only compare() output is shareable.

The acceleration flags describe endpoint observations, not the path taken
by every byte. FC, conntrack, LAN and WAN have overlapping, unequal scopes.
"""
import json
import re
import subprocess
import sys
import time
from collections import Counter, defaultdict

MAX_ROWS = 6000
IDENTITIES = "/jffs/scripts/lan-flow-events.py"
DEVICES = "/jffs/scripts/lan-device-counters-snapshot"
FC_LAYOUT = ("Flow U/M M/C idle:+swhit SW_TotHits: TotalBytes HW_tpl Fhw_idx HW_Hits HW_TotHits "
             "L1-Info Prot SourceIpAddress:Port DestinIpAddress:Port Vlan0(mcast) Vlan1(mcast) "
             "tag# ToS IqPrio SkbMark TCP_PURE_ACK LLC RxDev TxDev nf_conn[0] nf_conn[1] "
             "nf_conn[2] nf_conn[3]").split()


def _uint(value):
    if not value.isascii() or not value.isdigit() or len(value) > 20 or int(value) >= 2**64:
        raise ValueError("invalid counter")
    return int(value)


def _rows(lines):
    for index, line in enumerate(lines):
        if index >= MAX_ROWS or len(line) > 2048 or not line.endswith("\n"):
            raise ValueError("incomplete or oversized sample")
        yield line.rstrip("\n")


def _run(*args):
    # The existing device reader uses one short-lived file under /tmp.
    output = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, check=True, timeout=6, umask=0o077)
    return output.stdout.decode("ascii", "replace").splitlines(keepends=True)


def _devices(lines):
    devices, seen, owners = {}, set(), {}
    for line in _rows(lines):
        fields = line.split("|")
        # Optional last field is LAN-to-LAN forwarding, outside the WAN comparison.
        if len(fields) not in (10, 11):
            continue
        ip, mac = fields[0], fields[8].lower()
        if ip in seen:
            devices.pop(ip, None)
            continue
        seen.add(ip)
        if (not re.fullmatch(r"(?:[a-f0-9]{2}:){5}[a-f0-9]{2}", mac)
                or mac == "00:00:00:00:00:00" or int(mac[:2], 16) & 1):
            continue
        if mac in owners:
            devices.pop(owners[mac], None)
            continue
        owners[mac] = ip
        devices[ip] = mac, tuple(map(_uint, fields[2:8]))
    if not devices:
        raise ValueError("no unambiguous devices")
    return devices


def _identities():
    # Existing read-only CTA_ID dump, scoped to LAN clients and public IPv4.
    ids = {}
    for line in _rows(_run("/opt/bin/python3", "-I", "-S", "-B", IDENTITIES, "--identities")):
        client, remote, dport, proto, sport, ident = line.split("|")
        key = client, remote, dport, proto, sport
        if key in ids or not re.fullmatch("[0-9a-f]{8}", ident):
            raise ValueError("ambiguous identity")
        ids[key] = ident
    return ids


def _flows(lines, ids, conflicts=None, *, devices=(), device_wires=None):
    flows, seen, wires = {}, set(), set()
    for line in _rows(lines):
        parts = line.split()
        if len(parts) < 4 or parts[0] != "ipv4" or parts[2] not in ("tcp", "udp"):
            continue
        fields = {k: [] for k in ("src", "dst", "sport", "dport", "bytes", "hwaccel", "swaccel")}
        for token in parts:
            key, _, value = token.partition("=")
            if key in fields:
                fields[key].append(value)
        if any(len(fields[k]) != 2 for k in ("src", "dst", "sport", "dport")):
            continue
        key = fields["src"][0], fields["dst"][0], fields["dport"][0], parts[2], fields["sport"][0]
        if conflicts is not None:
            # Even a row outside the LAN selector can make a NAT reply ambiguous.
            for wire in (key, (fields["src"][1], fields["dst"][1], fields["dport"][1],
                               parts[2], fields["sport"][1])):
                if wire in wires:
                    conflicts.add(wire)
                wires.add(wire)
                # Record possible device origins before ID and counter filters.
                # This denominator cannot be used to assign an owner.
                if device_wires is not None and key[0] in devices:
                    device_wires.add(wire)
        if key not in ids:
            continue
        if key in seen:
            flows.pop(key, None)
            continue
        seen.add(key)
        if len(fields["bytes"]) != 2 or any(len(fields[k]) != 1 for k in ("hwaccel", "swaccel")):
            continue
        reply = tuple(fields[k][1] for k in ("src", "dst", "sport", "dport"))
        flags = (_uint(fields["hwaccel"][0]), _uint(fields["swaccel"][0]))
        flows[key] = (ids[key], reply), tuple(map(_uint, fields["bytes"])), flags
    return flows


def _fcache(lines):
    # This firmware's unicast table has a decimal Flow slot and TotalBytes.
    # Never infer a WAN direction or customer from an accelerated/NAT tuple.
    entries, seen, header = {}, set(), False
    for line in _rows(lines):
        row = line.split()
        if not row:
            continue
        if row[0] == "Flow":
            header = "TotalBytes" in row and "SourceIpAddress:Port" in row and "DestinIpAddress:Port" in row
            known_layout = row == FC_LAYOUT
            continue
        if not row[0].isdigit():
            continue
        if not header or len(row) != 30 or not row[5].endswith(":"):
            raise ValueError("unsupported FC layout")
        slot = _uint(row[0])
        if slot in seen:
            entries.pop(slot, None)
            continue
        seen.add(slot)
        if row[1] == "U" and row[13] in ("6", "17"):
            if not all(re.fullmatch(r"<[^<>\s]+:[0-9]{1,5}>", endpoint) for endpoint in row[14:16]):
                raise ValueError("unsupported FC endpoint")
            # Include class and device fields to reject a repurposed slot.
            identity = (known_layout, *row[7:9], *row[13:])
            entries[slot] = identity, _uint(row[6])
    return entries if header else None


def _wan(interface):
    if interface is None:
        with open("/proc/net/route") as routes:
            defaults = [f[0] for f in map(str.split, _rows(routes))
                        if len(f) >= 8 and f[1] == f[7] == "00000000" and int(f[3], 16) & 1]
        if len(defaults) != 1:
            return
        interface = defaults[0]
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}", interface):
        return
    values = []
    for direction in ("tx", "rx"):
        with open(f"/sys/class/net/{interface}/statistics/{direction}_bytes") as source:
            values.append(_uint(source.read(32).strip()))
    return interface, tuple(values)


def snapshot(wan=None):
    """Private, in-memory sample. Never serialize or log the returned object."""
    devices = _devices(_run(DEVICES))
    ids = _identities()
    stamp = time.monotonic()
    conflicts, device_wires = set(), set()
    with open("/proc/net/nf_conntrack") as source:
        flows = _flows(source, ids, conflicts, devices=devices, device_wires=device_wires)
    final = _identities()
    flows = {k: v for k, v in flows.items() if final.get(k) == ids[k]}
    try:
        with open("/proc/fcache/nflist") as source:
            cache = _fcache(source)
    except (OSError, ValueError):
        cache = None
    try:
        interface = _wan(wan)
    except (OSError, ValueError):
        interface = None
    return {"stamp": stamp, "devices": devices, "flows": flows, "cache": cache,
            "conflicts": conflicts, "device_wires": device_wires, "wan": interface}


def _delta(left, right):
    if not left or not right or left[0] != right[0]:
        return
    diff = tuple(b - a for a, b in zip(left[1], right[1]))
    return diff if min(diff) >= 0 else None


def _pair(up, down):
    return {"up_bytes": up, "down_bytes": down}


def _endpoint(field):
    # FC uses zero-padded decimal IPv4 octets and ports, including after NAT.
    address, port = field[1:-1].split(":")
    octets = [_uint(part) for part in address.split(".")]
    if len(octets) != 4 or max(octets) > 255 or not 1 <= _uint(port) <= 65535:
        raise ValueError
    return ".".join(map(str, octets)), str(int(port))


def _links(sample, candidates):
    """Resolve FC unicast rows only against exact original or reply wire tuples."""
    owners = {}
    conflicts = set(sample.get("conflicts", ()))
    for key, ((_, reply), _, _) in sample["flows"].items():
        src, dst, sport, dport = reply
        for wire, direction in ((key, "up"), ((src, dst, dport, key[3], sport), "down")):
            if wire in owners:
                conflicts.add(wire)
            owners[wire] = key, direction

    labels, counts, classes = {}, Counter(), Counter()
    references, connections = defaultdict(set), defaultdict(set)
    for slot, (identity, _) in sample["cache"].items():
        known, _, _, proto, source, dest, *meta = identity
        if not known:
            labels[slot] = "unknown_layout"
            continue
        try:
            src, sport = _endpoint(source)
            dst, dport = _endpoint(dest)
        except ValueError:
            labels[slot] = "invalid_endpoint"
            continue
        wire = src, dst, dport, "tcp" if proto == "6" else "udp", sport
        if wire in sample.get("device_wires", ()):
            candidates.add(slot)
        key, direction = owners.get(wire, (None, None))
        # meta begins at column 16. The reference is only a consistency check,
        # never a substitute for the tuple or the independently observed CTA_ID.
        tos, ack, refs = meta[3], meta[6], meta[10:]
        ref = None
        if all(re.fullmatch(r"(?:0x)?[0-9a-fA-F]{1,16}", item) for item in refs):
            first, *rest = (int(item, 16) for item in refs)
            if first and not any(rest):
                ref = first
                references[ref].add(key)
        if key is not None:
            counts[key] += 1
            connections[key].add(ref)
        if wire in conflicts:
            labels[slot] = "tuple_conflict"
        elif key is None:
            labels[slot] = "unmatched_tuple"
        elif ref is None:
            labels[slot] = "unknown_reference"
        elif not re.fullmatch("[0-9a-fA-F]{1,2}", tos) or ack not in ("0", "1") or (proto == "17" and ack != "0"):
            labels[slot] = "unknown_class"
        else:
            # TCP ACK-only and distinct ToS buckets can share one five-tuple.
            bucket = key, direction, int(tos, 16), ack
            classes[bucket] += 1
            labels[slot] = bucket, ref
    for slot, entry in labels.items():
        if isinstance(entry, str):
            continue
        bucket, ref = entry
        key, direction = bucket[:2]
        if len(references[ref]) != 1 or len(connections[key]) != 1:
            labels[slot] = "reference_conflict"
        elif classes[bucket] != 1:
            labels[slot] = "duplicate_class"
        else:
            labels[slot] = key, direction
    return labels, counts


def _cache_totals():
    return dict(_pair(0, 0), linked_entries=0, paired_flows=0,
                paired_conntrack_bytes=0, paired_fc_bytes=0,
                paired_min_bytes=0, paired_max_bytes=0)


def _compare_cache(before, after, clients):
    available = before["cache"] is not None and after["cache"] is not None
    for row in clients.values():
        row["fcache"] = _cache_totals() if available else None
    if not available:
        return None, None
    stable = {"stable_entries": 0, "total_bytes_delta": 0}
    linked = dict(_cache_totals(), unknown_entries=0, unknown_bytes=0, unknown_reasons={},
                  unknown_device_candidate_bytes=0)
    candidates = set()
    first, initial = _links(before, candidates)
    last, final = _links(after, candidates)
    covered = defaultdict(Counter)
    for slot, left in before["cache"].items():
        right = after["cache"].get(slot)
        if not right or left[0] != right[0] or left[1] > right[1]:
            continue
        size = right[1] - left[1]
        stable["stable_entries"] += 1
        stable["total_bytes_delta"] += size
        owner = first[slot]
        if not isinstance(owner, str):
            key, direction = owner
            if isinstance(last[slot], str):
                owner = last[slot]
            elif owner != last[slot] or _delta(before["flows"][key], after["flows"].get(key)) is None:
                owner = "connection_changed"
            elif key[0] not in clients:
                owner = "unmatched_client"
        if isinstance(owner, str):
            reason = linked["unknown_reasons"].setdefault(owner, {"entries": 0, "bytes": 0})
            reason["entries"] += 1
            reason["bytes"] += size
            linked["unknown_entries"] += 1
            linked["unknown_bytes"] += size
            if slot in candidates:
                linked["unknown_device_candidate_bytes"] += size
            continue
        for sums in (linked, clients[key[0]]["fcache"]):
            sums["linked_entries"] += 1
            sums[direction + "_bytes"] += size
        covered[key][direction] += size
        covered[key]["entries"] += 1

    # Compare one CT delta per connection against all its FC classes, only
    # when both directions and the entire slot set survived both snapshots.
    for key, row in covered.items():
        if "up" not in row or "down" not in row or not initial[key] == row["entries"] == final[key]:
            continue
        up, down = _delta(before["flows"][key], after["flows"][key])
        ct = up + down
        fc = row["up"] + row["down"]
        if ct or fc:
            for sums in (linked, clients[key[0]]["fcache"]):
                sums["paired_flows"] += 1
                sums["paired_conntrack_bytes"] += ct
                sums["paired_fc_bytes"] += fc
                # Disagreement in one direction or flow must not cancel another.
                sums["paired_min_bytes"] += min(up, row["up"]) + min(down, row["down"])
                sums["paired_max_bytes"] += max(up, row["up"]) + max(down, row["down"])
    return stable, linked


def compare(before, after, details=None):
    """Endpoint deltas. Optional per-client observations must be sanitized by the caller."""
    elapsed = after["stamp"] - before["stamp"]
    if elapsed <= 0:
        raise ValueError("invalid sample order")
    clients = {}
    for ip, device in before["devices"].items():
        delta = _delta(device, after["devices"].get(ip))
        if delta is not None:
            counters = {path: _pair(*delta[i:i+2]) for path, i in (("vpn", 0), ("wan", 2), ("other", 4))}
            clients[ip] = {"device": counters, "conntrack": {"tcp": {}, "udp": {}}}
    for key, flow in before["flows"].items():
        current = after["flows"].get(key)
        delta = _delta(flow, current)
        if key[0] not in clients or delta is None:
            continue
        hw, sw = flow[2]
        group = ("neither", "hw", "sw", "both")[bool(hw) + 2 * bool(sw)] if flow[2] == current[2] else "changed"
        totals = clients[key[0]]["conntrack"][key[3]].setdefault(group, dict(_pair(0, 0), flows=0))
        totals["flows"] += 1
        totals["up_bytes"] += delta[0]
        totals["down_bytes"] += delta[1]
    cache, linkage = _compare_cache(before, after, clients)
    wan = _delta(before["wan"], after["wan"])
    if details is not None:
        for ip, row in clients.items():
            row["observations"] = details.get(ip, [])
    # Avoid exposing the address ordering of the source device snapshot.
    anonymous = sorted(clients.values(), key=lambda item: json.dumps(item, sort_keys=True))
    return {"seconds": round(elapsed, 3), "clients": anonymous,
            "fcache_unicast": cache, "fcache_linkage": linkage, "wan": _pair(*wan) if wan else None}


def measure(seconds=30, wan=None):
    if type(seconds) is not int or not 1 <= seconds <= 300:
        raise ValueError("invalid duration")
    before = snapshot(wan)
    time.sleep(seconds)
    return compare(before, snapshot(wan))


if __name__ == "__main__":
    try:
        print(json.dumps(measure(int(sys.argv[1]) if len(sys.argv) > 1 else 30)))
    except (OSError, ValueError, subprocess.SubprocessError):
        print('{"status":"unavailable"}')
        raise SystemExit(1)
