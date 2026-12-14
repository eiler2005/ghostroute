#!/usr/bin/env python3
"""Aggregate one private pilot stream. No per-flow values leave this process."""
from collections import Counter
import json
from pathlib import Path
import re
import runpy
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
LABELS = runpy.run_path(str(ROOT / "router/lan-asus-labels.py"))
PROTOCOLS = {**LABELS["_PROTOCOL_NAMES"], **{p.lower(): p for p in (
    "STUN.RTP", "STUN.RTCP", "STUN.DTLS", "WIREGUARD", "OPENVPN")}}
MAX_INPUT = 6 * 1024**2
REASONS = set("""
    ok complete storage stop stopped skipped unavailable load memory packet_memory resources
    swap invalid filter deadline timeout loss truncated incomplete limit wan_unavailable
    wan_changed ambiguous idle clock reader dns ndpi_extended_unavailable error unknown
""".split())
CATALOG = """
import {readFileSync} from "node:fs";
import {pilotFamily} from "./pilot-catalog.mjs";
console.log(JSON.stringify(JSON.parse(readFileSync(0, "utf8")).map(pilotFamily)));
"""


def _require(valid):
    if not valid:
        raise ValueError("invalid pilot stream")


def _count(n):
    _require(type(n) is int and 0 <= n < 2**53)
    return n


def _pct(n, d):
    return round(100 * n / d, 2) if d else None


def _reason(text):
    return text if text in REASONS else "other"


def _families(names):
    names = sorted({n for n in names if n})
    if not names:
        return {}
    result = subprocess.run(["node", "--input-type=module", "-e", CATALOG],
                            cwd=ROOT.parent / "traffic-intelligence/lib", input=json.dumps(names),
                            text=True, capture_output=True, timeout=15, check=True)
    return dict(zip(names, json.loads(result.stdout), strict=True))


def _selected(rows):
    paths, protocols, apps, direct, hints = (Counter() for _ in range(5))
    total = unassessed = dns = named = conflicts = stun = firmware = ndpi = uncatalogued = 0
    catalog = _families(n for _, n in rows)
    for target, name in rows:
        size = target["bytes"]
        total += size
        if target.get("firmware") is True:
            firmware += size
        if target.get("ndpi_label") is True:
            ndpi += size
        paths[target["path"]] += size
        protocols[PROTOCOLS.get(target.get("protocol", "").lower(), "unknown")] += size
        if target["pairs"] >= 2:
            stun += size
        if name is None:
            unassessed += size
        elif name:
            named += size
            if target["source"] == "dns_answer":
                dns += size
        family = catalog.get(name)
        via = target["via"]
        app = LABELS["classify"](target.get("app"))[1] if via in ("both", "asus", "ndpi") else ""
        if app == "Instagram":
            app = "Instagram / Meta"
        if via == "conflict" or (family and app and app != family):
            conflicts += size
        elif family:
            apps[family] += size
        elif app and name and via in ("both", "ndpi"):
            uncatalogued += size
        elif app and not name:
            (hints if via == "asus" else direct)[app] += size
    matched, app_only = sum(apps.values()), sum(direct.values())
    # No projected percentage when the name source failed for any selected bytes.
    return dict(flows=len(rows), bytes=total, path_bytes=paths, protocol_bytes=protocols,
                firmware_label_bytes=firmware, ndpi_label_bytes=ndpi,
                named_uncatalogued_dpi_bytes=uncatalogued,
                stun_pair_bytes=stun, conflict_bytes=conflicts, unassessed_bytes=unassessed,
                dns_bytes=dns, named_bytes=named, app_bytes=matched, app_only_bytes=app_only,
                apps=apps, app_only=direct, asus_hints=hints, asus_hint_bytes=sum(hints.values()),
                app_of_named_pct=_pct(matched, named),
                dns_pct=None if unassessed else _pct(dns, total),
                named_pct=None if unassessed else _pct(named, total),
                app_of_all_pct=None if unassessed else _pct(matched + app_only, total),
                app_lower_bound_pct=_pct(matched + app_only, total),
                named_lower_bound_pct=_pct(named, total))


def summarize(lines, worker=None):
    size = previous = seconds = stable = udp = low = high = samples = missing = picked = 0
    wan_samples = tx = rx = eligible = eligible_samples = 0
    rows, skipped = [], Counter()
    sensors = {k: Counter() for k in ("stun", "wan", "ndpi")}
    first = last = latest = reason = span = None
    status = "warmup"
    for line in lines:
        size += len(line.encode() if isinstance(line, str) else line)
        _require(size <= MAX_INPUT and status in ("warmup", "running"))
        row = json.loads(line)
        event = row["event"]
        if event in ("finished", "stopped"):
            status, reason = event, _reason(row["reason"])
            if event == "finished" and row.get("wan_span") is not None:
                up, down = row["wan_span"]
                start, end = _count(row["start"]), _count(row["end"])
                _require(samples and start <= first < last <= end)
                span = dict(start=start, end=end, tx_bytes=_count(up), rx_bytes=_count(down))
            continue
        i = _count(row["i"])
        _require(previous <= i < 288 and event in ("sample", "skipped"))
        missing += i - previous
        status, previous = "running", i + 1
        latest = dict(i=i, event=event)
        if event == "skipped":
            latest["reason"] = _reason(row["reason"])
            skipped[latest["reason"]] += 1
            continue
        start, end = _count(row["start"]), _count(row["end"])
        _require(0 < start < end <= start + 90 and (last is None or start >= last))
        first, last = first or start, end
        seconds += end - start
        samples += 1
        _require(_count(row["udp_bytes"]) <= _count(row["stable_bytes"]))
        _require(_count(row["paired_min"]) <= _count(row["paired_max"]))
        stable += row["stable_bytes"]
        udp += row["udp_bytes"]
        low += row["paired_min"]
        high += row["paired_max"]
        if row["wan"] is not None:
            up, down = row["wan"]
            tx += _count(up)
            rx += _count(down)
            wan_samples += 1
        health = {k: _reason(row["sensors"].get(k, "unknown")) for k in sensors}
        for k, value in health.items():
            sensors[k][value] += 1
        _require(type(row["anchors"]) is bool)
        latest.update(anchors=row["anchors"], sensors=health, end=end)
        targets = row["targets"]
        _require(isinstance(targets, list) and len(targets) <= _count(row["selected"]) <= 3)
        target_bytes = sum(_count(t["bytes"]) for t in targets)
        _require(target_bytes <= row["udp_bytes"])
        if "eligible_bytes" in row:
            _require(target_bytes <= _count(row["eligible_bytes"]) <= row["udp_bytes"])
            eligible_samples += 1
            eligible += row["eligible_bytes"]
        picked += row["selected"]
        for t in targets:
            name = t["name"] if row["anchors"] else None
            _require(not row["anchors"] or isinstance(name, str))
            if name:
                _require(t["source"] in ("dns_answer", "flow_host") and len(name) <= 253 and
                         re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]", name))
            path = t["path"] if health["wan"] == "ok" else "unknown"
            _require(path in ("wan_both", "wan_one", "unknown"))
            pairs = _count(t["pairs"]) if health["stun"] == "ok" else 0
            via = t["via"]
            if health["ndpi"] != "ok" and via in ("ndpi", "both"):
                via = "asus" if via == "both" else "none"
            seen = health["ndpi"] == "ok" and t.get("ndpi_label") is True
            rows.append((dict(t, path=path, pairs=pairs, via=via, ndpi_label=seen), name))
    if worker == "ended" and status in ("running", "warmup"):
        status, reason = "stopped", "interrupted"
    selection = _selected(rows)
    if not samples or eligible_samples != samples:
        eligible = None
    return dict(diagnostic_only=True, status=status, reason=reason, latest=latest,
                first=first, last=last, observed_seconds=seconds, samples=samples,
                skipped=skipped, missing_slots=missing, sensors=sensors, picked=picked,
                stable_bytes=stable, udp_bytes=udp, paired_min=low, paired_max=high,
                fc_agreement_pct=_pct(low, high), selected=selection, wan_span=span,
                eligible_udp_bytes=eligible, selected_of_eligible_pct=_pct(selection["bytes"], eligible),
                wan=dict(samples=wan_samples, tx_bytes=tx if wan_samples else None,
                         rx_bytes=rx if wan_samples else None))


if __name__ == "__main__":
    try:
        result = summarize(iter(lambda: sys.stdin.buffer.readline(MAX_INPUT + 1), b""), *sys.argv[1:])
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError, OSError, subprocess.SubprocessError):
        sys.exit("Invalid or unavailable UDP pilot summary")
    print(json.dumps(result, sort_keys=True))
