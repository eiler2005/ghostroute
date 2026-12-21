#!/bin/sh
set -eu

# Read the full helper before replacing it as part of a restore.
exec /opt/bin/python3 -I -B - "$@" <<'PY'
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path("/")
BASE = Path("/opt/etc/ghostroute-egress-emergency")
LOCK = Path("/tmp/ghostroute-egress-emergency.lock")
BACKUPS = Path(os.environ.get("GHOSTROUTE_LAST_GOOD_DIR", "/jffs/backups/ghostroute-last-good")).resolve()
MANIFEST = ".ghostroute-last-good.json"
FIXED = {
    "jffs/configs/dnsmasq.conf.add", "jffs/configs/dnsmasq-stealth.conf.add",
    "jffs/configs/dnsmasq-vps-managed.conf.add", "jffs/configs/dnsmasq-vpn-upstream.conf.add",
    "jffs/configs/dnsmasq-autodiscovered.conf.add", "jffs/configs/domains-no-vpn.txt",
    "jffs/configs/auto-domain-boundaries.txt",
    "jffs/configs/router_configuration.static_nets", "jffs/configs/router_configuration.no_vpn_ip_ports",
    "jffs/scripts/ghostroute-runtime.env", "jffs/scripts/stealth-route-init.sh",
    "jffs/scripts/health-monitor/env", "opt/etc/sing-box/config.json", "opt/etc/dnscrypt-proxy.toml",
    "opt/etc/sing-box/rule-sets/stealth-domains.json", "opt/etc/sing-box/rule-sets/stealth-static.json",
}
CATALOG = {"domain-auto-add.sh", "update-blocked-list.sh"}


def targets(stage):
    names = FIXED.copy()
    # Enumerate only staged scripts, never the live collector/history trees.
    for folder in ("scripts", "scripts/health-monitor"):
        for path in (stage / folder).iterdir():
            if path.is_file():
                dest = "addons/x3mRouting" if path.name in CATALOG else folder
                names.add(f"jffs/{dest}/{path.name}")
    return names


def capture(stage, stamp):
    if not re.fullmatch(r"[0-9]{14}", stamp):
        raise SystemExit("Invalid runtime bundle timestamp")
    BACKUPS.mkdir(parents=True, exist_ok=True)
    bundle = BACKUPS / f"router-runtime-{stamp}.tgz"
    if bundle.exists():
        raise SystemExit("A runtime bundle already exists for this timestamp")
    hashes = {}
    with tempfile.TemporaryDirectory(dir=BACKUPS) as tmp:
        pending = Path(tmp) / bundle.name
        with tarfile.open(pending, "w:gz") as archive:
            for name in sorted(targets(stage)):
                source = ROOT / name
                if source.is_symlink() or (source.exists() and not source.is_file()):
                    raise SystemExit(f"Cannot safely archive non-regular file {name}")
                if not source.exists():
                    hashes[name] = None
                    continue
                content = source.read_bytes()
                hashes[name] = hashlib.sha256(content).hexdigest()
                info = tarfile.TarInfo(name)
                info.mode = source.stat().st_mode & 0o777
                info.size = len(content)
                archive.addfile(info, io.BytesIO(content))
            manifest = json.dumps(hashes).encode()
            info = tarfile.TarInfo(MANIFEST)
            info.size = len(manifest)
            archive.addfile(info, io.BytesIO(manifest))
        pending.replace(bundle)
        link = Path(tmp) / "router-runtime-latest.tgz"
        link.symlink_to(bundle.name)
        link.replace(BACKUPS / link.name)
    print(f"last-good router runtime bundle: {bundle}")


def allowed(name):
    return (name in FIXED or name in {"jffs/addons/x3mRouting/" + item for item in CATALOG}
            or re.fullmatch(r"jffs/scripts/(health-monitor/)?[a-zA-Z0-9][a-zA-Z0-9._-]*", name))


def restore(bundle, lease):
    bundle = bundle.resolve()
    if bundle.parent != BACKUPS or not bundle.match("router-runtime-*.tgz") or not bundle.is_file():
        raise SystemExit("No selected router runtime bundle in the backup directory")
    files = {}
    problems = []
    with tarfile.open(bundle, "r:gz") as archive:
        manifest = None
        for entry in archive:
            if entry.isdir():
                continue
            if not entry.isfile():
                raise SystemExit("Unexpected link or special file in runtime bundle")
            if entry.name == MANIFEST:
                manifest = json.load(archive.extractfile(entry))
            elif allowed(entry.name):
                files[entry.name] = (archive.extractfile(entry).read(), entry.mode & 0o777)
            else:
                problems.append("Unrecognized bundle member skipped")
    if not files:
        raise SystemExit("No restorable files in runtime bundle")
    if manifest is None:
        problems.append("Partial legacy bundle. Coverage of scripts and new files is unknown")
    else:
        actual = {name: hashlib.sha256(data).hexdigest() for name, (data, _) in files.items()}
        if actual != {name: value for name, value in manifest.items() if value is not None}:
            raise SystemExit("Runtime bundle checksum or file list mismatch")
        for name, digest in manifest.items():
            if digest is None and allowed(name) and os.path.lexists(ROOT / name):
                problems.append(f"New file retained for manual review: {name}")
    if any((ROOT / name).is_symlink() for name in files):
        raise SystemExit("Refusing to replace a symlink during runtime restore")
    for name, (data, mode) in files.items():
        path = ROOT / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
            candidate = Path(tmp) / path.name
            candidate.write_bytes(data)
            candidate.chmod(mode)
            candidate.replace(path)

    def run(label, command, **kwargs):
        try:
            subprocess.run(command, check=True, **kwargs)
        except (OSError, subprocess.CalledProcessError):
            problems.append(f"Required restore step failed: {label}")

    for name in ("S99sing-box", "S99singbox"):
        init = ROOT / "opt/etc/init.d" / name
        if os.access(init, os.X_OK):
            # Only the guarded init borrows this lease. Its wrapper closes the
            # descriptor before launching the daemon. Other hooks never inherit it.
            guard = BASE / "guard.py"
            options = {}
            if guard.exists() and b"guard.py" in init.read_bytes():
                fd = lease.fileno()
                options = dict(pass_fds=(fd,), env=dict(os.environ, GR_EGRESS_LOCK_FD=str(fd)))
            run("sing-box restart", [init, "restart"], **options)
            break
    else:
        problems.append("Missing sing-box init")
    for hook in ("nat-start", "firewall-start"):
        run(hook, ["/bin/sh", ROOT / "jffs/scripts" / hook])
    run("dnsmasq restart", ["service", "restart_dnsmasq"])
    print("Readiness unverified. Run live-check --active-probe --deploy-gate and channel-anyt-check separately.")
    if problems:
        raise SystemExit("\n".join(problems))


os.umask(0o077)
os.environ.pop("GR_EGRESS_GUARD_WRAPPED", None)
with LOCK.open("a") as lease:
    try:
        fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        raise SystemExit("Recovery lease busy")
    state = BASE / "state.json"
    current = json.loads(state.read_text()) if state.exists() else {"selected": "normal"}
    if ((BASE / "enabled").exists() or (BASE / "transition.json").exists()
            or current.get("selected") != "normal" or current.get("latched")):
        raise SystemExit("Emergency controller must be disarmed, idle and on the normal profile")
    if sys.argv[1:2] == ["--capture"] and len(sys.argv) == 4:
        capture(Path(sys.argv[2]), sys.argv[3])
    elif len(sys.argv) <= 2:
        restore(Path(sys.argv[1]) if len(sys.argv) == 2 else BACKUPS / "router-runtime-latest.tgz", lease)
    else:
        raise SystemExit("Expected one optional runtime bundle path")
PY
