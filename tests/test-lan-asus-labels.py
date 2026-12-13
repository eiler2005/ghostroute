#!/usr/bin/env python3
"""Synthetic BWDPI snapshots only. No router state or procfs access."""
import io
import json
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch

reader = runpy.run_path(str(Path(__file__).resolve().parents[1] /
                            "modules/traffic-observatory/router/lan-asus-labels.py"))
CATALOG = "/tmp/bwdpi/bwdpi.app.db"
CATEGORIES = "/tmp/bwdpi/bwdpi.cat.db"
DUMP = "/proc/bw_cte_dump"
KEY = ("192.0.2.1", "198.51.100.1", "443", "udp", "1234")
FLOW = "ipv4 udp src=192.0.2.1 dst=198.51.100.1 sport=1234 dport=443 index=8510 mark=3cd000f\n"


class Labels(unittest.TestCase):
    def setUp(self):
        self.files = {CATALOG: "13,15,0,YouTube\n", DUMP: FLOW}
        mock = patch("builtins.open", side_effect=self.read)
        mock.start()
        self.addCleanup(mock.stop)

    def read(self, path, mode="r", **kwargs):
        self.assertEqual(mode, "r")
        if path not in self.files:
            raise FileNotFoundError
        return io.StringIO(self.files[path])

    def labels(self):
        return reader["labels"](reader["load_catalog"]())

    def test_exact_tuple_and_masked_mark(self):
        self.files[CATALOG] += "2,25,4,Microsoft Teams\r\n"
        self.files[DUMP] += FLOW.replace("udp", "tcp").replace("8510", "16").replace("3cd000f", "80020019")
        self.assertEqual(self.labels(), {
            KEY: (8510, (13, 15), "YouTube"),
            (*KEY[:3], "tcp", KEY[4]): (16, (2, 25), "Microsoft Teams"),
        })

    def test_malformed_unknown_and_zero_marks(self):
        self.files[CATALOG] += "0,15,0,Zoom\n13,0,0,Zoom\n0,0,0,Zoom\n"
        for field, value in [("ipv4", "ipv6"), ("udp", "icmp"), ("192.0.2.1", "392.0.2.1"),
                             ("dport=443", "dport=0"), ("sport=1234", "sport=65536"),
                             ("index=8510", "index=-1"), ("mark=", "extra=2 mark="),
                             *(("3cd000f", mark) for mark in ("0", "400000", "d0010", "badmark", "1000d000f"))]:
            with self.subTest(field=field, value=value):
                self.files[DUMP] = FLOW.replace(field, value)
                self.assertEqual(self.labels(), {})

    def test_only_the_pair_of_two_zeroes_is_reserved(self):
        self.files[CATALOG] = "0,4,0,QQ/TM\n13,0,1,General\n0,0,0,Zoom\n"
        self.assertEqual(reader["load_catalog"](), {(0, 4): "QQ/TM", (13, 0): "General"})
        for mark, pair, name in [("4", (0, 4), "QQ/TM"), ("d0000", (13, 0), "General")]:
            self.files[DUMP] = FLOW.replace("3cd000f", mark)
            self.assertEqual(self.labels(), {KEY: (8510, pair, name)})
        self.files[DUMP] = FLOW.replace("3cd000f", "0")
        self.assertEqual(reader["labels"]({(0, 0): "Zoom"}), {})

    def test_no_first_or_last_wins_on_duplicate_tuples_or_catalog_conflicts(self):
        for duplicate in [FLOW, FLOW.replace("8510", "102"), FLOW.replace("3cd000f", "0"),
                          FLOW.replace("3cd000f", "broken")]:
            self.files[DUMP] = FLOW + duplicate
            self.assertEqual(self.labels(), {})
            self.files[DUMP] += FLOW
            self.assertEqual(self.labels(), {})
        self.files[DUMP] = FLOW
        self.files[CATALOG] += "13,15,1,WhatsApp\n13,15,0,YouTube\n"
        self.assertEqual(self.labels(), {})

    def test_missing_and_invalid_input_do_not_emit_partial_results(self):
        for path in (CATALOG, DUMP):
            original = self.files.pop(path)
            self.assertEqual(self.labels(), {})
            self.files[path] = original + "x" * 4096 + "\n"
            self.assertEqual(self.labels(), {})
            self.files[path] = original
        self.files[CATALOG] = "13,15,not-a-number,YouTube\n13,15,0,\n13,15,0,YouTube\x00\n"
        self.assertEqual(self.labels(), {})

    def test_only_exact_service_labels(self):
        classify = reader["classify"]
        for service in ("YouTube", "WhatsApp", "Netflix", "Telegram", "Discord", "Zoom"):
            self.assertEqual(classify(" " + service.upper() + " "), ("service", service))
        for kind, values in {
            "generic": ("SSL/TLS", "General", "HTTP", "QUIC", "TLS", "HTTPS", "Unknown"),
            "stun": ("STUN",),
            "protocol": ("BitTorrent", "DTLS", "RTP", "RTCP"),
            "other": ("", "Meta", "Google", "notYouTube", "ZoomProxy", "Zoom.invalid",
                      "TLS.YouTube", "YouTube / Netflix", "YouTube\x00", "YоuTube"),
        }.items():
            for name in values:
                self.assertEqual(classify(name), (kind, ""), name)


class Metadata(unittest.TestCase):
    def setUp(self):
        reader["load_categories"].cache_clear()
        self.addCleanup(reader["load_categories"].cache_clear)
        self.files = {CATEGORIES: "0,Instant messengers\n4,Media streaming services\n20,Network protocols\n"}
        self.open = patch("builtins.open", side_effect=lambda path, **kw: io.StringIO(self.files[path]))
        self.mock = self.open.start()
        self.addCleanup(self.open.stop)
        self.flow = reader["classify_flow"]
        self.stream = (10, (4, 112), "Youtube")

    def test_stable_asus_and_ndpi_agree_without_echoing_native_names_or_slot(self):
        self.assertEqual(self.flow(self.stream, self.stream, "QUIC.YouTube", "udp"), {
            "category_id": 4, "app_id": 112, "category": "Media streaming services",
            "protocol": "QUIC", "app_family": "YouTube", "source": "both",
            "confidence": "high", "conflict": False,
        })
        chat = (99, (0, 41), "WhatsApp")
        row = self.flow(chat, chat, "STUN.WhatsAppCall", "udp")
        self.assertEqual((row["app_family"], row["protocol"], row["category"]),
                         ("WhatsApp", "STUN", "Instant messengers"))
        self.assertEqual(self.mock.call_count, 1)

    def test_single_source_and_disagreement_are_distinct(self):
        row = self.flow(self.stream, self.stream, None, "tcp")
        self.assertEqual((row["app_family"], row["protocol"], row["source"], row["confidence"]),
                         ("YouTube", "", "asus", "medium"))
        other = self.flow(self.stream, self.stream, "QUIC.Netflix", "udp")
        self.assertTrue(other["conflict"])
        self.assertEqual((other["app_family"], other["source"], other["confidence"]), ("", "both", "unknown"))
        stun = (2, (20, 172), "STUN")
        call = self.flow(stun, stun, "STUN.TelegramVoip", "udp")
        self.assertEqual((call["app_family"], call["protocol"], call["source"], call["confidence"]),
                         ("Telegram", "STUN", "ndpi", "medium"))
        self.assertFalse(call["conflict"])

    def test_exact_game_and_streaming_services_agree_across_readers(self):
        for raw, family in (("DisneyPlus", "Disney+"), ("Steam", "Steam"), ("Xbox", "Xbox"),
                            ("Playstation", "PlayStation"), ("RiotGames", "Riot Games")):
            item = (7, (8, 77), family)
            row = self.flow(item, item, "QUIC." + raw, "udp")
            self.assertEqual((row["app_family"], row["confidence"]), (family, "high"))
            self.assertEqual(self.flow(None, None, raw + "Proxy", "udp")["app_family"], "")

    def test_uncertain_or_changed_slots_never_supply_category_or_service(self):
        for new in (None, (11, (4, 112), "Youtube"), (10, (4, 130), "Spotify"),
                    (10, (4, 112), "other.invalid")):
            row = self.flow(self.stream, new, None, "udp")
            self.assertEqual((row["category_id"], row["app_id"], row["app_family"], row["source"]),
                             (None, None, "", "none"))
        for invalid in (None, (), ("bad", (4, 112), "YouTube"), (2, (0, 0), "Zoom"),
                        (2, (64, 15), "Zoom"), (2, (1, 65536), "Zoom")):
            self.assertEqual(self.flow(invalid, invalid, None, "udp")["app_family"], "")

    def test_protocol_and_app_names_do_not_leak_hostnames_or_arbitrary_input(self):
        for raw in ("192.0.2.10", "cdn.example.invalid", "Unknown.YouTube", "STUN.invalid.YouTube",
                    "DNS.YouTube", "QUIC.Google", "TLS.YouTube", "Cloudflare", "CDN", "Amazon",
                    "private-device-name", "Unclassified", "General", "QUIC.WhatsAppCall.invalid"):
            item = (7, (8, 77), raw)
            row = self.flow(item, item, raw, "udp")
            self.assertEqual(row["app_family"], "", raw)
            self.assertNotIn(raw, json.dumps(row))
        for name, app in [("STUN.SignalVoip", "Signal"), ("DTLS.Teams", "Microsoft Teams"),
                          ("STUN.GoogleMeet", "Google Meet"), ("QUIC.YouTube", "YouTube")]:
            self.assertEqual(self.flow(None, None, name, "udp")["app_family"], app)
        for protocol in ("STUN", "DTLS", "BitTorrent", "RTP", "QUIC"):
            row = self.flow(None, None, protocol, "udp")
            self.assertEqual((row["protocol"], row["app_family"]), (protocol, ""))
        for generic in ("UDP", "TCP", "General", "Unknown"):
            self.assertEqual(self.flow(None, None, generic, "udp")["protocol"], "")

    def test_unavailable_or_ambiguous_categories_do_not_forge_names(self):
        self.files[CATEGORIES] += "4,Other\n4,Media streaming services\n7,private.example.invalid\n9,192.0.2.18\n"
        self.assertEqual(reader["load_categories"](), {0: "Instant messengers", 20: "Network protocols"})
        reader["load_categories"].cache_clear()
        self.mock.side_effect = FileNotFoundError
        row = self.flow(self.stream, self.stream, "", "tcp")
        self.assertEqual((row["category"], row["app_family"]), ("", "YouTube"))


if __name__ == "__main__":
    unittest.main()
