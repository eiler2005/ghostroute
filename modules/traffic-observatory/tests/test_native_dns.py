"""Compare native offline evidence with the guarded DNS reference."""
import os
import sys
from pathlib import Path
import runpy
import struct
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
REFERENCE = runpy.run_path(str(ROOT / "router/lan-dns-answers.py"))
LEASE = "0 02:00:00:00:00:01 192.168.0.2 * *\n"
MAC = bytes.fromhex("020000000001")
CLIENT = bytes([192, 168, 0, 2])
LOCAL = bytes([192, 168, 0, 1])
PUBLIC = bytes([8, 8, 8, 8])
NAME = b"\x03WWW\x07example\x07invalid\0"
POINTER = b"\xc0\x0c"


def rr(ttl, ip=PUBLIC, owner=POINTER, kind=1):
    return owner + struct.pack("!HHIH", kind, 1, ttl, len(ip)) + ip


def packet(reply, name=NAME, records=(), ident=5, resolver=LOCAL, port=1200):
    dns = struct.pack("!6H", ident, 0x8180 if reply else 0x0100, 1, len(records), 0, 0)
    dns += name + b"\0\1\0\1" + b"".join(records)
    src, dst = (resolver, CLIENT) if reply else (CLIENT, resolver)
    sport, dport = (53, port) if reply else (port, 53)
    return (struct.pack("!BBHHHBBH4s4s", 0x45, 0, 28 + len(dns), 0, 0, 64, 17, 0, src, dst)
            + struct.pack("!4H", sport, dport, 8 + len(dns), 0) + dns)


def exchange(records, **kwargs):
    return [(1001, 0, MAC, packet(False, **kwargs)),
            (1002, 4, MAC, packet(True, records=records, **kwargs))]


def compare(binary, trace, initial=LEASE, final=LEASE):
    directory = binary.parent
    before, after = directory / "before", directory / "after"
    before.write_text(initial)
    after.write_text(final)
    leases = REFERENCE["lease_map"](initial.splitlines(), 1000, 293)
    end = REFERENCE["lease_map"](final.splitlines(), 1293, 0)
    events, pending = set(), {}
    stream = bytearray()
    for now, direction, mac, frame in trace:
        events.update(REFERENCE["consume"](frame, direction, mac, LOCAL, leases, pending, now))
        stream.extend(f"{now} {direction} {len(frame)}\n".encode() + mac + frame)
    path = str(directory / "reference")
    for suffix in ("", ".lock"):
        Path(path + suffix).unlink(missing_ok=True)
    REFERENCE["publish_observations"](path, events, 1000, 1293, leases, end)
    expected = Path(path).read_bytes()
    output = directory / "lan-dns-shadow.tsv"
    output.unlink(missing_ok=True)
    subprocess.run([binary, before, after], input=stream, cwd=directory, check=True)
    actual = output.read_bytes()
    assert actual == expected, (actual, expected)
    assert output.stat().st_mode & 0o777 == 0o600
    assert not (directory / "lan-dns-shadow.tsv.tmp").exists()
    return expected


def main():
    with tempfile.TemporaryDirectory() as directory:
        binary = Path(directory) / "fixture"
        policy = Path(directory) / "policy"
        subprocess.run([os.environ.get("CC", "cc"), "-std=c11", "-Wall", "-Wextra", "-Werror",
                        "-O2", ROOT / "tests/test_native_shadow.c", "-o", policy], check=True)
        subprocess.run([policy], check=True)
        subprocess.run([os.environ.get("CC", "cc"), "-std=c11", "-Wall", "-Wextra", "-Werror",
                        "-O2", ROOT / "tests/test_native_dns.c", "-o", binary], check=True)
        normal = exchange([rr(900)])
        assert compare(binary, normal).endswith(b"|600\n")
        assert compare(binary, normal + exchange([rr(0)])).endswith(b"|0\n")
        assert compare(binary, exchange([rr(40), rr(17, bytes([9, 9, 9, 9]))])).count(b"|17\n") == 2
        cname = rr(15, b"\x03cdn\xc0\x10", kind=5)
        assert compare(binary, exchange([cname, rr(90, owner=b"\xc0\x31")])).endswith(b"|15\n")
        cycle = rr(15, POINTER, owner=b"\xc0\x31", kind=5)
        assert not compare(binary, exchange([cname, cycle, rr(4, b"\x03api\xc0\x10", kind=5),
                                             rr(90, owner=b"\x03api\xc0\x10")]))
        assert not compare(binary, normal, final=LEASE.replace("01 ", "02 "))
        assert not compare(binary, normal, final=LEASE * 2)
        assert not compare(binary, normal, initial=LEASE.replace("0 ", "293 ") + LEASE.replace(".2 ", ".3 "))
        assert compare(binary, normal, initial=LEASE.replace("0 ", "294 "))
        assert not compare(binary, normal, final="1" + LEASE[1:] + LEASE)
        assert not compare(binary, [normal[1], normal[0]])
        assert not compare(binary, [(1001, 0, bytes(6), normal[0][-1]), normal[1]])
        assert not compare(binary, [normal[0], (1011.01, *normal[1][1:])])
        assert compare(binary, [normal[0], (1011, *normal[1][1:])])
        other = exchange([rr(4)], name=NAME.replace(b"WWW", b"api"))
        assert not compare(binary, [normal[0], other[0], normal[1], other[1]])
        parallel = exchange([rr(4)], resolver=PUBLIC)
        assert compare(binary, [normal[0], parallel[0], normal[1], parallel[1]]).endswith(b"|4\n")
        for record in (rr(5, CLIENT), rr(5, bytes([224, 0, 0, 1])), rr(5, owner=b"\xc0\x00"),
                       rr(5, owner=b"\xc0\x25"), rr(5, owner=b"\xc0\xff"), rr(2**31),
                       rr(10, kind=28), rr(1, kind=5), rr(1, owner=b"\x03cdn\xc0\x10")):
            assert not compare(binary, exchange([record]))
        for frame in (normal[0][-1], normal[1][-1]):
            trace = [(1001, 0, MAC, frame[:n]) for n in range(len(frame))]
            for offset in range(len(frame)):
                mutated = bytearray(frame)
                mutated[offset] ^= 0xff
                trace.extend([normal[0], (1002, 4, MAC, bytes(mutated))])
            compare(binary, trace)
        if sys.version_info >= (3, 13):
            for last in (8, 9, 10, 11, 170, 255):
                compare(binary, exchange([rr(10, bytes([192, 0, 0, last]))]))
        compare(binary, [normal[0]] * 256 + [normal[1]])
        for trace in ([normal[0]] * 40001,
                      [(1001, 0, MAC, packet(False, ident=i)) for i in range(6001)]):
            output = binary.parent / "lan-dns-shadow.tsv"
            output.unlink(missing_ok=True)
            stream = b"".join(f"{t} {d} {len(p)}\n".encode() + m + p for t, d, m, p in trace)
            result = subprocess.run([binary, "before", "after"], input=stream, cwd=binary.parent)
            assert result.returncode == 4 and not output.exists()
        print("Native DNS fixture parity passed")


if __name__ == "__main__":
    main()
