#!/opt/bin/python3
"""One-shot diagnostic attached to the existing conntrack reader. No byte writer."""
import os
import runpy
import select
import socket
import stat
import struct
import sys
import time

ROOT = "/tmp/ghostroute-tcp-shadow"
HERE = os.path.dirname(__file__)
PLAN = ROOT + "/plan"
MAX_RECORDS = 512
SLOT = 300


def module(name):
    path = os.path.join(HERE, name)
    info = os.lstat(path)
    if not stat.S_ISREG(info.st_mode) or info.st_uid or info.st_mode & 0o022:
        raise ValueError("untrusted helper")
    return runpy.run_path(path)


def storage_errors():
    dev = os.stat("/opt").st_dev
    path = os.path.realpath("/sys/dev/block/%d:%d" % (os.major(dev), os.minor(dev)))
    with open("/sys/fs/ext4/" + os.path.basename(path) + "/errors_count") as f:
        return int(f.read(32))


def parse_plan(data):
    start, count, errors = map(int, data.split())
    if not (start > 0 and start % SLOT == 60 and 1 <= count <= 24 and errors >= 0):
        raise ValueError("bad plan")
    return start, start + count * SLOT, errors


def schedule(data, epoch, uptime):
    if not data.startswith((b"names ", b"cycle ", b"paired ", b"native ")):
        return (*parse_plan(data), "tcp")
    kind, first, count, errors, boot = data.split()
    rotating = kind in (b"cycle", b"paired", b"native")
    lengths = {b"native": (b"12", b"288"), b"paired": (b"288",),
               b"cycle": (b"60", b"288"), b"names": (b"48",)}
    if kind == b"native" and errors != b"0":
        raise ValueError("invalid native schedule")
    if count not in lengths[kind] or not all(n.isdigit() for n in (first, errors, boot)):
        raise ValueError("invalid pilot")
    start, _, faults = parse_plan(first + b" 24 " + errors)
    offset = epoch - start
    duration = int(count) * SLOT
    if not (0 <= offset < duration and offset % SLOT == 0 and
            abs(uptime - int(boot) - offset) <= 5):
        raise ValueError("outside pilot")
    if kind == b"native":
        return start, start + duration, faults, "tcp"
    if kind == b"paired":
        return start, start + duration, faults, ("dns", "tcp")[offset // SLOT % 2]
    if rotating:
        return start, start + duration, faults, ("udp", "tcp", "dns", "udp", "tcp")[offset // SLOT % 5]
    return start, start + duration, faults, "udp" if offset < 24 * SLOT else "tcp"


def unchanged(plan):
    info = os.lstat(PLAN)
    return (os.path.samestat(plan, info) and info.st_ctime_ns == plan.st_ctime_ns and
            info.st_mtime_ns == plan.st_mtime_ns and info.st_size == plan.st_size)


def matched(flows, observations, leases, final, epoch, end, protocol="tcp", *, owners=False):
    import hashlib

    # The key includes the client port, kernel ID and witnessed birth.
    # Neither the local port nor a kernel ID leaves the router.
    matches = {}
    conflicts = set()
    for at, client, remote, port, proto, sport, name, source in observations:
        key = (client, remote, port, proto, sport)
        flow = flows.get(key)
        if (proto != protocol or protocol not in ("tcp", "udp") or
                (proto == "udp" and (source != "quic" or port != 443 or at < epoch)) or
                (proto == "tcp" and source not in ("tls", "clash")) or not flow or flow[0] not in ("open", "close")
                or client not in leases or final.get(client) != leases[client]):
            continue
        ident, born = flow[1:3]
        if not (epoch <= born <= end and epoch <= at <= end and abs(at - born) <= 3):
            continue
        if source == "clash" and at < born:
            continue
        stream = hashlib.sha256("|".join(map(str, (*key, ident, born))).encode("ascii")).hexdigest()[:16]
        proof = hashlib.sha256("|".join(map(str, (*key[:4], stream, born))).encode("ascii")).hexdigest()
        old = matches.get(stream)
        if old:
            if old["host"] != name or old["proof"] != proof:
                conflicts.add(stream)
            elif old["source"] != source:
                old["source"] = "both"
                if source == "tls":
                    old["at"] = at
        else:
            matches[stream] = dict(key=stream, born=born, at=at, host=name, source=source, proof=proof)
            if owners:
                lease_digest = hashlib.sha256(f"{epoch}|{client}|".encode("ascii") + leases[client])
                matches[stream]["lease"] = lease_digest.hexdigest()
    return [r for k, r in matches.items() if k not in conflicts], len(conflicts)


def release_pages(dns):
    # The listener has just compiled the optional helpers. Return unused libc
    # pages once, before sampling pressure. Some Entware builds lack this API.
    try:
        trim = dns["ctypes"].CDLL(None).malloc_trim
        trim.argtypes = [dns["ctypes"].c_size_t]
        trim(0)
    except (KeyError, AttributeError, OSError):
        pass


class Trial:
    def __init__(self, epoch, finish, errors, dns, plan):
        self.epoch, self.finish_at, self.errors, self.dns, self.plan = epoch, finish, errors, dns, plan
        self.protocol = "tcp"
        self.mail_tls = False
        self.primary = False
        self.native = None
        self.sock = None
        self.records = set()
        self.status = dict(version=1, epoch=epoch, starts=0, records=[], status="skipped", reason="unavailable",
                           packets=0, min_ram_kib=0, peak_rss_kib=0, max_iowait_pct=0, api_reads=0)
        self.active = False
        self.clock = time.monotonic()
        self.wall = time.time()
        self.previous = None
        self.waits = [0] * len(dns["IOWAIT_LIMITS"])
        self.admitted = False
        self.start_s = self.cut_s = 0
        self.low_since = None
        self.allowed = None

    def stop(self, reason):
        self.status.update(status="stopped" if self.admitted else "skipped", reason=reason)
        self.active = False
        if self.sock is not None:
            self.sock.close()
            self.sock = None
        if self.primary and self.cut_s and reason in ("memory", "iowait"):
            # Retain only observations sealed while the socket was healthy.
            self.records = {r for r in self.records if r[0] < self.epoch + self.cut_s}
        else:
            self.records.clear()
        # The parent can carry on for several minutes. Retain the leases for
        # start counts, release the optional parsers and pending packets now.
        self.hosts = self.quic = self.tcp = self.selected = None
        self.allowed = self.dns = None

    def guard(self, force=False):
        if self.dns is None:
            return False
        now = time.monotonic()
        if self.previous and not force and now - self.previous[0] < 1:
            return True
        ram, swap, rss, load, total, wait = self.dns["guard_resources"]()
        row = self.status
        if self.mail_tls:
            row.setdefault("entry_ram_kib", ram)
            row["exit_ram_kib"] = ram
        row["min_ram_kib"] = min(row["min_ram_kib"] or ram, ram)
        row["peak_rss_kib"] = max(row["peak_rss_kib"], rss)
        reason = None
        if abs(time.time() - self.wall - (now - self.clock)) > 3:
            reason = "clock"
        elif (not os.path.exists(PLAN) or os.path.lexists(ROOT + "/stop") or not unchanged(self.plan)
              or os.path.lexists("/tmp/ghostroute-name-v2") or (self.allowed and not self.allowed())):
            reason = "disabled"
        elif swap or load > 6:
            reason = "load"
        elif rss > 32 * 1024:
            reason = "rss_limit"
        elif not self.primary and not self.previous and ram < 180 * 1024:
            reason = "start_memory"
        elif ram < 150 * 1024:
            reason = "memory"
        elif self.primary and not self.admitted and (now - self.clock >= 10 or time.time() >= self.epoch + 25):
            # Leave netlink running without opening a late or unprovable TLS span.
            reason = "iowait" if row["max_iowait_pct"] >= 10 else "start_memory"
        elif ram < 180 * 1024:
            if self.low_since is None:
                self.low_since = now
            elif now - self.low_since >= (5 if time.time() >= self.epoch + 280 else 10):
                reason = "memory"
        else:
            self.low_since = None
        if self.previous and not reason:
            before, ticks, waiting = self.previous
            elapsed = now - before
            if elapsed >= 1:
                if not 0 <= wait - waiting <= total - ticks or total == ticks:
                    reason = "pressure"
                else:
                    rate = 100 * (wait - waiting) / (total - ticks)
                    row["max_iowait_pct"] = max(row["max_iowait_pct"], round(rate))
                    if not self.admitted and rate < 10 and ram >= 180 * 1024:
                        self.capture()
                        if not self.active:
                            return False
                    for i, (pct, seconds, late) in enumerate(self.dns["IOWAIT_LIMITS"]):
                        self.waits[i] = self.waits[i] + elapsed if rate >= pct else 0
                        if self.waits[i] >= (late if time.time() >= self.epoch + 280 else seconds):
                            reason = "iowait"
        if reason:
            self.stop(reason)
            return False
        if self.primary and self.admitted:
            offset = int(time.time()) - self.epoch
            boundary = offset // 30 * 30
            if offset < self.cut_s:
                self.stop("clock")
                return False
            if self.cut_s < boundary <= 270 and offset < boundary + 3:
                # The kernel clears this counter at each read. A single
                # failed segment invalidates the slot, including its prefix.
                if struct.unpack("=II", self.sock.getsockopt(263, 6, 8))[1]:
                    self.stop("kernel_drops")
                    return False
                self.cut_s = boundary
        self.previous = now, total, wait
        return True

    def begin(self):
        if not self.guard():
            return
        if storage_errors() != self.errors:
            return self.stop("storage")
        # Wait for a measured interval without sleeping in the event listener.
        self.active = True

    def capture(self):
        self.leases = self.dns["read_leases"](int(self.wall), SLOT)
        if not self.leases:
            self.stop("no_leases")
            return
        self.hosts = module("lan-flow-hosts.py")
        udp = self.protocol == "udp"
        if udp:
            self.selected = module("lan-name-v2.py")["selected_clients"]
            chosen = self.selected()
            self.leases = {ip: mac for ip, mac in self.leases.items() if ip in chosen}
            if not self.leases:
                self.stop("no_selected_lease")
                return
            self.quic = module("lan-quic-initial.py")["InitialReader"]()
        else:
            self.tcp = self.hosts["TcpHellos"]()
        self.sock = socket.socket(socket.AF_PACKET, socket.SOCK_DGRAM, 0)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 64 * 1024)
        if udp:
            self.hosts["hello_filter"](self.sock, True, selected=self.leases, https_only=True)
        else:
            self.hosts["hello_filter"](self.sock, mail_tls=self.mail_tls)
        self.sock.bind(("br0", 0x0800))
        self.sock.setblocking(False)
        self.start_s = int(time.time()) - self.epoch + 1
        if self.primary and not 1 <= self.start_s <= 25:
            self.stop("timeout")
            return
        self.admitted = True

    def ready(self, netlink, timeout):
        try:
            if not self.guard():
                return False
            if not self.active:
                return False
            if not self.admitted:
                if time.monotonic() - self.clock > 10:
                    self.stop("iowait" if self.status["max_iowait_pct"] >= 10 else "start_memory")
                    return False
                return bool(select.select([netlink], [], [], timeout)[0])
            readable, _, _ = select.select([netlink, self.sock], [], [], timeout)
            if netlink in readable:
                return True
            if self.sock in readable:
                packet, addr = self.sock.recvfrom(80 + self.hosts["MAX_HELLO"] + 5 * self.hosts["MAX_PARTS"])
                self.status["packets"] += 1
                if self.status["packets"] > 4096:
                    self.stop("packet_limit")
                    return False
                if (len(packet) >= 20 and addr[2] != 4
                        and self.leases.get(socket.inet_ntoa(packet[12:16])) == addr[4]):
                    udp = self.protocol == "udp"
                    if (udp and packet[9] == 17 and packet[22:24] == b"\x01\xbb") or (not udp and packet[9] == 6):
                        options = {"quic": self.quic} if udp else {"tcp": self.tcp, "mail_tls": self.mail_tls}
                        event = self.hosts["host_event"](packet, self.leases, int(time.time()), **options)
                        if event:
                            self.records.add((*event, "quic" if udp else "tls"))
            if len(self.records) > MAX_RECORDS:
                self.stop("event_limit")
                return False
            if self.protocol == "udp":
                self.quic.expire()
                return False
            if self.tcp.pending:
                self.tcp.expire()
            if self.tcp.changed:
                self.hosts["hello_filter"](self.sock, pending=self.tcp.pending, mail_tls=self.mail_tls)
                self.tcp.changed = False
        except Exception:
            self.stop("unavailable")
        return False

    def finish(self, flows, end):
        try:
            self.finish_names(flows, end)
        finally:
            if self.native is not None:
                try:
                    self.native.finish()
                finally:
                    self.native.close()

    def finish_prefix(self, flows, end):
        if (not self.records or not self.native or not 1 <= self.start_s <= 25
                or self.status["reason"] not in ("memory", "iowait")
                or not self.epoch + 290 <= end < self.epoch + SLOT
                or storage_errors() != self.errors
                or os.path.lexists(self.native.dns["FACTS"] + "/dns.partial.disabled")):
            return
        self.native.verify()
        self.native.guard.check(force=True)
        final = self.native.dns["read_leases"](int(end), 0)
        records, conflicts = matched(flows, self.records, self.leases, final, self.epoch,
                                     self.epoch + self.cut_s - 1, owners=True)
        # Keep the entire +/-3s matching tolerance inside the verified span.
        records = [row for row in records if self.epoch + self.start_s + 3 <= row["born"]
                   < self.epoch + self.cut_s - 3]
        if records:
            self.native.guard.check(force=True)
            self.status.update(status="partial", records=records, conflicts=conflicts,
                               start_s=self.start_s, cut_s=self.cut_s)

    def finish_names(self, flows, end):
        import json

        # Runs only after the parent has atomically published its normal batch.
        try:
            if self.active and not self.admitted:
                self.stop("timeout")
            if self.active and self.guard(force=True):
                _, drops = struct.unpack("=II", self.sock.getsockopt(263, 6, 8))
                self.sock.close()
                self.sock = None
                if drops:
                    self.stop("kernel_drops")
                elif not self.epoch + 290 <= end < self.epoch + SLOT:
                    self.stop("timeout")
                elif storage_errors() != self.errors:
                    self.stop("storage")
                else:
                    # The optional read must never stall netlink accounting.
                    # A final snapshot misses short flows, so report its hits separately.
                    config = ROOT + "/clash.json"
                    if (self.protocol == "tcp" and not self.mail_tls and os.path.exists(config) and self.status["min_ram_kib"] >= 200 * 1024
                            and time.time() < self.epoch + 297):
                        fetch = module("lan-clash-names.py")["fetch"]
                        self.status["api_reads"] = 1
                        for event in fetch(config, self.leases, time.time()):
                            self.records.add((*event, "clash"))
                            if len(self.records) > MAX_RECORDS:
                                self.stop("event_limit")
                                break
                    final = self.dns["read_leases"](int(end), 0) if self.active else {}
                    if self.protocol == "udp":
                        chosen = self.selected()
                        final = {ip: mac for ip, mac in final.items() if ip in chosen}
                    if self.active and self.guard(force=True):
                        records, conflicts = matched(flows, self.records, self.leases, final, self.epoch, int(end), self.protocol, owners=self.primary)
                        self.status.update(status="complete", reason="ok", records=records, conflicts=conflicts)
            if self.primary and not self.active and self.cut_s:
                self.finish_prefix(flows, end)
            self.status["starts"] = sum(1 for k, f in flows.items() if k[3] == self.protocol and (self.protocol != "udp" or
                                         (k[0] in getattr(self, "leases", {}) and k[2] == 443)) and f and f[0] in ("open", "close"))
            body = json.dumps(self.status, separators=(",", ":")).encode("ascii") + b"\n"
            if (len(body) > 256 * 1024 or time.time() >= self.epoch + SLOT
                    or (self.native is not None and not self.native.active())):
                return
            path = ROOT + "/" + str(self.epoch) + ".json"
            with open(path + ".tmp", "xb", opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW, 0o600)) as f:
                f.write(body)
            os.replace(path + ".tmp", path)
            if not self.primary and self.epoch + SLOT >= self.finish_at and unchanged(self.plan):
                os.replace(PLAN, ROOT + "/expired")
        except Exception:
            # Missing is a separate outcome. Never emit a partial record.
            return


def paused(data, epoch):
    start, end = map(int, data.split())
    if start <= 0 or start % SLOT != 60 or end - start != 3 * SLOT:
        raise ValueError("invalid pause")
    return start <= epoch < end


def start_trial(start):
    # Avoid compiling the optional reader for a stopped plan. Recheck
    # after authenticating the plan in case it changed during loading.
    if os.path.lexists(ROOT + "/stop"):
        return
    dns = module("lan-dns-answers.py")
    os.close(dns["directory_fd"](ROOT))
    data, info = dns["read_private"](PLAN, 96)
    if len(data) != info.st_size:
        return
    epoch = int(start) - (int(start) - 60) % SLOT
    first, end, errors, protocol = schedule(data, epoch, time.clock_gettime(time.CLOCK_BOOTTIME) - (time.time() - epoch)
                                           if data.startswith((b"names ", b"cycle ", b"paired ", b"native ")) else 0)
    if protocol == "dns":
        return
    if epoch >= end:
        os.replace(PLAN, ROOT + "/expired")
        return
    if epoch < first or start > epoch + 30 or os.path.lexists(ROOT + "/stop"):
        return
    if any(os.path.lexists(p) for p in ("/tmp/ghostroute-name-v2", "/tmp/ghostroute-name-trial")):
        return
    if os.path.lexists(ROOT + "/" + str(epoch) + ".json"):
        return
    trial = Trial(epoch, end, errors, dns, info)
    trial.protocol = protocol
    trial.primary = data.startswith(b"native ")
    trial.mail_tls = trial.primary or data.startswith(b"paired ")
    policy = dns["GuardedDNS"](epoch)

    def enabled():
        try:
            policy.configuration()
            return True
        except dns["GuardStopped"]:
            return False

    trial.allowed = enabled
    if trial.primary:
        # Keep a single interpreter. Even if the TLS socket is stopped, the
        # DNS worker and its independent pressure checks remain available.
        if os.path.lexists(ROOT + "/pause"):
            marker, _ = dns["read_private"](ROOT + "/pause", 32)
            if paused(marker, epoch):
                return
        beat, _ = dns["read_private"](ROOT + "/alive", 32)
        if not 0 <= time.clock_gettime(time.CLOCK_BOOTTIME) - int(beat) <= 45:
            return
        source = ROOT + "/lan-native-day.py"
        if not dns["private_info"](os.lstat(source)):
            return
        trial.native = runpy.run_path(source)["NativeDNS"](epoch, dns, info)
        try:
            release_pages(dns)
            trial.native.start()
        except Exception:
            trial.native.close()
            return
    try:
        trial.begin()
    except Exception:
        trial.stop("unsupported")
    return trial


def arm(dns, now, slots, expected_errors):
    # Keep one full poll for setup if the operator arrives near the boundary.
    first = now + 30
    first += (60 - first) % SLOT
    payload = ("%d %d %d\n" % (first, slots, expected_errors)).encode("ascii")
    first, end, errors = parse_plan(payload)
    if os.path.lexists(ROOT) or os.path.lexists("/tmp/ghostroute-name-v2"):
        raise ValueError("observer conflict")
    dns["GuardedDNS"](first).configuration()
    ram, swap, _, load, _, _ = dns["guard_resources"]()
    if swap or ram < 180 * 1024 or load > 6 or storage_errors() != errors:
        raise ValueError("admission")
    os.mkdir(ROOT, 0o700)
    os.close(dns["directory_fd"](ROOT))
    with open(PLAN, "xb", opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW, 0o600)) as f:
        f.write(payload)
    return dict(first=first, end=end, slots=slots)


def journal(dns, now):
    """Include skipped edges, and keep the next poll's receipt separate."""
    import json

    os.close(dns["directory_fd"](ROOT))
    plan = PLAN if os.path.lexists(PLAN) else ROOT + "/expired"
    payload, info = dns["read_private"](plan, 96)
    if len(payload) != info.st_size:
        raise ValueError("oversized plan")
    first, end, _ = parse_plan(payload)
    history, info = dns["read_private"](dns["STATE"] + "/" + dns["GUARD_HISTORY"], 131072)
    if len(history) != info.st_size:
        raise ValueError("oversized history")
    receipts = {}
    for line in history.splitlines():
        item = json.loads(line)
        epoch = item["epoch"]
        if first < epoch <= end:
            if epoch in receipts:
                raise ValueError("duplicate receipt")
            receipts[epoch] = item.get("handoff")
    for epoch in range(first, min(end, now - SLOT - 29), SLOT):
        try:
            raw, info = dns["read_private"](ROOT + "/" + str(epoch) + ".json", 256 * 1024)
            row = json.loads(raw)
            if len(raw) != info.st_size or row["epoch"] != epoch:
                raise ValueError("wrong receipt")
        except FileNotFoundError:
            row = dict(version=1, epoch=epoch, starts=0, status="skipped", reason="missed", records=[])
        receipt = receipts.get(epoch + SLOT)
        if receipt is not None:
            row.update(handoff_facts=receipt["facts"], input_capped=receipt["input_capped"],
                       dropped_groups=receipt["dropped_groups"])
        yield row


def main(args):
    import json

    os.umask(0o077)
    if os.geteuid() or sys.platform != "linux" or "GHOSTROUTE_LAB_STATE" in os.environ:
        return 1
    dns = module("lan-dns-answers.py")
    now = int(time.time())
    if len(args) == 3 and args[0] == "arm":
        print(json.dumps(arm(dns, now, int(args[1]), int(args[2]))))
    elif args == ["export"] and not sys.stdout.isatty():
        for row in journal(dns, now):
            print(json.dumps(row, separators=(",", ":")))
    else:
        return 2
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1:]))
    except Exception:
        raise SystemExit("TCP trial unavailable") from None
