#!/usr/bin/env python3
"""Check traffic classes on DNS-linked flow samples in the v3 exporter."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


EDGE = "r4---sn-a1dns9z.googlevideo.com"
MAX_LABEL = "r123---sn-a1dns9z" + "b" * 46  # 63 ASCII characters
CASES = [
    (EDGE, "client"),
    ("RR123---SN-X9DNSY.GOOGLEVIDEO.COM", "client"),
    ("r1---sn-a1-bdns8.googlevideo.com", "client"),
    (MAX_LABEL + ".googlevideo.com", "client"),
    (MAX_LABEL + "b.googlevideo.com", "service_background"),
    ("r1234---sn-adnsb.googlevideo.com", "service_background"),
    ("r1---sn-a1dns2dns3.googlevideo.com", "service_background"),
    ("r1---sn-dnsabc.googlevideo.com", "service_background"),
    ("r1---sn-abcdns.googlevideo.com", "service_background"),
    ("r1---sn-ab-dns-x.googlevideo.com", "service_background"),
    ("r1---sn--a1dns9.googlevideo.com", "service_background"),
    ("r1---sn-a1dns9-.googlevideo.com", "service_background"),
    ("r1---sn-a1dns9telemetry.googlevideo.com", "service_background"),
    ("r1---sn-adnsharepoint.googlevideo.com", "personal_cloud"),
    ("r1---sn-gvtdnsx.googlevideo.com", "service_background"),
    ("dns.googlevideo.com", "service_background"),
    (EDGE + ".extra.invalid", "service_background"),
    ("r4---sn-a1dns9z.example.invalid", "service_background"),
    ("plain.example.invalid", "client"),
]


def render(names):
    samples, queries = [], []
    for i, name in enumerate(names):
        remote = f"198.51.100.{i + 1}"
        samples.append(dict(sample_id=str(i), client_ip="192.0.2.1", remote_ip=remote,
                            ts="2026-01-01T10:00:00Z", out_bytes=3, in_bytes=7, total_bytes=10))
        queries.append(dict(id=str(i), client_ip="192.0.2.1", answer_ip=remote, domain=name,
                            ts="2026-01-01T09:59:50Z"))
    payload = dict(schema_version=1, generated_at="2026-01-01T10:01:00Z",
                   flow_samples=samples, dns_queries=queries)
    report = Path(__file__).resolve().parents[1] / "bin" / "traffic-facts"
    with tempfile.TemporaryDirectory() as tmp:
        evidence = Path(tmp) / "evidence.json"
        evidence.write_text(json.dumps(payload))
        result = subprocess.run(
            [report, "--json", "--with-evidence"],
            env={"PATH": os.environ["PATH"], "GHOSTROUTE_TRAFFIC_FACTS_EVIDENCE_FILE": str(evidence)},
            text=True, capture_output=True, check=True, timeout=10,
        )
    return payload, json.loads(result.stdout)


class TrafficClassTests(unittest.TestCase):
    def test_dns_inside_edge_id_preserves_name_and_volume(self):
        payload, output = render([name for name, _ in CASES])
        self.assertEqual(output["schema_version"], 3)
        self.assertEqual(output["traffic_evidence"], payload)
        rows = output["traffic_facts"]
        self.assertEqual(len(rows), len(CASES))
        for i, (name, expected) in enumerate(CASES):
            with self.subTest(name=name):
                row = rows[i]
                self.assertEqual(row["sample_id"], str(i))
                self.assertEqual(row["destination"], name)
                self.assertEqual(row["dns_qname"], name)
                self.assertEqual((row["bytes_up"], row["bytes_down"], row["bytes"]), (3, 7, 10))
                self.assertEqual(row["traffic_class"], expected)
                self.assertNotIn("app_family", row)


if __name__ == "__main__":
    unittest.main()
