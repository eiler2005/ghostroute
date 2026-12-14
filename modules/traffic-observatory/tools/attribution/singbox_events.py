"""Read bounded sing-box 1.14.4 SubscribeConnections protobuf JSON batches."""

import ipaddress
import json
import re
from uuid import UUID

MAX_IDS = 8192
MAX_BYTES = 16 * 1024**2
HOST = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+"
                  r"[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?")
TYPES = ("CONNECTION_EVENT_NEW", "CONNECTION_EVENT_UPDATE", "CONNECTION_EVENT_CLOSED")


def _number(value):
    # Protobuf JSON serializes int64 as decimal strings.
    if isinstance(value, str) and re.fullmatch(r"[0-9]{1,19}", value):
        value = int(value)
    if type(value) is not int or not 0 <= value < 2**63:
        raise ValueError("invalid connection counter")
    return value


def _endpoint(value):
    host, _, port = value.rpartition(":")
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    elif ":" in host:
        raise ValueError("unbracketed IPv6")
    address = ipaddress.ip_address(host)
    number = _number(port)
    if (address.is_loopback or address.is_multicast or address.is_unspecified
            or address.is_link_local or "%" in host or not 1 <= number <= 65535):
        raise ValueError("unsupported endpoint")
    return address, number


def _candidate(conn, uid):
    network = conn.get("network")
    inbound = conn.get("inboundType")
    # Only the two transparent ingress types preserve the original client tuple.
    if not ((network == "tcp" and inbound in ("redirect", "tproxy")
             and conn.get("protocol") in ("tls", "http"))
            or (network == "udp" and inbound == "tproxy" and conn.get("protocol") == "quic")):
        return None
    client, sport = _endpoint(conn["source"])
    address, dport = _endpoint(conn["destination"])
    name = conn["domain"].removesuffix(".").lower()
    start = _number(conn["createdAt"])
    if (client.version != address.version or conn.get("ipVersion", client.version) != client.version
            or address == client or dport == 53 or not start or len(name) > 253
            or not HOST.fullmatch(name) or name.endswith((".local", ".localhost", ".home.arpa"))):
        return None
    return {"id": uid, "client": str(client), "address": str(address), "sport": sport,
            "dport": dport, "transport": network, "protocol": conn["protocol"],
            "start": start / 1000, "name": name}


def _observe(event, uid, reset, hosts, active):
    kind = event.get("type", 0)  # NEW is the omitted proto3 enum default.
    if type(kind) is int and 0 <= kind < len(TYPES):
        kind = TYPES[kind]
    conn = event.get("connection")
    if reset:
        # The snapshot also replays CLOSED connections as NEW.
        hosts.setdefault(uid, None)
        return
    if kind == TYPES[1]:
        # Delta events have no sequence number and must never create credit.
        _number(event.get("uplinkDelta", 0))
        _number(event.get("downlinkDelta", 0))
        return
    if kind not in (TYPES[0], TYPES[2]) or (conn is not None and conn.get("id") != uid):
        raise ValueError("connection identity mismatch")
    if kind == TYPES[2] and uid not in active:
        return
    if kind == TYPES[0] and uid in hosts and uid not in active:
        if hosts[uid] and hosts[uid] != _candidate(conn, uid):
            raise ValueError("reused connection identity")
        return
    if kind == TYPES[2] and conn is None:
        if _number(event.get("closedAt")) < active[uid][0]:
            raise ValueError("invalid close")
        del active[uid]
        return
    start = _number(conn["createdAt"])
    up, down = (_number(conn.get(key, 0)) for key in ("uplinkTotal", "downlinkTotal"))
    candidate = _candidate(conn, uid)
    if uid in active:
        then, sent, received = active[uid]
        if then != start or up < sent or down < received or hosts[uid] != candidate:
            raise ValueError("conflicting connection")
    closed = _number(conn.get("closedAt", 0))
    if kind == TYPES[2]:
        if closed < start or closed != _number(event.get("closedAt")):
            raise ValueError("invalid close")
        del active[uid]
    elif closed or _number(event.get("closedAt", 0)):
        raise ValueError("already closed")
    else:
        hosts[uid] = candidate
        active[uid] = (start, up, down)


def read_hosts(lines):
    """Yield one candidate per verified opening after a reset, once the slice ends.

    A malformed or truncated batch invalidates the slice. An unsupported or
    conflicting connection invalidates just its ID. No traffic volume is emitted.
    """
    hosts, active = {}, None
    remaining = MAX_BYTES
    try:
        for line in lines:
            remaining -= len(line.encode("utf-8"))
            if remaining < 0:
                raise ValueError
            batch = json.loads(line)
            reset = batch.get("reset", False)
            events = batch.get("events", [])
            if type(reset) is not bool or not isinstance(events, list):
                raise ValueError
            if reset:
                active = {}
            if active is None:
                raise ValueError
            for event in events:
                uid = event["id"]
                parsed = UUID(uid)
                if str(parsed) != uid or not parsed.int:
                    raise ValueError
                try:
                    _observe(event, uid, reset, hosts, active)
                except (KeyError, ValueError, TypeError, AttributeError):
                    hosts[uid] = None
                    active.pop(uid, None)
                if len(hosts) > MAX_IDS:
                    raise ValueError
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        raise ValueError("Invalid sing-box observation") from None
    if active is None:
        raise ValueError("Missing sing-box reset")
    yield from (row for row in hosts.values() if row is not None)
