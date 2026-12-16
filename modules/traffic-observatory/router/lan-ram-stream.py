#!/opt/bin/python3
"""Private RAM pilot. One process, bounded passive queues, no output or files."""
from collections import Counter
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
QUIC_BATCH = 64  # Stage at most 64 filtered datagrams in the current read batch.
HOST_ERRORS = (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError,
               OverflowError, RuntimeError, struct.error)


class PacketLoss(ValueError):
    pass


class HandshakeSocket:
    """One filtered socket and budget per transport, with no shared fragments."""
    def __init__(self, hosts, packet_host, quic=None):
        self.hosts = hosts
        self.packet_host = packet_host
        self.quic = quic
        self.sock = self.tcp = None
        self.reason = self.queue_bytes = None
        self.stats = Counter()

    def open(self):
        if self.sock is not None:
            raise RuntimeError("observer already open")
        stage = "open"
        try:
            self.sock = socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, 0)
            self.sock.setblocking(False)
            self.queue_bytes = self.hosts.receive_queue(self.sock)
            if self.quic is None:
                self.tcp = self.hosts.TcpHellos()
            self.reset_budget()
            stage = "filter"
            if self.quic is None:
                self.hosts.hello_filter(self.sock)
            else:
                self.hosts.hello_filter(self.sock, True, quic_only=True)
            stage = "bind"
            self.sock.bind(("br0", 0x800))
        except HOST_ERRORS:
            self.close(stage)
            return
        self.reason = None

    def close(self, reason=None):
        self.reason = reason
        if self.sock is not None:
            try:
                self.sock.close()
            except OSError:
                pass
        self.sock = self.tcp = None
        if self.quic is not None:
            self.quic.pending.clear()

    def reset_budget(self):
        self.renew = time.monotonic() + 30
        self.left = HOST_LIMIT
        if self.quic is not None:
            self.decode_left = QUIC_LIMIT
        else:
            self.tcp.budget = 32
            self.tcp.second, self.tcp.left = -1, 0

    def refresh_filter(self):
        if self.tcp is not None and self.tcp.changed:
            try:
                self.hosts.hello_filter(self.sock, False, self.tcp.pending)
            except HOST_ERRORS:
                self.close("filter")
                return
            self.tcp.changed = False

    def maintain(self):
        if self.sock is None:
            return
        try:
            if time.monotonic() >= self.renew:
                self.reset_budget()
            if self.quic is None:
                self.tcp.expire()
                self.refresh_filter()
            else:
                self.quic.expire()
        except HOST_ERRORS:
            self.close("maintenance")

    def burst(self, leases, until, once, batch):
        udp = self.quic is not None
        size = 4124 if udp else 80 + self.hosts.MAX_HELLO + 5 * self.hosts.MAX_PARTS
        for _ in range(HOST_BURST):
            if not once and time.monotonic() >= until:
                break
            try:
                packet, addr = self.sock.recvfrom(size)
            except BlockingIOError:
                break
            except OSError:
                self.close("receive")
                return
            self.left -= 1
            if self.left < 0:
                self.close("packet_limit")
                return
            if (len(packet) < 28 or addr[:3] != ("br0", 0x800, self.packet_host)
                    or packet[9] != (17 if udp else 6)
                    or leases.get(socket.inet_ntoa(packet[12:16])) != addr[4]):
                continue
            stamp = time.time()
            if udp:
                if len(batch) >= QUIC_BATCH:
                    self.close("batch_limit")
                    return
                # The first Initial can arrive just before its NEW event.
                # Defer the eligibility decision until this same drain ends.
                batch.append((stamp, packet))
            else:
                event = self.hosts.host_event(packet, leases, stamp, tcp=self.tcp)
                self.refresh_filter()
                if self.sock is None:
                    return
                if event:
                    batch.append(event)

    def deliver(self, leases, batch, on_host, eligible):
        if self.quic is None:
            events = batch
        else:
            events = []
            for stamp, packet in batch:
                self.stats["candidates"] += 1
                src, dst = struct.unpack_from("!HH", packet, 20)
                key = (socket.inet_ntoa(packet[12:16]), socket.inet_ntoa(packet[16:20]),
                       str(dst), "udp", str(src))
                if eligible is not None and not eligible(stamp, key):
                    self.stats["outside_opening"] += 1
                    continue
                if not self.decode_left:
                    self.close("limit")
                    return
                self.decode_left -= 1
                self.stats["attempted"] += 1
                event = self.hosts.host_event(packet, leases, stamp, quic=self.quic)
                if event:
                    self.stats["visible_name"] += 1
                    events.append(event)
        for event in events:
            on_host(event[0], tuple(map(str, event[1:6])), event[6])


class Reader:
    def __init__(self, ct, dns, hosts=None, quic=None):
        self.ct = SimpleNamespace(**ct) if isinstance(ct, dict) else ct
        self.dns = SimpleNamespace(**dns) if isinstance(dns, dict) else dns
        self.hosts = SimpleNamespace(**hosts) if isinstance(hosts, dict) else hosts
        self.observers = {}
        if self.hosts is not None:
            self.observers["tcp"] = HandshakeSocket(self.hosts, self.dns.HOST)
            if quic is not None:
                self.observers["udp"] = HandshakeSocket(self.hosts, self.dns.HOST, quic)
        self.missing = 0
        self.scope = None
        self.stage = "subscribe"
        self.pending = {}
        self.owners = {}
        self.full_vps = set()
        self.full_vps_dns = Counter()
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
            for observer in self.observers.values():
                self.stack.callback(observer.close)
                observer.open()
        except BaseException:
            self.stack.close()
            raise
        return self

    def __exit__(self, *_):
        self.stack.close()
        self.pending.clear()
        self.owners.clear()

    def _leases(self, leases):
        if len(leases) > self.ct.MAX_FLOWS:
            raise ValueError("lease limit")
        if leases != self.owners:
            self.pending = {key: pair for key, pair in self.pending.items()
                            if key[0] in leases and leases[key[0]] == self.owners.get(key[0])}
            # Never assemble a handshake across a change of ownership.
            if self.owners:
                for observer in self.observers.values():
                    if observer.quic is not None:
                        observer.quic.pending.clear()
                    if observer.tcp is not None and observer.tcp.pending:
                        observer.tcp.pending.clear()
                        observer.tcp.changed = True
                        observer.refresh_filter()
            self.owners = dict(leases)

    def snapshot(self, leases):
        self.stage = "dump"
        self._leases(leases)
        self.missing = 0
        try:
            ids, counters = self.ct.connection_dump(leases, True, scope=self.scope)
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
            key = ct.lan_flow(fields, leases, scope=self.scope)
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
        answers = self.dns.consume(packet, addr[2], addr[4], self.local, leases, self.pending, now)
        if self.full_vps and len(packet) >= 40:
            # Diagnostic packets only. Never promote unpaired replies to names.
            if addr[2] == self.dns.HOST:
                src = socket.inet_ntoa(packet[12:16])
                if src in self.full_vps and leases.get(src) == addr[4]:
                    self.full_vps_dns["queries"] += 1
            elif addr[2] == self.dns.OUTGOING:
                dst = socket.inet_ntoa(packet[16:20])
                if dst in self.full_vps and dst in leases:
                    self.full_vps_dns["replies"] += 1
                    if answers:
                        self.full_vps_dns["paired_replies"] += 1
                        self.full_vps_dns["addresses"] += len(answers)
        for answer in answers:
            callback(*answer)

    @staticmethod
    def _check_drops(sock):
        # Linux packet(7), PACKET_STATISTICS resets these counters on read.
        _, drops = struct.unpack("=II", sock.getsockopt(263, 6, 8))
        if drops:
            raise PacketLoss("packet loss")

    def drain(self, leases, on_dns, on_event, until, on_host=None, eligible=None):
        """Invalidate the interval on loss. Callers must stage both callbacks."""
        self._leases(leases)
        if not math.isfinite(until):
            raise ValueError("invalid deadline")
        once = until <= time.monotonic()
        now = time.time()
        if now >= getattr(self, "prune_at", 0):
            self.pending = {key: pair for key, pair in self.pending.items() if 0 <= now - pair[0] <= 10}
            self.prune_at = now + 1
        batches = {observer: [] for observer in self.observers.values()}
        try:
            self.stage = "dns_queue"
            self._check_drops(self.packets)
            for observer in batches:
                observer.maintain()
            while True:
                remaining = max(0, until - time.monotonic())
                if not once and not remaining:
                    break
                sources = [self.events, self.packets]
                self.stage = "select"
                sources.extend(o.sock for o in batches if o.sock is not None)
                try:
                    ready, _, _ = select.select(sources, [], [], min(1, remaining))
                except (OSError, ValueError):
                    # A required descriptor failure must still invalidate the interval.
                    ready, _, _ = select.select(sources[:2], [], [], 0)
                    for observer in batches:
                        if observer.sock is not None:
                            try:
                                select.select([observer.sock], [], [], 0)
                            except (OSError, ValueError):
                                observer.close("select")
                    if len(sources) == 2 + sum(o.sock is not None for o in batches):
                        raise
                # When both queues are ready, process births before DNS.
                # Never let one busy source monopolize the deadline.
                for source, read, callback in ((self.events, self._event, on_event),
                                               (self.packets, self._answer, on_dns)):
                    if source in ready:
                        self.stage = "events" if source is self.events else "dns_answers"
                        for _ in range(BURST):
                            if not once and time.monotonic() >= until:
                                break
                            try:
                                read(leases, callback)
                            except BlockingIOError:
                                break
                for observer, batch in batches.items():
                    if observer.sock is not None and observer.sock in ready:
                        try:
                            observer.burst(leases, until, once, batch)
                        except HOST_ERRORS:
                            observer.close("decode")
                if once:
                    break
            self.stage = "dns_queue"
            self._check_drops(self.packets)
            for observer, batch in batches.items():
                if observer.sock is None:
                    continue
                try:
                    self._check_drops(observer.sock)
                except PacketLoss:
                    observer.close("drops")
                except HOST_ERRORS:
                    observer.close("statistics")
                if observer.sock is not None and on_host is not None:
                    try:
                        observer.deliver(leases, batch, on_host, eligible)
                    except HOST_ERRORS:
                        observer.close("association")
        except (OSError, ValueError, KeyError, IndexError, OverflowError, struct.error) as error:
            self.pending.clear()
            raise ValueError("incomplete observation") from error
