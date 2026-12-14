#!/usr/bin/env python3
"""Exercise the opt-in ledger path and comparisons without contacting a router."""
import io
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
OBS = ROOT / "modules/traffic-observatory"
sys.path.insert(0, str(OBS / "tools/attribution"))
import compare
import watch
reader = runpy.run_path(str(OBS / "router/lan-client-intervals.py"))
slot = reader["interval"]
control = runpy.run_path(str(ROOT / "tests/test-traffic-lab-control.py"))
flow = runpy.run_path(str(ROOT / "tests/test-attribution-singbox.py"))
eve = runpy.run_path(str(ROOT / "tests/test-attribution-suricata.py"))
IP = "192.0.2.1"
KEY = f"{IP}|198.51.100.10|443|tcp|2345"
ID = "000000ff"
OWNER = "a" * 24
START = 1800000000


def example():
    return dict(start=START-20, end=START+280, up=12, down=88, complete=True, event_seconds=290,
                missing=0, flows=[[KEY, ID, OWNER, START, 12, 88, "", ""]])


def event(**kw):
    row = dict(id="x", client=IP, address="198.51.100.10", dport=443, sport=2345,
               transport="tcp", start=START + .5, name="www.youtube.com")
    return {**row, **kw}


class Attribution(unittest.TestCase):
    def test_denominators_and_exact_thresholds(self):
        for total, dns, names, apps, passed in ((1000, 0, 500, 400, True), (1000, 300, 499, 400, False),
                (10000, 0, 5000, 3999, False), (0, 0, 0, 0, False), (10, 0, 0, 0, False)):
            self.assertEqual(compare.ratios(total, dns, names, apps)["meets_ratios"], passed)
        self.assertIsNone(compare.ratios(15, 0, 0, 0)["app_of_named_pct"])

    def test_same_interval_counts_both_sources_once_never_as_dns(self):
        data = compare.compare(example(), {"sing_box": [event()], "eve": [event()]})
        self.assertEqual(data["diagnostics"]["both_added_bytes"], 100)
        self.assertEqual(data["candidate"]["flow_bytes"], 100)
        self.assertEqual(data["candidate"]["app_bytes"], 100)
        self.assertEqual(data["candidate"]["dns_bytes"], 0)
        self.assertEqual(data["control"]["named_bytes"], 0)
        self.assertNotRegex(json.dumps(data), "192[.]0|youtube|000000ff|aaaaa")

    def test_mismatch_and_unwitnessed_birth(self):
        for kw in [dict(start=START+3.01), dict(sport=4555), dict(dport=8443), dict(transport="udp"),
                   dict(client="192.0.2.2"), dict(address="198.51.100.22")]:
            self.assertEqual(compare.compare(example(), {"eve": [event(**kw)]})["candidate"]["named_bytes"], 0)
        raw = example()
        raw["flows"][0][3] = None
        self.assertEqual(compare.compare(raw, {"eve": [event()]})["diagnostics"]["unwitnessed_opening_bytes"], 100)

    def test_proxy_outer_name_requires_independent_evidence(self):
        data = compare.compare(example(), {"sing_box": [event(protocol="tls")]})
        self.assertEqual(data["diagnostics"]["unconfirmed_proxy_bytes"], 100)
        self.assertEqual(data["candidate"]["named_bytes"], 0)
        data = compare.compare(example(), {"sing_box": [event(protocol="http")]})
        self.assertEqual(data["candidate"]["named_bytes"], 100)

    def test_conflicts_ambiguity_and_duplicate_joins(self):
        raw = example()
        raw["flows"][0][6:] = ["dns_answer", "some.invalid"]
        bad = compare.compare(raw, {"eve": [event()]})
        self.assertEqual(bad["control"]["dns_bytes"], 100)
        self.assertEqual(bad["candidate"]["dns_bytes"], 0)
        for kind in ("conflict", "shared", ""):
            raw["flows"][0][6:] = [kind, ""]
            hints = [event(), event(id="second")] if not kind else [event()]
            self.assertEqual(compare.compare(raw, {"eve": hints})["candidate"]["named_bytes"], 0)

    def test_duplicate_or_dropped_bytes_are_rejected(self):
        for raw in [dict(example(), up=13), dict(example(), flows=[]),
                    dict(example(), flows=example()["flows"]*2, up=24, down=176)]:
            with self.assertRaises(ValueError):
                compare.compare(raw, {})

    def test_real_sensor_input_and_production_vs_pilot_catalog(self):
        data = example()
        data["flows"][0][0] = f"{IP}|198.51.100.1|443|tcp|56000"
        data["flows"][0][3] = 1767225612
        data.update(start=1767225600, end=1767225900)
        sample, hello = eve["handshake"]()
        hello["tls"]["sni"] = "www.soundcloud.com"
        start = flow["new"](source=IP + ":56000", destination="198.51.100.1:443",
                            domain=hello["tls"]["sni"], createdAt="1767225612100")
        with tempfile.TemporaryDirectory() as tmp:
            host, sensor = Path(tmp)/"proxy", Path(tmp)/"sensor"
            host.write_text(flow["RESET"] + "\n" + flow["batch"](start))
            sensor.write_text(json.dumps(sample) + "\n" + json.dumps(hello))
            result = subprocess.run([sys.executable, "-B", compare.__file__, "--sing-box", host, "--eve", sensor],
                                    input=json.dumps(data), capture_output=True, text=True, check=True)
            out = json.loads(result.stdout)
            self.assertEqual(out["diagnostics"]["both_added_bytes"], 100)
            self.assertEqual(out["hosts_only"]["app_bytes"], 0)
            self.assertEqual(out["candidate"]["app_bytes"], 100)
            self.assertNotIn("soundcloud", result.stdout)

    def test_close_only_and_generation_reset(self):
        base = dict(at=START, owners={IP: OWNER}, flows={})
        detail = []
        delta = slot(base, START+300, {}, base["owners"], {KEY: ("close", ID, 21, 31, START+20)},
                     0, timing={"partial": False, "seconds": 282}, detail=detail)
        frame = dict(at=START+300, comparison=detail, history=[delta])
        self.assertEqual(reader["comparison"](frame, START+301)["up"], 21)
        with self.assertRaises(ValueError):
            reader["comparison"](frame, START + 631)
        base["flows"] = {KEY: [ID, 300, 200]}
        for fresh in [[ID, 100, 201], ["000000cc", 309, 203]]:
            lost = []
            slot(base, START+300, {KEY: fresh}, base["owners"], {}, 0, detail=lost)
            self.assertEqual(lost, [])

    def test_real_staging_guards_and_one_interval_retention(self):
        stage = reader["stage"]
        with tempfile.TemporaryDirectory() as tmp, patch.dict(stage.__globals__, LAB_STATE=tmp), \
             patch.dict("os.environ", GHOSTROUTE_LAB_STATE=tmp, GHOSTROUTE_TRAFFIC_STATE_DIR=tmp):
            here = Path(tmp)
            marker = here/"comparison.enabled"
            leases, ids, old, target = (here/name for name in ("leases", "ids", "baseline", "lan-client-intervals.json"))
            leases.write_text(f"0 02:00:00:00:00:11 {IP} x *\n")
            old.write_text("")
            for tick in range(4):
                if tick == 2:
                    marker.touch()
                if tick == 3:
                    marker.unlink()
                ids.write_text(f"{KEY}|{ID}\nsnapshot|1|1\ncounter|{KEY}|{ID}|{tick*3}|{tick*5}\n")
                stage(str(target), str(old), str(old), str(ids), str(leases), "", START + tick*300)
                (here/"clients").replace(target)
                data = json.loads(target.read_text())
                self.assertEqual("comparison" in data, tick == 2)
                if tick == 2:
                    sample = reader["comparison"](data, data["at"])
                    self.assertEqual(compare.compare(sample, {})["control"]["flow_bytes"], 8)
            self.assertNotIn("comparison", json.dumps(data["history"]))

    def test_paired_history_without_inventing_hosts(self):
        client = dict(ip=IP, owner=OWNER, up=3, down=97, names=[["flow_host", "soundcloud.com", 90]])
        item = dict(start=START, end=START+300, event_seconds=250, missing_counters=0,
                    clients=[client], unnamed=dict(udp_other=10))
        second = dict(item, start=START+600, end=START+900,
                      clients=[dict(client, up=903, names=[["dns_answer", "youtube.com", 100]])],
                      unnamed=dict(tcp=900))
        stats = compare.history(dict(history=[item, second]), START, START+900)
        self.assertEqual(stats["candidate"]["flow_bytes"], 1100)
        self.assertEqual(stats["candidate"]["app_bytes"], 190)
        self.assertEqual(stats["control"]["app_bytes"], 100)
        self.assertEqual(stats["observed_seconds"], 600)
        self.assertEqual(stats["candidate"]["named_pct"], 17.27)
        for invalid in [[item]*2, [second, item], [dict(item, unnamed={})]]:
            with self.assertRaises(ValueError):
                compare.history(dict(history=invalid), START, START+900)

    def test_operator_control_uses_private_pipe(self):
        shell = control["TrafficLabControl"]()
        shell.setUp()
        self.addCleanup(shell.doCleanups)
        (shell.root / "modules/traffic-observatory/tools").symlink_to(OBS / "tools", target_is_directory=True)
        path = shell.day()
        raw = json.loads(path.read_text())
        self.assertNotEqual(shell.invoke("compare").returncode, 0)
        row = raw["history"][-1]
        owner = row["clients"][0]["owner"] = OWNER
        row["event_seconds"] = 0
        raw["comparison"] = [[KEY, ID, owner, None, 1, 10, "", ""]]
        path.write_text(json.dumps(raw))
        result = shell.invoke("compare")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["control"]["flow_bytes"], 11)
        self.assertNotIn(IP, result.stdout)

    def test_daily_gate_counts_unobserved_slots_and_uses_integer_totals(self):
        baseline = compare.compare(example(), {})
        def build(index, size, named):
            ratio = compare.ratios(size, 0, named, named)
            return {**baseline, "up": size, "down": 0, "start": START+index*300,
                    "end": START+(index+1)*300, **{k: ratio for k in
                    ("control", "candidate", "hosts_only", "catalog_only")}}
        samples = [build(i, 100000, 90000) for i in range(288)]
        self.assertEqual(compare.day(samples[:285], START)["coverage_status"], "insufficient")
        self.assertEqual(compare.day(samples[:286], START)["coverage_status"], "pass")
        incomplete = [dict(row, complete=False, event_seconds=50) for row in samples]
        self.assertEqual(compare.day(incomplete, START)["coverage_status"], "insufficient")
        udp = [dict(row, diagnostics={"largest_client_unnamed_udp_bytes": 100,
                                     "unnamed_udp_bytes": 200}) for row in samples]
        self.assertEqual(compare.day(udp, START)["peak_client_unnamed_udp_bytes"], 100)
        self.assertEqual(compare.day(udp, START)["diagnostics"]["unnamed_udp_bytes"], 288*200)
        samples[0] = build(0, 100000000, 0)
        out = compare.day(samples, START)
        self.assertEqual(out["coverage_status"], "fail")
        self.assertLess(out["candidate"]["named_pct"], 21)
        with self.assertRaises(ValueError):
            compare.day([samples[0], samples[0]], START)
        with self.assertRaises(ValueError):
            compare.day([samples[0], dict(samples[1], sensors=["eve"])], START)
        with self.assertRaises(ValueError):
            compare.day([dict(samples[0], end=START+350)], START)
        with self.assertRaises(ValueError):
            compare.day([dict(samples[0], event_seconds=1)], START)

    def test_watch_stays_on_grid_rejects_stale_slices_and_stops_after_failures(self):
        current = [START]
        row = compare.compare(dict(example(), start=START, end=START+300), {})
        def wait(seconds):
            current[0] += seconds
        out = io.StringIO()
        with patch.object(watch.time, "time", lambda: current[0]), patch.object(watch.time, "sleep", wait), \
                patch.object(watch.subprocess, "run") as call, patch("sys.stdout", out), patch("sys.stderr", io.StringIO()):
            call.return_value.stdout = json.dumps(row)
            with self.assertRaisesRegex(ValueError, "consecutive"):
                watch.watch(START, 288)
        self.assertEqual(call.call_count, 4)
        self.assertEqual(current[0], START + 4*300 + 45)
        self.assertEqual(json.loads(out.getvalue()), row)

    def test_identity_required_for_carried_unlabeled_opening(self):
        raw = example()["flows"]
        raw[0][3] = None
        prefix = f"{IP}|198.51.100.10|443|tcp|2|34|1|state|2345|id-"
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/"baseline"
            for identity, at in [("000000cc", START+300), (ID, START+299), (ID, START+300)]:
                path.write_text(f"{prefix}{identity}|{START}|{at}\n")
                reader["anchored_details"](raw, path, START+300)
                self.assertEqual(raw[0][3], START if identity == ID and at == START+300 else None)


if __name__ == "__main__":
    unittest.main()
