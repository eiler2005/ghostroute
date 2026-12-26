#!/opt/bin/python3
"""Compare optional classifiers on the same short, stable LAN connections."""
from collections import Counter
import errno
import importlib.util
import json
import os
import select
import socket
import struct
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = "/tmp/ghostroute-lab"
REPORT = ROOT + "/report.json"
DURATION = 22
MAX_EVENT_READS = 1024
KEEP = 24
STEP = 300
DAY_SLOTS = 86400 // STEP
NDPI_STATES = ("ok", "idle", "incomplete", "unavailable")
# Keep only additive counters in the 24-hour ring. No device or flow records.
FC_FIELDS = ("unknown_bytes", "unknown_device_candidate_bytes", "paired_flows", "paired_conntrack_bytes",
             "paired_fc_bytes", "paired_min_bytes", "paired_max_bytes")
DAY_FIELDS = (
    "at", "milliseconds", "client_samples", "clients_above_device", "device_up_bytes", "device_down_bytes",
    "stable_up_bytes", "stable_down_bytes", "protocol_bytes", "udp_bytes", "ndpi_service_bytes", "seen_udp",
    *NDPI_STATES, "fc_samples", "linked_bytes", *FC_FIELDS,
)


def module(name):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


accel = module("lan-flow-accel")
accel.IDENTITIES = os.path.join(HERE, "lan-flow-events.py")
asus = module("lan-asus-labels")


def worker_reply(payload, drain):
    # Multiplex the two child pipes so a full pipe or a long classification
    # cannot stall the kernel reader. No thread or shared packet descriptor.
    command = [sys.executable, "-I", "-S", "-B", __file__, "udp"]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as worker:
        try:
            deadline = time.monotonic() + DURATION + 6
            pending = memoryview(payload)
            reply = bytearray()
            while True:
                left = deadline - time.monotonic()
                if left <= 0:
                    raise subprocess.TimeoutExpired(command, DURATION + 6)
                ready, writable, _ = select.select([worker.stdout], [worker.stdin] if pending else [],
                                                   [], min(left, 0.2))
                if drain:
                    drain()
                if writable:
                    sent = os.write(worker.stdin.fileno(), pending[:select.PIPE_BUF])
                    pending = pending[sent:]
                    if not pending:
                        worker.stdin.close()
                if ready:
                    chunk = os.read(worker.stdout.fileno(), 65536)
                    if not chunk:
                        break
                    reply.extend(chunk)
                    if len(reply) > 131072:
                        raise ValueError("oversized classifier result")
            if worker.wait(timeout=max(0, deadline - time.monotonic())) or pending:
                raise ValueError("classifier failed")
            return reply
        finally:
            if worker.poll() is None:
                worker.kill()


def native(keys, clients=(), openings=None, drain=None):
    # The low-privilege child never receives either device or aggregate counters.
    if not keys and not clients:
        return "idle", 0, {}
    try:
        result = json.loads(worker_reply(json.dumps([keys, list(clients)]).encode(), drain))
        if result.get("status") == "incomplete":
            return "incomplete", 0, {}
        if result["status"] == "ok" and 0 <= result["seen"] <= len(keys):
            names = {keys[int(i)]: value for i, value in result["labels"].items()
                     if i.isdecimal() and int(i) < len(keys) and isinstance(value, str)}
            if openings is not None:
                new = result.get("openings", [])
                if len(new) + result["seen"] > 384:
                    raise ValueError("slot limit")
                candidates = {}
                for raw, value in new:
                    key = tuple(raw)
                    if (len(key) != 5 or key[0] not in clients or key[3] != "udp"
                            or key in candidates or not isinstance(value, str)):
                        raise ValueError("unexpected opening")
                    candidates[key] = value
                openings.update(candidates)
            return "ok", result["seen"], names
    except (OSError, KeyError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
        pass
    return "unavailable", 0, {}


def opening_probe(keys, clients, diagnostics=None):
    # Keep NEW events out of the unprivileged packet classifier. The budget
    # covers the entire probe, including the final drain after child exit.
    candidates = {}
    if diagnostics is None:
        diagnostics = {}
    diagnostics["opening_reason"] = "socket_unavailable"
    try:
        events = module("lan-flow-events")
        sock = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, events.NETLINK_NETFILTER)
    except (OSError, AttributeError):
        return native(keys, clients, candidates), candidates, None
    with sock:
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 131072)
            sock.bind((0, 1))
            sock.setblocking(False)
        except OSError:
            return native(keys, clients, candidates), candidates, None
        starts = {}
        remaining = MAX_EVENT_READS
        diagnostics["opening_reason"] = "ok"

        def drain():
            nonlocal starts, remaining
            if starts is None:
                return
            try:
                while remaining:
                    try:
                        data, _, flags, sender = sock.recvmsg(65536)
                    except BlockingIOError:
                        return
                    remaining -= 1
                    if not data or flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC) or sender[0] != 0:
                        raise ValueError("incomplete kernel event")
                    events.observe(data, clients, starts)
                reason = "event_limit"
            except OSError as error:
                reason = "overflow" if error.errno == errno.ENOBUFS else "receive_error"
            except (KeyError, ValueError, IndexError, struct.error):
                reason = "invalid_event"
            starts = None
            diagnostics["opening_reason"] = reason

        result = native(keys, clients, candidates, drain)
        drain()
        if starts is not None and result[0] != "ok":
            diagnostics["opening_reason"] = "classifier_incomplete"
        return result, candidates, starts


def opening_counts(before, after, candidates, starts):
    # A tuple first seen by the packet socket is only a candidate. It
    # contributes no bytes, even when NEW and the final identity agree.
    counts = dict(seen=len(candidates), verified=0, protocol=0, service=0)
    for key, name in candidates.items():
        final = after["flows"].get(key)
        if not final:
            continue
        # The kernel event decoder retains integer ports. The classifier
        # and procfs snapshot share decimal strings.
        src, dst, dport, proto, sport = key
        event = (starts or {}).get((src, dst, int(dport), proto, int(sport)))
        if (not event or event[0] != "open" or final[0][0] != event[1]
                or key in before["flows"] or key in before.get("device_wires", ())
                or key in after.get("conflicts", ())
                or accel._delta(before["devices"].get(key[0]), after["devices"].get(key[0])) is None):
            continue
        counts["verified"] += 1
        protocol, service = asus._ndpi_parts(name, "udp")
        counts["protocol"] += bool(protocol)
        counts["service"] += bool(service)
    return counts


def tally(before, after, first, last, names, details=None):
    """Both denominators include all stable measured bytes, even without a label."""
    groups = {k: Counter() for k in ("bwdpi", "ndpi", "combined", "transport")}
    total = active = protocols = 0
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
        detected = names.get(key)
        if detected and key[3] == "udp":
            protocol, app = asus._ndpi_parts(detected, key[3])
            b = asus.classify(app or protocol or detected)
        evidence = asus.classify_flow(first.get(key), last.get(key), detected, key[3])
        if evidence["protocol"]:
            protocols += size
        if details is not None:
            details.setdefault(key[0], []).append(dict(evidence, transport=key[3],
                                                      up_bytes=delta[0], down_bytes=delta[1]))
        groups["bwdpi"][a[0]] += size
        groups["ndpi"][b[0]] += size
        if evidence["conflict"] or evidence["app_family"]:
            kind = "conflict" if evidence["conflict"] else "service"
        else:
            kind = next(k for k in ("stun", "protocol", "generic", "other", "unknown")
                        if k in (a[0], b[0]))
        groups["combined"][kind] += size
    return dict(groups, sampled_bytes=total, active_flows=active, protocol_bytes=protocols)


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
            "fcache_linkage": counters.get("fcache_linkage"), "clients_above_device": higher}


def measure():
    before = accel.snapshot()
    stamp = asus.catalog_stamp()
    catalog = asus.load_catalog()
    first = asus.labels(catalog)
    keys = [k for k in before["flows"] if k[3] == "udp" and k[2] != "53" and k[4] != "53"]
    until = time.monotonic() + DURATION
    diagnostics = {}
    (status, seen, names), candidates, starts = opening_probe(keys, before["devices"], diagnostics)
    time.sleep(max(0, until - time.monotonic()))
    last = asus.labels(catalog if stamp and stamp == asus.catalog_stamp() else asus.load_catalog())
    after = accel.snapshot()
    details = {}
    result = tally(before, after, first, last, names, details)
    counters = accel.compare(before, after, details=details)
    check = counter_check(counters)
    if sum(check["stable"].values()) != result["sampled_bytes"]:
        raise ValueError("counter comparison mismatch")
    result.update(at=int(time.time()), ndpi_status=status, seen_udp=seen, counters=check,
                  ndpi_opening=opening_counts(before, after, candidates, starts),
                  opening_complete=starts is not None and status == "ok",
                  asus_visible=bool(first and last), seconds=counters["seconds"], **diagnostics)
    return result, counters


def compact_sample(row):
    check = row["counters"]
    link = check["fcache_linkage"]
    pair = link or {}
    return [
        row["at"], round(row["seconds"] * 1000), check["clients"], check["clients_above_device"],
        *(check[source].get(direction, 0) for source in ("device", "stable")
          for direction in ("up_bytes", "down_bytes")),
        row["protocol_bytes"], row["transport"].get("udp", 0), row["ndpi"].get("service", 0),
        row["seen_udp"], *(int(row["ndpi_status"] == state) for state in NDPI_STATES),
        int(link is not None), pair.get("up_bytes", 0) + pair.get("down_bytes", 0),
        *(pair[field] if link is not None else 0 for field in FC_FIELDS),
    ]


def recent_samples(samples, now):
    # lan-lab-run starts at an arbitrary second. A little completion jitter can
    # put adjacent probes in one UTC bucket. Align to the newest valid result.
    valid = [row for row in samples if isinstance(row, list) and len(row) == len(DAY_FIELDS)
             and all(type(n) is int and n >= 0 for n in row)
             and 0 < row[1] <= STEP * 1000 and 0 <= now - row[0] < 86400]
    latest = max((row[0] for row in valid), default=now)
    by_slot = {}
    for row in valid:
        slot = (latest - row[0] + STEP // 2) // STEP
        if slot < DAY_SLOTS and (slot not in by_slot or row[0] >= by_slot[slot][0]):
            by_slot[slot] = row
    return [by_slot[slot] for slot in sorted(by_slot, reverse=True)]


def publish(row, counters):
    history = []
    samples = []
    try:
        with open(REPORT) as f:
            previous = json.load(f)
            history = previous["history"]
            samples = previous.get("short_samples", [])
            del previous
    except FileNotFoundError:
        pass
    if "protocol_bytes" in row:
        samples.append(compact_sample(row))
    with open(REPORT + ".tmp", "w") as out:
        json.dump({"history": history[1-KEEP:] + [row], "latest": counters,
                   "short_samples": recent_samples(samples, row["at"])}, out, separators=(",", ":"))
    os.replace(REPORT + ".tmp", REPORT)


def lifetime_check(answers, flows, leases, now):
    """Estimate the value of longer TTLs without granting any new labels."""
    from bisect import bisect_right
    import re
    history = {}
    long_answers = 0
    for i, line in enumerate(answers):
        if i >= 20000 or len(line) > 340 or not line.endswith("\n"):
            raise ValueError("invalid answer batch")
        stamp, client, remote, name, ttl, mac = line.rstrip("\n").split("|")
        stamp, ttl = int(stamp), int(ttl)
        if (client not in leases or leases[client].hex() != mac or not 0 <= now - stamp <= 3600
                or not 0 <= ttl <= 3600 or not name):
            continue
        peer = client, remote
        long_answers += ttl > 600
        # A refresh supersedes a previous reply only for that same name.
        # Bound the cost of checking every name on a shared address.
        names = history.setdefault(peer, {})
        if len(names) <= 32:
            names.setdefault(name, []).append((stamp, -ttl))
    for names in history.values():
        for entries in names.values():
            entries.sort()
    candidates = checked = ambiguous = limited = clipped = 0
    for i, line in enumerate(flows):
        if i >= 50000 or len(line) > 2048 or not line.endswith("\n"):
            raise ValueError("invalid flow batch")
        row = line.rstrip("\n").split("|")
        if len(row) == 26 and re.fullmatch(r"i1:([1-9][0-9]{9}|-):[1-9][0-9]{0,3}", row[-1]):
            row.pop()
        if (len(row) != 25 or row[9] != "1" or not row[20].isdecimal()
                or any(row[21:24]) or not re.fullmatch("[0-9a-f]{16}", row[24])):
            continue
        start = int(row[20])
        if not 0 <= now - start <= 3600 or not row[8].isdecimal():
            continue
        size = int(row[8])
        checked += size
        # An integer reply timestamp at least 601 s before this start
        # cannot fit in the one-hour retention window.
        if start - 601 < now - 3600:
            clipped += size
            continue
        names = history.get((row[1], row[2]), {})
        if len(names) > 32:
            limited += size
            continue
        active = []
        for entries in names.values():
            # Last pre-birth response per name. Shortest TTL wins a tie.
            idx = bisect_right(entries, (start, 0))
            if not idx:
                continue
            stamp, neg_ttl = entries[idx - 1]
            if start - stamp < -neg_ttl:
                active.append(stamp)
                if len(active) > 1:
                    break
        if len(active) > 1:
            ambiguous += size
        elif active and start - active[0] > 600:
            candidates += size
    return {"diagnostic_only": True, "unique_peers": sum(len(v) == 1 for v in history.values()),
            "long_answers": long_answers, "ambiguous_at_birth_bytes": ambiguous,
            "peer_limit_bytes": limited, "retention_limited_bytes": clipped,
            "unbound_bytes_checked": checked, "long_ttl_candidate_bytes": candidates}


def lifetimes():
    dns = module("lan-dns-answers")
    leases = dns.read_leases(int(time.time()), 0)
    with open("state/lan-dns-lifetimes.tsv") as answers, open("state/lan-flow-facts.tsv") as flows:
        now = time.time()
        if not 0 <= now - os.fstat(answers.fileno()).st_mtime <= 330:
            raise ValueError("stale comparison")
        print(json.dumps(lifetime_check(answers, flows, leases, now)))


def process_snapshot(key, snap, at):
    """Match only IPv4 tuples using the one-time key held by the operator."""
    import hmac
    import socket
    import struct

    if len(key) != 32:
        raise ValueError("invalid key")
    output = {}
    for flow, entry in snap["flows"].items():
        client, remote, dport, proto, sport = flow
        if client not in snap["devices"]:
            continue
        data = struct.pack("!B4sH4sH", {"tcp": 6, "udp": 17}[proto],
                           socket.inet_aton(client), int(sport), socket.inet_aton(remote), int(dport))
        flow_id = hmac.new(key, b"ghostroute-flow-v1\0" + data, "sha256").hexdigest()
        if flow_id in output or len(output) >= 6000:
            raise ValueError("ambiguous flow_id or too many flows")
        raw = json.dumps([flow_id, entry[0], snap["devices"][client][0]]).encode()
        ident = hmac.new(key, b"ghostroute-connection-v1\0" + raw, "sha256").hexdigest()
        output[flow_id] = dict(identity=ident, up=entry[1][0], down=entry[1][1])
    return {"at": at, "flows": output}


def process_command():
    import re
    import resource
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    key = json.loads(sys.stdin.buffer.read(256))["key"]
    if not re.fullmatch("[0-9a-f]{64}", key):
        raise ValueError("invalid key")
    snapshot = accel.snapshot()
    print(json.dumps(process_snapshot(bytes.fromhex(key), snapshot, int(time.time()))))


def ratio(numerator, denominator, target):
    if not 0 <= numerator <= denominator:
        raise ValueError("invalid totals")
    return {"numerator": numerator, "denominator": denominator, "target_pct": target,
            "pct": round(100 * numerator / denominator, 2) if denominator else None,
            "meets_target": 100 * numerator >= target * denominator if denominator else None}


def short_day(samples, now):
    rows = recent_samples(samples, now)
    totals = Counter()
    for row in rows:
        totals.update(dict(zip(DAY_FIELDS, row)))
    linked = totals["linked_bytes"]
    low, high = totals["paired_min_bytes"], totals["paired_max_bytes"]
    stable = totals["stable_up_bytes"] + totals["stable_down_bytes"]
    return {
        "diagnostic_only": True, "expected_slots": DAY_SLOTS, "observed_slots": len(rows),
        "missing_slots": DAY_SLOTS - len(rows), "partial": len(rows) < DAY_SLOTS,
        "age_seconds": now - rows[-1][0] if rows else None, "sample_seconds": totals["milliseconds"] / 1000,
        "ndpi_status": {state: totals[state] for state in NDPI_STATES},
        "paired_byte_agreement": ratio(low, high, 95),
        "fc_client_link": ratio(linked, linked + totals["unknown_bytes"], 98),
        "fc_device_candidate_link": ratio(linked, linked + totals["unknown_device_candidate_bytes"], 98),
        "flow_protocol": ratio(totals["protocol_bytes"], stable, 90),
        **{field: totals[field] for field in DAY_FIELDS if field not in ("at", "milliseconds", *NDPI_STATES)},
    }


def metrics(history, coverage, now, short_samples=()):
    """Five independent byte-weighted diagnostics. Never an automatic release."""
    low = high = linked = unicast = protocol = stable = pairs = 0
    device_linked = candidates = 0
    rows = [r for r in history if "protocol_bytes" in r and 0 <= now - r["at"] <= 2700]
    opening = Counter(windows=0, incomplete_windows=0, seen=0, verified=0, protocol=0, service=0)
    opening_reasons = Counter()
    for row in rows:
        if "ndpi_opening" in row:
            opening.update(row["ndpi_opening"])
            opening["windows"] += 1
            opening["incomplete_windows"] += int(not row["opening_complete"])
            if not row["opening_complete"]:
                opening_reasons[row.get("opening_reason", "unknown")] += 1
        stable += row["sampled_bytes"]
        protocol += row["protocol_bytes"]
        link = row["counters"].get("fcache_linkage")
        if not link:
            continue
        attached = link["up_bytes"] + link["down_bytes"]
        linked += attached
        unicast += attached + link["unknown_bytes"]
        if "unknown_device_candidate_bytes" in link:
            device_linked += attached
            candidates += attached + link["unknown_device_candidate_bytes"]
        # Older probes retained only aggregate totals, which cannot be split.
        if "paired_min_bytes" not in link or "paired_max_bytes" not in link:
            continue
        low += link["paired_min_bytes"]
        high += link["paired_max_bytes"]
        pairs += link["paired_flows"]
    return {
        "diagnostic_only": True, "short_windows": len(rows), "paired_flows": pairs,
        "age_seconds": now - rows[-1]["at"] if rows else None,
        "paired_byte_agreement": ratio(low, high, 95),
        "independent_total_verified": False,
        "fc_client_link": ratio(linked, unicast, 98),
        "fc_device_candidate_link": ratio(device_linked, candidates, 98),
        "flow_protocol": ratio(protocol, stable, 90),
        "ndpi_opening": opening, "opening_reasons": opening_reasons,
        "flow_polls": coverage["polls"], "quality": coverage["status"],
        "reasons": coverage["reasons"], "dns_pct": coverage["dnsPct"],
        "domain": ratio(coverage["namedBytes"], coverage["bytes"], 80),
        "app_all": ratio(coverage["appBytes"], coverage["bytes"], 80),
        "apps_of_named_pct": coverage["appsOfNamedPct"],
        "short_24h": short_day(short_samples, now),
    }


def report_command(mode):
    with open(REPORT) as stream:
        report = json.load(stream)
    samples = report.pop("short_samples", [])
    if mode == "metrics":
        coverage = json.loads(sys.stdin.buffer.read(4096))
        print(json.dumps(metrics(report["history"], coverage, int(time.time()), samples)))
    elif mode == "observations":
        print(json.dumps({"at": report["history"][-1]["at"], "clients": report["latest"]["clients"]}))
    else:
        for client in report["latest"]["clients"]:
            client.pop("observations", None)
        print(json.dumps(report))


def main():
    if HERE != ROOT or os.getcwd() != ROOT or os.geteuid() != 0:
        return 1
    os.umask(0o077)
    if sys.argv[1:] == ["measure"]:
        publish(*measure())
    elif len(sys.argv) == 2 and sys.argv[1] in ("metrics", "observations", "status"):
        report_command(sys.argv[1])
    elif sys.argv[1:] == ["process-snapshot"]:
        process_command()
    elif sys.argv[1:] == ["lifetimes"]:
        lifetimes()
    elif sys.argv[1:] == ["udp"]:
        sys.path.insert(0, HERE)
        ndpi = module("lan-flow-ndpi")
        keys, clients = json.load(sys.stdin)
        os.chdir("/")
        print(json.dumps(ndpi.collect([tuple(k) for k in keys], set(clients), DURATION)))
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
