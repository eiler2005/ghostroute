#!/opt/bin/python3
"""Compare optional classifiers on the same short, stable LAN connections."""
from collections import Counter
import importlib.util
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = "/tmp/ghostroute-lab"
REPORT = ROOT + "/report.json"
DURATION = 22
KEEP = 24


def module(name):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


accel = module("lan-flow-accel")
accel.IDENTITIES = os.path.join(HERE, "lan-flow-events.py")
asus = module("lan-asus-labels")


def native(keys):
    # The low-privilege child never receives either device or aggregate counters.
    if not keys:
        return "idle", 0, {}
    try:
        p = subprocess.run([sys.executable, "-I", "-S", "-B", __file__, "udp"],
                           input=json.dumps(keys).encode(), stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, check=True, timeout=DURATION + 6)
        result = json.loads(p.stdout)
        if result.get("status") == "incomplete":
            return "incomplete", 0, {}
        if result["status"] == "ok" and 0 <= result["seen"] <= len(keys):
            names = {keys[int(i)]: value for i, value in result["labels"].items()
                     if i.isdecimal() and int(i) < len(keys) and isinstance(value, str)}
            return "ok", result["seen"], names
    except (OSError, KeyError, ValueError, TypeError, subprocess.SubprocessError):
        pass
    return "unavailable", 0, {}


def tally(before, after, first, last, names):
    """Both denominators include all stable measured bytes, even without a label."""
    groups = {k: Counter() for k in ("bwdpi", "ndpi", "combined", "transport")}
    total = active = 0
    clients = {k for k, item in before["devices"].items()
               if accel._delta(item, after["devices"].get(k)) is not None}
    for key, flow in before["flows"].items():
        delta = accel._delta(flow, after["flows"].get(key))
        if key[0] not in clients or not delta or not sum(delta):
            continue
        size = sum(delta)
        active += 1
        total += size
        groups["transport"][key[3]] += size
        a = b = ("unknown", "")
        if key in first and last.get(key) == first[key]:
            a = asus.classify(first[key][2])
        if key in names and key[3] == "udp":
            b = asus.classify(names[key].split(".")[-1])
        groups["bwdpi"][a[0]] += size
        groups["ndpi"][b[0]] += size
        services = {app for _, app in (a, b) if app}
        if services:
            kind = "service" if len(services) == 1 else "conflict"
        else:
            kind = next(k for k in ("stun", "protocol", "generic", "other", "unknown")
                        if k in (a[0], b[0]))
        groups["combined"][kind] += size
    return dict(groups, sampled_bytes=total, active_flows=active)


def counter_check(counters):
    """Keep simultaneous directional totals separate, without scaling either."""
    device = Counter()
    stable = Counter()
    flags = Counter()
    higher = 0
    for client in counters["clients"]:
        observed = measured = 0
        for direction in ("up_bytes", "down_bytes"):
            part = sum(pair[direction] for pair in client["device"].values())
            device[direction] += part
            observed += part
            for groups in client["conntrack"].values():
                for group, pair in groups.items():
                    flags[group] += pair[direction]
                    stable[direction] += pair[direction]
                    measured += pair[direction]
        higher += measured > observed
    return {"device": device, "stable": stable, "flags": flags, "wan": counters["wan"],
            "fcache": counters["fcache_unicast"], "clients": len(counters["clients"]),
            "clients_above_device": higher}


def measure():
    before = accel.snapshot()
    first = asus.labels(asus.load_catalog())
    keys = [k for k in before["flows"] if k[3] == "udp" and k[2] != "53" and k[4] != "53"]
    until = time.monotonic() + DURATION
    status, seen, names = native(keys)
    time.sleep(max(0, until - time.monotonic()))
    last = asus.labels(asus.load_catalog())
    after = accel.snapshot()
    counters = accel.compare(before, after)
    result = tally(before, after, first, last, names)
    check = counter_check(counters)
    if sum(check["stable"].values()) != result["sampled_bytes"]:
        raise ValueError("counter comparison mismatch")
    result.update(at=int(time.time()), ndpi_status=status, seen_udp=seen, counters=check,
                  asus_visible=bool(first and last), seconds=counters["seconds"])
    return result, counters


def publish(row, counters):
    history = []
    try:
        with open(REPORT) as f:
            history = json.load(f)["history"]
    except FileNotFoundError:
        pass
    with open(REPORT + ".tmp", "w") as out:
        json.dump({"history": history[1-KEEP:] + [row], "latest": counters}, out)
    os.replace(REPORT + ".tmp", REPORT)


def lifetime_check(answers, flows, leases, now):
    """Estimate the value of longer TTLs without granting any new labels."""
    from bisect import bisect_right
    import re
    names, history = {}, {}
    for i, line in enumerate(answers):
        if i >= 20000 or len(line) > 340 or not line.endswith("\n"):
            raise ValueError("invalid answer batch")
        stamp, client, remote, name, ttl, mac = line.rstrip("\n").split("|")
        stamp, ttl = int(stamp), int(ttl)
        if (client not in leases or leases[client].hex() != mac or not 0 <= now - stamp <= 3600
                or not 0 <= ttl <= 3600 or not name):
            continue
        peer = client, remote
        if names.setdefault(peer, name) != name:
            names[peer] = None
        # The latest reply wins. A tie uses the shortest lifetime.
        history.setdefault(peer, []).append((stamp, -ttl))
    for entries in history.values():
        entries.sort()
    candidates = checked = 0
    for i, line in enumerate(flows):
        if i >= 50000 or len(line) > 2048 or not line.endswith("\n"):
            raise ValueError("invalid flow batch")
        row = line.rstrip("\n").split("|")
        if (len(row) != 25 or row[9] != "1" or not row[20].isdecimal()
                or any(row[21:24]) or not re.fullmatch("[0-9a-f]{16}", row[24])):
            continue
        start = int(row[20])
        if not 0 <= now - start <= 3600 or not row[8].isdecimal():
            continue
        checked += int(row[8])
        peer = row[1], row[2]
        if not names.get(peer):
            continue
        entries = history[peer]
        idx = bisect_right(entries, (start, 0))
        if idx:
            stamp, neg_ttl = entries[idx - 1]
            if 600 < start - stamp < -neg_ttl:
                candidates += int(row[8])
    return {"diagnostic_only": True, "unique_peers": sum(bool(v) for v in names.values()),
            "long_answers": sum(t < -600 for batch in history.values() for _, t in batch),
            "unbound_bytes_checked": checked, "long_ttl_candidate_bytes": candidates}


def lifetimes():
    dns = module("lan-dns-answers")
    leases = dns.read_leases(int(time.time()), 0)
    with open("state/lan-dns-lifetimes.tsv") as answers, open("state/lan-flow-facts.tsv") as flows:
        now = time.time()
        if not 0 <= now - os.fstat(answers.fileno()).st_mtime <= 330:
            raise ValueError("stale comparison")
        print(json.dumps(lifetime_check(answers, flows, leases, now)))


def main():
    if HERE != ROOT or os.getcwd() != ROOT or os.geteuid() != 0:
        return 1
    os.umask(0o077)
    if sys.argv[1:] == ["measure"]:
        publish(*measure())
    elif sys.argv[1:] == ["lifetimes"]:
        lifetimes()
    elif sys.argv[1:] == ["udp"]:
        sys.path.insert(0, HERE)
        ndpi = module("lan-flow-ndpi")
        keys = [tuple(k) for k in json.load(sys.stdin)]
        os.chdir("/")
        print(json.dumps(ndpi.collect(keys, DURATION)))
    elif sys.argv[1:] == ["check"]:
        sys.path.insert(0, HERE)
        module("lan-flow-ndpi").self_test()
        accel.snapshot()
    else:
        return 1
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        # Never log connection identifiers, raw samples or database rows.
        print(type(exc).__name__, file=sys.stderr)
        sys.exit(1)
