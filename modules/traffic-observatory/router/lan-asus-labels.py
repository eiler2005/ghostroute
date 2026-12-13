#!/opt/bin/python3
"""Read optional ASUS application hints in memory. No traffic accounting."""
from ipaddress import IPv4Address
import re

_CATALOG = "/tmp/bwdpi/bwdpi.app.db"
_DUMP = "/proc/bw_cte_dump"
_FLOW = re.compile(
    r"ipv4\s+(tcp|udp)\s+src=([0-9.]+)\s+dst=([0-9.]+)\s+sport=([0-9]{1,5})\s+"
    r"dport=([0-9]{1,5})\s+index=(\S*)\s+mark=(\S*)")


def _lines(path, limit):
    with open(path, encoding="utf-8", errors="replace") as source:
        for i, line in enumerate(iter(lambda: source.readline(1025), "")):
            if i >= limit or len(line) > 1024:
                # A missing suffix could contain a duplicate or conflict.
                raise ValueError("incomplete label source")
            yield line.strip()


def load_catalog():
    catalog, conflicts = {}, set()
    try:
        for line in _lines(_CATALOG, 32768):
            fields = [part.strip() for part in line.split(",", 3)]
            if len(fields) != 4 or not all(re.fullmatch(r"[0-9]{1,10}", part) for part in fields[:3]):
                continue
            pair = int(fields[0]), int(fields[1])
            name = fields[3]
            if (pair == (0, 0) or pair[0] > 63 or pair[1] > 65535 or not 0 < len(name) <= 128
                    or not name.isprintable() or "\ufffd" in name):
                continue
            if pair in catalog and catalog[pair] != name:
                conflicts.add(pair)
                del catalog[pair]
            if pair not in conflicts:
                catalog[pair] = name
    except (OSError, ValueError):
        return {}
    return catalog


def labels(catalog):
    if not catalog:
        return {}
    result, seen = {}, set()
    try:
        for line in _lines(_DUMP, 6000):
            match = _FLOW.fullmatch(line)
            if not match:
                continue
            proto, client, remote, sport, dport, index, mark = match.groups()
            if not 0 < int(sport) <= 65535 or not 0 < int(dport) <= 65535:
                continue
            try:
                IPv4Address(client)
                IPv4Address(remote)
            except ValueError:
                continue
            key = client, remote, str(int(dport)), proto, str(int(sport))
            if key in seen:
                result.pop(key, None)
                continue
            seen.add(key)
            if not re.fullmatch(r"[0-9]{1,10}", index) or not re.fullmatch(r"[0-9a-fA-F]{1,8}", mark):
                continue
            value = int(mark, 16)
            pair = (value >> 16) & 63, value & 65535
            if pair != (0, 0) and pair in catalog:
                result[key] = int(index), pair, catalog[pair]
    except (OSError, ValueError):
        return {}
    return result


# Exact labels only. The caller isolates a protocol component, if applicable.
_SERVICES = {name.lower(): name for name in (
    "YouTube", "WhatsApp", "Netflix", "Telegram", "Discord", "Zoom",
    "Microsoft Teams", "Google Meet", "Webex", "Spotify", "Twitch", "TikTok",
)}
_GENERIC = {"ssl", "tls", "ssl/tls", "http", "https", "http/2", "http/3", "quic", "tcp", "udp", "general",
            "unknown", "generic", "unassigned", "unclassified", "unidentified", "miscellaneous", "misc"}
_PROTOCOLS = {"bittorrent", "dtls", "rtp", "rtcp", "srtp", "rtsp", "rtmp", "sip", "turn",
              "webrtc", "dns", "ntp", "ftp", "smtp", "imap", "pop3", "ssh"}


def classify(name):
    label = name.strip().lower() if isinstance(name, str) and name.isascii() else ""
    if label in _SERVICES:
        return "service", _SERVICES[label]
    if label == "stun":
        return "stun", ""
    if label in _PROTOCOLS:
        return "protocol", ""
    if label in _GENERIC:
        return "generic", ""
    return "other", ""
