#!/usr/bin/env python3
"""Use a serialized synthetic SQLite database and mocked, read-only OS calls."""
import importlib.util
import io
import json
import os
import sqlite3
import stat
import unittest
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

path = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/router/lan-asus-hourly.py"
spec = importlib.util.spec_from_file_location("hourly", path)
hourly = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hourly)
HOUR = 3600
LAST = 500000 * HOUR
NOW = LAST + 4 * HOUR


def image(rows=(), view=False):
    with closing(sqlite3.connect(":memory:")) as db:
        if view:
            db.execute("CREATE VIEW traffic AS SELECT 1 AS timestamp")
        else:
            db.execute("CREATE TABLE traffic(mac,app_name,cat_name,timestamp,tx,rx)")
            db.executemany("INSERT INTO traffic VALUES('private-client',?,'private-category',?,?,?)", rows)
        db.commit()
        return db.serialize()


class HourlyTests(unittest.TestCase):
    def setUp(self):
        self.payload = image()
        self.memory = "MemAvailable: 131072 kB\n"
        self.load = (6, 6, 8)
        self.sidecar = None
        self.change = {}
        self.initial = {}
        self.checks = 0
        for obj, attr, fn in [
                (hourly.os, "getloadavg", lambda: self.load),
                (hourly.os, "open", self.open_db),
                (hourly.os, "read", self.read_db),
                (hourly.os, "close", lambda fd: self.assertEqual(fd, 100)),
                (hourly.os, "fstat", lambda fd: self.metadata(self.initial)),
                (hourly.os, "lstat", self.metadata_at_path),
                (hourly.time, "time", lambda: NOW)]:
            guard = patch.object(obj, attr, side_effect=fn)
            guard.start()
            self.addCleanup(guard.stop)
        info = patch("builtins.open", side_effect=self.open_info)
        info.start()
        self.addCleanup(info.stop)

    def open_info(self, path, mode="r"):
        self.assertEqual((path, mode), ("/proc/meminfo", "r"))
        return io.StringIO(self.memory)

    def open_db(self, path, flags):
        self.assertEqual(path, hourly.DB)
        self.assertEqual(flags, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        self.checks = 0
        return 100

    def read_db(self, fd, length):
        self.assertEqual(fd, 100)
        self.assertLessEqual(length, hourly.MAX_BYTES)
        return self.payload

    def metadata(self, changes):
        data = dict(st_ino=10, st_dev=11, st_size=len(self.payload), st_mode=stat.S_IFREG, st_mtime_ns=123)
        data.update(changes)
        return SimpleNamespace(**data)

    def metadata_at_path(self, path):
        if path == hourly.DB:
            self.checks += 1
            return self.metadata({} if self.checks == 1 else self.change)
        if self.sidecar and path == hourly.DB + self.sidecar:
            return self.metadata({})
        raise FileNotFoundError

    def test_windows_include_last_registered_hour_and_exclude_outside_rows(self):
        self.payload = image([
            (" StUn ", LAST + 60, 2**35, 1),
            ("SSL/TLS", LAST, 20, 1),
            ("private-application", LAST - 23 * HOUR, 10, 2),
            ("general", LAST - 23 * HOUR - 1, 100, 1),
            ("QUIC", LAST - 167 * HOUR, 1000, 1),
            ("other", LAST - 167 * HOUR - 1, 99999, 1),
            ("unknown", NOW + 1, 99999, 1),
        ])
        original = sqlite3.connect
        with patch.object(hourly.sqlite3, "connect", wraps=original) as opened:
            report = hourly.report()
            opened.assert_called_once_with(":memory:")
        self.assertEqual(report["last_hour_epoch"], LAST)
        self.assertEqual(report["latest_age_seconds"], 4 * HOUR - 60)
        short, week = report["windows"]["24h"], report["windows"]["168h"]
        self.assertEqual(short["observed_hours"], 2)
        self.assertEqual(short["missing_hour_offsets"], list(range(1, 23)))
        self.assertEqual(short["by_kind_bytes"], {"stun": 2**35 + 1, "generic": 21, "other": 12})
        self.assertEqual((week["observed_hours"], week["missing_hours"]), (4, 164))
        self.assertEqual(week["by_kind_bytes"]["generic"], 1123)
        self.assertEqual(week["tx_bytes"], 2**35 + 1130)
        self.assertEqual(week["rx_bytes"], 6)
        for window in (short, week):
            self.assertEqual(window["total_bytes"], window["tx_bytes"] + window["rx_bytes"])
            self.assertEqual(window["total_bytes"], sum(window["by_kind_bytes"].values()))
        for value in ("private-", "SSL/TLS", "QUIC", "general", "mac", "app_name"):
            self.assertNotIn(value, json.dumps(report))

    def test_reject_bad_counter_pairs_and_count_valid_zero_as_observed(self):
        self.payload = image([("General", LAST, 0, 0), ("DTLS", LAST, 1, 5),
                              ("STUN", LAST-HOUR, -1, 1), ("STUN", LAST-HOUR, 1, None),
                              ("STUN", LAST-HOUR, "1", 1), ("STUN", LAST-HOUR, 1, 3.5),
                              ("other", LAST-2*HOUR, 0, 0)])
        row = hourly.report()["windows"]["24h"]
        self.assertEqual(row["invalid_rows"], 4)
        self.assertEqual(row["observed_hours"], 2)
        self.assertEqual(row["by_kind_bytes"], {"stun": 0, "generic": 6, "other": 0})

    def test_empty_has_no_freshness_or_coverage(self):
        report = hourly.report()
        self.assertIsNone(report["last_hour_epoch"])
        self.assertIsNone(report["latest_age_seconds"])
        self.assertEqual(report["windows"]["168h"]["missing_hours"], 168)

    def test_only_memory_read_only_queries(self):
        def verify(db, now):
            for name, value in (("trusted_schema", 0), ("query_only", 1), ("temp_store", 2)):
                self.assertEqual(db.execute("PRAGMA " + name).fetchone(), (value,))
            with self.assertRaises(sqlite3.OperationalError):
                db.execute("DROP TABLE traffic")
        with patch.object(hourly, "_summary", side_effect=verify):
            hourly.report()
        self.payload = image(view=True)
        with self.assertRaises(ValueError):
            hourly.report()

    def test_guard_low_capacity_before_opening_database(self):
        for self.memory, self.load in [("", (0, 0, 0)), ("MemAvailable: 131071 kB\n", (0, 0, 0)),
                                       (self.memory, (6.1, 0, 0)), (self.memory, (0, 6.1, 0))]:
            with self.assertRaises(ValueError):
                hourly.report()
        hourly.os.open.assert_not_called()

    def test_sidecars_unsafe_files_and_races_fail_closed(self):
        for self.sidecar in ("-wal", "-journal", "-shm"):
            with self.assertRaises(ValueError):
                hourly.report()
        self.sidecar = None
        for self.initial in ({"st_mode": stat.S_IFIFO}, {"st_size": 0}, {"st_size": hourly.MAX_BYTES + 1}):
            with self.assertRaises(ValueError):
                hourly.report()
        hourly.os.read.assert_not_called()
        self.initial = {}
        for self.change in ({"st_ino": 22}, {"st_dev": 23}, {"st_size": 3}, {"st_mtime_ns": 124}):
            with self.assertRaises(ValueError):
                hourly.report()
        self.change = {}
        with patch.object(hourly.os, "read", return_value=self.payload[:-1]), self.assertRaises(ValueError):
            hourly.report()
        self.payload = self.payload[:18] + b"\x02\x02" + self.payload[20:]
        with self.assertRaises(ValueError):
            hourly.report()


if __name__ == "__main__":
    unittest.main()
