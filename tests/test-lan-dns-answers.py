#!/usr/bin/env python3
"""Synthetic DNS datagrams and an offline interpreter for the narrow cBPF filter."""
import ctypes
import importlib.util
import os
from pathlib import Path
import runpy
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

path = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/router/lan-dns-answers.py"
spec = importlib.util.spec_from_file_location("dns", path)
dns = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dns)

CLIENT = "192.0.2.10"
LOCAL = socket.inet_aton("192.0.2.1")
MAC = bytes.fromhex("020000000001")
ANSWER = struct.pack("!I", 0x08080808)
QUESTION = b"\x03CDN\x07example\x07invalid\0\0\1\0\1"
PTR = b"\xc0\x0c"


def rr(owner=PTR, value=ANSWER, ttl=20, kind=1):
    return owner + struct.pack("!HHIH", kind, 1, ttl, len(value)) + value


def packet(answers=(), question=QUESTION, client=CLIENT, port=15200, ident=17, flags=None, extra=b"", resolver=LOCAL):
    reply = bool(answers)
    if flags is None:
        flags = 0x8180 if reply else 0x0100
    data = struct.pack("!6H", ident, flags, 1, len(answers), 0, bool(extra))
    data += question + b"".join(answers) + extra
    src, dst = socket.inet_aton(client), resolver
    sport, dport = port, 53
    if reply:
        src, dst, sport, dport = dst, src, dport, sport
    ip = b"\x45\0" + struct.pack("!H", 28 + len(data)) + bytes(5) + b"\x11\0\0"
    return ip + src + dst + struct.pack("!HHHH", sport, dport, 8 + len(data), 0) + data


class Exchange(unittest.TestCase):
    def test_packet_loss_before_or_after_checkpoint_does_not_create_a_full_span(self):
        deadline = 1000
        prefix = deadline - (dns.CAPTURE_END - dns.PREFIX_END)
        addr = lambda direction: ("fixture", 0, direction, 0, MAC)
        for earlier, later in ((0, 0), (1, 0), (0, 1)):
            with self.subTest(earlier=earlier, later=later), \
                    patch.object(socket, 'AF_PACKET', 17, create=True), patch.object(socket, 'socket') as create, \
                    patch.object(dns.fcntl, 'ioctl', return_value=bytes(20) + LOCAL), patch.object(dns, 'dns_filter'), \
                    patch.object(dns, 'time') as clock, patch.object(dns, 'flush', False):
                sock = create.return_value.__enter__.return_value
                sock.recvfrom.side_effect = [(packet(), addr(dns.HOST)), (packet([rr()]), addr(dns.OUTGOING)), socket.timeout()]
                sock.getsockopt.side_effect = [struct.pack("=II", 2, earlier), struct.pack("=II", 0, later)]
                clock.monotonic.side_effect = [10, 10, 11, 11, prefix, prefix, deadline]
                clock.time.side_effect = [1000, 1001]
                captured, stats = [], {}
                def collect():
                    return dns.observe({CLIENT: MAC}, deadline, check=lambda: None, stats=stats,
                                       checkpoint=lambda events, leases: captured.append(set(events)))
                if earlier or later:
                    with self.assertRaisesRegex(dns.GuardStopped, "kernel_drops"):
                        collect()
                else:
                    self.assertEqual(collect(), captured[0])
                self.assertEqual(stats["packets"], 2)
                self.assertEqual(len(captured), 0 if earlier else 1)
                if captured:
                    self.assertEqual(captured[0], {(1001, CLIENT, socket.inet_ntoa(ANSWER), "cdn.example.invalid", 20)})
                if later:
                    self.assertEqual(stats["loss_reason"], "kernel_drops")

    def test_guarded_command_requires_slot_deadline_and_releases_lock(self):
        with patch.object(dns, 'LAB', False), patch.object(dns, 'OWNER', os.geteuid()), \
                patch.object(dns, 'directory_fd', side_effect=[11, 12]) as directory, \
                patch.object(dns, 'os', wraps=os) as operating, patch.object(dns, 'time') as clock, \
                patch.object(dns, 'signal'), patch.object(dns.fcntl, 'flock'), patch.object(dns, 'GuardedDNS') as guard:
            operating.environ = {}
            operating.close.side_effect = lambda _: None
            operating.nice.side_effect = lambda _: None
            clock.time.return_value = 361
            self.assertEqual(dns.guarded_main(), 1)
            operating.environ["GHOSTROUTE_EVIDENCE_DEADLINE"] = str(360 + dns.CAPTURE_END)
            clock.time.return_value = 386
            self.assertEqual(dns.guarded_main(), 1)
            directory.assert_not_called()
            clock.time.return_value = 361
            guard.return_value.run.return_value = 0
            self.assertEqual(dns.guarded_main(), 0)
            guard.assert_called_once_with(360, preflight=None)
            self.assertEqual([call.args for call in operating.close.call_args_list], [(12,), (11,)])

            guard.reset_mock()
            directory.side_effect = [13, 14]
            operating.environ["GHOSTROUTE_DNS_PREFLIGHT"] = "360:204800"
            self.assertEqual(dns.guarded_main(), 0)
            guard.assert_called_once_with(360, preflight="360:204800")

    def test_idle_imports(self):
        probe = """
import runpy, sys
before = set(sys.modules)
runpy.run_path(sys.argv[1])
import json
loaded = {"socket", "ipaddress", "hashlib"} & (set(sys.modules) - before)
assert not loaded, loaded
"""
        subprocess.run([sys.executable, "-I", "-S", "-B", "-c", probe, str(path)], check=True)

    def setUp(self):
        self.pending = {}

    def feed(self, data, reply=False, now=1000, mac=MAC):
        return dns.consume(data, dns.OUTGOING if reply else dns.HOST, mac, LOCAL,
                           {CLIENT: MAC}, self.pending, now)

    def test_compressed_cname_retains_original_question_and_shortest_ttl(self):
        opt = b"\0" + struct.pack("!HHIH", 41, 1232, 0, 0)
        self.assertFalse(self.feed(packet(extra=opt)))
        # "edge.example.invalid" uses the suffix from the question. The A
        # owner is itself compressed to the CNAME's earlier RDATA offset.
        cname = rr(value=b"\x04edge\xc0\x10", ttl=15, kind=5)
        owner = struct.pack("!H", 0xc000 | (12 + len(QUESTION) + 12))
        data = packet([cname, rr(owner)], extra=opt)
        self.assertEqual(self.feed(data, True, 1001),
                         [(1001, CLIENT, socket.inet_ntoa(ANSWER), "cdn.example.invalid", 15)])
        self.assertFalse(self.feed(data, True, 1001))

    def test_capped_ttl_no_additional_addresses(self):
        self.feed(packet())
        data = packet([rr(ttl=7200)], extra=rr(value=struct.pack("!I", 0x01010101)))
        self.assertEqual(self.feed(data, True), [(1000, CLIENT, socket.inet_ntoa(ANSWER), "cdn.example.invalid", 600)])

    def test_lab_lifetime_is_shortest_across_aliases_and_the_whole_address_set(self):
        first = b"\x04edge\xc0\x10"
        second = b"\x05media\xc0\x10"
        with patch.object(dns, "LAB", True):
            for alias, ttl, other, expected in ((900, 2000, 3600, 900), (5000, 7200, 8000, 3600),
                                                 (3600, 3500, 2, 2), (3500, 0, 8000, 0)):
                self.feed(packet())
                reply = packet([rr(value=first, ttl=7200, kind=5),
                                rr(first, second, alias, 5), rr(second, ttl=ttl),
                                rr(second, struct.pack("!I", 0x01010101), other)])
                self.assertEqual([row[-1] for row in self.feed(reply, True)], [expected, expected])
            self.feed(packet())
            reply = packet([rr(ttl=2400), rr(value=LOCAL, ttl=20)])
            self.assertEqual(self.feed(reply, True), [
                (1000, CLIENT, socket.inet_ntoa(ANSWER), "cdn.example.invalid", 20)])

    def test_lab_flag_requires_fixed_state_and_allows_larger_ttl_only_in_lab(self):
        lab = "/tmp/ghostroute-lab"
        data = packet([rr(ttl=3601)])[28:]
        self.assertEqual(dns.parse_dns(data, True)[2][0][1], 600)
        with patch.dict(os.environ, {"GHOSTROUTE_LAB_STATE": lab + "/state"}), \
                patch.object(os, "getcwd", return_value=lab):
            scope = runpy.run_path(str(path))
            self.assertEqual(scope["parse_dns"](data, True)[2][0][1], 3600)
            os.environ["GHOSTROUTE_LAB_STATE"] = lab
            with self.assertRaises(SystemExit):
                runpy.run_path(str(path))

    def test_lab_only_sidecar_uses_stable_mac_and_does_not_extend_normal_feed(self):
        with tempfile.TemporaryDirectory() as folder:
            normal = Path(folder) / "lan-dns-answers.tsv"
            extended = Path(folder) / "lan-dns-lifetimes.tsv"
            leases = {CLIENT: MAC, "192.0.2.11": MAC}
            final = {CLIENT: MAC, "192.0.2.11": bytes(6)}
            rows = {(stamp, ip, socket.inet_ntoa(ANSWER), "cdn.example.invalid", ttl)
                    for ip in leases for stamp, ttl in ((1000, 0), (1010, 10), (1020, 3500))}
            dns.publish_observations(str(normal), rows, 1000, 1200, leases, final)
            self.assertFalse(extended.exists())
            expected = normal.read_bytes()
            self.assertEqual([line.split("|")[4] for line in normal.read_text().splitlines()], ["0", "10", "600"])
            with patch.object(dns, "LAB", True):
                dns.publish_observations(str(normal), rows, 1000, 1200, leases, final)
            self.assertEqual(normal.read_bytes(), expected)
            self.assertEqual(extended.stat().st_mode & 0o777, 0o600)
            self.assertEqual(extended.read_text().splitlines(), [
                f"{stamp}|{CLIENT}|{socket.inet_ntoa(ANSWER)}|cdn.example.invalid|{ttl}|{MAC.hex()}"
                for stamp, ttl in ((1000, 0), (1010, 10), (1020, 3500))])

    def test_lab_history_continuity_expiry_and_reassignment(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "lan-dns-lifetimes.tsv"
            peer = socket.inet_ntoa(ANSWER)
            for gap, mac, keep in [(0, MAC, True), (30, MAC, True), (31, MAC, False),
                                   (-1, MAC, False), (10, bytes(6), False)]:
                target.write_text("".join(
                    f"{when}|{CLIENT}|{peer}|old.invalid|{ttl}|{mac.hex()}\n"
                    for when, ttl in ((1399, 20), (1400, 1000), (1400, 0), (4650, 150))))
                os.utime(target, (4700 - gap, 4700 - gap))
                dns.publish_lifetimes(str(target), {(4800, CLIENT, peer, "new.invalid", 720)},
                                      4700, 5000, {CLIENT: MAC})
                previous = [f"1400|{CLIENT}|{peer}|old.invalid|0|{MAC.hex()}",
                            f"4650|{CLIENT}|{peer}|old.invalid|150|{MAC.hex()}"] if keep else []
                self.assertEqual(target.read_text().splitlines(),
                                 previous + [f"4800|{CLIENT}|{peer}|new.invalid|720|{MAC.hex()}"])

    def test_lab_history_never_reuses_malformed_or_partial_records(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "lan-dns-lifetimes.tsv"
            base = f"1000|{CLIENT}|{socket.inet_ntoa(ANSWER)}|cdn.example.invalid|720|{MAC.hex()}\n"
            for record in [base[:-1], base.replace("720", "3601"), base.replace("720", "-1"),
                           base.replace("cdn", "a" * 300), base.replace(MAC.hex(), "bad")]:
                target.write_text(record)
                os.utime(target, (1010, 1010))
                with self.assertRaises(ValueError):
                    dns.publish_lifetimes(str(target), set(), 1020, 1300, {CLIENT: MAC})
            target.unlink()
            with patch.object(dns, "HISTORY", 1):
                rows = {(stamp, CLIENT, socket.inet_ntoa(ANSWER), "cdn.example.invalid", 3600)
                        for stamp in (1060, 1100)}
                dns.publish_lifetimes(str(target), rows, 1020, 1300, {CLIENT: MAC})
                self.assertEqual(target.read_bytes(), b"")

    def test_lab_history_at_capacity_keeps_only_the_same_lease(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "lan-dns-lifetimes.tsv"
            peer = socket.inet_ntoa(ANSWER)
            with target.open("w") as out:
                for index in range(dns.HISTORY):
                    print(1000, CLIENT, peer, f"cdn{index}.example.invalid", 3600,
                          MAC.hex(), sep="|", file=out)
            os.utime(target, (1010, 1010))
            dns.publish_lifetimes(str(target), set(), 1020, 1300, {CLIENT: MAC})
            with target.open() as actual:
                self.assertEqual(sum(1 for _ in actual), dns.HISTORY)
            os.utime(target, (1300, 1300))
            dns.publish_lifetimes(str(target), set(), 1320, 1600, {CLIENT: bytes(6)})
            self.assertEqual(target.read_bytes(), b"")

    def test_reject_foreign_clients_wrong_ids_ambiguous_names_and_stale_answers(self):
        other = QUESTION.replace(b"CDN", b"api")
        for data in [packet([rr()], ident=99), packet([rr()], port=32000), packet([rr()], question=other),
                     packet([rr()], client="192.0.2.11"), packet([rr()], flags=0x8380),
                     packet([rr()], flags=0x8183), packet([rr()], flags=0x0100)]:
            self.feed(packet())
            self.assertFalse(self.feed(data, True))
        for when in (999, 1011):
            self.feed(packet())
            self.assertFalse(self.feed(packet([rr()]), True, when))
        self.feed(packet())
        self.feed(packet(question=other))
        self.assertFalse(self.feed(packet([rr()]), True))
        self.feed(packet(), mac=bytes(6))
        self.assertFalse(self.feed(packet([rr()]), True))

    def test_public_dns_requires_same_resolver_transaction_and_lease(self):
        resolver = struct.pack("!I", 0x01010101)
        other = QUESTION.replace(b"CDN", b"api")
        self.feed(packet(resolver=resolver))
        self.assertFalse(self.feed(packet([rr()]), True))
        self.assertFalse(self.feed(packet([rr()], resolver=ANSWER), True))
        self.feed(packet(question=other))
        self.assertEqual(self.feed(packet([rr()], resolver=resolver), True, 1002),
                         [(1002, CLIENT, socket.inet_ntoa(ANSWER), "cdn.example.invalid", 20)])
        self.assertEqual(self.feed(packet([rr()], question=other), True, 1002)[0][3], "api.example.invalid")
        self.feed(packet(resolver=resolver), mac=bytes(6))
        self.assertFalse(self.feed(packet([rr()], resolver=resolver), True))
        self.feed(packet(resolver=resolver))
        self.assertFalse(self.feed(packet([rr()], resolver=resolver), True, 1011))

    def test_non_router_local_special_and_multicast_resolvers_are_ignored(self):
        for addr in ("192.0.2.2", "127.0.0.1", "169.254.1.1", "224.0.0.1", "255.255.255.255"):
            resolver = socket.inet_aton(addr)
            self.feed(packet(resolver=resolver))
            self.assertFalse(self.pending)
            self.assertFalse(self.feed(packet([rr()], resolver=resolver), True))

    def test_bad_chain_or_truncation_cannot_publish_partial_answers(self):
        for records in [[rr(ttl=2**31)], [rr(value=PTR, kind=5), rr()],
                        [rr(value=b"\xff\xff", kind=5)], [rr(owner=b"\xc0\x0d")],
                        [rr(), rr(owner=b"\x03bad\xc0\x10")], [rr(), rr(value=b"\x00")],
                        [rr(value=b"\x03bad\xc0\x10", kind=5), rr()],
                        [rr(value=LOCAL)], [rr()] * 97]:
            self.feed(packet())
            self.assertFalse(self.feed(packet(records), True))
        response = packet([rr()])
        for end in range(40, len(response)):
            self.feed(packet())
            data = bytearray(response[:end])
            struct.pack_into("!H", data, 2, end)
            struct.pack_into("!H", data, 24, end - 20)
            self.assertFalse(self.feed(data, True))

    def test_duration_epoch_static_and_reassigned_leases(self):
        now = 1800000000
        for lifetime in (0, 3600, now + 600):
            row = f"{lifetime} {MAC.hex(':')} {CLIENT}"
            self.assertEqual(dns.lease_map([row], now, 300), {CLIENT: MAC})
            self.assertEqual(dns.lease_map([row, row], now, 300), {})
        for lifetime in (60, 300, now - 1, now + 300):
            row = f"{lifetime} {MAC.hex(':')} {CLIENT}"
            self.assertFalse(dns.lease_map([row], now, 300))
        with tempfile.TemporaryDirectory() as folder:
            target = str(Path(folder) / "answers.tsv")
            dns.publish(target, {(now, CLIENT, socket.inet_ntoa(ANSWER), "cdn.example.invalid", 600)}, now, {CLIENT: MAC})
            dns.publish(target, set(), now + 300, {})
            self.assertEqual(Path(target).read_bytes(), b"")

    def test_wire_history_requires_the_same_lease_across_batches(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "lan-dns-answers.tsv"
            remote = socket.inet_ntoa(ANSWER)
            other = "192.0.2.11"
            previous = {CLIENT: MAC, other: bytes.fromhex("020000000002")}
            current = {**previous, CLIENT: bytes.fromhex("020000000003")}
            rows = {(990, ip, remote, "before.invalid", 600) for ip in previous}
            dns.publish_observations(str(target), rows, 750, 1000, previous, previous)
            dns.publish_observations(str(target), {(1050, CLIENT, remote, "after.invalid", 600)},
                                     1010, 1300, current, current)
            self.assertEqual(target.read_text().splitlines(), [
                f"990|{other}|{remote}|before.invalid|600",
                f"1050|{CLIENT}|{remote}|after.invalid|600"])
            marker = Path(str(target) + ".lock")
            self.assertEqual(marker.stat().st_mode & 0o777, 0o600)
            self.assertEqual(set(os.listdir(folder)), {target.name, marker.name})
            for value in (CLIENT.encode(), MAC.hex().encode(), b"invalid"):
                self.assertNotIn(value, marker.read_bytes())

    def test_wire_history_without_matching_publication_metadata_is_not_reused(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "lan-dns-answers.tsv"
            marker = Path(str(target) + ".lock")
            stable = {CLIENT: MAC}
            remote = socket.inet_ntoa(ANSWER)
            for state in ("missing", "corrupt", "replaced"):
                dns.publish_observations(str(target), {(980, CLIENT, remote, "old.invalid", 600)},
                                         750, 1000, stable, stable)
                if state == "missing":
                    marker.unlink()
                elif state == "corrupt":
                    marker.write_bytes(b"partial")
                else:
                    replacement = target.with_suffix(".new")
                    replacement.write_bytes(target.read_bytes())
                    os.replace(replacement, target)
                dns.publish_observations(str(target), set(), 1010, 1300, stable, stable)
                self.assertEqual(target.read_bytes(), b"", state)

    def test_interrupted_lease_change_cannot_authorize_the_old_file(self):
        remote = socket.inet_ntoa(ANSWER)
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "lan-dns-answers.tsv"
            original = {CLIENT: MAC}
            new = {CLIENT: bytes.fromhex("020000000003")}
            rows = {(990, CLIENT, remote, "before.invalid", 600)}
            dns.publish_observations(str(target), rows, 750, 1000, original, original)
            with patch.object(dns.os, "replace", side_effect=OSError), self.assertRaises(OSError):
                dns.publish_observations(str(target), {(1050, CLIENT, remote, "after.invalid", 600)},
                                         1010, 1300, new, new)
            self.assertIn("before.invalid", target.read_text())
            dns.publish_observations(str(target), set(), 1310, 1600, new, new)
            self.assertEqual(target.read_bytes(), b"")

    def test_expiry_and_bound_preserve_complete_sets_only(self):
        with tempfile.TemporaryDirectory() as folder:
            target = str(Path(folder) / "answers.tsv")
            def answer(when):
                return (when, CLIENT, socket.inet_ntoa(ANSWER), "cdn.example.invalid", 60)
            dns.publish(target, {answer(399), answer(400)}, 350, {CLIENT: MAC})
            dns.publish(target, {answer(1010)}, 1000, {CLIENT: MAC})
            self.assertEqual(Path(target).stat().st_mode & 0o777, 0o600)
            self.assertEqual(Path(target).read_text().splitlines(),
                             ["|".join(map(str, answer(t))) for t in (400, 1010)])
            with patch.object(dns, "HISTORY", 2):
                dns.publish(target, {answer(1020), answer(1021)}, 1010, {CLIENT: MAC})
            self.assertEqual(Path(target).read_bytes(), b"")

    def test_expired_answer_still_vetoes_a_duplicate_log_line_next_tick(self):
        bindings = runpy.run_path(str(path.with_name("lan-flow-events.py")))["bindings"]
        with tempfile.TemporaryDirectory() as folder:
            target = str(Path(folder) / "lan-dns-answers.tsv")
            remote = socket.inet_ntoa(ANSWER)
            host = "cdn.example.invalid"
            dns.publish(target, {(980, CLIENT, remote, host, ttl) for ttl in (20, 200)}, 750, {CLIENT: MAC})
            dns.publish(target, set(), 1050, {CLIENT: MAC})
            log = Path(folder) / "dns-query-facts.tsv"
            stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(980))
            log.write_text(f"{stamp}|{CLIENT}|{host}|A|{remote}|answer|fixture|ok|source_seconds\n")
            events = Path(folder) / "events"
            events.write_text("".join(
                f"{CLIENT}|{remote}|443|tcp|{sport}|open|000000aa|{birth}\n"
                for sport, birth in [(15001, 999), (15002, 1000), (15003, 1070)]))
            hosts = str(Path(folder) / "lan-flow-hosts.tsv")
            rows = list(bindings(str(events), str(log), hosts, 1100))
            self.assertEqual([row[8:10] for row in rows], [(host, "dns_answer"), ("", "expired"), ("", "expired")])

    def test_zero_ttl_veto_requires_verified_response_peer_name_and_one_second(self):
        bindings = runpy.run_path(str(path.with_name("lan-flow-events.py")))["bindings"]
        remote = socket.inet_ntoa(ANSWER)
        name = "cdn.example.invalid"
        cname = rr(value=b"\x04edge\xc0\x10", ttl=0, kind=5)
        for records in ([rr(ttl=0)], [cname, rr(owner=b"\x04edge\xc0\x10")]):
            self.assertFalse(self.feed(packet(records), True))
            self.feed(packet())
            proof = self.feed(packet(records), True)
            self.assertEqual(proof, [(1000, CLIENT, remote, name, 0)])
        with tempfile.TemporaryDirectory() as folder:
            target = str(Path(folder) / "lan-dns-answers.tsv")
            hosts = str(Path(folder) / "lan-flow-hosts.tsv")
            log = Path(folder) / "dns-query-facts.tsv"
            events = Path(folder) / "events"
            dns.publish(target, set(proof), 950, {CLIENT: MAC})

            def result(stamp, client=CLIENT, ip=remote, domain=name, born=1010):
                ts = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(stamp))
                ts += ".500Z" if stamp % 1 else "Z"
                log.write_text(f"{ts}|{client}|{domain}|A|{ip}|answer|fixture|ok|source_timestamp\n")
                events.write_text(f"{client}|{ip}|443|udp|15200|open|000000aa|{born}\n")
                return next(bindings(str(events), str(log), hosts, 1100))[8:10]

            for stamp in (999, 999.5, 1000, 1000.5, 1001):
                self.assertEqual(result(stamp), ("", "expired"))
            self.assertEqual(result(999, born=999), ("", "expired"))
            self.assertEqual(result(1000, born=1000), ("", "expired"))
            self.assertEqual(result(998.5), (name, "dns_answer"))
            self.assertEqual(result(1001.5), (name, "dns_answer"))
            self.assertEqual(result(1000, client="192.0.2.11"), (name, "dns_answer"))
            self.assertEqual(result(1000, ip="198.51.100.11"), (name, "dns_answer"))
            self.assertEqual(result(1000, domain="other.invalid"), ("other.invalid", "dns_answer"))


class Filter(unittest.TestCase):
    def setsockopt(self, level, option, argument):
        self.assertEqual((level, option), (socket.SOL_SOCKET, 26))
        size, pointer = struct.unpack("@HP", argument)
        self.program = list(struct.iter_unpack("=HBBI", ctypes.string_at(pointer, size * 8)))

    def apply(self, packet, direction, protocol=0x0800):
        pos = value = 0
        while pos < len(self.program):
            op, yes, no, arg = self.program[pos]
            pos += 1
            if op == 0x20 and arg in (0xfffff000, 0xfffff004):
                value = protocol if arg == 0xfffff000 else direction
            elif op in (0x20, 0x28, 0x30):
                width = {0x20: 4, 0x28: 2, 0x30: 1}[op]
                value = int.from_bytes(packet[arg:arg+width], "big")
            elif op in (0x15, 0x45):
                matched = value == arg if op == 0x15 else value & arg
                pos += yes if matched else no
            elif op == 6:
                return arg
            else:
                self.fail("unexpected instruction")
        self.fail("filter did not terminate")

    def test_only_lan_questions_and_outgoing_replies_pass(self):
        dns.dns_filter(self)
        for data, direction in [(packet(), dns.HOST), (packet([rr()]), dns.OUTGOING),
                                (packet(resolver=ANSWER), dns.HOST),
                                (packet([rr()], resolver=ANSWER), dns.OUTGOING)]:
            self.assertEqual(self.apply(data, direction), dns.MAX_PACKET)
            self.assertFalse(self.apply(data, direction, 0x86dd))
            for other in (0, 1, 2, 3, 4):
                if direction != other:
                    self.assertFalse(self.apply(data, other))
            for offset in (0, 6, 9, 30, 20 if direction else 22):
                altered = bytearray(data)
                altered[offset] ^= 0x80 if offset == 30 else 1
                self.assertFalse(self.apply(altered, direction))

    def test_no_unfiltered_fallback_or_partial_output_after_drops(self):
        with patch.object(socket, "AF_PACKET", 17, create=True), patch.object(socket, "socket") as factory, \
                patch.object(dns.fcntl, "ioctl", return_value=bytes(20) + LOCAL):
            sock = factory.return_value.__enter__.return_value
            sock.setsockopt.side_effect = OSError("filter unavailable")
            with self.assertRaises(OSError):
                dns.observe({CLIENT: MAC}, 0)
            factory.assert_called_once_with(17, socket.SOCK_DGRAM, 0)
            sock.bind.assert_not_called()
            sock.setsockopt.side_effect = None
            sock.getsockopt.return_value = struct.pack("=II", 20, 1)
            with self.assertRaises(ValueError):
                dns.observe({CLIENT: MAC}, 0)
            sock.bind.assert_called_once_with(("br0", 3))


if __name__ == "__main__":
    unittest.main()
