#!/usr/bin/env python3
"""Offline, aggregate-only UDP pilot checks with the real local application catalog."""
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import unittest

PATH = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/tools/attribution/udp_summary.py"
spec = importlib.util.spec_from_file_location("udp_summary", PATH)
summary = importlib.util.module_from_spec(spec)
spec.loader.exec_module(summary)


def target(size, **fields):
    defaults = dict(bytes=size, name="", source="", via="none", app="", path="unknown", protocol="", pairs=0)
    return {**defaults, **fields}


def sample(i, targets):
    return dict(event="sample", i=i, start=1 + i * 300, end=51 + i * 300,
                selected=len(targets), stable_bytes=200, udp_bytes=150,
                paired_min=60, paired_max=80, targets=targets, anchors=True,
                wan=[400, 800], sensors=dict(stun="ok", ndpi="ok", wan="ok"))


def report(*rows):
    return summary.summarize(map(json.dumps, rows))


class UdpSummaryTests(unittest.TestCase):
    def test_application_families_once_and_conflicts_never(self):
        rows = [target(50, source="dns_answer", name="www.youtube.com", via="both", app="YouTube",
                       path="wan_both", protocol="STUN.RTP", pairs=2),
                target(40, source="flow_host", name="www.youtube.com", via="asus", app="Zoom",
                       path="wan_one", protocol="WIREGUARD"),
                target(10, via="ndpi", app="Netflix", protocol="OPENVPN", pairs=1)]
        selected = report(sample(0, rows))["selected"]
        self.assertEqual(selected["bytes"], 100)
        self.assertEqual(selected["named_pct"], 90)
        self.assertEqual(selected["dns_pct"], 50)
        self.assertEqual(selected["app_of_named_pct"], 55.56)
        self.assertEqual(selected["app_of_all_pct"], 60)
        self.assertEqual(selected["apps"], {"YouTube": 50})
        self.assertEqual(selected["app_only"], {"Netflix": 10})
        self.assertEqual(selected["conflict_bytes"], 40)
        self.assertEqual(selected["stun_pair_bytes"], 50)
        self.assertEqual(selected["protocol_bytes"], {"STUN.RTP": 50, "WIREGUARD": 40, "OPENVPN": 10})
        self.assertEqual(selected["path_bytes"], {"wan_both": 50, "wan_one": 40, "unknown": 10})

    def test_only_confirmed_app_only_signals_receive_credit(self):
        data = sample(0, [target(50, via="asus", app="Zoom"), target(30, via="both", app="Spotify"),
                          target(20, via="conflict", name="www.youtube.com", source="flow_host")])
        selected = report(data)["selected"]
        self.assertEqual(selected["app_of_all_pct"], 30)
        self.assertEqual(selected["app_of_named_pct"], 0)
        self.assertEqual(selected["app_only"], {"Spotify": 30})
        self.assertEqual(selected["asus_hints"], {"Zoom": 50})
        self.assertEqual(selected["conflict_bytes"], 20)

    def test_no_anchor_no_zero_and_partial_is_lower_bound(self):
        a = dict(sample(0, [target(90)]), anchors=False, wan=None)
        result = report(a)
        self.assertIsNone(result["selected"]["named_pct"])
        self.assertIsNone(result["selected"]["dns_pct"])
        self.assertIsNone(result["wan"]["tx_bytes"])
        self.assertEqual(result["selected"]["unassessed_bytes"], 90)
        b = sample(1, [target(10, name="www.youtubekids.com", source="flow_host")])
        both = report(a, b)["selected"]
        self.assertIsNone(both["named_pct"])
        self.assertEqual(both["named_lower_bound_pct"], 10)
        self.assertEqual(both["apps"], {"YouTube": 10})

    def test_timing_export_and_aggregate_counters(self):
        self.assertEqual(report()["status"], "warmup")
        a = dict(sample(0, []), selected=3)
        b = dict(sample(3, [target(15)]), paired_min=20, paired_max=20)
        result = report(a, dict(i=1, event="skipped", reason="memory"), b,
                        dict(event="finished", reason="complete"))
        self.assertEqual((result["status"], result["reason"]), ("finished", "complete"))
        self.assertEqual((result["first"], result["last"], result["observed_seconds"]), (1, 951, 100))
        self.assertEqual(result["missing_slots"], 1)
        self.assertEqual(result["skipped"], {"memory": 1})
        self.assertEqual(result["latest"]["i"], 3)
        self.assertEqual(result["sensors"]["ndpi"]["ok"], 2)
        self.assertEqual(result["fc_agreement_pct"], 80)
        self.assertEqual(result["stable_bytes"], 400)
        self.assertEqual(result["udp_bytes"], 300)
        self.assertEqual(result["picked"], 4)
        self.assertEqual(result["selected"]["flows"], 1)
        self.assertEqual(result["wan"], {"samples": 2, "tx_bytes": 800, "rx_bytes": 1600})

    def test_incomplete_measurements_are_quarantined(self):
        row = sample(0, [target(72, pairs=2, path="wan_both", via="ndpi", app="Zoom")])
        row["sensors"] = dict(stun="loss", wan="timeout", ndpi="incomplete")
        result = report(row, dict(event="stopped", reason="storage"))
        self.assertEqual(result["reason"], "storage")
        self.assertEqual(result["selected"]["path_bytes"], {"unknown": 72})
        self.assertEqual(result["selected"]["stun_pair_bytes"], 0)
        self.assertEqual(result["selected"]["app_only_bytes"], 0)

    def test_reject_duplicate_overlap_bad_counts_large_inputs_and_data_after_end(self):
        row = sample(0, [target(12)])
        for records in ((row, row), (row, dict(row, i=1)),
                        (dict(row, udp_bytes=True),), (dict(row, stable_bytes=100),),
                        (dict(row, paired_min=81),), (sample(0, [target(151)]),),
                        (dict(row, i=288),), (dict(event="stopped", reason="stop"), row)):
            with self.assertRaises(ValueError):
                report(*records)
        with self.assertRaises(ValueError):
            summary.summarize([b"x" * (summary.MAX_INPUT + 1)])

    def test_cli_never_echoes_private_fields(self):
        secret = "unreviewed.example.invalid"
        sample_row = sample(0, [target(50, app=secret, via="asus", name=secret, source="dns_answer",
                                        protocol=secret, extra=secret)])
        sample_row["sensors"]["stun"] = secret
        raw = "\n".join(map(json.dumps, [sample_row, dict(i=1, event="skipped", reason=secret),
                                         dict(event="stopped", reason=secret)]))
        cmd = [sys.executable, "-I", "-S", "-B", PATH]
        for data, valid in ((raw, True), (raw + secret, False)):
            run = subprocess.run(cmd, text=True, input=data, capture_output=True)
            self.assertEqual(run.returncode == 0, valid)
            self.assertNotIn(secret, run.stdout + run.stderr)
            if valid:
                self.assertEqual(json.loads(run.stdout)["reason"], "other")


if __name__ == "__main__":
    unittest.main()
