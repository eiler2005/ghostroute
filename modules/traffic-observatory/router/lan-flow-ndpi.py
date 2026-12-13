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
MAX_PACKETS = 16000
MAX_LEN = 1600
# NFStream 6.6.0 bundles nDPI 5.0. Pin the ABI and ignore IP, port,
# cache, partial and aggressive guesses even when the name looks specific.
FULL_DPI = 6


class Engine:
    def __init__(self):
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
        lib.dissector_configure(self.ctx)
        self.flows = {}

    def add(self, slot, data, millis):
        # Only complete unfragmented IPv4 UDP packets have passed udp_tuple.
        ffi, lib = self.ffi, self.lib
        old, count = self.flows.get(slot, (None, 0))
        if count >= PER_FLOW or (not count and len(self.flows) >= MAX_FLOWS):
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
            flow = lib.meter_initialize_flow(packet, 1, 0, 0, PER_FLOW, self.ctx, 1)
            if flow == ffi.NULL:
                raise MemoryError("flow init")
        else:
            flow = old
            if lib.meter_update_flow(flow, packet, 90000, 90000, 1, 0, 0, PER_FLOW, self.ctx, 1):
                raise ValueError("expired sample")
        self.flows[slot] = flow, count + 1

    def finish(self):
        names = {}
        try:
            for slot, (flow, _) in self.flows.items():
                self.lib.meter_expire_flow(flow, PER_FLOW, self.ctx)
                if not flow.guessed and flow.confidence == FULL_DPI:
                    name = self.ffi.string(flow.application_name, 40).decode("ascii", "ignore")
                    if name and name.lower() != "unknown":
                        names[slot] = name
        finally:
            for flow, _ in self.flows.values():
                self.lib.meter_free_flow(flow, PER_FLOW, 0, 1)
            self.lib.dissector_cleanup(self.ctx)
            self.flows.clear()
        return names


def self_test():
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


def udp_tuple(packet):
    if (not 29 <= len(packet) <= MAX_LEN or packet[0] != 0x45 or packet[9] != 17
            or int.from_bytes(packet[6:8], "big") & 0x3fff
            or int.from_bytes(packet[2:4], "big") != len(packet)
            or int.from_bytes(packet[24:26], "big") != len(packet) - 20):
        return
    src, dst, sport, dport = struct.unpack_from("!4s4sHH", packet, 12)
    return socket.inet_ntoa(src), socket.inet_ntoa(dst), str(dport), "udp", str(sport)


def attach(sock):
    # Classic BPF, local socket only. Exclude DNS and fragmented packets.
    class Instruction(ctypes.Structure):
        _fields_ = [("code", ctypes.c_ushort), ("jt", ctypes.c_ubyte),
                    ("jf", ctypes.c_ubyte), ("k", ctypes.c_uint32)]

    class Filter(ctypes.Structure):
        _fields_ = [("length", ctypes.c_ushort), ("ins", ctypes.POINTER(Instruction))]

    program = [
        (48, 0, 0, 0), (21, 0, 9, 0x45), (48, 0, 0, 9), (21, 0, 7, 17),
        (40, 0, 0, 6), (69, 5, 0, 0x3fff), (40, 0, 0, 20), (21, 3, 0, 53),
        (40, 0, 0, 22), (21, 1, 0, 53), (6, 0, 0, MAX_LEN), (6, 0, 0, 0),
    ]
    code = (Instruction * len(program))(*program)
    sock.setsockopt(socket.SOL_SOCKET, 26, bytes(Filter(len(code), code)))


def scan(keys, clients, engine, packets):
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


def collect(keys, clients, seconds):
    # Called only in the short-lived child. Keep the engine away from
    # credentials and remove privileges before processing any network input.
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_AS, (80 << 20, 80 << 20))
    resource.setrlimit(resource.RLIMIT_CPU, (6, 7))
    with socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, 0) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 262144)
        attach(sock)
        engine = Engine()
        sock.bind(("br0", 0x800))
        os.setgroups([])
        os.setgid(65534)
        os.setuid(65534)
        sock.settimeout(0.35)
        until = time.monotonic() + seconds
        count = 0

        def packets():
            nonlocal count
            while time.monotonic() < until and count < MAX_PACKETS:
                try:
                    packet = sock.recv(MAX_LEN)
                except socket.timeout:
                    continue
                count += 1
                yield packet

        result = scan(keys, clients, engine, packets())
        _, dropped = struct.unpack("=II", sock.getsockopt(263, 6, 8))
        if dropped or count >= MAX_PACKETS:
            return {"status": "incomplete"}
        return result
