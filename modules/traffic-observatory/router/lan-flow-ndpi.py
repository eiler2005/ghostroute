#!/opt/bin/python3
"""Bounded NFStream/nDPI sample. No pcap, guessed apps, URLs or fingerprints."""
import ctypes
from ipaddress import IPv4Address
import os
import resource
import socket
import struct
import time

MAX_FLOWS = 384
PER_FLOW = 12
EXTENDED_FLOWS = 3
EXTENDED_PACKETS = 32
ETH_P_ALL = 3
SKF_AD_PROTOCOL = 0xfffff000
MAX_PACKETS = 16000
MAX_LEN = 1600
# NFStream 6.6.0 bundles nDPI 5.0. Pin the ABI and ignore IP, port,
# cache, partial and aggressive guesses even when the name looks specific.
FULL_DPI = 6


def configure_extended(module, ctx):
    # NFStream 6.6.0 omits this public nDPI 5.0 function from CFFI.
    # Resolve it in the already-loaded, bundle-verified extension only.
    ffi = module.ffi
    version = ffi.string(module.lib.engine_lib_ndpi_version())
    if not version.startswith(b"5.0.") or not os.path.isabs(module.__file__):
        raise ValueError("unexpected nDPI ABI")
    try:
        native = ctypes.CDLL(module.__file__, mode=os.RTLD_NOLOAD | os.RTLD_LOCAL)
        configure = native.ndpi_set_config
        configure.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p]
        configure.restype = ctypes.c_int
        pointer = int(ffi.cast("uintptr_t", ctx))
        if (configure(pointer, b"rtp", b"search_for_stun", b"enable") != 0
                or configure(pointer, b"stun", b"max_packets_extra_dissection", b"24") != 0):
            raise ValueError("nDPI refused extended configuration")
    except (AttributeError, OSError, ctypes.ArgumentError) as error:
        raise ValueError("nDPI configuration API unavailable") from error


class Engine:
    per_flow = PER_FLOW

    def __init__(self, extended=False):
        # The operator installs only the two pinned native extensions in RAM.
        from _lib_engine import ffi, lib
        self.ffi, self.lib = ffi, lib
        if not ffi.string(lib.engine_lib_ndpi_version()).startswith(b"5.0"):
            raise ValueError("unexpected nDPI version")
        sizes = ffi.new("struct dissector_checker *")
        sizes.flow_size = ffi.sizeof("struct ndpi_flow_struct")
        sizes.flow_tcp_size = ffi.sizeof("struct ndpi_flow_tcp_struct")
        sizes.flow_udp_size = ffi.sizeof("struct ndpi_flow_udp_struct")
        self.ctx = lib.dissector_init(sizes)
        if self.ctx == ffi.NULL:
            raise MemoryError("dissector init")
        self.per_flow = EXTENDED_PACKETS if extended else PER_FLOW
        if extended:
            import _lib_engine
            try:
                configure_extended(_lib_engine, self.ctx)
            except Exception:
                lib.dissector_cleanup(self.ctx)
                raise
        lib.dissector_configure(self.ctx)  # Finalizes the module.
        self.flows = {}

    def add(self, slot, data, millis):
        # Only complete unfragmented IPv4 UDP packets have passed udp_tuple.
        ffi, lib = self.ffi, self.lib
        old, count = self.flows.get(slot, (None, 0))
        if count >= self.per_flow or (not count and len(self.flows) >= MAX_FLOWS):
            return
        packet = ffi.new("struct nf_packet *")
        packet.time = millis
        packet.ip_version, packet.protocol = 4, 17
        packet.src_ip[0], packet.dst_ip[0] = struct.unpack_from("=II", data, 12)
        packet.src_port, packet.dst_port = struct.unpack_from("!HH", data, 20)
        packet.raw_size = packet.ip_size = packet.ip_content_len = len(data)
        packet.transport_size = len(data) - 20  # Includes the UDP header.
        packet.payload_size = len(data) - 28
        buf = ffi.from_buffer("uint8_t[]", data)
        packet.ip_content = buf
        if old is None:
            flow = lib.meter_initialize_flow(packet, 1, 0, 0, self.per_flow, self.ctx, 1)
            if flow == ffi.NULL:
                raise MemoryError("flow init")
        else:
            flow = old
            if lib.meter_update_flow(flow, packet, 90000, 90000, 1, 0, 0, self.per_flow, self.ctx, 1):
                raise ValueError("expired sample")
        self.flows[slot] = flow, count + 1

    def finish(self):
        names = {}
        try:
            for slot, (flow, _) in self.flows.items():
                self.lib.meter_expire_flow(flow, self.per_flow, self.ctx)
                if not flow.guessed and flow.confidence == FULL_DPI:
                    name = self.ffi.string(flow.application_name, 40).decode("ascii", "ignore")
                    if name and name.lower() != "unknown":
                        names[slot] = name
        finally:
            for flow, _ in self.flows.values():
                self.lib.meter_free_flow(flow, self.per_flow, 0, 1)
            self.lib.dissector_cleanup(self.ctx)
            self.flows.clear()
        return names


def late_binding_packets():
    """Synthetic RTP followed by two bidirectional STUN Binding exchanges."""
    client, peer = socket.inet_aton("192.0.2.1"), socket.inet_aton("198.51.100.10")

    def packet(payload, reply=False):
        pair = (peer, client, 34567, 53001) if reply else (client, peer, 53001, 34567)
        return struct.pack("!BBHHHBBH4s4sHHHH", 0x45, 0, 28 + len(payload), 0, 0, 64, 17,
                           0, *pair, 8 + len(payload), 0) + payload

    for i in range(12):
        header = struct.pack("!BBHII", 0x80, 96, 100 + i, i * 160, 0x12674501)
        yield packet(header + bytes([i]) * 160)
    cookie = bytes.fromhex("2112a442")
    mapped = bytes.fromhex("002000080001") + struct.pack("!H", 53001 ^ 0x2112)
    mapped += bytes(a ^ b for a, b in zip(client, cookie))
    for seq in (1, 2):
        transaction = cookie + seq.to_bytes(12, "big")
        yield packet(bytes.fromhex("00010000") + transaction)
        yield packet(bytes.fromhex("0101000c") + transaction + mapped, True)


def self_test(extended=False):
    # Offline STUN binding request, synthetic addresses only.
    payload = bytes.fromhex("000100002112a442000102030405060708090a0b")
    packet = struct.pack("!BBHHHBBH4s4sHHHH", 0x45, 0, 28 + len(payload), 0, 0, 64, 17, 0,
                         socket.inet_aton("192.0.2.1"), socket.inet_aton("198.51.100.1"),
                         15000, 3478, 8 + len(payload), 0) + payload
    engine = Engine()
    for i in range(3):
        engine.add(0, packet, 500 + i)
    if engine.finish() != {0: "STUN"}:
        raise ValueError("unexpected STUN classification")
    if extended:
        late = Engine(extended=True)
        for i, packet in enumerate(late_binding_packets()):
            late.add(0, packet, 1000 + i * 10)
        if late.finish() != {0: "STUN.RTP"}:
            raise ValueError("extended nDPI late STUN unavailable")


def udp_tuple(packet):
    if (not 29 <= len(packet) <= MAX_LEN or packet[0] != 0x45 or packet[9] != 17
            or int.from_bytes(packet[6:8], "big") & 0x3fff
            or int.from_bytes(packet[2:4], "big") != len(packet)
            or int.from_bytes(packet[24:26], "big") != len(packet) - 20):
        return
    src, dst, sport, dport = struct.unpack_from("!4s4sHH", packet, 12)
    return socket.inet_ntoa(src), socket.inet_ntoa(dst), str(dport), "udp", str(sport)


def packet_filter(targets=()):
    # Classic BPF, local socket only. Exclude DNS and fragmented packets.
    # Also reject the reserved IPv4 flag for the targeted experiment.
    fragment_mask = 0xbfff if targets else 0x3fff
    program = [
        (48, 0, 0, 0), (21, 0, 9, 0x45), (48, 0, 0, 9), (21, 0, 7, 17),
        (40, 0, 0, 6), (69, 5, 0, fragment_mask), (40, 0, 0, 20), (21, 3, 0, 53),
        (40, 0, 0, 22), (21, 1, 0, 53), (6, 0, 0, MAX_LEN), (6, 0, 0, 0),
    ]
    if targets:
        # ETH_P_ALL also sees egress on Linux. Check SKF_AD_PROTOCOL before
        # reading IPv4 offsets from a cooked packet, then require a target.
        reject = (6, 0, 0, 0)
        program = [(32, 0, 0, SKF_AD_PROTOCOL), (21, 1, 0, 0x0800), reject] + program
        program[-2] = (5, 0, 0, 1)  # Previous accept jumps past the reject.
        for client, remote, dport, _, sport in targets:
            for src, dst, sp, dp in ((client, remote, sport, dport), (remote, client, dport, sport)):
                # Each failed comparison skips to the next direction or reject.
                program.extend([
                    (32, 0, 0, 12), (21, 0, 5, int(IPv4Address(src))),
                    (32, 0, 0, 16), (21, 0, 3, int(IPv4Address(dst))),
                    (32, 0, 0, 20), (21, 0, 1, int(sp) << 16 | int(dp)),
                    (6, 0, 0, MAX_LEN),
                ])
        program.append(reject)
    return program


def attach(sock, targets=()):
    class Instruction(ctypes.Structure):
        _fields_ = [("code", ctypes.c_ushort), ("jt", ctypes.c_ubyte),
                    ("jf", ctypes.c_ubyte), ("k", ctypes.c_uint32)]

    class Filter(ctypes.Structure):
        _fields_ = [("length", ctypes.c_ushort), ("ins", ctypes.POINTER(Instruction))]

    program = packet_filter(targets)
    code = (Instruction * len(program))(*program)
    sock.setsockopt(socket.SOL_SOCKET, 26, bytes(Filter(len(code), code)))
    if targets:
        sock.setsockopt(socket.SOL_SOCKET, 44, 1)  # SO_LOCK_FILTER


def scan(keys, clients, engine, packets, extended=False):
    """Keep opening candidates separate from stable counter slots."""
    lookup = {}
    openings = []
    for i, key in enumerate(keys):
        client, remote, dport, proto, sport = key
        lookup[key] = i
        lookup[remote, client, sport, proto, dport] = i
    for packet in packets:
        key = udp_tuple(packet)
        if not key:
            continue
        slot = lookup.get(key)
        if slot is None:
            if extended:
                continue
            client, remote, dport, proto, sport = key
            if (client not in clients or remote in clients or dport in ("0", "53")
                    or sport in ("0", "53") or len(engine.flows) >= MAX_FLOWS):
                continue
            address = IPv4Address(remote)
            if not address.is_global or address.is_multicast:
                continue
            # Start on outbound traffic only. No later match can replay this
            # tuple into the stable byte population or consume a second slot.
            slot = len(keys) + len(openings)
            lookup[key] = lookup[remote, client, sport, proto, dport] = slot
            openings.append(key)
        engine.add(slot, packet, int(time.monotonic() * 1000))
    seen = len(engine.flows) - len(openings)
    labels = engine.finish()
    candidates = [(key, labels.pop(i, "")) for i, key in enumerate(openings, len(keys))]
    return {"status": "ok", "seen": seen, "labels": labels, "openings": candidates}


def valid_targets(keys, clients):
    try:
        if not 1 <= len(keys) <= EXTENDED_FLOWS or len(set(keys)) != len(keys):
            return False
        for client, remote, dport, proto, sport in keys:
            if client not in clients or remote in clients or proto != "udp":
                return False
            for host in (client, remote):
                address = IPv4Address(host)
                if (str(address) != host or address.is_loopback or address.is_unspecified
                        or address.is_multicast or address.is_link_local or address.is_reserved):
                    return False
            for port in (sport, dport):
                if str(int(port)) != port or not 1 <= int(port) <= 65535 or port == "53":
                    return False
    except (ValueError, TypeError):
        return False
    return True


def collect(keys, clients, seconds, extended=False):
    # Called only in the short-lived child. Keep the engine away from
    # credentials and remove privileges before processing any network input.
    if extended and (type(seconds) is not int or not 1 <= seconds <= 45 or not valid_targets(keys, clients)):
        return {"status": "unavailable", "reason": "invalid_targets"}
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_AS, (80 << 20, 80 << 20))
    resource.setrlimit(resource.RLIMIT_CPU, (6, 7))
    with socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, 0) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 262144)
        try:
            attach(sock, keys if extended else ())
            engine = Engine(extended=extended)
        except (ValueError, ImportError, AttributeError, OSError, MemoryError):
            if extended:
                return {"status": "unavailable", "reason": "ndpi_extended_unavailable"}
            raise
        sock.bind(("br0", ETH_P_ALL if extended else 0x0800))
        os.setgroups([])
        os.setgid(65534)
        os.setuid(65534)
        sock.settimeout(0.35)
        until = time.monotonic() + seconds
        count = 0
        window_stats = None

        def packets():
            nonlocal count, window_stats
            while time.monotonic() < until and count < MAX_PACKETS:
                try:
                    packet = sock.recv(MAX_LEN)
                except socket.timeout:
                    continue
                count += 1
                yield packet
            if extended:
                # Exclude packets arriving during engine.finish() from this window.
                window_stats = sock.getsockopt(263, 6, 8)  # PACKET_STATISTICS

        result = scan(keys, clients, engine, packets(), extended=extended)
        received, dropped = struct.unpack("=II", window_stats if extended else sock.getsockopt(263, 6, 8))
        if dropped or count >= MAX_PACKETS or (extended and received != count):
            if extended:
                reason = "drops" if dropped else "limit" if count >= MAX_PACKETS else "queue"
                return {"status": "incomplete", "reason": reason}
            return {"status": "incomplete"}
        return result
