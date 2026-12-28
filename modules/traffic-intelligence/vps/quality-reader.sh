#!/bin/sh
# One-shot quality reader for UI-only releases. Does not reload the watcher.
set -eu
here=$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)
base=/opt/ghostroute-traffic-intelligence
data=/opt/ghostroute-console/data/traffic-types
rev=$(cat "$here/source")
case "$rev" in *[!a-f0-9]*) exit 1 ;; esac
test "${#rev}" = 40 && test "$rev" = "$(cat "$base/active")" || exit 1
test -d "$data" && test ! -L "$data" || exit 1
exec docker run --rm --pull never --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --pids-limit 32 --user 10000:10000 \
    --memory 192m --memory-swap 192m --cpus 0.35 --ulimit core=0 --log-driver none \
    --mount "type=bind,src=$here/bin,dst=/analysis/bin,readonly" \
    --mount "type=bind,src=$here/lib,dst=/analysis/lib,readonly" \
    --mount "type=bind,src=$data,dst=/out,readonly" \
    --workdir /analysis --entrypoint node "ghostroute-traffic-intelligence:$rev" \
    bin/release-quality.mjs "$@"
