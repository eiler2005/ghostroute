#!/opt/bin/python3
"""Reboot-scoped plan and aggregate receipts for the scheduled name trial."""
import json
import os
import select
import stat
import subprocess
import sys
import tempfile
import time

ROOT = "/tmp/ghostroute-name-v2"
OWNER = 0
KINDS = {"admission": 12, "abba": 24, "validate-dns": 9, "validate-hosts": 9}
HERE = os.path.dirname(__file__)


def planned(kind, index):
    return "hosts" if kind == "validate-hosts" or (kind == "abba" and 6 <= index < 18) else "dns"


def slot_at(now):
    return int(now) - (int(now) - 60) % 300


def private(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(source.fileno())
        if info.st_uid != OWNER or info.st_mode != (stat.S_IFREG | 0o600) or info.st_nlink != 1:
            raise ValueError("unsafe file")
        data = source.read(limit + 1)
        if len(data) > limit:
            raise ValueError("oversized file")
        return data


def plan():
    info = os.lstat(ROOT)
    if info.st_uid != OWNER or info.st_mode != (stat.S_IFDIR | 0o700):
        raise ValueError("unsafe experiment directory")
    kind, first, end, boot_first, boot_end = private(ROOT + "/plan", 64).decode("ascii").split()
    first, end, boot_first, boot_end = map(int, (first, end, boot_first, boot_end))
    if (first < 0 or first != slot_at(first) or end != first + KINDS[kind] * 300 or
            boot_first < 0 or boot_end - boot_first != end - first):
        raise ValueError("invalid experiment plan")
    return kind, first, end


def atomic(path, value):
    fd, stage = tempfile.mkstemp(prefix=".v2-", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w", encoding="ascii") as output:
            output.write(value)
        os.replace(stage, path)
    finally:
        if os.path.lexists(stage):
            os.unlink(stage)


def encode(value):
    return json.dumps(value, separators=(",", ":"), allow_nan=False) + "\n"


def selected_clients():
    """Read only the same source ipset used by the normal facts sampler."""
    with subprocess.Popen(["/usr/sbin/ipset", "save", "GR_A_FULL_VPS"], stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as reader:
        content = bytearray()
        until = time.monotonic() + 1
        try:
            while len(content) <= 16384:
                if not select.select([reader.stdout], [], [], max(0, until - time.monotonic()))[0]:
                    raise ValueError("policy timeout")
                block = os.read(reader.stdout.fileno(), 4096)
                if not block:
                    break
                content.extend(block)
            if len(content) > 16384 or reader.wait(timeout=0.1):
                raise ValueError("invalid policy")
        except subprocess.TimeoutExpired:
            raise ValueError("policy timeout") from None
        finally:
            if reader.poll() is None:
                reader.kill()
    lines = [line.split() for line in content.decode("ascii").splitlines()]
    if not lines or lines[0][:3] != ["create", "GR_A_FULL_VPS", "hash:ip"]:
        raise ValueError("invalid policy")
    if len(lines) > 129 or any(len(row) < 3 or row[:2] != ["add", "GR_A_FULL_VPS"] for row in lines[1:]):
        raise ValueError("invalid policy")
    return {row[2] for row in lines[1:]}


def shell_row(epoch, mode):
    def number(value):
        return int(value) if value.isascii() and value.isdigit() else None

    try:
        reason, ram, facts, capped, dropped = private(
            f"{ROOT}/{epoch}/shell", 128).decode("ascii").strip().split("|")
        if reason not in ("launch", "memory", "load", "late", "disabled", "facts_unavailable",
                          "runtime_unavailable", "legacy_conflict", "resources_unavailable"):
            raise ValueError("invalid shell receipt")
        counts = tuple(map(number, (facts, capped, dropped)))
        handoff = dict(zip(("facts", "input_capped", "dropped_groups"), counts)) if None not in counts else None
        return dict(epoch=epoch, planned_mode=mode, outcome="skipped",
                    reason="reader_no_receipt" if reason == "launch" else reason,
                    pre_python_ram_kib=number(ram), handoff=handoff)
    except FileNotFoundError:
        return dict(epoch=epoch, planned_mode=mode, outcome="skipped", reason="scheduler_missing", handoff=None)


def report():
    kind, first, end = plan()
    current = slot_at(time.time())
    finished = current >= end or os.path.lexists(ROOT + "/expired")
    rows = []
    for epoch in range(first, end if finished else min(end, current + 300), 300):
        row = shell_row(epoch, planned(kind, (epoch - first) // 300))
        try:
            reader = json.loads(private(f"{ROOT}/{epoch}/reader.json", 4096))
            if reader["epoch"] != epoch or reader["planned_mode"] != row["planned_mode"]:
                raise ValueError("receipt mismatch")
            reader.pop("publication", None)
            handoff = row["handoff"]
            row.update(reader)
            if row["handoff"] is None:
                row["handoff"] = handoff
        except FileNotFoundError:
            pass
        rows.append(row)
    final = shell_row(end, None)["handoff"] if finished else None
    status = dict(first_epoch=first, slots=KINDS[kind], kind=kind, end_epoch=end,
                  phase="finished" if finished else "stopped" if os.path.lexists(ROOT + "/stop") else "running",
                  final_handoff=final)
    atomic(ROOT + "/intervals.jsonl", "".join(map(encode, rows)))
    atomic(ROOT + "/status.json", encode(status))


def main():
    os.umask(0o077)
    if os.geteuid() or sys.platform != "linux" or "GHOSTROUTE_LAB_STATE" in os.environ:
        return 1
    args = sys.argv[1:]
    if len(args) >= 2 and args[0] == "arm" and args[1] in KINDS:
        minimum_ram = 200 * 1024
        if len(args) != 2:
            if len(args) != 4 or args[1:3] != ["admission", "--prelaunch-ram-kib"]:
                return 2
            # The root launcher passes its measurement only after checking memory, swap and load.
            prelaunch_ram = args[3]
            if not prelaunch_ram.isascii() or not prelaunch_ram.isdigit() or int(prelaunch_ram) < minimum_ram:
                raise ValueError("invalid prelaunch memory")
            minimum_ram = 180 * 1024
        import runpy
        dns = runpy.run_path(os.path.join(HERE, "lan-dns-answers.py"))
        try:
            dns["GuardedDNS"](slot_at(time.time())).configuration()
        except dns["GuardStopped"] as error:
            raise ValueError(str(error)) from None
        for path in (dns["STATE"], dns["FACTS"]):
            os.close(dns["directory_fd"](path))
        ram, swap, _, load, _, _ = dns["guard_resources"]()
        if ram < minimum_ram or swap or load > 6:
            raise ValueError("insufficient initial resources")
        os.mkdir(ROOT, 0o700)
        try:
            os.close(dns["directory_fd"](ROOT))
            now = int(time.time())
            duration = 300 * KINDS[args[1]]
            first = slot_at(now) + 300
            with open("/proc/uptime") as proc:
                boot_first = int(proc.readline(64).split(".", 1)[0]) + first - now
            atomic(ROOT + "/plan", f"{args[1]} {first} {first + duration} "
                                   f"{boot_first} {boot_first + duration}\n")
        except BaseException:
            os.rmdir(ROOT)
            raise
        report()
    elif args in (["stop"], ["report"]):
        plan()
        if args == ["stop"] and not os.path.lexists(ROOT + "/stop"):
            fd = os.open(ROOT + "/stop", os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW | os.O_EXCL, 0o600)
            os.close(fd)
        report()
    else:
        return 2
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print("Name experiment control failed (" + type(error).__name__ + ").", file=sys.stderr)
        raise SystemExit(1)
