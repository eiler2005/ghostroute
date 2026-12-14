#!/opt/bin/python3
"""Per-device conntrack deltas. Only the sampler can publish the staged ledger."""
import collections
import hashlib
import json
import os
import re
import stat
import sys
import time

MAX_SIZE = 6 * 1024 * 1024
DAY = 86400
STEP = 300
LAB_STATE = "/tmp/ghostroute-lab/state"
LAB_OWNER = 0
DOMAIN = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]")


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


def events(lines, inode, start, end, timing=None):
    header = next(lines, "").strip().split("|")
    partial = len(header) == 5 and header[4] == "partial"
    if ((len(header) != 4 and not partial) or header[0] != str(inode)
            or not all(s.isdecimal() for s in header[1:3])):
        return None
    lo, hi = map(int, header[1:3])
    if not start <= lo < hi <= end or lo - start > 45 or (not partial and end - hi > 45):
        return None
    if timing is not None:
        timing.update(partial=partial, seconds=hi-lo)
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


def shared_domains(key, identity, label):
    """Verify the complete shared-v1 proof before discarding private flow keys."""
    if len(label) != 5:
        return ()
    _, digest, born, descriptor, stream = label
    if (not re.fullmatch("[0-9a-f]{8}", identity) or not re.fullmatch("[1-9][0-9]{9}", born)
            or not descriptor.isascii() or not 0 < len(descriptor) <= 384):
        return ()
    if stream != hashlib.sha256(f"{key}|{identity}|{born}".encode()).hexdigest()[:16]:
        return ()
    payload = "|".join(("shared-v1", key.rsplit("|", 1)[0], stream, born, descriptor))
    if digest != hashlib.sha256(payload.encode()).hexdigest():
        return ()
    entries = descriptor.split(",")
    if not 2 <= len(entries) <= 32:
        return ()
    domains = []
    for entry in entries:
        age, _, name = entry.partition(":")
        if (not re.fullmatch("0|[1-9][0-9]{0,2}", age) or int(age) > 600
                or len(name) > 253 or (domains and domains[-1] >= name)
                or not DOMAIN.fullmatch(name)):
            return ()
        domains.append(name)
    return tuple(domains)


def pins(baseline):
    for line in baseline:
        row = line.rstrip("\n").split("|")
        if len(row) == 16 and row[6] == "1" and row[9].startswith("id-") and row[10].isdigit():
            key = "|".join([*row[:4], row[8]]), row[9][3:]
            pin = row[13], row[12], row[10]
            yield key, pin + (row[14], row[15]) if row[13] in ("shared", "flow_host") else pin


def names(baseline, evidence, previous=(), batch=None, partial=False, comparison_status=None):
    # A partial handoff clears the ordinary baseline. A previously witnessed
    # handshake still identifies the very same live connection for this
    # delta. Never extend a DNS guess across the gap.
    ended = {(key, event[1]) for key, event in (batch or {}).items() if event and event[0] == "end"}
    labels = dict(pins(baseline))
    for line in evidence:
        row = line.rstrip("\n").split("|")
        if row == ["bindings_failed"]:
            # The counter dump completed, the optional join did not. Even
            # previously pinned names may be missing a late veto.
            if comparison_status is not None:
                comparison_status["invalid"] = True
            return {}
        if len(row) != 12 or row[0] != "bind" or not row[7].isdigit():
            continue
        key = "|".join(row[1:6]), row[6]
        pin = row[9], row[8], row[7]
        if row[9] == "flow_host":
            pin += row[10], row[11]
            if partial and key in labels and labels[key] != pin:
                pin = "conflict", "", row[7]
        if row[9] == "shared":
            pin += row[10], row[11]
            old = labels.get(key)
            if old and old[0] and old != pin:
                # Never override a veto or select one of two candidate sets.
                if old[0] == "shared":
                    labels[key] = old[:3]
                continue
        labels[key] = pin
    if batch is None:
        return labels
    # Only the original set may survive. Late DNS rows after log rotation
    # cannot prove that the entire candidate set was present at birth.
    pending = {key for key, pin in labels.items() if pin[0] == "shared"
               and (key[0] not in batch or key in ended)}
    if ended or partial or pending:
        for key, pin in pins(previous):
            if key in pending:
                if pin == labels[key]:
                    pending.remove(key)
                elif pin[0] in ("expired", "conflict"):
                    labels[key] = pin
            if key in ended or (partial and key[0] not in batch and pin[0] == "flow_host"):
                if partial and key in labels and labels[key][0] == "flow_host" and labels[key] != pin:
                    labels[key] = "conflict", "", pin[2]
                labels.setdefault(key, pin)
    for key in pending:
        labels[key] = labels[key][:3]
    return labels


def verified_host(key, ident, pin, until):
    if len(pin) != 5:
        return False
    _, name, born, observed, stream = pin
    return (re.fullmatch("[1-9][0-9]{9}", born) and re.fullmatch("[1-9][0-9]{9}", observed)
            and abs(int(observed) - int(born)) <= 3 and int(observed) <= until
            and len(name) <= 253 and DOMAIN.fullmatch(name)
            and stream == hashlib.sha256(f"{key}|{ident}|{born}".encode()).hexdigest()[:16])


def interval(prev, now, current, leases, batch, missing, labels=None, timing=None, keep=None, detail=None):
    """No lifetime credit for new tuples unless NEW was actually witnessed."""
    prior = prev["flows"]
    total = collections.defaultdict(lambda: [0, 0])
    skipped = collections.Counter()
    named = collections.Counter()
    shared = collections.Counter()
    unnamed = collections.Counter()
    partial = bool(timing and timing["partial"])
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
        identity = event[1] if event else fresh[0]
        label = (labels or {}).get((key, identity))
        if keep is not None and partial and label and label[0] == "flow_host":
            if not verified_host(key, identity, label, prev["at"] if old else now):
                label = None
            elif fresh and ((old and int(label[2]) <= prev["at"]) or (event and int(label[2]) == event[-1])):
                # Quiet intervals still have an exact identity and two monotone counters.
                keep[key] = identity, label
        if up or down:
            total[ip][0] += up
            total[ip][1] += down
            # One opt-in RAM interval for side-by-side replay. Preserve only a
            # witnessed birth, never substitute first sight for a NEW event.
            if detail is not None and len(detail) <= 2048:
                born = event[-1] if event and not old else None
                if old and label and int(label[2]) <= prev["at"]:
                    born = int(label[2])
                kind = label[0] if label else ""
                name = label[1] if (kind in ("dns_answer", "flow_host") and label[1]
                                    and born == int(label[2])) else ""
                detail.append([key, identity, leases[ip], born, up, down, kind, name])
            if label and label[0] in ("dns_answer", "flow_host") and label[1]:
                if (event and event[0] in ("open", "close") and int(label[2]) == event[-1]) or (
                        old and int(label[2]) <= prev["at"]):
                    named[ip, label[0], label[1]] += up + down
                    continue
            # Unknown is a coverage gap, not proof that a domain cannot exist.
            source = label[0] if label else ""
            if source == "shared" and batch is not None and (event or not partial):
                domains = shared_domains(key, identity, label)
                if domains and ((old and int(label[2]) <= prev["at"]) or
                                (not old and prev["at"] <= int(label[2]) == event[-1] <= now)):
                    shared[ip, domains] += up + down
            if source in ("expired", "conflict", "shared"):
                reason = source
            elif batch is None or (partial and (not event or event[0] != "close")):
                # Only a matched NEW and DESTROY prove the whole lifetime
                # fell inside the observed prefix of a partial interval.
                reason = "event_gap"
            else:
                _, _, port, transport, _ = key.split("|")
                reason = "tcp"
                if transport == "udp":
                    reason = "udp_other" if port != "443" else "udp_443"
            unnamed[reason] += up + down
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
            unnamed["name_limit"] += amount
    # A set is still unnamed. Store it whole for app consensus only, using
    # whatever space remains after all individually named destinations.
    for (ip, domains), amount in shared.most_common():
        cost = sum(len(name) + 3 for name in domains) + 60
        if cost <= budget:
            by_ip[ip].setdefault("shared", []).append([list(domains), amount])
            budget -= cost
    clients = list(by_ip.values())
    return dict(start=prev["at"], end=now, clients=clients, events=batch is not None and not partial,
                partial_events=partial, event_seconds=(timing or {}).get("seconds", 0), unnamed=unnamed,
                missing_counters=missing, rejected=skipped)


def load(path):
    if not os.path.exists(path):
        return {}
    if os.path.islink(path) or not os.path.isfile(path) or os.stat(path).st_size > MAX_SIZE:
        raise ValueError("unsafe ledger")
    with open(path) as src:
        return json.load(src)


def comparison(data, now):
    """Return one private, reconciled lab slice for the operator's in-memory join."""
    at = data["at"]
    row = data["history"][-1]
    flows = data["comparison"]
    if not 0 <= now - at <= STEP + 30 or row["end"] != at or len(flows) > 2048:
        raise ValueError("unavailable comparison")
    clients = {(c["ip"], c["owner"]): [c["up"], c["down"]] for c in row["clients"]}
    if len(clients) != len(row["clients"]):
        raise ValueError("duplicate client")
    for key, _, owner, _, up, down, _, _ in flows:
        pair = clients[key.split("|", 1)[0], owner]
        pair[0] -= up
        pair[1] -= down
    if any(x or y for x, y in clients.values()):
        raise ValueError("incomplete comparison")
    return dict(start=row["start"], end=at, flows=flows, missing=row["missing_counters"],
                event_seconds=row["event_seconds"], complete=row["events"],
                up=sum(c["up"] for c in row["clients"]), down=sum(c["down"] for c in row["clients"]))


def anchored_details(rows, path, at):
    # Keep an unlabeled start only when the sampler carried the very same
    # kernel identity across a complete, monotone handoff.
    pending = {(r[0], r[1]): r for r in rows if r[3] is None and not r[6]}
    if not pending:
        return
    with open(path) as src:
        for line in src:
            parts = line.rstrip("\n").split("|")
            if (len(parts) not in (12, 16) or parts[6] != "1" or not parts[9].startswith("id-")
                    or not parts[10].isdecimal() or parts[11] != str(at)):
                continue
            key = "|".join([*parts[:4], parts[8]]), parts[9][3:]
            if key in pending and 0 < int(parts[10]) <= at:
                pending[key][3] = int(parts[10])


def retain_hosts(old, new, ids, handoff, keep, batch, then, now):
    # The shell has already computed this interval. Restore only private lab
    # anchors, never reinterpret an early batch as a continuous event stream.
    work = f"{LAB_STATE}/lan-flow-facts.lock/{os.getppid()}"
    if (os.environ.get("GHOSTROUTE_LAB_STATE") != LAB_STATE
            or os.environ.get("GHOSTROUTE_TRAFFIC_STATE_DIR") != LAB_STATE
            or os.getcwd() != os.path.dirname(LAB_STATE) or os.geteuid() != LAB_OWNER
            or old != LAB_STATE + "/lan-flow-facts.prev"
            or new != work + "/stage/current" or handoff != work + "/events" or ids != work + "/ids"):
        return
    for path in (os.getcwd(), LAB_STATE, os.path.dirname(work), work, work + "/stage"):
        entry = os.lstat(path)
        if entry.st_uid != LAB_OWNER or entry.st_mode != (stat.S_IFDIR | 0o700):
            return
    with open(handoff) as src:
        header = src.readline().rstrip("\n").split("|")
    if header[3] != time.strftime("%Y-%m-%d", time.localtime(int(header[1]))):
        return
    # Require the original shell anchor and counter pair as well as the
    # simultaneous netlink counters already checked by interval().
    prior = {}
    with open(old) as src:
        for line in src:
            row = line.rstrip("\n").split("|")
            if len(row) < 9:
                continue
            key = "|".join([*row[:4], row[8]])
            if key not in keep:
                continue
            ident, (_, name, born, observed, stream) = keep[key]
            if (key in batch or key in prior or row[6] != "1" or
                    row[9:] != ["id-" + ident, born, str(then), name, "flow_host", observed, stream]):
                del keep[key]
            else:
                prior[key] = int(row[4]), int(row[5])
    # This scratch name is owned and cleaned by the sampler. A failed
    # rewrite leaves the original staged file and its inode untouched.
    scratch = work + "/anchored"
    with open(new) as src, open(scratch, "x") as out:
        for line in src:
            row = line.rstrip("\n").split("|")
            if len(row) == 12 and row[6] == "1":
                key = "|".join([*row[:4], row[8]])
                if key in keep:
                    ident, (_, name, born, observed, stream) = keep[key]
                    if (row[9:] == ["id-" + ident, "", str(now)]
                            and (key in batch or (key in prior and int(row[4]) >= prior[key][0]
                                                  and int(row[5]) >= prior[key][1]))):
                        row[10] = born
                        line = "|".join([*row, name, "flow_host", observed, stream]) + "\n"
            out.write(line)
    os.replace(scratch, new)


def stage(path, old, new, ids, leases, handoff, now):
    prev = load(path)
    with open(ids) as src:
        current, missing = counters(src)
    with open(leases) as src:
        clients = owners(src, now)
    if now < prev.get("at", 0):
        raise ValueError("clock moved backwards")
    history = [r for r in prev.get("history", []) if now - DAY <= r["start"] < r["end"] <= now]
    detail = None
    if (prev and old != "/dev/null" and os.stat(old).st_ino == prev["inode"]
            and 0 < now - prev["at"] <= STEP + 30):
        batch = None
        timing = {}
        if handoff:
            with open(handoff) as src:
                batch = events(src, prev["inode"], prev["at"], now, timing)
        status = {}
        with open(new) as baseline, open(ids) as evidence, open(old) as previous:
            labels = names(baseline, evidence, previous, batch, timing.get("partial", False), status)
        keep = {} if timing.get("partial") and path == LAB_STATE + "/lan-client-intervals.json" else None
        if (not status and path == LAB_STATE + "/lan-client-intervals.json"
                and os.environ.get("GHOSTROUTE_LAB_STATE") == LAB_STATE
                and os.environ.get("GHOSTROUTE_TRAFFIC_STATE_DIR") == LAB_STATE
                and os.path.isfile(LAB_STATE + "/comparison.enabled")):
            detail = []
        history.append(interval(prev, now, current, clients, batch, missing, labels, timing, keep, detail))
        if detail is not None and len(detail) <= 2048:
            try:
                anchored_details(detail, new, now)
            except (OSError, ValueError):
                detail = None
        if keep:
            try:
                retain_hosts(old, new, ids, handoff, keep, batch, prev["at"], now)
            except (OSError, ValueError, OverflowError):
                pass  # Optional attribution must not block a completed counter batch.
    data = dict(at=now, inode=os.stat(new).st_ino, flows=current, owners=clients, history=history[-288:])
    payload = json.dumps(data, separators=(",", ":"))
    if len(payload) > MAX_SIZE:
        # Optional sets must never displace measured intervals at the RAM cap.
        del payload
        for interval_row in data["history"]:
            for client in interval_row["clients"]:
                client.pop("shared", None)
        payload = json.dumps(data, separators=(",", ":"))
    if len(payload) > MAX_SIZE:
        raise ValueError("ledger cap")
    # Never displace the ledger, retain multiple private slices or credit a prefix.
    if detail is not None and len(detail) <= 2048:
        extra = ',"comparison":' + json.dumps(detail, separators=(",", ":"))
        if len(extra) <= 512 * 1024 and len(payload) + len(extra) <= MAX_SIZE:
            payload = payload[:-1] + extra + "}"
    with open(os.path.join(os.path.dirname(new), "clients"), "x") as out:
        out.write(payload)


def report(data, now):
    history = [r for r in data.get("history", []) if now - DAY <= r["start"] < r["end"] <= now]
    totals = collections.defaultdict(lambda: [0, 0])
    labels = collections.defaultdict(collections.Counter)
    shared = collections.defaultdict(collections.Counter)
    rejected = collections.Counter()
    unnamed = collections.Counter()
    for r in history:
        rejected.update(r["rejected"])
        if "unnamed" in r:
            unnamed.update(r["unnamed"])
        else:
            unnamed["unclassified_history"] += sum(
                c["up"] + c["down"] - sum(n for _, _, n in c.get("names", [])) for c in r["clients"])
        for c in r["clients"]:
            row = totals[c["ip"], c["owner"]]
            row[0] += c["up"]
            row[1] += c["down"]
            for source, name, amount in c.get("names", []):
                labels[c["ip"], c["owner"]][source, name] += amount
            for domains, amount in c.get("shared", []):
                shared[c["ip"], c["owner"]][tuple(domains)] += amount
    clients = []
    for (ip, owner), (x, y) in totals.items():
        client = dict(ip=ip, current=data["owners"].get(ip) == owner, up=x, down=y, total=x+y)
        client["names"] = [[s, name, n] for (s, name), n in labels[ip, owner].most_common()]
        if (ip, owner) in shared:
            client["shared"] = [[list(d), n] for d, n in shared[ip, owner].most_common()]
        clients.append(client)
    seconds = sum(r["end"] - r["start"] for r in history)
    return dict(source="conntrack", window_seconds=DAY, observed_seconds=seconds,
                partial_event_intervals=sum(r.get("partial_events", False) for r in history),
                known_event_seconds=sum(r.get("event_seconds", 0) for r in history),
                unnamed_bytes=unnamed,
                expected_intervals=288, intervals=len(history), event_intervals=sum(r["events"] for r in history),
                missing_counters=sum(r["missing_counters"] for r in history), rejected=rejected,
                age_seconds=now-data["at"] if 0 < data.get("at", 0) <= now else None,
                measured_bytes=sum(r["total"] for r in clients) if history else None,
                clients=sorted(clients, key=lambda row: -row["total"]))


def continuity(lines, now):
    """Audit the original five-minute grid separately from classifier success."""
    slots = {}
    for line in lines:
        entry = json.loads(line)
        if 0 <= now - entry["at"] <= DAY:
            slots[entry["slot"]] = entry
    last = max(slots, default=None)
    if last is None:
        return dict(status="insufficient", slots=0, ledger_pct=None, reasons={})
    grid = [last - i * STEP for i in range(DAY // STEP)]
    rows = [slots[t] for t in grid if t in slots]
    ledgers = sum(r["ledger"] is True for r in rows)
    full = sum(r["status"] == "ok" for r in rows)
    age = now - slots[last]["at"]
    # Warm-up and stale samples must never pass the 99% continuity check.
    ready = age <= STEP + 30 and grid[-1] in slots
    return dict(status=("pass" if ledgers * 100 > 99 * len(grid) else "fail") if ready else "insufficient",
                age_seconds=age, slots=len(rows), expected=len(grid), ledger_publications=ledgers,
                ledger_pct=round(100 * ledgers / len(grid), 2) if ready else None,
                full_slots=full, reasons=collections.Counter(r["reason"] for r in rows),
                measurements=collections.Counter(r["measure_reason"] for r in rows if r["measure_reason"]),
                recent=rows[:9])


if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[1:] == ["report"]:
        print(json.dumps(report(load("state/lan-client-intervals.json"), int(time.time()))))
    elif sys.argv[1:] == ["continuity"]:
        print(json.dumps(continuity(sys.stdin, int(time.time()))))
    elif len(sys.argv) == 8:
        stage(*sys.argv[1:7], int(sys.argv[7]))
    else:
        sys.exit(2)
