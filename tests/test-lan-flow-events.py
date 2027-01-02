#!/usr/bin/env python3
"""Exercise kernel-message parsing and the real one-shot BusyBox handoff."""
import hashlib
import fcntl
import io
import json
import os
from pathlib import Path
import runpy
import socket
import struct
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import mock_open, patch

TESTS = Path(__file__).resolve().parent
ROUTER = TESTS.parent / "modules/traffic-observatory/router"
events = runpy.run_path(str(ROUTER / "lan-flow-events.py"))
fixtures = runpy.run_path(str(TESTS / "test-lan-flow-connection-deltas.py"))
CLIENT = "192.0.2.10"
NEIGHBOR = "192.0.2.11"
GATEWAY = "192.0.2.1"
PEER = "198.51.100.20"
KEY = CLIENT, PEER, 443, "tcp", 10002


def attr(kind, value):
    size = 4 + len(value)
    return struct.pack("=HH", size, kind) + value + bytes(-size % 4)


def reply_tuple(source, destination=CLIENT):
    ips = attr(1, socket.inet_aton(source)) + attr(2, socket.inet_aton(destination))
    return attr(0x8002, attr(0x8001, ips))


def message(create=True, ident=17, sent=200, received=300, zone=0, flags=None, udp=False, seq=0, extra=b""):
    addresses = attr(1, socket.inet_aton(CLIENT)) + attr(2, socket.inet_aton(PEER))
    protocol = attr(1, bytes([17 if udp else 6])) + attr(2, struct.pack("!H", KEY[-1])) + attr(3, struct.pack("!H", KEY[2]))
    body = bytes([socket.AF_INET, 0, 0, 0])
    body += attr(0x8001, attr(0x8001, addresses) + attr(0x8002, protocol))
    if ident is not None:
        body += attr(12, struct.pack("!I", ident))
    body += attr(18, struct.pack("!H", zone)) + extra
    if not create:
        body += attr(9, attr(2, struct.pack("!Q", sent)))
        if received is not None:
            body += attr(10, attr(2, struct.pack("!Q", received)))
    if flags is None:
        flags = 0x600 if create else 0
    return struct.pack("=IHHII", len(body) + 16, 256 if create else 258, flags, seq, 0) + body


class Listener(unittest.TestCase):
    def decode(self, data, lan=(CLIENT,), known=None):
        flows = {}
        # Documentation addresses stand in for global destinations.
        with patch.object(events["ipaddress"].IPv4Address, "is_global", True):
            events["observe"](data, lan, flows, known)
        return flows

    def test_multiple_records_and_64_bit_directions(self):
        data = message() + message(False, received=2**34 + 9) + message(udp=True)
        with patch.object(time, "time", return_value=1700000000.9):
            flows = self.decode(data)
        self.assertEqual(flows[KEY], ("close", "00000011", 1700000000, 200, 2**34 + 9))
        self.assertEqual(flows[CLIENT, PEER, 443, "udp", 10002], ("open", "00000011", 1700000000))
        out = io.StringIO()
        events["write_batch"](out, 1, 1699999999, 1700000010, flows)
        self.assertEqual(out.getvalue().splitlines()[1:], [
            f"{CLIENT}|{PEER}|443|tcp|10002|close|00000011|1700000000|200|{2**34 + 9}",
            f"{CLIENT}|{PEER}|443|udp|10002|open|00000011|1700000000",
        ])
        self.assertFalse(self.decode(data, ()))
        self.assertFalse(self.decode(message(zone=1)))
        self.assertFalse(self.decode(message(flags=0)))
        self.assertFalse(self.decode(message(False)))

    def test_conflicts_no_partial_counts_and_no_publication_on_loss(self):
        for other in (message(), message(False, ident=99), message(False, received=None)):
            self.assertIsNone(self.decode(message() + other)[KEY])
        for bad in (message()[:-1], struct.pack("=IHHII", 16, 4, 0, 0, 0)):
            with self.assertRaises(ValueError):
                self.decode(bad)

    def test_internal_connections_cannot_open_close_or_finish_a_baseline(self):
        for udp in (True, False):
            key = CLIENT, PEER, 443, "udp" if udp else "tcp", 10002
            for other, extra in ((NEIGHBOR, reply_tuple(NEIGHBOR, GATEWAY)), (PEER, b"")):
                opened = message(udp=udp, extra=extra)
                closed = message(False, udp=udp, extra=extra)
                self.assertEqual(self.decode(opened + closed, (CLIENT, other)), {})
                self.assertEqual(self.decode(closed, (CLIENT, other), {key: "00000011"}), {})
            # A router REDIRECT, ordinary return to a client and missing
            # reply tuple are not evidence of a second LAN endpoint.
            for extra in (reply_tuple(GATEWAY), reply_tuple(PEER), b""):
                pair = message(udp=udp, extra=extra) + message(False, udp=udp, extra=extra)
                self.assertEqual(self.decode(pair, (CLIENT, NEIGHBOR))[key][0], "close")

    def test_existing_flow_destroy_requires_the_baseline_id(self):
        baseline = f"{CLIENT}|{PEER}|443|tcp|100|100|1|ESTABLISHED|10002|id-00000011||1700000000\n"
        known = events["baseline_ids"]([baseline.encode()])
        closed = message(False, received=2**34)
        self.assertEqual(self.decode(closed, known=known)[KEY], ("end", "00000011", 200, 2**34))
        for data in (message(False, ident=99), message(False, received=None), closed + closed, closed + message()):
            self.assertIsNone(self.decode(data, known=known)[KEY])

    def test_completed_empty_poll_accepts_new_pairs_only(self):
        marker = b"#empty-v1\n"
        known = events["baseline_ids"]([marker])
        self.assertEqual(self.decode(message(False), known=known), {})
        self.assertEqual(self.decode(message() + message(False), known=known)[KEY][0], "close")
        for invalid in ([marker[:-1]], [marker, marker], [b"row\n", marker], [marker, b"row\n"]):
            with self.assertRaises(ValueError):
                events["baseline_ids"](invalid)

    def test_listener_finishes_before_the_next_cron_slot(self):
        self.assertEqual(events["listen_seconds"](662, 664), 291)
        self.assertEqual(events["listen_seconds"](680, 685), 270)
        self.assertEqual(events["listen_seconds"](780, 782), 283)
        with patch.dict(events["os"].environ, GHOSTROUTE_EVIDENCE_DEADLINE="955"):
            self.assertEqual(events["listen_seconds"](708, 712), 243)
            self.assertEqual(events["listen_seconds"](640, 645), 0)
            self.assertEqual(events["listen_seconds"](954, 955), 0)

    def test_listener_counts_only_subscribed_seconds_after_slow_setup(self):
        # A slow baseline and socket setup consume the slot's budget.
        epoch = 1700000000
        for delay in (4, 29, 30):
            with self.subTest(delay=delay), tempfile.TemporaryDirectory() as root:
                baseline, batch = Path(root) / "baseline", Path(root) / "batch"
                baseline.write_bytes(b"#empty-v1\n")
                os.utime(baseline, (epoch, epoch))
                now = epoch
                clock = SimpleNamespace(time=lambda: now, monotonic=lambda: now,
                                        strftime=time.strftime, localtime=time.localtime)
                lstat = os.lstat

                def slow_ids(lines):
                    nonlocal now
                    now += delay
                    return events["baseline_ids"](lines)

                def bind(_):
                    nonlocal now
                    now += 1

                def receive(_):
                    nonlocal now
                    if sock.recvmsg.call_count == 1:
                        now += .25
                        return packet(message())
                    now += sock.settimeout.call_args[0][0]
                    raise socket.timeout

                deadline = epoch + 32
                with patch.dict(events["main"].__globals__, STATE=root, BASELINE=str(baseline),
                                BATCH=str(batch), time=clock, lan_clients=lambda: {CLIENT},
                                baseline_ids=slow_ids), patch.object(os, "nice"), patch.object(os, "umask"), \
                        patch.object(os, "lstat", side_effect=lambda p:
                                     SimpleNamespace(st_uid=0, st_mode=0o40700) if p == root else lstat(p)), \
                        patch.dict(os.environ, GHOSTROUTE_EVIDENCE_DEADLINE=str(deadline)), \
                        patch.object(socket, "AF_NETLINK", 16, create=True), patch.object(socket, "socket") as create, \
                        patch.object(events["ipaddress"].IPv4Address, "is_global", True):
                    sock = create.return_value.__enter__.return_value
                    sock.bind.side_effect = bind
                    sock.recvmsg.side_effect = receive
                    events["main"]()
                if delay + 1 > 30:
                    self.assertFalse(batch.exists())
                    continue
                self.assertEqual(now, deadline)
                header, opened = batch.read_text().splitlines()
                self.assertEqual(header.split("|")[1:3], [str(epoch + delay + 1), str(deadline)])
                self.assertTrue(opened.endswith(f"|open|00000011|{epoch + delay + 1}"))

    def test_volatile_io_only_and_no_new_disk_job(self):
        self.assertEqual(events["STATE"], "/tmp/ghostroute-lan-flow")
        self.assertEqual(Path(events["BATCH"]).parent, Path(events["STATE"]))
        cron = (ROUTER / "cron-traffic-evidence").read_text()
        self.assertIn('-I -S -B "$SCRIPT_DIR/lan-flow-events.py"', cron)
        self.assertNotIn("lan-flow-events", (ROUTER / "cron-traffic-snapshot").read_text())
        self.assertNotIn("traffic-rollup", cron)


def packet(data, flags=0, sender=(0, 0)):
    return data, [], flags, sender


class Identities(unittest.TestCase):
    row = message(ident=0xABC012, seq=1, flags=2)
    done = struct.pack("=IHHIIi", 20, 3, 2, 1, 0, 0)
    context = ("", "", "", "1700000000", "")

    def dump(self, replies, error=False, sent=20, context=(), lan=(CLIENT,)):
        with patch.object(socket, "AF_NETLINK", 16, create=True), patch.object(socket, "socket") as create, \
                patch.object(events["ipaddress"].IPv4Address, "is_global", True), patch("sys.stdout", new_callable=io.StringIO) as out:
            sock = create.return_value.__enter__.return_value
            sock.recvmsg.side_effect = replies
            sock.sendto.return_value = sent
            if error:
                with self.assertRaises((ValueError, OSError, struct.error)):
                    events["identities"](set(lan), context)
                self.assertEqual(out.getvalue(), "")
            else:
                events["identities"](set(lan), context)
            sock.bind.assert_called_once_with((0, 0))
            request = struct.pack("=IHHII", 20, 0x101, 0x301, 1, 0) + bytes([socket.AF_INET, 0, 0, 0])
            sock.sendto.assert_called_once_with(request, (0, 0))
            self.assertLessEqual(sock.settimeout.call_args[0][0], 2)
            return out.getvalue()

    def test_complete_read_only_dump(self):
        udp = message(ident=0xFFAA2233, seq=1, flags=2, udp=True)
        foreign_zone = message(ident=18, seq=1, flags=2, zone=1)
        result = self.dump([packet(self.row + foreign_zone), packet(udp + self.done)])
        self.assertEqual(result.splitlines(), [
            f"{CLIENT}|{PEER}|443|tcp|10002|00abc012",
            f"{CLIENT}|{PEER}|443|udp|10002|ffaa2233",
        ])
        self.assertEqual(self.dump([packet(self.done)]), "")

    def test_device_ledger_receives_only_external_candidates(self):
        counters = attr(9, attr(2, struct.pack("!Q", 11))) + attr(10, attr(2, struct.pack("!Q", 22)))
        internal = message(seq=1, flags=2, udp=True, extra=counters + reply_tuple(NEIGHBOR, GATEWAY))
        proxy = message(seq=1, flags=2, extra=counters + reply_tuple(GATEWAY))
        rows = self.dump([packet(internal + proxy + self.done)], context=self.context, lan=(CLIENT, NEIGHBOR))
        retained = f"{CLIENT}|{PEER}|443|tcp|10002|00000011"
        self.assertEqual(rows.splitlines(), [retained, "snapshot|1|1", f"counter|{retained}|11|22"])
        local = self.dump([packet(proxy + self.done)], context=self.context, lan=(CLIENT, PEER))
        self.assertEqual(local.splitlines(), ["snapshot|0|0"])

    def test_snapshot_matches_64_bit_directions_to_each_record_only_in_context(self):
        def counters(up, down):
            # Deliver reply before original, with packet counts before byte counts.
            packets = attr(1, struct.pack("!Q", 17))
            return (attr(0x800A, packets + attr(2, struct.pack("!Q", down))) +
                    attr(0x8009, packets + attr(2, struct.pack("!Q", up))))

        tcp = message(seq=1, flags=2, ident=0xABC012, extra=counters(2**37 + 1, 21))
        udp = message(seq=1, flags=2, ident=0xFFAA2233, udp=True, extra=counters(0, 2**40 + 7))
        replies = [packet(tcp), packet(udp + self.done)]
        ids = [f"{CLIENT}|{PEER}|443|tcp|10002|00abc012", f"{CLIENT}|{PEER}|443|udp|10002|ffaa2233"]
        self.assertEqual(self.dump(replies).splitlines(), ids)
        self.assertEqual(self.dump(replies, context=self.context).splitlines(), [
            *ids, "snapshot|2|2",
            f"counter|{ids[0]}|{2**37 + 1}|21", f"counter|{ids[1]}|0|{2**40 + 7}"])
        # A partial or interrupted dump cannot publish a completion marker.
        self.dump([packet(tcp), socket.timeout()], error=True, context=self.context)
        self.dump([packet(tcp + tcp + self.done)], error=True, context=self.context)

    def test_missing_or_short_counter_never_borrows_a_sibling_direction(self):
        original = attr(9, attr(2, struct.pack("!Q", 111)))
        reply = attr(10, attr(2, struct.pack("!Q", 222)))
        udp = message(seq=1, flags=2, ident=0x22, udp=True, extra=original + reply)
        udp_id = f"{CLIENT}|{PEER}|443|udp|10002|00000022"
        for extra in (b"", original, reply, attr(9, attr(1, bytes(8))) + reply,
                      original + attr(10, attr(2, bytes(4)))):
            with self.subTest(extra=extra):
                tcp = message(seq=1, flags=2, ident=0x11, extra=extra)
                result = self.dump([packet(udp + tcp + self.done)], context=self.context)
                self.assertEqual(result.splitlines(), [
                    udp_id, f"{CLIENT}|{PEER}|443|tcp|10002|00000011", "snapshot|2|1",
                    f"counter|{udp_id}|111|222"])
        self.assertEqual(self.dump([packet(self.row + self.done)], context=self.context).splitlines(),
                         [f"{CLIENT}|{PEER}|443|tcp|10002|00abc012", "snapshot|1|0"])

    def test_complete_quiet_snapshot_distinguishes_no_lan_records_from_dump_failure(self):
        for body in (b"", message(seq=1, flags=2, zone=1)):
            self.assertEqual(self.dump([packet(body + self.done)], context=self.context), "snapshot|0|0\n")
        self.dump([packet(self.done, flags=socket.MSG_TRUNC)], error=True, context=self.context)

    def test_failed_enrichment_keeps_the_dump_and_vetoes_even_earlier_bindings(self):
        ledger = runpy.run_path(str(ROUTER / "lan-client-intervals.py"))
        row = message(seq=1, flags=2, ident=17, extra=(
            attr(9, attr(2, struct.pack("!Q", 110))) + attr(10, attr(2, struct.pack("!Q", 400)))))
        key = "|".join(map(str, KEY))
        old = f"{CLIENT}|{PEER}|443|tcp|2|3|1|ESTABLISHED|10001|id-00000022|100|200|old.invalid|dns_answer|99|{'a'*16}\n"
        terminal = {key[:-1] + "1": ("end", "00000022", 4, 5, None)}
        for error in (OSError("read race"), ValueError("unbounded evidence")):
            def partial(*_):
                yield ("bind", *KEY, "00000011", 100, "partial.invalid", "dns_answer", 99, "b"*16)
                raise error
            with self.subTest(error=error), patch.dict(events["identities"].__globals__, bindings=partial):
                dump = self.dump([packet(row + self.done)], context=self.context)
                counters, missing = ledger["counters"](io.StringIO(dump))
                self.assertEqual((counters, missing), ({key: ["00000011", 110, 400]}, 0))
                self.assertEqual(dump.splitlines()[-1], "bindings_failed")
                self.assertEqual(ledger["names"]([], io.StringIO(dump), [old], terminal), {})

    def test_cli_dump_only_reads_leases_and_does_not_open_the_listener(self):
        source = str(ROUTER / "lan-flow-events.py")
        leases = mock_open(read_data=f"0 fixture {CLIENT} fixture *\n")
        with patch("sys.argv", [source, "--identities"]), patch("builtins.open", leases), \
                patch.object(socket, "AF_NETLINK", 16, create=True), patch.object(socket, "socket") as create, \
                patch.object(events["ipaddress"].IPv4Address, "is_global", True), patch("sys.stdout", new_callable=io.StringIO) as out:
            sock = create.return_value.__enter__.return_value
            sock.sendto.return_value = 20
            sock.recvmsg.return_value = packet(self.row + self.done)
            runpy.run_path(source, run_name="__main__")
            self.assertEqual(out.getvalue(), f"{CLIENT}|{PEER}|443|tcp|10002|00abc012\n")
            leases.assert_called_once_with("/var/lib/misc/dnsmasq.leases")
            sock.bind.assert_called_once_with((0, 0))

    def test_no_partial_output_on_failed_dump_or_duplicate(self):
        self.dump([], error=True, sent=0)
        for bad in [
            packet(self.done, flags=socket.MSG_TRUNC), packet(self.done, sender=(42, 0)),
            packet(self.done, flags=socket.MSG_CTRUNC),
            packet(self.done[:-1]), packet(self.done[:-4] + struct.pack("=i", -1)),
            packet(message(seq=2)), packet(message(seq=1, flags=0x12)),
            packet(message(seq=1, ident=None)), packet(message(seq=1, ident=99)),
            packet(self.row), packet(self.done + self.row), packet(b""),
            packet(struct.pack("=IHHII", 16, 4, 0, 1, 0)),
            packet(struct.pack("=IHHII", 16, 2, 0, 1, 0)),
            socket.timeout(), OSError("receive loss"),
        ]:
            with self.subTest(bad=bad):
                self.dump([packet(self.row), bad], error=True)

    def test_limits_apply_before_filtering_and_between_messages(self):
        foreign = packet(message(seq=1, zone=1))
        with patch.dict(events["identities"].__globals__, MAX_FLOWS=1):
            self.dump([packet(self.row), foreign, packet(self.done)], error=True)
        with patch.object(time, "monotonic", side_effect=[1.0, 1.1, 3.1]):
            self.dump([packet(self.row), packet(self.done)], error=True)


class ProductionDns(unittest.TestCase):
    def setUp(self):
        state = self.enterContext(tempfile.TemporaryDirectory())
        self.state = Path(state)
        self.trial = self.state / "trial"
        self.trial.mkdir(0o700)
        self.marker = self.state / "opt-in"
        self.reader = self.state / "lan-dns-answers.py"
        self.leases = self.state / "leases"
        self.batch = self.state / "events"
        self.wire = self.state / "lan-dns-answers.tsv"
        self.lock = self.state / "lan-dns-answers.tsv.lock"
        self.hosts = self.state / "lan-flow-hosts.tsv"
        self.journal = self.state / "dns-query-facts.tsv"
        self.slot = 60 + (int(time.time()) - 60) // 300 * 300
        self.born = self.slot - 25
        self.mac = "02:00:00:00:00:01"
        self.leases.write_text(f"0 {self.mac} {CLIENT}\n")
        self.reader.touch()
        self.marker.write_bytes(b"dns\n")
        self.marker.chmod(0o600)
        os.utime(self.marker, (self.slot - 290,) * 2)
        self.batch.write_text(f"{CLIENT}|{PEER}|443|tcp|10002|open|000000aa|{self.born}\n")

        # Exercise root ownership checks without requiring root locally.
        class FixtureOS:
            def __getattr__(self, name):
                return getattr(os, name)

            def lstat(self, path):
                return self.root_owned(os.lstat(path))

            def fstat(self, fd):
                return self.root_owned(os.fstat(fd))

            @staticmethod
            def root_owned(info):
                values = {key: getattr(info, key) for key in dir(info) if key.startswith("st_")}
                return SimpleNamespace(**(values | {"st_uid": 0}))

        self.globals = events["bindings"].__globals__
        self.enterContext(patch.dict(self.globals, {
            "os": FixtureOS(), "PRODUCTION_EVIDENCE": state, "DNS_OPT_IN": str(self.marker),
            "DHCP_LEASES": str(self.leases), "DNS_READER": str(self.reader),
            "NAME_TRIAL": str(self.trial), "STATE": str(self.state / "flow-state"),
        }))

    def publish(self, mtime):
        self.wire.write_text(f"{mtime-20}|{CLIENT}|{PEER}|wire.invalid|60\n")
        self.wire.chmod(0o600)
        os.utime(self.wire, (mtime,) * 2)
        info = self.wire.stat()
        payload = f"{info.st_ino}|{info.st_mtime_ns}|{info.st_size}|{CLIENT}|".encode()
        self.lock.write_bytes(hashlib.sha256(payload + bytes.fromhex(self.mac.replace(":", ""))).digest())
        self.lock.chmod(0o600)
        os.utime(self.lock, (mtime,) * 2)

    def names(self, delay=0):
        return [row[8] for row in events["bindings"](
            str(self.batch), str(self.journal), str(self.hosts), self.slot + delay)]

    def log_answer(self, name, stamp):
        timestamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(stamp))
        with self.journal.open("a") as out:
            out.write(f"{timestamp}|{CLIENT}|{name}|A|{PEER}|answer|fixture|ok|source_seconds\n")

    def test_only_recent_previous_handoff_and_no_hosts_in_dns_only_mode(self):
        self.publish(self.slot - 7)
        self.hosts.write_text(f"{self.born}|{CLIENT}|{PEER}|443|tcp|10002|host.invalid\n")
        for delay in (0, 29, 30):
            self.assertEqual(self.names(delay), ["wire.invalid"])
        self.assertEqual(self.names(31), [""])
        for stamp in (self.slot - 307, self.slot - 21, self.slot, self.slot + 1):
            self.publish(stamp)
            self.assertEqual(self.names(), [""])

    def test_interrupted_reader_and_consumer_agree_on_lease_and_expiry(self):
        fixture = runpy.run_path(str(ROUTER.parent / "tests/test-lan-dns-guard.py"))
        reader, clock = fixture["DNS"], fixture["Clock"]()
        self.trial.rmdir()
        self.globals["NAME_V2"] = str(self.state / "v2")
        facts = Path(self.globals["STATE"])
        facts.mkdir(0o700)
        status = facts / "lan-flow-facts.status"
        status.write_text("timestamp|ok|reason=sampled|facts=2\n")
        status.chmod(0o600)
        epoch = self.slot - 300
        os.utime(status, (epoch,) * 2)
        clock.time = lambda: epoch + clock.elapsed
        clock.health = lambda at: (149 if at >= 180 else 220, 0, 12, 1, 0)
        guard = reader.GuardedDNS(epoch, clock)
        tokens, publish = reader.lease_tokens, reader.publish

        # Match filesystem timestamps to the fixture clock. Let the actual
        # writer bind the lease marker and sign both generations.
        def leases_at(out, leases):
            os.utime(out.name, (epoch + 150,) * 2)
            return tokens(out, leases)

        def publish_at(path, *args, **kwargs):
            result = publish(path, *args, **kwargs)
            os.utime(path + ".lock", (epoch + 150,) * 2)
            return result

        def capture(leases, _deadline):
            while clock.elapsed < 210:
                clock.sleep(1)
                guard.check()
                if clock.elapsed == 150:
                    guard.checkpoint({(epoch + 12, CLIENT, PEER, "pair.invalid", 119)}, leases)
            self.fail("memory guard did not stop the reader")

        guard.capture_dns = capture
        owners = {CLIENT: bytes.fromhex(self.mac.replace(":", ""))}
        with patch.multiple(reader, STATE=str(self.state), FACTS=str(facts), MODE=str(self.marker),
                            OWNER=os.getuid(), TRIAL=str(self.trial), NAME_V2=self.globals["NAME_V2"],
                            guard_resources=clock.resources, read_leases=lambda *_: owners,
                            lease_tokens=leases_at, publish=publish_at):
            self.assertEqual(guard.run(), 1)
        receipt = self.state / reader.GUARD_STATUS
        os.utime(receipt, (epoch + 180,) * 2)
        for start, expected in ((11, ""), (12, "pair.invalid"), (131, ""), (130, "pair.invalid")):
            self.batch.write_text(f"{CLIENT}|{PEER}|443|tcp|10002|open|000000aa|{epoch + start}\n")
            self.assertEqual(self.names(), [expected])
        self.leases.write_text(f"0 02:00:00:00:00:02 {CLIENT}\n")
        self.assertEqual(self.names(), [""])

    def prefix(self):
        self.trial.rmdir()
        self.globals["NAME_V2"] = str(self.state / "v2")
        self.wire = self.state / "lan-dns-prefix.tsv"
        self.lock = self.state / "lan-dns-prefix.tsv.lock"
        self.publish(self.slot - 150)
        self.born = self.slot - 151
        self.batch.write_text(f"{CLIENT}|{PEER}|443|tcp|10002|open|000000aa|{self.born}\n")
        pair = [[i.st_dev, i.st_ino, i.st_mtime_ns, i.st_size] for i in (self.wire.stat(), self.lock.stat())]
        self.receipt = dict(epoch=self.slot - 300, start_s=5, stop_s=201, prefix=dict(end_s=150),
                            outcome="skipped", reason="iowait", partial=True, prefix_pair=pair)
        self.write_receipt()

    def write_receipt(self, **overrides):
        path = self.state / "lan-dns-guard.status.json"
        path.write_text(json.dumps(self.receipt | overrides))
        path.chmod(0o600)
        os.utime(path, (self.slot - 99,) * 2)

    def test_partial_names_only_verified_starts_before_checkpoint(self):
        self.prefix()
        self.batch.write_text("".join(
            f"{CLIENT}|{PEER}|443|tcp|{10000+i}|open|000000aa|{self.slot-age}\n"
            for i, age in enumerate((171, 151, 150, 140))))
        for reason in ("memory", "iowait"):
            self.write_receipt(reason=reason)
            self.assertEqual(self.names(30), ["", "wire.invalid", "", ""])
            self.assertEqual(self.names(31), [""] * 4)
        self.log_answer("log.invalid", self.slot - 141)
        self.assertEqual(self.names()[-1], "log.invalid")

    def test_partial_requires_matching_generation_and_receipt(self):
        self.prefix()
        for bad in (dict(epoch=self.slot - 600), dict(outcome="complete"), dict(partial=1),
                    dict(reason="kernel_drops"), dict(planned_mode="dns"), dict(stop_s=100),
                    dict(prefix=None), dict(prefix_pair=[]), dict(start_s=True),
                    *(dict(prefix=dict(end_s=end)) for end in (149, 160, True, 150.0, "150"))):
            with self.subTest(bad=bad):
                self.write_receipt(**bad)
                self.assertEqual(self.names(), [""])
        self.write_receipt()
        for path in (self.trial, Path(self.globals["NAME_V2"]), self.state / "lan-dns-answers.tsv"):
            path.touch()
            self.assertEqual(self.names(), [""])
            path.unlink()
        self.assertEqual(self.names(), ["wire.invalid"])
        os.utime(self.lock, (self.slot - 149,) * 2)
        self.assertEqual(self.names(), [""])

    def test_partial_does_not_restore_a_journal_duplicate_after_lease_change(self):
        self.prefix()
        self.log_answer("wire.invalid", self.slot - 170)
        self.leases.write_text(f"0 02:00:00:00:00:02 {CLIENT}\n")
        self.assertEqual(self.names(), [""])
        self.log_answer("other.invalid", self.born - 2)
        self.assertEqual(self.names(), ["other.invalid"])

    def test_partial_cannot_override_conflicting_or_expired_evidence(self):
        self.prefix()
        self.log_answer("other.invalid", self.born - 2)
        bindings = list(events["bindings"](str(self.batch), str(self.journal),
                                           str(self.hosts), self.slot))
        self.assertEqual(bindings[0][9], "shared")
        self.journal.unlink()
        self.log_answer("wire.invalid", self.slot - 170)
        self.batch.write_text(f"{CLIENT}|{PEER}|443|tcp|10002|open|000000aa|{self.slot-109}\n")
        self.assertEqual(self.names(), [""])

    def test_partial_cannot_turn_a_later_journal_conflict_into_a_single_name(self):
        self.prefix()
        self.log_answer("wire.invalid", self.slot - 170)
        self.log_answer("other.invalid", self.slot - 151)
        self.batch.write_text("".join(
            f"{CLIENT}|{PEER}|443|tcp|{10000+i}|open|000000aa|{self.slot-age}\n"
            for i, age in enumerate((151, 150, 140, 111, 110))))
        bindings = list(events["bindings"](str(self.batch), str(self.journal),
                                           str(self.hosts), self.slot))
        self.assertEqual([row[9] for row in bindings], ["shared"] * 4 + ["dns_answer"])
        self.assertEqual(bindings[-1][8], "other.invalid")

    def test_bad_marker_disabled_or_missing_reader_keeps_the_journal(self):
        self.publish(self.slot - 7)
        self.log_answer("log.invalid", self.born - 4)
        for content, mode in ((b"dns", 0o600), (b"dns\n\n", 0o600), (b"dns\n", 0o644)):
            self.marker.write_bytes(content)
            self.marker.chmod(mode)
            self.assertEqual(self.names(), ["log.invalid"])
        self.marker.write_bytes(b"dns\n")
        self.marker.chmod(0o600)
        os.utime(self.marker, (self.slot - 290,) * 2)
        for filename in ("dns.disabled", "hosts.disabled", "events.disabled"):
            disabled = self.state / filename
            disabled.touch()
            self.assertEqual(self.names(), ["log.invalid"])
            disabled.unlink()
        self.reader.unlink()
        self.assertEqual(self.names(), ["log.invalid"])
        self.marker.unlink()
        self.assertEqual(self.names(), ["log.invalid"])

    def test_changed_lease_eliminates_only_the_journal_duplicate(self):
        self.publish(self.slot - 7)
        self.log_answer("wire.invalid", self.slot - 28)
        for lease in (f"0 02:00:00:00:00:02 {CLIENT}\n",
                      f"{self.slot} {self.mac} {CLIENT}\n",
                      f"0 {self.mac} {CLIENT}\n" * 2):
            self.leases.write_text(lease)
            self.assertEqual(self.names(), [""])
        self.log_answer("independent.invalid", self.born - 4)
        self.assertEqual(self.names(), ["independent.invalid"])

    def test_locked_or_replaced_generation_and_unsafe_files_are_ignored(self):
        self.publish(self.slot - 7)
        with self.lock.open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.names(), [""])
        self.log_answer("log.invalid", self.born - 4)
        owners = self.globals["current_wire_owners"]

        def replace(path, tokens, now, leases):
            new = self.wire.with_suffix(".new")
            new.write_bytes(self.wire.read_bytes())
            new.chmod(0o600)
            os.utime(new, (self.slot - 7,) * 2)
            new.replace(self.wire)
            return owners(path, tokens, now, leases)

        with patch.dict(self.globals, {"current_wire_owners": replace}):
            self.assertEqual(self.names(), ["log.invalid"])
        self.publish(self.slot - 7)
        self.wire.rename(self.wire.with_suffix(".old"))
        self.wire.symlink_to(self.wire.with_suffix(".old"))
        self.assertEqual(self.names(), ["log.invalid"])

    def test_only_an_active_trial_with_its_own_reader_can_use_the_handoff(self):
        self.publish(self.slot - 7)
        self.marker.unlink()
        self.reader.unlink()
        (self.trial / "lan-dns-answers.py").touch()
        self.assertEqual(self.names(), [""])
        directory = os.open(self.trial, os.O_RDONLY)
        try:
            fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.names(), ["wire.invalid"])
            (self.trial / "lan-dns-answers.py").unlink()
            self.assertEqual(self.names(), [""])
        finally:
            os.close(directory)

    def test_production_hosts_require_an_active_trial_and_its_fresh_handoff(self):
        self.marker.unlink()
        self.hosts.write_text(f"{self.born}|{CLIENT}|{PEER}|443|tcp|10002|host.invalid\n")
        self.hosts.chmod(0o600)
        os.utime(self.hosts, (self.slot - 7,) * 2)
        self.trial.rmdir()
        self.assertEqual(self.names(), [""])
        self.trial.mkdir(0o700)
        reader = self.trial / "lan-flow-hosts.py"
        reader.touch()
        self.assertEqual(self.names(), [""])
        directory = os.open(self.trial, os.O_RDONLY)
        try:
            fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.names(), ["host.invalid"])
            os.utime(self.hosts, (self.slot - 307,) * 2)
            self.assertEqual(self.names(), [""])
            os.utime(self.hosts, (self.slot - 7,) * 2)
            reader.unlink()
            self.assertEqual(self.names(), [""])
        finally:
            os.close(directory)


class Handoff(unittest.TestCase):
    def setUp(self):
        f = self.fixture = fixtures["SamplerWindow"]()
        f.setUp()
        self.addCleanup(f.doCleanups)
        # Exercise the actual date conversion across midnight, including
        # wall-clock tests that happen to run just after the day rolls over.
        f.env["BSD_DATE"] = "1" if sys.platform == "darwin" else "0"
        f.stub("date", """
            PATH=/usr/bin:/bin
            if [ "$1" = -d ]; then
                [ "$NO_EPOCH" != 1 ] || exit 1
                if [ "$BSD_DATE" = 1 ]; then exec date -r "${2#@}" "$3"; fi
                exec date -d "$2" "$3"
            fi
            if [ "$MIDNIGHT" = 1 ]; then
                case "$1" in
                  +%s) echo 1704067260 ;;
                  *) echo "2024-01-01T00:01:00+0000|1704067260" ;;
                esac
            else
                exec date "$@"
            fi""")
        f.sample(1000)
        self.batch = f.ram / "lan-flow-facts.events"

    def stage(self, flows, age=0, inode=None, duration=0):
        out = io.StringIO()
        end = time.time() - age
        events["write_batch"](out, inode or self.fixture.baseline.stat().st_ino, end - duration, end, flows)
        self.batch.write_text(out.getvalue())

    def test_text_snapshot_excludes_known_lan_pairs_and_hairpin_only(self):
        f = self.fixture
        (f.root / "leases").write_text(f"0 ignored {CLIENT}\n0 ignored {NEIGHBOR}\n")

        def row(port, remote, reply):
            second = f"src={reply} dst={CLIENT} sport=443 dport={port} " if reply else ""
            return (f"ipv4 2 udp 17 20 src={CLIENT} dst={remote} sport={port} dport=443 "
                    f"bytes=10 {second}bytes=90")

        records = [row(10010, NEIGHBOR, NEIGHBOR), row(10011, PEER, NEIGHBOR),
                   row(10012, PEER, ""), row(10013, PEER, GATEWAY), row(10014, PEER, PEER)]
        f.stub("conntrack", "cat <<'EOF'\n" + "\n".join(records) + "\nEOF")
        f.sample(0)
        # A missing reply must not reuse the preceding record's LAN address.
        self.assertEqual(sorted(line.split("|")[8] for line in f.baseline.read_text().splitlines()),
                         ["10012", "10013", "10014"])

    def use_bindings(self, lab=False):
        # Run the production RAM join, replacing only the kernel dump.
        f = self.fixture
        f.env["GHOSTROUTE_TRAFFIC_STATE_DIR"] = str(f.ram)
        reader = ROUTER / "lan-flow-events.py"
        if lab:
            f.env["GHOSTROUTE_LAB_STATE"] = str(f.ram)
            source = reader.read_text()
            reader = f.root / "lab-reader.py"
            reader.write_text(source.replace("/tmp/ghostroute-lab/state", str(f.ram))
                              .replace("/tmp/ghostroute-lab", str(f.root.resolve()))
                              .replace("/var/lib/misc/dnsmasq.leases", str(f.root / "leases")))
        f.stub("python", f'cd "{f.root}" && exec "{sys.executable}" "$@"')
        f.script.write_text(f.script.read_text().replace("/opt/bin/python3", str(f.root / "python")))
        (f.root / "lan-flow-events.py").write_text(
            "import os,runpy,sys\n"
            f"reader = runpy.run_path({str(reader)!r})\n"
            "if os.getenv('IDENTITIES'): print(os.environ['IDENTITIES'])\n"
            "for row in reader['bindings'](*sys.argv[2:]): print(*row, sep='|')\n")

    def test_quiet_baseline_keeps_short_events_and_initial_bytes_once(self):
        self.use_bindings()
        f = self.fixture
        f.baseline.unlink()
        # A complete nonempty kernel dump, with no eligible LAN flow.
        f.stub("conntrack", """sed 's/192.0.2.10/192.0.2.11/g' "$FIXTURE" """)
        f.sample(100)
        self.assertIn("baseline_initialized", f.status.read_text())
        self.assertEqual(f.baseline.read_bytes(), b"#empty-v1\n")
        self.assertEqual(events["baseline_ids"](f.baseline.read_bytes().splitlines(True)), {})
        self.assertFalse(f.facts.exists())
        born = int(time.time()) - 2
        self.stage({KEY: ("close", "000000aa", born, 10, 990)}, duration=10)
        f.sample(100)
        self.assertEqual(f.baseline.read_bytes(), b"#empty-v1\n")
        self.assertFalse(self.batch.exists())
        self.stage({})
        f.sample(100)
        self.assertIn("no_new_deltas", f.status.read_text())

        # An open stream first seen after the quiet period contributes its
        # initial counters and then only deltas, with the same witnessed ID.
        key = (*KEY[:-1], 10001)
        f.env["IDENTITIES"] = f"{CLIENT}|{PEER}|443|tcp|10001|000000bb"
        f.stub("conntrack", 'cat "$FIXTURE"')
        self.stage({key: ("open", "000000bb", born)}, duration=10)
        f.sample(200)
        self.stage({})
        f.sample(205)
        rows = [line.split("|") for line in f.facts.read_text().splitlines()]
        self.assertEqual([int(row[8]) for row in rows], [1000, 1100, 5])
        self.assertEqual([row[20] for row in rows], [str(born)] * 3)
        self.assertNotEqual(rows[0][24], rows[1][24])
        self.assertEqual(rows[1][24], rows[2][24])

    def test_truncated_baseline_never_accepts_an_event(self):
        f = self.fixture
        f.baseline.write_bytes(b"")
        self.stage({KEY: ("close", "000000aa", int(time.time()) - 2, 10, 990)}, duration=10)
        f.sample(1200)
        self.assertIn("baseline_initialized", f.status.read_text())
        self.assertFalse(f.facts.exists())
        f.sample(1201)
        self.assertEqual(f.totals(), [1])

    def test_terminal_increment_once_without_dns_or_lifetime_replay(self):
        f = self.fixture
        now = int(time.time())
        initial = f.baseline.read_text().replace("10001", "10002").strip()
        for ident, up, down in [("000000ab", 1600, 1000), ("000000aa", 999, 1200),
                                ("000000aa", 1200, 899), ("000000aa", 1005, 2**34 + 900)]:
            f.baseline.write_text(f"{initial}|id-000000aa||{now}\n")
            self.stage({KEY: ("end", ident, up, down)})
            f.sample(10)
        self.assertEqual(f.totals(), [2**34 + 5])
        self.assertEqual(f.facts.read_text().split("|")[6:8], ["5", str(2**34)])
        self.stage({KEY: ("end", "000000aa", 1005, 2**34 + 900)})
        f.sample(10)
        self.assertEqual(f.totals(), [2**34 + 5])

    def test_parallel_streams_equal_bytes_distinct_names_and_tokens(self):
        self.use_bindings()
        f = self.fixture
        born = int(time.time()) - 8
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(born + 1))
        (f.ram / "dns-query-facts.tsv").write_text(
            f"{stamp}|{CLIENT}|video.invalid|A|{PEER}|answer|fixture|ok|source_seconds\n")
        (f.ram / "lan-flow-hosts.tsv").write_text(
            f"{born+3}|{CLIENT}|{PEER}|443|tcp|10002|media.invalid\n"
            f"{born-4}|{CLIENT}|{PEER}|443|tcp|10003|stale.invalid\n")
        self.stage({KEY: ("close", "000000aa", born, 10, 990),
                    (*KEY[:-1], 10003): ("close", "000000bb", born+2, 10, 990)}, duration=20)
        f.sample(1000)
        rows = [line.split("|") for line in f.facts.read_text().splitlines()]
        self.assertCountEqual([row[20:24] for row in rows], [
            [str(born), "media.invalid", "flow_host", str(born+3)],
            [str(born+2), "video.invalid", "dns_answer", str(born+1)]])
        self.assertEqual(len({row[24] for row in rows}), 2)
        for row in rows:
            self.assertEqual(row[6:10], ["10", "990", "1000", "1"])
            self.assertRegex(row[24], r"^[0-9a-f]{16}$")

    def test_verified_answer_requires_original_client_valid_ttl_and_prior_time(self):
        self.use_bindings()
        f = self.fixture
        born = int(time.time()) - 8
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S+0000", time.gmtime(born - 5))
        (f.ram / "dns-query-facts.tsv").write_text(
            f"{stamp}|{CLIENT}|expired.invalid|A|{PEER}|answer|fixture|ok|source_seconds\n")
        (f.ram / "lan-dns-answers.tsv").write_text(
            f"{born-5}|{CLIENT}|{PEER}|expired.invalid|5\n"
            f"{born-2}|192.0.2.55|{PEER}|foreign.invalid|20\n"
            f"{born+1}|{CLIENT}|{PEER}|future.invalid|20\n"
            f"{born-1}|{CLIENT}|{PEER}|active.invalid|8\n")
        self.stage({KEY: ("close", "000000aa", born, 10, 990)}, duration=20)
        f.sample(1000)
        self.assertEqual(f.facts.read_text().strip().split("|")[21:24],
                         ["active.invalid", "dns_answer", str(born-1)])

    def test_shorter_wire_refresh_supersedes_older_ttl_before_birth(self):
        self.use_bindings()
        f = self.fixture
        born = int(time.time()) - 8
        # An independent older text observation has no TTL of its own.
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(born - 20))
        (f.ram / "dns-query-facts.tsv").write_text(
            f"{stamp}|{CLIENT}|old.invalid|A|{PEER}|answer|fixture|ok|source_seconds\n")
        (f.ram / "lan-dns-answers.tsv").write_text(
            f"{born-5}|{CLIENT}|{PEER}|old.invalid|100\n"
            f"{born-2}|{CLIENT}|{PEER}|old.invalid|2\n"
            f"{born+1}|{CLIENT}|{PEER}|old.invalid|60\n"
            f"{born-1}|{CLIENT}|{PEER}|current.invalid|30\n")
        self.stage({KEY: ("close", "000000aa", born, 10, 990)}, duration=20)
        f.sample(1000)
        self.assertEqual(f.facts.read_text().strip().split("|")[21:24],
                         ["current.invalid", "dns_answer", str(born-1)])

    def test_fractional_log_timestamp_respects_the_ten_minute_boundary(self):
        self.use_bindings()
        f = self.fixture
        born = int(time.time()) - 8
        edge = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(born - 600))
        older = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(born - 601))
        (f.ram / "dns-query-facts.tsv").write_text(
            f"{edge}.000Z|{CLIENT}|edge.invalid|A|{PEER}|answer|fixture|ok|source_timestamp\n"
            f"{older}.500Z|{CLIENT}|old.invalid|A|{PEER}|answer|fixture|ok|source_timestamp\n")
        self.stage({KEY: ("close", "000000aa", born, 10, 990)}, duration=20)
        f.sample(1000)
        self.assertEqual(f.facts.read_text().strip().split("|")[21:24],
                         ["edge.invalid", "dns_answer", str(born-600)])

    def test_refresh_after_original_eviction_and_tied_ttls(self):
        name = "one.invalid"
        def revoked(*packets):
            return events["wire_revoked"]({name: 80}, 100, packets)
        self.assertFalse(revoked((78, name, 1), (91, "other.invalid", 0), (101, name, 0)))
        self.assertFalse(revoked((85, name, 0)))
        self.assertTrue(revoked((80, name, 30), (85, name, 0)))
        self.assertTrue(revoked((85, name, 15)))
        self.assertFalse(revoked((85, name, 15), (90, name, 12)))
        for tied in [(12, 10), (10, 12)]:
            self.assertTrue(revoked(*[(90, name, ttl) for ttl in tied]))

    def test_wire_refresh_order_applies_equally_at_birth_and_to_carried_pins(self):
        self.use_bindings()
        f = self.fixture
        born = int(time.time()) - 8
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(born - 20))
        (f.ram / "dns-query-facts.tsv").write_text(
            f"{stamp}|{CLIENT}|one.invalid|A|{PEER}|answer|fixture|ok|source_seconds\n")
        initial = f.baseline.read_text().replace("10001", "10002")
        f.env["IDENTITIES"] = f"{CLIENT}|{PEER}|443|tcp|10001|000000aa"
        wire = f.ram / "lan-dns-answers.tsv"
        for state in ("shared", "dns_answer"):
            with self.subTest(state=state):
                f.baseline.write_text(initial)
                # The older response expired but the newer one was valid.
                answers = (f"{born-5}|{CLIENT}|{PEER}|one.invalid|60\n"
                           f"{born-6}|{CLIENT}|{PEER}|one.invalid|0\n")
                if state == "shared":
                    answers += f"{born-4}|{CLIENT}|{PEER}|two.invalid|60\n"
                wire.write_text(answers)
                self.stage({(*KEY[:-1], 10001): ("open", "000000aa", born)}, duration=12)
                f.sample(200)
                first = f.facts.read_text().splitlines()[-1].split("|")
                self.assertEqual(first[22], state)
                self.stage({})
                f.sample(210)
                self.assertEqual(f.facts.read_text().splitlines()[-1].split("|")[21:-1], first[21:-1])
                # A later pre-birth refresh, outside the log duplicate window,
                # supersedes that wire observation and expires exactly at birth.
                wire.write_text(f"{born-2}|{CLIENT}|{PEER}|one.invalid|2\n"
                                f"{born-5}|{CLIENT}|{PEER}|one.invalid|60\n")
                self.stage({})
                f.sample(220)
                self.assertEqual(f.facts.read_text().splitlines()[-1].split("|")[21:-1], ["", "expired", "", first[24]])

    def test_later_independent_log_lookup_survives_earlier_expiry(self):
        self.use_bindings()
        f = self.fixture
        born = int(time.time()) - 8
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(born - 2))
        (f.ram / "dns-query-facts.tsv").write_text(
            f"{stamp}|{CLIENT}|video.invalid|A|{PEER}|answer|fixture|ok|source_seconds\n")
        (f.ram / "lan-dns-answers.tsv").write_text(f"{born-5}|{CLIENT}|{PEER}|video.invalid|1\n")
        self.stage({KEY: ("close", "000000aa", born, 10, 990)}, duration=20)
        f.sample(1000)
        self.assertEqual(f.facts.read_text().strip().split("|")[21:24],
                         ["video.invalid", "dns_answer", str(born-2)])

    def test_expired_dns_is_not_an_unbound_stream(self):
        self.use_bindings()
        f = self.fixture
        born = int(time.time()) - 8
        (f.ram / "lan-dns-answers.tsv").write_text(
            f"{born-5}|{CLIENT}|{PEER}|expired.invalid|5\n")
        self.stage({KEY: ("close", "000000aa", born, 10, 990)}, duration=20)
        f.sample(1000)
        self.assertEqual(f.facts.read_text().strip().split("|")[21:24], ["", "expired", ""])

    def publish_lab_wire(self, born, names, ttl):
        f = self.fixture
        mac = "02:00:00:00:00:01"
        (f.root / "leases").write_text(f"0 {mac} {CLIENT}\n")
        dns = runpy.run_path(str(ROUTER / "lan-dns-answers.py"))
        path = str(f.ram / "lan-dns-answers.tsv")
        (f.ram / "lan-dns-answers.tsv").unlink(missing_ok=True)
        dns["publish"](path, {(born-5, CLIENT, PEER, name, ttl) for name in names}, born-10,
                       {CLIENT: bytes.fromhex(mac.replace(":", ""))})

    def test_wire_reader_requires_the_same_file_generation_and_one_current_owner(self):
        f = self.fixture
        born = int(time.time()) - 8
        self.publish_lab_wire(born, ["old.invalid"], 600)
        wire = f.ram / "lan-dns-answers.tsv"
        leases = f.root / "leases"
        def verify():
            return events["wire_owners"](str(wire), born, leases)
        self.assertEqual(verify(), {CLIENT})
        original = leases.read_text()
        for invalid in ("", original + original, str(born) + original[1:], "0 bad " + CLIENT):
            leases.write_text(invalid)
            self.assertEqual(verify(), set())
        leases.write_text(original)
        new = wire.with_suffix(".new")
        new.write_bytes(wire.read_bytes())
        new.replace(wire)
        self.assertEqual(verify(), set())
        (f.ram / "lan-dns-answers.tsv.lock").unlink()
        self.assertEqual(verify(), set())

    def test_lab_skipped_wire_reader_cannot_reassign_a_previous_lease(self):
        self.use_bindings(lab=True)
        f = self.fixture
        born = int(time.time()) - 8
        f.env["IDENTITIES"] = f"{CLIENT}|{PEER}|443|tcp|10001|000000aa"
        f.baseline.write_text(f.baseline.read_text().replace("10001", "10002"))
        self.publish_lab_wire(born, ["old.invalid"], 600)
        # A previous matching log entry cannot substitute for an invalid batch.
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(born - 5))
        (f.ram / "dns-query-facts.tsv").write_text(
            f"{stamp}|{CLIENT}|old.invalid|A|{PEER}|answer|fixture|ok|source_seconds\n")
        (f.root / "leases").write_text(f"0 02:00:00:00:00:02 {CLIENT}\n")
        self.stage({(*KEY[:-1], 10001): ("open", "000000aa", born)}, duration=12)
        f.sample(200)
        self.assertNotIn("old.invalid", f.facts.read_text())
        self.assertEqual(f.facts.read_text().splitlines()[-1].split("|")[6:9], ["200", "900", "1100"])

    def test_lab_late_direct_proof_updates_only_future_increments(self):
        self.use_bindings(lab=True)
        f = self.fixture
        initial = f.baseline.read_text().replace("10001", "10002")
        f.env["IDENTITIES"] = f"{CLIENT}|{PEER}|443|tcp|10001|000000aa"
        born = int(time.time()) - 8
        wire, host = (f.ram / path for path in ("lan-dns-answers.tsv", "lan-flow-hosts.tsv"))
        for state in ("expired", "shared"):
            f.baseline.write_text(initial)
            host.write_text("")
            if state == "expired":
                self.publish_lab_wire(born, ["old.invalid"], 5)
            else:
                self.publish_lab_wire(born, ["one.invalid", "two.invalid"], 10)
            self.stage({(*KEY[:-1], 10001): ("open", "000000aa", born)}, duration=12)
            f.sample(200)
            first = f.facts.read_text()
            proof = first.splitlines()[-1].split("|")
            self.assertEqual(proof[22], state)
            # A fresh-looking text lookup cannot restore expired wire evidence.
            wire.write_text("")
            stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(born - 4))
            log = f.ram / "dns-query-facts.tsv"
            log.write_text(f"{stamp}|{CLIENT}|one.invalid|A|{PEER}|answer|fixture|ok|source_seconds\n")
            self.stage({})
            f.sample(210)
            self.assertEqual(f.facts.read_text().splitlines()[-1].split("|")[20:-1], proof[20:-1])
            log.write_text("")
            host.write_text(f"{born+3}|{CLIENT}|{PEER}|443|tcp|10001|one.invalid\n")
            self.stage({})
            f.sample(230)
            host.write_text("")
            self.stage({})
            f.sample(250)
            self.assertTrue(f.facts.read_text().startswith(first))
            for row in f.facts.read_text().splitlines()[-2:]:
                self.assertEqual(row.split("|")[8], "20")
                self.assertEqual(row.split("|")[21:-1], ["one.invalid", "flow_host", str(born+3), proof[24]])

    def test_late_proof_requires_complete_lab_handoff_and_intact_origin(self):
        f = self.fixture
        prefix = f.baseline.read_text().strip()
        now = int(time.time())
        born = now - 8
        stream = hashlib.sha256(f"{CLIENT}|{PEER}|443|tcp|10001|000000aa|{born}".encode()).hexdigest()[:16]
        host = f.ram / "lan-flow-hosts.tsv"
        host.write_text(f"{born}|{CLIENT}|{PEER}|443|tcp|10001|one.invalid\n")
        base = str(f.baseline)
        bindings = events["bindings"]
        descriptor = "5:one.invalid,5:two.invalid"

        def proof(value=descriptor, stream_key=stream, corrupt=False, state="shared"):
            digest = hashlib.sha256(
                f"shared-v1|{CLIENT}|{PEER}|443|tcp|{stream_key}|{born}|{value}".encode()).hexdigest() if value else ""
            if corrupt:
                digest = "0" * 64
            f.baseline.write_text(f"{prefix}|id-000000aa|{born}|{born}|{digest}|{state}|{value}|{stream_key}\n")
            return [row[9] for row in bindings(self.batch, "", host, int(time.time()), base)]

        self.stage({})
        self.assertEqual(proof(), [])  # Production does not promote.
        with patch.dict(bindings.__globals__, BASELINE=base), patch.dict(
                events["os"].environ, GHOSTROUTE_LAB_STATE=str(f.ram)):
            self.assertEqual(proof(), ["flow_host"])
            self.assertEqual(proof(corrupt=True), [])
            self.assertEqual(proof(stream_key="0" * 16), [])
            self.assertEqual(proof("", stream_key="0" * 16, state="expired"), [])
            self.assertEqual(proof("", state="conflict"), [])
            for value in ("", "5:one.invalid", "5:one.invalid,5:one.invalid",
                          "05:one.invalid,5:two.invalid", "5:two.invalid,5:one.invalid",
                          "5:one.invalid,601:two.invalid", "5:one.invalid,5:bad..invalid"):
                self.assertEqual(proof(value), [], value)
            self.assertEqual(proof("5:other.invalid,5:two.invalid"), ["conflict"])
            self.stage({}, age=46)
            self.assertEqual(proof(), [])
            self.stage({}, inode=f.baseline.stat().st_ino + 1)
            self.assertEqual(proof(), [])
            self.stage({})
            self.batch.write_text(self.batch.read_text().strip() + "|partial\n")
            self.assertEqual(proof(), [])
            self.stage({})
            host.write_text(f"{born+4}|{CLIENT}|{PEER}|443|tcp|10001|one.invalid\n"
                            f"{born}|{CLIENT}|{PEER}|443|tcp|10002|one.invalid\n")
            self.assertEqual(proof("", state="expired"), [])
            host.write_text("".join(f"{born}|{CLIENT}|{PEER}|443|tcp|10001|{name}.invalid\n"
                                    for name in ("one", "two")))
            self.assertEqual(proof("", state="expired"), ["conflict"])
            self.assertEqual(proof(), ["conflict"])

    def test_lab_matching_wire_expiry_vetoes_shared_upgrade_permanently(self):
        self.use_bindings(lab=True)
        f = self.fixture
        born = int(time.time()) - 8
        f.env["IDENTITIES"] = f"{CLIENT}|{PEER}|443|tcp|10001|000000aa"
        f.baseline.write_text(f.baseline.read_text().replace("10001", "10002"))
        wire = f.ram / "lan-dns-answers.tsv"
        self.publish_lab_wire(born, ["one.invalid", "two.invalid"], 10)
        self.stage({(*KEY[:-1], 10001): ("open", "000000aa", born)}, duration=12)
        f.sample(200)
        first = f.facts.read_text().splitlines()[-1].split("|")
        self.assertEqual(first[22], "shared")
        (f.ram / "lan-flow-hosts.tsv").write_text(f"{born}|{CLIENT}|{PEER}|443|tcp|10001|one.invalid\n")
        self.publish_lab_wire(born, ["one.invalid"], 5)
        for size in (220, 230):
            self.stage({})
            f.sample(size)
            self.assertEqual(f.facts.read_text().splitlines()[-1].split("|")[21:-1], ["", "expired", "", first[24]])
            wire.write_text("")

    def test_lab_late_shared_set_cannot_name_an_initially_blank_stream_after_rotation(self):
        self.use_bindings(lab=True)
        f = self.fixture
        born = int(time.time()) - 8
        f.env["IDENTITIES"] = f"{CLIENT}|{PEER}|443|tcp|10001|000000aa"
        f.baseline.write_text(f.baseline.read_text().replace("10001", "10002"))
        self.stage({(*KEY[:-1], 10001): ("open", "000000aa", born)}, duration=12)
        f.sample(200)
        first = f.facts.read_text().splitlines()[-1].split("|")
        self.assertEqual(first[21:24], ["", "", ""])
        for size, names in [(220, ("one", "two")), (230, ("one",))]:
            self.publish_lab_wire(born, [f"{name}.invalid" for name in names], 10)
            self.stage({})
            f.sample(size)
            self.assertEqual(f.facts.read_text().splitlines()[-1].split("|")[21:-1], ["", "conflict", "", first[24]])

    def test_conflicting_names_stay_unassigned(self):
        self.use_bindings()
        f = self.fixture
        born = int(time.time()) - 8
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S+0000", time.gmtime(born - 5))
        (f.ram / "dns-query-facts.tsv").write_text("".join(
            f"{stamp}|{CLIENT}|{name}.invalid|A|{PEER}|answer|fixture|ok|source_seconds\n"
            for name in ("second", "first", "second")))
        (f.ram / "lan-flow-hosts.tsv").write_text("".join(
            f"{born}|{CLIENT}|{PEER}|443|tcp|{sport}|{name}.invalid\n"
            for sport, name in [(10002, "first"), (10002, "second"), (10004, "other"), (10005, "second")]))
        self.stage({KEY: ("close", "000000aa", born, 10, 990),
                    (*KEY[:-1], 10003): ("close", "000000bb", born, 10, 990),
                    (*KEY[:-1], 10004): ("close", "000000cc", born, 10, 990),
                    (*KEY[:-1], 10005): ("close", "000000dd", born, 10, 990)}, duration=20)
        f.sample(1000)
        rows = [line.split("|") for line in f.facts.read_text().splitlines()]
        shared = next(row for row in rows if row[22] == "shared")
        proof = "5:first.invalid,5:second.invalid"
        digest = hashlib.sha256(f"shared-v1|{CLIENT}|{PEER}|443|tcp|{shared[24]}|{born}|{proof}".encode()).hexdigest()
        self.assertCountEqual([row[21:24] for row in rows], [
            ["", "conflict", ""], ["", "conflict", ""], [digest, "shared", proof],
            ["second.invalid", "flow_host", str(born)]])

    def test_wire_only_shared_set_survives_eviction_but_not_late_conflict(self):
        self.use_bindings()
        f = self.fixture
        born = int(time.time()) - 8
        key = (*KEY[:-1], 10001)
        f.baseline.write_text(f.baseline.read_text().replace("10001", "10002"))
        f.env["IDENTITIES"] = f"{CLIENT}|{PEER}|443|tcp|10001|000000aa"
        wire = f.ram / "lan-dns-answers.tsv"
        wire.write_text(f"{born-5}|{CLIENT}|{PEER}|second.invalid|20\n"
                        f"{born-6}|{CLIENT}|{PEER}|first.invalid|20\n"
                        f"{born-5}|{CLIENT}|{PEER}|expired.invalid|5\n")
        self.stage({key: ("open", "000000aa", born)}, duration=12)
        f.sample(200)
        first = f.facts.read_text().splitlines()[-1].split("|")
        self.assertEqual(first[22:24], ["shared", "6:first.invalid,5:second.invalid"])
        wire.write_text("")
        self.stage({})
        f.sample(300)
        self.assertEqual(f.facts.read_text().splitlines()[-1].split("|")[20:-1], first[20:-1])
        wire.write_text(f"{born-3}|{CLIENT}|{PEER}|other.invalid|10\n")
        self.stage({})
        f.sample(400)
        self.assertEqual(f.facts.read_text().splitlines()[-1].split("|")[21:-1], ["", "conflict", "", first[24]])

    def test_failed_bindings_discard_partial_and_carried_names_but_keep_deltas(self):
        self.use_bindings()
        f = self.fixture
        born = int(time.time()) - 8
        f.baseline.write_text(f.baseline.read_text().rstrip() +
            f"|id-000000aa|{born}|{born}|old.invalid|dns_answer|{born}|{'a'*16}\n")
        # A late error occurs after one plausible binding has already streamed.
        f.env["IDENTITIES"] = (f"{CLIENT}|{PEER}|443|tcp|10001|000000aa\n"
            f"bind|{CLIENT}|{PEER}|443|tcp|10002|000000bb|{born}|partial.invalid|dns_answer|{born}|{'b'*16}\n"
            "bindings_failed")
        self.stage({KEY: ("close", "000000bb", born, 10, 990)}, duration=12)
        f.sample(1200)
        rows = [line.split("|") for line in f.facts.read_text().splitlines()]
        self.assertCountEqual([row[8] for row in rows], ["200", "1000"])
        for row in rows:
            self.assertEqual(row[21:-1], ["", "bindings_failed", "", ""])
        self.assertIn("|id-000000aa|", f.baseline.read_text())
        self.assertNotIn(".invalid", f.baseline.read_text())

    def test_large_shared_set_retains_only_legacy_digest(self):
        self.use_bindings()
        f = self.fixture
        born = int(time.time()) - 8
        names = sorted(f"host{index}.long-name.invalid" for index in range(24))
        (f.ram / "lan-dns-answers.tsv").write_text("".join(
            f"{born-5}|{CLIENT}|{PEER}|{name}|20\n" for name in names))
        self.stage({KEY: ("close", "000000aa", born, 10, 990)}, duration=20)
        f.sample(1000)
        digest = hashlib.sha256("\n".join(names).encode()).hexdigest()
        self.assertEqual(f.facts.read_text().split("|")[21:24], [digest, "shared", ""])

    def test_only_a_proven_expiry_revokes_a_shared_set(self):
        self.use_bindings()
        f = self.fixture
        born = int(time.time()) - 8
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(born - 4))
        f.baseline.write_text(f.baseline.read_text().replace("10001", "10002"))
        f.env["IDENTITIES"] = f"{CLIENT}|{PEER}|443|tcp|10001|000000aa"
        (f.ram / "dns-query-facts.tsv").write_text("".join(
            f"{stamp}|{CLIENT}|{name}.invalid|A|{PEER}|answer|fixture|ok|source_seconds\n"
            for name in ("first", "second")))
        self.stage({(*KEY[:-1], 10001): ("open", "000000aa", born)}, duration=12)
        f.sample(200)
        # A text duplicate suppresses its own timestamp, not the valid packet.
        for ttl, expected in [(10, "shared"), (4, "expired")]:
            (f.ram / "lan-dns-answers.tsv").write_text(f"{born-4}|{CLIENT}|{PEER}|first.invalid|{ttl}\n")
            self.stage({})
            f.sample(400 - ttl)
            self.assertEqual(f.facts.read_text().splitlines()[-1].split("|")[22], expected)

    def test_too_many_dns_names_never_become_a_partial_consensus(self):
        self.use_bindings()
        f = self.fixture
        born = int(time.time()) - 8
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(born))
        (f.ram / "dns-query-facts.tsv").write_text("".join(
            f"{stamp}|{CLIENT}|cdn{i}.invalid|A|{PEER}|answer|fixture|ok|source_seconds\n"
            for i in range(33)))
        self.stage({KEY: ("close", "000000aa", born, 10, 990)}, duration=20)
        f.sample(1000)
        self.assertEqual(f.facts.read_text().split("|")[21:24], ["", "conflict", ""])

    def test_udp_quiet_poll_requires_proven_continuity_for_the_next_delta(self):
        self.use_bindings()
        f = self.fixture
        # The same client and peer can keep sending or reopen after an idle
        # poll. Never infer a new start from renewed byte activity.
        f.stub("conntrack", """sed 's/tcp 6 100 ESTABLISHED/udp 17 100/; s/443/50000/g' "$FIXTURE" """)
        born = int(time.time()) - 4
        key = (CLIENT, PEER, 50000, "udp", 10001)
        f.env["IDENTITIES"] = f"{CLIENT}|{PEER}|50000|udp|10001|000000aa"
        self.stage({key: ("open", "000000aa", born)}, duration=10)
        f.sample(200)
        self.stage({})
        f.sample(200)
        self.assertIn("no_new_deltas", f.status.read_text())
        self.stage({})
        f.sample(350)
        # Now lose the event handoff while the counters are idle.
        f.sample(350)
        self.stage({})
        f.sample(450)
        rows = [r.split("|") for r in f.facts.read_text().splitlines()]
        self.assertEqual([int(row[8]) for row in rows], [1100, 150, 100])
        self.assertEqual([row[20] for row in rows[:2]], [str(born)] * 2)
        self.assertTrue(rows[0][24])
        self.assertEqual(rows[1][24], rows[0][24])
        self.assertEqual(len(rows[2]), 21)
        self.assertTrue(rows[2][20].startswith("i1:"))

    def test_verified_active_stream_survives_hour_without_a_new_lookup(self):
        self.use_bindings()
        f = self.fixture
        now = int(time.time())
        f.env["IDENTITIES"] = f"{CLIENT}|{PEER}|443|tcp|10001|000000aa"
        previous = f.baseline.read_text().strip()
        original = f"{now-7200}|video.invalid|dns_answer|{now-7210}|0000000000000001"
        f.baseline.write_text(f"{previous}|id-000000aa|{now-7200}|{now-300}|{original.split('|', 1)[1]}\n")
        self.stage({})
        f.sample(1250)
        self.assertEqual(f.facts.read_text().strip().split("|")[20:-1], original.split("|"))

    def test_late_conflict_or_proven_expiry_revokes_only_future_deltas(self):
        self.use_bindings()
        f = self.fixture
        initial = f.baseline.read_text().replace("10001", "10002")
        key = (*KEY[:-1], 10001)
        f.env["IDENTITIES"] = f"{CLIENT}|{PEER}|443|tcp|10001|000000aa"
        born = int(time.time()) - 8
        stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(born - 4))
        dns, host, wire = (f.ram / file for file in ("dns-query-facts.tsv", "lan-flow-hosts.tsv", "lan-dns-answers.tsv"))
        for pinned, reason in [("dns_answer", "conflict"), ("flow_host", "conflict"), ("dns_answer", "expired")]:
            f.baseline.write_text(initial)
            host.write_text(f"{born}|{CLIENT}|{PEER}|443|tcp|10001|one.invalid\n" if pinned == "flow_host" else "")
            dns.write_text(f"{stamp}|{CLIENT}|one.invalid|A|{PEER}|answer|fixture|ok|source_seconds\n" if pinned == "dns_answer" else "")
            self.stage({key: ("open", "000000aa", born)}, duration=12)
            f.sample(200)
            first = f.facts.read_text()
            label = first.splitlines()[-1].split("|")
            self.assertEqual(label[21:23], ["one.invalid", pinned])
            host.write_text("")
            dns.write_text("")
            if reason == "expired":
                wire.write_text(f"{born-4}|{CLIENT}|{PEER}|one.invalid|0\n")
            elif pinned == "dns_answer":
                host.write_text(f"{born}|{CLIENT}|{PEER}|443|tcp|10001|two.invalid\n")
            else:
                dns.write_text(f"{stamp}|{CLIENT}|two.invalid|A|{PEER}|answer|fixture|ok|source_seconds\n")
            self.stage({})
            f.sample(300)
            for file in (dns, host, wire):
                file.write_text("")
            self.stage({})
            f.sample(350)
            self.assertTrue(f.facts.read_text().startswith(first))
            for line in f.facts.read_text().splitlines()[-2:]:
                self.assertEqual(line.split("|")[21:-1], ["", reason, "", label[24]])

    def midnight_clock(self):
        # 2024-01-01 00:01 UTC, independent of the test host timezone.
        self.fixture.env.update(TZ="UTC", MIDNIGHT="1")

    def test_midnight_preserves_validated_stream_and_closed_event(self):
        self.midnight_clock()
        self.use_bindings()
        f = self.fixture
        f.env["IDENTITIES"] = f"{CLIENT}|{PEER}|443|tcp|10001|000000aa"
        f.baseline.write_text(f.baseline.read_text().strip() +
            "|id-000000aa|1704066900|1704066960|one.invalid|dns_answer|1704066895|0000000000000001\n")
        self.batch.write_text(f"{f.baseline.stat().st_ino}|1704066960|1704067255|2023-12-31\n"
                              f"{CLIENT}|{PEER}|443|tcp|10002|close|000000bb|1704067000|10|500\n")
        f.sample(1050)
        rows = [line.split("|") for line in f.facts.read_text().splitlines()]
        self.assertEqual([row[8] for row in rows], ["50", "510"])
        self.assertEqual(rows[0][20:23], ["1704066900", "one.invalid", "dns_answer"])
        self.assertEqual(rows[1][20], "1704067000")

    def test_midnight_rejects_wrong_date_stale_or_unsupported_conversion(self):
        self.midnight_clock()
        f = self.fixture
        for start, day, unsupported in [(1704066960, "2024-01-01", "0"), (1704067210, "2023-12-31", "0"),
                                        (1704066960, "2023-12-31", "1"), (1704066900, "2023-12-31", "0")]:
            self.batch.write_text(f"{f.baseline.stat().st_ino}|{start}|1704067255|{day}\n"
                                  f"{CLIENT}|{PEER}|443|tcp|10002|10|500\n")
            f.sample(1000, NO_EPOCH=unsupported)
            self.assertFalse(f.facts.exists())

    def test_udp_delayed_log_enriches_only_subsequent_increments_and_close(self):
        self.use_bindings()
        f = self.fixture
        f.stub("conntrack", """sed 's/tcp 6 100 ESTABLISHED/udp 17 100/' "$FIXTURE" """)
        f.env["IDENTITIES"] = f"{CLIENT}|{PEER}|443|udp|10001|000000aa"
        key = CLIENT, PEER, 443, "udp", 10001
        born = int(time.time()) - 15
        self.stage({key: ("open", "000000aa", born)}, duration=30)
        f.sample(100)
        first = f.facts.read_text()
        self.assertEqual(first.strip().split("|")[20:24], [str(born), "", "", ""])
        def answer(offset, name, client=CLIENT, precision="source_seconds"):
            ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(born + offset))
            return f"{ts}|{client}|{name}.invalid|A|{PEER}|answer|fixture|ok|{precision}\n"
        dns = f.ram / "dns-query-facts.tsv"
        dns.write_text(answer(-600, "video") + answer(1, "late") + answer(-601, "old")
                       + answer(-3, "other", "192.0.2.11") + answer(-1, "approx", precision="snapshot_approx"))
        self.stage({})
        f.sample(200)
        self.assertTrue(f.facts.read_text().startswith(first))
        dns.unlink()
        self.stage({})
        f.sample(300)
        self.stage({key: ("end", "000000aa", 305, 2**33 + 900)})
        del f.env["IDENTITIES"]
        f.stub("conntrack", 'cat "$FIXTURE"')
        f.sample(300)
        rows = [line.split("|") for line in f.facts.read_text().splitlines()]
        self.assertEqual([int(row[8]) for row in rows], [1000, 100, 100, 2**33 + 5])
        self.assertEqual(len({row[24] for row in rows}), 1)
        for row in rows[1:]:
            self.assertEqual(row[20:24], [str(born), "video.invalid", "dns_answer", str(born-600)])

    def test_fact_cap_keeps_largest_combined_deltas_and_reports_loss(self):
        f = self.fixture
        self.stage({KEY: (7, 2**33), (CLIENT, "198.51.100.21", 443, "tcp", 10002): (0, 2**32)})
        f.sample(1010, GHOSTROUTE_LAN_FLOW_MAX_FACTS="1")
        self.assertEqual(f.totals(), [2**33 + 7])
        self.assertIn(f"dropped_groups=2|dropped_bytes={2**32 + 10}|", f.status.read_text())
        f.sample(1011)
        self.assertEqual(f.totals(), [2**33 + 7, 1])

    def test_input_cap_preserves_last_full_sample_and_requires_a_new_baseline(self):
        f = self.fixture
        f.env["GHOSTROUTE_LAN_FLOW_MAX_ROWS"] = "1"
        f.sample(1010)
        self.assertEqual(f.totals(), [10])
        before = f.baseline.read_bytes()
        self.stage({KEY: (7, 700)})
        f.stub("conntrack", 'cat "$FIXTURE" "$FIXTURE"')
        for size in (1020, 1030):
            f.sample(size)
            self.assertEqual(f.totals(), [10])
            self.assertEqual(f.baseline.read_bytes(), before)
            self.assertIn("partial|reason=input_capped|rows=1|facts=0|", f.status.read_text())
            self.assertIn("input_capped=1|dropped_groups=0|dropped_bytes=0|", f.status.read_text())

        # A newer status must not erase the gap. A completed flow from the
        # skipped interval cannot be replayed against the next baseline.
        f.memory.write_text("MemAvailable: 1024 kB\n")
        f.sample(1040)
        self.assertIn("memory_low", f.status.read_text())
        f.memory.write_text("MemAvailable: 262144 kB\n")
        f.stub("conntrack", 'cat "$FIXTURE"')
        f.sample(1050)
        self.assertIn("baseline_initialized", f.status.read_text())
        self.assertFalse(self.batch.exists())
        self.assertEqual(f.totals(), [10])
        f.sample(1051)
        self.assertEqual(f.totals(), [10, 1])

    def test_parallel_completed_flows_are_grouped_without_lifetime_replay(self):
        f = self.fixture
        self.stage({KEY: (7, 700), (*KEY[:-1], 10003): (7, 700), (*KEY[:-1], 10004): None})
        f.sample(1010)
        self.assertEqual(f.totals(), [10, 1414])
        row = f.facts.read_text().splitlines()[-1].split("|")
        self.assertEqual(row[6:12], ["14", "1400", "1414", "2", "conntrack_event_delta", "observed_delta"])
        self.assertFalse(self.batch.exists())
        f.sample(1020)
        self.assertEqual(f.totals(), [10, 1414, 10])

    def test_legacy_open_counts_initial_bytes_then_only_snapshot_increments(self):
        f = self.fixture
        f.baseline.write_text(f.baseline.read_text().replace("10001", "9999"))
        self.stage({(*KEY[:-1], 10001): ("open",)})
        f.sample(1100)
        f.sample(1105)
        self.assertEqual(f.totals(), [2000, 5])

    def test_duplicate_event_does_not_skip_the_next_tuple(self):
        f = self.fixture
        self.stage({KEY: (30, 50), (*KEY[:-1], 10003): (80, 120)})
        header, duplicate, valid = self.batch.read_text().splitlines()
        self.batch.write_text("\n".join([header, duplicate, duplicate, valid, ""]))
        f.sample(1000)
        self.assertEqual(f.totals(), [200])

    def test_reuse_stale_wrong_day_and_wrong_baseline(self):
        f = self.fixture
        for result in (None, ("open",), (1000, 1000)):
            self.stage({(*KEY[:-1], 10001): result})
            f.sample(2000)
            self.assertFalse(f.facts.exists())
        for options in ({"age": 60}, {"inode": 123}):
            self.stage({KEY: (200, 400)}, **options)
            f.sample(2000)
            self.assertFalse(f.facts.exists())
        self.stage({KEY: (200, 400)})
        self.batch.write_text(self.batch.read_text().replace(time.strftime("%Y-%m-%d"), "1970-01-01"))
        f.sample(2000)
        self.assertFalse(f.facts.exists())

    def test_disabled_listener_leaves_regular_poll_intact(self):
        f = self.fixture
        self.stage({KEY: (100, 400)})
        (f.ram / "events.disabled").touch()
        f.sample(1210)
        self.assertEqual(f.totals(), [210])

    def test_publish_recovery_is_exactly_once(self):
        f = self.fixture
        self.stage({KEY: (100, 400)})
        f.sample(1100, error=True, FAIL_MOVE="current")
        f.sample(1200)
        self.assertEqual(f.totals(), [100, 500, 100])


if __name__ == "__main__":
    unittest.main()
