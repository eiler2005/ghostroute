#!/opt/bin/python3
"""Isolated traffic pilot. Only anonymous counters leave this tmpfs process."""
from collections import Counter
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import resource
import signal
import stat
import sys
import time

ROOT = Path("/tmp/ghostroute-ram-pilot")
STEP = 60
TRIAL = 20
DAY = 1440
HOST_BACKOFF = (30, 60, 120)


def module(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    obj = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(obj)
    return obj


guard = module("lan-udp-pilot")
ct = module("lan-flow-events")
dns = module("lan-dns-answers")
hosts = module("lan-flow-hosts")
stream = module("lan-ram-stream")
ledger = module("lan-ram-ledger")
Catalog = module("lan-ram-catalog").Catalog
wan = module("lan-udp-wan")
ndpi = module("lan-flow-ndpi")
stun = module("lan-udp-observer")
asus = guard.asus


def owners():
    leases = dns.read_leases(int(time.time()), STEP)
    counts = Counter(leases.values())
    return {ip: mac for ip, mac in leases.items() if counts[mac] == 1 and
            len(mac) == 6 and not mac[0] & 1 and any(mac)}


def firmware():
    stamp = asus.catalog_stamp()
    labels = asus.labels(asus.load_catalog()) if stamp else {}
    return labels if stamp == asus.catalog_stamp() else {}


def available():
    with open("/proc/meminfo") as src:
        return next((int(p[1]) for p in map(str.split, src) if p[0] == "MemAvailable:"), 0)


def memory_check(report, idle):
    """Only the main receive loop can wait, never a probe or snapshot."""
    minimum = 98304
    for attempt in range(9):
        free = available()
        report["min_available_kib"] = min(report["min_available_kib"], free)
        if free >= minimum:
            guard.pressure(minimum)
            report["active_min_kib"] = min(report.get("active_min_kib", free), free)
            return
        if not idle or not free or attempt == 8:
            raise guard.Halt("memory")
        if attempt == 0:
            report["memory_pauses"] = report.get("memory_pauses", 0) + 1
        # Resume only at the higher startup threshold. The next drain checks
        # queue loss before accepting another interval.
        minimum = 131072
        time.sleep(0.25)


def probe(sensor, keys):
    if sensor == "wan":
        return wan.collect(keys, 7)
    if sensor == "ndpi":
        return ndpi.collect(keys, {k[0] for k in keys}, 5, extended=True)
    return stun.collect(keys, 30)


def child(sensor, keys, pump):
    """Single-threaded parent keeps draining events. One bounded child at a time."""
    if available() < 131072:
        return {"status": "memory"}
    read, write = os.pipe()
    try:
        pid = os.fork()
    except OSError:
        os.close(read)
        os.close(write)
        return {"status": "unavailable"}
    if not pid:
        try:
            os.dup2(write, 1)
            os.closerange(3, resource.getrlimit(resource.RLIMIT_NOFILE)[0])
            os.chdir("/")
            resource.setrlimit(resource.RLIMIT_CPU, (6, 7))
            resource.setrlimit(resource.RLIMIT_AS, (80 << 20, 80 << 20))
            signal.alarm(guard.SENSORS[sensor][1] + 4)
            data = json.dumps(probe(sensor, keys)).encode()
            if len(data) < 4096:
                os.write(1, data)
        finally:
            os._exit(0)
    os.close(write)
    deadline = time.monotonic() + guard.SENSORS[sensor][1] + 5
    try:
        while not os.waitpid(pid, os.WNOHANG)[0]:
            if time.monotonic() >= deadline:
                return {"status": "timeout"}
            pump(min(deadline, time.monotonic() + 0.1))
        pid = None
        try:
            return json.loads(os.read(read, 4096))
        except ValueError:
            return {"status": "unavailable"}
    finally:
        os.close(read)
        if pid:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(pid, 0)


def percentage(n, total):
    return round(n * 100 / total, 2) if total else None


def account(rows, before, after, targets, evidence, catalog):
    """Each verified increment enters exactly once, across all transports."""
    counts = Counter()
    families = Counter()
    candidates = []
    for key, ident, up, down, name, source in rows:
        size = up + down
        counts["measured"] += size
        counts["up"] += up
        counts["down"] += down
        counts[key[3]] += size
        if name:
            counts[source] += size
            counts["named"] += size
        else:
            counts["unnamed_" + key[3]] += size
            if key[3] == "udp":
                counts["unnamed_udp_443" if key[2] == "443" else "unnamed_udp_other"] += size
        current = after["flows"].get(key)
        survives = current and current[0] == ident
        if guard.eligible(key):
            counts["eligible"] += size
            if survives:
                candidates.append((size, key))
        previous = before["flows"].get(key)
        stable = survives and previous and previous[0] == ident and before["leases"].get(key[0]) == after["leases"].get(key[0])
        detected = ""
        if stable and key in targets:
            index = targets.index(key)
            counts["selected"] += size
            for sensor, result in evidence.items():
                if result["status"] != "ok":
                    continue
                if sensor == "wan":
                    counts[result["paths"][index]] += size
                elif sensor == "ndpi":
                    detected = result["labels"].get(str(index), "")
                    if detected:
                        counts["ndpi_label"] += size
                elif result["pairs"][index] >= 2:
                    counts["stun_pair"] += size
        family = catalog.family(name) if name else ""
        if stable:
            hint = asus.classify_flow(before["labels"].get(key), after["labels"].get(key),
                                      detected, key[3])
            if hint["category_id"] is not None:
                counts["firmware_label"] += size
            direct = hint["app_family"]
            if direct == "Instagram":
                direct = "Instagram / Meta"
            if hint["conflict"] or (family and direct and direct != family):
                counts["conflict"] += size
                continue
            if not family and direct:
                if hint["source"] in ("both", "ndpi"):
                    family = direct
                else:
                    counts["firmware_hint"] += size
        if family:
            counts["app"] += size
            counts["app_named" if name else "app_without_name"] += size
            families[family] += size
    return counts, families, [key for size, key in sorted(candidates, reverse=True)[:3]]


def snapshot(reader):
    leases = owners()
    if not leases:
        raise guard.Halt("leases")
    flows = reader.snapshot(leases)
    return dict(leases=leases, flows=flows, at=time.time(), labels=firmware(),
                wan=guard.accel._wan(None), missing=reader.missing)


def summary(totals, apps):
    c = totals
    return dict(bytes=dict(c), apps=dict(apps.most_common(10)),
                dns_pct=percentage(c["dns"], c["measured"]),
                named_pct=percentage(c["named"], c["measured"]),
                unnamed_udp_pct=percentage(c["unnamed_udp"], c["measured"]),
                udp_named_pct=percentage(c["udp"] - c["unnamed_udp"], c["udp"]),
                app_of_named_pct=percentage(c["app_named"], c["named"]),
                app_of_all_pct=percentage(c["app"], c["measured"]),
                selected_of_eligible_pct=percentage(c["selected"], c["eligible"]))


def qualify(report):
    """Health gate for continued observation, independent of coverage goals."""
    return (report["windows"] == TRIAL and report["gaps"] == 0 and
            report["missing"] == 0 and report["dns_answers"] > 0 and
            report["openings"] > 0 and report["wan_windows"] == TRIAL and
            report["host_active"] and report["quic_enabled"] and
            report["bytes"].get("measured", 0) > 0 and
            report["cpu_pct"] <= 10 and
            report.get("active_min_kib", report["min_available_kib"]) >= 98304)


def publish(report):
    data = json.dumps(report, separators=(",", ":"), sort_keys=True).encode()
    if len(data) > 16384:
        raise guard.Halt("size")
    fd = os.open("next", os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(data)
    os.replace("next", "summary")


def cpu():
    return sum(os.times()[:4])


class Handshakes:
    """Supervise just the optional socket, independent of conntrack and DNS."""
    def __init__(self, report):
        self.report = report
        self.offline = None
        self.unavailable = 0
        self.partial = False
        report.update(host_active=False, quic_enabled=False, host_losses=0,
                      host_errors=Counter(), host_retries=0, host_recoveries=0,
                      host_partial_windows=0, host_unavailable_s=0)

    def active(self, reader):
        if self.offline is not None:
            self.unavailable += time.monotonic() - self.offline
            self.offline = None
        self.report.update(host_active=True, quic_enabled=self.report["quic_available"],
                           host_queue_bytes=reader.host_queue_bytes)

    def failed(self, reader, book):
        if not reader.host_failed or not book.hosts:
            return
        book.disable_hosts()
        r = self.report
        self.partial = True
        self.failed_at = time.monotonic()
        if self.offline is None:
            self.offline = self.failed_at
        r["host_losses"] += 1
        r["host_errors"][reader.host_reason] += 1
        r.update(host_active=False, quic_enabled=False, host_last_loss_at=int(time.time()))

    def boundary(self, reader, book, final):
        r = self.report
        if self.partial or reader.host_failed:
            r["host_partial_windows"] += 1
        self.partial = False
        attempt = r["host_retries"]
        if (final or not reader.host_failed or attempt >= len(HOST_BACKOFF)
                or time.monotonic() - self.failed_at < HOST_BACKOFF[attempt]
                or available() < 131072):
            return
        r["host_retries"] += 1
        reader.open_hosts()
        if reader.host_failed:
            self.failed_at = time.monotonic()
            r["host_errors"][reader.host_reason] += 1
            return
        self.active(reader)
        book.resume_hosts(time.time())
        self.partial = True  # Next window includes the opening quarantine.
        r["host_recoveries"] += 1
        r["host_last_recovery_at"] = int(time.time())

    def update(self):
        elapsed = self.unavailable
        if self.offline is not None:
            elapsed += time.monotonic() - self.offline
        self.report["host_unavailable_s"] = round(elapsed)


def run():
    original = guard.environment(False)
    catalog = Catalog(ROOT / "catalog.json")
    started = time.monotonic()
    used = cpu()
    totals, apps = Counter(), Counter()
    report = dict(start=int(time.time()), status="trial", windows=0, gaps=0, missing=0,
                  dns_answers=0, openings=0, wan_windows=0, wan_tx=0, wan_rx=0,
                  sensors=Counter(), min_available_kib=available())
    handshakes = Handshakes(report)
    checked = 0

    def check(force=False, idle=False):
        nonlocal checked
        now = time.monotonic()
        if not force and now - checked < 2:
            return
        if (ROOT / "stop").exists():
            raise guard.Halt("stop")
        memory_check(report, idle)
        if guard.environment(False) != original:
            raise guard.Halt("storage")
        report["rss_kib"] = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        if report["rss_kib"] > 49152:
            raise guard.Halt("rss")
        checked = time.monotonic()

    def save():
        handshakes.update()
        report.update(summary(totals, apps))
        elapsed = time.monotonic() - started
        report.update(updated=int(time.time()), elapsed_s=round(elapsed),
                      cpu_pct=percentage(cpu() - used, elapsed) if elapsed >= 1 else None)
        publish(report)

    def paired(*args):
        book.on_dns(*args)
        report["dns_answers"] += 1

    def event(*args):
        book.on_event(*args)
        if args[0] == "open":
            report["openings"] += 1

    def pump(until, idle=False):
        def host(stamp, key, name):
            if book.on_host(stamp, key, name, batch_start=batch_start):
                report["early_quic_matches"] = report.get("early_quic_matches", 0) + 1

        while time.monotonic() < until:
            check(idle=idle and time.monotonic() + 3 < until)
            batch_start = time.time()
            reader.drain(previous["leases"], paired, event,
                         min(until, time.monotonic() + ledger.READ_BATCH), host)
            handshakes.failed(reader, book)

    def one_session():
        nonlocal book, reader, previous
        book = ledger.Ledger()
        try:
            quic = module_quic.InitialReader()
        except (OSError, AttributeError):
            quic = None
        report["quic_available"] = quic is not None
        guard.dns()
        with stream.Reader(ct, dns, hosts, quic) as reader:
            previous = snapshot(reader)
            if reader.host_failed:
                handshakes.failed(reader, book)
            else:
                handshakes.active(reader)
            report["missing"] += previous["missing"]
            book.boundary(previous["flows"], previous["leases"], previous["at"])
            save()
            targets = []
            baseline = time.monotonic()
            used_at = cpu()
            window = 0
            while report["windows"] < DAY:
                check(True)
                deadline = baseline + (window + 1) * STEP
                evidence = {}
                if targets:
                    for sensor in guard.SENSORS:
                        if time.monotonic() + guard.SENSORS[sensor][1] + 5 >= deadline:
                            result = {"status": "deadline"}
                        else:
                            result = child(sensor, targets, pump)
                        evidence[sensor] = result
                        report["sensors"][sensor + "_" + result["status"]] += 1
                        if sensor == "ndpi" and result.get("reason") in ("drops", "limit", "queue"):
                            report["sensors"]["ndpi_" + result["reason"]] += 1
                pump(deadline, idle=True)
                check(True)
                current = snapshot(reader)
                handshakes.failed(reader, book)
                seconds = current["at"] - previous["at"]
                if not STEP - 4 < seconds < STEP + 4:
                    raise guard.Halt("clock")
                rows = book.boundary(current["flows"], current["leases"], current["at"])
                counts, families, candidates = account(rows, previous, current, targets, evidence, catalog)
                delta = guard.accel._delta(previous["wan"], current["wan"])
                if delta is not None:
                    report["wan_tx"] += delta[0]
                    report["wan_rx"] += delta[1]
                    report["wan_windows"] += 1
                report["missing"] += current["missing"]
                report["windows"] += 1
                report["observed_s"] = report.get("observed_s", 0) + round(seconds)
                report["last"] = summary(counts, families)
                totals.update(counts)
                apps.update(families)
                current_cpu = cpu()
                report["last_cpu_pct"] = percentage(current_cpu - used_at, seconds)
                if report["last_cpu_pct"] > 15:
                    raise guard.Halt("cpu")
                used_at = current_cpu
                window += 1
                # One minute in five. The other minutes still track every observed flow.
                targets = candidates if window % 5 == 1 else []
                previous = current
                handshakes.boundary(reader, book, report["windows"] == DAY)
                save()
                if report["windows"] % 5 == 0 and report["windows"] < DAY:
                    guard.dns(pump)
                    check(True)
                if report["windows"] == TRIAL:
                    if not qualify(report):
                        raise guard.Halt("trial_incomplete")
                    report["status"] = "day"
                    save()

    book = reader = previous = None
    module_quic = module("lan-quic-initial")
    try:
        check(True)
        save()
        while report["windows"] < DAY:
            try:
                one_session()
            except (ValueError, OSError, OverflowError) as exc:
                # A netlink loss requires a new socket and baseline. No extrapolation.
                report["gaps"] += 1
                report["last_error"] = type(exc).__name__
                if report["status"] == "trial" and report["windows"] >= TRIAL:
                    raise guard.Halt("trial_incomplete") from None
                if report["gaps"] >= 3:
                    raise guard.Halt("reader") from None
                save()
                time.sleep(2)
                check(True)
        guard.dns()
        report.update(status="finished", reason="complete")
    except guard.Halt as exc:
        report.update(status="stopped", reason=str(exc))
    except Exception as exc:
        report.update(status="stopped", reason="reader", last_error=type(exc).__name__)
        raise
    finally:
        save()


def main(action):
    if (os.geteuid() != 0 or Path.cwd() != ROOT or ROOT.is_symlink() or
            ROOT.stat().st_uid or stat.S_IMODE(ROOT.stat().st_mode) != 0o700):
        raise ValueError
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_AS, (96 << 20, 96 << 20))
    os.nice(10)
    lock = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    sys.path.insert(0, str(ROOT))
    if action == "check":
        guard.pressure(131072)
        guard.environment(False)
        guard.dns()
        catalog = Catalog(ROOT / "catalog.json")
        if catalog.family("unassigned.invalid"):
            raise ValueError
        ndpi.self_test(extended=True)
        if not wan._wan():
            raise guard.Halt("wan")
        with stream.Reader(ct, dns, hosts, module("lan-quic-initial").InitialReader()) as reader:
            baseline = snapshot(reader)
            if not baseline["flows"] or baseline["missing"] or reader.host_failed:
                raise guard.Halt("reader")
        print("ready")
    elif action == "start" and not Path("summary").exists():
        run()
    else:
        raise ValueError


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except guard.Halt as error:
        sys.exit(str(error))
    except Exception as error:
        sys.exit(type(error).__name__)
