#!/bin/bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
TMPDIR="$(mktemp -d)"
TMPDIR="$(cd "$TMPDIR" && pwd -P)"
trap 'rm -rf "$TMPDIR"' EXIT

cat > "$TMPDIR/lan-flow-facts.tsv" <<'EOF'
2026-05-11T12:35:12+0300|192.0.2.10|198.51.100.20|443|tcp|VPS|10|90|100|1|conntrack_connection_delta|observed_delta|ip|ok
2026-05-11T12:39:59+0300|192.0.2.10|198.51.100.21|443|tcp|Direct|20|30|50|1|conntrack_connection_delta|observed_delta|ip|ok
2026-05-11T12:39:59+0300|192.0.2.10|198.51.100.21|443|tcp|Direct|2000000|3000000|5000000|1|conntrack_snapshot_delta|observed_delta|ip|ok
EOF

GHOSTROUTE_TRAFFIC_STATE_DIR="$TMPDIR" "${PROJECT_ROOT}/modules/traffic-observatory/router/traffic-rollup-snapshot"

for layer in 5min hourly daily weekly monthly; do
  test -s "$TMPDIR/rollups/router_traffic_${layer}.tsv"
  test -s "$TMPDIR/rollups/router_destination_traffic_${layer}.tsv"
done

hourly_start="$(awk -F'|' 'NR == 1 { print $1 }' "$TMPDIR/rollups/router_traffic_hourly.tsv")"
daily_start="$(awk -F'|' 'NR == 1 { print $1 }' "$TMPDIR/rollups/router_traffic_daily.tsv")"
weekly_start="$(awk -F'|' 'NR == 1 { print $1 }' "$TMPDIR/rollups/router_traffic_weekly.tsv")"
monthly_start="$(awk -F'|' 'NR == 1 { print $1 }' "$TMPDIR/rollups/router_traffic_monthly.tsv")"

[[ "$hourly_start" == "2026-05-11T12:00:00+0300" ]]
[[ "$daily_start" == "2026-05-11T00:00:00+0300" ]]
[[ "$weekly_start" == "2026-05-11T00:00:00+0300" ]]
[[ "$monthly_start" == "2026-05-01T00:00:00+0300" ]]

export_json="$(
  GHOSTROUTE_TRAFFIC_STATE_DIR="$TMPDIR" "${PROJECT_ROOT}/modules/traffic-observatory/router/traffic-rollup-export" --json today
)"
node -e '
const assert = require("node:assert/strict");
const report = JSON.parse(process.argv[1]);
assert.equal(report.schema_version, 1);
for (const layer of ["5min", "hourly", "daily", "weekly", "monthly"]) {
  for (const rows of [report.traffic_totals, report.traffic_destinations]) {
    const buckets = rows.filter(row => row.layer === layer);
    assert.equal(buckets.reduce((sum, row) => sum + row.bytes, 0), 150, layer);
    assert.equal(buckets.reduce((sum, row) => sum + row.via_vps_bytes, 0), 100, layer);
    assert.equal(buckets.reduce((sum, row) => sum + row.direct_bytes, 0), 50, layer);
    assert.ok(buckets.every(row => row.bytes === row.via_vps_bytes + row.direct_bytes + row.unknown_bytes), layer);
  }
}' "$export_json"

# Simulate a reboot with persistent outputs and a stale source on disk.
router="$PROJECT_ROOT/modules/traffic-observatory/router"
sed -e "s|/tmp/ghostroute-lan-flow|$TMPDIR/ram|g" \
    -e "s|owner=0|owner=$(id -u)|g" \
    -e "s|/proc/meminfo|$TMPDIR/meminfo|g" \
    -e "s|/jffs/scripts/|$TMPDIR/|g" \
    "$router/traffic-rollup-snapshot" > "$TMPDIR/rollup"
mkdir -p "$TMPDIR/disk/var/log"
sed -e "s|/opt/var/log|$TMPDIR/disk/var/log|g" \
    -e "s|/proc/mounts|$TMPDIR/mounts|g" \
    -e "s|/jffs/addons/router_configuration/traffic|$TMPDIR|g" \
    "$router/traffic-rollup-lib" > "$TMPDIR/traffic-rollup-lib"
(
  . "$TMPDIR/traffic-rollup-lib"
  printf 'fixture %s ext4 rw,noatime 0 0\n' "$TMPDIR/disk" > "$TMPDIR/mounts"
  test "$(traffic_state_dir)" = "$TMPDIR/disk/var/log/router_configuration"
  for reason in 'tmpfs rw' 'ext4 ro'; do
    printf 'fixture %s ext4 rw 0 0\nfixture %s %s 0 0\n' "$TMPDIR/disk" "$TMPDIR/disk/var" "$reason" > "$TMPDIR/mounts"
    if traffic_storage_ready; then exit 1; fi
    test "$(traffic_state_dir)" = "$TMPDIR"
  done
  : > "$TMPDIR/mounts"
  if traffic_storage_ready; then exit 1; fi
)
export GHOSTROUTE_ROUTER_ROLLUP_MAX_LOAD_X100=999999
status="$TMPDIR/rollups/router-rollups.status"
old_layers="$(cksum "$TMPDIR"/rollups/*.tsv)"
(
mkdir "$TMPDIR/minimal"
for tool in mktemp id; do
  printf '#!/bin/sh\nexit 127\n' > "$TMPDIR/minimal/$tool"
  chmod +x "$TMPDIR/minimal/$tool"
done
export PATH="$TMPDIR/minimal:$PATH"
sh "$TMPDIR/rollup"
grep -q 'missing_source|reason=no_lan_flow_facts' "$status"
[[ "$(cksum "$TMPDIR"/rollups/*.tsv)" == "$old_layers" ]]
mkdir -m 700 "$TMPDIR/ram"
head -n 1 "$TMPDIR/lan-flow-facts.tsv" > "$TMPDIR/ram/lan-flow-facts.tsv"
echo 'MemAvailable: 1000 kB' > "$TMPDIR/meminfo"
sh "$TMPDIR/rollup"
grep -q 'partial|reason=memory_low' "$status"
test ! -d "$TMPDIR/ram/router-rollups.lock"
[[ "$(cksum "$TMPDIR"/rollups/*.tsv)" == "$old_layers" ]]

echo 'MemAvailable: 262144 kB' > "$TMPDIR/meminfo"
cat > "$TMPDIR/cp" <<'EOF'
#!/bin/sh
case "$1" in */router_traffic_daily.tsv) exit 1 ;; esac
PATH=/usr/bin:/bin exec cp "$@"
EOF
chmod +x "$TMPDIR/cp"
if PATH="$TMPDIR:$PATH" sh "$TMPDIR/rollup"; then
  echo 'rollup ignored a staging failure' >&2
  exit 1
fi
grep -q 'partial|reason=stage_failed' "$status"
test ! -d "$TMPDIR/ram/router-rollups.lock"
[[ "$(cksum "$TMPDIR"/rollups/*.tsv)" == "$old_layers" ]]
sh "$TMPDIR/rollup"
grep -q 'ok|reason=sampled|rows=1' "$status"
[[ "$(awk -F'|' '{s+=$6} END {print s}' "$TMPDIR/rollups/router_traffic_daily.tsv")" == 100 ]]
GHOSTROUTE_LAN_FLOW_FACTS_FILE="$TMPDIR/lan-flow-facts.tsv" sh "$TMPDIR/rollup"
grep -q 'ok|reason=sampled|rows=3' "$status"
)

cat > "$TMPDIR/sing-box.log" <<'EOF'
+0300 2026-05-11 12:39:59 INFO [100 10ms] inbound/vless[reality-in]: [iphone-1] inbound connection to api.example.invalid:443
+0300 2026-05-11 12:40:00 INFO [100 10ms] outbound/vless[reality-out]: outbound connection to api.example.invalid:443
+0300 2026-05-11 12:40:59 INFO [101 10ms] inbound/http[channel-c-shadowrocket-http-in]: [client] inbound connection to local.example.invalid:443
+0300 2026-05-11 12:41:00 INFO [101 10ms] outbound/direct[direct-out]: outbound connection to local.example.invalid:443
+0300 2026-05-11 12:42:00 INFO [102 10ms] inbound/vless[reality-in]: [sensitive-client] inbound connection to claude.ai:443
+0300 2026-05-11 12:42:01 INFO [102 10ms] outbound/vless[sensitive-out]: outbound connection to claude.ai:443
EOF

SINGBOX_LOG_PATH="$TMPDIR/sing-box.log" \
GHOSTROUTE_TRAFFIC_STATE_DIR="$TMPDIR" \
  "${PROJECT_ROOT}/modules/traffic-observatory/router/sing-box-route-evidence-snapshot"

test -s "$TMPDIR/sing-box-route-evidence.tsv"
grep -q 'VPS|reality-out|api.example.invalid:443|api.example.invalid|443|sing-box.log|ok|reality-in|iphone-1' "$TMPDIR/sing-box-route-evidence.tsv"
grep -q 'Direct|direct-out|local.example.invalid:443|local.example.invalid|443|sing-box.log|ok|channel-c-shadowrocket-http-in|client' "$TMPDIR/sing-box-route-evidence.tsv"
grep -q 'VPS|sensitive-out|claude.ai:443|claude.ai|443|sing-box.log|ok|reality-in|sensitive-client' "$TMPDIR/sing-box-route-evidence.tsv"

events_json="$(GHOSTROUTE_LIVE_SINGBOX_LOG_FILE="$TMPDIR/sing-box.log" \
  GHOSTROUTE_LIVE_DNSMASQ_LOG_FILE=/dev/null \
  GHOSTROUTE_LIVE_DOMAIN_ACTIVITY_LOG_FILE=/dev/null \
  "${PROJECT_ROOT}/modules/traffic-observatory/bin/live-events-report" --json)"
node -e 'const j = JSON.parse(process.argv[1]); const rows = j.events || []; if (!rows.some(r => r.sing_box_outbound === "sensitive-out" && r.route === "VPS" && r.matched_rule === "SENSITIVE_SITES")) process.exit(1);' "$events_json"

# Local router time is already January on a UTC collector still in December.
cat > "$TMPDIR/clock.rb" <<'EOF'
class Time
  def self.now
    Time.utc(2026, 12, 31, 21, 5).getlocal
  end
end
EOF
cat > "$TMPDIR/dnsmasq.log" <<'EOF'
Dec 31 23:59:59 dnsmasq: query[A] first.example.invalid from 192.0.2.1
Dec 31 23:59:59 dnsmasq: query[A] second.example.invalid from 192.0.2.1
Jan  1 00:01:00 dnsmasq: query[A] jan.example.invalid from 192.0.2.1
2026/12/31 23:59:59,812 dnsmasq: query[A] local.example.invalid from 192.0.2.1
2026-12-31T20:59:59.875Z dnsmasq: query[A] utc.example.invalid from 192.0.2.1
2026-12-31T22:59:59.911+02:00 dnsmasq: query[A] offset.example.invalid from 192.0.2.1
2026-12-31 16:59:59.987 -0400 dnsmasq: query[A] west.example.invalid from 192.0.2.1
EOF
for zone in "" UTC; do
  TZ=UTC GHOSTROUTE_TRAFFIC_WINDOW_TZ="$zone" RUBYOPT="-r$TMPDIR/clock.rb" \
    GHOSTROUTE_LIVE_SINGBOX_LOG_FILE="$TMPDIR/sing-box.log" \
    GHOSTROUTE_LIVE_DNSMASQ_LOG_FILE="$TMPDIR/dnsmasq.log" \
    GHOSTROUTE_LIVE_DOMAIN_ACTIVITY_LOG_FILE=/dev/null \
    "${PROJECT_ROOT}/modules/traffic-observatory/bin/live-events-report" --json > "$TMPDIR/events.json"
  node -e '
    const assert = require("node:assert/strict");
    const report = require(process.argv[1]);
    const event = name => report.events.find(row => row.dns_qname === name + ".example.invalid");
    const route = report.route_events.find(row => row.destination === "api.example.invalid");
    assert.equal(route.ts, "2026-05-11T09:39:59.001Z");
    assert.equal(event("utc").ts, "2026-12-31T20:59:59.875Z");
    assert.equal(event("offset").ts, "2026-12-31T20:59:59.911Z");
    assert.equal(event("west").ts, "2026-12-31T20:59:59.987Z");
    const local = process.argv[2] === "UTC" ? "23" : "20";
    assert.equal(event("local").ts, "2026-12-31T" + local + ":59:59.812Z");
    assert.equal(event("first").ts, "2026-12-31T" + local + ":59:59.001Z");
    assert.equal(event("second").ts, "2026-12-31T" + local + ":59:59.002Z");
    if (local === "20") assert.equal(event("jan").ts, "2026-12-31T21:01:00.001Z");
  ' "$TMPDIR/events.json" "$zone"
done

echo "router rollup fixture test passed"
