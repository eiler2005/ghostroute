#!/usr/bin/env python3
"""Offline parity against the operator's reviewed pilot catalog."""
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
MODULE = ROOT / "modules/traffic-observatory"
GENERATOR = MODULE / "tools/attribution/ram_catalog.mjs"
SPEC = importlib.util.spec_from_file_location("ram_catalog", MODULE / "router/lan-ram-catalog.py")
catalog = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(catalog)


class CatalogTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.raw = subprocess.check_output(["node", GENERATOR], cwd=ROOT)
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "rules.json"
            path.write_bytes(cls.raw)
            cls.catalog = catalog.Catalog(path)

    def test_all_rules_and_children_match_javascript(self):
        # Obtain the inventory independently of the generator, including all
        # exact-only additions. Exercise both shadowing and background vetoes.
        result = subprocess.check_output(["node", "--input-type=module"], cwd=ROOT, input=b"""
            import { appFamilyRules } from "./modules/traffic-intelligence/lib/app-family.mjs";
            import { pilotExactNames, pilotFamily } from "./modules/traffic-intelligence/lib/pilot-catalog.mjs";
            const hosts = new Set([...appFamilyRules().flatMap(r => r.patterns), ...pilotExactNames()]);
            const cases = [];
            for (const host of hosts) {
              for (const prefix of ["", "a.", "b.a.", "ads.", "sub-adv.", "adservice.",
                    "firebase.", "telemetry.", "connectivitycheck.", "cloudfront.", "youtube.",
                    "icloud.", "otel.", "api.", "dgw.c10r.", "push.apple."]) {
                const name = prefix + host;
                cases.push([name, pilotFamily(name) || ""]);
              }
            }
            console.log(JSON.stringify({size: hosts.size, cases}));
        """)
        baseline = json.loads(result)
        self.assertEqual(len(self.catalog.rules), baseline["size"])
        self.assertGreater(baseline["size"], 300)
        self.assertLess(len(self.raw), 16384)
        for name, family in baseline["cases"]:
            self.assertEqual(self.catalog.family(name), family, name)
            self.assertEqual(self.catalog.family(name.upper() + "."), family, name)

    def test_boundaries(self):
        for name, family in [
            ("rr1.googlevideo.com", "YouTube"), ("MEET.GOOGLE.COM.", "Google Meet"),
            ("teams.microsoft.com", "Microsoft Teams"), ("www.xbox.com", "Xbox"),
            ("maps.googleapis.com", "Travel / maps"), ("my.konami.net.edgekey.net", "Games"),
            ("a" * 63 + ".youtube.com", "YouTube"),
            (".".join(["a" * 63] * 3 + ["b" * 49, "youtube.com"]), "YouTube"),
        ]:
            self.assertEqual(self.catalog.family(name), family, name)
        for name in [
            None, 1, [], {}, "", "youtube.com.invalid", "notyoutube.com", "youtube.invalid",
            "youtube.com:443", "user@youtube.com", "https://youtube.com/", "youtube.com\n",
            "youtube.com..", " youtube.com", ".youtube.com", "x-.youtube.com", "a..youtube.com",
            "x_y.youtube.com", "K.youtube.com", "x\x00.youtube.com", "198.51.100.10", "::1",
            "a" * 64 + ".youtube.com", ".".join(["a" * 63] * 3 + ["b" * 50, "youtube.com"]),
            "client.xbox.com", "sub.www.xbox.com", "youtube.maps.googleapis.com",
            "youtube.my.konami.net.edgekey.net", "ads.youtube.com", "x.analytics.signal.org",
            "r1.mail.ru", "x.ms.vk.ru", "pi.reddit.com", "x.xray.mail.ru", "push.apple.com",
            "youtube.clients3.google.com", "cloudfront.net", "example.invalid",
        ]:
            self.assertEqual(self.catalog.family(name), "", name)

    def test_invalid_files_fail_closed(self):
        header = {"version": 1, "families": ["", "Example"], "rules": [["example.invalid", 1, 1]]}
        row = header["rules"][0]
        bad = [{}, {**header, "version": True}, {**header, "families": ["", "bad\nname"]},
               {**header, "rules": [row, row]}, {**header, "rules": [row] * 1025}]
        for invalid in [[], "x", ["*.invalid", 1, 1], ["example.invalid", -1, 1],
                        ["example.invalid", 2, 1], ["example.invalid", True, 1]]:
            bad.append({**header, "rules": [invalid]})
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "rules.json"
            for raw in [b"", b"{", b" " * 65536 + self.raw] + [json.dumps(d).encode() for d in bad]:
                path.write_bytes(raw)
                with self.assertRaises(ValueError):
                    catalog.Catalog(path)


if __name__ == "__main__":
    unittest.main()
