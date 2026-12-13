#!/usr/bin/env python3
"""Synthetic BWDPI snapshots only. No router state or procfs access."""
import io
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch

reader = runpy.run_path(str(Path(__file__).resolve().parents[1] /
                            "modules/traffic-observatory/router/lan-asus-labels.py"))
CATALOG = "/tmp/bwdpi/bwdpi.app.db"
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
        self.files[CATALOG] = "0,4,0,SSL/TLS\n13,0,1,General\n0,0,0,Zoom\n"
        self.assertEqual(reader["load_catalog"](), {(0, 4): "SSL/TLS", (13, 0): "General"})
        for mark, pair, name in [("4", (0, 4), "SSL/TLS"), ("d0000", (13, 0), "General")]:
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


if __name__ == "__main__":
    unittest.main()
