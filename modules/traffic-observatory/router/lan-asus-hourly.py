#!/opt/bin/python3
"""Anonymous hourly cross-check from an existing ASUS Traffic Analyzer database."""
import json
import os
import sqlite3
import stat
import time
from contextlib import closing

DB = "/jffs/.sys/TrafficAnalyzer/TrafficAnalyzer.db"
MAX_BYTES = 8 * 1024**2
GENERIC = frozenset("""
    general ssl ssl/tls tls http https quic unknown other generic unassigned
    miscellaneous misc unclassified unidentified tcp udp dns ntp rtp rtcp dtls
    webrtc icmp igmp arp dhcp ipv4 ipv6 ip multicast
""".split())


def _check_file(original):
    for suffix in ("-wal", "-journal", "-shm"):
        try:
            os.lstat(DB + suffix)
        except FileNotFoundError:
            continue
        raise ValueError("sidecar present")
    current = os.lstat(DB)
    if (not stat.S_ISREG(current.st_mode) or not os.path.samestat(original, current)
            or current.st_size != original.st_size or current.st_mtime_ns != original.st_mtime_ns):
        raise ValueError("database changed")


def _snapshot():
    with open("/proc/meminfo") as info:
        available = next((int(row[1]) for row in map(str.split, info)
                          if len(row) == 3 and row[0] == "MemAvailable:" and row[2] == "kB"), 0)
    one, five, _ = os.getloadavg()
    if available < 128 * 1024 or not (0 <= one <= 6 and 0 <= five <= 6):
        raise ValueError("insufficient capacity")
    # SQLite sees only this bounded copy. Never open the live path with SQLite.
    fd = os.open(DB, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        original = os.fstat(fd)
        if not stat.S_ISREG(original.st_mode) or not 0 < original.st_size <= MAX_BYTES:
            raise ValueError("unsupported database")
        _check_file(original)
        data = os.read(fd, original.st_size)
        _check_file(original)
        if (len(data) != original.st_size or not data.startswith(b"SQLite format 3\0")
                or data[18:20] != b"\x01\x01"):  # deserialize requires a non-WAL image
            raise ValueError("incomplete database")
        return data
    finally:
        os.close(fd)


def _window():
    return {"observed_hours": 0, "invalid_rows": 0, "tx_bytes": 0, "rx_bytes": 0,
            "total_bytes": 0, "by_kind_bytes": {"stun": 0, "generic": 0, "other": 0}}


def _summary(db, now):
    # Anchor both windows to the last registered UTC hour. Keep the age
    # separate so a stale but complete historical window is unmistakable.
    latest, = db.execute("SELECT max(timestamp) FROM traffic NOT INDEXED "
                         "WHERE typeof(timestamp)='integer' AND timestamp BETWEEN 0 AND ?", (now,)).fetchone()
    windows = {24: _window(), 168: _window()}
    seen = set()
    last_hour = None
    if latest is not None:
        last_hour = latest // 3600 * 3600
        rows = db.execute("SELECT timestamp, app_name, tx, rx FROM traffic NOT INDEXED "
                          "WHERE typeof(timestamp)='integer' AND timestamp BETWEEN ? AND ?",
                          (max(0, last_hour - 167 * 3600), latest))
        for stamp, name, tx, rx in rows:
            age = (last_hour // 3600) - stamp // 3600
            valid = type(tx) is int and type(rx) is int and tx >= 0 and rx >= 0
            if valid:
                seen.add(age)
                name = name.strip().casefold() if isinstance(name, str) else ""
                kind = "stun" if name == "stun" else "generic" if not name or name in GENERIC else "other"
            for hours, window in windows.items():
                if age >= hours:
                    continue
                if not valid:
                    window["invalid_rows"] += 1
                    continue
                window["tx_bytes"] += tx
                window["rx_bytes"] += rx
                window["total_bytes"] += tx + rx
                window["by_kind_bytes"][kind] += tx + rx
    for hours, window in windows.items():
        missing = [hour for hour in range(hours) if hour not in seen]
        window["observed_hours"] = hours - len(missing)
        window["missing_hours"] = len(missing)
        window["missing_hour_offsets"] = missing
    return {"status": "ok" if seen else "empty", "last_hour_epoch": last_hour,
            "latest_age_seconds": now - latest if latest is not None else None,
            "windows": {f"{hours}h": window for hours, window in windows.items()}}


def report():
    data = _snapshot()
    with closing(sqlite3.connect(":memory:")) as db:
        db.deserialize(data)
        for key, value in (("trusted_schema", 0), ("temp_store", 2), ("query_only", 1)):
            db.execute(f"PRAGMA {key} = {value}")
            if db.execute(f"PRAGMA {key}").fetchone() != (value,):
                raise ValueError("unavailable SQLite guard")
        deadline = time.monotonic() + 5
        db.set_progress_handler(lambda: int(time.monotonic() > deadline), 10000)
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='traffic' AND type='table' "
                          "AND sql LIKE 'CREATE TABLE %'").fetchone():
            raise ValueError("missing traffic table")
        return _summary(db, int(time.time()))


if __name__ == "__main__":
    try:
        print(json.dumps(report()))
    except (OSError, ValueError, AttributeError, sqlite3.Error):
        print('{"status":"unavailable"}')
        raise SystemExit(1)
