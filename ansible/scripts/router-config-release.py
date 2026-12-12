#!/opt/bin/python3
"""Check and publish the router configuration under the emergency controller lease."""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys


BASE = Path("/opt/etc/ghostroute-egress-emergency")
LOCK = Path("/tmp/ghostroute-egress-emergency.lock")


def require_disarmed():
    if (BASE / "enabled").exists() or (BASE / "transition.json").exists():
        raise SystemExit("Disarm the emergency controller and finish recovery before deployment")
    state = BASE / "state.json"
    if state.exists():
        current = json.loads(state.read_text())
        if current.get("selected") != "normal" or current.get("latched"):
            raise SystemExit("Deployment cannot change a latched or unknown profile")


def publish(lease, live, candidate, init, caddy):
    if candidate.parent != live.parent or candidate == live or candidate.is_symlink():
        raise SystemExit("Expected a separate candidate beside the live configuration")
    if candidate.stat().st_mode & 0o777 != 0o600:
        raise SystemExit("Expected a private configuration candidate")
    if live.exists() and live.read_bytes() == candidate.read_bytes():
        if live.stat().st_mode & 0o777 != 0o600:
            live.chmod(0o600)
            return "published"
        return "unchanged"

    running = caddy and os.access(caddy, os.X_OK) and subprocess.check_output(
        [caddy, "status"], text=True).strip() == "running"
    try:
        if running:
            subprocess.run([caddy, "stop"], check=True)
        # The installed init guard borrows this descriptor. Acquiring a second
        # lease while the parent holds LOCK_EX would deadlock.
        fd = lease.fileno()
        env = dict(os.environ, GR_EGRESS_LOCK_FD=str(fd))
        env.pop("GR_EGRESS_GUARD_WRAPPED", None)
        result = subprocess.run([init, "check-config", candidate], env=env, pass_fds=(fd,),
                                capture_output=True, timeout=60)
        if result.returncode:
            raise SystemExit("sing-box rejected the candidate. Live configuration preserved")
    finally:
        if running:
            subprocess.run([caddy, "start"], check=True)

    with candidate.open("rb") as stream:
        os.fsync(stream.fileno())
    os.replace(candidate, live)
    directory = os.open(live.parent, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)
    return "published"


def main():
    os.umask(0o077)
    with LOCK.open("a") as lease:
        try:
            fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("Egress recovery lease is busy. Retry after the current operation")
        require_disarmed()
        if sys.argv[1:] == ["preflight"]:
            return
        if sys.argv[1:2] != ["publish"] or len(sys.argv) != 6:
            raise SystemExit("Expected preflight or publish LIVE CANDIDATE INIT CADDY")
        print(publish(lease, Path(sys.argv[2]), Path(sys.argv[3]), sys.argv[4], sys.argv[5]))


if __name__ == "__main__":
    main()
