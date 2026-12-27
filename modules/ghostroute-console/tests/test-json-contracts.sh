#!/bin/bash

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT
export TZ=Europe/Moscow
export TEST_DAY="$(date +%Y-%m-%d)"

# The operator report always uses router_ssh, even with local flow files.
# Keep credentials, discovery and the network out of all fixture commands.
export ROUTER_HEALTH_INIT_DONE=1 ROUTER=fixture.invalid ROUTER_USER=fixture SSH_OPTS=fixture
export DEVICE_METADATA_FILE="$TMPDIR/device-metadata.tsv"
export FIXTURE_DIR="$TMPDIR"
: > "$DEVICE_METADATA_FILE"
cat > "$TMPDIR/ssh" <<'EOF'
#!/bin/bash
set -eu
case "${!#}" in
  'sh -s')
    printf 'TODAY=%s\nBHOME|0|||0|0|0\n' "$TEST_DAY"
    awk -F'|' '{ print "CUR|" $0 }' "$FIXTURE_DIR/current-interface.tsv"
    cat "$FIXTURE_DIR/interface.tsv"
    ;;
  *tailscale*) printf '{}\n' ;;
  *lan-device-counters.tsv*) cat "$FIXTURE_DIR/lan.tsv" ;;
  *lan-device-counters-snapshot*) cat "$FIXTURE_DIR/current-lan.tsv" ;;
  *mobile-reality-counters.tsv*) cat "$FIXTURE_DIR/mobile.tsv" ;;
  *mobile-reality-counters-snapshot*) cat "$FIXTURE_DIR/current-mobile.tsv" ;;
  *sing-box.log*)
    if [ "${OUTBOUND_ONLY:-0}" = "1" ]; then
      printf '%s\n' '[42 1ms] outbound/direct[direct-out]: outbound connection to example.invalid'
    fi
    ;;
  *'ipset list'*|*xray-channel-b-home.log*|*dns-forensics*) ;;
  *) echo "Unexpected remote request in JSON fixture" >&2; exit 1 ;;
esac
EOF
chmod +x "$TMPDIR/ssh"
export PATH="$TMPDIR:$PATH"

assert_json_valid() {
  local file="$1"
  ruby -rjson -e 'JSON.parse(File.read(ARGV[0]))' "$file" >/dev/null
}

assert_json_key() {
  local file="$1"
  local key="$2"
  ruby -rjson -e 'j=JSON.parse(File.read(ARGV[0])); abort("missing #{ARGV[1]}") unless j.key?(ARGV[1])' "$file" "$key"
}

assert_common_contract() {
  local file="$1"
  assert_json_valid "$file"
  assert_json_key "$file" schema_version
  assert_json_key "$file" generated_at
  assert_json_key "$file" source
  assert_json_key "$file" confidence
  ruby -rjson -e '
    j=JSON.parse(File.read(ARGV[0]))
    allowed=%w[exact estimated dns-interest unknown mixed]
    confidence=j["confidence"]
    abort("bad confidence #{confidence}") unless confidence.nil? || allowed.include?(confidence)
  ' "$file"
}

cat > "$TMPDIR/interface.tsv" <<EOF
${TEST_DAY}T00:00:00+0300|wan0|100|200
${TEST_DAY}T01:00:00+0300|wan0|1100|2200
${TEST_DAY}T00:00:00+0300|br0|10|20
${TEST_DAY}T01:00:00+0300|br0|210|420
EOF
cat > "$TMPDIR/lan.tsv" <<EOF
${TEST_DAY}T00:00:00+0300|192.168.50.10|phone|10|20|5|5|0|0
${TEST_DAY}T01:00:00+0300|192.168.50.10|phone|11000|22000|55|45|5|5
EOF
cat > "$TMPDIR/mobile.tsv" <<EOF
${TEST_DAY}T00:00:00+0300|iphone-1|iPhone|10|20
${TEST_DAY}T01:00:00+0300|iphone-1|iPhone|110|220
EOF
cat > "$TMPDIR/lan-flow-facts.tsv" <<EOF
${TEST_DAY}T01:00:00+0300|192.168.50.10|198.51.100.34|443|tcp|Direct|1000|2000|3000|2|conntrack_snapshot_delta|observed_delta|ip|ok
EOF
cat > "$TMPDIR/lan-flow-facts.status" <<EOF
${TEST_DAY}T01:00:00+0300|ok|reason=sampled|rows=10|facts=1|duration_ms=100|acct=1|source=conntrack
EOF

awk -F'|' '$1 ~ /T01:/ {sub(/^[^|]+\|/, ""); print}' "$TMPDIR/interface.tsv" > "$TMPDIR/current-interface.tsv"
cut -d'|' -f2- "$TMPDIR/lan.tsv" | tail -1 > "$TMPDIR/current-lan.tsv"
cut -d'|' -f2- "$TMPDIR/mobile.tsv" | tail -1 > "$TMPDIR/current-mobile.tsv"
TRAFFIC_OUT="$TMPDIR/traffic.json"
TRAFFIC_LAN_FLOW_FACTS_FILE="$TMPDIR/lan-flow-facts.tsv" \
  TRAFFIC_LAN_FLOW_FACTS_STATUS_FILE="$TMPDIR/lan-flow-facts.status" \
  "${PROJECT_ROOT}/modules/traffic-observatory/bin/traffic-report" --json today > "$TRAFFIC_OUT"
assert_json_valid "$TRAFFIC_OUT"
assert_common_contract "$TRAFFIC_OUT"
ruby -rjson -e '
  j=JSON.parse(File.read(ARGV[0]))
  coverage=j.fetch("destination_attribution_coverage")
  abort("WAN total diverged from measured deltas") unless j.fetch("totals").fetch("wan_bytes") == 3000
  abort("missing coverage observed") unless coverage["observed_bytes"].to_i > 0
  abort("missing coverage sources") unless coverage.fetch("sources").key?("lan_wifi")
  lan_source=coverage.fetch("sources").fetch("lan_wifi")
  abort("bad LAN attribution coverage") if lan_source["attributed_bytes"].to_i > lan_source["observed_bytes"].to_i
  conntrack_rows=j.fetch("destinations").select { |row| row["channel"] == "Home Wi-Fi/LAN" && row["allocation_basis"] == "conntrack_snapshot_delta" }
  abort("missing LAN conntrack rows") if conntrack_rows.empty?
  abort("bad LAN conntrack byte confidence") unless conntrack_rows.all? { |row| row["bytes_confidence"] == "observed_delta" }
  abort("bad LAN conntrack destination evidence") unless conntrack_rows.all? { |row| row["destination_evidence"] == "ip" }
  lan_rows=j.fetch("destinations").select { |row| row["channel"] == "Home Wi-Fi/LAN" && row["allocation_basis"] == "dns_family_share" }
  if lan_rows.any?
    abort("bad LAN DNS family evidence") unless lan_rows.all? { |row| row["destination_evidence"] == "dns_family" }
    abort("bad LAN DNS family confidence") unless lan_rows.all? { |row| row["bytes_confidence"] == "allocated" }
    abort("bad LAN coverage confidence") unless conntrack_rows.any? || lan_source["destination_confidence"] == "dns_family_share"
  else
    buckets=j.fetch("destinations").select { |row| row["accounting_bucket"] }
    abort("missing accounting bucket") if buckets.empty?
    lan=buckets.find { |row| row["destination"] == "Unknown/Unattributed LAN-Wi-Fi" }
    abort("missing LAN accounting bucket") unless lan
    abort("bad LAN bucket confidence") unless lan["bytes_confidence"] == "exact-counter"
    abort("bad LAN bucket evidence") unless lan["destination_evidence"] == "none"
  end
' "$TRAFFIC_OUT"

# A nonempty log may have outbound events but no inbound client. The
# health formatter must still redact the standalone counter evidence.
OUTBOUND_ONLY=1 REPORT_REDACT_NAMES=1 \
  TRAFFIC_LAN_FLOW_FACTS_FILE="$TMPDIR/lan-flow-facts.tsv" \
  TRAFFIC_LAN_FLOW_FACTS_STATUS_FILE="$TMPDIR/lan-flow-facts.status" \
  "${PROJECT_ROOT}/modules/traffic-observatory/bin/traffic-report" today > "$TMPDIR/outbound-only.txt"
grep -Eq '^Client profiles seen: +0$' "$TMPDIR/outbound-only.txt"
if grep -Fq 'iphone-1' "$TMPDIR/outbound-only.txt"; then
  echo "Counter identity leaked in mobile report" >&2
  exit 1
fi

# A missing WAN baseline must not promote the current lifetime reading.
mv "$TMPDIR/interface.tsv" "$TMPDIR/fixture-interfaces"
touch "$TMPDIR/interface.tsv"
TRAFFIC_LAN_FLOW_FACTS_FILE="$TMPDIR/lan-flow-facts.tsv" \
  TRAFFIC_LAN_FLOW_FACTS_STATUS_FILE="$TMPDIR/lan-flow-facts.status" \
  "${PROJECT_ROOT}/modules/traffic-observatory/bin/traffic-report" --json today > "$TMPDIR/no-baseline.json"
mv "$TMPDIR/fixture-interfaces" "$TMPDIR/interface.tsv"
ruby -rjson -e '
  t = JSON.parse(File.read(ARGV[0])).fetch("totals")
  abort("WAN lifetime replay") unless t["wan_status"] == "unavailable" && t["wan_bytes"] == 0
' "$TMPDIR/no-baseline.json"

# Keep the legacy sample above for the operator report. Machine facts must
# include only per-connection deltas and signal the excluded grouped sample.
cat >> "$TMPDIR/lan-flow-facts.tsv" <<EOF
${TEST_DAY}T01:00:00+0300|192.0.2.10|198.51.100.35|443|tcp|Direct|100|200|300|1|conntrack_connection_delta|observed_delta|ip|ok|conntrack|observed||||ESTABLISHED
EOF
TRAFFIC_FACTS_OUT="$TMPDIR/traffic-facts.json"
GHOSTROUTE_TRAFFIC_STATE_DIR="$TMPDIR" \
  GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_LAN=0 \
  GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE=0 \
  GHOSTROUTE_TRAFFIC_EVIDENCE_REFRESH_REMOTE=0 \
  GHOSTROUTE_TRAFFIC_WINDOW_NOW="${TEST_DAY}T01:00:00+0300" \
  "${PROJECT_ROOT}/modules/traffic-observatory/bin/traffic-facts" --json today > "$TRAFFIC_FACTS_OUT"
assert_json_valid "$TRAFFIC_FACTS_OUT"
assert_common_contract "$TRAFFIC_FACTS_OUT"
assert_json_key "$TRAFFIC_FACTS_OUT" traffic_facts
assert_json_key "$TRAFFIC_FACTS_OUT" attribution_gaps
assert_json_key "$TRAFFIC_FACTS_OUT" coverage
ruby -rjson -e '
  j=JSON.parse(File.read(ARGV[0]))
  abort("bad traffic facts schema") unless j["schema_version"] == 3
  abort("bad traffic facts command") unless j.dig("source", "command") == "traffic-facts"
  mandatory=%w[fact_id sample_id client_key client_ip channel route traffic_class destination destination_kind destination_ip protocol bytes bytes_up bytes_down via_vps_bytes direct_bytes unknown_bytes identity_confidence byte_confidence destination_confidence allocation_basis evidence_level sources route_source route_basis matched_ipset route_verification dns_link_id dns_link_confidence accounting_status]
  j.fetch("traffic_facts").each do |row|
    abort("accounting bucket leaked into traffic_facts") if row["accounting_bucket"]
    missing=mandatory.select { |key| !row.key?(key) }
    abort("traffic_fact missing #{missing.join(",")}") unless missing.empty?
    split=row["via_vps_bytes"].to_i + row["direct_bytes"].to_i + row["unknown_bytes"].to_i
    abort("bad byte split") unless row["bytes"].to_i == split
  end
  j.fetch("attribution_gaps").each do |row|
    abort("bad gap allocation") unless row["allocation_basis"] == "unattributed_bucket"
    abort("bad gap evidence") unless row["evidence_level"] == "gap"
  end
  conntrack_rows=j.fetch("traffic_facts").select { |row| row["channel"] == "Home Wi-Fi/LAN" && row["allocation_basis"] == "observed_delta" }
  abort("missing LAN conntrack facts") if conntrack_rows.empty?
  abort("grouped or duplicate LAN bytes") unless conntrack_rows.length == 1 && conntrack_rows.first["bytes"] == 300
  abort("bad LAN conntrack source") unless conntrack_rows.first.fetch("sources").include?("conntrack_connection_delta")
  abort("missing grouped flow warning") unless j.fetch("collector_metrics").fetch("warnings").any? { |row| row["code"] == "legacy_grouped_flow_bytes_excluded" }
  abort("bad conntrack byte confidence") unless conntrack_rows.all? { |row| row["byte_confidence"] == "observed" }
  abort("bad conntrack destination confidence") unless conntrack_rows.all? { |row| row["destination_confidence"] == "ip_only" || row["destination_confidence"].start_with?("dns_") }
' "$TRAFFIC_FACTS_OUT"

TRAFFIC_SUMMARY_OUT="$TMPDIR/traffic-summary.json"
TRAFFIC_SUMMARY_NOW="${TEST_DAY}T01:00:00+0300" \
  TRAFFIC_INTERFACE_COUNTERS_FILE="$TMPDIR/interface.tsv" \
  TRAFFIC_CURRENT_COUNTERS_FILE="$TMPDIR/current-interface.tsv" \
  TRAFFIC_LAN_COUNTERS_FILE="$TMPDIR/lan.tsv" \
  TRAFFIC_LAN_CURRENT_FILE="$TMPDIR/current-lan.tsv" \
  TRAFFIC_MOBILE_COUNTERS_FILE="$TMPDIR/mobile.tsv" \
  TRAFFIC_MOBILE_CURRENT_FILE="$TMPDIR/current-mobile.tsv" \
  "${PROJECT_ROOT}/modules/traffic-observatory/bin/traffic-summary" --json today > "$TRAFFIC_SUMMARY_OUT"
assert_json_valid "$TRAFFIC_SUMMARY_OUT"
assert_common_contract "$TRAFFIC_SUMMARY_OUT"
assert_json_key "$TRAFFIC_SUMMARY_OUT" totals
assert_json_key "$TRAFFIC_SUMMARY_OUT" source_limits
ruby -rjson -e '
  j=JSON.parse(File.read(ARGV[0]))
  abort("bad summary command") unless j.dig("source", "command") == "traffic-summary"
  abort("bad summary period") unless j.dig("source", "period") == "today"
  abort("bad observed bytes") unless j.dig("totals", "client_observed_bytes").to_i > 0
' "$TRAFFIC_SUMMARY_OUT"

cat > "$TMPDIR/history.env" <<'EOF'
HISTORY_LATEST_DATE=2026-04-28
HISTORY_LATEST_STEALTH_DOMAINS=7000
HISTORY_LATEST_VPN_STATIC=67
HISTORY_LATEST_MANUAL=98
HISTORY_LATEST_AUTO=60
EOF
cat > "$TMPDIR/traffic-summary.env" <<'EOF'
TRAFFIC_WAN_TOTAL=12.34 GiB
TRAFFIC_REALITY_TOTAL=5.67 GiB
TRAFFIC_TS_TOTAL=0.00 GiB
TRAFFIC_REALITY_SHARE=45.9%
EOF
HEALTH_OUT="$TMPDIR/health.json"
ROUTER_HEALTH_STATE_FILE="${PROJECT_ROOT}/modules/recovery-verification/fixtures/router-health/state-sample.env" \
  ROUTER_HEALTH_HISTORY_FILE="$TMPDIR/history.env" \
  ROUTER_HEALTH_TRAFFIC_SUMMARY_FILE="$TMPDIR/traffic-summary.env" \
  "${PROJECT_ROOT}/modules/ghostroute-health-monitor/bin/router-health-report" --json > "$HEALTH_OUT"
assert_json_valid "$HEALTH_OUT"
assert_common_contract "$HEALTH_OUT"
assert_json_key "$HEALTH_OUT" checks

# The Console already read its traffic summary. A bad fixture path makes any
# attempt to reopen it fail, without invoking a live traffic report.
health_only="$TMPDIR/health-only.json"
ROUTER_HEALTH_STATE_FILE="${PROJECT_ROOT}/modules/recovery-verification/fixtures/router-health/state-sample.env" \
  ROUTER_HEALTH_HISTORY_FILE="$TMPDIR/history.env" \
  ROUTER_HEALTH_TRAFFIC_SUMMARY_FILE="$TMPDIR/not-present" \
  "${PROJECT_ROOT}/modules/ghostroute-health-monitor/bin/router-health-report" --json --health-only > "$health_only"
ruby -rjson - "$HEALTH_OUT" "$health_only" <<'RUBY'
normal, light = ARGV.map { |path| JSON.parse(File.read(path)) }
abort 'missing health summary fixture' if normal.fetch('traffic_summary').empty?
abort 'unexpected second traffic summary' unless light.fetch('traffic_summary') == {}
%w[overall services checks capacity freshness growth_trends raw_keys].each do |section|
  abort "health section changed: #{section}" unless normal.fetch(section) == light.fetch(section)
end
RUBY

for invalid in --health-only "--json --save --health-only"; do
  # Test the argument check with offline fixtures even if validation regresses.
  if ROUTER_HEALTH_STATE_FILE="${PROJECT_ROOT}/modules/recovery-verification/fixtures/router-health/state-sample.env" \
    ROUTER_HEALTH_HISTORY_FILE="$TMPDIR/history.env" ROUTER_HEALTH_TRAFFIC_SUMMARY_FILE="$TMPDIR/traffic-summary.env" \
    "${PROJECT_ROOT}/modules/ghostroute-health-monitor/bin/router-health-report" $invalid > /dev/null 2>"$TMPDIR/health-mode.err"; then
    echo "Expected incompatible health-only mode to fail" >&2
    exit 1
  fi
  grep -q 'requires --json without --save' "$TMPDIR/health-mode.err"
done

cat > "$TMPDIR/leak.jsonl" <<'EOF'
{"ts":"2026-04-28T10:00:00+0300","probe":"channel_a_reality","status":"OK","message":"Reality path is reachable.","evidence":"exit_ip=203.0.113.1"}
{"ts":"2026-04-28T10:00:00+0300","probe":"mobile_routing_leaks","status":"OK","message":"No leak.","evidence":"total=2"}
{"ts":"2026-04-28T10:00:00+0300","probe":"channel_b_routing_leaks","status":"OK","message":"No leak.","evidence":"total=2"}
{"ts":"2026-04-28T10:00:00+0300","probe":"channel_c_routing_leaks","status":"OK","message":"No leak.","evidence":"total=0"}
{"ts":"2026-04-28T10:00:00+0300","probe":"dns_ipv6_leaks","status":"CRIT","message":"Potential DNS leak.","evidence":"plain_dns_packets=2"}
{"ts":"2026-04-28T10:00:00+0300","probe":"rule_set_sync","status":"OK","message":"In sync.","evidence":"domains=42"}
EOF
LEAK_OUT="$TMPDIR/leak.json"
GHOSTROUTE_LEAK_RAW_FILE="$TMPDIR/leak.jsonl" \
  GHOSTROUTE_LEAK_SKIP_REMOTE=1 \
  GHOSTROUTE_LEAK_IPSET_COUNT=42 \
  GHOSTROUTE_LEAK_MIRROR_COUNT=42 \
  "${PROJECT_ROOT}/modules/ghostroute-health-monitor/bin/leak-check" --json > "$LEAK_OUT"
assert_json_valid "$LEAK_OUT"
assert_common_contract "$LEAK_OUT"
assert_json_key "$LEAK_OUT" leaks

cat > "$TMPDIR/auto.conf" <<'EOF'
ipset=/telegram.org/STEALTH_DOMAINS
ipset=/openai.com/STEALTH_DOMAINS
EOF
cat > "$TMPDIR/activity.log" <<'EOF'
│  ? example.org seen
│  ? example.org seen
│  ? candidate.net seen
EOF
cat > "$TMPDIR/blocked.lst" <<'EOF'
telegram.org
openai.com
EOF
DOMAIN_OUT="$TMPDIR/domain.json"
DOMAIN_REPORT_AUTO_FILE="$TMPDIR/auto.conf" \
  DOMAIN_REPORT_ACTIVITY_LOG_FILE="$TMPDIR/activity.log" \
  DOMAIN_REPORT_BLOCKED_LIST_FILE="$TMPDIR/blocked.lst" \
  "${PROJECT_ROOT}/modules/dns-catalog-intelligence/bin/domain-report" --json --all > "$DOMAIN_OUT"
assert_json_valid "$DOMAIN_OUT"
assert_common_contract "$DOMAIN_OUT"
assert_json_key "$DOMAIN_OUT" auto

DNS_OUT="$TMPDIR/dns.json"
DNS_FORENSICS_SOURCE_DIR="${PROJECT_ROOT}/modules/dns-catalog-intelligence/fixtures/dns-forensics" \
  DNS_FORENSICS_DEVICE_METADATA_FILE="${PROJECT_ROOT}/modules/dns-catalog-intelligence/fixtures/dns-forensics/device-metadata-sample.tsv" \
  "${PROJECT_ROOT}/modules/dns-catalog-intelligence/bin/dns-forensics-report" --json 2026-04-21T05 > "$DNS_OUT"
assert_json_valid "$DNS_OUT"
assert_common_contract "$DNS_OUT"
assert_json_key "$DNS_OUT" queries

LIVE_OUT="$TMPDIR/live.json"
GHOSTROUTE_LIVE_SINGBOX_LOG_FILE="${PROJECT_ROOT}/modules/traffic-observatory/fixtures/live-events/sing-box-sample.log" \
  GHOSTROUTE_LIVE_DNSMASQ_LOG_FILE="${PROJECT_ROOT}/modules/traffic-observatory/fixtures/live-events/dnsmasq-sample.log" \
  GHOSTROUTE_LIVE_DOMAIN_ACTIVITY_LOG_FILE="${PROJECT_ROOT}/modules/traffic-observatory/fixtures/live-events/domain-activity-sample.log" \
  "${PROJECT_ROOT}/modules/traffic-observatory/bin/live-events-report" --json --limit 50 > "$LIVE_OUT"
assert_json_valid "$LIVE_OUT"
assert_common_contract "$LIVE_OUT"
assert_json_key "$LIVE_OUT" events
assert_json_key "$LIVE_OUT" route_events
ruby -rjson -e '
  j=JSON.parse(File.read(ARGV[0]))
  abort("not all live events have millisecond timestamps") unless j.fetch("events").all? { |row| row["ts"].to_s.match?(/\.\d{3}/) }
  abort("missing timestamp precision metadata") unless j.fetch("events").all? { |row| row["ts_precision"].to_s != "" }
  dns=j.fetch("events").find { |row| row["event_type"] == "dns.query" && row["destination"] == "telegram.org" }
  abort("missing dns query event") unless dns
  abort("dns event did not receive ordered milliseconds") unless dns["ts"].to_s.match?(/\.\d{3}/)
  abort("bad dns timestamp precision") unless dns["ts_precision"] == "second_ordered"
  catalog=j.fetch("events").find { |row| row["event_type"] == "catalog.candidate" }
  abort("missing catalog candidate event") unless catalog
  abort("bad catalog timestamp precision") unless catalog["ts_precision"] == "collector_time"
  event=j.fetch("route_events").find { |row| row["destination"] == "telegram.org" && row["sing_box_outbound"] == "reality-out" }
  abort("missing exact telegram route event") unless event
  abort("missing client ip") unless event["client_ip"] == "192.168.1.24"
  abort("missing destination port") unless event["destination_port"] == "443"
  abort("missing millisecond timestamp") unless event["ts"].include?(".812")
  abort("bad route timestamp precision") unless event["ts_precision"] == "millisecond"
' "$LIVE_OUT"

echo "ghostroute-console JSON contract tests passed"
