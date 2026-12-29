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
import uuid

ROOT = Path("/var/lib/ghostroute-network-catalog")
BASE = "https://github.com/sapics/ip-location-db/releases/download"
GOOGLE = "https://www.gstatic.com/ipranges/"
SOURCE = "origin-asn-ipv4.csv"
ZOOM_MEETINGS = "https://assets.zoom.us/docs/ipranges/ZoomMeetings.txt"
TEAMS_MEDIA = "https://endpoints.office.com/endpoints/worldwide?ServiceAreas=Skype&clientrequestid="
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


def media_ranges(values, *, allow_ipv6=False):
    if not isinstance(values, list) or not 1 <= len(values) <= 512:
        raise ValueError("invalid media range count")
    result = set()
    for value in values:
        if not isinstance(value, str) or "/" not in value:
            raise ValueError("invalid media prefix")
        net = ipaddress.ip_network(value)
        if allow_ipv6 and net.version == 6:
            continue
        if net.version != 4 or net.prefixlen < 12 or str(net) != value:
            raise ValueError("invalid media prefix")
        result.add(value)
    if not result:
        raise ValueError("empty media set")
    return sorted(result)


def build_media(now):
    zoom = fetch(ZOOM_MEETINGS, 32 * 1024).decode("ascii").splitlines()
    endpoints = json.loads(fetch(TEAMS_MEDIA + str(uuid.uuid4()), 1024 * 1024))
    if not isinstance(endpoints, list):
        raise ValueError("invalid endpoint set")
    media = [row for row in endpoints if row.get("id") == 11]
    if len(media) != 1 or media[0].get("category") != "Optimize" or media[0].get("serviceArea") != "Skype" or \
            media[0].get("required") is not True or media[0].get("udpPorts") not in ("3478,3479,3480,3481", "3478-3481"):
        raise ValueError("unexpected media endpoint policy")
    reviewed = int(now.timestamp() * 1000)
    return dict(reviewedAt=reviewed, expiresAt=reviewed + 7 * 86400_000,
                zoom=media_ranges([line.strip() for line in zoom if line.strip()]),
                teams=media_ranges(media[0]["ips"], allow_ipv6=True))


def publish(data, directory, name="networks.json"):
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
        os.replace(path, directory / name)
    finally:
        Path(path).unlink(missing_ok=True)


# Private pilot input only. Review both commit and file digests before updating.
# https://github.com/v2fly/domain-list-community (MIT, upstream license included).
PILOT_REV = "4cd51a28285acfbbc095d6e1d92dd625b9e365f0"
PILOT_SOURCE = {
    "youtube": "1d0e1190be89cee0ce910227e673ec9018244af13b91c255fa1d920579b47427",
    "zoom": "bf9535bd84985865b4f8a8768ff9b6ec916b28e364fa157cfe30ee1ee6bb06e1",
    "telegram": "a6b666786b168ceb6135b13352adb54dba133bb73fb063e9ebc571887deff131",
    "LICENSE": "b9d84a22870d3f21c91a4c6e410c9cc51d00902f5233ad0c84011479244bf7d2",
}


def pilot_catalog(now):
    sources = {}
    for key, digest in PILOT_SOURCE.items():
        name = "LICENSE" if key == "LICENSE" else "data/" + key
        raw = fetch(f"https://raw.githubusercontent.com/v2fly/domain-list-community/{PILOT_REV}/{name}", 262144)
        if hashlib.sha256(raw).hexdigest() != digest:
            raise ValueError("unreviewed source")
        sources[key] = raw.decode("utf-8")
    return dict(revision=PILOT_REV, fetchedAt=int(now.timestamp() * 1000),
                license=sources.pop("LICENSE"), sources=sources)


def refresh(now, directory):
    # A failed source never extends the lifetime of either last good index.
    failed = []
    for name, builder in (("networks.json", build), ("media.json", build_media)):
        try:
            publish(builder(now), directory, name)
        except Exception:
            failed.append(name)
    if failed:
        raise RuntimeError("catalog refresh failed for " + ", ".join(failed))


if __name__ == "__main__":
    import sys

    now = datetime.now(timezone.utc)
    if sys.argv[1:] == ["--pilot"]:
        publish(pilot_catalog(now), ROOT, "pilot-catalog.json")
    elif not sys.argv[1:]:
        refresh(now, ROOT)
    else:
        raise SystemExit(64)
