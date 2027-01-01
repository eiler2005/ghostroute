"""Temporary DNS primary. Imported only by the already running event listener."""
import fcntl
import os
import signal
import stat
import time

ROOT = "/tmp/ghostroute-native-dns"
SHADOW = "/tmp/ghostroute-tcp-shadow"
LEASES = "/var/lib/misc/dnsmasq.leases"
BINARY = ROOT + "/dns-shadow"


def load_batch(src, count, epoch, leases, check):
    import ipaddress
    import re

    if type(count) is not int or not 0 <= count <= 6000:
        raise ValueError("count")
    rows = set()
    previous = None
    for index in range(count):
        if not index % 64:
            check()
        line = src.readline(321)
        if len(line) > 320 or not line.endswith(b"\n"):
            raise ValueError("truncated")
        ts, client, remote, name, ttl = line[:-1].decode("ascii").split("|")
        if (not ts.isdigit() or len(ts) > 10 or not epoch <= int(ts) < epoch + 291
                or not ttl.isdigit() or len(ttl) > 3 or int(ttl) > 600 or client not in leases
                or len(name) > 253 or "." not in name or not name.rsplit(".", 1)[1][:1].isalpha()
                or not all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", part)
                           for part in name.split("."))):
            raise ValueError("bad row")
        address = ipaddress.IPv4Address(remote)
        key = int(ts), client, remote, name
        if not address.is_global or address.is_multicast or (previous and key <= previous):
            raise ValueError("destination or order")
        previous = key
        rows.add((*key, int(ttl)))
    if src.read(1):
        raise ValueError("unaccounted data")
    return rows


def receipt(line, epoch):
    if not line.endswith(b"\n") or line.count(b"\n") != 1 or len(line) > 128:
        raise ValueError("missing receipt")
    stamp, reason, *numbers = line.decode("ascii").split()
    if (stamp != str(epoch) or len(numbers) != 4 or
            not all(v.isdigit() and len(v) <= 10 for v in numbers)):
        raise ValueError("bad receipt")
    n, ram, peak, wait = map(int, numbers)
    if wait > 100 or peak > 6144 or (not ram and reason not in ("no_leases", "capture_limit", "observer_error")):
        raise ValueError("invalid resource counters")
    if reason == "complete":
        if not (0 <= n <= 6000 and ram >= 150 * 1024 and 0 < peak <= 5120 and wait <= 100):
            raise ValueError("unsafe capture")
    elif n or reason not in ("start_memory", "memory", "load", "rss_limit", "iowait",
                             "kernel_drops", "no_leases", "capture_limit", "observer_error"):
        raise ValueError("capture failed")
    return reason, n, ram, peak, wait


def native_result(line, epoch, diagnostics=None):
    if b" diag " in line:
        header, _, tail = line.partition(b" diag ")
        status = receipt(header + b"\n", epoch)
        fields = tail.split()
        if (len(line) > 128 or not line.endswith(b"\n") or line.count(b"\n") != 1
                or status[0] != "observer_error" or len(fields) != 3
                or fields[0] not in (b"0", b"3", b"6", b"7")
                or fields[1] not in (b"setup", b"capture", b"checkpoint", b"publish",
                                     b"deadline", b"disabled", b"clock", b"storage")
                or not fields[2].isdigit() or len(fields[2]) > 3 or int(fields[2]) >= 298):
            raise ValueError("diagnostic receipt")
        code, stage, end = fields
        if ((code == b"0") != (stage in (b"deadline", b"disabled", b"clock", b"storage"))
                or (stage in (b"checkpoint", b"publish") and code != b"6")):
            raise ValueError("diagnostic stage")
        if diagnostics is not None:
            diagnostics.update(dns_code=int(code), dns_stage=stage.decode("ascii"), dns_end_s=int(end))
        return status, None
    header, marker, tail = line.partition(b" cut ")
    if not marker:
        return receipt(line, epoch), None
    status = receipt(header + b"\n", epoch)
    fields = tail.split()
    if (len(line) > 128 or not line.endswith(b"\n") or line.count(b"\n") != 1
            or status[0] not in ("memory", "iowait") or not 0 < status[3] <= 5120
            or status[4] > 100 or len(fields) != 6
            or any(not v.isdigit() or len(v) > 20 for v in fields)):
        raise ValueError("cut receipt")
    start, end, rows, inode, size, stamp = map(int, fields)
    if (not 1 <= start <= 25 or end not in range(30, 271, 30) or not 1 <= rows <= 1024
            or not inode or not 0 < size <= rows * 320 or not epoch + end <= stamp // 10**9 < epoch + end + 3):
        raise ValueError("cut bounds")
    return status, (start, end, rows, inode, size, stamp)


def version(info):
    return info.st_dev, info.st_ino, info.st_mtime_ns, info.st_ctime_ns, info.st_size


LEASE_LIMIT = 256 * 1024


def read_generation():
    """Never combine two generations when dnsmasq rewrites the file."""
    with open(LEASES, "rb", opener=lambda name, flags: os.open(
            name, flags | os.O_NOFOLLOW | os.O_NONBLOCK)) as source:
        before = os.fstat(source.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > LEASE_LIMIT:
            raise ValueError("leases")
        data = source.read(LEASE_LIMIT + 1)
        if (len(data) != before.st_size or version(os.fstat(source.fileno())) != version(before)
                or version(os.lstat(LEASES)) != version(before)):
            raise ValueError("unstable leases")
    return data


def lease_snapshot(slot):
    """Both parsers use the same unlinked, read-only tmpfs file for this slot."""
    data = read_generation()
    path = slot + "/leases"
    with open(path, "xb", opener=lambda name, flags: os.open(name, flags, 0o600)) as dst:
        try:
            dst.write(data)
            dst.flush()
            return open(path, encoding="ascii", errors="replace")
        finally:
            os.unlink(path)


def live_owners(dns, now):
    # A renewal between snapshots is normal. A torn final read is not proof.
    import io
    with io.BytesIO(read_generation()) as raw:
        lines = (row.decode("ascii", errors="replace") for row in raw)
        return dns["lease_map"](lines, now, 0)


class NativeDNS:
    """The native process sees the same open lease generation as the parent."""
    pid = None
    pipe = None
    src = None

    def __init__(self, epoch, dns, plan):
        self.epoch, self.dns, self.plan = epoch, dns, plan
        self.slot = ROOT + "/" + str(epoch)
        self.tsv = self.slot + "/lan-dns-shadow.tsv"
        self.guard = dns["GuardedDNS"](epoch)

    def active(self):
        try:
            current = os.lstat(SHADOW + "/plan")
        except OSError:
            return False
        return (version(self.plan) == version(current)
                and not os.path.lexists(SHADOW + "/stop") and not os.path.lexists(ROOT + "/stop"))

    def verify(self):
        self.guard.configuration()
        if not self.active():
            raise ValueError("inactive")

    def start(self):
        dns = self.dns
        self.verify()
        self.guard.confirm_facts()
        os.close(dns["directory_fd"](ROOT))
        binary = os.lstat(BINARY)
        if binary.st_uid or binary.st_mode != (stat.S_IFREG | 0o700) or binary.st_nlink != 1:
            raise ValueError("binary")
        os.mkdir(self.slot, 0o700)
        self.created = True
        self.src = lease_snapshot(self.slot)
        self.generation = version(os.fstat(self.src.fileno()))
        self.leases = dns["lease_map"](self.src, self.epoch, 291)
        self.pipe, write = os.pipe()
        try:
            # stdout is one bounded status line. The leases must stay open in
            # the parent until publication. Its other fds are close-on-exec.
            actions = [(os.POSIX_SPAWN_DUP2, self.src.fileno(), 3),
                       (os.POSIX_SPAWN_DUP2, write, 1)]
            self.pid = os.posix_spawn(BINARY, [BINARY, "--primary"], {"LC_ALL": "C"},
                                      file_actions=actions)
        finally:
            os.close(write)
        self.guard.row["start_s"] = int(time.time()) - self.epoch
        self.guard.row["dns_stage"] = "wait"

    def prefix(self, path, cut):
        # Only the existing event listener may turn the sealed, private
        # snapshot into the normal lease-bound marker after pressure clears.
        dns, guard = self.dns, self.guard
        start, end, count, inode, size, stamp = cut
        if os.path.lexists(dns["FACTS"] + "/dns.partial.disabled") or os.path.lexists(dns["NAME_V2"]):
            return
        saved = self.slot + "/cut"
        with open(saved, "rb", opener=dns["private_file"]) as f:
            info = os.fstat(f.fileno())
            if not dns["private_info"](info) or (info.st_ino, info.st_size, info.st_mtime_ns) != (inode, size, stamp):
                raise ValueError("unsealed cut")
            rows = load_batch(f, count, self.epoch, self.leases, guard.check)
            if (version(os.lstat(saved)) != version(info)
                    or any(not self.epoch + start <= row[0] < self.epoch + end for row in rows)):
                raise ValueError("changed cut")
        final = live_owners(dns, int(time.time()))
        stable = {ip: mac for ip, mac in self.leases.items() if final.get(ip) == mac}
        clients = {row[1] for row in rows}
        if not clients <= stable.keys():
            rows = {row for row in rows if row[1] in stable}
            if not rows:
                return
            clients = {row[1] for row in rows}
            count = len(rows)
        positive = sum(row[4] > 0 for row in rows)
        prefix = dns["STATE"] + "/lan-dns-prefix.tsv"
        signature = dns["evidence_signature"]
        if signature(prefix) is not None:
            return
        signature(prefix + ".lock")
        if guard.batch:
            if not guard.previous_complete or signature(path) != guard.batch:
                return
            with open(path + ".lock", "rb", opener=dns["private_file"]) as marker:
                dns["carry_batch"](path, marker, rows, self.epoch + start, stable, guard.check, limit=1024)
            if len(rows) > 1024:
                return
        self.verify()
        guard.check(force=True)
        dns["publish"](prefix, rows, self.epoch + start, stable, guard.check, prefix=True)
        guard.prefix_pair = [signature(prefix), signature(prefix + ".lock")]
        guard.row.update(start_s=start, cut_s=end, prefix=dict(end_s=end, clients=len(clients),
                         positive=positive, zero=count - positive))

    def capture(self, path):
        dns = self.dns
        self.verify()
        self.guard.row["dns_stage"] = "wait"
        if not self.pid or not self.epoch + 291 <= time.time() < self.epoch + 298:
            raise ValueError("incomplete")
        done, status = os.waitpid(self.pid, os.WNOHANG)
        if not done:
            raise ValueError("late")
        self.pid = None
        if status:
            raise ValueError("native reader")
        os.set_blocking(self.pipe, False)
        self.guard.row["dns_stage"] = "receipt"
        result, cut = native_result(os.read(self.pipe, 129), self.epoch, self.guard.row)
        reason, count, ram, peak, wait = result
        guard = self.guard
        previous = guard.row["min_ram_kib"]
        guard.row.update(dns_origin=reason, native_min_kib=ram, native_rss_kib=peak,
                         max_iowait_pct=max(guard.row["max_iowait_pct"], wait))
        if ram:
            guard.row["min_ram_kib"] = min(previous, ram) if previous is not None else ram
        if reason != "complete" and not cut:
            raise dns["GuardStopped"](reason)
        guard.row["dns_stage"] = "verify"
        guard.check(force=True)
        if version(os.fstat(self.src.fileno())) != self.generation:
            raise ValueError("leases changed in place")
        if cut:
            guard.row["dns_stage"] = "prefix"
            self.prefix(path, cut)
            raise dns["GuardStopped"](reason)
        with open(self.tsv, "rb", opener=dns["private_file"]) as f:
            info = os.fstat(f.fileno())
            if not dns["private_info"](info) or not self.epoch + 291 <= info.st_mtime < self.epoch + 294:
                raise ValueError("stale capture")
            rows = load_batch(f, count, self.epoch, self.leases, guard.check)
        now = int(time.time())
        final = live_owners(dns, now)
        self.verify()
        guard.check(force=True)
        guard.row["dns_stage"] = "handoff"
        return dns["publish_observations"](path, rows, self.epoch, now, self.leases, final,
                                           guard.check, guard.prepare_commit)

    def close(self):
        if self.pid:
            try:
                if not os.waitpid(self.pid, os.WNOHANG)[0]:
                    os.kill(self.pid, signal.SIGKILL)
                    # Never hold the baseline lock waiting for a stalled
                    # worker. The listener exits after this handoff.
                    os.waitpid(self.pid, os.WNOHANG)
            except (ChildProcessError, ProcessLookupError):
                pass
            self.pid = None
        if self.pipe is not None:
            os.close(self.pipe)
            self.pipe = None
        if self.src:
            self.src.close()
        if self.created:
            self.created = False
            for path in (self.tsv, self.tsv + ".tmp", self.slot + "/cut", self.slot + "/cut.tmp"):
                try:
                    os.unlink(path)
                except FileNotFoundError:
                    pass
            try:
                os.rmdir(self.slot)
            except FileNotFoundError:
                pass  # The supervisor already removed this slot on rollback.

    created = False

    def finish(self):
        # The child has a hard deadline before the listener finishes. Do not
        # wait on an incomplete capture under the production publisher lock.
        lock = self.dns["directory_fd"](self.dns["STATE"])
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            # A retired listener can still finish its netlink slot. Do not
            # let it open the publisher or replace the restored DNS receipt.
            if not self.active():
                return
            self.guard.capture = self.capture
            self.guard.run()
        finally:
            os.close(lock)
