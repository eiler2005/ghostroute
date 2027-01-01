"""Publish LAN quality input only. Never write the Console ledger or change a router."""
from collections import Counter
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from zoneinfo import ZoneInfo

MOSCOW = ZoneInfo("Europe/Moscow")
FEED = Path("/var/lib/ghostroute-traffic-feed")
REPO = Path("/opt/ghostroute-console/repo")
PAIR = re.compile(r"traffic_(facts|evidence)-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)\.json")
MAX_PAIR = 384 * 1024 * 1024

# Use the same dedicated account, forced commands, evidence parser, cutoff and
# handoff as the full reader. WAN, proxy and route counters are not LAN evidence.
CAPTURE = r"""
set -euo pipefail
export GHOSTROUTE_ROUTER_ENV_FILE=/opt/ghostroute-console/router.env
test -r "$GHOSTROUTE_ROUTER_ENV_FILE"
. "$GHOSTROUTE_ROUTER_ENV_FILE"
test "$SSH_IDENTITY_FILE" = /opt/ghostroute-console/router-ssh/console_router_ed25519
test "$SSH_KNOWN_HOSTS_FILE" = /opt/ghostroute-console/router-ssh/known_hosts
test -r "$SSH_IDENTITY_FILE"
test -r "$SSH_KNOWN_HOSTS_FILE"
PROJECT_ROOT=$PWD
. modules/shared/lib/router-health-common.sh
. modules/traffic-observatory/lib/lan-flow-read.sh
router_health_load_env >/dev/null
router_ssh "$LAN_FLOW_STATUS_READ" > "$1/lan-flow-facts.status"
router_ssh "$LAN_FLOW_READ" > "$1/lan-flow-facts.tsv"
router_ssh "$DNS_QUERY_READ" > "$1/dns-query-facts.tsv"
router_ssh "$LAN_FLOW_STATUS_READ" | cmp -s - "$1/lan-flow-facts.status"
"""


def trim_flows(path, now):
    """Keep complete groups, including the handoff the trusted reader needs."""
    if now.tzinfo is None:
        raise ValueError("ambiguous time")
    midnight = now.astimezone(MOSCOW).replace(hour=0, minute=0, second=0, microsecond=0)
    offset = 0
    groups = []
    previous = None
    with path.open("rb") as stream:
        for line in stream:
            stamp, sep, _ = line.partition(b"|")
            if not sep or not line.endswith(b"\n"):
                raise ValueError("partial row")
            if stamp != previous:
                end = datetime.strptime(stamp.decode("ascii"), "%Y-%m-%dT%H:%M:%S%z")
                if end > now + timedelta(seconds=30) or (groups and end <= groups[-1][0]):
                    raise ValueError("invalid chronology")
                groups.append((end, offset))
                previous = stamp
            offset += len(line)
        if not groups:
            raise ValueError("empty observations")
        first = max(0, len(groups) - 9)
        if now < midnight + timedelta(hours=1):
            while first and groups[first - 1][0] >= midnight - timedelta(hours=1):
                first -= 1
        stream.seek(groups[first][1])
        retained = stream.read()
    path.write_bytes(retained)


# Only an output limit leaves an independently measured tail. A truncated
# input, a baseline or a failed poll has no usable total.
CAPPED = re.compile(
    r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d{4})\|ok\|reason=sampled\|rows=\d{1,9}"
    r"\|facts=2400\|duration_ms=\d{1,9}\|acct=1\|input_capped=0"
    r"\|dropped_groups=([1-9]\d{0,8})\|dropped_bytes=([1-9]\d{0,15})\|source=conntrack"
    r"(?:\|complete_polls=[0-9T:+,/-]{1,260})?(?:\|observer=[0-9a-z_:,]{1,480})?\n?", re.ASCII)


def utc_stamp(text):
    if not isinstance(text, str) or not text.endswith("Z"):
        raise ValueError("ambiguous timestamp")
    parsed = datetime.fromisoformat(text)
    if parsed.isoformat(timespec="milliseconds").replace("+00:00", "Z") != text:
        raise ValueError("noncanonical timestamp")
    return parsed


def volume_receipt(status, evidence):
    match = CAPPED.fullmatch(status or "")
    if not match:
        raise ValueError("unproven tail")
    end = datetime.strptime(match[1], "%Y-%m-%dT%H:%M:%S%z")
    stamp = end.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    groups, dropped = int(match[2]), int(match[3])
    samples = evidence["flow_samples"]
    rows = [s for s in samples if s["ts"] == stamp]
    if (len(rows) != 2400 or stamp != max(s["ts"] for s in samples) or groups > dropped
            or any(utc_stamp(r["ts"]) >= end for r in evidence["flow_poll_counts"])):
        raise ValueError("mismatched volume receipt")
    start = rows[0].get("interval_start_utc")
    if not 270 <= (end - utc_stamp(start)).total_seconds() <= 330:
        raise ValueError("unbounded volume interval")
    seen, retained = set(), 0
    for row in rows:
        identity = row.get("sample_id")
        up, down, total = (row.get(k) for k in ("out_bytes", "in_bytes", "total_bytes"))
        if (not isinstance(identity, str) or not identity or identity in seen or row.get("status") != "ok"
                or row.get("interval_start_utc") != start
                or row.get("source") not in ("conntrack_connection_delta", "conntrack_event_delta")
                or not all(type(v) is int and v >= 0 for v in (up, down, total)) or not total or up + down != total):
            raise ValueError("inconsistent retained sample")
        seen.add(identity)
        retained += total
    if retained + dropped >= 2**53:
        raise ValueError("unsafe volume total")
    return dict(ts=stamp, facts=len(rows), retainedBytes=retained, droppedGroups=groups, droppedBytes=dropped)


def publish(folder, report, now, status=None):
    evidence = report["traffic_evidence"]
    stamp = report["generated_at"]
    generated = datetime.fromisoformat(stamp)
    window = report["window"]
    if (report["schema_version"] != 3 or evidence["schema_version"] != 1
            or report["source"]["source_report"] != "traffic-evidence" or report["source"]["period"] != "today"
            or generated.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z") != stamp
            or evidence["generated_at"] != stamp or window != evidence["window"]
            or window["period"] != "today" or window["timezone"] != "Europe/Moscow"
            or not window["start_ts_utc"] <= stamp < window["end_ts_utc"]
            or not -30 <= (now - generated).total_seconds() <= 180):
        raise ValueError("invalid generation")
    samples = Counter(row["ts"] for row in evidence["flow_samples"])
    latest = max(samples, key=utc_stamp)
    proof = [row["facts"] for row in evidence["flow_poll_counts"] if row["ts"] == latest]
    if not -30 <= (now - utc_stamp(latest)).total_seconds() <= 600:
        raise ValueError("stale last receipt")
    if "flow_volume_receipt" in evidence:
        raise ValueError("unexpected upstream volume receipt")
    if not proof or (status is not None and "|dropped_groups=0|dropped_bytes=0|source=conntrack" not in status):
        # Keep the original proof list untouched. No synthetic flow, client,
        # direction or destination is created for the unclassified bytes.
        evidence = {**evidence, "flow_volume_receipt": volume_receipt(status, evidence)}
    elif proof != [samples[latest]]:
        raise ValueError("mismatched last receipt")
    mark = folder / ".published"
    key = stamp.replace(":", "-").replace(".", "-")
    if mark.exists():
        last_key, last_sample = mark.read_text().split()
        if key <= last_key or latest <= last_sample:
            return False

    # Install the pair before its watermark. The watcher requires matching
    # stamps, both inputs and stable inodes, and ignores staging directories.
    facts = {k: v for k, v in report.items() if k != "traffic_evidence"}
    with tempfile.TemporaryDirectory(dir=folder) as temp:
        files = []
        size = 0
        for kind, body in (("evidence", evidence), ("facts", facts)):
            stage = Path(temp) / f"traffic_{kind}-{key}.json"
            stage.write_text(json.dumps(body, separators=(",", ":"), ensure_ascii=False))
            size += stage.stat().st_size
            stage.chmod(0o640)
            files.append(stage)
        if size > MAX_PAIR:
            raise ValueError("oversized input")
        marker = Path(temp) / mark.name
        marker.write_text(f"{key} {latest}\n")
        installed = []
        try:
            for stage in files:
                dest = folder / stage.name
                os.replace(stage, dest)
                installed.append(dest)
            os.replace(marker, mark)
        except OSError:
            for dest in installed:
                dest.unlink(missing_ok=True)
            raise
    entries = [(p, m[2]) for p in folder.iterdir() if (m := PAIR.fullmatch(p.name))
               and not p.is_symlink() and p.is_file()]
    # Keep one complete predecessor for readers already processing it.
    complete = {k for k, n in Counter(k for _, k in entries).items() if n == 2 and k < key}
    keep = {key, max(complete, default=None)}
    for path, old in entries:
        if old < key and old not in keep:
            path.unlink()
    return True


def collect(state):
    subprocess.run(["bash", "-c", CAPTURE, "capture", str(state)], check=True,
                   cwd=REPO, stderr=subprocess.DEVNULL, timeout=50)
    trim_flows(state / "lan-flow-facts.tsv", datetime.now(timezone.utc))
    env = dict(os.environ, GHOSTROUTE_TRAFFIC_STATE_DIR=str(state),
               GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_LAN="0",
               GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE="0", TMPDIR=str(state))
    reader = REPO / "modules/traffic-observatory/bin/traffic-facts"
    with (state / "pair.json").open("w+b") as result:
        subprocess.run([reader, "--json", "today", "--with-evidence"], cwd=REPO, env=env,
                       check=True, stdout=result, stderr=subprocess.DEVNULL, timeout=90)
        if result.tell() > MAX_PAIR:
            raise ValueError("oversized report")
        result.seek(0)
        return json.load(result)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        with tempfile.TemporaryDirectory() as work:
            snapshot = collect(Path(work))
            with (Path(work) / "lan-flow-facts.status").open("r", encoding="ascii") as source:
                status = source.read(4097)
            if len(status) > 4096:
                raise ValueError("oversized sampler status")
            changed = publish(FEED, snapshot, datetime.now(timezone.utc), status)
            print("LAN observation published" if changed else "LAN observation unchanged")
    except Exception as error:
        print("LAN observation unavailable", type(error).__name__, file=sys.stderr)
        sys.exit(1)
