#!/usr/bin/env python3
"""Synthetic sing-box SubscribeConnections batches, plus opt-in loopback gRPC."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import secrets
import sys
from threading import Event
import unittest
from unittest.mock import patch
from uuid import UUID

sys.path.insert(0, str(Path(__file__).resolve().parents[1] /
                       "modules/traffic-observatory/tools/attribution"))
import singbox_events
import singbox_subscribe

START = 1_800_000_000_123
ID = str(UUID(int=1))


def new(n=1, **fields):
    uid = str(UUID(int=n))
    conn = dict(id=uid, inboundType="redirect", ipVersion=4, network="tcp",
                source="192.0.2.1:2345", destination="198.51.100.10:443",
                domain="Stream.Example.invalid.", protocol="tls",
                createdAt=str(START), uplinkTotal="7", downlinkTotal="10")
    return {"id": uid, "connection": {**conn, **fields}}


def close(**fields):
    stamp = str(START + 200)
    return dict(new(closedAt=stamp, **fields), type="CONNECTION_EVENT_CLOSED", closedAt=stamp)


def batch(*events, reset=False):
    return json.dumps({"reset": reset, "events": events})


def hosts(*lines):
    return list(singbox_events.read_hosts(lines))


RESET = batch(reset=True)


class Evidence(unittest.TestCase):
    def test_proto_default_open_updates_close_and_replay_supply_only_one_name(self):
        update = dict(type="CONNECTION_EVENT_UPDATE", id=ID, downlinkDelta="400")
        end = close(uplinkTotal="9", downlinkTotal="410")
        rows = hosts(RESET, batch(new(), update, update), batch(end, end), batch(new()))
        self.assertEqual(rows, [{"client": "192.0.2.1", "address": "198.51.100.10", "sport": 2345,
                                 "dport": 443, "id": ID, "name": "stream.example.invalid",
                                 "transport": "tcp", "protocol": "tls", "start": START / 1000}])

    def test_reset_includes_closed_and_active_history(self):
        initial = batch(new(), new(2, closedAt=str(START + 2)), reset=True)
        self.assertEqual(hosts(initial, batch(close(), new(), new(2))), [])
        with self.assertRaises(ValueError):
            hosts(batch(new()))
        self.assertEqual(hosts(RESET, batch(close())), [])
        self.assertEqual(len(hosts(RESET, batch(new()), initial, batch(close(), new(3)))), 2)

    def test_proto_default_zero_and_reused_identity(self):
        begin = {**new(closedAt="0"), "closedAt": "0"}
        self.assertEqual(hosts(RESET, batch(begin)), hosts(RESET, batch(new())))
        self.assertEqual(hosts(RESET, batch(begin, close(), new(createdAt=START + 1000))), [])

    def test_real_wire_shape_omits_zero_opening_totals(self):
        begin = new(protocol="http")
        for key in ("uplinkTotal", "downlinkTotal"):
            del begin["connection"][key]
        end = {**close(protocol="http"), "type": 2}
        self.assertEqual(len(hosts(RESET, batch(begin, end))), 1)
        for event in (begin, end):
            event["connection"]["inboundType"] = "direct"
        self.assertEqual(hosts(RESET, batch(begin, end)), [])

    def test_udp_quic_tproxy_and_ipv6(self):
        event = new(network="udp", protocol="quic", inboundType="tproxy", ipVersion=6,
                    source="[2001:0db8::1]:2345", destination="[2001:db8::2]:443")
        rows = hosts(RESET, batch({**event, "type": 0}, event),
                     batch(dict(type=2, id=ID, closedAt=START + 1)))
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["client"], "2001:db8::1")
        self.assertEqual(rows[0]["transport"], "udp")

    def test_conflicting_and_regressing_records_invalidate_only_that_identity(self):
        for event in (new(domain="other.invalid"), close(source="192.0.2.2:2345"),
                      close(downlinkTotal=9), close(uplinkTotal=0), new(id=str(UUID(int=3))),
                      dict(id=ID, type=1, uplinkDelta="-1"), dict(id=ID, type=2, closedAt=START - 1)):
            with self.subTest(event=event):
                rows = hosts(RESET, batch(new(), new(2), event, new()))
                self.assertEqual([r["id"] for r in rows], [str(UUID(int=2))])

    def test_unverified_names_times_and_transports(self):
        for fields in ({"domain": ""}, {"domain": "198.51.100.1"}, {"domain": "fake/host.invalid"},
                       {"domain": "printer.local"}, {"protocol": "stun"}, {"protocol": "quic"},
                       {"network": "udp", "protocol": "quic"}, {"inboundType": "socks"},
                       {"destination": "host.invalid:443"}, {"destination": "198.51.100.10:53"},
                       {"source": "192.0.2.1:65536"}, {"source": "127.0.0.1:2345"},
                       {"ipVersion": 6}, {"createdAt": None}, {"createdAt": True},
                       {"createdAt": 0}, {"closedAt": START + 1}, {"uplinkTotal": 2**63}):
            with self.subTest(fields=fields):
                self.assertEqual(hosts(RESET, batch(new(**fields))), [])

    def test_incomplete_or_oversized_input_supplies_no_candidates(self):
        for invalid in ("{", "[]", '{"events":{}}', '{"reset":1}', batch({"id": "invalid"})):
            with self.subTest(invalid=invalid):
                with self.assertRaises(ValueError):
                    hosts(RESET, batch(new()), invalid)
        with patch.object(singbox_events, "MAX_IDS", 1), self.assertRaises(ValueError):
            hosts(RESET, batch(new(), new(2)))
        with patch.object(singbox_events, "MAX_BYTES", 10), self.assertRaises(ValueError):
            hosts(RESET, batch(new()))


def check_loopback():
    """Only invoked with --loopback in the isolated grpcio-tools environment."""
    import grpc
    proto, services = grpc.protos_and_services("singbox_observation.proto")
    challenge = secrets.token_urlsafe(32)

    class Fixture(services.StartedServiceServicer):
        def SubscribeConnections(self, request, context):
            if (dict(context.invocation_metadata()).get("authorization") != f"Bearer {challenge}"
                    or request.interval != 1_000_000_000):
                context.abort(grpc.StatusCode.UNAUTHENTICATED, "invalid test subscription")
            yield proto.Batch(reset=True)
            data = new()["connection"]
            data.update(createdAt=START, uplinkTotal=7, downlinkTotal=10)
            yield proto.Batch(events=[proto.Event(id=ID, connection=proto.Connection(**data))])
            cancelled = Event()
            context.add_callback(cancelled.set)
            cancelled.wait(2)

    with ThreadPoolExecutor(max_workers=1) as pool:
        server = grpc.server(pool)
        services.add_StartedServiceServicer_to_server(Fixture(), server)
        port = server.add_secure_port("127.0.0.1:0", grpc.local_server_credentials())
        server.start()
        try:
            rows = hosts(*singbox_subscribe.subscribe(port, 1, challenge))
            unittest.TestCase().assertEqual(rows, hosts(RESET, batch(new())))
            with unittest.TestCase().assertRaises(grpc.RpcError):
                list(singbox_subscribe.subscribe(port, 1, secrets.token_urlsafe(32)))
        finally:
            server.stop(0).wait()


if __name__ == "__main__":
    if "--loopback" in sys.argv:
        sys.argv.remove("--loopback")
        check_loopback()
    unittest.main()
