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
staging=
# The pinned release contains only public lists and a start timestamp.
# Keep the short-lived read outside the networkless worker and out of its logs.
pilot_read() {
    cd /opt/ghostroute-console/repo
    timeout 18 runuser -u ghostroute_readonly -- /bin/bash -ec '
        export GHOSTROUTE_ROUTER_ENV_FILE=/opt/ghostroute-console/router.env
        . "$GHOSTROUTE_ROUTER_ENV_FILE"
        test "$SSH_IDENTITY_FILE" = /opt/ghostroute-console/router-ssh/console_router_ed25519
        test "$SSH_KNOWN_HOSTS_FILE" = /opt/ghostroute-console/router-ssh/known_hosts
        PROJECT_ROOT=$PWD
        . modules/shared/lib/router-health-common.sh
        router_health_load_env >/dev/null
        router_ssh ghostroute-names-pilot-read'
}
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
        # Close an interrupted comparison without reviving the earlier
        # service-hint experiment or contacting the retired router export.
        if [ -f "$here/pilot/retired" ]; then
            test ! -L "$here/pilot/retired" && test ! -e "$here/pilot/first" || exit 1
            test "$(cat "$here/pilot/retired")" = closed || exit 1
            set -- --env NAMES_PILOT_PATTERN=cycle "$@"
            plan=$here/pilot/service-hour
            if [ -f "$plan" ] && [ ! -L "$plan" ]; then
                first=$(cat "$plan")
                printf '%s\n' "$first" | grep -Eq '^[1-9][0-9]{9}$'
                test "$((first % 300))" -eq 60
                now=$(date +%s)
                if [ "$now" -ge "$first" ] && [ "$now" -lt "$((first + 4500))" ]; then
                    set -- --env "TRAFFIC_SERVICE_HOUR=$first" "$@"
                    catalog=/var/lib/ghostroute-network-catalog/networks.json
                    if [ -f "$catalog" ] && [ ! -L "$catalog" ]; then
                        set -- --mount "type=bind,src=$catalog,dst=/networks.json,readonly" "$@"
                    fi
                fi
            fi
        elif [ -f "$here/pilot/first" ]; then
            first=$(cat "$here/pilot/first")
            printf '%s\n' "$first" | grep -Eq '^[1-9][0-9]{9}$'
            now=$(date +%s)
            slots=60
            if [ -f "$here/pilot/slots" ]; then
                slots=$(cat "$here/pilot/slots")
                case "$slots" in 60|288) ;; *) exit 1 ;; esac
            fi
            pattern=cycle
            if [ -f "$here/pilot/pattern" ]; then
                pattern=$(cat "$here/pilot/pattern")
                [ "$pattern" = paired ] && [ "$slots" = 288 ] || exit 1
            fi
            end=$((first + slots * 300))
            # Keep the mail/UDP cutoff even once the temporary permission expires.
            set -- --env "NAMES_PILOT_PATTERN=$pattern" --env "NAMES_PILOT_SLOTS=$slots" --env "NAMES_PILOT_FIRST=$first" "$@"
            if [ "$now" -ge "$first" ] && [ "$now" -lt "$((end + 1800))" ]; then
                staging=$(mktemp -d /run/ghostroute-names.XXXXXXXX)
                trap 'rm -f "$staging/batch"; rmdir "$staging"' EXIT
                if [ "$now" -ge "$((end + 900))" ] ||
                   ! (ulimit -f 2048; pilot_read) >"$staging/batch" 2>/dev/null; then
                    : > "$staging/batch"
                fi
                chown 10000:10000 "$staging/batch"
                set -- --mount "type=bind,src=$here/pilot,dst=/pilot,readonly" \
                    --mount "type=bind,src=$staging/batch,dst=/batch,readonly" "$@"
            fi
        fi
        ;;
    names)
        test "$#" -eq 1
        first=$(cat "$here/pilot/first")
        printf '%s\n' "$first" | grep -Eq '^[1-9][0-9]{9}$'
        set -- --mount "type=bind,src=$store,dst=/out,readonly" \
            "ghostroute-traffic-intelligence:$rev" --max-old-space-size=128 "$entry" names /out "$first"
        ;;
    report|"report --private")
        test "$1" = report
        set -- --mount "type=bind,src=$store,dst=/out,readonly" \
            "ghostroute-traffic-intelligence:$rev" --max-old-space-size=256 "$entry" report /out ${2:+"$2"}
        ;;
    *) exit 64 ;;
esac
docker run --rm --pull never --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --pids-limit 32 --memory 448m --memory-swap 448m \
    --cpus 0.35 --user 10000:10000 --ulimit core=0 --log-driver none \
    --mount "type=bind,src=$here/bin,dst=/analysis/bin,readonly" \
    --mount "type=bind,src=$here/lib,dst=/analysis/lib,readonly" \
    --env "TRAFFIC_ANALYZER_REVISION=$rev" --workdir /analysis --entrypoint node "$@"
