"""Passive source policy and independent proxy observations for the RAM pilot."""
from collections import Counter
import ipaddress
import os
import stat
import subprocess

SET = "GR_A_FULL_VPS"
MAX_LOG = 256 * 1024
MAX_OPEN = 4096


def members():
    """An empty valid set and an unavailable source have different meanings."""
    try:
        result = subprocess.run(["ipset", "save", SET], check=True, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, text=True, timeout=1)
        lines = result.stdout.splitlines()
        if not lines or len(lines) > 1025:
            return None
        header = lines[0].split()
        if header[:5] != ["create", SET, "hash:ip", "family", "inet"]:
            return None
        found = set()
        for line in lines[1:]:
            parts = line.split()
            if len(parts) != 3 or parts[:2] != ["add", SET]:
                return None
            found.add(str(ipaddress.IPv4Address(parts[2])))
        return found
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def group(client, before, after):
    old, new = before.get("full_vps"), after.get("full_vps")
    owner = before["leases"].get(client)
    if (not owner or owner != after["leases"].get(client) or old is None or new is None
            or (client in old) != (client in new)):
        return "policy_unknown"
    return "full_vps" if client in new else "standard"


class Monitor:
    """Only RAM state. A proxy opening never supplies bytes, names or apps."""
    def __init__(self, hosts, report, path=None):
        self.hosts = hosts
        self.path = path or hosts.LOG
        self.stats = report.setdefault("proxy_log", Counter())
        self.cursor = None
        self.opens = {}
        self.seen = set()

    def begin(self, snap):
        self.selected = snap.get("full_vps") or set()
        if self.selected:
            self.read()

    def opening(self, key, ident, stamp):
        if key[0] not in self.selected or self.opens is None:
            return
        if len(self.opens) >= MAX_OPEN:
            self.opens = None
            self.stats["overflow"] += 1
            return
        # Even two different generations of the same tuple in one window
        # cannot safely share a proxy opening.
        self.opens[key] = None if key in self.opens else (ident, stamp)

    def read(self):
        """Consume only bounded new, complete lines. Rebase after any discontinuity."""
        previous, self.cursor = self.cursor, None
        try:
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_NOATIME", 0)
            with os.fdopen(os.open(self.path, flags), "rb", buffering=0) as src:
                meta = os.fstat(src.fileno())
                if not stat.S_ISREG(meta.st_mode):
                    self.stats["unavailable"] += 1
                    return ()
                size = meta.st_size
                file_id = meta.st_dev, meta.st_ino
                src.seek(max(0, size - 32))
                tail = src.read(min(size, 32))
                self.cursor = file_id, size, tail
                if previous is None:
                    self.stats["baseline"] += 1
                    return ()
                old, pos, suffix = previous
                src.seek(max(0, pos - 32))
                if old != file_id or size < pos or src.read(len(suffix)) != suffix:
                    self.stats["rotated"] += 1
                    return ()
                if size - pos > MAX_LOG:
                    self.stats["limit"] += 1
                    return ()
                raw = src.read(size - pos)
                if len(raw) != size - pos:
                    self.cursor = None
                    self.stats["short"] += 1
                    return ()
        except (OSError, ValueError):
            self.stats["unavailable"] += 1
            return ()
        if pos and not suffix.endswith(b"\n"):
            raw = raw.partition(b"\n")[2]
        self.stats["windows"] += 1
        return raw.rpartition(b"\n")[0].decode("utf-8", "replace").splitlines()

    def finish(self, before, after, active, paused):
        """Match a fresh, unique TCP/UDP tuple to one witnessed kernel generation."""
        accepted = {}
        if paused or not self.selected or self.opens is None:
            self.cursor = None
            if paused:
                self.stats["pressure"] += 1
        else:
            for stamp, key in self.hosts.proxy_events(self.read(), before["leases"],
                                                       after["at"], openings_only=True):
                accepted[key] = None if key in accepted else stamp
        seen = set()
        for key, ident in self.seen:
            if group(key[0], before, after) != "full_vps" or key in (self.opens or {}):
                continue
            prior, current = before["flows"].get(key), after["flows"].get(key)
            if prior and prior[0] == ident and (not current or
                    (current[0] == ident and current[1] >= prior[1] and current[2] >= prior[2])):
                seen.add((key, ident))
        for key, stamp in accepted.items():
            opening = self.opens.get(key)
            if (opening and stamp is not None and key not in before["flows"]
                    and group(key[0], before, after) == "full_vps"
                    and abs(stamp - int(opening[1])) <= 1):
                seen.add((key, opening[0]))
                self.stats[key[3] + "_matched"] += 1
        after["proxy_seen"] = seen
        self.seen = seen.intersection(active)
        self.opens = {}
        self.selected = after.get("full_vps") or set()
