#!/usr/bin/env python3
"""Read one anonymous comparison per scheduled slot on the operator computer."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import time

from compare import day

LAB = Path(__file__).resolve().parents[2] / "bin/traffic-lab"


def watch(first, slots):
    """Use wall time for the grid. Never catch up by replaying the latest slice."""
    if not first <= time.time() <= first + 300 * slots:
        raise ValueError("outside pilot")
    missed = 0
    for index in range(slots):
        start = first + index * 300
        delay = start + 345 - time.time()
        if delay > 345:
            raise ValueError("clock moved backwards")
        if delay > 0:
            time.sleep(delay)
        if time.time() >= start + 570:
            continue
        try:
            result = subprocess.run([LAB, "compare"], check=True, capture_output=True,
                                    stdin=subprocess.DEVNULL, timeout=30)
            row = json.loads(result.stdout)
            if not start <= row["start"] <= start + 30:
                raise ValueError("wrong slot")
            day([row], first)
        except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError):
            missed += 1
            print(f"Unavailable comparison in slot {index + 1}", file=sys.stderr)
            if missed == 3:
                raise ValueError("three consecutive misses")
            continue
        missed = 0
        print(json.dumps(row, separators=(",", ":")), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("first", type=int, help="first scheduled baseline, UNIX seconds")
    parser.add_argument("--slots", type=int, default=4, choices=(4, 288))
    args = parser.parse_args()
    try:
        watch(args.first, args.slots)
    except ValueError:
        sys.exit("Comparison unavailable. Verify pilot health and the scheduled baseline.")
