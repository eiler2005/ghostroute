#!/usr/bin/env python3
"""Offline tests for the optional TCP shadow and its conntrack join."""

import errno
import ipaddress
import json
import os
import runpy
import socket
import ssl
import stat
import struct
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch


ROUTER = Path(__file__).resolve().parents[1] / "router"
SHADOW = runpy.run_path(str(ROUTER / "lan-tcp-shadow.py"))
EVENTS = runpy.run_path(str(ROUTER / "lan-flow-events.py"))
HOSTS = runpy.run_path(str(ROUTER / "lan-flow-hosts.py"))
EPOCH = 1770000060
BORN = EPOCH + 12
END = EPOCH + 295
CLIENT = "192.0.2.17"
REMOTE = "198.51.100.10"
KEY = (CLIENT, REMOTE, 443, "tcp", 51985)
MAC = bytes.fromhex("020000000017")
LEASES = {CLIENT: MAC}
NAME = "seen.example.invalid"
IDENT = "1234abcd"


def setUpModule():
    original = ipaddress.IPv4Address.is_global
    override = patch.object(ipaddress.IPv4Address, "is_global",
                            property(lambda ip: str(ip) == REMOTE or original.fget(ip)))
    override.start()
    unittest.addModuleCleanup(override.stop)


def observation(stamp=BORN, name=NAME, source="tls", key=KEY):
    return stamp, *key, name, source


def attr(kind, body):
    size = 4 + len(body)
    return struct.pack("=HH", size, kind) + body + b"\0" * ((-size) % 4)


def message(kind, body=b"", flags=0):
    return EVENTS["MESSAGE"].pack(16 + len(body), kind, flags, 0, 0) + body


def conntrack_new(ident=IDENT):
    ips = attr(1, socket.inet_aton(CLIENT)) + attr(2, socket.inet_aton(REMOTE))
    proto = attr(1, b"\x06") + attr(2, struct.pack("!H", KEY[4])) + attr(3, struct.pack("!H", KEY[2]))
    fields = attr(1, attr(1, ips) + attr(2, proto)) + attr(12, bytes.fromhex(ident))
    return message(EVENTS["NEW"], b"\x02\0\0\0" + fields, EVENTS["CREATE"])


def tls_packet():
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    encrypted = ssl.MemoryBIO()
    tls = context.wrap_bio(ssl.MemoryBIO(), encrypted, server_hostname=NAME)
    try:
        tls.do_handshake()
    except ssl.SSLWantReadError:
        pass
    hello = encrypted.read()
    ip = struct.pack(
        "!BBHHHBBH4s4s", 0x45, 0, 40 + len(hello), 0, 0, 64, 6, 0,
        socket.inet_aton(CLIENT), socket.inet_aton(REMOTE),
    )
    tcp = struct.pack("!HHIIBBHHH", KEY[4], KEY[2], 100, 0, 0x50, 0x18, 4096, 0, 0)
    return ip + tcp + hello


class MatchTests(unittest.TestCase):
    def test_interleaved_plan_uses_only_one_observer_per_slot(self):
        plan = f"cycle {EPOCH} 60 0 5555".encode()
        schedule = SHADOW["schedule"]
        for i in range(60):
            self.assertEqual(schedule(plan, EPOCH + 300*i, 5555 + 300*i),
                             (EPOCH, EPOCH + 18000, 0, ("udp", "tcp", "dns", "udp", "tcp")[i % 5]))
        day = f"cycle {EPOCH} 288 0 5555".encode()
        modes = [schedule(day, EPOCH + 300*i, 5555 + 300*i)[3] for i in range(288)]
        self.assertEqual([modes.count(k) for k in ("udp", "tcp", "dns")], [115, 115, 58])
        self.assertEqual(modes[-1], "dns")
        for cfg, offset, drift in ((day, 86400, 0), (day.replace(b" 288 ", b" 289 "), 0, 0),
                                   (plan, 18000, 0), (plan, -300, 0), (plan, 300, 6),
                                   (plan.replace(b" 60 ", b" 48 "), 0, 0)):
            with self.assertRaises(ValueError):
                schedule(cfg, EPOCH + offset, 5555 + offset + drift)


    def test_paired_day_partitions_and_stops(self):
        plan = f"paired {EPOCH} 288 0 5555".encode()
        schedule = SHADOW["schedule"]
        modes = [schedule(plan, EPOCH + 300*i, 5555 + 300*i)[3] for i in range(288)]
        self.assertEqual(modes, ["dns", "tcp"] * 144)
        for cfg, offset, drift in ((plan, 86400, 0), (plan.replace(b" 288 ", b" 60 "), 0, 0),
                                   (plan, -300, 0), (plan, 300, 6)):
            with self.assertRaises(ValueError):
                schedule(cfg, EPOCH + offset, 5555 + offset + drift)

    def test_exact_stream_matches_real_bindings_and_netlink_parser(self):
        flows = {}
        observe = EVENTS["observe"]
        with patch.dict(observe.__globals__, {"time": SimpleNamespace(time=lambda: BORN)}):
            observe(conntrack_new(), LEASES, flows)
            self.assertEqual(flows, {KEY: ("open", IDENT, BORN)})
            rows, conflicts = SHADOW["matched"](flows, [observation()], LEASES, LEASES, EPOCH, END)
            self.assertEqual(conflicts, 0)
            self.assertEqual(len(rows), 1)
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                events, dns, hosts = [root / item for item in ("events", "dns", "hosts")]
                events.write_text("|".join(map(str, (*KEY, "open", IDENT, BORN))) + "\n")
                hosts.write_text("|".join(map(str, observation()[:-1])) + "\n")
                binding, = EVENTS["bindings"](str(events), str(dns), str(hosts), END)
            self.assertEqual(binding[-1], rows[0]["key"])
            self.assertEqual(binding[-4], NAME)
            self.assertEqual(binding[-3], "flow_host")
            observe(conntrack_new("98765432"), LEASES, flows)
            self.assertIsNone(flows[KEY])
            self.assertEqual(SHADOW["matched"](flows, [observation()], LEASES, LEASES, EPOCH, END), ([], 0))

    def test_incomplete_flow_or_changed_lease_never_binds(self):
        matched = SHADOW["matched"]
        for flow, event, final in (
            (("end", IDENT, 100, 200), observation(), LEASES),
            (("open", IDENT, BORN), observation(stamp=BORN + 4), LEASES),
            (("open", IDENT, BORN), observation(stamp=BORN - 1, source="clash"), LEASES),
            (("open", IDENT, BORN), observation(key=(*KEY[:4], KEY[4] + 1)), LEASES),
            (("open", IDENT, BORN), observation(), {}),
            (("open", IDENT, BORN), observation(), {CLIENT: b"another"}),
        ):
            with self.subTest(flow=flow, event=event, final=final):
                self.assertEqual(matched({KEY: flow}, [event], LEASES, final, EPOCH, END), ([], 0))

    def test_both_sources_and_conflict(self):
        flows = {KEY: ("close", IDENT, BORN, 123, 456)}
        tls, clash = observation(stamp=BORN + 1), observation(stamp=BORN + 2, source="clash")
        for order in ([tls, clash], [clash, tls]):
            rows, conflicts = SHADOW["matched"](flows, order, LEASES, LEASES, EPOCH, END)
            self.assertEqual(conflicts, 0)
            self.assertEqual(rows[0]["source"], "both")
            self.assertEqual(rows[0]["at"], BORN + 1)
        conflicting = observation(name="other.example.invalid", source="clash")
        self.assertEqual(
            SHADOW["matched"](flows, [tls, conflicting], LEASES, LEASES, EPOCH, END), ([], 1),
        )

    def test_conntrack_loss_is_rejected(self):
        for packet in (message(2), message(4), b"\1" * 16):
            with self.subTest(packet=packet):
                with self.assertRaises((ValueError, struct.error)):
                    EVENTS["observe"](packet, LEASES, {})

    def test_listener_rejects_truncated_and_non_kernel_datagrams(self):
        listen = EVENTS["listen"]
        for flags, sender in ((socket.MSG_TRUNC, (0, 0)), (0, (123, 0))):
            with self.subTest(flags=flags, sender=sender):
                conn = Mock()
                conn.recvmsg.side_effect = [(conntrack_new(), [], flags, sender)]
                manager = Mock()
                manager.__enter__ = Mock(return_value=conn)
                manager.__exit__ = Mock(return_value=False)
                fake_socket = SimpleNamespace(AF_NETLINK=16, SOCK_RAW=socket.SOCK_RAW,
                                              MSG_TRUNC=socket.MSG_TRUNC, socket=lambda *args: manager)
                trial = SimpleNamespace(active=True, ready=Mock(return_value=True))
                clock = SimpleNamespace(time=lambda: EPOCH, monotonic=lambda: 0)
                with patch.dict(listen.__globals__, {
                    "socket": fake_socket, "tcp_trial": lambda start: trial, "time": clock,
                    "listen_seconds": lambda baseline, now: 1,
                }):
                    with self.assertRaisesRegex(ValueError, "incomplete or non-kernel"):
                        listen(LEASES, EPOCH, {})
                trial.ready.assert_called_once_with(conn, 1)


class TrialTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.plan = self.root / "plan"
        self.plan.write_text(f"{EPOCH} 1 4\n")
        self.plan.chmod(0o600)
        self.now, self.monotonic = EPOCH, 0.0
        self.ram, self.swap, self.rss, self.load, self.wait = 250 * 1024, 0, 16000, 0.2, 0
        self.resources = Mock(side_effect=lambda: (
            self.ram, self.swap, self.rss, self.load, round(1000 + self.monotonic * 100), self.wait,
        ))
        self.policy = Mock()
        self.dns = {
            "IOWAIT_LIMITS": ((18, 20, 12), (35, 15, 8), (60, 10, 7)),
            "guard_resources": self.resources,
            "read_leases": Mock(return_value=LEASES),
            "directory_fd": lambda path: os.open(path, os.O_RDONLY),
            "read_private": lambda path, limit: (Path(path).read_bytes()[:limit], Path(path).stat()),
            "GuardedDNS": lambda epoch: self.policy,
            "GuardStopped": PermissionError,
        }
        self.capture = Mock()
        self.capture.getsockopt.return_value = struct.pack("=II", 20, 0)
        self.fetch = Mock(return_value=[observation(source="clash")[:-1]])
        self.filter = Mock()
        self.dependencies = dependencies = {
            "lan-dns-answers.py": self.dns,
            "lan-flow-hosts.py": dict(HOSTS, hello_filter=self.filter),
            "lan-clash-names.py": {"fetch": self.fetch},
        }
        self.module = Mock(side_effect=dependencies.__getitem__)
        self.select = Mock(return_value=([], [], []))
        self.storage = Mock(return_value=4)
        globals_patch = patch.dict(SHADOW["start_trial"].__globals__, {
            "ROOT": str(self.root),
            "PLAN": str(self.plan),
            "time": SimpleNamespace(time=lambda: self.now, monotonic=lambda: self.monotonic),
            "storage_errors": self.storage,
            "module": self.module,
            "select": SimpleNamespace(select=self.select),
            "socket": SimpleNamespace(AF_PACKET=17, SOCK_DGRAM=socket.SOCK_DGRAM,
                                      SOL_SOCKET=socket.SOL_SOCKET, SO_RCVBUF=socket.SO_RCVBUF,
                                      socket=Mock(return_value=self.capture), inet_ntoa=socket.inet_ntoa),
        })
        globals_patch.start()
        self.addCleanup(globals_patch.stop)

    def advance(self, seconds):
        self.now += seconds
        self.monotonic += seconds

    def start(self):
        return SHADOW["start_trial"](self.now)

    def admit(self, trial):
        self.advance(1)
        trial.ready(object(), 0.01)
        self.assertTrue(trial.active)
        self.assertTrue(trial.admitted)

    def finish(self, trial, *, end=END):
        self.advance(end - self.now)
        trial.finish({KEY: ("open", IDENT, BORN)}, end)
        return self.root / f"{EPOCH}.json"

    def test_stop_releases_optional_buffers_and_preserves_receipt(self):
        trial = self.start()
        self.admit(trial)
        self.capture.setsockopt.assert_called_once_with(socket.SOL_SOCKET, socket.SO_RCVBUF, 65536)
        trial.stop("memory")
        self.capture.close.assert_called_once()
        self.assertFalse(trial.guard())
        for field in ("sock", "hosts", "quic", "tcp", "allowed", "selected", "dns"):
            self.assertIsNone(getattr(trial, field))
        receipt = json.loads(self.finish(trial).read_bytes())
        self.assertEqual((receipt["starts"], receipt["reason"], receipt["records"]), (1, "memory", []))

    def test_activation_window_stop_and_plan_validation(self):
        parse = SHADOW["parse_plan"]
        self.assertEqual(parse(f"{EPOCH} 1 4".encode()), (EPOCH, EPOCH + 300, 4))
        for invalid in (f"{EPOCH + 1} 1 4", f"{EPOCH} 0 4", f"{EPOCH} 25 4", f"{EPOCH} 1 -1"):
            with self.assertRaises(ValueError):
                parse(invalid.encode())
        self.now = EPOCH - 1
        self.assertIsNone(self.start())
        self.now = EPOCH + 31
        self.assertIsNone(self.start())
        self.now = EPOCH
        (self.root / "stop").touch()
        self.assertIsNone(self.start())
        (self.root / "stop").unlink()
        (self.root / f"{EPOCH}.json").touch()
        self.assertIsNone(self.start())
        self.assertEqual(self.filter.call_count, 0)

    def test_netlink_priority_and_real_tls_requires_stable_peer(self):
        trial = self.start()
        self.assertTrue(trial.active)
        self.filter.assert_not_called()
        self.admit(trial)
        self.module.assert_any_call("lan-flow-hosts.py")
        netlink = object()
        self.select.return_value = ([self.capture, netlink], [], [])
        self.assertTrue(trial.ready(netlink, 0.01))
        self.capture.recvfrom.assert_not_called()
        self.fetch.assert_not_called()
        self.advance(BORN - self.now)
        self.select.return_value = ([self.capture], [], [])
        for addr in (("br0", 0, 4, 0, MAC), ("br0", 0, 0, 0, b"wrong")):
            self.capture.recvfrom.return_value = tls_packet(), addr
            self.assertFalse(trial.ready(netlink, 0.01))
        self.assertEqual(trial.records, set())
        self.capture.recvfrom.return_value = tls_packet(), ("br0", 0, 0, 0, MAC)
        self.assertFalse(trial.ready(netlink, 0.01))
        self.assertEqual(trial.records, {observation()})
        report_path = self.finish(trial)
        report = json.loads(report_path.read_text())
        self.assertEqual(stat.S_IMODE(report_path.stat().st_mode), 0o600)
        self.assertEqual(report["status"], "complete")
        self.assertEqual(report["starts"], 1)
        self.assertEqual(report["packets"], 3)
        self.assertEqual(report["api_reads"], 0)
        record, = report["records"]
        self.assertEqual(set(record), {"key", "born", "at", "host", "source", "proof"})
        self.assertEqual(record["host"], NAME)
        self.assertEqual(record["source"], "tls")
        self.assertRegex(record["key"], r"^[0-9a-f]{16}$")
        self.assertRegex(record["proof"], r"^[0-9a-f]{64}$")
        for value in (CLIENT, REMOTE):
            self.assertNotIn(value, report_path.read_text())
        self.assertFalse(self.plan.exists())
        self.assertTrue((self.root / "expired").is_file())

    def test_selected_udp_never_uses_clash_or_unselected_hosts(self):
        for changed in (False, True):
            with self.subTest(changed=changed):
                self.now, self.monotonic = EPOCH, 0
                self.plan.write_text(f"names {EPOCH} 48 4 5555")
                clock = SHADOW["start_trial"].__globals__["time"]
                clock.CLOCK_BOOTTIME, clock.clock_gettime = 7, lambda _: 5555
                selected = Mock(side_effect=[{CLIENT}, set() if changed else {CLIENT}])
                self.dependencies["lan-name-v2.py"] = {"selected_clients": selected}
                reader = Mock()
                self.dependencies["lan-quic-initial.py"] = {"InitialReader": lambda: reader}
                key = (*KEY[:3], "udp", KEY[4])
                event = Mock(return_value=observation(key=key)[:-1])
                self.dependencies["lan-flow-hosts.py"]["host_event"] = event
                self.select.return_value = ([], [], [])
                trial = self.start()
                self.admit(trial)
                self.filter.assert_called_with(self.capture, True, selected=LEASES, https_only=True)
                self.advance(BORN - self.now)
                self.select.return_value = ([self.capture], [], [])
                packet = bytearray(48)
                packet[9], packet[12:16] = 17, socket.inet_aton(CLIENT)
                self.capture.recvfrom.return_value = (packet, ("br0", 0, 0, 0, MAC))
                trial.ready(object(), 0.1)
                event.assert_not_called()
                packet[22:24] = struct.pack("!H", 443)
                trial.ready(object(), 0.1)
                event.assert_called_once_with(packet, LEASES, BORN, quic=reader)
                self.advance(END - self.now)
                trial.finish({key: ("open", IDENT, BORN)}, END)
                path = self.root / f"{EPOCH}.json"
                report = json.loads(path.read_text())
                self.assertEqual(report["status"], "complete")
                self.assertEqual(len(report["records"]), 0 if changed else 1)
                self.fetch.assert_not_called()
                path.unlink()

    def test_api_reads_only_after_capture(self):
        (self.root / "clash.json").touch()
        trial = self.start()
        self.admit(trial)
        netlink = object()
        self.select.return_value = ([netlink], [], [])
        self.assertTrue(trial.ready(netlink, 0.01))
        self.fetch.assert_not_called()
        self.select.return_value = ([], [], [])
        self.assertFalse(trial.ready(netlink, 0.01))
        self.fetch.assert_not_called()
        report = json.loads(self.finish(trial).read_text())
        self.fetch.assert_called_once_with(str(self.root / "clash.json"), LEASES, self.now)
        self.assertEqual(report["api_reads"], 1)
        self.assertEqual(report["records"][0]["source"], "clash")

    def test_api_is_gated_by_memory_and_publication_budget(self):
        (self.root / "clash.json").touch()
        scenarios = [(199 * 1024, END), (250 * 1024, EPOCH + 297)]
        for ram, end in scenarios:
            with self.subTest(ram=ram, end=end):
                self.now, self.monotonic, self.ram = EPOCH, 0, ram
                self.plan.write_text(f"{EPOCH} 1 4\n")
                trial = self.start()
                self.admit(trial)
                report_path = self.finish(trial, end=end)
                report = json.loads(report_path.read_text())
                self.assertEqual((report["status"], report["api_reads"]), ("complete", 0))
                report_path.unlink()
        self.fetch.assert_not_called()

    def primary_trial(self, ram):
        self.ram = ram * 1024
        trial = SHADOW["Trial"](EPOCH, EPOCH + 86400, 4, self.dns, self.plan.stat())
        trial.primary = True
        trial.begin()
        return trial

    def test_primary_soft_start_keeps_netlink_until_safe(self):
        trial = self.primary_trial(160)
        self.advance(1)
        link = object()
        self.select.return_value = ([link], [], [])
        self.assertTrue(trial.ready(link, 0.1))
        self.select.assert_called_once_with([link], [], [], 0.1)
        self.assertIsNone(trial.sock)
        self.ram = 180 * 1024
        self.wait = 10
        self.advance(1)
        trial.ready(link, 0.1)
        self.assertFalse(trial.admitted)
        self.wait += 9
        self.admit(trial)
        self.assertEqual(trial.start_s, 4)
        self.assertEqual(trial.status["min_ram_kib"], 160 * 1024)

    def test_primary_never_opens_after_deadline_or_at_hard_floor(self):
        for ram, offset, wait, reason in [(149, 0, 0, "memory"), (175, 0, 10, "start_memory"),
                                          (179, 23, 2, "start_memory")]:
            with self.subTest(ram=ram):
                self.now, self.monotonic = EPOCH + offset, 0
                trial = self.primary_trial(ram)
                self.advance(wait)
                self.ram = 200 * 1024
                self.assertFalse(trial.ready(object(), 0.1))
                self.assertFalse(trial.active)
                self.assertEqual(trial.status["reason"], reason)
        self.filter.assert_not_called()

    def test_primary_slow_bind_cannot_publish_late_span(self):
        self.advance(23)
        trial = self.primary_trial(181)
        self.capture.bind.side_effect = lambda _: self.advance(1)
        self.advance(1)
        self.assertFalse(trial.ready(object(), 0.1))
        self.assertFalse(trial.admitted)
        self.assertEqual(trial.status["reason"], "timeout")
        self.capture.close.assert_called_once()

    def test_trim_unused_pages_is_optional(self):
        SHADOW["release_pages"]({})
        ffi = Mock()
        ffi.CDLL.side_effect = OSError
        SHADOW["release_pages"]({"ctypes": ffi})
        ffi.CDLL.side_effect = None
        SHADOW["release_pages"]({"ctypes": ffi})
        ffi.CDLL.return_value.malloc_trim.assert_called_once_with(0)

    def test_start_rejects_resource_pressure_and_changed_storage(self):
        for field, value, reason in (
            ("ram", 179 * 1024, "start_memory"), ("rss", 33 * 1024, "rss_limit"),
            ("swap", 1, "load"), ("load", 6.1, "load"),
        ):
            with self.subTest(field=field):
                previous = getattr(self, field)
                setattr(self, field, value)
                trial = self.start()
                self.assertFalse(trial.active)
                self.assertEqual(trial.status["reason"], reason)
                setattr(self, field, previous)
        self.storage.return_value = 5
        self.assertEqual(self.start().status["reason"], "storage")
        self.filter.assert_not_called()

    def test_policy_disable_and_in_place_plan_change_stop_capture(self):
        trial = self.start()
        self.admit(trial)
        self.policy.configuration.side_effect = PermissionError
        self.advance(1)
        self.assertFalse(trial.guard())
        self.assertEqual(trial.status["reason"], "disabled")
        self.policy.configuration.side_effect = None
        trial = self.start()
        self.admit(trial)
        inode = self.plan.stat().st_ino
        self.plan.write_text(f"{EPOCH} 2 4\n")
        self.assertEqual(inode, self.plan.stat().st_ino)
        self.advance(1)
        self.assertFalse(trial.guard())
        self.assertEqual(trial.status["reason"], "disabled")

    def test_measured_iowait_blocks_capture_admission(self):
        trial = self.start()
        self.advance(1)
        self.wait = 20
        self.assertFalse(trial.ready(object(), 0.01))
        self.assertTrue(trial.active)
        self.assertFalse(trial.admitted)
        self.filter.assert_not_called()
        self.wait += 210
        self.advance(11)
        self.assertFalse(trial.ready(object(), 0.01))
        self.assertFalse(trial.active)
        self.assertEqual(trial.status["reason"], "iowait")

    def test_stop_on_memory_pressure_and_kernel_drops(self):
        trial = self.start()
        self.admit(trial)
        trial.records.add(observation())
        self.advance(1)
        self.ram = 149 * 1024
        self.assertFalse(trial.guard())
        self.assertFalse(trial.active)
        self.assertEqual(trial.records, set())
        self.assertEqual(trial.status["reason"], "memory")
        self.ram = 250 * 1024
        trial = self.start()
        self.admit(trial)
        trial.records.add(observation())
        self.capture.getsockopt.return_value = struct.pack("=II", 20, 1)
        report = json.loads(self.finish(trial).read_text())
        self.assertEqual((report["status"], report["reason"], report["records"]),
                         ("stopped", "kernel_drops", []))

    def test_capture_receive_error_does_not_report_partial_names(self):
        trial = self.start()
        self.admit(trial)
        trial.records.add(observation())
        self.select.return_value = ([self.capture], [], [])
        self.capture.recvfrom.side_effect = OSError(errno.ENOBUFS, "fixture drop")
        self.assertFalse(trial.ready(object(), 0.01))
        report = json.loads(self.finish(trial).read_text())
        self.assertEqual(report["status"], "stopped")
        self.assertEqual(report["records"], [])

    def test_expired_slot_does_not_publish_a_report(self):
        trial = self.start()
        trial.records.add(observation())
        self.assertFalse(self.finish(trial, end=EPOCH + 300).exists())
        self.assertIsNone(self.start())
        self.assertTrue((self.root / "expired").exists())


class ControllerTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.state = Path(work.name)
        self.root = self.state / "tcp"
        self.plan = self.root / "plan"
        self.history = self.state / "history"
        self.history.write_bytes(b"")
        self.guard = Mock()
        self.dns = dict(STATE=str(self.state), GUARD_HISTORY="history",
                        GuardedDNS=lambda epoch: self.guard,
                        directory_fd=lambda p: os.open(p, os.O_RDONLY),
                        read_private=lambda p, n: (Path(p).read_bytes()[:n], Path(p).stat()),
                        guard_resources=lambda: (210000, 0, 17000, 1, 100, 1))
        p = patch.dict(SHADOW["arm"].__globals__, ROOT=str(self.root), PLAN=str(self.plan),
                       storage_errors=lambda: 4)
        p.start()
        self.addCleanup(p.stop)

    def test_alignment_rearm_and_capped_duration(self):
        for slots, errors in ((25, 4), (0, 4), (24, 5)):
            with self.assertRaises(ValueError):
                SHADOW["arm"](self.dns, EPOCH, slots, errors)
        plan = SHADOW["arm"](self.dns, EPOCH - 10, 24, 4)
        self.assertEqual(plan, dict(first=EPOCH + 300, end=EPOCH + 7500, slots=24))
        self.assertEqual(stat.S_IMODE(self.plan.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.root.stat().st_mode), 0o700)
        with self.assertRaises(ValueError):
            SHADOW["arm"](self.dns, EPOCH, 1, 4)

    def test_preserves_missing_edges_and_uses_next_receipt(self):
        plan = SHADOW["arm"](self.dns, EPOCH - 50, 3, 4)
        self.assertEqual(plan["first"], EPOCH)
        row = dict(version=1, epoch=EPOCH + 300, records=[], starts=0, status="complete", reason="ok")
        (self.root / (str(EPOCH + 300) + ".json")).write_text(json.dumps(row))
        self.history.write_text("".join(json.dumps(dict(epoch=EPOCH + i * 300, handoff=dict(
            facts=i, input_capped=0, dropped_groups=0))) + "\n" for i in range(4)))
        self.assertEqual(list(SHADOW["journal"](self.dns, EPOCH + 329)), [])
        self.assertEqual(len(list(SHADOW["journal"](self.dns, EPOCH + 330))), 1)
        self.plan.rename(self.root / "expired")
        rows = list(SHADOW["journal"](self.dns, EPOCH + 930))
        self.assertEqual([x["handoff_facts"] for x in rows], [1, 2, 3])
        self.assertEqual([x["reason"] for x in rows], ["missed", "ok", "missed"])
        self.history.write_text(self.history.read_text() * 2)
        with self.assertRaises(ValueError):
            list(SHADOW["journal"](self.dns, EPOCH + 930))


if __name__ == "__main__":
    unittest.main()
