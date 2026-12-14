"""Fixture-only coverage of the Console reports' optional accounting origin."""

import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest


BIN = Path(__file__).resolve().parents[1] / "bin"
CUTOFF = "2026-05-17T10:00:00Z"
BEFORE = "2026-05-17T09:55:00Z"
BASE = "2026-05-17T13:00:03+0300"
FIRST = "2026-05-17T10:05:00Z"
LAST = "2026-05-17T10:10:00Z"
COUNTERS = {
    "interface-counters.tsv": "wan0|{}|0",
    "lan-device-counters.tsv": "192.0.2.1|fixture|{}|0|0|0|0|0|?|fixture",
    "mobile-reality-counters.tsv": "192.0.2.2|fixture|{}|0",
}


class TrafficOriginTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.origin = root / "origin"
        self.origin.mkdir(mode=0o750)
        self.state = root / "state"
        self.state.mkdir()
        (self.origin / "cutoff.txt").write_text(CUTOFF + "\n")
        for name, fmt in COUNTERS.items():
            (self.origin / name).write_text(BASE + "|" + fmt.format(500) + "\n")
            (self.origin / name).chmod(0o640)
            (self.state / name).write_text("".join(
                ts + "|" + fmt.format(count) + "\n" for ts, count in
                [(BEFORE, 100), (CUTOFF, 300), (BASE, 400), (FIRST, 520), (LAST, 530)]
            ))
        empty = root / "empty"
        empty.touch()
        self.env = {
            "PATH": os.environ["PATH"], "HOME": str(root), "ROUTER_HEALTH_INIT_DONE": "1",
            "GHOSTROUTE_TRAFFIC_STATE_DIR": str(self.state),
            "GHOSTROUTE_TRAFFIC_ORIGIN_DIR": str(self.origin),
            "GHOSTROUTE_TRAFFIC_WINDOW_TZ": "UTC", "GHOSTROUTE_TRAFFIC_WINDOW_NOW": LAST,
            "TRAFFIC_SUMMARY_NOW": LAST, "TRAFFIC_EVIDENCE_NOW": LAST,
            "TRAFFIC_INTERFACE_COUNTERS_FILE": str(self.state / "interface-counters.tsv"),
            "TRAFFIC_LAN_COUNTERS_FILE": str(self.state / "lan-device-counters.tsv"),
            "TRAFFIC_MOBILE_COUNTERS_FILE": str(self.state / "mobile-reality-counters.tsv"),
            "TRAFFIC_CURRENT_COUNTERS_FILE": str(empty), "TRAFFIC_LAN_CURRENT_FILE": str(empty),
            "TRAFFIC_MOBILE_CURRENT_FILE": str(empty), "DEVICE_METADATA_FILE": str(empty),
        }

    def report(self, command, *args, invalid=False):
        result = subprocess.run([BIN / command, "--json", *args], env=self.env,
                                capture_output=True, text=True, timeout=15)
        if invalid:
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, "")
            self.assertIn("traffic origin", result.stderr)
            self.assertNotIn(str(self.origin), result.stderr)
            self.assertNotIn("private-input", result.stderr)
            return
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_empty_mobile_origin_has_no_lifetime_bytes(self):
        name = "mobile-reality-counters.tsv"
        (self.origin / name).write_bytes(b"")
        (self.state / name).write_text(FIRST + "|" + COUNTERS[name].format(520) + "\n")
        self.assertEqual(self.report("traffic-summary")["totals"]["home_reality_ingress_bytes"], 0)
        self.assertEqual(self.report("traffic-evidence")["home_reality_samples"], [])

    def test_internet_and_local_do_not_add_client_or_radio_counters(self):
        iface = 'interface-counters.tsv'
        (self.state / iface).write_text(
            FIRST + '|wan0|520|7\n' + LAST + '|wan0|530|10\n' +
            FIRST + '|br0|100|100\n' + LAST + '|br0|900000|800000\n')
        name = 'lan-device-counters.tsv'
        fmt = COUNTERS[name]
        (self.origin / name).write_text(BASE + '|' + fmt.format(500) + '|4000000000\n')
        (self.state / name).write_text(
            FIRST + '|' + fmt.format(520) + '|4000004000\n' +
            LAST + '|' + fmt.format(530) + '|4000006000\n')
        payload = self.report("traffic-summary")
        wan, local = [payload["network_boundary"][key] for key in ("internet", "local")]
        self.assertEqual((wan["rx_bytes"], wan["tx_bytes"], wan["total_bytes"]), (30, 10, 40))
        self.assertEqual(local["total_bytes"], 6000)
        self.assertEqual(payload["totals"]["client_observed_bytes"], 60)
        self.assertEqual(payload["totals"]["wan_bytes"], 40)
        self.assertEqual(sum(r["total_bytes"] for r in self.report("traffic-evidence")["lan_device_route_deltas"]), 30)
        (self.origin / name).write_text(BASE + '|' + fmt.format(500) + '|-1\n')
        self.report("traffic-summary", invalid=True)

    def test_legacy_sample_and_only_one_new_local_counter_are_unavailable(self):
        name = 'lan-device-counters.tsv'
        (self.state / name).write_text(LAST + '|' + COUNTERS[name].format(530) + '|9999999\n')
        local = self.report("traffic-summary")["network_boundary"]["local"]
        self.assertEqual(local["status"], "unavailable")
        self.assertIsNone(local["total_bytes"])

    def test_only_deltas_after_the_baseline(self):
        summary = self.report("traffic-summary")
        self.assertEqual(summary["window"]["from"], "2026-05-17T10:00:00+00:00")
        for key in ["wan_bytes", "lan_wifi_bytes", "home_reality_ingress_bytes"]:
            self.assertEqual(summary["totals"][key], 30)
        evidence = self.report("traffic-evidence")
        for key in ["home_reality_samples", "lan_device_route_deltas"]:
            rows = evidence[key]
            self.assertEqual([row["total_bytes"] for row in rows], [20, 10])
            self.assertEqual(rows[0]["interval_start_utc"], "2026-05-17T10:00:03.000Z")
            self.assertEqual(rows[0]["raw_refs"][0]["line"], 4)
        del self.env["GHOSTROUTE_TRAFFIC_ORIGIN_DIR"]
        self.assertEqual(self.report("traffic-summary")["totals"]["wan_bytes"], 430)
        self.assertEqual(len(self.report("traffic-evidence")["home_reality_samples"]), 4)

    def test_intervals_and_events_at_the_boundary(self):
        for name, body in [
            ("dns-query-facts.tsv", "192.0.2.1|example.invalid|A|192.0.2.2|reply|dnsmasq|ok"),
            ("sing-box-route-evidence.tsv", "1|Direct|direct|example.invalid|example.invalid|443|log"),
            ("lan-flow-facts.tsv", "192.0.2.1|192.0.2.2|443|tcp|Direct|10|20|30|1|conntrack|delta|ip|ok"),
        ]:
            stamps = [BEFORE, CUTOFF, LAST]
            if name == "lan-flow-facts.tsv":
                stamps = [BEFORE, FIRST, FIRST, LAST]
            (self.state / name).write_text("".join(ts + "|" + body + "\n" for ts in stamps))
        (self.state / "isolated-channel-deltas.jsonl").write_text("".join(
            json.dumps(dict(channel="anyT", client_key="anyT-01", start=start, ts=end,
                            sample_id=str(idx) * 64, bytes_up=1, bytes_down=2)) + "\n"
            for idx, (start, end) in enumerate([(BEFORE, FIRST), (CUTOFF, LAST)])
        ))
        report = self.report("traffic-evidence")
        for key in ["dns_queries", "sing_box_route_evidence", "flow_samples"]:
            self.assertEqual([x["ts"] for x in report[key]], ["2026-05-17T10:10:00.000Z"])
        self.assertEqual(len(report["route_evidence"]), 2)
        self.assertEqual([x["start"] for x in report["isolated_channel_samples"]], [CUTOFF])
        facts = self.report("traffic-facts")
        self.assertEqual(facts["window"]["start_ts_utc"], "2026-05-17T10:00:00.000Z")
        old = self.report("traffic-evidence", "yesterday")
        self.assertEqual(old["window"]["start_ts_utc"], old["window"]["end_ts_utc"])
        self.assertFalse(old["lan_device_route_deltas"])

    def test_later_period_and_no_initial_clients(self):
        for name in ["lan-device-counters.tsv", "mobile-reality-counters.tsv"]:
            (self.origin / name).write_text("")
        self.assertEqual(self.report("traffic-summary")["totals"]["lan_wifi_bytes"], 130)
        self.env["TRAFFIC_SUMMARY_NOW"] = "2026-05-17T11:04:00Z"
        summary = self.report("traffic-summary", "recent", "--hours", "1")
        self.assertEqual(summary["totals"]["wan_bytes"], 10)
        self.assertEqual(summary["window"]["from"], "2026-05-17T10:04:00Z")

    def test_only_current_readings_and_resets(self):
        current = ["TRAFFIC_CURRENT_COUNTERS_FILE", "TRAFFIC_LAN_CURRENT_FILE", "TRAFFIC_MOBILE_CURRENT_FILE"]
        for name, env_key in zip(COUNTERS, current):
            (self.state / name).write_text("")
            path = self.state / ("current-" + name)
            path.write_text(COUNTERS[name].format(560) + "\n")
            self.env[env_key] = str(path)
        summary = self.report("traffic-summary")
        self.assertEqual(summary["totals"]["wan_bytes"], 60)
        self.assertEqual(summary["totals"]["client_observed_bytes"], 120)
        evidence = self.report("traffic-evidence")
        self.assertEqual(evidence["lan_device_route_deltas"][0]["total_bytes"], 60)
        self.assertEqual(evidence["home_reality_samples"][0]["total_bytes"], 60)
        for name, env_key in zip(COUNTERS, current):
            self.assertEqual((self.state / name).read_text(), "")
            Path(self.env[env_key]).write_text(COUNTERS[name].format(50) + "\n")
        summary = self.report("traffic-summary")
        self.assertEqual(summary["totals"]["client_observed_bytes"], 0)
        self.assertIn("counter_reset_gap", [x["code"] for x in summary["warnings"]])
        self.assertFalse(self.report("traffic-evidence")["home_reality_samples"])

    def test_invalid_origin_fails_closed(self):
        cutoff = self.origin / "cutoff.txt"
        for value in ["private-input", "2026-02-30T00:00:00Z", BASE, CUTOFF + "\n" + CUTOFF]:
            cutoff.write_text(value)
            self.report("traffic-evidence", invalid=True)
        cutoff.write_text(CUTOFF)
        interface = self.origin / "interface-counters.tsv"
        duplicate = (CUTOFF + "|wan0|1|1\n") * 2
        for value in ["", BEFORE + "|wan0|1|1", "2026-06-31T10:00:00Z|wan0|1|1",
                      duplicate, CUTOFF + "|wan0|private-input|1"]:
            interface.write_text(value)
            self.report("traffic-summary", invalid=True)
        interface.unlink()
        self.report("traffic-facts", invalid=True)
        interface.symlink_to(self.state / "interface-counters.tsv")
        self.report("traffic-summary", invalid=True)
        self.env["GHOSTROUTE_TRAFFIC_ORIGIN_DIR"] = ""
        self.report("traffic-evidence", invalid=True)

    def test_untrusted_files_and_directory(self):
        alias = self.origin.parent / "alias"
        alias.symlink_to(self.origin, target_is_directory=True)
        self.env["GHOSTROUTE_TRAFFIC_ORIGIN_DIR"] = str(alias)
        self.report("traffic-summary", invalid=True)
        self.env["GHOSTROUTE_TRAFFIC_ORIGIN_DIR"] = str(self.origin)
        self.origin.chmod(0o770)
        self.report("traffic-evidence", invalid=True)
        self.origin.chmod(0o750)
        (self.origin / "lan-device-counters.tsv").chmod(0o660)
        self.report("traffic-evidence", invalid=True)


if __name__ == "__main__":
    unittest.main()
