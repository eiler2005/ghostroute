#!/bin/bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

cat > "$TMP_DIR/dnsmasq.log" <<'EOF'
May 11 09:00:00 dnsmasq[123]: query[A] example.invalid from 192.168.1.10
May 11 09:00:00 dnsmasq[123]: reply example.invalid is 192.0.2.20
May 11 09:01:00 dnsmasq[123]: query[AAAA] ipv6.example.invalid from 192.168.1.10
May 11 09:01:00 dnsmasq[123]: reply ipv6.example.invalid is 2001:db8::20
EOF

GHOSTROUTE_TRAFFIC_STATE_DIR="$TMP_DIR" \
GHOSTROUTE_DNSMASQ_LOG="$TMP_DIR/dnsmasq.log" \
  "$PROJECT_ROOT/modules/traffic-observatory/router/dns-query-snapshot"

test -s "$TMP_DIR/dns-query-facts.tsv"
grep -q 'example.invalid' "$TMP_DIR/dns-query-facts.tsv"
grep -q '192.0.2.20' "$TMP_DIR/dns-query-facts.tsv"
grep -q 'ipv6.example.invalid' "$TMP_DIR/dns-query-facts.tsv"
grep -q '2001:db8::20' "$TMP_DIR/dns-query-facts.tsv"
grep -q -- '-05-11T09:00:00.*example.invalid.*source_seconds' "$TMP_DIR/dns-query-facts.tsv"

initial_rows=$(wc -l < "$TMP_DIR/dns-query-facts.tsv")
run_sampler() {
  GHOSTROUTE_TRAFFIC_STATE_DIR="$TMP_DIR" GHOSTROUTE_DNSMASQ_LOG="$TMP_DIR/dnsmasq.log" \
    "$PROJECT_ROOT/modules/traffic-observatory/router/dns-query-snapshot"
}
run_sampler
test "$(wc -l < "$TMP_DIR/dns-query-facts.tsv")" -eq "$initial_rows"
printf '%s\n' 'May 11 09:02:00 dnsmasq[123]: query[A] next.invalid from 192.168.1.10' >> "$TMP_DIR/dnsmasq.log"
run_sampler
test "$(wc -l < "$TMP_DIR/dns-query-facts.tsv")" -eq "$((initial_rows + 1))"
mv "$TMP_DIR/dnsmasq.log" "$TMP_DIR/old.log"
printf '%s\n' 'May 11 09:03:00 dnsmasq[123]: query[A] rotated.invalid from 192.168.1.10' > "$TMP_DIR/dnsmasq.log"
run_sampler
grep -q 'rotated.invalid' "$TMP_DIR/dns-query-facts.tsv"
: > "$TMP_DIR/dnsmasq.log"
run_sampler
printf '%s\n' 'May 11 09:04:00 dnsmasq[123]: query[A] truncated.invalid from 192.168.1.10' > "$TMP_DIR/dnsmasq.log"
run_sampler
grep -q 'truncated.invalid' "$TMP_DIR/dns-query-facts.tsv"
before=$(wc -l < "$TMP_DIR/dns-query-facts.tsv")
printf '%s' 'May 11 09:05:00 dnsmasq[123]: query[A] unfinished.invalid' >> "$TMP_DIR/dnsmasq.log"
run_sampler
test "$(wc -l < "$TMP_DIR/dns-query-facts.tsv")" -eq "$before"
printf '%s\n' ' from 192.168.1.10' >> "$TMP_DIR/dnsmasq.log"
run_sampler
test "$(wc -l < "$TMP_DIR/dns-query-facts.tsv")" -eq "$((before + 1))"

# Feed the same incremental log reader used on the router. A cached response
# can have several addresses, and IPv4 and IPv6 lookups can interleave.
cat >> "$TMP_DIR/dnsmasq.log" <<'EOF'
May 11 09:06:00 dnsmasq[123]: query[A] Media.example.invalid. from 192.0.2.10
May 11 09:06:00 dnsmasq[123]: query[AAAA] media.example.invalid from 192.0.2.11
May 11 09:06:00 dnsmasq[123]: cached media.example.invalid is 198.51.100.40
May 11 09:06:00 dnsmasq[123]: cached media.example.invalid is 198.51.100.41
May 11 09:06:00 dnsmasq[123]: reply media.example.invalid is 2001:db8::40
May 11 09:06:01 dnsmasq[123]: query[A] shared.example.invalid from 192.0.2.10
May 11 09:06:01 dnsmasq[123]: query[A] shared.example.invalid from 192.0.2.11
May 11 09:06:02 dnsmasq[123]: reply shared.example.invalid is 198.51.100.42
May 11 09:06:02 dnsmasq[123]: cached shared.example.invalid is 198.51.100.43
May 11 09:06:02 dnsmasq[123]: query[A] media.example.invalid from 192.0.2.11
May 11 09:06:02 dnsmasq[123]: reply media.example.invalid is 198.51.100.46
May 11 09:06:03 dnsmasq[123]: query[A] negative.example.invalid from 192.0.2.10
May 11 09:06:03 dnsmasq[123]: cached negative.example.invalid is <CNAME>
May 11 09:06:03 dnsmasq[123]: cached negative.example.invalid is NODATA-IPv4
May 11 09:06:03 dnsmasq[123]: cached negative.example.invalid is 999.0.0.1
May 11 09:06:03 dnsmasq[123]: cached negative.example.invalid is 2001:db8::42
May 11 09:06:03 dnsmasq[123]: cached-stale negative.example.invalid is 198.51.100.44
May 11 09:06:04 dnsmasq[123]: query[AAAA] malformed.example.invalid from 192.0.2.10
May 11 09:06:04 dnsmasq[123]: cached malformed.example.invalid is dead
May 11 09:06:04 dnsmasq[123]: cached malformed.example.invalid is 2001:::1
May 11 09:06:15 dnsmasq[123]: query[A] shared.example.invalid from 192.0.2.11
May 11 09:06:16 dnsmasq[123]: cached shared.example.invalid is 198.51.100.47
May 11 09:07:04 dnsmasq[123]: reply malformed.example.invalid is 2001:db8::3
May 11 09:07:04 dnsmasq[123]: query[A] split.example.invalid from 192.0.2.10
EOF
run_sampler
printf '%s\n' 'May 11 09:07:04 dnsmasq[123]: cached split.example.invalid is 198.51.100.45' >> "$TMP_DIR/dnsmasq.log"
run_sampler
awk -F'|' '$6 == "answer" && $3 ~ /\.example\.invalid$/ && $3 != "ipv6.example.invalid" {
  print $2, $3, $4, $5
}' "$TMP_DIR/dns-query-facts.tsv" > "$TMP_DIR/answers"
diff -u - "$TMP_DIR/answers" <<'EOF'
192.0.2.10 media.example.invalid A 198.51.100.40
192.0.2.10 media.example.invalid A 198.51.100.41
192.0.2.11 media.example.invalid AAAA 2001:db8::40
192.0.2.11 shared.example.invalid A 198.51.100.47
192.0.2.10 split.example.invalid A 198.51.100.45
EOF

# Restore only query state. An intervening quiet poll, identical requests
# and several replies must not cause any previous rows to be emitted again.
cat >> "$TMP_DIR/dnsmasq.log" <<'EOF'
May 11 09:08:00 dnsmasq[123]: query[A] repeat.invalid from 192.0.2.10
May 11 09:08:00 dnsmasq[123]: query[A] conflict.invalid from 192.0.2.10
May 11 09:08:00 dnsmasq[123]: query[A] valid.invalid from 192.0.2.10
May 11 09:08:00 dnsmasq[123]: query[A] stale.invalid from 192.0.2.10
May 11 09:08:00 dnsmasq[123]: query[A] future.invalid from 192.0.2.10
EOF
run_sampler
run_sampler
cat >> "$TMP_DIR/dnsmasq.log" <<'EOF'
May 11 09:08:00 dnsmasq[123]: query[A] repeat.invalid from 192.0.2.10
May 11 09:08:01 dnsmasq[123]: query[A] conflict.invalid from 192.0.2.11
May 11 09:08:01 dnsmasq[123]: cached repeat.invalid is 198.51.100.50
EOF
run_sampler
cat >> "$TMP_DIR/dnsmasq.log" <<'EOF'
May 11 09:08:03 dnsmasq[123]: reply conflict.invalid is 198.51.100.51
May 11 09:08:04 dnsmasq[123]: reply repeat.invalid is 198.51.100.52
May 11 09:07:59 dnsmasq[123]: reply future.invalid is 198.51.100.53
May 11 09:08:10 dnsmasq[123]: reply valid.invalid is 198.51.100.54
May 11 09:08:11 dnsmasq[123]: reply stale.invalid is 198.51.100.55
EOF
run_sampler
test "$(grep -c '|repeat.invalid|A||query|' "$TMP_DIR/dns-query-facts.tsv")" -eq 2
awk -F'|' '$5 ~ /^198\.51\.100\.5[0-5]$/ {print $2,$3,$5}' "$TMP_DIR/dns-query-facts.tsv" > "$TMP_DIR/split-answers"
diff -u - "$TMP_DIR/split-answers" <<'EOF'
192.0.2.10 repeat.invalid 198.51.100.50
192.0.2.10 repeat.invalid 198.51.100.52
192.0.2.10 valid.invalid 198.51.100.54
EOF

# Date, offset, missing source times and fractional seconds are part of
# the request/response guard, independently of the polling interval.
cat >> "$TMP_DIR/dnsmasq.log" <<'EOF'
2026-05-11T09:10:00.001Z dnsmasq[123]: query[A] fractional.invalid from 192.0.2.10
2026-05-11T09:10:00+0100 dnsmasq[123]: query[A] zone.invalid from 192.0.2.10
2026-05-11T09:10:00Z dnsmasq[123]: query[A] date.invalid from 192.0.2.10
2026-05-11T09:10:00.001Z dnsmasq[123]: query[A] exact.invalid from 192.0.2.10
2026-05-11T09:99:00Z dnsmasq[123]: query[A] invalid-clock.invalid from 192.0.2.10
dnsmasq[123]: query[A] unstamped.invalid from 192.0.2.10
EOF
run_sampler
cat >> "$TMP_DIR/dnsmasq.log" <<'EOF'
2026-05-11T09:10:10.002Z dnsmasq[123]: reply fractional.invalid is 198.51.100.56
2026-05-11T09:10:01+0200 dnsmasq[123]: reply zone.invalid is 198.51.100.57
2026-05-12T09:10:01Z dnsmasq[123]: reply date.invalid is 198.51.100.58
2026-05-11T09:10:10.001Z dnsmasq[123]: reply exact.invalid is 198.51.100.60
2026-05-11T09:99:01Z dnsmasq[123]: reply invalid-clock.invalid is 198.51.100.61
dnsmasq[123]: reply unstamped.invalid is 198.51.100.59
EOF
run_sampler
if grep -Eq '198\.51\.100\.(5[6-9]|61)\|' "$TMP_DIR/dns-query-facts.tsv"; then exit 1; fi
grep -Fq '|exact.invalid|A|198.51.100.60|answer|' "$TMP_DIR/dns-query-facts.tsv"

# Serial-tagged replies can follow a CNAME, including interleaved clients.
# No adjacency inference is allowed on an ordinary log, or across restarts.
cat >> "$TMP_DIR/dnsmasq.log" <<'EOF'
May 11 09:11:00 dnsmasq[123]: 61 192.0.2.10/3010 query[A] Media.example.invalid. from 192.0.2.10
May 11 09:11:00 dnsmasq[123]: 62 192.0.2.11/3011 query[A] media.example.invalid from 192.0.2.11
May 11 09:11:00 dnsmasq[123]: 61 192.0.2.10/3010 reply media.example.invalid is <CNAME>
May 11 09:11:00 dnsmasq[123]: 62 192.0.2.11/3011 cached media.example.invalid is 198.51.100.70
May 11 09:11:00 dnsmasq[123]: 61 192.0.2.10/3010 reply edge.invalid is <CNAME>
May 11 09:11:01 dnsmasq[123]: 61 192.0.2.10/3010 reply final.invalid is 198.51.100.71
May 11 09:11:01 dnsmasq[123]: 61 192.0.2.10/3010 reply final.invalid is 198.51.100.72
May 11 09:11:02 dnsmasq[123]: 61 192.0.2.11/3010 reply final.invalid is 198.51.100.73
May 11 09:11:02 dnsmasq[123]: 61 192.0.2.10/3011 reply final.invalid is 198.51.100.74
May 11 09:11:02 dnsmasq[124]: 61 192.0.2.10/3010 reply final.invalid is 198.51.100.75
May 11 09:11:02 dnsmasq[123]: 62 192.0.2.11/3011 reply unrelated.invalid is 198.51.100.76
May 11 09:11:02 dnsmasq[123]: 63 192.0.2.10/3010 query[A] changed.invalid from 192.0.2.11
May 11 09:11:02 dnsmasq[123]: 63 192.0.2.10/3010 reply changed.invalid is 198.51.100.77
May 11 09:11:02 dnsmasq[123]: query[A] local.invalid from 192.0.2.10
May 11 09:11:02 dnsmasq[123]: reply local.invalid is <CNAME>
May 11 09:11:02 dnsmasq[123]: reply no-proof.invalid is 198.51.100.78
May 11 09:11:11 dnsmasq[123]: 61 192.0.2.10/3010 reply final.invalid is 198.51.100.79
May 11 09:11:12 dnsmasq[123]: TCP 64 192.0.2.11/3010 query[AAAA] typed.invalid from 192.0.2.11
May 11 09:11:12 dnsmasq[123]: TCP 64 192.0.2.11/3010 cached typed.invalid is <CNAME>
May 11 09:11:12 dnsmasq[123]: TCP 64 192.0.2.11/3010 cached end.invalid is 198.51.100.80
May 11 09:11:12 dnsmasq[123]: TCP 64 192.0.2.11/3010 cached end.invalid is 2001:db8::80
EOF
run_sampler
awk -F'|' '$5 ~ /^198\.51\.100\.(7[0-9]|80)$/ || $5 == "2001:db8::80" {print $2,$3,$4,$5}' "$TMP_DIR/dns-query-facts.tsv" > "$TMP_DIR/serial"
diff -u - "$TMP_DIR/serial" <<'EOF'
192.0.2.11 media.example.invalid A 198.51.100.70
192.0.2.10 media.example.invalid A 198.51.100.71
192.0.2.10 media.example.invalid A 198.51.100.72
192.0.2.11 typed.invalid AAAA 2001:db8::80
EOF

# Rebuild a tagged CNAME chain across a poll boundary without publishing
# another query or persisting the serial and requester port.
cat >> "$TMP_DIR/dnsmasq.log" <<'EOF'
May 11 09:12:00 dnsmasq[123]: 91 192.0.2.10/3010 query[A] split-alias.invalid from 192.0.2.10
May 11 09:12:00 dnsmasq[123]: 91 192.0.2.10/3010 reply split-alias.invalid is <CNAME>
EOF
run_sampler
cat >> "$TMP_DIR/dnsmasq.log" <<'EOF'
May 11 09:12:01 dnsmasq[123]: 91 192.0.2.10/3010 reply edge.invalid is 198.51.100.91
EOF
run_sampler
test "$(grep -c '|split-alias.invalid|A||query|' "$TMP_DIR/dns-query-facts.tsv")" -eq 1
grep -Fq '|split-alias.invalid|A|198.51.100.91|answer|' "$TMP_DIR/dns-query-facts.tsv"
if grep -q '3010' "$TMP_DIR/dns-query-facts.cursor"; then exit 1; fi

echo "dns-query-snapshot tests passed"
