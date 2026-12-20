"""Private USB diagnostic. No capture, application data, service logs or cron."""
import importlib.util
import os
from pathlib import Path
import resource
import sys
import time

spec = importlib.util.spec_from_file_location("usb", Path(__file__).with_name("lan-ram-usb.py"))
usb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(usb)
DAY = 1440
HOUR = 60
HOUR_INTERVAL = 1800
FIELDS = ("reads", "read_sectors", "writes", "sectors")
MINUTES = Path("minutes")
STOP = Path("stop")


def unpack(raw):
    row = usb.unwrap(raw)
    if (set(row) != {"start", "sample_end", "windows", "missed", *FIELDS}
            or any(type(n) is not int or not 0 <= n < 2**64 for n in row.values())
            or not 0 < row["start"] < row["sample_end"]
            or not 0 < row["windows"] <= DAY or row["windows"] % 5
            or row["missed"] > row["windows"]):
        raise ValueError
    return row


class Meter(usb.Writer):
    name = usb.IO_NAME
    unpack = staticmethod(unpack)

    @staticmethod
    def values(row):
        return tuple(row[k] for k in FIELDS)

    @staticmethod
    def pack(report):
        row = {k: report[k] for k in ("start", "windows", "missed")}
        row["sample_end"] = report["last"]["epoch"]
        row.update(deltas(report["first"], report["last"]))
        raw = usb.wrap(row)
        unpack(raw)
        return raw


def deltas(a, b):
    diff = {k: b[k] - a[k] for k in FIELDS}
    seconds = b["uptime"] - a["uptime"]
    if (a["session"] != b["session"] or a["swap"] or b["swap"] or a["errors"] or b["errors"]
            or seconds <= 0 or b["epoch"] <= a["epoch"]
            or abs(b["epoch"] - a["epoch"] - seconds) > 30 or min(diff.values()) < 0):
        raise ValueError
    return diff


class HealthStop(RuntimeError):
    """Keep the rejected reading separate from the last completed interval."""

    def __init__(self, reason, sample):
        super().__init__(reason)
        self.sample = sample


def health(min_free=98304):
    with open("/proc/meminfo") as src:
        mem = {p[0]: int(p[1]) for p in map(str.split, src) if p[0] in ("MemAvailable:", "SwapTotal:")}
    with open("/proc/stat") as src:
        blocked = next(int(s.split()[1]) for s in src if s.startswith("procs_blocked "))
    free, swap = mem["MemAvailable:"], mem["SwapTotal:"]
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if swap or free < min_free or rss > 24576:
        reason = "swap" if swap else "memory" if free < min_free else "rss"
        raise HealthStop(reason, dict(at=int(time.time()), available_kib=free,
                                      swap_kib=swap, rss_peak_kib=rss, blocked=blocked))
    if Path("/tmp/ghostroute-dns-rescue").exists():
        raise RuntimeError("storage")
    return free, blocked, round(100 * max(os.getloadavg()[:2]))


def quiet(reading):
    free, blocked, load = reading
    return free >= 131072 and not blocked and load < 400


def publish(report):
    report["updated"] = int(time.time())
    report["rss_kib"] = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    report["cpu_ms"] = round(1000 * time.process_time())
    Path("pending").write_bytes(usb.encode(report))
    os.replace("pending", "summary")


def record(report, current, slot, peak):
    previous = report["last"]
    changes = deltas(previous, current)
    deltas(report["first"], current)
    elapsed = current["uptime"] - previous["uptime"]
    skipped = slot - report["windows"] - 1
    if skipped < 0:
        raise ValueError
    # Keep one interval for an extended gap. Never interpolate or catch up.
    row = [slot, previous["epoch"], elapsed, *changes.values(), *peak]
    with MINUTES.open("ab") as out:
        out.write(usb.encode(row) + b"\n")
    report.update(last=current, windows=slot, intervals=report["intervals"] + 1,
                  missed=report["missed"] + skipped, min_kib=min(peak[0], report["min_kib"]),
                  max_blocked=max(peak[1], report["max_blocked"]),
                  max_load_100=max(peak[2], report["max_load_100"]))


class Inline:
    """Share the traffic worker's minute clock. Only the traffic writer can fork."""
    def __init__(self):
        if MINUTES.exists() or MINUTES.is_symlink():
            raise ValueError
        first = usb.sample()
        self.data = dict(start=first["epoch"], first=first, last=first, intervals=0, windows=0,
                         missed=0, max_blocked=0, max_load_100=0)
        self.peak = None

    def observe(self, free, sample):
        blocked = sample.get("blocked", 0)
        load = round(max(sample["one"], sample["five"]) * 100)
        if self.peak:
            free, blocked, load = min(free, self.peak[0]), max(blocked, self.peak[1]), max(load, self.peak[2])
        self.peak = free, blocked, load

    def close_window(self, window):
        if not self.peak or window != self.data["windows"] + 1 or window > DAY:
            raise ValueError
        self.data.setdefault("min_kib", self.peak[0])
        record(self.data, usb.sample(), window, self.peak)
        self.peak = None


def run(hour=False):
    os.umask(0o077)
    os.nice(10)
    started = time.monotonic()
    head = health()
    if not quiet(head) or (hour and head[0] < 196608) or MINUTES.exists():
        raise SystemExit("busy")
    writer = Meter(started, interval=HOUR_INTERVAL) if hour else Meter(started)
    first = usb.sample()
    report = dict(status="observing", mode="hour" if hour else "day",
                  start=first["epoch"], first=first, last=first,
                  windows=0, intervals=0, missed=0, min_kib=head[0], max_blocked=0,
                  max_load_100=head[2], usb=writer.data)
    peak = head
    publish(report)
    # Anchor the timer after the baseline read. Slot values are time, not traffic samples.
    base = time.monotonic()
    limit = HOUR if hour else DAY
    if hour:
        writer.due = base + HOUR_INTERVAL
    try:
        while report["windows"] < limit:
            if STOP.exists():
                raise RuntimeError("stop")
            until = base + (report["windows"] + 1) * 60
            time.sleep(min(1 if writer.pid else 5, max(0, until - time.monotonic())))
            reading = health(131072) if hour else health()
            if STOP.exists():
                raise RuntimeError("stop")
            peak = (min(peak[0], reading[0]), max(peak[1], reading[1]), max(peak[2], reading[2]))
            now = time.monotonic()
            due = now >= until
            if due:
                slot = min(limit, max(report["windows"] + 1, int((now - base) // 60)))
                record(report, usb.sample(), slot, peak)
                peak = reading
                if slot % 5 == 0:
                    writer.stage(report)
                if (hour and slot == limit and writer.ready and not writer.pid and not writer.deferred
                        and quiet(reading) and 0 < writer.due - now <= 1):
                    # The first fork can trail its minute boundary by a fraction of a second.
                    time.sleep(max(0, writer.due - time.monotonic()))
                    if STOP.exists():
                        raise RuntimeError("stop")
                    reading = health(131072)
                    now = time.monotonic()
            changed = writer.tick(now, quiet(reading))
            if writer.data["errors"]:
                raise RuntimeError("write")
            if changed or due:
                publish(report)
        if hour and writer.ready and not writer.data["errors"] and not writer.pid:
            # A busy guard at the last boundary defers the sealed aggregate.
            # Drain on the writer's own due clock, never past 90s after the hour.
            deadline = base + limit * 60 + 90
            now = time.monotonic()
            while writer.ready and now < deadline and writer.due < deadline:
                if STOP.exists():
                    raise RuntimeError("stop")
                time.sleep(min(5, max(0, deadline - now)))
                reading = health(131072)
                if STOP.exists():
                    raise RuntimeError("stop")
                now = time.monotonic()
                if now >= deadline:
                    break
                changed = writer.tick(now, quiet(reading))
                if writer.data["errors"]:
                    raise RuntimeError("write")
                if changed:
                    publish(report)
        report["status"] = "finished"
    except HealthStop as err:
        report.update(status="stopped", reason=str(err), rejected=err.sample)
    except RuntimeError as err:
        report.update(status="stopped", reason=str(err) if str(err) in
                      ("memory", "rss", "stop", "write", "storage") else "reader")
    except (OSError, KeyError, ValueError, StopIteration):
        report.update(status="stopped", reason="storage")
    finally:
        writer.finish()
        if writer.data["errors"]:
            report.update(status="stopped", reason="write")
        publish(report)


if __name__ == "__main__":
    if sys.argv[1:] == ["run"]:
        run()
    elif sys.argv[1:] == ["run-hour"]:
        run(hour=True)
    elif sys.argv[1:] == ["check"]:
        print(usb.json.dumps(usb.inspect(Meter.name, unpack)[1]))
    else:
        sys.exit("invalid action")
