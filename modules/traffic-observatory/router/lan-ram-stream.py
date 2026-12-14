#!/opt/bin/python3
"""Private RAM pilot. One process, bounded passive queues, no output or files."""
from contextlib import ExitStack
import fcntl
import math
import select
import socket
import struct
import time
from types import SimpleNamespace

BURST = 64
HOST_BURST = 8
HOST_LIMIT = 1200  # Per 30 seconds. Bound unauthenticated QUIC work separately.
QUIC_LIMIT = 256
HOST_ERRORS = (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError,
               OverflowError, RuntimeError, struct.error)


class PacketLoss(ValueError):
    pass


class Reader:
    def __init__(self, ct, dns, hosts=None, quic=None):
        self.ct = SimpleNamespace(**ct) if isinstance(ct, dict) else ct
        self.dns = SimpleNamespace(**dns) if isinstance(dns, dict) else dns
        self.hosts = SimpleNamespace(**hosts) if isinstance(hosts, dict) else hosts
        self.quic = quic
        self.hello = self.tcp = None
        self.host_failed = False
        self.host_reason = self.host_queue_bytes = None
        self.missing = 0
        self.pending = {}
        self.owners = {}
        self.stack = ExitStack()

    def __enter__(self):
        try:
            self.events = self.stack.enter_context(
                socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, self.ct.NETLINK_NETFILTER))
            self.events.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 512 * 1024)
            self.events.setblocking(False)
            self.events.bind((0, self.ct.GROUPS))
            # Protocol zero receives nothing until after installing the DNS filter.
            self.packets = self.stack.enter_context(socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, 0))
            self.packets.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 256 * 1024)
            self.packets.setblocking(False)
            self.local = fcntl.ioctl(self.packets.fileno(), 0x8915, b"br0" + bytes(253))[20:24]
            self.dns.dns_filter(self.packets)
            self.packets.bind(("br0", 3))  # ETH_P_ALL also sees outgoing answers.
            if self.hosts is not None:
                self.stack.callback(self._close_host)
                self.open_hosts()
        except BaseException:
            self.stack.close()
            raise
        return self

    def __exit__(self, *_):
        self.stack.close()
        self.pending.clear()
        self.owners.clear()

    def open_hosts(self):
        """Caller retries only at a boundary after the old budget expired."""
        if self.hello is not None or self.hosts is None:
            raise RuntimeError("invalid observer state")
        stage = "open"
        try:
            self.hello = socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, 0)
            self.hello.setblocking(False)
            self.host_queue_bytes = self.hosts.receive_queue(self.hello)
            self.tcp = self.hosts.TcpHellos()
            self._reset_budget()
            stage = "filter"
            self.hosts.hello_filter(self.hello, self.quic is not None)
            stage = "bind"
            self.hello.bind(("br0", 0x800))
        except HOST_ERRORS:
            self._disable_host(stage)
            return
        self.host_failed = False
        self.host_reason = None

    def _disable_host(self, reason):
        self.host_failed = True
        self.host_reason = reason
        self._close_host()

    def _close_host(self):
        if self.hello is not None:
            try:
                self.hello.close()
            except OSError:
                pass
        self.hello = self.tcp = None
        if self.quic is not None:
            self.quic.pending.clear()

    def _reset_budget(self):
        self.renew = time.monotonic() + 30
        self.tcp.budget = 32
        # TcpHellos.read replenishes its per-second allowance on a new tick.
        self.tcp.second, self.tcp.left = -1, 0
        self.host_left, self.quic_left = HOST_LIMIT, QUIC_LIMIT

    def _refresh_filter(self):
        if self.tcp.changed:
            try:
                self.hosts.hello_filter(self.hello, self.quic is not None, self.tcp.pending)
            except HOST_ERRORS:
                self._disable_host("filter")
                return
            self.tcp.changed = False

    def _leases(self, leases):
        if len(leases) > self.ct.MAX_FLOWS:
            raise ValueError("lease limit")
        if leases != self.owners:
            self.pending = {key: pair for key, pair in self.pending.items()
                            if key[0] in leases and leases[key[0]] == self.owners.get(key[0])}
            if self.hello is not None and self.owners:
                # Never assemble a handshake across a change of ownership.
                if self.quic is not None:
                    self.quic.pending.clear()
                if self.tcp.pending:
                    self.tcp.pending.clear()
                    self.tcp.changed = True
                    self._refresh_filter()
            self.owners = dict(leases)

    def snapshot(self, leases):
        self._leases(leases)
        self.missing = 0
        try:
            ids, counters = self.ct.connection_dump(leases, True)
        except (OSError, KeyError, IndexError, struct.error) as error:
            raise ValueError("incomplete conntrack dump") from error
        self.missing = len(ids) - len(counters)
        if self.missing and not counters:
            raise ValueError("no complete flow counters")
        return {tuple(map(str, key)): (ids[key], *amounts) for key, amounts in counters.items()}

    def _event(self, leases, callback):
        ct = self.ct
        data, _, flags, sender = self.events.recvmsg(65536)
        if not data or flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC) or sender[0] != 0:
            raise ValueError("incomplete or non-kernel events")
        for kind, (flags, _, _), body in ct.records(data, ct.MESSAGE):
            if kind in (2, 4) or flags & ct.DUMP_INTR:
                raise ValueError("netlink loss")
            if kind not in (ct.NEW, ct.DELETE):
                continue
            if len(body) < 4:
                raise ValueError("short netlink event")
            if body[0] != socket.AF_INET or (kind == ct.NEW and not flags & ct.CREATE):
                continue
            fields = ct.attrs(body[4:])
            key = ct.lan_flow(fields, leases)
            if key is None:
                continue
            counters = (None, None)
            if kind == ct.DELETE:
                pair = [ct.attrs(fields.get(i, b"")).get(2, b"")
                        for i in (ct.COUNTERS_ORIG, ct.COUNTERS_REPLY)]
                if all(len(value) == 8 for value in pair):
                    counters = tuple(int.from_bytes(value, "big") for value in pair)
            callback("open" if kind == ct.NEW else "close", tuple(map(str, key)),
                     fields[ct.ID].hex(), *counters)

    def _answer(self, leases, callback):
        packet, addr = self.packets.recvfrom(self.dns.MAX_PACKET)
        now = time.time()
        if addr[0] != "br0" or addr[1] != 0x800:
            return
        for answer in self.dns.consume(packet, addr[2], addr[4], self.local, leases, self.pending, now):
            callback(*answer)

    @staticmethod
    def _check_drops(sock):
        # Linux packet(7), PACKET_STATISTICS resets these counters on read.
        _, drops = struct.unpack("=II", sock.getsockopt(263, 6, 8))
        if drops:
            raise PacketLoss("packet loss")

    def _hello_burst(self, leases, until, once):
        hosts = self.hosts
        events = []
        size = 80 + hosts.MAX_HELLO + 5 * hosts.MAX_PARTS
        for _ in range(HOST_BURST):
            if not once and time.monotonic() >= until:
                break
            try:
                packet, addr = self.hello.recvfrom(size)
            except BlockingIOError:
                break
            except OSError:
                self._disable_host("receive")
                return []
            self.host_left -= 1
            if self.host_left < 0:
                self._disable_host("packet_limit")
                return []
            if len(packet) < 20 or addr[:3] != ("br0", 0x800, self.dns.HOST):
                continue
            if leases.get(socket.inet_ntoa(packet[12:16])) != addr[4]:
                continue
            # RFC 9001 section 5.2. Only the authenticated QUIC Initial
            # reader can supply CRYPTO bytes for the ClientHello parser.
            if packet[9] == 17:
                self.quic_left -= 1
                if self.quic_left < 0:
                    self._disable_host("quic_limit")
                    return []
            event = hosts.host_event(packet, leases, time.time(), self.quic, self.tcp)
            self._refresh_filter()
            if self.host_failed:
                return []
            if event:
                events.append((event[0], tuple(map(str, event[1:6])), event[6]))
        return events

    def _maintain_hosts(self):
        if self.hello is not None:
            try:
                if time.monotonic() >= self.renew:
                    self._reset_budget()
                self.tcp.expire()
                self._refresh_filter()
                if self.quic is not None:
                    self.quic.expire()
            except HOST_ERRORS:
                self._disable_host("maintenance")

    def drain(self, leases, on_dns, on_event, until, on_host=None):
        """Invalidate the interval on loss. Callers must stage both callbacks."""
        self._leases(leases)
        if not math.isfinite(until):
            raise ValueError("invalid deadline")
        once = until <= time.monotonic()
        now = time.time()
        if now >= getattr(self, "prune_at", 0):
            self.pending = {key: pair for key, pair in self.pending.items() if 0 <= now - pair[0] <= 10}
            self.prune_at = now + 1
        names = []
        try:
            self._check_drops(self.packets)
            self._maintain_hosts()
            while True:
                remaining = max(0, until - time.monotonic())
                if not once and not remaining:
                    break
                sources = [self.events, self.packets]
                if self.hello is not None:
                    sources.append(self.hello)
                try:
                    ready, _, _ = select.select(sources, [], [], min(1, remaining))
                except (OSError, ValueError):
                    if self.hello is None:
                        raise
                    # A required descriptor failure must still invalidate the interval.
                    ready, _, _ = select.select(sources[:2], [], [], 0)
                    self._disable_host("select")
                # When both queues are ready, process births before DNS.
                # Never let one busy source monopolize the deadline.
                for source, read, callback in ((self.events, self._event, on_event),
                                               (self.packets, self._answer, on_dns)):
                    if source in ready:
                        for _ in range(BURST):
                            if not once and time.monotonic() >= until:
                                break
                            try:
                                read(leases, callback)
                            except BlockingIOError:
                                break
                if self.hello is not None and self.hello in ready:
                    try:
                        names.extend(self._hello_burst(leases, until, once))
                    except HOST_ERRORS:
                        self._disable_host("decode")
                if once:
                    break
            self._check_drops(self.packets)
            if self.hello is not None:
                try:
                    self._check_drops(self.hello)
                except PacketLoss:
                    self._disable_host("drops")
                except HOST_ERRORS:
                    self._disable_host("statistics")
                if not self.host_failed and on_host is not None:
                    for event in names:
                        try:
                            on_host(*event)
                        except HOST_ERRORS:
                            self._disable_host("association")
                            break
        except (OSError, ValueError, KeyError, IndexError, OverflowError, struct.error) as error:
            self.pending.clear()
            raise ValueError("incomplete observation") from error
