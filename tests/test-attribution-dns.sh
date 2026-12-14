#!/bin/bash
# Compare identical transactions with and without resolver serials.
set -euo pipefail
umask 077
root="$(cd "$(dirname "$0")/.." && pwd)"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
sampler="$root/modules/traffic-observatory/router/dns-query-snapshot"
grep -qx 'log-queries=extra' "$root/configs/dnsmasq-logging.conf.add"

cat > "$scratch/extra.log" <<'LOG'
May 11 09:00:00 dnsmasq[111]: 1 192.0.2.1/1001 query[A] video.invalid from 192.0.2.1
May 11 09:00:00 dnsmasq[111]: 2 192.0.2.2/1002 query[A] video.invalid from 192.0.2.2
May 11 09:00:01 dnsmasq[111]: 2 192.0.2.2/1002 cached video.invalid is 198.51.100.20
May 11 09:00:02 dnsmasq[111]: 1 192.0.2.1/1001 reply video.invalid is <CNAME>
May 11 09:00:03 dnsmasq[111]: 1 192.0.2.1/1001 reply delivery.invalid is 198.51.100.10
May 11 09:00:03 dnsmasq[111]: 3 192.0.2.1/1001 query[A] unresolved.invalid from 192.0.2.1
May 11 09:00:03 dnsmasq[111]: 3 192.0.2.2/1001 reply unresolved.invalid is 198.51.100.30
LOG
sed -E 's# [0-9]+ [0-9.]+/[0-9]+ # #' "$scratch/extra.log" > "$scratch/plain.log"
for mode in extra plain; do
  GHOSTROUTE_TRAFFIC_STATE_DIR="$scratch/$mode" \
    GHOSTROUTE_DNSMASQ_LOG="$scratch/$mode.log" "$sampler"
  awk -F'|' '$6=="answer" {print $2,$3,$5}' "$scratch/$mode/dns-query-facts.tsv" |
    LC_ALL=C sort > "$scratch/$mode.answers"
done
diff -u - "$scratch/extra.answers" <<'EXPECTED'
192.0.2.1 video.invalid 198.51.100.10
192.0.2.2 video.invalid 198.51.100.20
EXPECTED
# Plain mode cannot see the mismatched requester and accepts the wrong reply.
grep -qxF '192.0.2.1 unresolved.invalid 198.51.100.30' "$scratch/plain.answers"
! grep -q 'video.invalid' "$scratch/plain.answers" || exit 1
echo 'DNS control: 2 verified numbered replies and 0 false matches. Plain control lost both and accepted one false match.'
