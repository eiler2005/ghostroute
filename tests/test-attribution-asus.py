#!/usr/bin/env python3
"""Synthetic, offline ASUS Bandwidth Monitor samples."""
import json
from pathlib import Path
import runpy
import subprocess
import sys
import unittest

TOOL = (Path(__file__).resolve().parents[1] /
        "modules/traffic-observatory/tools/attribution/asus_realtime.py")
summarize = runpy.run_path(str(TOOL))["summarize"]


def client(alias="device-a", owner="lease-a", tx=5, rx=10, apps=None, reference=None):
    row = {"client": alias, "owner": owner,
           "apps": apps if apps is not None else [["YouTube", tx, rx, 13, 15]]}
    if reference is not None:
        row["reference"] = reference
    return row


def sample(at, *clients, epoch="boot-a", complete=True):
    return {"at": at, "epoch": epoch, "complete": complete, "clients": list(clients)}


class Monitor(unittest.TestCase):
    def test_multiple_clients_can_share_ids_without_lending_bytes(self):
        a = sample(100, client(), client("device-b", "lease-b", 80, 90))
        b = sample(400, client("device-b", "lease-b", 90, 91, reference=[100, 8, 3]),
                   client(tx="8", rx="19", reference=[100, 5, 7]))
        result = summarize([a, b])
        self.assertEqual(result["status"], "observed")
        self.assertEqual((result["tx_bytes"], result["rx_bytes"]), (13, 10))
        self.assertEqual(result["total_bytes"], 23)
        self.assertEqual(result["by_kind_bytes"]["service"], 23)
        # Per-client directional errors must survive cancellation in the aggregate.
        self.assertEqual(result["comparison"], dict(client_intervals=2, asus_bytes=23,
                                                   reference_bytes=23, absolute_error_bytes=8))
        for token in ("device-a", "device-b", "lease-a", "YouTube"):
            self.assertNotIn(token, json.dumps(result))

    def test_only_reviewed_services_receive_service_credit(self):
        labels = ["STUN", "General", "QUIC", "TURN", "Unreviewed", "YouTube Kids"]
        def rows(n):
            return [[name, str(n), "0", "7", str(i)] for i, name in enumerate(labels)]
        result = summarize([sample(100, client(apps=rows(4))),
                            sample(102, client(apps=rows(9)[::-1]))], 2)
        self.assertEqual(result["by_kind_bytes"],
                         dict(service=5, stun=5, generic=10, protocol=5, other=5))
        self.assertEqual(result["total_bytes"], 30)

    def test_reset_or_relabel_cannot_increment_either_direction(self):
        for bad in ([["YouTube", 4, 99, 13, 15]], [["Zoom", 10, 99, 13, 15]],
                    [["YouTube", 10, 99, 13, 16]], []):
            b = sample(400, client(apps=bad, reference=[100, 5, 20]))
            result = summarize([sample(100, client()), b])
            self.assertEqual(result["status"], "unavailable")
            self.assertIsNone(result["total_bytes"])
            self.assertEqual(result["comparison"]["client_intervals"], 0)

    def test_missing_apps_leave_stable_rows_partial_and_unpaired(self):
        a = sample(100, client(apps=[["YouTube", 5, 10, 13, 15], ["STUN", 5, 10, 7, 11]]))
        b = sample(400, client(rx=20, reference=[100, 0, 10]))
        result = summarize([a, b])
        self.assertEqual(result["status"], "partial")
        self.assertEqual(result["total_bytes"], 10)
        self.assertEqual(result["comparison"]["client_intervals"], 0)

    def test_gaps_ownership_changes_and_interrupted_snapshots_never_bridge(self):
        for b in (sample(400, client(owner="lease-b")), sample(400, client("device-b")),
                  sample(400, client(), epoch="boot-b"), sample(400, complete=False),
                  sample(401, client()), sample(400)):
            result = summarize([sample(100, client()), b, sample(700, client(rx=800))])
            self.assertIsNone(result["total_bytes"])
        result = summarize([sample(100, client()), sample(700, client()), sample(1000, client())])
        self.assertEqual(result["status"], "partial")
        self.assertEqual(result["total_bytes"], 0)
        self.assertEqual(result["observed_intervals"], 1)

    def test_misaligned_reference_counts_no_pair(self):
        b = sample(400, client(tx=15, reference=[99, 20, 10]))
        result = summarize([sample(100, client()), b])
        self.assertEqual(result["total_bytes"], 10)
        self.assertEqual(result["comparison"]["client_intervals"], 0)

    def test_invalid_export_is_rejected(self):
        for b in (sample(100, client()), sample(1, client()), sample(400, client(), client()),
                  sample(400, client(tx=True)), sample(400, client(rx=-1)),
                  sample(400, client(tx=3.0)), sample(400, client(tx=2**64)),
                  sample(400, client(apps=[["label", 5, 20]])),
                  sample(400, client(apps=[["A", 1, 2, 1, 2], ["B", 3, 4, 1, 2]])),
                  sample(400, client(owner=""))):
            with self.assertRaises(ValueError):
                summarize([sample(100, client()), b])

    def test_cli_valid_and_invalid_streams(self):
        good = "\n".join(map(json.dumps, [sample(100, client()), sample(102, client(rx=11))]))
        for text, expected in ((good, 0), (good + '\n{"x":"private"}', 2),
                               ('{"private": 1, "private": 2}', 2), ('a' * 1100000, 2)):
            result = subprocess.run([sys.executable, "-B", str(TOOL), "--interval", "2"],
                                    text=True, input=text, capture_output=True)
            self.assertEqual(result.returncode, expected)
            self.assertNotIn("private", result.stderr)
            if expected == 0:
                self.assertEqual(json.loads(result.stdout)["total_bytes"], 1)
            else:
                self.assertFalse(result.stdout)


if __name__ == "__main__":
    unittest.main()
