"""Passive IPv4 path evidence and bounded, run-local diagnostics."""
from collections import Counter
import fcntl
import hashlib
import ipaddress
import os
import socket

CLIENTS = 32
EXTERNAL = ("wan_nat", "redirect", "public_unconfirmed")
MAX_PATHS = 36000


def interfaces(wan):
    """Read primary interface addresses. A proxied leg is not a WAN packet."""
    own = set()
    provider = bridge = None
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        for _, name in socket.if_nameindex():
            request = name.encode().ljust(256, b"\0")
            try:
                addr = fcntl.ioctl(sock, 0x8915, request)[20:24]  # SIOCGIFADDR
            except OSError:
                continue  # L2-only devices have no IPv4 address.
            own.add(addr)
            if name == "br0":
                mask = fcntl.ioctl(sock, 0x891b, request)[20:24]  # SIOCGIFNETMASK
                bridge = ipaddress.IPv4Network((addr, socket.inet_ntoa(mask)), strict=False)
            if name == wan:
                provider = addr
    if not bridge:
        raise ValueError("missing bridge")
    return bridge, frozenset(own), provider


class Scope:
    def __init__(self, network):
        self.network = network
        self.paths = {}

    def observe(self, key, ident, leases, remote, source, target):
        bridge, own, wan = self.network
        if socket.inet_aton(key[0]) in own or remote.is_multicast or remote.is_unspecified:
            return False
        if remote.packed in own:
            path = "router"
        elif str(remote) in leases or remote in bridge:
            if remote in (bridge.broadcast_address, bridge.network_address):
                return False
            path = "peer"
        elif not remote.is_global or remote.is_reserved:
            path = "nonpublic"
        elif source is not None and source != remote.packed:
            # A public destination rewritten to another LAN address can be
            # hairpin DNAT even for a static peer with no DHCP lease.
            if source in own:
                path = "redirect"
            elif socket.inet_ntoa(source) in leases or ipaddress.IPv4Address(source) in bridge:
                path = "hairpin"
            else:
                path = "public_unconfirmed"
        elif wan and source == remote.packed and target == wan:
            path = "wan_nat"
        else:
            path = "public_unconfirmed"
        generation = tuple(map(str, key)), ident
        previous = self.paths.get(generation)
        if previous is None and len(self.paths) >= MAX_PATHS:
            raise ValueError("scope capacity")
        self.paths[generation] = path if previous in (None, path) else "path_conflict"
        return True

    def retain(self, flows):
        self.paths = {g: self.paths[g] for g in flows if g in self.paths}


def client_tag(secret, mac):
    if len(secret) != 32 or len(mac) != 6:
        raise ValueError("invalid device token")
    return hashlib.blake2s(mac, key=secret, digest_size=8).hexdigest()


class Diagnostics:
    def __init__(self, root):
        self.tag_key = os.urandom(32)
        fd = os.open(root / "client.key", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(self.tag_key)
        self.clients = {}
        self.hour_clients = {}
        self.hours = {}
        self.total = Counter()

    def client(self, mac):
        return self.clients.get(client_tag(self.tag_key, mac)) or self.clients["other"]

    def split(self, rows, scope, book, before, after, wan):
        """Partition a completed minute before any name or app totals are added."""
        hour = str(int(before["at"]) // 3600 * 3600)
        if hour not in self.hours and len(self.hours) >= 25:
            raise ValueError("hour limit")
        counts = Counter()
        hourly = self.hour_clients.setdefault(hour, {})
        external = []
        if wan is not None:
            counts.update(wan_tx=wan[0], wan_rx=wan[1], wan_windows=1)
        for row in rows:
            key, ident, up, down, name, _ = row
            size = up + down
            generation = key, ident
            path = scope.paths.get(generation, "path_conflict")
            counts[path] += size
            if path not in EXTERNAL:
                continue
            external.append(row)
            mac = after["leases"][key[0]]
            tag = client_tag(self.tag_key, mac)
            if tag not in self.clients and len(self.clients) >= CLIENTS:
                tag = "other"
            client = self.clients.setdefault(tag, Counter())
            bucket = hourly.setdefault(tag, Counter())
            client["measured"] += size
            client[path] += size
            bucket["measured"] += size
            if name:
                continue
            kind = "unnamed_" + key[3]
            reason = book.unnamed[generation]
            client[kind] += size
            bucket[kind] += size
            if key[3] == "tcp":
                counts["tcp_" + reason] += size
                counts["tcp_" + path] += size
                counts["tcp_down"] += down
                counts["tcp_up"] += up
                client["tcp_" + reason] += size
                bucket["tcp_" + path] += size
                bucket["tcp_" + reason] += size
                bucket["tcp_down"] += down
            elif reason == "no_open":
                counts["udp_no_open"] += size
        self.total.update(counts)
        self.hours.setdefault(hour, Counter()).update(counts)
        scope.retain(book.flows)
        return external, counts["udp_no_open"]

    def report(self):
        # The full set of client totals and only the two largest unknown
        # TCP senders/receivers per hour. Never disclose names or tuples.
        leaders = {}
        for hour, clients in self.hour_clients.items():
            top = sorted((c["unnamed_tcp"], k) for k, c in clients.items() if c["unnamed_tcp"])
            leaders[hour] = {k: clients[k] for _, k in reversed(top[-2:])}
        return dict(total=self.total, clients=self.clients, hours=self.hours, tcp_leaders=leaders)
