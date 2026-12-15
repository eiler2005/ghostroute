"""Diagnostic only. Pair minute increments with a completed five-minute RAM poll."""
from collections import Counter
from datetime import datetime
import os
from pathlib import Path
import stat

SOURCE = Path("/tmp/ghostroute-lan-flow/lan-flow-facts.tsv")
LIMIT = 2400
TAIL = 1 << 20


def recent():
    """Only the bounded tail of the production RAM file. No writer or locks."""
    parent = SOURCE.parent.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid or parent.st_mode & 0o077:
        raise ValueError
    with os.fdopen(os.open(SOURCE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as src:
        info = os.fstat(src.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid or not info.st_size:
            raise ValueError
        offset = max(0, info.st_size - TAIL)
        src.seek(offset)
        chunk = src.read(TAIL)
        if not chunk.endswith(b"\n") or len(chunk) != info.st_size - offset:
            raise ValueError
    if offset:
        chunk = chunk.partition(b"\n")[2]
    return chunk


def epoch(raw):
    return int(datetime.strptime(raw.decode("ascii"), "%Y-%m-%dT%H:%M:%S%z").timestamp())


def poll(chunk, start, end):
    """The first timestamp is an anchor only. Reject split or capped polls."""
    stamps = {}
    groups = {}
    counts = Counter()
    last = None
    for line in chunk.splitlines():
        stamp, _, _ = line.partition(b"|")
        if stamp not in stamps:
            if len(stamps) >= 512:
                raise ValueError
            stamps[stamp] = epoch(stamp)
        at = stamps[stamp]
        if last is not None and at < last:
            raise ValueError
        last = at
        if at < start - 30 or at > end + 30:
            continue
        if stamp == next(iter(stamps)) and len(chunk) > TAIL - 4096:
            raise ValueError  # An anchor at the truncated leading edge is unsafe.
        counts[at] += 1
        if abs(at - start) <= 30:
            continue
        if abs(at - end) > 30 or counts[at] >= LIMIT:
            raise ValueError
        row = line.split(b"|")
        if (len(row) not in (20, 21, 25) or row[4] not in (b"tcp", b"udp")
                or not all(n.isdigit() and len(n) <= 20 for n in row[6:9])
                or int(row[6]) + int(row[7]) != int(row[8]) or row[13] != b"ok"):
            raise ValueError
        group = tuple(x.decode("ascii") for x in row[1:5])
        pair = groups.setdefault(group, [0, 0])
        pair[0] += int(row[6])
        pair[1] += int(row[7])
    if len(counts) != 2 or any(n == 1200 or n >= LIMIT for n in counts.values()):
        raise ValueError
    left, right = sorted(counts)
    if abs(left - start) > 30 or abs(right - end) > 30 or abs(right - left - 300) > 5:
        raise ValueError
    return groups, left, right


def difference(mine, other):
    """Never infer matching conntrack IDs from grouped v3 facts."""
    result = Counter()
    for key in mine.keys() | other.keys():
        for i, direction in enumerate(("up", "down")):
            a = mine.get(key, (0, 0))[i]
            b = other.get(key, (0, 0))[i]
            result["pilot_" + direction] += a
            result["v3_" + direction] += b
            if key not in other:
                result["pilot_only_" + direction] += a
            elif key not in mine:
                result["v3_only_" + direction] += b
            else:
                result["common_" + direction] += min(a, b)
                result["pilot_extra_" + direction] += max(a-b, 0)
                result["v3_extra_" + direction] += max(b-a, 0)
    return result


class Comparison:
    def __init__(self, report):
        self.report = report.setdefault("comparison", dict(paired=0, skipped=0, totals=Counter()))
        self.start = self.anchor = self.pending = None
        self.groups = {}
        self.lifecycle = Counter()

    def minute(self, rows, before, after, previous=None, current=None):
        # Wait one minute past the right edge for the producer to publish.
        if self.pending is not None:
            start, end, groups, lifecycle = self.pending
            self.pending = None
            try:
                other, left, right = poll(recent(), start, end)
                counts = difference(groups, other)
                counts.update(lifecycle)
                counts["edge_skew_s"] = max(abs(left - start), abs(right - end))
                self.report["totals"].update(counts)
                self.report["paired"] += 1
                self.report["last"] = dict(start=start, end=end, left=left, right=right, **counts)
            except (OSError, ValueError, OverflowError):
                self.report["skipped"] += 1
        if self.anchor is None:
            try:
                last = recent().rstrip(b"\n").rsplit(b"\n", 1)[-1]
                self.anchor = epoch(last.partition(b"|")[0])
            except (OSError, ValueError, OverflowError):
                self.anchor = False
                self.report["unavailable"] = True
        if self.anchor is False:
            return
        if self.start is None:
            if not -30 <= (before - self.anchor + 150) % 300 - 150 < 30:
                return
            self.start = before
        if self.groups is not None:
            for key, ident, up, down, _, _ in rows:
                # Disjoint minute deltas. A generation absent at both dumps
                # is invisible to plain snapshot subtraction. Do not equate
                # a destination group with a single conntrack generation.
                if previous is not None and current is not None:
                    was = key in previous and previous[key][0] == ident
                    now = key in current and current[key][0] == ident
                    phase = ("continuous" if now else "ended") if was else ("new" if now else "transient")
                    self.lifecycle["minute_" + phase] += up + down
                pair = self.groups.setdefault(key[:4], [0, 0])
                if len(self.groups) > LIMIT:
                    self.groups = None
                    break
                pair[0] += up
                pair[1] += down
        if after - self.start >= 296:
            if self.groups is None or after - self.start > 304:
                self.report["skipped"] += 1
            else:
                self.pending = self.start, after, self.groups, self.lifecycle
            self.lifecycle = Counter()
            self.start, self.groups = after, {}
