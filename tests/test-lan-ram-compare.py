#!/usr/bin/env python3
"""Compare grouped v3 increments without disclosing endpoints or inferring IDs."""
from collections import Counter
from datetime import datetime, timezone
import json
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch

C = runpy.run_path(str(Path(__file__).parents[1] / "modules/traffic-observatory/router/lan-ram-compare.py"))
G = C["Comparison"].minute.__globals__
KEY = ("192.0.2.1", "198.51.100.1", "443", "tcp", "10001")
NOW = 1777593300


def row(at, up=8, down=6, n=20):
    stamp = datetime.fromtimestamp(at, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S%z")
    parts = [stamp, *KEY[:4], "Unknown", str(up), str(down), str(up+down), "1", "conntrack_connection_delta",
             "observed_delta", "ip", "ok"]
    return ("|".join(parts + [""] * (n - len(parts))) + "\n").encode()


class ComparisonTest(unittest.TestCase):
    def test_exact_directional_residuals_no_netting(self):
        diff = C["difference"]({"a": (50, 1), "b": (100, 50)}, {"b": (70, 90), "c": (20, 5)})
        self.assertEqual(diff["pilot_extra_up"], 30)
        self.assertEqual(diff["v3_extra_down"], 40)
        self.assertEqual(diff["v3_only_up"], 20)
        self.assertEqual(diff["pilot_only_down"], 1)
        for side in ("v3", "pilot"):
            for direction in ("up", "down"):
                self.assertEqual(diff[side+"_"+direction],
                                 sum(diff[f+"_"+direction] for f in ("common", side+"_only", side+"_extra")))

    def test_both_polls_required_and_complete(self):
        a, b = row(NOW), row(NOW+300)
        for invalid in (b, a, a*1200+b, a+b*2400, a+row(NOW+299, n=15), a+row(NOW+315),
                        a+row(NOW+150)+b, b+a, a+b.replace(b"|14|", b"|25|")):
            with self.assertRaises(ValueError):
                C["poll"](invalid, NOW, NOW+300)
        for n in (20, 21, 25):
            totals, left, right = C["poll"](a+row(NOW+301, n=n), NOW+3, NOW+303)
            self.assertEqual(totals, {KEY[:4]: [8, 6]})
            self.assertEqual((left, right), (NOW, NOW+301))

    def test_restarts_do_not_splice_samples(self):
        report = {}
        batch = [(KEY, "id", 1, 2, "", ""), ((*KEY[:4], "10002"), "new", 1, 0, "", "")]
        comparison = C["Comparison"](report)
        with patch.dict(G, recent=lambda: row(NOW) + row(NOW+300)):
            for i in range(6):
                comparison.minute(batch, NOW+60*i, NOW+60*i+60)
            c = report["comparison"]
            self.assertEqual(c["paired"], 1)
            self.assertEqual(c["totals"]["pilot_up"], 10)
            self.assertEqual(c["totals"]["v3_down"], 6)
            self.assertNotIn(KEY[0], json.dumps(report))
            C["Comparison"](report).minute(batch, NOW+540, NOW+600)
            self.assertEqual(c["paired"], 1)

    def test_lifecycle_does_not_match_reused_tuple_or_count_a_minute_twice(self):
        report = {}
        comparison = C["Comparison"](report)
        flows = {KEY: ("id", 1, 2)}
        other = {KEY: ("other", 99, 99)}
        with patch.dict(G, recent=lambda: row(NOW) + row(NOW+300)):
            for i, (a, b) in enumerate([(flows, flows), (other, flows), (flows, {}),
                                        ({}, other), ({}, {}), (flows, flows)]):
                comparison.minute([(KEY, "id", 1, 2, "", "")], NOW+60*i, NOW+60*i+60, a, b)
        totals = report["comparison"]["totals"]
        self.assertEqual([totals["minute_" + k] for k in ("continuous", "new", "ended", "transient")],
                         [3, 3, 3, 6])
        self.assertEqual(totals["pilot_up"] + totals["pilot_down"], 15)

    def test_missing_source_is_not_a_zero_delta(self):
        report = {}
        with patch.dict(G, recent=lambda: b""):
            C["Comparison"](report).minute([], NOW, NOW+60)
        self.assertEqual(report["comparison"]["totals"], Counter())
        self.assertTrue(report["comparison"]["unavailable"])


if __name__ == "__main__":
    unittest.main()
