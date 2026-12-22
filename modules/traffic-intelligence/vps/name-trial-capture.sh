#!/bin/sh
# One private, read-only snapshot of at most 20 hours of reconciled facts.
# Invoke from a private trial directory containing name-trial.mjs.
set -eu
umask 077
cd "$(dirname "$0")"
mode=snapshot
prefix=polls
maximum=240
settle=0
if [ "${1:-}" = --v2 ]; then
  shift
  mode=snapshot-v2
  prefix=polls-v2
  maximum=24
  settle=30
fi
[ "$#" -eq 2 ] || exit 2
case "$1$2" in *[!0-9]*|'') exit 2 ;; esac
[ "${#1}" = 10 ] && [ -n "$2" ] && [ "$2" -ge 1 ] && [ "$2" -le "$maximum" ] || exit 2
start="$1"
slots="$2"
[ "$((start % 300))" = 60 ] || exit 2
[ "$(date +%s)" -ge "$((start + slots * 300 + settle))" ] || exit 2
out="$prefix-$start.json"
[ ! -e "$out" ] || exit 1
stage="$(mktemp "./.polls-$start.XXXXXX")"
trap 'rm -f -- "$stage"' EXIT
docker exec -i -w /traffic-intelligence/lib ghostroute-console \
  node --max-old-space-size=96 --input-type=module - "$mode" /data/ghostroute.db "$start" "$slots" \
  <name-trial.mjs >"$stage"
python3 -I -S -B - "$stage" "$start" "$slots" "$mode" <<'PY'
import json
import sys
with open(sys.argv[1]) as f:
    data = json.load(f)
start, count = map(int, sys.argv[2:4])
polls = data["polls"]
if (data["diagnosticOnly"] is not True or data["start"] != start or data["slots"] != count
        or len(polls) != count or any(p["epoch"] != start + 300*i for i, p in enumerate(polls))
        or (sys.argv[4] == "snapshot-v2" and data.get("version") != 2)):
    raise SystemExit("Unexpected trial structure")
print("retained polls", sum(p["samples"] > 0 for p in polls), "of", count,
      "polls with excluded rows", sum(p["excluded"] > 0 for p in polls))
PY
mv "$stage" "$out"
