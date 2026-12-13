#!/opt/bin/python3
"""Explicit bounded Flow Cache meter check. Never installed as a cron task."""
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time

EMPTY = "FLWSTATS: No active queries."


def control(*args):
    binary = shutil.which("fc", path="/usr/sbin:/usr/bin:/sbin:/bin")
    if not binary:
        raise OSError("no firmware counter utility")
    result = subprocess.run([binary, "flwstats", *map(str, args)], check=True,
                            stdin=subprocess.DEVNULL, capture_output=True, timeout=4)
    return result.stdout.decode("ascii").strip()


def probe(command=control, pause=time.sleep, clock=time.monotonic):
    # The firmware's query namespace is shared. Never clear any counter
    # or delete a query discovered in a listing.
    if command("p") != EMPTY:
        return {"status": "busy"}
    owned = {}

    def read():
        counters = {}
        for proto, ident in owned.items():
            output = command("g", ident)
            row = re.fullmatch(r"Query results:\s+rxpkts=(\d+),\s*rxbytes=(\d+),\s*rxrtppacketsdropped=(\d+)", output)
            if not row:
                raise ValueError("unrecognized counter output")
            counters[proto] = tuple(map(int, row.groups()[:2]))
        return counters

    result = {"status": "unavailable"}
    pending = []
    try:
        for proto, number in (("tcp", 6), ("udp", 17)):
            output = command("n", "proto", number)
            # Some firmware prints the tuple immediately after the receipt.
            match = re.match(r"New query created\.\s+ID=(\d{1,9})(?!\d)", output)
            if not match or int(match[1]) in owned.values():
                raise ValueError("unrecognized query receipt")
            owned[proto] = int(match[1])
        pause(5)
        first = read()
        started = clock()
        pause(25)
        last = read()
        elapsed = clock() - started
        if not 24 <= elapsed <= 35:
            raise ValueError("interrupted comparison")
        result = {"status": "ok", "seconds": round(elapsed, 2)}
        for proto, pair in first.items():
            packets, volume = (v - u for u, v in zip(pair, last[proto]))
            if min(packets, volume) < 0:
                raise ValueError("counter reset")
            result[proto] = {"packets": packets, "bytes": volume}
    except (OSError, ValueError, UnicodeError, subprocess.SubprocessError):
        result = {"status": "unavailable"}
    finally:
        for ident in reversed(list(owned.values())):
            try:
                command("d", ident)
            except (OSError, ValueError, subprocess.SubprocessError):
                pending.append(ident)
    if pending or command("p") != EMPTY:
        return {"status": "check_queries", "pending": pending}
    return result


if __name__ == "__main__":
    def interrupted(*_):
        raise InterruptedError

    try:
        # Keep cleanup alive if an operator disconnects during the check.
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, interrupted)
        if os.geteuid() != 0:
            raise PermissionError
        data = probe()
    except (OSError, ValueError, subprocess.SubprocessError):
        data = {"status": "unavailable"}
    print(json.dumps(data))
    sys.exit(0 if data["status"] == "ok" else 1)
