#!/opt/bin/python3
"""Isolated traffic pilot. Only anonymous counters leave this tmpfs process."""
from collections import Counter
import errno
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
MAX_REPORT = 65536
MAX_GAPS = 8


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
boundary = module("lan-ram-scope")
policy = module("lan-ram-policy")
comparison = module("lan-ram-compare")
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


def system_ticks():
    """Keep waiting time on the busy side. Do not double count guest ticks."""
    try:
        with open("/proc/stat") as src:
            ticks = list(map(int, src.readline().split()[1:9]))
            tasks = {s.split()[0]: int(s.split()[1]) for s in src
                     if s.startswith(("procs_running ", "procs_blocked "))}
        return sum(ticks), ticks[3], tasks["procs_running"], tasks["procs_blocked"]
    except (OSError, ValueError, IndexError, KeyError):
        return None


class Load:
    """Keep the triggering sample even when the hard guard interrupts a probe."""
    def __init__(self):
        self.data = dict(recent=[], transitions=[], pauses=0, paused=False)
        self.paused = False
        self.quiet = None
        self.over = self.previous = None

    def observe(self, values, now, at, phase, system=None):
        one, five, fifteen = values
        sample = dict(at=int(at), one=one, five=five, fifteen=fifteen, phase=phase)
        if system is not None:
            sample.update(running=system[2], blocked=system[3])
            if self.previous:
                dt, idle = system[0] - self.previous[0], system[1] - self.previous[1]
                if 0 <= idle <= dt and dt > 0:
                    sample["nonidle_pct"] = percentage(dt - idle, dt)
        self.previous = system
        if one <= 5:
            self.over = None
        elif one > 6 and self.over is None:
            self.over = now
        peak = self.data.get("peak")
        level = max(one, five)
        if not peak or level > max(peak["one"], peak["five"]):
            self.data["peak"] = sample
        self.data["recent"] = self.data["recent"][-5:] + [sample]
        if level > 3:
            self.quiet = None
        elif self.quiet is None:
            self.quiet = now
        if not self.paused and level >= 4:
            self.paused = True
            self.data["pauses"] += 1
        elif self.paused and self.quiet is not None and now - self.quiet >= STEP:
            self.paused = False
        if self.paused != self.data["paused"]:
            self.data["paused"] = self.paused
            self.data["transitions"] = self.data["transitions"][-5:] + [dict(sample, paused=self.paused)]

    def transient(self, free, now):
        """Only defer a brief one-minute spike with measured spare capacity."""
        last = self.data["recent"][-1]
        return (self.paused and self.over is not None and 0 <= now - self.over < 30
                and 6 < last["one"] < 8 and last["five"] < 4 and free >= 131072
                and last.get("nonidle_pct", 100) < 50)


class ShedProbe(Exception):
    """Cancel only the optional child. Hard guards still propagate."""


def memory_check(report, idle, watch=None):
    """Only the main receive loop can wait, never a probe or snapshot."""
    minimum = 98304
    for attempt in range(9):
        free = available()
        report["min_available_kib"] = min(report["min_available_kib"], free)
        if free >= minimum:
            if watch is None:
                guard.pressure(minimum)
            else:
                guard.pressure(minimum, watch)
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


def account(rows, before, after, targets, evidence, catalog, diagnostics=None):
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
        group = policy.group(key[0], before, after)
        counts[group] += size
        full = group == "full_vps"
        proxied = full and (key, ident) in after.get("proxy_seen", ())
        if full:
            counts["full_vps_" + key[3]] += size
            if proxied:
                counts["full_vps_proxy"] += size
            if name:
                counts["full_vps_named"] += size
                counts["full_vps_" + source] += size
        if diagnostics is not None and group != "standard":
            client = diagnostics.client(after["leases"][key[0]])
            client[group] += size
            if full:
                client["full_vps_" + key[3]] += size
                if proxied:
                    client["full_vps_proxy"] += size
                if name:
                    client["full_vps_named"] += size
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
            if full:
                counts["full_vps_app"] += size
                if name:
                    counts["full_vps_app_named"] += size
                if diagnostics is not None:
                    client["full_vps_app"] += size
            counts["app"] += size
            counts["app_named" if name else "app_without_name"] += size
            families[family] += size
    return counts, families, [key for size, key in sorted(candidates, reverse=True)[:3]]


def snapshot(reader, paused=False):
    reader.stage = "leases"
    leases = owners()
    if not leases:
        raise guard.Halt("leases")
    reader.stage = "interfaces"
    link = guard.accel._wan(None)
    network = boundary.interfaces(link[0] if link else None)
    if reader.scope is None:
        reader.scope = boundary.Scope(network)
    elif reader.scope.network != network:
        raise ValueError("interface change")
    flows = reader.snapshot(leases)
    at = time.time()
    reader.stage = "policy"
    selected = policy.members()
    reader.stage = "firmware"
    return dict(leases=leases, flows=flows, at=at, labels={} if paused else firmware(), full_vps=selected,
                wan=link, missing=reader.missing)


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


def add_hour(hours, start, counts, partial):
    """Keep 24 hours plus the split edge hour, with no client or name fields."""
    hour = str(int(start) // 3600 * 3600)
    if hour not in hours and len(hours) >= 25:
        raise guard.Halt("clock")
    bucket = hours.setdefault(hour, Counter())
    bucket["windows"] += 1
    bucket["host_partial_windows"] += int(partial)
    for field in ("measured", "dns", "named", "app_named", "app", "udp",
                  "unnamed_udp", "unnamed_udp_no_open", "full_vps", "full_vps_udp",
                  "full_vps_named", "full_vps_dns", "full_vps_tls", "full_vps_quic",
                  "full_vps_proxy", "full_vps_app_named", "full_vps_app", "policy_unknown"):
        bucket[field] += counts[field]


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
    if len(data) > MAX_REPORT:
        raise guard.Halt("size")
    fd = os.open("next", os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(data)
    os.replace("next", "summary")


def cpu():
    return sum(os.times()[:4])


def dns_check(report, pump=None):
    """Retry a failed local lookup once, never a storage or process guard."""
    errors = report.setdefault("dns_control_errors", Counter())
    report["dns_control_checks"] = report.get("dns_control_checks", 0) + 1
    report.setdefault("dns_control_recoveries", 0)
    for attempt in range(2):
        try:
            guard.dns(pump)
        except guard.DNSFailure as exc:
            errors[exc.cause] += 1
            report["dns_last_failure_at"] = int(time.time())
            if attempt:
                raise
            if pump is None:
                time.sleep(1)
            else:
                pump(time.monotonic() + 1)
        else:
            if attempt:
                report["dns_control_recoveries"] += 1
                report["dns_last_recovery_at"] = int(time.time())
            return


class Handshakes:
    """Supervise each optional socket without resetting the other transport."""
    def __init__(self, report):
        self.report = report
        self.failed_at = {}
        self.retries = Counter()
        self.offline = None
        self.unavailable = 0
        self.partial = False
        report.update(host_active=False, tls_active=False, quic_enabled=False, host_losses=0,
                      host_errors=Counter(), host_retries=0, host_recoveries=0,
                      host_partial_windows=0, host_unavailable_s=0, quic_stats=Counter())

    def attach(self, reader, book):
        self.failed_at.clear()
        if "udp" in reader.observers:
            reader.observers["udp"].stats = self.report["quic_stats"]
        self.state(reader)
        self.failed(reader, book)

    def state(self, reader):
        r = self.report
        r["tls_active"] = reader.observers["tcp"].sock is not None
        r["quic_enabled"] = "udp" in reader.observers and reader.observers["udp"].sock is not None
        r["host_active"] = r["tls_active"] and r["quic_enabled"]
        r["host_queue_bytes"] = sum(o.queue_bytes or 0 for o in reader.observers.values()
                                    if o.sock is not None)
        if r["host_active"] and self.offline is not None:
            self.unavailable += time.monotonic() - self.offline
            self.offline = None

    def record(self, transport, observer):
        self.failed_at[transport] = time.monotonic()
        prefix = "tls_" if transport == "tcp" else "quic_"
        self.report["host_errors"][prefix + observer.reason] += 1

    def failed(self, reader, book):
        for proto, observer in reader.observers.items():
            if observer.sock is not None or proto in self.failed_at:
                continue
            book.disable_hosts(proto)
            self.record(proto, observer)
            self.partial = True
            if self.offline is None:
                self.offline = self.failed_at[proto]
            self.report["host_losses"] += 1
            self.report["host_last_loss_at"] = int(time.time())
            self.state(reader)

    def boundary(self, reader, book, final):
        r = self.report
        if self.partial or not r["host_active"]:
            r["host_partial_windows"] += 1
        self.partial = False
        for proto, failed_at in list(self.failed_at.items()):
            attempt = self.retries[proto]
            if (final or attempt >= len(HOST_BACKOFF)
                    or time.monotonic() - failed_at < HOST_BACKOFF[attempt]
                    or available() < 131072):
                continue
            r["host_retries"] += 1
            self.retries[proto] += 1
            observer = reader.observers[proto]
            observer.open()
            if observer.sock is None:
                self.record(proto, observer)
                continue
            del self.failed_at[proto]
            book.resume_hosts(proto, time.time())
            self.state(reader)
            self.partial = True  # Next window includes the opening quarantine.
            r["host_recoveries"] += 1
            r["host_last_recovery_at"] = int(time.time())

    def update(self):
        elapsed = self.unavailable
        if self.offline is not None:
            elapsed += time.monotonic() - self.offline
        self.report["host_unavailable_s"] = round(elapsed)


def failure_code(exc):
    """Keep the useful inner cause, never arbitrary exception text or tuples."""
    while exc.__cause__ is not None:
        exc = exc.__cause__
    if isinstance(exc, OSError):
        if exc.errno == errno.ENOBUFS:
            return "queue_full"
        return "timeout" if isinstance(exc, TimeoutError) else "io"
    allowed = ("packet loss", "netlink loss", "short netlink event", "invalid netlink length",
               "incomplete or non-kernel events", "missing conntrack identity", "lease limit",
               "interrupted conntrack dump", "duplicate conntrack tuple", "invalid conntrack dump",
               "incomplete or non-kernel dump", "late conntrack dump", "conntrack dump timeout",
               "no complete flow counters", "invalid conntrack counter", "query limit",
               "evidence capacity", "event capacity", "DNS capacity", "flow capacity",
               "snapshot capacity", "scope capacity", "invalid opening time", "missing bridge",
               "invalid DNS evidence", "non-increasing boundary", "interface change")
    if isinstance(exc, ValueError) and str(exc) in allowed:
        return str(exc).lower().replace(" ", "_").replace("-", "_")
    return "overflow" if isinstance(exc, OverflowError) else "invalid"


def run():
    original = guard.environment(False)
    catalog = Catalog(ROOT / "catalog.json")
    diagnostics = boundary.Diagnostics(ROOT)
    started = time.monotonic()
    used = cpu()
    totals, apps = Counter(), Counter()
    report = dict(start=int(time.time()), status="trial", windows=0, gaps=0, missing=0,
                  dns_answers=0, openings=0, wan_windows=0, wan_tx=0, wan_rx=0,
                  sensors=Counter(), hours={}, min_available_kib=available(),
                  reader_errors=[], reader_recoveries=0)
    handshakes = Handshakes(report)
    load = Load()
    report["load"] = load.data
    probing = None
    checked = 0

    def check(force=False, idle=False, waiting=False):
        nonlocal checked
        now = time.monotonic()
        if not force and now - checked < 2:
            return
        if (ROOT / "stop").exists():
            raise guard.Halt("stop")
        phase = "cooldown" if waiting else probing or getattr(reader, "stage", "start")
        try:
            memory_check(report, idle, lambda values: load.observe(values, now, time.time(),
                                                                   phase, system_ticks()))
        except guard.Halt as exc:
            if str(exc) != "load" or not (waiting or load.transient(available(), now)):
                raise
            if not waiting:
                load.data["deferred_checks"] = load.data.get("deferred_checks", 0) + 1
        if guard.environment(False) != original:
            raise guard.Halt("storage")
        report["rss_kib"] = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        if report["rss_kib"] > 49152:
            raise guard.Halt("rss")
        checked = time.monotonic()
        if probing and load.paused:
            raise ShedProbe

    def save():
        handshakes.update()
        report.update(summary(totals, apps))
        report["diagnostics"] = diagnostics.report()
        elapsed = time.monotonic() - started
        report.update(updated=int(time.time()), elapsed_s=round(elapsed),
                      cpu_pct=percentage(cpu() - used, elapsed) if elapsed >= 1 else None)
        publish(report)

    def cooldown():
        # one_session has already closed the sockets and reaped any probe.
        # No packet queue or baseline can span the idle period.
        start = time.monotonic()
        load.data["waiting"] = True
        report.update(diagnostic_only=True, host_active=False, tls_active=False,
                      quic_enabled=False, host_queue_bytes=0)
        try:
            save()
            for attempt in range(30):
                time.sleep(10)
                check(True, waiting=True)
                if not load.paused and available() >= 131072:
                    return
                if attempt % 3 == 2:
                    save()
            raise guard.Halt("load")
        finally:
            load.data["waiting"] = False
            load.data["wait_s"] = load.data.get("wait_s", 0) + round(time.monotonic() - start)

    def paired(*args):
        pressure = book.on_dns(*args)
        if pressure:
            report.setdefault("dns_suppressed", Counter())[pressure] += 1
        report["dns_answers"] += 1

    def event(*args):
        book.on_event(*args)
        if args[0] == "open":
            monitor.opening(args[1], args[2], time.time())
            report["openings"] += 1

    def pump(until, idle=False):
        def eligible(stamp, key):
            return book.candidate(stamp, key, batch_start)

        def host(stamp, key, name):
            if book.on_host(stamp, key, name, batch_start=batch_start):
                report["early_quic_matches"] = report.get("early_quic_matches", 0) + 1

        while time.monotonic() < until:
            check(idle=idle and time.monotonic() + 3 < until)
            batch_start = time.time()
            reader.stage = "drain"
            reader.drain(previous["leases"], paired, event,
                         min(until, time.monotonic() + ledger.READ_BATCH), host, eligible)
            handshakes.failed(reader, book)

    streak = 0

    def one_session():
        nonlocal book, reader, previous, streak, probing, monitor
        reader = None
        book = ledger.Ledger()
        monitor = policy.Monitor(hosts, report)
        try:
            quic = module_quic.InitialReader()
        except (OSError, AttributeError):
            quic = None
        report["quic_available"] = quic is not None
        dns_check(report)
        with stream.Reader(ct, dns, hosts, quic) as reader:
            previous = snapshot(reader, load.paused)
            monitor.begin(previous)
            reader.full_vps = monitor.selected
            reader.full_vps_dns = report.setdefault("full_vps_dns_packets", Counter())
            compare = comparison.Comparison(report)
            handshakes.attach(reader, book)
            report["missing"] += previous["missing"]
            reader.stage = "baseline"
            book.boundary(previous["flows"], previous["leases"], previous["at"])
            report.setdefault("sample_start", int(previous["at"]))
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
                        if load.paused:
                            result = {"status": "pressure"}
                        elif time.monotonic() + guard.SENSORS[sensor][1] + 5 >= deadline:
                            result = {"status": "deadline"}
                        else:
                            probing = sensor
                            try:
                                result = child(sensor, targets, pump)
                            except ShedProbe:
                                result = {"status": "pressure"}
                            finally:
                                probing = None
                        evidence[sensor] = result
                        report["sensors"][sensor + "_" + result["status"]] += 1
                        if sensor == "ndpi" and result.get("reason") in ("drops", "limit", "queue"):
                            report["sensors"]["ndpi_" + result["reason"]] += 1
                pump(deadline, idle=True)
                check(True)
                current = snapshot(reader, load.paused)
                if load.paused:
                    report["sensors"]["firmware_pressure"] += 1
                if current.get("full_vps") is None:
                    report["sensors"]["policy_unavailable"] += 1
                handshakes.failed(reader, book)
                seconds = current["at"] - previous["at"]
                if not STEP - 4 < seconds < STEP + 4:
                    raise guard.Halt("clock")
                reader.stage = "ledger"
                rows = book.boundary(current["flows"], current["leases"], current["at"])
                reader.stage = "proxy_log"
                monitor.finish(previous, current, book.flows, load.paused)
                reader.full_vps = monitor.selected
                delta = guard.accel._delta(previous["wan"], current["wan"])
                reader.stage = "scope"
                rows, no_open = diagnostics.split(rows, reader.scope, book, previous, current, delta)
                reader.stage = "account"
                counts, families, candidates = account(rows, previous, current, targets, evidence,
                                                       catalog, diagnostics)
                counts["unnamed_udp_no_open"] = no_open
                compare.minute(rows, int(previous["at"]), int(current["at"]),
                               previous["flows"], current["flows"])
                reader.stage = "publish"
                if delta is not None:
                    report["wan_tx"] += delta[0]
                    report["wan_rx"] += delta[1]
                    report["wan_windows"] += 1
                report["missing"] += current["missing"]
                report["windows"] += 1
                if streak:
                    report["reader_recoveries"] += 1
                    streak = 0
                report["sample_end"] = int(current["at"])
                report["observed_s"] = report.get("observed_s", 0) + round(seconds)
                report["last"] = summary(counts, families)
                add_hour(report["hours"], previous["at"], counts,
                         handshakes.partial or not report["host_active"])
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
                    reader.stage = "dns_control"
                    dns_check(report, pump)
                    check(True)
                if report["windows"] == TRIAL:
                    if not qualify(report):
                        raise guard.Halt("trial_incomplete")
                    report["status"] = "day"
                    save()

    book = reader = previous = monitor = None
    module_quic = module("lan-quic-initial")
    try:
        check(True)
        save()
        while report["windows"] < DAY:
            try:
                one_session()
            except guard.Halt as exc:
                if str(exc) != "load" or report["status"] != "day":
                    raise
                report["gaps"] += 1
                streak += 1
                report["reader_errors"].append(dict(at=int(time.time()), window=report["windows"],
                                                    stage=load.data["recent"][-1]["phase"], cause="load"))
                if streak >= 3 or report["gaps"] >= MAX_GAPS:
                    raise
                book = reader = previous = monitor = None
                cooldown()
            except (ValueError, OSError, OverflowError) as exc:
                # A netlink loss requires a new socket and baseline. No extrapolation.
                report["gaps"] += 1
                streak += 1
                report["last_error"] = type(exc).__name__
                stage = getattr(reader, "stage", "start")
                report["reader_errors"].append(dict(at=int(time.time()), window=report["windows"],
                                                    stage=stage, cause=failure_code(exc)))
                if stage in ("account", "scope"):
                    raise guard.Halt("reader") from None
                if report["status"] == "trial" and report["windows"] >= TRIAL:
                    raise guard.Halt("trial_incomplete") from None
                if streak >= 3 or report["gaps"] >= MAX_GAPS:
                    raise guard.Halt("reader") from None
                save()
                time.sleep(2 * streak)
                check(True)
        dns_check(report)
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
            if (not baseline["flows"] or baseline["missing"] or
                    any(o.sock is None for o in reader.observers.values())):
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
