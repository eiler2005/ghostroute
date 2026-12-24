"""Read a private sing-box snapshot for TCP names or an isolated UDP diagnostic.

The owner-only JSON config supplies host, port and an absolute token_file path.
Call fetch with current lease keys and the sampling wall clock in Unix seconds.
The returned stamp is the sing-box tracker start, after inbound processing.
"""

import http.client
import io
import ipaddress
import json
import math
import os
import re
import socket
import stat
import time
from datetime import datetime


HEADER_LIMIT = 8192
BODY_LIMIT = 512 * 1024
RECORD_LIMIT = 1024
TIME_LIMIT = 0.75
REDIRECT = "redirect/redirect-in"
TPROXY = "tproxy/channel-a-selected-lan-full-vps-in"
LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", re.ASCII)
START = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}"
    r"(?:\.[0-9]{1,9})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])"
)


def read_private(path, limit):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
        info = os.fstat(file.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
                or info.st_mode & 0o077 or info.st_size > limit):
            raise ValueError
        data = file.read(limit + 1)
        if len(data) > limit:
            raise ValueError
        return data


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError
        result[key] = value
    return result


def load_config(path):
    config = json.loads(read_private(path, 4096), object_pairs_hook=unique_object)
    if not isinstance(config, dict) or set(config) != {"host", "port", "token_file"}:
        raise ValueError
    host, port, token_file = (config[key] for key in ("host", "port", "token_file"))
    if (not isinstance(host, str) or "%" in host or type(port) is not int
            or not 1 <= port <= 65535 or not isinstance(token_file, str)
            or not os.path.isabs(token_file)):
        raise ValueError
    address = ipaddress.ip_address(host)
    if not address.is_loopback:
        raise ValueError
    bearer = read_private(token_file, 513).removesuffix(b"\n")
    if not re.fullmatch(rb"[A-Za-z0-9._~+/-]{1,512}={0,2}", bearer) or len(bearer) > 512:
        raise ValueError
    return address, port, bearer


class BufferedSocket:
    def __init__(self, data):
        self.data = data

    def makefile(self, mode):
        return io.BytesIO(self.data)


def request_snapshot(address, port, bearer):
    """Use a numeric socket and an absolute deadline, even during slow trickles."""
    deadline = time.monotonic() + TIME_LIMIT
    family = socket.AF_INET if address.version == 4 else socket.AF_INET6
    host = str(address) if address.version == 4 else f"[{address}]"
    request = (
        f"GET /connections HTTP/1.1\r\nHost: {host}:{port}\r\n"
        "Connection: close\r\nAccept: application/json\r\nAuthorization: Bearer "
    ).encode("ascii") + bearer + b"\r\n\r\n"
    wire = bytearray()
    header_end = -1
    wire_limit = HEADER_LIMIT + BODY_LIMIT
    with socket.socket(family, socket.SOCK_STREAM) as conn:
        conn.settimeout(deadline - time.monotonic())
        conn.connect((str(address), port))
        conn.settimeout(deadline - time.monotonic())
        conn.sendall(request)
        while True:
            conn.settimeout(deadline - time.monotonic())
            block = conn.recv(min(8192, wire_limit + 1 - len(wire)))
            if not block:
                break
            wire.extend(block)
            if len(wire) > wire_limit:
                raise ValueError
            if header_end < 0:
                header_end = wire.find(b"\r\n\r\n")
                if (header_end < 0 and len(wire) >= HEADER_LIMIT
                        or header_end + 4 > HEADER_LIMIT):
                    raise ValueError
    if header_end < 0 or not re.match(rb"HTTP/1\.[01] 200(?: |\r\n)", wire):
        raise ValueError
    with http.client.HTTPResponse(BufferedSocket(wire)) as response:
        response.begin()
        lengths = response.headers.get_all("Content-Length", [])
        encodings = response.headers.get_all("Transfer-Encoding", [])
        if (response.status != 200 or response.headers.defects
                or response.headers.get("Content-Encoding", "identity") != "identity"
                or encodings not in ([], ["chunked"]) or len(lengths) > 1
                or (lengths and encodings)):
            raise ValueError
        if lengths and (not re.fullmatch(r"[0-9]{1,6}", lengths[0])
                        or int(lengths[0]) != len(wire) - header_end - 4):
            raise ValueError
        body = response.read(BODY_LIMIT + 1)
    if len(body) > BODY_LIMIT:
        raise ValueError
    return json.loads(body, object_pairs_hook=unique_object)


def parse_port(value):
    if isinstance(value, str) and re.fullmatch(r"[1-9][0-9]{0,4}", value):
        value = int(value)
    return value if type(value) is int and 1 <= value <= 65535 else None


def exact_flow(metadata, leases, *, network="tcp"):
    if (network not in ("tcp", "udp") or not isinstance(metadata, dict) or metadata.get("network") != network
            or metadata.get("type") not in (REDIRECT, TPROXY)):
        return None
    client, remote = metadata.get("sourceIP"), metadata.get("destinationIP")
    if not isinstance(client, str) or not isinstance(remote, str) or client not in leases:
        return None
    try:
        source, destination = ipaddress.IPv4Address(client), ipaddress.IPv4Address(remote)
    except ValueError:
        return None
    dport, sport = (parse_port(metadata.get(key)) for key in ("destinationPort", "sourcePort"))
    if (not sport or not dport or not destination.is_global or destination.is_multicast
            or destination.is_reserved or source.is_unspecified or source.is_multicast
            or source.is_loopback or (metadata["type"] == TPROXY and dport == 53)):
        return None
    if network == "udp" and (metadata["type"] != TPROXY or dport != 443):
        return None
    return client, remote, dport, network, sport


def tracker_start(value, now):
    if not isinstance(value, str) or not START.fullmatch(value):
        return None
    if value.endswith("Z"):
        value = value[:-1] + "+00:00"
    try:
        stamp = int(datetime.fromisoformat(value).timestamp())
    except (ValueError, OverflowError, OSError):
        return None
    return stamp if 0 < stamp <= now else None


def host_name(value):
    if not isinstance(value, str) or not value.isascii():
        return None
    name = value.lower().removesuffix(".")
    labels = name.split(".")
    if (len(name) <= 253 and len(labels) >= 2 and not labels[-1].isdigit()
            and all(LABEL.fullmatch(label) for label in labels)):
        return name
    return None


def valid_udp_context(leases, now):
    return (isinstance(leases, dict) and bool(leases)
            and type(now) in (int, float) and 0 < now < math.inf)


def selected_udp_summary(payload, leases, now):
    """Count selected UDP tuples once. Missing evidence is distinct from an idle snapshot."""
    records = payload.get("connections") if isinstance(payload, dict) else None
    if (not isinstance(records, list) or len(records) > RECORD_LIMIT
            or not valid_udp_context(leases, now)):
        return None
    seen = {}
    for record in records:
        if not isinstance(record, dict) or not isinstance(record.get("metadata"), dict):
            return None
        meta = record["metadata"]
        flow = exact_flow(meta, leases, network="udp")
        if flow is None:
            continue
        if flow in seen:
            seen[flow] = None
        else:
            seen[flow] = bool(host_name(meta.get("host")) and tracker_start(record.get("start"), now))
    return {"eligible": len(seen), "with_name": sum(v is True for v in seen.values()),
            "ambiguous": sum(v is None for v in seen.values()), "unusable": sum(v is False for v in seen.values())}


def probe_selected_udp(config_path, leases, now):
    """One explicit loopback request. Never return names, endpoints or byte credit."""
    if not valid_udp_context(leases, now):
        return None
    try:
        return selected_udp_summary(request_snapshot(*load_config(config_path)), leases, now)
    except (http.client.HTTPException, OSError, ValueError, RecursionError):
        return None


def snapshot_rows(payload, leases, now):
    records = payload.get("connections") if isinstance(payload, dict) else None
    if not isinstance(records, list) or len(records) > RECORD_LIMIT:
        return ()
    candidates = {}
    for record in records:
        if not isinstance(record, dict):
            return ()
        meta = record.get("metadata")
        flow = exact_flow(meta, leases)
        if flow is None:
            continue
        # A nameless or untimed duplicate also makes the tuple ambiguous.
        if flow in candidates:
            candidates[flow] = None
            continue
        name, start = host_name(meta.get("host")), tracker_start(record.get("start"), now)
        candidates[flow] = (start, *flow, name) if name and start else None
    return tuple(row for row in candidates.values() if row is not None)


def fetch(config_path, leases, now):
    """Return unique TCP name rows for current lease keys, or an empty tuple."""
    if type(now) not in (int, float) or not 0 < now < math.inf or not leases:
        return ()
    try:
        return snapshot_rows(request_snapshot(*load_config(config_path)), leases, now)
    except (http.client.HTTPException, OSError, ValueError, RecursionError):
        return ()
