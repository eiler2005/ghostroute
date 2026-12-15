#!/usr/bin/env python3
"""Synthetic passive ledger, no packet sockets or filesystem state."""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/router/lan-ram-ledger.py"
spec = importlib.util.spec_from_file_location("ledger", SOURCE)
ledger = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ledger)

CLIENT, OTHER, PEER = "192.0.2.1", "192.0.2.2", "198.51.100.10"
KEY = (CLIENT, PEER, "443", "tcp", "34567")
UDP = (*KEY[:3], "udp", KEY[-1])
A, B = "00000001", "00000002"
NAME, ALIAS = "stream.example.invalid", "media.example.invalid"
LEASES = {CLIENT: bytes.fromhex("020000000001"), OTHER: bytes.fromhex("020000000002")}


class Ledger(unittest.TestCase):
    def setUp(self):
        self.book = ledger.Ledger()
        self.assertEqual(self.book.boundary({}, LEASES, 100), [])

    def dns(self, stamp=101, name=NAME, ttl=20, client=CLIENT, remote=PEER):
        self.book.on_dns(stamp, client, remote, name, ttl)

    def start(self, stamp=102, ident=A, key=KEY):
        self.book.on_event("open", key, ident, None, None, stamp=stamp)

    def test_tcp_diagnostics_follow_a_generation_and_expire_on_reset(self):
        self.dns()
        self.dns(name=ALIAS)
        self.start()
        self.snapshot()
        self.assertEqual(self.book.unnamed[(KEY, A)], "ambiguous_dns")
        self.snapshot(160, 10, 25)
        self.assertEqual(self.book.unnamed[(KEY, A)], "ambiguous_dns")
        self.snapshot(190, 1, 2)
        self.assertFalse(self.book.unnamed)
        self.snapshot(220, 4, 9)
        self.assertEqual(self.book.unnamed[(KEY, A)], "no_open")

    def test_unavailable_host_and_contradiction_do_not_become_names(self):
        self.dns()
        self.start()
        self.book.on_host(103, KEY, ALIAS)
        self.snapshot()
        self.assertEqual(self.book.unnamed[(KEY, A)], "conflict")
        self.book.disable_hosts("tcp")
        self.start(150, B)
        self.snapshot(160, ident=B)
        self.assertEqual(self.book.unnamed[(KEY, B)], "observer_off")
        self.book.resume_hosts("tcp", 160)
        self.start(170, "new")
        self.snapshot(190, ident="new")
        self.assertEqual(self.book.unnamed[(KEY, "new")], "no_name")

    def end(self, up=12, down=72, ident=A, key=KEY):
        self.book.on_event("close", key, ident, up, down)

    def snapshot(self, stamp=130, up=8, down=20, ident=A, key=KEY, leases=LEASES):
        return self.book.boundary({key: (ident, up, down)}, leases, stamp)

    def test_initial_dump_and_late_new_never_give_lifetime_or_name(self):
        self.assertFalse(self.snapshot())
        self.dns(stamp=131)
        self.start(stamp=132)
        self.assertEqual(self.snapshot(160, 9, 20), [(KEY, A, 1, 0, "", "")])
        self.end()
        self.assertEqual(self.book.boundary({}, LEASES, 190), [(KEY, A, 3, 52, "", "")])

    def test_unknown_close_and_already_ended_at_first_boundary(self):
        self.book = ledger.Ledger()
        self.start()
        self.end()
        self.assertFalse(self.book.boundary({}, LEASES, 110))
        self.end()
        self.start(113)
        self.assertFalse(self.snapshot())
        self.end()
        self.assertFalse(self.book.boundary({}, LEASES, 160))

    def test_short_lifetime_and_dump_close_overlap(self):
        self.dns()
        self.start()
        self.start()
        self.end()
        self.end()
        self.assertEqual(self.snapshot(), [(KEY, A, 12, 72, NAME, "dns")])
        self.end()
        self.assertFalse(self.snapshot(160, 12, 72))
        self.assertFalse(self.snapshot(190, 12, 72))

    def test_repeated_tuple_counts_distinct_generations_exactly_once(self):
        self.dns(ttl=3)
        self.start()
        self.end()
        self.dns(107, ALIAS)
        self.start(110, B)
        self.assertCountEqual(self.snapshot(ident=B), [(KEY, A, 12, 72, NAME, "dns"),
                                                       (KEY, B, 8, 20, ALIAS, "dns")])
        self.end(11, 33, B)
        self.assertEqual(self.book.boundary({}, LEASES, 160), [(KEY, B, 3, 13, ALIAS, "dns")])

    def test_replacement_without_birth_does_not_inherit_name(self):
        self.dns()
        self.start()
        self.snapshot()
        self.assertFalse(self.snapshot(160, 100, 200, B))
        self.end()
        self.assertCountEqual(self.snapshot(190, 100, 210, B),
                              [(KEY, A, 4, 52, NAME, "dns"), (KEY, B, 0, 10, "", "")])

    def test_delayed_destroy_gets_one_interval_after_omission(self):
        self.dns()
        self.start()
        self.snapshot()
        self.assertFalse(self.book.boundary({}, LEASES, 160))
        self.end()
        self.assertEqual(self.book.boundary({}, LEASES, 190), [(KEY, A, 4, 52, NAME, "dns")])
        self.start(192, B)
        self.assertFalse(self.book.boundary({}, LEASES, 220))
        self.assertFalse(self.book.boundary({}, LEASES, 250))
        self.end(ident=B)
        self.assertFalse(self.book.boundary({}, LEASES, 280))

    def test_no_negative_credit_incomplete_and_conflicting_closes(self):
        self.start()
        self.snapshot()
        self.end(8, None)
        self.assertEqual(self.snapshot(160, 10, 23), [(KEY, A, 2, 3, "", "")])
        self.start(165, B)
        self.end(ident=B)
        self.end(13, 74, B)
        self.assertFalse(self.snapshot(190, ident=B))
        self.start(195)
        self.end(5, 6)
        self.assertFalse(self.snapshot(220))

    def test_counter_reset_loses_pin_and_rebases_both_directions(self):
        self.dns()
        self.start()
        self.snapshot()
        self.assertFalse(self.snapshot(160, 100, 19))
        self.assertEqual(self.snapshot(190, 110, 30), [(KEY, A, 10, 11, "", "")])

    def test_lease_change_discards_dns_events_and_names(self):
        self.dns(ttl=600)
        self.start(129)
        replacement = dict(LEASES, **{CLIENT: LEASES[OTHER]})
        replacement.pop(OTHER)
        self.assertFalse(self.snapshot(leases=replacement))
        self.book.on_host(131, KEY, NAME)
        self.assertEqual(self.snapshot(160, 8, 23, leases=replacement), [(KEY, A, 0, 3, "", "")])
        self.start(170, B)
        self.end(ident=B)
        self.assertEqual(self.book.boundary({}, replacement, 190), [(KEY, B, 12, 72, "", "")])

    def test_only_the_same_client_address_and_time_can_pin(self):
        self.dns(client=OTHER)
        self.dns(remote="198.51.100.11")
        self.dns(stamp=105)
        self.start()
        self.dns(stamp=108)
        self.assertEqual(self.snapshot(), [(KEY, A, 8, 20, "", "")])

    def test_recent_expiry_overrides_old_answer_and_zero_ttl_wins_tie(self):
        self.dns(ttl=300)
        self.dns(102, ttl=1)
        self.dns(101, ttl=300)
        self.dns(103, ALIAS, ttl=0)
        self.dns(103, ALIAS, ttl=600)
        self.start(103)
        self.assertEqual(self.snapshot(), [(KEY, A, 8, 20, "", "")])

    def test_pin_survives_expiry_and_quiet_intervals(self):
        self.dns(ttl=2)
        with patch.object(ledger.time, "time", return_value=102.5):
            self.book.on_event("open", KEY, A, None, None)
        self.assertEqual(self.snapshot(), [(KEY, A, 8, 20, NAME, "dns")])
        self.assertFalse(self.snapshot(160))
        self.dns(161, ALIAS)
        self.assertEqual(self.snapshot(190, 10, 30), [(KEY, A, 2, 10, NAME, "dns")])

    def test_host_time_and_strict_flow_match_including_slot_boundary(self):
        self.start(129)
        self.snapshot()
        for stamp in (128, 132.1):
            self.book.on_host(stamp, KEY, ALIAS)
        self.book.on_host(131, UDP, ALIAS)
        self.book.on_host(131, KEY, NAME.upper() + ".")
        self.assertEqual(self.snapshot(160, 9, 24), [(KEY, A, 1, 4, NAME, "tls")])

    def test_quic_initial_before_netlink_in_one_batch_only(self):
        for key, stamp, batch, expected in (
                (UDP, 101.98, 101.95, NAME), (UDP, 101.98, 101.99, ""),
                (UDP, 101.98, None, ""), (UDP, 101.8, 101.79, ""),
                (KEY, 101.98, 101.95, "")):
            self.setUp()
            self.start(key=key)
            self.book.on_host(stamp, key, NAME, batch_start=batch)
            rows = self.snapshot(key=key)
            self.assertEqual(rows[0][2:], (8, 20, expected, "quic" if expected else ""))

    def test_early_quic_rejects_reuse_and_conflict(self):
        # A long-lived generation can outlast the short opening guard.
        self.snapshot(key=UDP)
        self.end(key=UDP)
        self.start(150, B, UDP)
        self.book.on_host(149.99, UDP, NAME, batch_start=149.95)
        self.assertTrue(all(not row[4] for row in self.snapshot(160, ident=B, key=UDP)))
        self.setUp()
        self.dns()
        self.start(key=UDP)
        self.book.on_host(101.98, UDP, ALIAS, batch_start=101.95)
        self.book.on_host(102.01, UDP, NAME)
        self.assertEqual(self.snapshot(key=UDP), [(UDP, A, 8, 20, "", "")])

    def test_ambiguous_dns_requires_agreement_for_host_resolution(self):
        self.dns()
        self.dns(name=ALIAS)
        self.start()
        self.start(key=UDP)
        self.book.on_host(103, UDP, ALIAS)
        self.end()
        self.end(key=UDP)
        self.assertCountEqual(self.book.boundary({}, LEASES, 130), [
            (KEY, A, 12, 72, "", ""), (UDP, A, 12, 72, ALIAS, "quic")])

    def test_contradiction_is_sticky_and_late_host_is_ignored(self):
        self.dns()
        self.start()
        for name in (NAME, ALIAS, NAME):
            self.book.on_host(103, KEY, name)
        self.end()
        self.start(127, B)
        self.end(ident=B)
        self.book.on_host(128, KEY, ALIAS)
        self.assertCountEqual(self.book.boundary({}, LEASES, 130),
                              [(KEY, A, 12, 72, "", ""), (KEY, B, 12, 72, "", "")])

    def test_host_drop_discards_host_pins_and_preserves_dns(self):
        self.start()
        self.book.on_host(103, KEY, NAME)
        self.dns(104)
        self.start(105, key=UDP)
        self.book.on_host(105, UDP, NAME)
        self.book.disable_hosts("tcp")
        self.book.on_host(104, KEY, ALIAS)
        self.end()
        self.end(key=UDP)
        self.assertCountEqual(self.book.boundary({}, LEASES, 130), [
            (KEY, A, 12, 72, "", ""), (UDP, A, 12, 72, NAME, "dns")])

    def test_reopen_never_labels_old_or_queued_generations(self):
        for key in (KEY, UDP):
            self.setUp()
            self.start(key=key)
            self.book.on_host(103, key, NAME)
            self.book.disable_hosts(key[3])
            self.book.resume_hosts(key[3], 110)
            self.book.on_host(110, key, NAME)
            self.end(key=key)
            self.start(111, B, key)
            self.book.on_host(111.1, key, NAME)
            self.end(key=key, ident=B)
            self.start(117, "new", key)
            self.book.on_host(117.1, key, NAME)
            self.assertCountEqual(self.snapshot(key=key, ident="new"), [
                (key, A, 12, 72, "", ""), (key, B, 12, 72, "", ""),
                (key, "new", 8, 20, NAME, "tls" if key == KEY else "quic")])

    def test_only_failed_transport_loses_bindings(self):
        for transport, survivor, source in [("udp", KEY, "tls"), ("tcp", UDP, "quic")]:
            book = ledger.Ledger()
            book.boundary({}, LEASES, 100)
            for key in (KEY, UDP):
                book.on_event("open", key, A, None, None, stamp=101)
                book.on_host(102, key, NAME)
            book.disable_hosts(transport)
            self.assertEqual(list(book.recent), [survivor])
            rows = book.boundary({k: (A, 10, 20) for k in (KEY, UDP)}, LEASES, 130)
            self.assertEqual(sum(r[2]+r[3] for r in rows), 60)
            self.assertEqual([r for r in rows if r[4]], [(survivor, A, 10, 20, NAME, source)])
            self.assertEqual(book.unnamed_udp_no_open, 0)

    def test_unseen_udp_opening_is_a_subset_and_never_inherits_a_reused_id(self):
        self.assertEqual(self.snapshot(key=UDP), [])
        self.assertEqual(self.snapshot(key=UDP, stamp=160, up=9, down=25),
                         [(UDP, A, 1, 5, "", "")])
        self.assertEqual(self.book.unnamed_udp_no_open, 6)
        self.end(key=UDP, up=11, down=27)
        self.start(162, B, UDP)
        rows = self.snapshot(key=UDP, ident=B, stamp=190)
        self.assertEqual(sum(r[2]+r[3] for r in rows), 32)
        self.assertEqual(self.book.unnamed_udp_no_open, 4)
        self.snapshot(key=UDP, ident=B, stamp=220, down=40)
        self.assertEqual(self.book.unnamed_udp_no_open, 0)

    def test_same_tuple_rapid_reuse_rejects_ambiguous_host(self):
        self.start()
        self.end()
        self.start(103, B)
        self.book.on_host(104, KEY, NAME)
        self.assertCountEqual(self.snapshot(ident=B), [(KEY, A, 12, 72, "", ""), (KEY, B, 8, 20, "", "")])

    def test_reuse_guard_survives_close_at_boundary(self):
        self.start(129)
        self.end()
        self.book.boundary({}, LEASES, 130)
        self.start(131, B)
        self.book.on_host(131.1, KEY, NAME)
        self.assertEqual(self.snapshot(160, ident=B), [(KEY, B, 8, 20, "", "")])

    def test_missing_dump_rebases_reappearing_generation(self):
        self.dns()
        self.start()
        self.snapshot()
        self.book.boundary({}, LEASES, 160)
        self.assertFalse(self.snapshot(190, 60, 75))
        self.assertEqual(self.snapshot(220, 60, 76), [(KEY, A, 0, 1, "", "")])

    def test_zero_ttl_tie_across_boundary(self):
        self.dns(130, ttl=0)
        self.book.boundary({}, LEASES, 130.2)
        self.dns(130, ttl=60)
        self.start(130.5)
        self.assertEqual(self.snapshot(160), [(KEY, A, 8, 20, "", "")])

    def test_repeated_evidence_cap_resets_per_slot(self):
        with patch.object(ledger, "MAX_EVIDENCE", 1):
            self.start()
            self.book.on_host(103, KEY, NAME)
            self.dns()
            self.book.boundary({}, LEASES, 130)
            self.dns(135)
            with self.assertRaises(ValueError):
                self.dns(135)

    def test_saturated_peer_cannot_steal_a_name_or_interrupt_other_bytes(self):
        with patch.object(ledger, "MAX_NAMES", 1):
            self.dns(ttl=4)
            self.assertEqual(self.dns_result(102, ALIAS, 40), "peer")
            self.dns(106, NAME, 1)
            self.dns(107, NAME, 30, OTHER)
        self.start(108)
        self.book.on_host(108.1, KEY, NAME)
        other = (OTHER, *KEY[1:])
        self.start(108, B, other)
        rows = self.book.boundary({KEY: (A, 4, 6), other: (B, 3, 5)}, LEASES, 130)
        self.assertCountEqual(rows, [(KEY, A, 4, 6, "", ""), (other, B, 3, 5, NAME, "dns")])
        self.assertEqual(self.book.unnamed[(KEY, A)], "dns_capacity")
        self.book.boundary({}, LEASES, 160)
        self.dns(161)
        self.start(162, B)
        self.assertIn((KEY, B, 8, 20, NAME, "dns"), self.snapshot(190, ident=B))

    def dns_result(self, stamp, name, ttl):
        return self.book.on_dns(stamp, CLIENT, PEER, name, ttl)

    def test_global_dns_pressure_is_bounded_and_gates_new_labels_only(self):
        self.dns(ttl=100)
        self.start()
        with patch.object(ledger, "MAX_ANSWERS", 1):
            for i in range(50):
                self.assertEqual(self.book.on_dns(103, OTHER, str(i), NAME, 30), "global")
        self.assertLessEqual(len(self.book.dns), 1)
        self.start(105, B, UDP)
        rows = self.book.boundary({KEY: (A, 1, 3), UDP: (B, 2, 6)}, LEASES, 130)
        self.assertCountEqual(rows, [(KEY, A, 1, 3, NAME, "dns"), (UDP, B, 2, 6, "", "")])

    def test_loss_resets_interval_and_overflow_is_explicit(self):
        self.dns()
        self.start()
        self.book = ledger.Ledger()
        self.assertFalse(self.snapshot())
        self.assertEqual(self.snapshot(160, 8, 40), [(KEY, A, 0, 20, "", "")])
        with patch.object(ledger, "MAX_FLOWS", 0), self.assertRaises(ValueError):
            self.snapshot(190)
        with patch.object(ledger, "MAX_EVENTS", 0), self.assertRaises(ValueError):
            self.start(170)
        with self.assertRaises(ValueError):
            self.snapshot(130)


if __name__ == "__main__":
    unittest.main()
