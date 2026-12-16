#!/opt/bin/python3
"""Short, selective UDP measurements. Private RAM only, no production writer."""
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import resource
import stat
import subprocess
import sys
import time

ROOT = Path("/tmp/ghostroute-udp-pilot")
RESCUE = Path("/tmp/ghostroute-dns-rescue")
LEASES = Path("/var/lib/misc/dnsmasq.leases")
BASELINE = Path("/tmp/ghostroute-lan-flow/lan-flow-facts.prev")
STEP = 300
SENSORS = {"wan": ("lan-udp-wan", 7), "ndpi": ("lan-flow-ndpi", 5),
           "stun": ("lan-udp-observer", 30)}


def module(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    obj = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(obj)
    return obj


accel = module("lan-flow-accel")
accel.IDENTITIES = str(ROOT / "lan-flow-events.py")
asus = module("lan-asus-labels")
ledger = module("lan-client-intervals")


class Halt(Exception):
    pass


class DNSFailure(Halt):
    """Only the lookup failed. Other guards may also halt with reason dns."""
    def __init__(self, cause):
        super().__init__("dns")
        self.cause = cause


def pressure(minimum, on_load=None):
    with open("/proc/meminfo") as src:
        memory = {p[0]: int(p[1]) for p in map(str.split, src) if p[0] in ("MemAvailable:", "SwapTotal:")}
    if memory.get("SwapTotal:", -1) != 0:
        raise Halt("swap")
    if memory.get("MemAvailable:", 0) < minimum:
        raise Halt("memory")
    load = tuple(map(float, Path("/proc/loadavg").read_text().split()[:3]))
    if on_load:
        on_load(load)
    if max(load[:2]) > 6:
        raise Halt("load")


def environment(day):
    """The selective day mode requires healthy storage, including outside rescue."""
    with open("/proc/mounts") as src:
        mounts = {p[1]: (p[2], p[3].split(",")) for p in map(str.split, src)}
    if mounts.get("/tmp", ("",))[0] != "tmpfs" or "rw" not in mounts["/tmp"][1]:
        raise Halt("storage")
    fs = os.statvfs("/tmp")
    if fs.f_bavail * fs.f_frsize < 64 << 20:
        raise Halt("storage")
    ext = [m for m, (kind, flags) in mounts.items() if kind == "ext4" and "ro" in flags]
    if day and not any(kind == "ext4" and "rw" in flags for kind, flags in mounts.values()):
        raise Halt("storage")
    if ext or RESCUE.exists():
        if (day or not ext or mounts.get(str(RESCUE), ("",))[0] != "tmpfs"
                or not (RESCUE / "dnsmasq.log").samefile("/opt/var/log/dnsmasq.log")
                or (RESCUE / "dnsmasq.log").stat().st_size >= 10 << 20):
            raise Halt("storage")
        pid = int((RESCUE / "rotate.pid").read_text())
        if pid <= 1 or not Path(f"/proc/{pid}/cwd").samefile(RESCUE):
            raise Halt("dns")
    errors = tuple(sorted((p.parent.name, int(p.read_text()))
                          for p in Path("/sys/fs/ext4").glob("*/errors_count")))
    if (ext and not errors) or (day and (not errors or any(n for _, n in errors))):
        raise Halt("storage")
    return tuple(sorted(ext)), errors


def dns(pump=None):
    # A local control query. It does not go through a selected client.
    args = ["nslookup", "example.org", "127.0.0.1"]
    quiet = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        if pump is None:
            subprocess.run(args, timeout=5, check=True, **quiet)
            return
        proc = subprocess.Popen(args, **quiet)
    except subprocess.TimeoutExpired:
        raise DNSFailure("timeout") from None
    except subprocess.CalledProcessError:
        raise DNSFailure("exit") from None
    except (OSError, subprocess.SubprocessError):
        raise Halt("dns") from None
    deadline = time.monotonic() + 5
    try:
        while (status := proc.poll()) is None:
            now = time.monotonic()
            if now >= deadline:
                raise DNSFailure("timeout")
            pump(min(deadline, now + 0.1))
        if status:
            raise DNSFailure("exit")
    finally:
        if proc.returncode is None:
            proc.kill()
        proc.wait()


def owners(devices):
    with LEASES.open() as src:
        leased = ledger.owners(src, int(time.time()))
    return {ip: owner for ip, owner in leased.items() if ip in devices and
            owner == hashlib.sha256(devices[ip][0].encode()).hexdigest()[:24]}


def anchors(at):
    """An old nine-field snapshot provides no connection-level host proof."""
    try:
        with BASELINE.open() as src:
            info = os.fstat(src.fileno())
            if not 0 <= at - int(info.st_mtime) <= 330 or info.st_size > 6 << 20:
                return None
            result = {}
            for key, pin in ledger.pins(src):
                if key in result:
                    return None
                if pin[0] == "flow_host" and not ledger.verified_host(*key, pin, at):
                    return None
                if pin[0] in ("dns_answer", "flow_host") and ledger.DOMAIN.fullmatch(pin[1]) and (
                        len(pin[1]) <= 253 and 0 < int(pin[2]) <= at):
                    result[key] = pin[:3]
            return result or None
    except (OSError, ValueError):
        return None


def snapshot():
    data = accel.snapshot()
    data["owners"] = owners(data["devices"])
    data["at"] = int(time.time())
    data["names"] = anchors(data["at"])
    stamp = asus.catalog_stamp()
    data["labels"] = asus.labels(asus.load_catalog())
    if not stamp or stamp != asus.catalog_stamp():
        data["labels"] = {}
    return data


def increments(before, after):
    for key, row in before["flows"].items():
        ip = key[0]
        if (not before["owners"].get(ip) or before["owners"][ip] != after["owners"].get(ip)
                or key in before["conflicts"] or key in after["conflicts"]):
            continue
        diff = accel._delta(row, after["flows"].get(key))
        if diff and sum(diff):
            yield key, sum(diff)


def eligible(key):
    return key[3] == "udp" and key[2] not in ("0", "53", "443") and key[4] not in ("0", "53")


def select(first, second):
    # Rank by recent increments, never by the age of an open connection.
    ranked = [(n, k) for k, n in increments(first, second) if eligible(k)]
    return [k for n, k in sorted(ranked, reverse=True)[:3]]


def child(sensor, keys):
    label, seconds = SENSORS[sensor]
    sys.path.insert(0, str(ROOT))
    sensor_module = module(label)
    os.chdir("/")
    if sensor == "ndpi":
        return sensor_module.collect(keys, {k[0] for k in keys}, seconds, extended=True)
    return sensor_module.collect(keys, seconds)


def observe(sensor, keys, check):
    if not keys:
        return {"status": "idle"}
    check(131072)
    # Run sensors sequentially. The child receives only the selected keys.
    command = [ROOT / "lan-udp-observer.py"] if sensor == "stun" else [__file__, sensor]
    with subprocess.Popen([sys.executable, "-I", "-S", "-B", *command],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as task:
        try:
            task.stdin.write(json.dumps(keys).encode())
            task.stdin.close()
            until = time.monotonic() + SENSORS[sensor][1] + 5
            while task.poll() is None:
                check(98304)
                if time.monotonic() >= until:
                    return {"status": "timeout"}
                time.sleep(0.5)
            if task.returncode == 0:
                return json.loads(task.stdout.read(4096))
        except (ValueError, BrokenPipeError):
            pass
        finally:
            if task.poll() is None:
                task.kill()
    return {"status": "unavailable"}


def target(key, amount, first, last, results, index):
    ndpi, stun, wan = (results[s] for s in ("ndpi", "stun", "wan"))
    detected = ndpi["labels"].get(str(index), "") if ndpi["status"] == "ok" else ""
    label = asus.classify_flow(first["labels"].get(key), last["labels"].get(key), detected, "udp")
    pairs = stun["pairs"][index] if stun["status"] == "ok" else 0
    path = wan["paths"][index] if wan["status"] == "ok" else "unknown"
    identifier = "|".join(key), first["flows"][key][0][0]
    pin = (first["names"] or {}).get(identifier)
    source, name = "", ""
    if pin and pin == (last["names"] or {}).get(identifier):
        source, name = pin[:2]
    protocol = label["protocol"]
    if detected in ("STUN.RTP", "STUN.RTCP", "STUN.DTLS"):
        protocol = detected
    elif detected.lower() in ("wireguard", "openvpn"):
        protocol = detected.upper()
    if pairs >= 2 and not protocol:
        protocol = "STUN"
    via = "conflict" if label["conflict"] else label["source"] if label["app_family"] else "none"
    return dict(bytes=amount, path=path, pairs=pairs, protocol=protocol, app=label["app_family"],
                firmware=label["category_id"] is not None, ndpi_label=bool(detected),
                via=via, name=name, source=source)


def summarize(i, first, last, keys, results):
    active = dict(increments(first, last))
    targets = [target(k, active[k], first, last, results, idx)
               for idx, k in enumerate(keys) if k in active]
    link = accel.compare(first, last)["fcache_linkage"] or {}
    return dict(i=i, event="sample", start=first["at"], end=last["at"],
                wan=accel._delta(first["wan"], last["wan"]),
                paired_min=link.get("paired_min_bytes", 0), paired_max=link.get("paired_max_bytes", 0),
                stable_bytes=sum(active.values()), udp_bytes=sum(v for k, v in active.items() if k[3] == "udp"),
                eligible_bytes=sum(v for k, v in active.items() if eligible(k)),
                selected=len(keys), targets=targets, sensors={s: v["status"] for s, v in results.items()},
                anchors=bool(first["names"] and last["names"]))


def publish(row):
    # One writer under a directory lock. A truncated final record fails the reader.
    with open("samples", "a", opener=lambda path, flags:
              os.open(path, flags | os.O_NOFOLLOW, 0o600)) as stream:
        stream.write(json.dumps(row, separators=(",", ":")) + "\n")


def run(day):
    original = environment(day)
    start = time.monotonic()
    slots = 288 if day else 4

    def check(minimum=98304):
        if (ROOT / "stop").exists():
            raise Halt("stop")
        pressure(minimum)
        if environment(day) != original:
            raise Halt("storage")

    def wait(until):
        while time.monotonic() < until:
            check()
            time.sleep(min(5, max(0, until - time.monotonic())))

    check(131072)
    initial_wan = accel._wan(None)
    started = int(time.time())
    for i in range(slots):
        deadline = start + i * STEP
        wait(deadline)
        check(131072)
        if time.monotonic() - deadline > 5:
            raise Halt("clock")
        dns()
        base = snapshot()
        wait(time.monotonic() + 6)
        check(131072)
        first = snapshot()
        keys = select(base, first)
        del base
        results = {sensor: observe(sensor, keys, check) for sensor in SENSORS}
        wait(deadline + 56)
        check(131072)
        last = snapshot()
        if not 0 < last["at"] - first["at"] <= 90:
            raise Halt("clock")
        publish(summarize(i, first, last, keys, results))
        del first, last, keys, results
        dns()
    wait(start + slots * STEP)
    dns()
    publish(dict(event="finished", reason="complete", start=started, end=int(time.time()),
                 wan_span=accel._delta(initial_wan, accel._wan(None))))


def main(action):
    if (os.geteuid() != 0 or Path.cwd() != ROOT or ROOT.is_symlink() or
            ROOT.stat().st_uid or stat.S_IMODE(ROOT.stat().st_mode) != 0o700):
        raise ValueError
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    os.nice(10)
    if action in ("wan", "ndpi"):
        resource.setrlimit(resource.RLIMIT_CPU, (6, 7))
        keys = [tuple(k) for k in json.load(sys.stdin)]
        print(json.dumps(child(action, keys)))
        return
    lock = os.open(ROOT, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    day = action in ("day", "check-day")
    if action in ("check", "check-day"):
        pressure(131072)
        environment(day)
        dns()
        sys.path.insert(0, str(ROOT))
        module("lan-flow-ndpi").self_test(extended=True)
        snapshot()
        print("ready")
    elif action in ("start", "day") and not Path("samples").exists():
        try:
            run(day)
        except Halt as e:
            publish(dict(event="stopped", reason=str(e)))
        except Exception:
            publish(dict(event="stopped", reason="reader"))
            raise
    else:
        raise ValueError


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except Halt as exc:
        sys.exit(str(exc))
    except Exception as exc:
        sys.exit(type(exc).__name__)
