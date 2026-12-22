import csv
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
from io import BytesIO, StringIO
import json
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "vps/update-network-catalog.py"
SPEC = importlib.util.spec_from_file_location("update_network_catalog", SCRIPT)
catalog = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(catalog)

NOW = datetime(2026, 1, 2, 3, 46, 5, tzinfo=timezone.utc)
STAMP = "2026-01-02T03:00:00Z"
BASE_IP = 0xc0000200
ORIGINS = [
    ("192.0.2.0", "192.0.2.4", "64500", " Google LLC "),
    ("192.0.2.5", "192.0.2.7", "64500", "Google LLC"),
    ("192.0.2.8", "192.0.2.15", "64501", "Apple Inc."),
    ("192.0.2.16", "192.0.2.23", "64502", "Meta Platforms, Inc."),
    ("192.0.2.24", "192.0.2.31", "64503", "Microsoft Corporation"),
    ("192.0.2.32", "192.0.2.39", "64504", "Cloudflare, Inc."),
    ("192.0.2.40", "192.0.2.47", "64505", "Amazon Technologies Inc."),
    ("192.0.2.48", "192.0.2.55", "64506", "Google LLC Example Subsidiary"),
]


def csv_bytes(rows):
    writer = StringIO()
    csv.writer(writer).writerows(rows)
    return writer.getvalue().encode()


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def prefixes(*nets, stamp=STAMP):
    return {"creationTime": stamp, "prefixes": [
        {"ipv4Prefix": net} for net in nets
    ] + [{"ipv6Prefix": "2001:db8::/32"}]}


def upstream(rows=ORIGINS, google=None, cloud=None, digest=None):
    source = csv_bytes(rows)
    checksum = digest if digest is not None else sha256(source)
    return {
        f"{catalog.BASE}/checksum/{catalog.SOURCE}.sha256": f"{checksum}  {catalog.SOURCE}\n".encode(),
        f"{catalog.BASE}/latest/{catalog.SOURCE}": source,
        f"{catalog.GOOGLE}goog.json": json.dumps(google or prefixes("192.0.2.0/29")).encode(),
        f"{catalog.GOOGLE}cloud.json": json.dumps(cloud or prefixes("192.0.2.4/30")).encode(),
    }


def build(inputs):
    def fetch(url, limit):
        data = inputs[url]
        if not 0 < len(data) <= limit:
            raise AssertionError("fixture exceeds requested maximum")
        return data

    with patch.object(catalog, "fetch", side_effect=fetch):
        return catalog.build(NOW)


class CatalogTests(unittest.TestCase):
    def test_build_merges_exact_owner_matches_and_excludes_ipv6_and_near_matches(self):
        inputs = upstream()
        result = build(inputs)
        self.assertEqual(result, {
            "version": 1,
            "generatedAt": "2026-01-02T03:46:05Z",
            "originChecksum": sha256(csv_bytes(ORIGINS)),
            "prefixTime": STAMP,
            "origins": [[BASE_IP + 8 * n, BASE_IP + 8 * n + 7, key]
                        for n, key in enumerate(("google", "apple", "meta", "microsoft", "cloudflare", "amazon"))],
            "google": [[BASE_IP, BASE_IP + 7]],
            "cloud": [[BASE_IP + 4, BASE_IP + 7]],
        })
        encoded = json.dumps(result)
        for excluded in ("Example Subsidiary", "64500", "2001:db8", "Meta Platforms"):
            self.assertNotIn(excluded, encoded)

    def test_rejects_bad_checksum_missing_owner_and_conflicting_ranges(self):
        for inputs, error in [
            (upstream(digest="0" * 64), "bad origin checksum"),
            (upstream(digest="malformed"), "bad origin checksum"),
            (upstream(rows=ORIGINS[:-2]), "incomplete origin set"),
            (upstream(rows=ORIGINS + [("192.0.2.4", "192.0.2.4", "64501", "Apple Inc.")]),
             "conflicting ownership"),
            (upstream(rows=ORIGINS + [("192.0.2.70", "192.0.2.71", "0", "Apple Inc.")]),
             "invalid selected origin"),
            (upstream(rows=ORIGINS + [("192.0.2.71", "192.0.2.70", "64501", "Apple Inc.")]),
             "invalid selected origin"),
            (upstream(rows=ORIGINS + [("192.0.2.70", "192.0.2.71", "64501")]),
             "invalid origin row"),
        ]:
            with self.subTest(error=error), self.assertRaisesRegex(ValueError, error):
                build(inputs)

    def test_prefixes_reject_stale_future_empty_and_inconsistent_sources(self):
        stale = (NOW - timedelta(days=8)).isoformat()
        future = (NOW + timedelta(days=2)).isoformat()
        for stamp in (stale, future):
            with self.subTest(stamp=stamp), self.assertRaisesRegex(ValueError, "prefix date"):
                build(upstream(google=prefixes("192.0.2.0/29", stamp=stamp),
                               cloud=prefixes("192.0.2.4/30", stamp=stamp)))
        with self.assertRaisesRegex(ValueError, "inconsistent prefix versions"):
            build(upstream(cloud=prefixes("192.0.2.4/30", stamp="2026-01-02T02:00:00Z")))
        with self.assertRaisesRegex(ValueError, "range count"):
            build(upstream(cloud=prefixes()))
        with self.assertRaises(ValueError):
            build(upstream(cloud=prefixes("192.0.2.7/30")))
        date_without_timezone = STAMP.removesuffix("Z")
        result = build(upstream(google=prefixes("192.0.2.0/29", stamp=date_without_timezone),
                                cloud=prefixes("192.0.2.4/30", stamp=date_without_timezone)))
        self.assertTrue(result["cloud"])

    def test_publication_is_repeatable_and_failed_refresh_retains_last_good_file(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            path = directory / "networks.json"
            original = build(upstream())
            catalog.publish(original, directory)
            expected = path.read_bytes()
            catalog.publish(build(upstream()), directory)
            self.assertEqual(path.read_bytes(), expected)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o644)
            with self.assertRaisesRegex(ValueError, "bad origin checksum"):
                catalog.publish(build(upstream(digest="0" * 64)), directory)
            self.assertEqual(path.read_bytes(), expected)
            changed = dict(original, generatedAt="2026-01-02T03:47:00Z")
            for operation in ("fsync", "replace"):
                with patch.object(catalog.os, operation, side_effect=OSError("interrupted")):
                    with self.assertRaisesRegex(OSError, "interrupted"):
                        catalog.publish(changed, directory)
                self.assertEqual(path.read_bytes(), expected)
                self.assertEqual(list(directory.iterdir()), [path])
            catalog.publish(changed, directory)
            self.assertEqual(json.loads(path.read_bytes()), changed)

    def test_fetch_bounds_response_and_rejects_downgrade(self):
        for url, payload, expected in [
            ("https://fixture.example.invalid/", b"data", None),
            ("http://fixture.example.invalid/", b"data", "unexpected transfer"),
            ("https://fixture.example.invalid/", b"", "source size"),
            ("https://fixture.example.invalid/", b"extra", "source size"),
        ]:
            with self.subTest(url=url, payload=payload):
                response = BytesIO(payload)
                response.url = url
                with patch.object(catalog.urllib.request, "urlopen", return_value=response):
                    if expected:
                        with self.assertRaisesRegex(ValueError, expected):
                            catalog.fetch("https://fixture.example.invalid/", 4)
                    else:
                        self.assertEqual(catalog.fetch("https://fixture.example.invalid/", 4), b"data")


if __name__ == "__main__":
    unittest.main()
