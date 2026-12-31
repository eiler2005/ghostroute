"""Use synthetic receipts only. Keep the comparison offline."""
import runpy
import sys
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "vps" / "compare-day.py"
M = runpy.run_path(str(SCRIPT))
compare, STEP, DAY, DETAIL = M["compare"], M["STEP"], M["DAY"], M["DETAIL"]
V = {"core": "1"}
FIRST = 2 * DAY + 60_000


def row(t, flow=100, **kw):
    r = dict(time=t, facts=1000, flowBytes=flow, namedBytes=flow, appBytes=flow,
             uploadBytes=flow, downloadBytes=0, tcpBytes=flow, udpBytes=0,
             backgroundBytes=0, providerBytes=0, gapBytes=0)
    r.update(kw)
    return r


def led(rows):
    return dict(qualitySchemaVersion=1, since=0, versions=V,
                recent=[dict(r, verified=True, versions=V) for r in rows])


def diag(polls, quarantine=()):
    return dict(schema=1, since=0, versions=V, polls=list(polls), quarantine=list(quarantine))


class CompareDay(unittest.TestCase):
    def test_midnight_crossing_windows_and_baseline(self):
        cur = [row(FIRST + i * STEP) for i in (1, 100, 253)]
        base = [row(r["time"] - DAY, flow=50) for r in cur]
        rep = compare(led(cur + base), diag(cur), FIRST, FIRST + DAY)
        self.assertEqual((rep["total"]["expected"], rep["night"]["expected"],
                          rep["daytime"]["expected"]), (288, 72, 216))
        self.assertEqual(rep["night"]["current"]["polls"], 2)
        self.assertEqual(rep["total"]["matched"]["flow"], 300)
        self.assertEqual(rep["total"]["previous"]["flow"], 150)

    def test_retained_slot_after_24h_and_quarantine(self):
        now = FIRST + DAY + 2 * STEP
        r1, r2 = row(FIRST + STEP), row(FIRST + 2 * STEP)
        prior = dict(first=FIRST, versions=V, since=0, confirmed=[r1])
        rep = compare(led([r1, r2]), diag([r2], [r2]), FIRST, now, prior)
        self.assertEqual([r["time"] for r in rep["confirmed"]], [r1["time"]])
        with self.assertRaises(ValueError):
            compare(led([r1]), diag([r1]), FIRST, now, dict(prior, first=FIRST + STEP))

    def test_exact_time_rejects_skew_and_duplicates(self):
        cur = [row(FIRST + i * STEP) for i in (1, 2, 3)]
        polls = [cur[0], dict(cur[1], time=cur[1]["time"] + 30_000),
                 dict(cur[2], time=cur[2]["time"] + 30_001)]
        rep = compare(led(cur), diag(polls), FIRST, FIRST + 3 * STEP)
        self.assertEqual([r["time"] for r in rep["confirmed"]], [cur[0]["time"]])
        dup = compare(led(cur), diag(polls + [cur[0]]), FIRST, FIRST + 3 * STEP)
        self.assertEqual(dup["confirmed"], [])

    def test_missing_baseline(self):
        r = row(FIRST + STEP)
        w = compare(led([r]), diag([r]), FIRST, FIRST + STEP)["total"]
        self.assertEqual((w["current"]["polls"], w["matched"]["polls"], w["previous"]["polls"]), (1, 0, 0))
        self.assertIsNone(w["previous"]["domains"])

    def test_detail_evidence_and_unbalanced_fail_closed(self):
        r = row(FIRST + STEP, namedBytes=60, appBytes=60, tcpBytes=40, udpBytes=60)
        ev = {k: 0 for k in DETAIL}
        ev.update(tcpCarriedBytes=40, fullUdpHostBytes=60)
        rep = compare(led([r]), diag([dict(r, evidence=ev)]), FIRST, FIRST + STEP)
        self.assertEqual(rep["total"]["detail"], ev)
        self.assertEqual(rep["total"]["detailPolls"], 1)
        self.assertEqual(rep["confirmed"][0]["evidence"], ev)
        with self.assertRaises(ValueError):
            compare(led([r]), diag([dict(r, evidence=dict(ev, fullUdpNoPeerBytes=1))]), FIRST, FIRST + STEP)

    def test_unmatched_input_fails_closed(self):
        r = row(FIRST + STEP)
        with self.assertRaises(ValueError):
            compare(led([r]), dict(diag([r]), schema=2), FIRST, FIRST + STEP)
        with self.assertRaises(ValueError):
            compare(dict(led([r]), versions={"core": "unknown"}), diag([r]), FIRST, FIRST + STEP)

    def test_weighted_percentages_and_immutable_proof(self):
        a = row(FIRST + STEP, flow=10)
        b = row(FIRST + 2 * STEP, flow=90, namedBytes=0, appBytes=0)
        cur = compare(led([a, b]), diag([a, b]), FIRST, FIRST + 2 * STEP)["total"]["current"]
        self.assertEqual((cur["domains"], cur["appsNamed"], cur["appsTotal"]), (10, 100, 10))
        for bad in [dict(b, facts=1), dict(b, tcpBytes=89), dict(b, namedBytes=1, appBytes=1)]:
            cur = compare(led([a, b]), diag([a, bad]), FIRST, FIRST + 2 * STEP)["total"]["current"]
            self.assertEqual(cur["flow"], 10)

    def test_day_closes_288_polls_and_keeps_only_counters(self):
        rows = [row(FIRST + i * STEP, private="excluded") for i in range(-287, 289)]
        report = compare(led(rows), diag(rows), FIRST, FIRST + DAY)
        self.assertNotIn("excluded", str(report))
        self.assertEqual(len(report["hourly"]), 24)
        self.assertEqual(report["hourly"][-1]["previous"]["polls"], 12)
        self.assertEqual(report["total"]["current"]["polls"], 288)
        self.assertTrue(report["routerLogRequired"])

    def test_cli_fails_closed(self):
        old = sys.argv
        try:
            for first in ("0", str(FIRST // 1000)):
                sys.argv = ["compare-day.py", first, "/example.invalid/h.json",
                            "/example.invalid/d.json", "/example.invalid/prior.json"]
                with self.assertRaises(SystemExit) as cm:
                    runpy.run_path(str(SCRIPT), run_name="__main__")
                self.assertEqual(cm.exception.code, "observation unavailable")
        finally:
            sys.argv = old

if __name__ == "__main__":
    unittest.main()
