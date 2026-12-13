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

MAX_ROWS = 6000
IDENTITIES = "/jffs/scripts/lan-flow-events.py"
DEVICES = "/jffs/scripts/lan-device-counters-snapshot"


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
        if len(fields) != 10:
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


def _flows(lines, ids):
    flows, seen = {}, set()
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
            # Retain hardware slot, endpoints, devices and conntrack references.
            identity = tuple(row[7:9] + row[13:16] + row[24:])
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
    with open("/proc/net/nf_conntrack") as source:
        flows = _flows(source, ids)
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
    return {"stamp": stamp, "devices": devices, "flows": flows, "cache": cache, "wan": interface}


def _delta(left, right):
    if not left or not right or left[0] != right[0]:
        return
    diff = tuple(b - a for a, b in zip(left[1], right[1]))
    return diff if min(diff) >= 0 else None


def _pair(up, down):
    return {"up_bytes": up, "down_bytes": down}


def compare(before, after):
    """Anonymous endpoint deltas only. Missing optional sources remain null."""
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
    cache = None
    if before["cache"] is not None and after["cache"] is not None:
        cache = {"stable_entries": 0, "total_bytes_delta": 0}
        for slot, (identity, count) in before["cache"].items():
            current = after["cache"].get(slot)
            if current and current[0] == identity and current[1] >= count:
                cache["stable_entries"] += 1
                cache["total_bytes_delta"] += current[1] - count
    wan = _delta(before["wan"], after["wan"])
    # Avoid exposing the address ordering of the source device snapshot.
    anonymous = sorted(clients.values(), key=lambda item: json.dumps(item, sort_keys=True))
    return {"seconds": round(elapsed, 3), "clients": anonymous,
            "fcache_unicast": cache, "wan": _pair(*wan) if wan else None}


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
