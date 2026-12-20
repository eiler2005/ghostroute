#!/usr/bin/env python3
"""Trusted remote helper for the standalone USB observation CLI. No pilot dependencies."""
import os
from pathlib import Path
import re
import subprocess

HERE = Path(__file__).resolve().parent
BASE = """set -eu
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin:/opt/sbin:/opt/bin
root=/tmp/ghostroute-io-watch
awk '/^Uid:/{root=($3==0)} END{exit !root}' /proc/self/status
awk '$2=="/tmp" && $3=="tmpfs" && $4 !~ /noexec/ {good=1} END{exit !good}' /proc/mounts
test ! -L "$root"
"""
ENTER = """cd "$root"
test "$(ls -nd . | awk '{print $1,$3}')" = "drwx------ 0"
export TMPDIR="$root"
"""
RAM_BASE = BASE.replace("/tmp/ghostroute-io-watch", "/tmp/ghostroute-ram-pilot")


def remote(cmd, payload=b""):
    alias = os.environ.get("GHOSTROUTE_PILOT_SSH_ALIAS")
    if alias:
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", alias):
            raise ValueError
        argv = ["ssh", "-o", "StrictHostKeyChecking=yes", "-o", "ForwardAgent=no",
                "-o", "BatchMode=yes", "-o", "ConnectTimeout=12", alias, cmd]
    else:
        argv = ["/bin/bash", "-c", 'source "$1" && router_health_load_env >/dev/null && router_ssh "$2"',
                "pilot", str(HERE.parents[1] / "shared/lib/router-health-common.sh"), cmd]
    result = subprocess.run(argv, input=payload, capture_output=True, timeout=90)
    if result.returncode:
        # Keep endpoints, diagnostics from the shell and all input records private.
        reasons = re.findall(rb"^(storage|memory|dns|swap|load|busy|clock|directory|[A-Za-z]+Error)$",
                             result.stderr, re.MULTILINE)
        raise SystemExit("Pilot request failed: " + (reasons[-1].decode() if reasons else "check access and RAM"))
    return result.stdout
