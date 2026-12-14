#!/usr/bin/env python3
"""Independent offline control from one short Suricata 8 EVE stream."""
import json
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime
from ipaddress import ip_address

MAX_LINE = 64 * 1024
MAX_INPUT = 8 * 1024 * 1024
MAX_RECORDS = 16384
MAX_ANSWERS = 128
HOST = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+"
                  r"[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?")


def _name(raw):
    name = raw.removesuffix(".").lower() if isinstance(raw, str) and raw.isascii() else ""
    if (len(name) <= 253 and HOST.fullmatch(name)
            and not name.endswith((".local", ".localhost", ".home.arpa"))):
        return name
    raise ValueError("invalid hostname")


def _stamp(raw):
    time = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    if time.tzinfo is None or time.timestamp() <= 0:
        raise ValueError("invalid EVE clock")
    return time.timestamp()


def _tuple(row):
    src, dst = row["src_ip"], row["dest_ip"]
    if not isinstance(src, str) or not isinstance(dst, str) or "%" in src + dst:
        raise ValueError("invalid address")
    src, dst = ip_address(src), ip_address(dst)
    if any(a.is_multicast or a.is_loopback or a.is_link_local or a.is_unspecified for a in (src, dst)):
        raise ValueError("unsupported address")
    sport, dport = row["src_port"], row["dest_port"]
    if (src.version != dst.version or src == dst or
            not all(type(p) is int and 0 < p <= 65535 for p in (sport, dport))):
        raise ValueError("invalid tuple")
    return str(src), str(dst), sport, dport, row["proto"].lower()


def _visible(hello):
    # A missing extension list cannot establish that the SNI was not ECH outer.
    if any(field in hello for field in ("ech", "encrypted_client_hello")):
        return False
    lists = []
    if "ja3" in hello:
        parts = hello["ja3"]["string"].split(",")
        if len(parts) != 5 or not re.fullmatch(r"[0-9]+(?:-[0-9]+)*", parts[2]):
            return False
        lists.append([int(code) for code in parts[2].split("-")])
    if "extensions" in hello:
        lists.append([ext["type"] for ext in hello["extensions"]])
    return bool(lists) and all(0 in codes and 0xfe0d not in codes and 0xffce not in codes
                               and len(set(codes)) == len(codes) <= 128
                               and all(type(c) is int and 0 <= c <= 65535 for c in codes)
                               for codes in lists)


def _answer(row, answers):
    # EVE v3 DNS replies run resolver -> client. Keep these out of host proof.
    dns = row["dns"]
    if (dns.get("version") != 3 or dns.get("type") != "answer" or dns.get("qr") is not True
            or dns.get("tc") or dns.get("rcode") != "NOERROR" or row["src_port"] != 53):
        return
    query, = dns["queries"]
    kind = query["rrtype"]
    if kind not in ("A", "AAAA"):
        return
    name = _name(query["rrname"])
    client, when = _tuple(row)[1], _stamp(row["timestamp"])
    records = dns["answers"]
    if (not isinstance(records, list) or not 1 <= len(records) <= 32
            or any(rr.get("rrtype") == "CNAME" for rr in records)):
        return
    for rr in records:
        if rr.get("rrtype") != kind or _name(rr["rrname"]) != name:
            continue
        address = ip_address(rr["rdata"])
        ttl = rr["ttl"]
        if (isinstance(rr["rdata"], str) and "%" not in rr["rdata"]
                and address.version == (4 if kind == "A" else 6)
                and type(ttl) is int and 0 <= ttl < 2 ** 31):
            history = answers[client, str(address)]
            # One entry beyond the limit invalidates the comparison for this pair.
            if len(history) <= MAX_ANSWERS:
                history.append((when, name, min(ttl, 600)))


def _agreement(answers, start, sni):
    # A later short or zero TTL must supersede an older positive reply.
    if len(answers) > MAX_ANSWERS:
        return "dns_overflow"
    latest = {}
    for when, name, ttl in answers:
        if when > start:
            continue
        previous = latest.get(name)
        if previous is None or when > previous[0] or (when == previous[0] and ttl < previous[1]):
            latest[name] = when, ttl
    active = {name for name, (when, ttl) in latest.items() if start < when + ttl}
    if not active:
        return "dns_unavailable"
    if len(active) != 1:
        return "dns_ambiguous"
    return "dns_match" if sni in active else "dns_disagree"


def _read(lines):
    flows, names, invalid = {}, {}, set()
    answers = defaultdict(list)
    size = 0
    stats = Counter()
    for i, line in enumerate(lines, 1):
        if i > MAX_RECORDS or len(line) > MAX_LINE:
            raise ValueError("EVE window exceeds limits")
        length = len(line.encode("utf-8")) if isinstance(line, str) else len(line)
        size += length
        if length > MAX_LINE or size > MAX_INPUT:
            raise ValueError("EVE window exceeds limits")
        # No partial output if a record could hide a conflict.
        record = json.loads(line)
        if not isinstance(record, dict):
            raise ValueError("invalid EVE event")
        kind = record.get("event_type")
        if kind not in ("dns", "flow", "tls", "quic"):
            continue
        key = record.get("flow_id")
        if type(key) is not int or not 0 < key < 2 ** 64:
            stats["missing_id"] += 1
            continue
        try:
            if kind == "dns":
                _answer(record, answers)
                continue
            if kind == "flow":
                if record.get("proto") not in ("UDP", "TCP"):
                    invalid.add(key)
                    continue
                flow = record["flow"]
                span = _tuple(record), _stamp(flow["start"]), _stamp(flow["end"])
                if span[1] > span[2] or span != flows.setdefault(key, span):
                    invalid.add(key)
                continue
            hello = record[kind]
            if "sni" not in hello:
                continue
            pair = _tuple(record)
            if pair[3] == 53 or pair[4] != ("tcp" if kind == "tls" else "udp") or not _visible(hello):
                invalid.add(key)
                continue
            entry = pair, _stamp(record["timestamp"]), _name(hello["sni"])
            if entry != names.setdefault(key, entry):
                invalid.add(key)
        except (ValueError, TypeError, KeyError, AttributeError, OverflowError, OSError):
            if kind != "dns":
                invalid.add(key)
            stats["invalid_records"] += 1
    hosts = []
    for key, (pair, start, end) in flows.items():
        if key in invalid or key not in names:
            continue
        source, when, sni = names[key]
        if source != pair or not start <= when <= min(start + 3, end):
            continue
        client, address, sport, dport, proto = pair
        hosts.append(dict(client=client, address=address, sport=sport, dport=dport,
                          transport=proto, start=start, name=sni, id=str(key)))
        stats[_agreement(answers.get((client, address), ()), start, sni)] += 1
        stats["tls" if proto == "tcp" else "quic"] += 1
    stats.update(flows=len(flows), candidates=len(hosts), rejected_ids=len(invalid))
    return hosts, dict(stats)


def read_hosts(lines):
    """Yield private SNI candidates. A caller must still check lease and flow identity."""
    hosts, stats = _read(lines)
    if not stats["flows"]:
        raise ValueError("Missing EVE flow records")
    yield from hosts


if __name__ == "__main__":
    try:
        _, summary = _read(iter(lambda: sys.stdin.buffer.readline(MAX_LINE + 1), b""))
    except (OSError, ValueError, RecursionError):
        sys.exit("Invalid or oversized EVE window")
    print(json.dumps(summary, sort_keys=True))
