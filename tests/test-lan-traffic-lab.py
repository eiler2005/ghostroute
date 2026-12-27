#!/usr/bin/env python3
"""Synthetic traffic only. No router, native extensions or network required."""
import errno
import importlib.util
import json
from pathlib import Path
import runpy
import socket
import struct
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/router"
spec = importlib.util.spec_from_file_location("lab", ROOT / "lan-traffic-lab.py")
lab = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lab)
dpi = lab.module("lan-flow-ndpi")
CLIENT = "192.0.2.1"
REMOTE = "198.51.100.1"
UDP = CLIENT, REMOTE, "3478", "udp", "11111"
UDP_EVENT = CLIENT, REMOTE, 3478, "udp", 11111
TCP = CLIENT, REMOTE, "443", "tcp", "22222"


def sample(up, down, client=1, identity=1):
    flow = ((identity, 2), (up, down), (0, 0))
    return {"stamp": up, "devices": {CLIENT: (client, (up, down) * 3)},
            "flows": {UDP: flow, TCP: flow}, "cache": None, "wan": None}


class LabTest(unittest.TestCase):
    def test_native_labels_require_full_evidence_and_release_all_flows(self):
        native = Mock()
        native.ffi.string.side_effect = lambda value, *args: value
        native.lib.engine_lib_ndpi_version.return_value = b"5.0-test"
        native.ffi.new.return_value.src_ip = [0]
        native.ffi.new.return_value.dst_ip = [0]
        native.lib.meter_update_flow.return_value = 0
        packet = struct.pack("!BBHHHBBH4s4sHHHH", 0x45, 0, 29, 1, 0, 64, 17, 0,
                             socket.inet_aton(CLIENT), socket.inet_aton(REMOTE),
                             11111, 3478, 9, 0) + b"x"
        with patch.dict("sys.modules", {"_lib_engine": native}):
            engine = dpi.Engine()
            for slot, (guessed, confidence, label) in enumerate((
                    (False, dpi.FULL_DPI, b"STUN"), (True, dpi.FULL_DPI, b"Video"),
                    (False, dpi.FULL_DPI-1, b"Video"), (False, dpi.FULL_DPI, b"Unknown"))):
                native.lib.meter_initialize_flow.return_value = Mock(
                    guessed=guessed, confidence=confidence, application_name=label)
                for tick in range(dpi.PER_FLOW + 3):
                    engine.add(slot, packet, tick)
                self.assertEqual(engine.flows[slot][1], dpi.PER_FLOW)
            self.assertEqual(engine.finish(), {0: "STUN"})
            self.assertEqual(native.lib.meter_free_flow.call_count, 4)
            native.lib.dissector_cleanup.assert_called_once_with(engine.ctx)
            self.assertFalse(engine.flows)
            native.lib.engine_lib_ndpi_version.return_value = b"incompatible"
            with self.assertRaisesRegex(ValueError, "version"):
                dpi.Engine()

    def test_partial_native_samples_never_publish_guessed_usage(self):
        for dropped, limit, expected in ((0, 2, "ok"), (1, 2, "incomplete"), (0, 1, "incomplete")):
            with self.subTest(dropped=dropped, limit=limit), \
                    patch.object(dpi, "socket") as network, patch.object(dpi, "resource"), \
                    patch.object(dpi, "os") as system, patch.object(dpi, "attach"), \
                    patch.object(dpi, "Engine") as create, patch.object(dpi, "MAX_PACKETS", limit), \
                    patch.object(dpi, "time") as clock:
                clock.monotonic.side_effect = [0, 0.1, 2]
                sock = network.socket.return_value.__enter__.return_value
                sock.recv.return_value = b"invalid"
                sock.getsockopt.return_value = struct.pack("=II", 1, dropped)
                create.return_value.flows = {}
                create.return_value.finish.return_value = {}
                result = dpi.collect([], {}, 1)
                self.assertEqual(result["status"], expected)
                if expected == "incomplete":
                    self.assertEqual(result, {"status": "incomplete"})
                sock.recv.assert_called_once_with(dpi.MAX_LEN)
                system.setuid.assert_called_once_with(65534)

    def setUp(self):
        self.before = sample(10, 20)
        self.after = sample(50, 80)
        self.tags = {UDP: (12, (1, 21), "Zoom"), TCP: (2, (0, 4), "SSL/TLS")}

    def count(self, names, after=None, last=None):
        data = lab.tally(self.before, after or self.after, self.tags, last or self.tags, names)
        for key in ("combined", "transport", "bwdpi", "ndpi"):
            self.assertEqual(sum(data[key].values()), data["sampled_bytes"])
        self.assertNotIn(CLIENT, json.dumps(data))
        self.assertNotIn("Zoom", json.dumps(data))
        return data

    def test_conflict_agreement_and_generic(self):
        result = self.count({UDP: "STUN.Zoom", TCP: "Zoom"})
        self.assertEqual(result["combined"], {"service": 100, "generic": 100})
        self.assertEqual(result["sampled_bytes"], 200)
        self.assertEqual(result["ndpi"], {"service": 100, "unknown": 100})
        self.assertEqual(self.count({UDP: "STUN.Discord"})["combined"]["conflict"], 100)

    def test_require_stable_label_and_client(self):
        self.assertEqual(self.count({UDP: "STUN"}, last={UDP: (13, (1, 21), "Zoom")})
                         ["combined"], {"stun": 100, "unknown": 100})
        for item in (sample(11, 90, client=2), sample(20, 40, identity=2), sample(11, 19)):
            self.assertEqual(self.count({UDP: "Zoom"}, after=item)["sampled_bytes"], 0)

    def test_child_result_must_use_exact_slot(self):
        for result, expected in (({"status": "incomplete"}, ("incomplete", 0, {})),
                                 ({"status": "ok", "seen": 1, "labels": {"0": "STUN", "-1": "Zoom"}},
                                  ("ok", 1, {UDP: "STUN"}))):
            with patch.object(lab, "worker_reply", return_value=json.dumps(result)):
                self.assertEqual(lab.native([UDP]), expected)
        with patch.object(lab, "worker_reply", side_effect=OSError):
            self.assertEqual(lab.native([UDP]), ("unavailable", 0, {}))

    def test_worker_drains_while_waiting_and_does_not_block_on_large_pipes(self):
        # A local fixture replaces only the native library and packet capture.
        with tempfile.TemporaryDirectory() as root:
            worker = Path(root) / "worker.py"
            worker.write_text("import sys, time\n"
                              "data = sys.stdin.buffer.read()\n"
                              "time.sleep(0.35)\n"
                              "sys.stdout.buffer.write(data)\n")
            with patch.object(lab, "__file__", str(worker)):
                waits = []
                original = lab.select.select
                def observe(*args):
                    ready = original(*args)
                    if not any(ready):
                        waits.append(True)
                    return ready
                drain = Mock()
                with patch.object(lab.select, "select", side_effect=observe):
                    self.assertEqual(lab.worker_reply(b"x"*100000, drain), b"x"*100000)
                self.assertTrue(waits)
                self.assertGreater(drain.call_count, 1)
                with self.assertRaises(ValueError):
                    lab.worker_reply(b"x"*131073, drain)
                with patch.object(lab, "DURATION", -6):
                    with self.assertRaises(lab.subprocess.TimeoutExpired):
                        lab.worker_reply(b"x", drain)

    def test_udp_length_protocol_and_fragments(self):
        packet = struct.pack("!BBHHHBBH4s4sHHHH", 0x45, 0, 29, 1, 0, 64, 17, 0,
                             socket.inet_aton(CLIENT), socket.inet_aton(REMOTE),
                             11111, 3478, 9, 0) + b"x"
        self.assertEqual(dpi.udp_tuple(packet), UDP)
        self.assertIsNone(dpi.udp_tuple(packet[:-1]))
        for pos, byte in ((0, 0x46), (6, 32), (7, 1), (9, 6), (25, 10)):
            self.assertIsNone(dpi.udp_tuple(packet[:pos] + bytes([byte]) + packet[pos+1:]))

    def test_native_packet_counts_the_udp_header_only_in_transport_size(self):
        data = struct.pack("!BBHHHBBH4s4sHHHH", 0x45, 0, 32, 1, 0, 64, 17, 0,
                           socket.inet_aton(CLIENT), socket.inet_aton(REMOTE),
                           11111, 3478, 12, 0) + b"test"
        engine = dpi.Engine.__new__(dpi.Engine)
        engine.ffi, engine.lib, engine.ctx, engine.flows = Mock(), Mock(), object(), {}
        packet = engine.ffi.new.return_value
        packet.src_ip, packet.dst_ip = [0], [0]
        engine.add(0, data, 500)
        self.assertEqual((packet.ip_content_len, packet.transport_size, packet.payload_size), (32, 12, 4))
        self.assertEqual((packet.src_port, packet.dst_port), (11111, 3478))
        engine.ffi.from_buffer.assert_called_once_with("uint8_t[]", data)

    def test_udp_opening_joins_real_kernel_message_to_text_counter_tuple(self):
        fixture = runpy.run_path(str(Path(__file__).with_name("test-lan-flow-events.py")))
        client, remote, dport, _, sport = fixture["KEY"]
        wire = client, remote, str(dport), "udp", str(sport)
        start = fixture["message"](udp=True)
        devices = {client: ("owner", (1, 2))}
        before = {"devices": devices, "flows": {}}
        after = {"devices": devices, "flows": {wire: (("00000011", ()), (1, 2), (0, 0))}}
        for raw, expected in [(start, 1), (start + start, 0), (fixture["message"](udp=True, ident=19), 0)]:
            events = fixture["Listener"]().decode(raw)
            row = lab.opening_counts(before, after, {wire: "STUN.Zoom"}, events)
            self.assertEqual((row["verified"], row["service"]), (expected, expected))

    def test_opening_udp_seen_without_any_existing_flows(self):
        def packet(src, dst, sport, dport):
            return struct.pack("!BBHHHBBH4s4sHHHH", 0x45, 0, 29, 1, 0, 64, 17, 0,
                               socket.inet_aton(src), socket.inet_aton(dst), sport, dport, 9, 0) + b"x"

        outbound = packet(CLIENT, REMOTE, 11111, 3478)
        reply = packet(REMOTE, CLIENT, 3478, 11111)
        stream = [reply, packet(CLIENT, CLIENT, 1, 2), packet(CLIENT, REMOTE, 2, 53),
                  packet(CLIENT, REMOTE, 53, 2), packet(CLIENT, REMOTE, 0, 2),
                  outbound, reply, packet(CLIENT, REMOTE, 11112, 3478)]
        class FakeEngine:
            def __init__(self):
                self.flows = {}
            def add(self, slot, data, millis):
                self.flows.setdefault(slot, []).append(data)
            def finish(self):
                return {0: "STUN"}

        engine = FakeEngine()
        with patch.object(dpi, "MAX_FLOWS", 1), patch.object(dpi, "IPv4Address") as address:
            address.return_value.is_global = True
            address.return_value.is_multicast = False
            result = dpi.scan([], {CLIENT}, engine, stream)
        self.assertEqual(engine.flows, {0: [outbound, reply]})
        self.assertEqual(result["seen"], 0)
        self.assertEqual(result["labels"], {})
        self.assertEqual(result["openings"], [(UDP, "STUN")])

        # A concurrent socket to the same endpoint cannot inherit the old
        # slot's classification. Only the original stream contributes a label.
        with patch.object(dpi, "IPv4Address") as address:
            address.return_value.is_global = True
            address.return_value.is_multicast = False
            result = dpi.scan([UDP], {CLIENT}, FakeEngine(), stream[-3:])
        self.assertEqual(result["seen"], 1)
        self.assertEqual(result["labels"], {0: "STUN"})
        self.assertEqual(result["openings"], [((*UDP[:4], "11112"), "")])

    def test_new_udp_proof_requires_kernel_id_and_owner_no_reused_tuple(self):
        del self.before["flows"][UDP]
        def check(events):
            return lab.opening_counts(self.before, self.after, {UDP: "STUN.Zoom"}, events)
        row = check({UDP_EVENT: ("open", 1, 100)})
        self.assertEqual(row, {"seen": 1, "verified": 1, "protocol": 1, "service": 1})
        self.assertNotIn(CLIENT, json.dumps(row))
        self.assertNotIn("Zoom", json.dumps(row))
        self.assertEqual(self.count({})["sampled_bytes"], 100)
        for invalid in [None, {}, {UDP_EVENT: None}, {UDP_EVENT: ("open", 2, 100)}]:
            self.assertEqual(check(invalid)["verified"], 0)
        self.before["device_wires"] = {UDP}
        self.assertEqual(check({UDP_EVENT: ("open", 1, 100)})["verified"], 0)
        self.before["device_wires"] = set()
        self.after["devices"][CLIENT] = (2, (50, 80) * 3)
        self.assertEqual(check({UDP_EVENT: ("open", 1, 100)})["verified"], 0)

    def test_new_observations_do_not_enter_the_stable_counter_population(self):
        with patch.object(lab, "worker_reply") as run:
            run.return_value = json.dumps({
                "status": "ok", "seen": 0, "labels": {}, "openings": [(UDP, "STUN.Zoom")]})
            openings = {}
            self.assertEqual(lab.native([], [CLIENT], openings), ("ok", 0, {}))
            self.assertEqual(openings, {UDP: "STUN.Zoom"})
            run.return_value = json.dumps({
                "status": "incomplete", "seen": 0, "labels": {}, "openings": [(UDP, "STUN.Zoom")]})
            openings = {}
            self.assertEqual(lab.native([], [CLIENT], openings), ("incomplete", 0, {}))
            self.assertEqual(openings, {})

    def test_incomplete_or_non_kernel_new_queue_voids_all_opening_proof(self):
        complete = (b"data", [], 0, (0, 0))
        bad = [(b"data", [], socket.MSG_TRUNC, (0, 0)), (b"data", [], 0, (1, 0)), OSError()]
        with patch.object(lab.socket, "AF_NETLINK", 16, create=True), patch.object(lab, "module") as mod, \
                patch.object(lab.socket, "socket") as create, patch.object(lab, "native") as native:
            sock = create.return_value
            native.return_value = ("ok", 1, {UDP: "STUN"})
            mod.return_value.observe.side_effect = lambda data, clients, starts: starts.update({UDP: 1})
            for end in [BlockingIOError(), *bad]:
                sock.recvmsg.side_effect = [complete, end]
                result, _, events = lab.opening_probe([UDP], [CLIENT])
                self.assertEqual(result, native.return_value)
                self.assertEqual(events, {UDP: 1} if isinstance(end, BlockingIOError) else None)
            sock.setblocking.assert_called_with(False)
            sock.bind.assert_called_with((0, 1))

    def test_opening_budget_reuse_and_loss_span_all_drains(self):
        fixture = runpy.run_path(str(Path(__file__).with_name("test-lan-flow-events.py")))
        events = lab.module("lan-flow-events")
        first = fixture["packet"](fixture["message"](udp=True))
        client, remote, dport, proto, sport = fixture["KEY"]
        event = client, remote, dport, "udp", sport
        key = client, remote, str(dport), "udp", str(sport)
        def native(keys, clients, candidates, drain):
            drain()
            candidates[key] = "STUN.Zoom"
            drain()
            return "ok", 0, {}
        with patch.object(lab.socket, "AF_NETLINK", 16, create=True), patch.object(lab, "module", return_value=events), \
                patch.object(lab.socket, "socket") as create, patch.object(lab, "native", side_effect=native), \
                patch.object(events.ipaddress.IPv4Address, "is_global", True):
            sock = create.return_value
            for end, limit, reason in [
                ([BlockingIOError()], 2, "ok"),
                ([first, BlockingIOError()], 3, "ok"),
                ([first], 2, "event_limit"),
                ([OSError(errno.ENOBUFS, client)], 2, "overflow"),
                ([fixture["packet"](b"bad", flags=socket.MSG_CTRUNC)], 2, "invalid_event"),
            ]:
                with self.subTest(reason=reason, limit=limit), patch.object(lab, "MAX_EVENT_READS", limit):
                    sock.recvmsg.side_effect = [first, BlockingIOError(), BlockingIOError(), *end]
                    diagnostics = {}
                    result, candidates, starts = lab.opening_probe([], [client], diagnostics)
                    self.assertEqual(result, ("ok", 0, {}))
                    self.assertEqual(candidates, {key: "STUN.Zoom"})
                    self.assertEqual(diagnostics, {"opening_reason": reason})
                    if reason != "ok":
                        self.assertIsNone(starts)
                    elif limit == 3:
                        self.assertIsNone(starts[event])
                    else:
                        self.assertEqual(starts[event][:2], ("open", "00000011"))
            sock.setsockopt.assert_called_with(socket.SOL_SOCKET, socket.SO_RCVBUF, 131072)

    def test_first_udp_flow_and_catalog_rotation_without_stable_bytes(self):
        self.before["flows"].clear()
        observed = (("ok", 0, {}), {UDP: "QUIC.DisneyPlus"}, {UDP_EVENT: ("open", 1, 100)})
        coverage = dict(status="insufficient", polls=0, reasons=[], dnsPct=None, bytes=0,
                        namedBytes=0, appBytes=0, appsOfNamedPct=None)
        for final_stamp in (1, 2):
            with patch.object(lab.accel, "snapshot", side_effect=[self.before, self.after]), \
                    patch.object(lab.asus, "catalog_stamp", side_effect=[1, final_stamp]), \
                    patch.object(lab.asus, "load_catalog", return_value={}) as catalog, \
                    patch.object(lab.time, "sleep"), patch.object(lab, "opening_probe", return_value=observed):
                row, _ = lab.measure()
            self.assertEqual(catalog.call_count, final_stamp)
            self.assertEqual(row["sampled_bytes"], 0)
            self.assertNotIn(CLIENT, json.dumps(row))
            self.assertNotIn(REMOTE, json.dumps(row))
            self.assertNotIn("Disney", json.dumps(row))
            lost = dict(row, opening_complete=False, opening_reason="overflow",
                        ndpi_opening=dict(seen=2, verified=0, protocol=0, service=0))
            metrics = lab.metrics([row, lost], coverage, row["at"])
            self.assertEqual(metrics["opening_reasons"], {"overflow": 1})
            self.assertIsNone(metrics["flow_protocol"]["pct"])
            self.assertEqual(metrics["ndpi_opening"], dict(windows=2, incomplete_windows=1, seen=3,
                                                            verified=1, protocol=1, service=1))

    def test_counter_comparison_never_adds_overlapping_sources(self):
        self.after["devices"][CLIENT] = (1, (11, 22) * 3)
        check = lab.counter_check(lab.accel.compare(self.before, self.after))
        self.assertEqual(check["stable"], {"up_bytes": 80, "down_bytes": 120})
        self.assertEqual(check["device"], {"up_bytes": 3, "down_bytes": 6})
        self.assertEqual(check["clients_above_device"], 1)
        self.assertEqual(check["flags"], {"neither": 200})
        self.assertIsNone(check["wan"])
        self.assertIsNone(check["fcache"])
        self.assertNotIn(CLIENT, json.dumps(check))

    def test_long_lifetime_is_separate_and_never_extends_a_shorter_answer(self):
        def answer(age=700, name="service.example", ttl=900):
            return f"{4000-age}|{CLIENT}|{REMOTE}|{name}|{ttl}|020000000001\n"

        def probe(rows, bound="", owner="020000000001", trailer=()):
            flow = [""] * 25
            flow[1], flow[2], flow[8], flow[9] = CLIENT, REMOTE, "123", "1"
            flow[20], flow[22], flow[24] = "4000", bound, "ab"*8
            return lab.lifetime_check(rows, ["|".join(flow + list(trailer))+"\n"], {CLIENT: bytes.fromhex(owner)}, 4100)

        ok = probe([answer()])
        self.assertEqual(probe([answer()], trailer=["i1:1800000000:1"]), ok)
        self.assertTrue(ok["diagnostic_only"])
        self.assertEqual(ok["long_ttl_candidate_bytes"], 123)
        self.assertNotIn(CLIENT, json.dumps(ok))
        for excluded in ([answer(600)], [answer(900)], [answer(-1)], [answer(ttl=600)],
                         [answer(), answer(ttl=0)], [answer(), answer(650, ttl=649)],
                         [answer(), answer(name="second.example")]):
            self.assertEqual(probe(excluded)["long_ttl_candidate_bytes"], 0)
        self.assertEqual(probe([answer()], owner="020000000002")["long_ttl_candidate_bytes"], 0)
        self.assertEqual(probe([answer()], bound="expired")["unbound_bytes_checked"], 0)
        # Only the names active at birth can make the peer ambiguous.
        for other in (answer(-1, "later.example"), answer(500, "expired.example", 500),
                      answer(300, "zero.example", 0)):
            self.assertEqual(probe([other, answer()])["long_ttl_candidate_bytes"], 123)
        active = answer(10, "second.example", 11)
        conflict = probe([answer(), active])
        self.assertEqual(conflict["long_ttl_candidate_bytes"], 0)
        self.assertEqual(conflict["ambiguous_at_birth_bytes"], 123)
        self.assertEqual(probe([answer(), active, answer(10, "second.example", 0)])["long_ttl_candidate_bytes"], 123)
        # A newer answer to the same question supersedes that question alone.
        self.assertEqual(probe([answer(3), answer()])["long_ttl_candidate_bytes"], 0)
        overflow = probe([answer()] + [answer(-1, f"future{i}.example") for i in range(32)])
        self.assertEqual(overflow["peer_limit_bytes"], 123)
        self.assertEqual(overflow["long_ttl_candidate_bytes"], 0)

    def test_long_lifetime_needs_retained_history_before_birth(self):
        flow = [""] * 25
        flow[1], flow[2], flow[8], flow[9] = CLIENT, REMOTE, "123", "1"
        flow[20], flow[24] = "4000", "ab"*8
        answer = f"3399|{CLIENT}|{REMOTE}|service.example|3600|020000000001\n"
        def result(now):
            return lab.lifetime_check([answer], ["|".join(flow)+"\n"], {CLIENT: bytes.fromhex("020000000001")}, now)
        self.assertEqual(result(6999)["long_ttl_candidate_bytes"], 123)
        self.assertEqual(result(6999)["retention_limited_bytes"], 0)
        self.assertEqual(result(6999.1)["long_ttl_candidate_bytes"], 0)
        self.assertEqual(result(6999.1)["retention_limited_bytes"], 123)

    def test_freshness_immediately_after_publication(self):
        import os
        from contextlib import redirect_stdout
        import io
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "state"
            state.mkdir()
            journal = state / "lan-dns-lifetimes.tsv"
            journal.touch()
            (state / "lan-flow-facts.tsv").touch()
            os.utime(journal, (4000.5, 4000.5))
            def source(name):
                return open(Path(tmp) / name)
            with patch.object(lab, "module"), patch.object(lab, "open", source, create=True):
                with patch.object(lab.time, "time", return_value=4000.75), redirect_stdout(io.StringIO()):
                    lab.lifetimes()
                for stamp in (3999.5, 4330.75):
                    with patch.object(lab.time, "time", return_value=stamp), self.assertRaises(ValueError):
                        lab.lifetimes()

    def test_metadata_preserves_byte_population_and_rejects_misleading_suffixes(self):
        details = {}
        row = lab.tally(self.before, self.after, self.tags, self.tags,
                        {UDP: "DNS.Discord"}, details)
        self.assertEqual(row["combined"]["service"], 100)
        self.assertEqual(row["protocol_bytes"], 100)
        self.assertEqual(row["ndpi"]["other"], 100)
        result = lab.accel.compare(self.before, self.after, details=details)
        rows = result["clients"][0]["observations"]
        self.assertEqual(sum(r["up_bytes"] + r["down_bytes"] for r in rows), row["sampled_bytes"])
        self.assertEqual(rows[0]["app_family"], "Zoom")
        self.assertNotIn(CLIENT, json.dumps(result))
        self.assertNotIn(REMOTE, json.dumps(result))

    def test_token_matches_local_source_and_reuse_invalidates_identity(self):
        import hmac
        key = bytes(range(32))
        raw = bytes.fromhex("06c000020aa8cac633640a01bb")
        flow_id = hmac.new(key, b"ghostroute-flow-v1\0" + raw, "sha256").hexdigest()
        def get(s):
            s["devices"]["192.0.2.10"] = s["devices"].pop(CLIENT)
            s["flows"] = {("192.0.2.10", "198.51.100.10", "443", "tcp", "43210"): s["flows"][TCP]}
            return lab.process_snapshot(key, s, 1234)["flows"][flow_id]
        a, b = get(sample(10, 20)), get(sample(20, 50))
        self.assertEqual(a["identity"], b["identity"])
        self.assertNotEqual(a["identity"], get(sample(20, 50, identity=2))["identity"])
        self.assertNotEqual(a["identity"], get(sample(20, 50, client=2))["identity"])
        self.assertEqual((b["up"], b["down"]), (20, 50))

    def test_five_denominators_are_independent(self):
        def row(a, b):
            link = {"paired_flows": 1, "paired_min_bytes": min(a, b), "paired_max_bytes": max(a, b),
                    "up_bytes": 68, "down_bytes": 30, "unknown_bytes": 2, "unknown_device_candidate_bytes": 1}
            return {"at": 5000, "sampled_bytes": 500, "protocol_bytes": 450,
                    "counters": {"fcache_linkage": link}}
        data = {"status": "insufficient", "polls": 2, "reasons": ["poll_gap"], "dnsPct": 24,
                "bytes": 100000, "namedBytes": 80000, "appBytes": 79999, "appsOfNamedPct": 90}
        result = lab.metrics([row(95, 100), row(100, 95)], data, 5005)
        self.assertFalse(result["independent_total_verified"])
        for name in ("paired_byte_agreement", "fc_client_link", "flow_protocol", "domain"):
            self.assertTrue(result[name]["meets_target"])
        self.assertEqual(result["fc_client_link"]["pct"], 98)
        self.assertEqual(result["fc_device_candidate_link"]["pct"], 98.99)
        self.assertEqual(result["app_all"]["pct"], 80)
        self.assertFalse(result["app_all"]["meets_target"])
        self.assertEqual(result["paired_byte_agreement"]["pct"], 95)
        older = row(10, 10)
        del older["counters"]["fcache_linkage"]["paired_min_bytes"]
        self.assertIsNone(lab.metrics([older], data, 5005)["paired_byte_agreement"]["pct"])
        self.assertIsNone(lab.metrics([row(0, 0)], data, 9000)["flow_protocol"]["pct"])

    def short_sample(self, at, status="ok"):
        row = self.count({UDP: "STUN.Zoom"} if status == "ok" else {})
        check = lab.counter_check(lab.accel.compare(self.before, self.after))
        check["fcache_linkage"] = dict(up_bytes=80, down_bytes=110, unknown_bytes=10,
                                       unknown_device_candidate_bytes=5, paired_flows=2,
                                       paired_conntrack_bytes=200, paired_fc_bytes=190,
                                       paired_min_bytes=187, paired_max_bytes=203)
        row.update(at=at, ndpi_status=status, seen_udp=int(status == "ok"),
                   seconds=22.123, counters=check)
        return row

    def test_day_sums_pairs_before_division_and_keeps_populations_separate(self):
        first = self.short_sample(300)
        first["protocol_bytes"] = 200
        second = self.short_sample(600, "incomplete")
        second["protocol_bytes"] = 0
        second["counters"]["stable"] = {"up_bytes": 1, "down_bytes": 1}
        second["sampled_bytes"] = 2
        second["transport"] = {"udp": 2}
        second["counters"]["fcache_linkage"].update(up_bytes=2, down_bytes=8,
            paired_flows=1, paired_conntrack_bytes=2, paired_fc_bytes=10, paired_min_bytes=2, paired_max_bytes=10)
        rows = [lab.compact_sample(row) for row in (first, second)]
        day = lab.short_day(rows, 601)
        self.assertEqual((day["observed_slots"], day["missing_slots"]), (2, 286))
        self.assertTrue(day["partial"])
        self.assertEqual(day["age_seconds"], 1)
        self.assertEqual(day["sample_seconds"], 44.246)
        self.assertEqual(day["paired_flows"], 3)
        self.assertEqual((day["paired_conntrack_bytes"], day["paired_fc_bytes"]), (202, 200))
        self.assertEqual(day["paired_byte_agreement"], lab.ratio(189, 213, 95))
        self.assertEqual(day["fc_client_link"], lab.ratio(200, 220, 98))
        self.assertEqual(day["fc_device_candidate_link"], lab.ratio(200, 210, 98))
        self.assertEqual(day["flow_protocol"], lab.ratio(200, 202, 90))
        self.assertEqual(day["client_samples"], 2)
        self.assertEqual((day["device_up_bytes"], day["device_down_bytes"]), (240, 360))
        self.assertEqual(day["udp_bytes"], 102)
        self.assertEqual(day["ndpi_service_bytes"], 100)
        self.assertEqual(day["seen_udp"], 1)
        self.assertEqual(day["ndpi_status"], {"ok": 1, "idle": 0, "incomplete": 1, "unavailable": 0})

    def test_day_has_one_sample_per_slot_and_expires_without_a_new_publication(self):
        row = lab.compact_sample(self.short_sample(36))
        rows = [[slot * 300 + 36, *row[1:]] for slot in range(289)]
        now = rows[-1][0]
        complete = lab.short_day(rows, now)
        self.assertEqual(complete["observed_slots"], 288)
        self.assertFalse(complete["partial"])
        # A previous partial slot is still within the TTL. It cannot replace a missing slot.
        rows[0][0] += 1
        del rows[50]
        rows.append(rows[20])
        rows.append([now + 1, *row[1:]])
        self.assertEqual(lab.short_day(rows, now)["missing_slots"], 1)
        empty = lab.short_day(rows, now + 86401)
        self.assertEqual(empty["missing_slots"], 288)
        self.assertIsNone(empty["age_seconds"])
        self.assertIsNone(empty["flow_protocol"]["pct"])
        self.assertIsNone(empty["paired_byte_agreement"]["pct"])

    def test_completion_jitter_around_utc_boundary_keeps_neighboring_probes(self):
        row = lab.compact_sample(self.short_sample(301))
        samples = [[at, *row[1:]] for at in (301, 599, 605, 1198)]
        latest = lab.recent_samples(samples, 1199)
        self.assertEqual([s[0] for s in latest], [301, 605, 1198])
        self.assertEqual(lab.short_day(latest, 1199)["missing_slots"], 285)

    def test_day_ring_bounds_replay_and_output_privacy(self):
        import io
        from contextlib import redirect_stdout
        with tempfile.TemporaryDirectory() as tmp, patch.object(lab, "REPORT", tmp + "/out"):
            # Simulate upgrading a lab with only a short history.
            report = Path(lab.REPORT)
            report.write_text(json.dumps({"history": [self.short_sample(35)]}))
            for n in range(1, 290):
                row = self.short_sample(300 * n + 35)
                row["counters"]["private"] = CLIENT
                lab.publish(row, {"clients": [{"observations": [REMOTE]}]})
            retry = self.short_sample(300 * 289 + 37, "unavailable")
            retry["counters"]["fcache_linkage"] = None
            lab.publish(retry, {"clients": [{"observations": [REMOTE]}]})
            saved = json.loads(report.read_text())
            self.assertEqual(len(saved["history"]), lab.KEEP)
            self.assertEqual(len(saved["short_samples"]), 288)
            self.assertLess(len(json.dumps(saved["short_samples"])), 64 * 1024)
            self.assertNotIn(CLIENT, json.dumps(saved["short_samples"]))
            self.assertNotIn(REMOTE, json.dumps(saved["short_samples"]))
            self.assertTrue(all(type(n) is int for row in saved["short_samples"] for n in row))
            out = io.StringIO()
            with redirect_stdout(out):
                lab.report_command("status")
            self.assertNotIn("short_samples", json.loads(out.getvalue()))
            coverage = dict(status="insufficient", polls=0, reasons=[], dnsPct=None, bytes=0,
                            namedBytes=0, appBytes=0, appsOfNamedPct=None)
            out = io.StringIO()
            with patch.object(lab.sys, "stdin") as stdin, patch.object(lab.time, "time",
                    return_value=retry["at"] + 1), redirect_stdout(out):
                stdin.buffer.read.return_value = json.dumps(coverage)
                lab.report_command("metrics")
            result = json.loads(out.getvalue())
            self.assertNotIn(CLIENT, out.getvalue())
            self.assertNotIn(REMOTE, out.getvalue())
            day = result.pop("short_24h")
            self.assertEqual(day["observed_slots"], 288)
            self.assertEqual(day["fc_samples"], 287)
            self.assertEqual(day["ndpi_status"]["unavailable"], 1)
            old = lab.metrics(saved["history"], coverage, retry["at"] + 1)
            self.assertTrue(old.pop("short_24h")["partial"])
            self.assertEqual(result, old)

    def test_ring_and_private_state(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(lab, "REPORT", tmp + "/out"):
            for n in range(lab.KEEP + 1):
                lab.publish(dict(at=n), lab.accel.compare(self.before, self.after))
            raw = Path(lab.REPORT).read_text()
            self.assertNotIn(CLIENT, raw)
            self.assertNotIn(REMOTE, raw)
            self.assertEqual([x["at"] for x in json.loads(raw)["history"]], list(range(1, lab.KEEP+1)))


if __name__ == "__main__":
    unittest.main()
