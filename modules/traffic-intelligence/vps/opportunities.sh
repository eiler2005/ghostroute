#!/bin/sh
# The analyzer image supplies Node only. The reviewed modules and inputs are read-only.
set -eu
umask 077
here=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd -P)
ti=/opt/ghostroute-traffic-intelligence
store=/var/lib/ghostroute-traffic-opportunities
feed=/var/lib/ghostroute-traffic-feed
quality=/opt/ghostroute-console/data/traffic-types
rev=$(cat "$here/source")
printf '%s\n' "$rev" | grep -Eq '^[0-9a-f]{40}$'
test "$rev" = "$(cat "$ti/active")"
test -d "$store" && test ! -L "$store" || exit 1
entry=bin/traffic-opportunities.mjs
case "$*" in
    collect)
        test "$#" -eq 1
        test -d "$feed" && test ! -L "$feed" && test -d "$quality" && test ! -L "$quality" || exit 1
        # The next pair still contains the last nine polls. Yield to production under pressure.
        awk '/^MemAvailable:/{ok=$2>=1048576} END {exit !ok}' /proc/meminfo
        df -Pk "$store" | awk 'END {exit !($4>=1048576)}'
        set -- --mount "type=bind,src=$feed,dst=/in,readonly" \
            --mount "type=bind,src=$quality,dst=/quality,readonly" \
            --mount "type=bind,src=$store,dst=/out" \
            "ghostroute-traffic-intelligence:$rev" --max-old-space-size=256 "$entry" collect /out /in /quality
        ;;
    report|"report --private")
        test "$1" = report
        set -- --mount "type=bind,src=$store,dst=/out,readonly" \
            "ghostroute-traffic-intelligence:$rev" --max-old-space-size=256 "$entry" report /out ${2:+"$2"}
        ;;
    *) exit 64 ;;
esac
exec docker run --rm --pull never --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --pids-limit 32 --memory 448m --memory-swap 448m \
    --cpus 0.35 --user 10000:10000 --ulimit core=0 --log-driver none \
    --mount "type=bind,src=$here/bin,dst=/analysis/bin,readonly" \
    --mount "type=bind,src=$here/lib,dst=/analysis/lib,readonly" \
    --env "TRAFFIC_ANALYZER_REVISION=$rev" --workdir /analysis --entrypoint node "$@"
