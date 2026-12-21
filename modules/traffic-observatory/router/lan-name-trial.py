#!/opt/bin/python3
"""Run the optional name observers alongside the normal five-minute sampler."""

import argparse
import fcntl
import json
import math
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import time


ROOT = Path("/tmp/ghostroute-name-trial")
EVIDENCE = Path("/tmp/ghostroute-traffic-evidence")
FACTS = Path("/tmp/ghostroute-lan-flow")
SCRIPTS = Path("/jffs/scripts")
PROC = Path("/proc")
READERS = {"dns": "lan-dns-answers", "hosts": "lan-flow-hosts"}
MODES = ("both", "baseline", "dns", "hosts")
SLOT = 300
SLOTS_PER_BLOCK = 18
DEFAULT_SLOTS = 432
MIB = 1024
POLL = 1
START_WINDOW = 25
HANDOFF_WINDOW = 30
MAX_JOURNAL = 192 * 1024
MAX_RSS_KIB = 64 * MIB
# During capture the readers work in RAM. Count through short scheduled
# bursts, then tighten the limits before a possible proxy log read near +293.
# Each tuple gives the wait percentage, capture seconds and handoff seconds.
IOWAIT_LIMITS = ((10, 20, 12), (35, 15, 8), (60, 10, 7))
HANDOFF_GUARD_START = 280
OWNER = 0


class Abort(Exception):
    """Stop the trial and report a fixed, non-sensitive reason."""


def missing(path):
    return not os.path.lexists(path)


def private_directory(path):
    info = path.lstat()
    if info.st_uid != OWNER or info.st_mode != (stat.S_IFDIR | 0o700):
        raise Abort("unsafe_directory")


def require_tmpfs(proc, *paths):
    # Match the most specific visible mount and verify its device. Nested
    # bind mounts or a disk mounted over a staging directory must fail closed.
    mounts = []
    with (proc / "self/mountinfo").open() as source:
        for line in source:
            left, right = line.rstrip("\n").split(" - ", 1)
            fields = left.split()
            mount = fields[4]
            for encoded, decoded in ((r"\040", " "), (r"\011", "\t"),
                                     (r"\012", "\n"), (r"\134", "\\")):
                mount = mount.replace(encoded, decoded)
            mounts.append((Path(mount), fields[2], right.split()[0]))
    for path in paths:
        target = path.resolve(strict=True)
        device = target.stat().st_dev
        dev_id = f"{os.major(device)}:{os.minor(device)}"
        parents = {target, *target.parents}
        candidates = [m for m in mounts if m[0] in parents]
        if not candidates:
            raise Abort("not_tmpfs")
        depth = max(len(mount.parts) for mount, _, _ in candidates)
        kinds = {kind for mount, dev, kind in candidates
                 if len(mount.parts) == depth and dev == dev_id}
        if kinds != {"tmpfs"}:
            raise Abort("not_tmpfs")


def child_death_signal():
    if sys.platform != "linux":
        return None  # The offline tests also run on macOS.
    # Resolve and verify prctl before fork in this single-threaded supervisor.
    import ctypes

    try:
        prctl = ctypes.CDLL(None).prctl
        prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong,
                          ctypes.c_ulong, ctypes.c_ulong]
        current = ctypes.c_int()
        if (prctl(2, ctypes.addressof(current), 0, 0, 0) != 0  # PR_GET_PDEATHSIG
                or prctl(1, current.value, 0, 0, 0) != 0):   # PR_SET_PDEATHSIG
            raise Abort("pdeathsig_unavailable")
    except (OSError, AttributeError):
        raise Abort("pdeathsig_unavailable") from None
    parent = os.getpid()

    def arm():
        if prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != parent:
            # Cover death between fork and the prctl call, before reader exec.
            os._exit(125)

    return arm


def input_file(path):
    info = path.lstat()
    if (info.st_uid != OWNER or not stat.S_ISREG(info.st_mode)
            or info.st_mode & 0o022 or info.st_nlink != 1):
        raise Abort("unsafe_input")


def signature(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if (info.st_uid != OWNER or not stat.S_ISREG(info.st_mode)
            or info.st_mode & 0o077 or info.st_nlink != 1):
        raise Abort("output_conflict")
    return info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size


def private_open(path, flags):
    return os.open(path, flags | os.O_NOFOLLOW, 0o600)


def next_slot(epoch):
    return math.ceil((epoch - 60) / SLOT) * SLOT + 60


def planned_mode(index):
    cycle, block = divmod(index // SLOTS_PER_BLOCK, len(MODES))
    return MODES[(block + cycle) % len(MODES)]


def resources(proc):
    with (proc / "meminfo").open() as source:
        values = {row.split()[0]: int(row.split()[1]) for row in source
                  if row.startswith(("MemAvailable:", "SwapTotal:"))}
    with (proc / "loadavg").open() as source:
        one, five = map(float, source.readline(128).split()[:2])
    with (proc / "stat").open() as source:
        fields = source.readline(256).split()
    if fields[0] != "cpu" or len(fields) < 6:
        raise ValueError
    ticks = list(map(int, fields[1:9]))  # guest time is already in user/nice
    ram, swap = values["MemAvailable:"], values["SwapTotal:"]
    if min(ram, swap, *ticks) < 0 or not all(math.isfinite(x) and x >= 0 for x in (one, five)):
        raise ValueError
    return ram, swap, max(one, five), (sum(ticks), ticks[4])


def resident_kib(proc, pid):
    try:
        with (proc / str(pid) / "status").open() as source:
            for row in source:
                if row.startswith("VmRSS:"):
                    return int(row.split()[1])
    except (OSError, ValueError, IndexError):
        pass
    return 0


class Trial:
    def __init__(self, slots, root=ROOT, evidence=EVIDENCE, facts=FACTS,
                 scripts=SCRIPTS, proc=PROC, clock=time, offset=0):
        self.slots = slots
        self.offset = offset
        self.root, self.evidence, self.facts, self.scripts = root, evidence, facts, scripts
        self.proc, self.clock = proc, clock
        self.interrupted = False
        self.last_cpu = None
        self.last_cpu_at = None
        self.iowait = None
        self.io_pressure_s = dict.fromkeys((pct for pct, _, _ in IOWAIT_LIMITS), 0)
        self.low_since = None
        self.soft_low_since = None
        self.memory_paused = False
        self.children = {}
        self.arm_child = None
        self.owned = {}
        self.locks = {}
        self.row = None
        self.journal = None
        self.bytes_written = 0
        self.completed = 0
        self.first = None
        self.final_handoff = None

    def stop(self, *_):
        self.interrupted = True

    def files(self, name):
        data = self.evidence / (READERS[name] + ".tsv")
        return data, data.with_suffix(".tsv.tmp")

    def runtime_conflicts(self):
        if any(not missing(self.scripts / (name + ".py")) for name in READERS.values()):
            raise Abort("installed_reader_conflict")
        for directory in (self.facts, self.evidence):
            private_directory(directory)
            if any(not missing(directory / flag) for flag in
                   ("events.disabled", "hosts.disabled", "dns.disabled")):
                raise Abort("disabled_flag")
        for path, inode in self.locks.items():
            current = signature(path)
            if current is None or current[:2] != inode:
                raise Abort("reader_lock_conflict")

    def preflight(self):
        self.runtime_conflicts()
        for name, script in READERS.items():
            reader = self.root / (script + ".py")
            if missing(reader):
                raise Abort("missing_reader")
            input_file(reader)
            data, stage = self.files(name)
            if any(not missing(path) for path in (data, stage, data.with_suffix(".tsv.lock"))):
                raise Abort("output_conflict")
        helper = self.root / "lan-quic-initial.py"
        if not missing(helper):
            input_file(helper)

    def guard(self, phase=None):
        if self.interrupted:
            raise Abort("signal")
        if not missing(self.root / "stop"):
            raise Abort("stop_file")
        try:
            ram, swap, load, cpu = resources(self.proc)
        except (OSError, ValueError, KeyError, IndexError):
            raise Abort("resource_probe_failed") from None
        now = self.clock.monotonic()
        if self.last_cpu is None:
            self.last_cpu, self.last_cpu_at = cpu, now
        elif now - self.last_cpu_at >= POLL:
            total, wait = (a - b for a, b in zip(cpu, self.last_cpu))
            elapsed = now - self.last_cpu_at
            self.iowait = 100 * wait / total if total > 0 and 0 <= wait <= total else None
            for pct, seconds in self.io_pressure_s.items():
                self.io_pressure_s[pct] = (
                    seconds + elapsed if self.iowait is not None and self.iowait >= pct else 0)
            self.last_cpu, self.last_cpu_at = cpu, now
        if ram >= 180 * MIB:
            self.soft_low_since = None
        elif self.soft_low_since is None:
            self.soft_low_since = now
        soft_low_s = 0 if self.soft_low_since is None else now - self.soft_low_since
        rss = resident_kib(self.proc, os.getpid())
        if rss <= 0:
            raise Abort("rss_unavailable")
        for child in self.children.values():
            if child.poll() is None:
                used = resident_kib(self.proc, child.pid)
                if used <= 0:
                    # A process can exit between poll() and reading status.
                    if child.poll() is None:
                        raise Abort("rss_unavailable")
                    continue
                rss += used
        if self.row is not None:
            current = self.row["min_ram_kib"]
            self.row["min_ram_kib"] = ram if current is None else min(current, ram)
            self.row["peak_rss_kib"] = max(self.row["peak_rss_kib"], rss)
            if self.iowait is not None:
                self.row["max_iowait_pct"] = max(self.row["max_iowait_pct"], round(self.iowait))
            slot_low_s = min(soft_low_s, self.clock.time() - self.row["epoch"])
            self.row["low_mem_s"] = max(self.row["low_mem_s"], int(slot_low_s))
        if ram < 100 * MIB:
            raise Abort("memory_below_100_mib")
        if ram < 128 * MIB:
            if self.low_since is None:
                self.low_since = now
            elif now - self.low_since >= 10:
                raise Abort("memory_below_128_mib_for_10s")
        else:
            self.low_since = None
        if swap:
            raise Abort("swap_enabled")
        if rss > MAX_RSS_KIB:
            raise Abort("trial_rss_limit")
        self.runtime_conflicts()
        if self.first is not None and abs(self.clock.time() - self.wall_anchor
                                         - (now - self.monotonic_anchor)) > 3:
            raise Abort("clock_changed")
        handoff = self.row is not None and self.clock.time() >= self.row["epoch"] + HANDOFF_GUARD_START
        if phase == "active" and (ram < 150 * MIB or soft_low_s >= (5 if handoff else 10)):
            self.memory_paused = True
            return "memory"
        if phase == "start" and ram >= 200 * MIB:
            self.memory_paused = False
        if phase == "preflight" and ram < 200 * MIB:
            return "memory"
        if phase == "start" and (self.memory_paused or ram < 180 * MIB):
            return "memory"
        if load > 6:
            return "load"
        if phase == "start" and (self.iowait is None or self.iowait >= 10):
            return "iowait"
        if phase == "active" and any(self.io_pressure_s[pct] >= (late if handoff else normal)
                                     for pct, normal, late in IOWAIT_LIMITS):
            return "iowait"
        return ""

    def facts_handoff(self, epoch):
        path = self.facts / "lan-flow-facts.status"
        try:
            with open(path, opener=lambda p, flags: private_open(p, flags | os.O_NONBLOCK)) as src:
                info = os.fstat(src.fileno())
                if (not stat.S_ISREG(info.st_mode) or info.st_uid != OWNER
                        or not epoch <= info.st_mtime < epoch + SLOT):
                    return None
                fields = src.readline(1024).rstrip("\n").split("|")
                if len(fields) < 4 or fields[2] not in (
                        "reason=sampled", "reason=baseline_initialized", "reason=no_new_deltas"):
                    return None
        except OSError:
            return None
        metrics = {}
        for field in fields[3:]:
            key, _, value = field.partition("=")
            if (key in ("facts", "input_capped", "dropped_groups")
                    and 0 < len(value) <= 10 and value.isascii() and value.isdigit()):
                metrics[key] = int(value)
        return metrics

    def unchanged(self, name):
        return all(signature(path) == self.owned.get(path) for path in self.files(name))

    def remove_owned(self, name):
        for path in self.files(name):
            expected = self.owned.pop(path, None)
            if expected is None:
                continue
            try:
                current = signature(path)
            except Abort:
                continue
            if current == expected:
                path.unlink()

    def launch(self, name, epoch):
        if not self.unchanged(name):
            raise Abort("output_conflict")
        lock = self.files(name)[0].with_suffix(".tsv.lock")
        if lock not in self.locks:
            fd = private_open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            with os.fdopen(fd, "wb") as stream:
                info = os.fstat(stream.fileno())
                self.locks[lock] = info.st_dev, info.st_ino
        env = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin:/opt/sbin:/opt/bin",
               "GHOSTROUTE_EVIDENCE_DEADLINE": str(epoch + 293)}
        if "TZ" in os.environ:
            env["TZ"] = os.environ["TZ"]
        script = self.root / (READERS[name] + ".py")
        self.children[name] = subprocess.Popen(
            [sys.executable, "-I", "-S", "-B", str(script)], env=env, cwd=self.root,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=True, preexec_fn=self.arm_child,
        )

    def reap(self):
        # The stock observers do not spawn children. Popen holds their identities.
        for child in self.children.values():
            if child.poll() is None:
                child.kill()
        unreaped = set()
        for name, child in self.children.items():
            try:
                child.wait(timeout=0.25)
            except subprocess.TimeoutExpired:
                # SIGKILL stays pending while a Linux task waits in the kernel.
                unreaped.add(name)
        return unreaped

    def collect_outputs(self, name):
        data, stage = self.files(name)
        current = signature(data)
        staged = signature(stage)
        for path, stamp in ((data, current), (stage, staged)):
            if stamp is not None:
                self.owned[path] = stamp
            else:
                self.owned.pop(path, None)
        return current, staged

    def resolve(self, name, *, keep):
        data, _ = self.files(name)
        previous = self.owned.get(data)
        current, staged = self.collect_outputs(name)
        child = self.children[name]
        if child.returncode != 0:
            reason = "reader_exit"
        elif current is None or current == previous:
            reason = "missing_publication"
        elif staged is not None:
            reason = "incomplete_publication"
        elif not keep:
            reason = "discarded"
        else:
            # DNS's history is bounded at 20,000 rows, hosts at 6,000.
            # Count only newline delimiters, with a fixed memory and I/O budget.
            if current[3] <= 7 * 1024 * 1024:
                with open(data, "rb", opener=private_open) as source:
                    size = current[3]
                    count = 0
                    while size:
                        chunk = source.read(min(size, 65536))
                        if not chunk:
                            break
                        size -= len(chunk)
                        count += chunk.count(b"\n")
                if not size and signature(data) == current:
                    self.row["counts"][name] = count
                    return "complete"
            reason = "invalid_publication"
        self.remove_owned(name)
        return reason

    def status(self, phase, reason=""):
        payload = {"phase": phase, "reason": reason, "first_epoch": self.first,
                   "slots": self.slots, "offset": self.offset, "recorded": self.completed}
        if phase == "finished":
            payload["final_handoff"] = self.final_handoff
        if self.row is not None:
            payload["epoch"] = self.row["epoch"]
            payload["planned_mode"] = self.row["planned_mode"]
        stage = self.root / "status.json.tmp"
        stream = open(stage, "x", opener=private_open)
        try:
            with stream:
                json.dump(payload, stream, separators=(",", ":"))
                stream.write("\n")
            os.replace(stage, self.root / "status.json")
        finally:
            if not missing(stage):
                stage.unlink()

    def record(self):
        line = json.dumps(self.row, separators=(",", ":")) + "\n"
        self.bytes_written += len(line)
        if self.bytes_written > MAX_JOURNAL:
            raise Abort("journal_limit")
        self.journal.write(line)
        self.journal.flush()
        self.completed += 1

    def pause(self):
        self.clock.sleep(POLL)

    def interval(self, epoch, slot_index):
        mode = planned_mode(slot_index)
        self.row = {"epoch": epoch, "slot_index": slot_index, "planned_mode": mode, "outcome": "skipped",
                    "min_ram_kib": None, "peak_rss_kib": 0, "counts": dict.fromkeys(READERS),
                    "pause_reason": "", "reader_results": {}, "handoff": None,
                    "max_iowait_pct": 0, "low_mem_s": 0, "start_s": None, "stop_s": None}
        selected = tuple(READERS) if mode == "both" else (mode,) if mode in READERS else ()
        reason = ""
        timed_out = set()
        try:
            self.status("slot")
            handoff = None
            ready = False
            while self.clock.time() <= epoch + START_WINDOW:
                reason = self.guard("start")
                if handoff is None:
                    handoff = self.facts_handoff(epoch)
                ready = handoff is not None
                if ready and not reason:
                    break
                if self.clock.time() + POLL > epoch + START_WINDOW:
                    break
                self.pause()
            if not ready:
                # The launch window closed, but leave the last batch available
                # through the ordinary sampler's handoff window.
                while self.clock.time() < epoch + HANDOFF_WINDOW and handoff is None:
                    self.guard()
                    self.pause()
                    handoff = self.facts_handoff(epoch)
            if handoff is not None and len(handoff) == 3:
                # This stock sample consumes the preceding interval, if present.
                self.row["handoff"] = handoff
            if not all(self.unchanged(name) for name in READERS):
                raise Abort("output_conflict")
            for name in READERS:
                if not ready or name not in selected:
                    self.remove_owned(name)
            reason = reason if ready else "facts_unavailable"
            if not reason:
                for name in selected:
                    reason = self.guard("start")
                    if self.clock.time() > epoch + START_WINDOW:
                        reason = "start_window_elapsed"
                    if reason:
                        break
                    self.launch(name, epoch)
                if selected and not reason:
                    self.row["start_s"] = int(self.clock.time() - epoch)
            while self.clock.time() < epoch + 298:
                exited = [child.poll() for child in self.children.values()]
                running = any(code is None for code in exited)
                if exited and not all(code is None for code in exited) and self.row["stop_s"] is None:
                    self.row["stop_s"] = int(self.clock.time() - epoch)
                issue = self.guard("active" if running or (not selected and not reason) else None)
                if not reason and issue:
                    reason = issue
                if reason and running:
                    if self.row["stop_s"] is None:
                        self.row["stop_s"] = int(self.clock.time() - epoch)
                    if self.reap():
                        raise Abort("reader_unreaped")
                if any(child.poll() == 125 for child in self.children.values()):
                    raise Abort("pdeathsig_setup_failed")
                self.pause()
            if not reason:
                timed_out = {name for name, child in self.children.items() if child.poll() is None}
            self.row["outcome"] = "skipped" if reason else "complete"
        except Abort as exc:
            reason = str(exc)
            self.row["outcome"] = "aborted"
            raise
        except (OSError, ValueError, subprocess.SubprocessError):
            reason = "trial_error"
            self.row["outcome"] = "aborted"
            raise
        finally:
            if self.children and self.row["stop_s"] is None:
                self.row["stop_s"] = int(self.clock.time() - epoch)
            unreaped = self.reap()
            if unreaped:
                reason = "reader_unreaped"
                self.row["outcome"] = "aborted"
            for name in self.children:
                if name in unreaped:
                    self.row["reader_results"][name] = "unreaped"
                    continue
                result = self.resolve(name, keep=not reason and not timed_out)
                self.row["reader_results"][name] = "timeout" if name in timed_out else result
                if self.row["outcome"] == "complete" and result != "complete":
                    self.row["outcome"] = "incomplete"
            self.children = {name: self.children[name] for name in unreaped}
            if self.row["outcome"] != "complete":
                for name in READERS.keys() - unreaped:
                    self.remove_owned(name)
            self.row["pause_reason"] = reason
            self.record()
            self.row = None
            if unreaped:
                raise Abort("reader_unreaped")

    def supervise(self):
        self.preflight()
        self.arm_child = child_death_signal()
        reason = self.guard("preflight")
        if reason:
            raise Abort("start_" + reason)
        self.wall_anchor = self.clock.time()
        self.monotonic_anchor = self.clock.monotonic()
        self.first = next_slot(self.wall_anchor)
        self.status("waiting")
        for index in range(self.slots):
            epoch = self.first + index * SLOT
            while self.clock.time() < epoch:
                self.guard()
                self.pause()
            self.interval(epoch, self.offset + index)
        # The last optional batch belongs to the next normal facts sample.
        end = self.first + self.slots * SLOT
        while self.clock.time() <= end + HANDOFF_WINDOW:
            if self.guard():
                break
            handoff = self.facts_handoff(end)
            if handoff is not None:
                if len(handoff) == 3:
                    self.final_handoff = handoff
                break
            self.pause()

    def run(self):
        private_directory(self.root)
        require_tmpfs(self.proc, self.root, self.evidence, self.facts)
        directory = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return self.run_locked()
        finally:
            os.close(directory)

    def run_locked(self):
        if any(not missing(self.root / path) for path in ("status.json", "status.json.tmp")):
            raise Abort("trial_artifact_conflict")
        with open(self.root / "intervals.jsonl", "x", opener=private_open) as self.journal:
            reason = "deadline"
            try:
                self.supervise()
            except Abort as exc:
                reason = str(exc)
            except (OSError, ValueError, subprocess.SubprocessError):
                reason = "trial_error"
            finally:
                unreaped = self.reap()
                if unreaped:
                    reason = "reader_unreaped"
                active_locks = {self.files(name)[0].with_suffix(".tsv.lock") for name in unreaped}
                for name in READERS.keys() - unreaped:
                    if name in self.children:
                        self.collect_outputs(name)
                    self.remove_owned(name)
                for lock, inode in self.locks.items():
                    if lock in active_locks:
                        continue
                    try:
                        current = signature(lock)
                    except Abort:
                        continue
                    if current is not None and current[:2] == inode:
                        lock.unlink()
                self.row = None
                self.status("finished", reason)
        return 0 if reason in ("deadline", "stop_file", "signal") else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--offset", type=int, default=0,
                        help="resume at this zero-based position in the 432-slot plan")
    parser.add_argument("--slots", type=int,
                        help="number of five-minute slots (default: the rest of the 432-slot plan)")
    args = parser.parse_args()
    if not 0 <= args.offset < DEFAULT_SLOTS:
        parser.error("--offset must be between 0 and 431")
    slots = DEFAULT_SLOTS - args.offset if args.slots is None else args.slots
    if not 1 <= slots <= DEFAULT_SLOTS - args.offset:
        parser.error("--slots plus --offset must fit in the 432-slot plan, with at least one slot")
    os.umask(0o077)
    trial = Trial(slots, offset=args.offset)
    if sys.platform != "linux" or os.geteuid() != OWNER or Path.cwd() != ROOT:
        return 1
    signal.signal(signal.SIGTERM, trial.stop)
    signal.signal(signal.SIGINT, trial.stop)
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    try:
        return trial.run()
    except (Abort, OSError):
        return 1


if __name__ == "__main__":
    sys.exit(main())
