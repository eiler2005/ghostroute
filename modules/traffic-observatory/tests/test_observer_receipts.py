#!/usr/bin/env python3
"""Exercise the actual ash/awk receipt path with isolated, synthetic files."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

MODULE = Path(__file__).resolve().parents[1]
SCRIPT = (MODULE / "router/lan-flow-facts-snapshot").read_text()
FUNCTION = SCRIPT[SCRIPT.index("private_status_dir()"):SCRIPT.index("\nstatus()")]
LAST = 1800000060


class ObserverStatus(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.status = self.root / "lan-flow-facts.status"
        self.guard = self.root / "lan-dns-guard.status.json"
        self.skip = self.root / f"guarded-dns-shell.{LAST // 300 % 9}"

    def result(self, offset=0):
        proc = subprocess.run(["sh", "-c", FUNCTION + "\nobserver_summary\n:"],
                              env={**os.environ, "LC_ALL": "C", "STATE_DIR": str(self.root),
                                   "STATUS_FILE": str(self.status), "start_epoch": str(LAST + 300 + offset)},
                              text=True, capture_output=True, check=True, timeout=5)
        self.assertEqual(proc.stderr, "")
        return proc.stdout

    def test_completed_slots_only_and_no_untrusted_fields(self):
        self.assertEqual(self.result(), "")
        for epoch in (LAST - 300, LAST + 300):
            self.guard.write_text(f'{{"epoch":{epoch},"outcome":"complete"}}\n')
            self.assertEqual(self.result(), "")
        self.guard.write_text(f'{{"epoch":{LAST},"outcome":"complete","rows":0}}\n')
        self.assertEqual(self.result(8), f"|observer={LAST}:complete")
        self.guard.write_text(f'{{"epoch":{LAST},"outcome":"skipped","reason":"private_marker"}}\n')
        self.assertEqual(self.result(), "")
        self.guard.write_text(f'{{"epoch":{LAST},"outcome":"committing","reason":""}}\n')
        self.assertEqual(self.result(), "")

    def test_keep_only_nine_and_deduplicate(self):
        old = ",".join(f"{LAST - n * 300}:complete" for n in range(9, 0, -1))
        self.status.write_text("stamp|ok|observer=" + old + "\n")
        self.skip.write_text(f"{LAST}:memory\n")
        expected = "|observer=" + old.split(",", 1)[1] + f",{LAST}:memory"
        self.assertEqual(self.result(), expected)
        self.status.write_text("stamp|ok" + expected + "\n")
        self.assertEqual(self.result(), expected)
        self.assertEqual(self.result(2700), "")

    def test_only_eight_prior_complete_polls_in_existing_status(self):
        old = [f"2026-03-16T08:{i:02}:04+0000/{i}" for i in range(1, 41, 5)]
        valid = ("2026-03-16T08:41:04+0000|ok|reason=sampled|rows=32|facts=15|duration_ms=3000|acct=1|"
                 "input_capped=0|dropped_groups=0|dropped_bytes=0|source=conntrack")
        self.status.write_text(valid + "|complete_polls=" + ",".join(old) + "\n")
        self.assertEqual(self.result(), "|complete_polls=" + ",".join(old[1:] + [valid.split("|")[0]+"/15"]))
        for line in (valid.replace("groups=0", "groups=1"), valid.replace("capped=0", "capped=1"),
                     valid.replace("sampled", "other"), valid.replace("facts=15", "facts=0"),
                     valid.replace("facts=15", "facts=2401"), valid.replace("08:41", "label")):
            self.status.write_text(line + "|complete_polls=private_marker/1\n")
            self.assertEqual(self.result(), "")

    def test_guard_v2_reader_and_shell_failure(self):
        slot = self.root / "name-v2" / str(LAST)
        slot.mkdir(parents=True)
        (slot / "shell").write_text("load|123|0|0|0\n")
        self.assertEqual(self.result(), f"|observer={LAST}:load")
        (slot / "shell").write_text("launch|123|0|0|0\n")
        self.assertEqual(self.result(), "")
        for reason in ("no_eligible_leases", "observer_error", "packet_limit", "start_memory"):
            (slot / "reader.json").write_text(json.dumps(
                {"epoch": LAST, "outcome": "skipped", "reason": reason, "ignored": "private_marker"},
                separators=(",", ":")) + "\n")
            self.assertEqual(self.result(), f"|observer={LAST}:{reason}")

    def test_refuse_nonregular_shared_or_oversized_receipts(self):
        source = self.root / "other"
        source.write_text(f"{LAST}:load\n")
        self.skip.symlink_to(source)
        self.assertEqual(self.result(), "")
        self.skip.unlink()
        os.link(source, self.skip)
        self.assertEqual(self.result(), "")
        self.skip.unlink()
        self.skip.write_text(f"{LAST}:memory\n" + "x" * 4096)
        self.assertEqual(self.result(), "")

    @unittest.skipUnless(shutil.which("ruby") and shutil.which("bash"), "Ruby operator reader")
    def test_optional_report_field(self):
        env = {**os.environ, "GHOSTROUTE_TRAFFIC_STATE_DIR": str(self.root),
               "GHOSTROUTE_TRAFFIC_REQUIRE_REMOTE": "0", "GHOSTROUTE_TRAFFIC_EVIDENCE_REFRESH_REMOTE": "0",
               "GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_LAN": "0",
               "GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE": "0"}
        for suffix, expected in [
            ("", []), (f"|observer={LAST}:start_memory", [{"epoch": LAST, "reason": "start_memory"}]),
            (f"|observer={LAST}:private/marker", []), ("|observer=10:load", []),
            (f"|observer={LAST}:complete|" + "x" * 4096, []),
        ]:
            self.status.write_text("stamp|ok" + suffix + "\n")
            proc = subprocess.run([MODULE / "bin/traffic-evidence", "--json", "today"], env=env,
                                  capture_output=True, check=True, timeout=15)
            raw = json.loads(proc.stdout)
            self.assertEqual(raw["observer_intervals"], expected)
            self.assertFalse(raw["flow_samples"])

    def test_only_complete_sampler_receipts_reach_media_diagnostics(self):
        env = {**os.environ, "GHOSTROUTE_TRAFFIC_STATE_DIR": str(self.root),
               "GHOSTROUTE_TRAFFIC_REQUIRE_REMOTE": "0", "GHOSTROUTE_TRAFFIC_EVIDENCE_REFRESH_REMOTE": "0",
               "GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_LAN": "0",
               "GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE": "0"}
        valid = ("2026-03-16T08:01:04+0000|ok|reason=sampled|rows=32|facts=15|duration_ms=3000|acct=1|"
                 "input_capped=0|dropped_groups=0|dropped_bytes=0|source=conntrack")
        for line in (valid, valid.replace("sampled", "failed"), valid.replace("ok", "partial"),
                     valid.replace("facts=15", "facts=0"), valid.replace("facts=15", "facts=2401"),
                     valid.replace("capped=0", "capped=1"), valid.replace("groups=0", "groups=1"),
                     valid.replace("bytes=0", "bytes=7"), valid + "|facts=2", valid + "\n" + valid):
            self.status.write_text(line + "\n")
            proc = subprocess.run([MODULE / "bin/traffic-evidence", "--json", "today"], env=env,
                                  capture_output=True, check=True, timeout=15)
            raw = json.loads(proc.stdout)
            expected = [{"ts": "2026-03-16T08:01:04.000Z", "facts": 15}] if line == valid else []
            self.assertEqual(raw.get("flow_poll_counts", []), expected)
        old = "2026-03-16T10:56:04+0300/11"
        self.status.write_text(valid + "|complete_polls=" + old + f"|observer={LAST}:complete\n")
        raw = json.loads(subprocess.check_output([MODULE / "bin/traffic-evidence", "--json", "today"],
                                                  env=env, timeout=15))
        self.assertEqual(raw["flow_poll_counts"], [{"ts":"2026-03-16T07:56:04.000Z", "facts":11},
                                                   {"ts":"2026-03-16T08:01:04.000Z", "facts":15}])
        self.assertEqual(raw["observer_intervals"], [{"epoch":LAST, "reason":"complete"}])


if __name__ == "__main__":
    unittest.main()
