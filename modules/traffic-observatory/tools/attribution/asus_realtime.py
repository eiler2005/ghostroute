#!/usr/bin/env python3
"""Compare offline per-device Merlin Bandwidth Monitor counters. No flow labels."""
import argparse
import json
from pathlib import Path
import re
import runpy
import sys

classify = runpy.run_path(str(Path(__file__).resolve().parents[2] /
                              "router/lan-asus-labels.py"))["classify"]
MAX_LINE = 1024 * 1024


def _uint(value):
    if isinstance(value, str) and re.fullmatch(r"[0-9]{1,20}", value):
        value = int(value)
    if type(value) is not int or not 0 <= value < 2**64:
        raise ValueError("invalid unsigned integer")
    return value


def _token(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", value):
        raise ValueError("missing or invalid alias")
    return value


def _snapshot(record):
    if not isinstance(record, dict) or type(record.get("complete")) is not bool:
        raise ValueError("missing completion flag")
    stamp = _uint(record.get("at"))
    epoch = _token(record.get("epoch"))
    if not record["complete"]:
        return stamp, epoch, None
    clients = record.get("clients")
    if not isinstance(clients, list) or len(clients) > 256:
        raise ValueError("invalid clients")
    result = {}
    for row in clients:
        if not isinstance(row, dict) or not isinstance(row.get("apps"), list):
            raise ValueError("missing app counters")
        key, owner = _token(row.get("client")), _token(row.get("owner"))
        if key in result:
            raise ValueError("ambiguous device")
        counters = {}
        for app in row["apps"]:
            if not isinstance(app, list) or len(app) != 5:
                raise ValueError("expected per-device app row")
            name, tx, rx, first, second = app
            pair = _uint(first), _uint(second)
            if (pair in counters or not isinstance(name, str) or not name.strip()
                    or not name.isprintable() or len(name) > 128):
                raise ValueError("invalid or duplicate app identity")
            counters[pair] = name, _uint(tx), _uint(rx)
        reference = row.get("reference")
        if reference is not None:
            if not isinstance(reference, list) or len(reference) != 3:
                raise ValueError("expected interval start and two directional deltas")
            reference = tuple(map(_uint, reference))
        result[key] = owner, counters, reference
    return stamp, epoch, result


def summarize(records, interval=300):
    """Keep only two adjacent samples. Missing counters cannot establish a zero."""
    if type(interval) is not int or interval <= 0:
        raise ValueError("invalid interval")
    kinds = dict(service=0, stun=0, generic=0, protocol=0, other=0)
    comparison = dict(client_intervals=0, asus_bytes=0, reference_bytes=0, absolute_error_bytes=0)
    previous = None
    uploaded = downloaded = observed = skipped = partial = 0
    for record in records:
        current = _snapshot(record)
        if previous is None:
            previous = current
            continue
        start, epoch, old = previous
        stamp, generation, new = current
        previous = current
        if stamp <= start:
            raise ValueError("repeated or out-of-order time")
        if stamp - start != interval or generation != epoch or not old or not new:
            skipped += 1
            continue
        found = False
        complete = old.keys() == new.keys()
        for key in old.keys() & new.keys():
            owner, before, _ = old[key]
            new_owner, after, reference = new[key]
            if owner != new_owner or not before or not after:
                complete = False
                continue
            paired = before.keys() == after.keys()
            sent = received = 0
            for pair in before.keys() & after.keys():
                label, tx0, rx0 = before[pair]
                name, tx1, rx1 = after[pair]
                if label != name or tx1 < tx0 or rx1 < rx0:
                    paired = False
                    continue
                found = True
                sent += tx1 - tx0
                received += rx1 - rx0
                kind = classify(name)[0] if pair != (0, 0) else "generic"
                kinds[kind] += tx1 - tx0 + rx1 - rx0
            uploaded += sent
            downloaded += received
            complete &= paired
            if paired and reference and reference[0] == start:
                _, tx, rx = reference
                comparison["client_intervals"] += 1
                comparison["asus_bytes"] += sent + received
                comparison["reference_bytes"] += tx + rx
                comparison["absolute_error_bytes"] += abs(tx - sent) + abs(rx - received)
        if found:
            observed += 1
            partial += int(not complete)
        else:
            skipped += 1
    return {
        "diagnostic_only": True,
        "status": "unavailable" if not observed else "partial" if skipped or partial else "observed",
        "observed_intervals": observed, "partial_intervals": partial, "skipped_pairs": skipped,
        "tx_bytes": uploaded if observed else None, "rx_bytes": downloaded if observed else None,
        "total_bytes": uploaded + downloaded if observed else None,
        "by_kind_bytes": kinds if observed else None, "comparison": comparison,
    }


def _unique(items):
    obj = dict(items)
    if len(obj) != len(items):
        raise ValueError("duplicate key")
    return obj


def _read(stream):
    while True:
        line = stream.readline(MAX_LINE + 1)
        if not line:
            return
        if len(line) > MAX_LINE:
            raise ValueError("oversized snapshot")
        yield json.loads(line.decode("utf-8"), object_pairs_hook=_unique)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--interval", type=int, default=300, help="exact spacing in seconds")
    try:
        print(json.dumps(summarize(_read(sys.stdin.buffer), parser.parse_args().interval)))
    except (ValueError, RecursionError, OSError):
        print("Invalid ASUS snapshot stream or interval.", file=sys.stderr)
        sys.exit(2)
