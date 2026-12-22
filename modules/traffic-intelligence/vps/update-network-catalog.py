#!/usr/bin/env python3
"""Build a public IPv4 ownership index. Runs outside the networkless worker."""
import csv
from datetime import datetime, timezone, timedelta
import hashlib
import io
import ipaddress
import json
import os
from pathlib import Path
import re
import tempfile
import urllib.request

ROOT = Path("/var/lib/ghostroute-network-catalog")
BASE = "https://github.com/sapics/ip-location-db/releases/download"
GOOGLE = "https://www.gstatic.com/ipranges/"
SOURCE = "origin-asn-ipv4.csv"
OWNERS = {
    "google llc": "google",
    "apple inc": "apple",
    "apple inc.": "apple",
    "meta platforms, inc.": "meta",
    "facebook, inc.": "meta",
    "microsoft corporation": "microsoft",
    "cloudflare, inc.": "cloudflare",
    "amazon technologies inc.": "amazon",
    "amazon.com, inc.": "amazon",
    "amazon data services ireland limited": "amazon",
}


def fetch(url, limit):
    with urllib.request.urlopen(url, timeout=30) as response:
        if not response.url.startswith("https://"):
            raise ValueError("unexpected transfer")
        payload = response.read(limit + 1)
        if not 0 < len(payload) <= limit:
            raise ValueError("source size")
        return payload


def merge(rows):
    result = []
    for low, high, *tag in sorted(rows):
        if result and result[-1][1] + 1 >= low and result[-1][2:] == tag:
            result[-1][1] = max(result[-1][1], high)
        elif result and result[-1][1] >= low:
            raise ValueError("conflicting ownership")
        else:
            result.append([low, high, *tag])
    if not 0 < len(result) <= 64_000:
        raise ValueError("range count")
    return result


def prefixes(doc, now):
    stamp = datetime.fromisoformat(doc["creationTime"].replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=timezone.utc)
    if not -timedelta(days=1) < now - stamp < timedelta(days=7):
        raise ValueError("prefix date")
    nets = (ipaddress.IPv4Network(item["ipv4Prefix"]) for item in doc["prefixes"] if "ipv4Prefix" in item)
    return merge((int(net.network_address), int(net.broadcast_address)) for net in nets)


def origin_rows(source, expected):
    if not re.fullmatch(r"[a-fA-F0-9]{64}", expected) or hashlib.sha256(source).hexdigest() != expected.lower():
        raise ValueError("bad origin checksum")
    rows = []
    stream = io.TextIOWrapper(io.BytesIO(source), encoding="utf-8", newline="")
    for fields in csv.reader(stream, strict=True):
        if len(fields) != 4:
            raise ValueError("invalid origin row")
        start, end, asn, name = fields
        owner = OWNERS.get(name.strip().casefold())
        if not owner:
            continue
        low, high = int(ipaddress.IPv4Address(start)), int(ipaddress.IPv4Address(end))
        if high < low or not asn.isdecimal() or not 1 <= int(asn) <= 4294967295:
            raise ValueError("invalid selected origin")
        rows.append((low, high, owner))
    if {r[2] for r in rows} != set(OWNERS.values()):
        raise ValueError("incomplete origin set")
    return merge(rows)


def build(now):
    digest = fetch(f"{BASE}/checksum/{SOURCE}.sha256", 1024).decode("ascii").split()[0]
    origins = origin_rows(fetch(f"{BASE}/latest/{SOURCE}", 64 * 1024 * 1024), digest)
    goog, cloud = [json.loads(fetch(GOOGLE + name + ".json", 2 * 1024 * 1024)) for name in ("goog", "cloud")]
    if goog["creationTime"] != cloud["creationTime"]:
        raise ValueError("inconsistent prefix versions")
    return dict(version=1, generatedAt=now.isoformat(timespec="seconds").replace("+00:00", "Z"),
                originChecksum=digest, prefixTime=goog["creationTime"], origins=origins,
                google=prefixes(goog, now), cloud=prefixes(cloud, now))


def publish(data, directory):
    payload = json.dumps(data, separators=(",", ":"), allow_nan=False).encode("ascii")
    if len(payload) > 4 * 1024 * 1024:
        raise ValueError("catalog size")
    fd, path = tempfile.mkstemp(dir=directory, prefix=".ranges-")
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fchmod(fd, 0o644)
            os.fsync(fd)
        os.replace(path, directory / "networks.json")
    finally:
        Path(path).unlink(missing_ok=True)


if __name__ == "__main__":
    publish(build(datetime.now(timezone.utc)), ROOT)
