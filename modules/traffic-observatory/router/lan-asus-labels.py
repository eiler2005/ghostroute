#!/opt/bin/python3
"""Read optional ASUS application hints in memory. No traffic accounting."""
from functools import lru_cache
from ipaddress import IPv4Address
import os
import re

_CATALOG = "/tmp/bwdpi/bwdpi.app.db"
_CATEGORIES = "/tmp/bwdpi/bwdpi.cat.db"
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


def catalog_stamp():
    """Avoid parsing an unchanged application table twice in one probe."""
    try:
        info = os.stat(_CATALOG)
        return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns
    except OSError:
        return None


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


@lru_cache(maxsize=1)
def load_categories():
    """Read only display-safe firmware category names, once per lab process."""
    catalog, conflicts = {}, set()
    try:
        for line in _lines(_CATEGORIES, 256):
            number, _, name = line.partition(",")
            name = name.strip()
            if (not re.fullmatch(r"[0-9]{1,2}", number) or int(number) > 63 or
                    not re.fullmatch(r"[A-Za-z][A-Za-z0-9 &/()'+-]{0,62}", name)):
                continue
            category = int(number)
            if category in catalog and catalog[category] != name:
                conflicts.add(category)
                del catalog[category]
            if category not in conflicts:
                catalog[category] = name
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
    "TeamSpeak", "Signal", "Viber", "Snapchat", "WeChat", "Instagram", "Slack",
    "Steam", "PlayStation", "Xbox", "Riot Games", "Disney+",
)}
_SERVICES.update({
    "youtube kids": "YouTube", "whatsappcall": "WhatsApp", "whatsappfiles": "WhatsApp",
    "telegramvoip": "Telegram", "signalvoip": "Signal", "snapchatcall": "Snapchat",
    "googlemeet": "Google Meet", "teams": "Microsoft Teams",
    "riotgames": "Riot Games", "disneyplus": "Disney+", "disney plus": "Disney+",
})
_GENERIC = {"ssl", "tls", "ssl/tls", "http", "https", "http/2", "http/3", "quic", "tcp", "udp", "general",
            "unknown", "generic", "unassigned", "unclassified", "unidentified", "miscellaneous", "misc"}
_PROTOCOLS = {"bittorrent", "dtls", "rtp", "rtcp", "srtp", "rtsp", "rtmp", "sip", "turn",
              "webrtc", "dns", "ntp", "ftp", "smtp", "imap", "pop3", "ssh"}
_PROTOCOL_NAMES = {name: name.upper() for name in _PROTOCOLS | {
    "stun", "ssl", "ssl/tls", "tls", "http", "https", "http/2", "http/3", "quic"}}
_PROTOCOL_NAMES.update(bittorrent="BitTorrent", webrtc="WebRTC")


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


def _stable_label(previous, current):
    if not isinstance(previous, tuple) or len(previous) != 3 or previous != current:
        return None, None, ""
    index, pair, name = previous
    if (type(index) is not int or index < 0 or not isinstance(pair, tuple) or len(pair) != 2 or
            any(type(n) is not int for n in pair) or not 0 <= pair[0] <= 63 or
            not 0 <= pair[1] <= 65535 or pair == (0, 0) or not isinstance(name, str)):
        return None, None, ""
    return pair[0], pair[1], name


def _ndpi_parts(name, transport):
    # This lab samples UDP only. A DNS subprotocol describes a query, not
    # application traffic. Never match an arbitrary dotted suffix.
    if transport != "udp" or not isinstance(name, str) or not name.isascii():
        return "", ""
    master, dot, sub = name.strip().lower().partition(".")
    if dot and (master not in {"stun", "dtls", "rtp", "rtcp", "srtp", "quic"} or "." in sub):
        return "", ""
    return _PROTOCOL_NAMES.get(master, ""), _SERVICES.get(sub if dot else master, "")


def classify_flow(previous, current, ndpi, transport):
    """Describe one independently verified flow. Confidence concerns the app."""
    category_id, app_id, name = _stable_label(previous, current)
    asus_app = classify(name)[1]
    asus_protocol = _PROTOCOL_NAMES.get(name.strip().lower(), "")
    protocol, ndpi_app = _ndpi_parts(ndpi, transport)
    conflict = bool(asus_app and ndpi_app and asus_app != ndpi_app)
    app = "" if conflict else asus_app or ndpi_app
    # Source refers to the application when available, otherwise to metadata.
    a, b = bool(asus_app), bool(ndpi_app)
    if not (a or b):
        a, b = category_id is not None, bool(protocol)
    return {
        "category_id": category_id, "app_id": app_id,
        "category": load_categories().get(category_id, "") if category_id is not None else "",
        "protocol": protocol or asus_protocol, "app_family": app,
        "source": "both" if a and b else "asus" if a else "ndpi" if b else "none",
        "confidence": "unknown" if not app else "high" if a and b else "medium",
        "conflict": conflict,
    }
