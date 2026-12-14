#!/usr/bin/env python3
"""Compare on the very same conntrack bytes. No network or raw output."""
import argparse
from collections import Counter, defaultdict
from ipaddress import IPv4Address
import json
from pathlib import Path
import re
import subprocess
import sys

import singbox_events
import suricata_eve

INTELLIGENCE = Path(__file__).resolve().parents[3] / "traffic-intelligence/lib"
CATALOG = """
import {readFileSync} from "node:fs";
import {classifyAppFamily, isClientAppMatch} from "./app-family.mjs";
import {pilotFamily} from "./pilot-catalog.mjs";
const names = JSON.parse(readFileSync(0, "utf8"));
console.log(JSON.stringify(names.map(name =>
  [isClientAppMatch(name, classifyAppFamily(name)), !!pilotFamily(name)])));
"""
MAX_BYTES = 6 * 1024**2
DAY = 86400


def require(test):
    if not test:
        raise ValueError("invalid or incomplete observation")


def count(n):
    require(type(n) is int and 0 <= n < 2**53)
    return n


def classify(names):
    order = sorted(set(names) - {""})
    require(len(order) <= 50000)
    if not order:
        return {}
    result = subprocess.run(["node", "--input-type=module", "-e", CATALOG], check=True,
                            input=json.dumps(order), capture_output=True, text=True,
                            cwd=INTELLIGENCE, timeout=30)
    return dict(zip(order, json.loads(result.stdout), strict=True))


def pct(part, total):
    return round(part * 100 / total, 2) if total else None


def ratios(total, dns, named, apps):
    require(0 <= count(dns) <= count(named) <= count(total) and count(apps) <= named)
    return dict(flow_bytes=total, dns_bytes=dns, named_bytes=named, app_bytes=apps,
                unnamed_bytes=total-named, dns_pct=pct(dns, total), named_pct=pct(named, total),
                app_of_named_pct=pct(apps, named), app_of_all_pct=pct(apps, total),
                meets_ratios=bool(total and named * 100 >= 50 * total and apps * 100 >= 80 * named),
                stretch=bool(total and named * 100 >= 60 * total and apps * 100 >= 90 * named))


def name_ok(name):
    return isinstance(name, str) and len(name) <= 253 and singbox_events.HOST.fullmatch(name)


def read_flow(row, end):
    key, identity, owner, born, up, down, source, name = row
    client, address, dport, proto, sport = key.split("|")
    require(str(IPv4Address(client)) == client and str(IPv4Address(address)) == address)
    require(client != address and proto in ("tcp", "udp") and sport.isdecimal() and dport.isdecimal())
    require(0 < int(sport) <= 65535 and 0 < int(dport) <= 65535)
    require(re.fullmatch("[0-9a-f]{8}", identity) and re.fullmatch("[0-9a-f]{24}", owner))
    require(born is None or 0 < count(born) <= end)
    require(count(up) + count(down) > 0)
    require(source in ("dns_answer", "flow_host", "expired", "shared", "conflict", ""))
    require(name == "" or (name_ok(name) and born and source in ("dns_answer", "flow_host")))
    return (client, address, int(sport), int(dport), proto), (born, up, down, source, name)


def compare(sample, sources):
    start, end = count(sample["start"]), count(sample["end"])
    require(0 < end - start <= 330 and type(sample["complete"]) is bool)
    require(count(sample["event_seconds"]) <= end-start and len(sample["flows"]) <= 2048)
    rows = dict(read_flow(row, end) for row in sample["flows"])
    require(len(rows) == len(sample["flows"]))
    up = sum(row[1] for row in rows.values())
    down = sum(row[2] for row in rows.values())
    require(up == count(sample["up"]) and down == count(sample["down"]))
    total = up + down
    # Match the entire original tuple in one generation. Constrain the clock
    # to the witnessed opening, even when the evidence arrives much later.
    evidence = defaultdict(dict)
    proxy_needs_proof = set()
    for sensor, events in sources.items():
        require(sensor in ("sing_box", "eve"))
        for event in events:
            key = tuple(event[k] for k in ("client", "address", "sport", "dport", "transport"))
            if key not in rows:
                continue
            born = rows[key][0]
            if not born or abs(born - event["start"]) > 3 or event["start"] > end:
                continue
            # SubscribeConnections cannot distinguish a real host from the
            # outer name of an encrypted ClientHello. HTTP has no such layer.
            if sensor == "sing_box" and event.get("protocol") != "http":
                proxy_needs_proof.add(key)
            evidence[key][sensor] = event["name"] if sensor not in evidence[key] else None
    original, candidate, diagnostic = Counter(), Counter(), Counter()
    dns = candidate_dns = 0
    udp = Counter()
    for key, (born, sent, received, kind, before) in rows.items():
        amount = sent + received
        original[before] += amount
        if before and kind == "dns_answer":
            dns += amount
        after = before
        hints = evidence[key]
        if hints:
            names = set(hints.values())
            if before:
                names.add(before)
            if None in names or len(names) != 1 or kind in ("conflict", "shared"):
                after = ""
                diagnostic["conflict_or_ambiguous_bytes"] += amount
            elif not before and key in proxy_needs_proof and "eve" not in hints:
                diagnostic["unconfirmed_proxy_bytes"] += amount
            elif not before:
                after = names.pop()
                source = next(iter(hints)) if len(hints) == 1 else "both"
                diagnostic[source + "_added_bytes"] += amount
            else:
                diagnostic["corroborated_bytes"] += amount
        candidate[after] += amount
        if after and before and kind == "dns_answer":
            candidate_dns += amount
        if not after:
            diagnostic["unnamed_" + key[4] + "_bytes"] += amount
            if key[4] == "udp":
                udp[key[0]] += amount
                if key[3] != 443:
                    diagnostic["unnamed_udp_other_bytes"] += amount
            if born is None:
                diagnostic["unwitnessed_opening_bytes"] += amount
    diagnostic["largest_client_unnamed_udp_bytes"] = max(udp.values(), default=0)
    catalog = classify(original.keys() | candidate.keys())

    def score(names, dns_bytes, index):
        matched = sum(size for name, size in names.items() if name and catalog[name][index])
        return ratios(total, dns_bytes, total - names[""], matched)

    return dict(diagnostic_only=True, start=start, end=end, up=up, down=down,
                complete=sample["complete"], event_seconds=sample["event_seconds"],
                missing=count(sample["missing"]), control=score(original, dns, 0),
                hosts_only=score(candidate, candidate_dns, 0),
                catalog_only=score(original, dns, 1), candidate=score(candidate, candidate_dns, 1),
                sensors=sorted(sources), sensor_candidates={k: len(v) for k, v in sources.items()},
                diagnostics=diagnostic)


def history(data, first, last):
    """Replay the retained interval ledger. It cannot supply lost 5-tuples."""
    require(0 < count(first) < count(last) <= first + DAY and len(data["history"]) <= 288)
    names = Counter()
    prev = seconds = events = missing = intervals = dns = total = udp = 0
    for slot in data["history"]:
        start, end = count(slot["start"]), count(slot["end"])
        require(prev <= start < end and end-start <= 330)
        prev = end
        if not first <= start < end <= last:
            continue
        singles = size = 0
        owners = set()
        for client in slot["clients"]:
            identity = client["ip"], client["owner"]
            require(identity not in owners)
            owners.add(identity)
            volume = count(client["up"]) + count(client["down"])
            named = 0
            for source, host, amount in client.get("names", []):
                require(source in ("dns_answer", "flow_host") and name_ok(host))
                names[host] += count(amount)
                named += amount
                if source == "dns_answer":
                    dns += amount
            require(named <= volume)
            singles += named
            size += volume
        require(sum(count(n) for n in slot["unnamed"].values()) + singles == size)
        total += size
        udp += slot["unnamed"].get("udp_other", 0)
        seconds += end-start
        intervals += 1
        events += count(slot["event_seconds"])
        require(slot["event_seconds"] <= end-start)
        missing += count(slot["missing_counters"])
    require(intervals > 0)
    families = classify(names)
    a, b = [sum(n for host, n in names.items() if families[host][i]) for i in range(2)]
    named = sum(names.values())
    return dict(diagnostic_only=True, comparison="catalog_only", intervals=intervals,
                observed_seconds=seconds, event_seconds=events, missing=missing,
                observed_pct=pct(seconds, last-first), udp_other_bytes=udp,
                control=ratios(total, dns, named, a), candidate=ratios(total, dns, named, b))


def day(records, first):
    """Reduce scheduled samples by byte weight, including uncovered slots."""
    count(first)
    modes = ("control", "hosts_only", "catalog_only", "candidate")
    totals = {mode: Counter() for mode in modes}
    previous = first
    last_slot = -1
    samples = seconds = events = missing = complete = 0
    diagnostics = Counter()
    peak_udp = 0
    sensors = None
    for r in records:
        start, end = count(r["start"]), count(r["end"])
        slot, delay = divmod(start - first, 300)
        require(previous <= start and last_slot < slot < 288 and delay <= 30)
        require(0 <= end - first - (slot+1)*300 <= 30)
        require(r["diagnostic_only"] is True and type(r["complete"]) is bool)
        require(count(r["event_seconds"]) <= end-start)
        if r["complete"]:
            # A complete handoff can miss at most 45 s at each end.
            require(r["event_seconds"] >= end-start-90)
            complete += 1
        if sensors is None:
            sensors = r["sensors"]
        require(sensors == r["sensors"] and sensors in ([], ["eve"], ["sing_box"], ["eve", "sing_box"]))
        for mode in modes:
            item = r[mode]
            require(item["flow_bytes"] == count(r["up"]) + count(r["down"]))
            keys = ("flow_bytes", "dns_bytes", "named_bytes", "app_bytes")
            validated = ratios(*(item[k] for k in keys))
            require(item == validated)
            totals[mode].update({k: item[k] for k in keys})
        # A peak can belong to a different device in each interval.
        # Summing the winners would create a fictitious daily client.
        for key, value in r["diagnostics"].items():
            require(count(value) <= r["control"]["flow_bytes"])
            if key == "largest_client_unnamed_udp_bytes":
                peak_udp = max(peak_udp, value)
            else:
                require(key in ("conflict_or_ambiguous_bytes", "unconfirmed_proxy_bytes",
                                "sing_box_added_bytes", "eve_added_bytes", "both_added_bytes",
                                "corroborated_bytes", "unnamed_tcp_bytes", "unnamed_udp_bytes",
                                "unnamed_udp_other_bytes", "unwitnessed_opening_bytes"))
                diagnostics[key] += value
        samples += 1
        seconds += end-start
        events += r["event_seconds"]
        missing += count(r["missing"])
        previous, last_slot = end, slot
    require(samples > 0)
    scores = {mode: ratios(*(values[k] for k in keys)) for mode, values in totals.items()}
    enough = (complete >= 286 and seconds*100 > DAY*99 and not missing
              and scores["control"]["flow_bytes"] >= 10*1024**2)
    return dict(diagnostic_only=True, intervals=samples, event_seconds=events, sensors=sensors,
                complete_event_intervals=complete, peak_client_unnamed_udp_bytes=peak_udp,
                diagnostics=diagnostics,
                missing=missing, measured_pct=pct(seconds, DAY), event_pct=pct(events, DAY),
                coverage_status=("pass" if scores["candidate"]["meets_ratios"] else "fail")
                if enough else "insufficient", **scores)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sing-box", metavar="JSONL")
    parser.add_argument("--eve", metavar="JSONL")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--history", nargs=2, type=int, metavar=("START", "END"))
    mode.add_argument("--day", type=int, metavar="FIRST_SLOT")
    args = parser.parse_args()
    raw = sys.stdin.buffer.read(MAX_BYTES + 1)
    require(len(raw) <= MAX_BYTES)
    if args.day is not None:
        require(not args.sing_box and not args.eve)
        result = day(map(json.loads, raw.splitlines()), args.day)
    elif args.history:
        require(not args.sing_box and not args.eve)
        result = history(json.loads(raw), *args.history)
    else:
        sample = json.loads(raw)
        sources = {}
        for key, filename, adapter in (("sing_box", args.sing_box, singbox_events),
                                       ("eve", args.eve, suricata_eve)):
            if filename:
                with open(filename, encoding="utf-8") as stream:
                    limit = singbox_events.MAX_BYTES if key == "sing_box" else suricata_eve.MAX_LINE
                    lines = iter(lambda: stream.readline(limit + 1), "")
                    sources[key] = list(adapter.read_hosts(lines))
        result = compare(sample, sources)
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, TypeError, AttributeError, OSError, RecursionError, subprocess.SubprocessError):
        sys.exit("Invalid or incomplete private comparison. Check sample bounds and source formats.")
