#!/opt/bin/python3
"""Per-device conntrack deltas. Only the sampler can publish the staged ledger."""
import collections
import hashlib
import json
import os
import re
import sys
import time

MAX_SIZE = 6 * 1024 * 1024
DAY = 86400
STEP = 300


def owners(lines, now):
    by_ip, by_mac = {}, collections.Counter()
    for line in lines:
        fields = line.split()
        if len(fields) < 3:
            continue
        expiry, mac, ip = fields[:3]
        mac = mac.lower()
        # A second address can conflict even if its own IP is also duplicated.
        by_mac[mac] += 1
        if ip in by_ip:
            by_ip[ip] = None
            continue
        # dnsmasq may persist relative lease durations instead of epoch times.
        if (not expiry.isdecimal() or 10**9 <= int(expiry) <= now or
                not re.fullmatch(r"(?:[a-f0-9]{2}:){5}[a-f0-9]{2}", mac)
                or mac == "00:00:00:00:00:00" or int(mac[:2], 16) & 1):
            by_ip[ip] = None
            continue
        by_ip[ip] = mac
    return {ip: hashlib.sha256(mac.encode()).hexdigest()[:24]
            for ip, mac in by_ip.items() if mac and by_mac[mac] == 1}


def counters(lines):
    ids, values, complete = {}, {}, None
    for line in lines:
        row = line.rstrip("\n").split("|")
        if row[0] == "snapshot":
            if complete is not None or len(row) != 3:
                raise ValueError("ambiguous dump")
            complete = tuple(map(int, row[1:]))
        elif row[0] == "counter":
            key = "|".join(row[1:6])
            if key in values or len(row) != 9 or not all(v.isdecimal() for v in row[7:]):
                raise ValueError("bad counters")
            values[key] = [row[6], int(row[7]), int(row[8])]
        elif len(row) == 6:
            key = "|".join(row[:5])
            if key in ids or not re.fullmatch("[0-9a-f]{8}", row[5]):
                raise ValueError("ambiguous identity")
            ids[key] = row[5]
    if complete != (len(ids), len(values)) or any(ids.get(k) != v[0] for k, v in values.items()):
        raise ValueError("incomplete dump")
    return values, len(ids) - len(values)


def events(lines, inode, start, end):
    header = next(lines, "").strip().split("|")
    if len(header) != 4 or header[0] != str(inode) or not all(s.isdecimal() for s in header[1:3]):
        return None
    lo, hi = map(int, header[1:3])
    if not start <= lo <= hi <= end or lo - start > 45 or end - hi > 45:
        return None
    result = {}
    for line in lines:
        row = line.strip().split("|")
        key = "|".join(row[:5])
        if key in result or len(row) < 7 or not re.fullmatch("[0-9a-f]{8}", row[6]):
            result[key] = None
            continue
        kind = row[5]
        if (len(row) != {"open": 8, "close": 10, "end": 9}.get(kind)
                or not all(v.isdecimal() for v in row[7:])
                or (kind != "end" and not lo <= int(row[7]) <= hi)):
            result[key] = None
            continue
        amounts = tuple(map(int, row[-2:])) if kind != "open" else ()
        result[key] = (kind, row[6], *amounts, int(row[7]) if kind != "end" else None)
    return result


def pins(baseline):
    for line in baseline:
        row = line.rstrip("\n").split("|")
        if len(row) == 16 and row[6] == "1" and row[9].startswith("id-") and row[10].isdigit():
            key = "|".join([*row[:4], row[8]]), row[9][3:]
            yield key, (row[13], row[12], row[10])


def names(baseline, evidence, previous=(), batch=None):
    # Unchanged pins are absent from bind records. Only a matching terminal
    # event may reuse an old pin. Later evidence (including a veto) wins.
    ended = {(key, event[1]) for key, event in (batch or {}).items() if event and event[0] == "end"}
    labels = {key: pin for key, pin in pins(previous) if key in ended} if ended else {}
    labels.update(pins(baseline))
    for line in evidence:
        row = line.rstrip("\n").split("|")
        if len(row) != 12 or row[0] != "bind" or not row[7].isdigit():
            continue
        key = "|".join(row[1:6]), row[6]
        labels[key] = row[9], row[8], row[7]
    return labels


def interval(prev, now, current, leases, batch, missing, labels=None):
    """No lifetime credit for new tuples unless NEW was actually witnessed."""
    prior = prev["flows"]
    total = collections.defaultdict(lambda: [0, 0])
    skipped = collections.Counter()
    named = collections.Counter()
    notifications = batch or {}
    for key in current.keys() | prior.keys() | notifications.keys():
        ip = key.split("|", 1)[0]
        if not leases.get(ip) or leases[ip] != prev["owners"].get(ip):
            skipped["lease"] += 1
            continue
        old, fresh = prior.get(key), current.get(key)
        event = notifications.get(key, ())
        if event is None:
            skipped["ambiguous"] += 1
            continue
        if event and event[0] == "close" and not old and not fresh:
            up, down = event[2:4]
        elif event and event[0] == "open" and not old and fresh and event[1] == fresh[0]:
            up, down = fresh[1:]
        elif event and event[0] == "end" and not fresh and old and event[1] == old[0]:
            up, down = event[2] - old[1], event[3] - old[2]
        elif not event and old and fresh and old[0] == fresh[0]:
            up, down = fresh[1] - old[1], fresh[2] - old[2]
        else:
            skipped["unpaired"] += 1
            continue
        if up < 0 or down < 0:
            skipped["reset"] += 1
            continue
        if up or down:
            total[ip][0] += up
            total[ip][1] += down
            identity = event[1] if event else fresh[0]
            label = (labels or {}).get((key, identity))
            if label and label[0] in ("dns_answer", "flow_host") and label[1]:
                if (event and event[0] in ("open", "close") and int(label[2]) == event[-1]) or (
                        old and int(label[2]) <= prev["at"]):
                    named[ip, label[0], label[1]] += up + down
    by_ip = {k: dict(ip=k, owner=leases[k], up=v[0], down=v[1]) for k, v in sorted(total.items())}
    # Bound per-interval label storage. Omitted labels never reduce client totals.
    budget = 8192
    for (ip, source, name), amount in named.most_common():
        cost = len(name) + 60
        if cost <= budget:
            by_ip[ip].setdefault("names", []).append([source, name, amount])
            budget -= cost
        else:
            skipped["name_limit"] += 1
    clients = list(by_ip.values())
    return dict(start=prev["at"], end=now, clients=clients, events=batch is not None,
                missing_counters=missing, rejected=skipped)


def load(path):
    if not os.path.exists(path):
        return {}
    if os.path.islink(path) or not os.path.isfile(path) or os.stat(path).st_size > MAX_SIZE:
        raise ValueError("unsafe ledger")
    with open(path) as src:
        return json.load(src)


def stage(path, old, new, ids, leases, handoff, now):
    prev = load(path)
    with open(ids) as src:
        current, missing = counters(src)
    with open(leases) as src:
        clients = owners(src, now)
    if now < prev.get("at", 0):
        raise ValueError("clock moved backwards")
    history = [r for r in prev.get("history", []) if now - DAY <= r["start"] < r["end"] <= now]
    if (prev and old != "/dev/null" and os.stat(old).st_ino == prev["inode"]
            and 0 < now - prev["at"] <= STEP + 30):
        batch = None
        if handoff:
            with open(handoff) as src:
                batch = events(src, prev["inode"], prev["at"], now)
        with open(new) as baseline, open(ids) as evidence, open(old) as previous:
            labels = names(baseline, evidence, previous, batch)
        history.append(interval(prev, now, current, clients, batch, missing, labels))
    data = dict(at=now, inode=os.stat(new).st_ino, flows=current, owners=clients, history=history[-288:])
    payload = json.dumps(data, separators=(",", ":"))
    if len(payload) > MAX_SIZE:
        raise ValueError("ledger cap")
    with open(os.path.join(os.path.dirname(new), "clients"), "x") as out:
        out.write(payload)


def report(data, now):
    history = [r for r in data.get("history", []) if now - DAY <= r["start"] < r["end"] <= now]
    totals = collections.defaultdict(lambda: [0, 0])
    labels = collections.defaultdict(collections.Counter)
    rejected = collections.Counter()
    for r in history:
        rejected.update(r["rejected"])
        for c in r["clients"]:
            row = totals[c["ip"], c["owner"]]
            row[0] += c["up"]
            row[1] += c["down"]
            for source, name, amount in c.get("names", []):
                labels[c["ip"], c["owner"]][source, name] += amount
    clients = []
    for (ip, owner), (x, y) in totals.items():
        client = dict(ip=ip, current=data["owners"].get(ip) == owner, up=x, down=y, total=x+y)
        client["names"] = [[s, name, n] for (s, name), n in labels[ip, owner].most_common()]
        clients.append(client)
    seconds = sum(r["end"] - r["start"] for r in history)
    return dict(source="conntrack", window_seconds=DAY, observed_seconds=seconds,
                expected_intervals=288, intervals=len(history), event_intervals=sum(r["events"] for r in history),
                missing_counters=sum(r["missing_counters"] for r in history), rejected=rejected,
                age_seconds=now-data["at"] if 0 < data.get("at", 0) <= now else None,
                measured_bytes=sum(r["total"] for r in clients) if history else None,
                clients=sorted(clients, key=lambda row: -row["total"]))


if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[1:] == ["report"]:
        print(json.dumps(report(load("state/lan-client-intervals.json"), int(time.time()))))
    elif len(sys.argv) == 8:
        stage(*sys.argv[1:7], int(sys.argv[7]))
    else:
        sys.exit(2)
