import importlib.util
import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock
from zoneinfo import ZoneInfo

MSK, UTC = ZoneInfo("Europe/Moscow"), timezone.utc
SPEC = importlib.util.spec_from_file_location("fresh_pair", Path(__file__).resolve().parent.parent / "vps" / "fresh-pair.py")
fp = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fp)
NOW = datetime(2025, 1, 2, 0, 2, 59, tzinfo=UTC)
TS = "2025-01-02T00:02:00.000Z"

def row(dt):
    return dt.astimezone(MSK).strftime("%Y-%m-%dT%H:%M:%S%z") + "|dummy|1\n"

def make_report(ts=TS, generated=TS):
    w = {"start_ts_utc": "2025-01-01T21:00:00.000Z", "end_ts_utc": "2025-01-02T21:00:00.000Z", "period": "today", "timezone": "Europe/Moscow"}
    return {"schema_version": 3, "source": {"source_report": "traffic-evidence", "period": "today"},
            "generated_at": generated, "window": w, "traffic_facts": [],
            "traffic_evidence": {"schema_version": 1, "window": w, "generated_at": generated,
                                 "flow_samples": [{"ts": ts, "total_bytes": 1}],
                                 "flow_poll_counts": [{"ts": ts, "facts": 1}]}}

class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
    def pairs(self):
        return sorted(p.name for p in self.dir.glob("traffic_*-*.json"))

class TrimFlows(Base):
    def write(self, dts):
        p = self.dir / "flows.log"
        p.write_text("".join(row(d) for d in dts), encoding="utf-8")
        return p

    def test_newest_nine_whole_groups(self):
        base = datetime(2025, 1, 2, 2, 51, 1, tzinfo=MSK)
        dts = [base + timedelta(minutes=i) for i in range(12) for _ in range(2)]
        path = self.write(dts)
        fp.trim_flows(path, NOW)
        kept = path.read_text()
        self.assertEqual(len({ln.split("|")[0] for ln in kept.splitlines()}), 9)
        self.assertEqual(kept.count(row(dts[-1])), 2)
        self.assertNotIn(row(dts[0]), kept)
        self.assertIn("2025-01-02T03:01:01+0300|dummy|", kept)

    def test_prev_day_final_hour_in_first_hour(self):
        now = datetime(2025, 1, 2, 0, 30, tzinfo=MSK)
        old = datetime(2025, 1, 1, 23, 30, tzinfo=MSK)
        path = self.write([old, datetime(2025, 1, 2, 0, 1, tzinfo=MSK)])
        fp.trim_flows(path, now)
        kept = path.read_text()
        self.assertIn(row(old), kept)

    def test_naive_now_rejected(self):
        with self.assertRaises(ValueError):
            fp.trim_flows(self.write([NOW]), NOW.replace(tzinfo=None))

    def test_non_ascending_rejected(self):
        with self.assertRaises(ValueError):
            fp.trim_flows(self.write([NOW, NOW - timedelta(seconds=5)]), NOW)

    def test_non_contiguous_groups_rejected(self):
        t = NOW - timedelta(seconds=10)
        with self.assertRaises(ValueError):
            fp.trim_flows(self.write([t, NOW, t]), NOW)

    def test_future_tolerance_30s(self):
        with self.assertRaises(ValueError):
            fp.trim_flows(self.write([NOW + timedelta(seconds=31)]), NOW)
        fp.trim_flows(self.write([NOW + timedelta(seconds=30)]), NOW)

def clipped_report():
    report = make_report()
    evidence = report["traffic_evidence"]
    evidence["flow_poll_counts"] = []
    evidence["flow_samples"] = [
        dict(ts=TS, sample_id=str(i), source="conntrack_event_delta" if i else "conntrack_connection_delta",
             interval_start_utc="2025-01-01T23:57:00.000Z", status="ok", in_bytes=80, out_bytes=20, total_bytes=100)
        for i in range(2400)]
    return report


STATUS = ("2025-01-02T03:02:00+0300|ok|reason=sampled|rows=2011|facts=2400|duration_ms=3000"
          "|acct=1|input_capped=0|dropped_groups=19|dropped_bytes=1011|source=conntrack"
          "|complete_polls=2025-01-02T02:57:00+0300/899|observer=1735776120:complete\n")


class VolumeReceipt(unittest.TestCase):
    def test_incomplete_or_conflicting_proofs(self):
        for old, new in (("acct=1", "acct=0"), ("input_capped=0", "input_capped=1"),
                         ("03:02:00", "03:02:01"), ("conntrack", "other"), ("|ok|", "|partial|"),
                         ("19|", "0|"), ("1011|", "0|"), ("1011|", "9007199254740991|"),
                         ("|observer=", "|facts=2400|observer="), ("|rows=", "\\n|rows=")):
            with self.subTest(field=old), self.assertRaises(ValueError):
                fp.volume_receipt(STATUS.replace(old, new), clipped_report()["traffic_evidence"])
        for row in ({"ts": TS, "facts": 2400}, {"ts": "2025-01-02T00:07:00.000Z", "facts": 1}):
            evidence = clipped_report()["traffic_evidence"]
            evidence["flow_poll_counts"] = [row]
            with self.assertRaises(ValueError):
                fp.volume_receipt(STATUS, evidence)

    def test_instant_aliases_and_ambiguous_starts_are_rejected(self):
        for bad in ("2025-01-01T23:57:00", "2025-01-01T23:57:00Z", "2025-01-01T23:52:00.000Z"):
            evidence = clipped_report()["traffic_evidence"]
            for row in evidence["flow_samples"]:
                row["interval_start_utc"] = bad
            with self.assertRaises(ValueError):
                fp.volume_receipt(STATUS, evidence)
        evidence = clipped_report()["traffic_evidence"]
        evidence["flow_poll_counts"] = [{"ts": TS.replace("Z", "+00:00"), "facts": 2400}]
        with self.assertRaises(ValueError):
            fp.volume_receipt(STATUS, evidence)

    def test_retained_rows_must_balance_once(self):
        for change in ({"out_bytes": 1}, {"out_bytes": True}, {"in_bytes": -1}, {"total_bytes": 0},
                       {"status": "partial"}, {"source": "conntrack_snapshot_delta"}, {"sample_id": ""},
                       {"sample_id": "0"}, {"interval_start_utc": "2025-01-01T23:57:01.000Z"}):
            evidence = clipped_report()["traffic_evidence"]
            evidence["flow_samples"][7].update(change)
            with self.subTest(field=change), self.assertRaises(ValueError):
                fp.volume_receipt(STATUS, evidence)


class Publish(Base):
    def test_clipped_pair_keeps_real_rows_without_full_proof(self):
        report = clipped_report()
        self.assertTrue(fp.publish(self.dir, report, NOW, STATUS))
        evidence = json.loads((self.dir / self.pairs()[0]).read_text())
        self.assertEqual(evidence["flow_poll_counts"], [])
        self.assertEqual(len(evidence["flow_samples"]), 2400)
        self.assertEqual(evidence["flow_volume_receipt"], dict(ts=TS, facts=2400,
            retainedBytes=240000, droppedGroups=19, droppedBytes=1011))
        self.assertFalse(fp.publish(self.dir, report, NOW, STATUS))

    def test_clipped_missing_or_stale_proof_rejected_without_advancing(self):
        for status, now in [(None, NOW), (STATUS, NOW + timedelta(minutes=11)),
                            (STATUS.replace("facts=2400", "facts=2399"), NOW)]:
            with self.assertRaises(ValueError):
                fp.publish(self.dir, clipped_report(), now, status)
            self.assertFalse((self.dir / ".published").exists())
            self.assertEqual(self.pairs(), [])


    def test_success_names_mode_payload(self):
        self.assertTrue(fp.publish(self.dir, make_report(), NOW))
        self.assertEqual(self.pairs(), ["traffic_evidence-2025-01-02T00-02-00-000Z.json",
                                      "traffic_facts-2025-01-02T00-02-00-000Z.json"])
        for n in self.pairs():
            self.assertEqual((self.dir / n).stat().st_mode & 0o777, 0o640)
        data = json.loads((self.dir / self.pairs()[1]).read_text())
        self.assertEqual(data["schema_version"], 3)
        self.assertNotIn("traffic_evidence", data)
        evidence = json.loads((self.dir / self.pairs()[0]).read_text())
        self.assertEqual(evidence["flow_samples"][0]["ts"], TS)

    def test_unchanged_or_older_false_even_new_generated(self):
        self.assertTrue(fp.publish(self.dir, make_report(), NOW))
        later = NOW + timedelta(minutes=5)
        self.assertFalse(fp.publish(self.dir, make_report(generated="2025-01-02T00:07:00.000Z"), later))
        self.assertFalse(fp.publish(self.dir, make_report(ts="2025-01-02T00:01:00.000Z", generated="2025-01-02T00:07:00.000Z"), later))

    def test_bad_schema_or_stamp(self):
        bad = dict(make_report(), schema_version=2)
        for item in (bad, make_report(ts="not-a-stamp"), make_report(generated=TS.replace("Z", "+00:00"))):
            with self.assertRaises(ValueError):
                fp.publish(self.dir, item, NOW)

    def test_retains_two_pairs_keeps_unknown(self):
        unknown = self.dir / "notes.txt"
        unknown.write_text("keep")
        for i in range(3):
            stamp = f"2025-01-02T00:0{i}:00.000Z"
            self.assertTrue(fp.publish(self.dir, make_report(stamp, stamp), NOW))
        self.assertEqual(len(self.pairs()), 4)
        self.assertTrue(unknown.exists())

    def test_second_rename_failure_preserves_previous(self):
        self.assertTrue(fp.publish(self.dir, make_report(), NOW))
        before = {n: (self.dir / n).read_bytes() for n in self.pairs()}
        real, seq = os.replace, iter(range(9))
        def flaky(src, dst):
            if next(seq) == 1:
                raise OSError("partial write")
            return real(src, dst)
        stamp = "2025-01-02T00:02:30.000Z"
        with mock.patch("os.replace", side_effect=flaky), self.assertRaises(OSError):
            fp.publish(self.dir, make_report(stamp, stamp), NOW + timedelta(seconds=31))
        self.assertEqual({n: (self.dir / n).read_bytes() for n in self.pairs()}, before)

    def test_midnight_boundary(self):
        self.assertTrue(fp.publish(self.dir, make_report("2025-01-01T21:29:01.000Z", "2025-01-01T21:30:00.000Z"), datetime(2025, 1, 1, 21, 30, tzinfo=UTC)))
    def test_missing_receipt_and_mismatched_times_do_not_publish(self):
        for key, value in (("flow_poll_counts", []), ("generated_at", "2025-01-02T00:02:03.000Z")):
            item = make_report()
            item["traffic_evidence"][key] = value
            with self.assertRaises(ValueError):
                fp.publish(self.dir, item, NOW)
            self.assertEqual(self.pairs(), [])


if __name__ == "__main__": unittest.main()
