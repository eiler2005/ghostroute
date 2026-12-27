"""Regression cases for the repository coverage denominator and release floor."""
import importlib.util
import tempfile
import unittest
from pathlib import Path

here = Path(__file__).parent
spec = importlib.util.spec_from_file_location("line_report", here / "coverage" / "report.py")
report = importlib.util.module_from_spec(spec)
spec.loader.exec_module(report)


class CodeCoverageTests(unittest.TestCase):
    def test_exact_floor_no_rounding(self):
        self.assertTrue(report.meets_threshold(4, 5))
        self.assertFalse(report.meets_threshold(79999, 100000))
        self.assertFalse(report.meets_threshold(0, 0))

    def test_runtime_and_harness_are_separate(self):
        app = report.CONSOLE
        for path in ["src/app/m/page.tsx", "src/lib/server/store.ts", "scripts/collect-once.mjs"]:
            self.assertEqual(report.source_kind(app / path), "Node / UI")
        self.assertEqual(report.source_kind(Path("modules/traffic-observatory/router/lan-flow-events.py")), "Python")
        for path in ["tests/example.test.mjs", "src/lib/example.d.ts", "scripts/seed-gui-test-db.mjs"]:
            self.assertIsNone(report.source_kind(app / path))

    def test_no_import_and_duplicate_execution(self):
        with tempfile.TemporaryDirectory() as work:
            lcov = Path(work) / "hits"
            lcov.write_text("SF:../../traffic-intelligence/lib/example.mjs\nDA:1,5\nDA:2,0\nDA:3,2\n")
            unit = report.load_lcov(lcov, report.CONSOLE)
            file = Path("modules/traffic-intelligence/lib/example.mjs")
            self.assertEqual(report.counts({1, 2, 3}, unit[file] | {1, 8}), (2, 3))
            self.assertEqual(report.counts({1, 2}, unit[Path("unused.js")]), (0, 2))
            lcov.write_text("")
            with self.assertRaises(ValueError):
                report.load_lcov(lcov, report.CONSOLE)


if __name__ == "__main__":
    unittest.main()
