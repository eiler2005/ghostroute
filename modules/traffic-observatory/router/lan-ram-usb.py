"""One optional, bounded aggregate on the USB backing Entware. No raw events."""
import hashlib
import json
import mmap
import os
from pathlib import Path
import resource
import signal
import stat
import time

NAME = ".ghostroute-pilot-v1"
IO_NAME = ".ghostroute-io-v1"
LIMIT = 65536
INTERVAL = 600
TIMEOUT = 15
STAGES = ("prepare", "file_sync", "rename", "directory_sync", "synced")
BYTES = ("measured", "up", "down", "tcp", "udp", "dns", "named", "app_named",
         "app", "unnamed_udp", "full_vps", "full_vps_named", "full_vps_app")
COUNTERS = ("start", "sample_start", "sample_end", "observed_s", "windows", "gaps",
            "missing", "wan_windows", "wan_tx", "wan_rx")


def sample(fd=None):
    """Use the whole parent disk once. A session is local to this boot and mount."""
    s = os.stat("/opt") if fd is None else os.fstat(fd)
    key = '%d:%d' % (os.major(s.st_dev), os.minor(s.st_dev))
    mount, = [line.split() for line in Path('/proc/self/mountinfo').read_text().splitlines()
              if line.split()[2:4] == [key, '/']]
    if mount[mount.index('-') + 1] != 'ext4' or 'rw' not in mount[5].split(','):
        raise ValueError()
    volume = Path('/sys/dev/block', key).resolve(strict=True)
    disk = volume.parent if (volume / 'partition').exists() else volume
    # Legacy sysfs can keep the disk under /sys/block with a separate bus link.
    if not any((p / 'subsystem').resolve().name == 'usb'
               for p in (disk / 'device').resolve(strict=True).parents):
        raise ValueError()
    boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    if not boot:
        raise ValueError()
    marker = '|'.join([boot, mount[0], key, str(volume), str(volume.stat().st_ino)])
    counts = list(map(int, (disk / 'stat').read_text().split()))
    if len(counts) < 11:
        raise ValueError()
    return dict(session=hashlib.sha256(marker.encode()).hexdigest(),
                epoch=int(time.time()), uptime=int(time.monotonic()), reads=counts[0],
                read_sectors=counts[2], writes=counts[4],
                sectors=counts[6], flushes=counts[15] if len(counts) >= 17 else None,
                errors=int(Path('/sys/fs/ext4', volume.name, 'errors_count').read_text()),
                swap=len(Path('/proc/swaps').read_text().splitlines()) > 1)


def encode(record):
    return json.dumps(record, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def wrap(row):
    return encode(dict(record=row, sha256=hashlib.sha256(encode(row)).hexdigest()))


def unwrap(raw):
    if not 0 < len(raw) <= LIMIT:
        raise ValueError
    doc = json.loads(raw)
    row = doc["record"]
    if (set(doc) != {"record", "sha256"} or encode(doc) != raw or
            doc["sha256"] != hashlib.sha256(encode(row)).hexdigest()):
        raise ValueError
    return row


def pack(report):
    row = {k: report[k] for k in COUNTERS}
    row.update(schema=1, diagnostic=bool(report.get("diagnostic_only") or row["gaps"] or row["missing"]),
               bytes={k: report["bytes"].get(k, 0) for k in BYTES})
    raw = wrap(row)
    unpack(raw)
    return raw


def unpack(raw):
    row = unwrap(raw)
    if (set(row) != set(COUNTERS) | {"schema", "bytes", "diagnostic"} or
            type(row["schema"]) is not int or row["schema"] != 1 or
            type(row["diagnostic"]) is not bool or set(row["bytes"]) != set(BYTES)):
        raise ValueError
    b = row["bytes"]
    if (any(type(n) is not int or not 0 <= n < 2**64
            for n in [row[k] for k in COUNTERS] + list(b.values())) or
            not 0 < row["start"] <= row["sample_start"] < row["sample_end"] or
            not 0 < row["windows"] <= 1440 or row["windows"] % 5 or
            row["wan_windows"] > row["windows"] or
            ((row["gaps"] or row["missing"]) and not row["diagnostic"]) or
            b["up"] + b["down"] != b["measured"] or
            not b["dns"] <= b["named"] <= b["measured"] or
            not b["app_named"] <= b["app"] <= b["measured"] or b["app_named"] > b["named"] or
            b["tcp"] + b["udp"] != b["measured"] or
            b["unnamed_udp"] > min(b["udp"], b["measured"] - b["named"]) or
            b["measured"] - b["named"] - b["unnamed_udp"] > b["tcp"] or
            b["app"] - b["app_named"] > b["measured"] - b["named"] or
            b["full_vps_named"] > min(b["full_vps"], b["named"]) or
            b["full_vps_app"] > min(b["full_vps"], b["app"]) or
            b["full_vps"] - b["full_vps_named"] > b["measured"] - b["named"] or
            b["full_vps"] - b["full_vps_app"] > b["measured"] - b["app"] or
            b["full_vps"] > b["measured"]):
        raise ValueError
    return row


def verify(fd, expected=None):
    info = os.fstat(fd)
    if info.st_uid or info.st_mode & 0o022:
        raise ValueError
    row = sample(fd)
    space = os.fstatvfs(fd)
    identity = (row["session"], info.st_ino)
    if (row["errors"] or row["swap"] or space.f_bavail * space.f_frsize < 64 << 20 or
            (expected and identity != expected)):
        raise ValueError
    return identity


def existing(fd, name=NAME):
    if name not in (NAME, IO_NAME):
        raise ValueError
    try:
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return None
    if (not stat.S_ISREG(info.st_mode) or info.st_uid or info.st_nlink != 1 or
            stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > LIMIT):
        raise ValueError
    return info.st_ino


def inspect(name=NAME, decode=unpack):
    """One bounded read at startup or on explicit verification, never replay."""
    fd = os.open("/opt", os.O_DIRECTORY | os.O_RDONLY)
    try:
        identity = verify(fd)
        ino = existing(fd, name)
        try:
            os.stat(name + ".next", dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise ValueError
        previous = None
        if ino is not None:
            with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd), "rb") as src:
                previous = decode(src.read(LIMIT + 1))
        return identity, previous
    finally:
        os.close(fd)


def replace(raw, identity, name=NAME, progress=None):
    fd = os.open("/opt", os.O_DIRECTORY | os.O_RDONLY)
    created = False
    try:
        verify(fd, identity)
        existing(fd, name)
        temp = name + ".next"
        out = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        created = True
        try:
            rest = memoryview(raw)
            while rest:
                size = os.write(out, rest)
                if size <= 0:
                    raise OSError
                rest = rest[size:]
            if progress is not None:
                progress[0] = 1
            os.fsync(out)
        finally:
            os.close(out)
        if progress is not None:
            progress[0] = 2
        os.replace(temp, name, src_dir_fd=fd, dst_dir_fd=fd)
        created = False
        if progress is not None:
            progress[0] = 3
        os.fsync(fd)
        if progress is not None:
            progress[0] = 4
    finally:
        try:
            if created:
                os.unlink(temp, dir_fd=fd)
        finally:
            os.close(fd)


class Writer:
    """One asynchronous write at a time. Never block the event loop on USB."""
    name = NAME
    pack = staticmethod(pack)
    unpack = staticmethod(unpack)

    @staticmethod
    def values(row):
        return (row["bytes"], row["wan_tx"], row["wan_rx"], row["gaps"],
                row["missing"], row["diagnostic"])

    def __init__(self, start, interval=INTERVAL):
        self.identity, prior = inspect(self.name, self.unpack)
        # Anonymous shared memory survives fork. No marker file on the volume.
        self.progress = mmap.mmap(-1, 1)
        self.data = dict(attempts=0, confirmed=0, logical_bytes=0, errors=0, pending=False,
                         pressure_skips=0, unchanged=0, previous_end=prior["sample_end"] if prior else None)
        self.interval = interval
        self.due = start + self.interval
        self.deferred = False
        self.last = self.pid = self.ready = None

    @staticmethod
    def idle():
        # Do this only when a write is due. A busy queue defers it before fork.
        with open("/proc/stat") as src:
            if next((int(s.split()[1]) for s in src if s.startswith("procs_blocked ")), -1) != 0:
                return False
        dev = os.stat("/opt").st_dev
        volume = Path("/sys/dev/block", "%d:%d" % (os.major(dev), os.minor(dev))).resolve(strict=True)
        disk = volume.parent if (volume / "partition").exists() else volume
        fields = (disk / "stat").read_text().split()
        return len(fields) >= 11 and int(fields[8]) == 0

    def stage(self, report):
        if not self.data["errors"] and report["windows"] % 5 == 0:
            try:
                self.ready = self.pack(report)
            except (TypeError, ValueError, KeyError, OverflowError):
                self.fail("format")

    def fail(self, reason):
        if self.pid or self.data["pending"]:
            self.data["failed_stage"] = STAGES[self.progress[0]]
        self.data.update(errors=1, paused=reason, uncertain=True)
        self.ready = None

    def tick(self, now, safe):
        if self.pid:
            try:
                done, status = os.waitpid(self.pid, os.WNOHANG)
            except ChildProcessError:
                self.fail("wait")
                self.pid = None
                self.data["pending"] = False
                return True
            if not done:
                if now - self.sent >= TIMEOUT and not self.data["errors"]:
                    self.fail("timeout")
                    try:
                        os.kill(self.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    return True
                return False
            self.data["last_poll_ms"] = round((now - self.sent) * 1000)
            if status != 0:
                if not self.data["errors"]:
                    alarm = os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGALRM
                    self.fail("timeout" if alarm else "write")
            elif not self.data["errors"]:
                self.data["confirmed"] += 1
                self.data["logical_bytes"] += self.size
                self.data["confirmed_end"] = self.end
                self.data["confirmed_windows"] = self.windows
            self.pid = None
            self.data["pending"] = False
            return True
        if not self.ready or now < self.due or self.data["errors"]:
            return False
        row = self.unpack(self.ready)
        if row["windows"] % 10 and not self.deferred:
            return False
        try:
            safe = safe and self.idle()
        except (OSError, ValueError, IndexError):
            self.fail("device")
            return True
        if not safe:
            # No disk operation has started. Retain the newest closed aggregate
            # and check headroom at most twice a minute while the pause lasts.
            self.due = now + 30
            if self.deferred:
                return False
            self.data["pressure_skips"] += 1
            self.deferred = self.data["deferred"] = True
            return True
        self.deferred = self.data["deferred"] = False
        raw, self.ready = self.ready, None
        self.due = now + self.interval
        values = self.values(row)
        if self.last == values:
            self.data["unchanged"] += 1
            return True
        self.data["attempts"] += 1
        self.sent, self.size, self.last = now, len(raw), values
        self.windows, self.end = row["windows"], row["sample_end"]
        self.data.update(attempt_windows=self.windows, attempt_end=self.end)
        self.progress[0] = 0
        try:
            self.pid = os.fork()
        except OSError:
            self.fail("fork")
            return True
        if not self.pid:
            status = 1
            try:
                os.closerange(3, resource.getrlimit(resource.RLIMIT_NOFILE)[0])
                os.chdir("/")
                signal.alarm(TIMEOUT)
                replace(raw, self.identity, self.name, self.progress)
                status = 0
            finally:
                os._exit(status)
        self.data["pending"] = True
        return True

    def finish(self):
        # The reader is already closed. Even a hung device must not pin the worker.
        while self.pid and not self.data["errors"]:
            self.tick(time.monotonic(), False)
            if self.pid:
                time.sleep(0.1)
        # Reap a killed child when possible. A late exit is never an acknowledgement.
        for _ in range(5):
            if not self.pid:
                break
            self.tick(time.monotonic(), False)
            if self.pid:
                time.sleep(0.05)
