#!/bin/bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

# All inputs are local. Never load an operator profile or contact a router.
export TZ=Europe/Moscow
export ROUTER_HEALTH_INIT_DONE=1 ROUTER=fixture.invalid ROUTER_USER=fixture SSH_OPTS=fixture
export PATH="$TMP_DIR:$PATH"
cat > "$TMP_DIR/ssh" <<'EOF'
#!/bin/sh
touch "$(dirname "$0")/unexpected-ssh"
exit 1
EOF
chmod +x "$TMP_DIR/ssh"

INTERFACE_COUNTERS="$TMP_DIR/interface-counters.tsv"
LAN_COUNTERS="$TMP_DIR/lan-device-counters.tsv"
EMPTY_CURRENT="$TMP_DIR/empty-current.tsv"
METADATA="$TMP_DIR/device-metadata.tsv"

cat > "$INTERFACE_COUNTERS" <<'EOF'
2026-05-17T00:00:00+0300|wan0|1000|2000
2026-05-17T00:30:00+0300|wan0|2000|4000
EOF

cat > "$LAN_COUNTERS" <<'EOF'
2026-05-17T00:00:00+0300|192.168.1.10|test-laptop|0|0|0|0|0|0|aa:bb|test-laptop
2026-05-17T00:30:00+0300|192.168.1.10|test-laptop|100|200|300|400|500|600|aa:bb|test-laptop
EOF

: > "$EMPTY_CURRENT"
: > "$METADATA"

# Run the fixed read commands against a restored volume without a package
# manager and an older installation with only local exports.
mkdir -p "$TMP_DIR/usb" "$TMP_DIR/legacy"
for report in traffic-summary traffic-daily-report; do
  for file in interface-counters.tsv lan-device-counters.tsv mobile-reality-counters.tsv; do
    reader="$TMP_DIR/read-$report-$file"
    awk -v file="$file" '
      /<<.REMOTE./ {body=""; collecting=1; next}
      /^REMOTE$/ {if (collecting && index(body,file)) print body; collecting=0; next}
      collecting {body=body $0 "\n"}
    ' "$PROJECT_ROOT/modules/traffic-observatory/bin/$report" |
      sed -e "s|/opt/var/log/router_configuration|$TMP_DIR/usb|g" \
          -e "s|/jffs/addons/router_configuration/traffic|$TMP_DIR/legacy|g" \
          -e "s|/opt/bin/opkg|$TMP_DIR/uninstalled|g" > "$reader"
    printf 'legacy\n' > "$TMP_DIR/legacy/$file"
    printf 'mounted\n' > "$TMP_DIR/usb/$file"
    [ "$(sh "$reader")" = mounted ] || { echo "$report missed mounted $file" >&2; exit 1; }
    rm "$TMP_DIR/usb/$file"
    [ "$(sh "$reader")" = legacy ]
  done
done

run_summary() {
  local mobile_file="$1"
  local now_value="$2"
  local output_file="$3"
  TRAFFIC_SUMMARY_NOW="$now_value" \
  TRAFFIC_INTERFACE_COUNTERS_FILE="$INTERFACE_COUNTERS" \
  TRAFFIC_LAN_COUNTERS_FILE="$LAN_COUNTERS" \
  TRAFFIC_MOBILE_COUNTERS_FILE="$mobile_file" \
  TRAFFIC_CURRENT_COUNTERS_FILE="$EMPTY_CURRENT" \
  TRAFFIC_LAN_CURRENT_FILE="$EMPTY_CURRENT" \
  TRAFFIC_MOBILE_CURRENT_FILE="$EMPTY_CURRENT" \
  DEVICE_METADATA_FILE="$METADATA" \
  REPORT_REDACT_NAMES=0 \
    "$PROJECT_ROOT/modules/traffic-observatory/bin/traffic-summary" --json today > "$output_file"
}

cat > "$TMP_DIR/mobile-single.tsv" <<'EOF'
2026-05-17T00:12:56+0300|198.51.100.10|iphone-6|48000000000|598536610
EOF
run_summary "$TMP_DIR/mobile-single.tsv" "2026-05-17T00:12:56+0300" "$TMP_DIR/single.json"

ruby -rjson -e '
  payload = JSON.parse(File.read(ARGV[0]))
  totals = payload.fetch("totals")
  abort "single mobile sample leaked into home_reality_ingress_bytes" unless totals["home_reality_ingress_bytes"].to_i == 0
  abort "single mobile sample leaked into client_observed_bytes" unless totals["client_observed_bytes"].to_i == totals["lan_wifi_bytes"].to_i
  warnings = payload.fetch("warnings")
  warning = warnings.find { |row| row["code"] == "home_reality_counter_baseline_missing" }
  abort "expected baseline missing warning" unless warning && warning["skipped_sources"].to_i == 1
' "$TMP_DIR/single.json"

cat > "$TMP_DIR/mobile-delta.tsv" <<'EOF'
2026-05-17T00:12:00+0300|198.51.100.10|iphone-6|1000|2000
2026-05-17T00:30:00+0300|198.51.100.10|iphone-6|6000|9000
EOF
run_summary "$TMP_DIR/mobile-delta.tsv" "2026-05-17T00:30:00+0300" "$TMP_DIR/delta.json"

ruby -rjson -e '
  payload = JSON.parse(File.read(ARGV[0]))
  total = payload.fetch("totals").fetch("home_reality_ingress_bytes").to_i
  abort "expected in-window mobile delta, got #{total}" unless total == 12_000
  warnings = payload.fetch("warnings")
  abort "did not expect baseline warning for two samples" if warnings.any? { |row| row["code"] == "home_reality_counter_baseline_missing" }
' "$TMP_DIR/delta.json"

# A later unidentified sample must neither erase verified traffic nor
# transfer the preceding interval to the next owner of this address.
cat > "$TMP_DIR/mobile-switch.tsv" <<'EOF'
2026-05-17T00:01:00+0300|198.51.100.40|first|100|100
2026-05-17T00:02:00+0300|198.51.100.40|first|130|110
2026-05-17T00:03:00+0300|198.51.100.40|second|200|210
2026-05-17T00:04:00+0300|198.51.100.40|second|201|212
2026-05-17T00:05:00+0300|198.51.100.40|first|300|300
2026-05-17T00:06:00+0300|198.51.100.40|remote:198.51.100.40|400|400
2026-05-17T00:07:00+0300|198.51.100.40|remote:198.51.100.40|405|411
2026-05-17T00:08:00+0300|198.51.100.41|first+second|100|100
2026-05-17T00:09:00+0300|198.51.100.41|first+second|101|101
EOF
run_summary "$TMP_DIR/mobile-switch.tsv" "2026-05-17T00:30:00+0300" "$TMP_DIR/switch.json"
TRAFFIC_REPORT_SKIP_REFRESH=1 TRAFFIC_INTERFACE_COUNTERS_FILE="$INTERFACE_COUNTERS" \
TRAFFIC_LAN_COUNTERS_FILE="$LAN_COUNTERS" TRAFFIC_MOBILE_COUNTERS_FILE="$TMP_DIR/mobile-switch.tsv" \
DEVICE_METADATA_FILE="$METADATA" REPORT_REDACT_NAMES=0 \
  "$PROJECT_ROOT/modules/traffic-observatory/bin/traffic-daily-report" --json 2026-05-17 > "$TMP_DIR/daily-switch.json"
ruby -rjson -e '
  ARGV.each do |path|
    totals = JSON.parse(File.read(path)).fetch("totals")
    abort "wrong profile ownership" unless totals["home_reality_ingress_bytes"] == 43
    abort "shared address was attributed" unless totals["unprofiled_home_reality_bytes"] == 18
  end
' "$TMP_DIR/switch.json" "$TMP_DIR/daily-switch.json"

cat > "$TMP_DIR/mobile-remote-delta.tsv" <<'EOF'
2026-05-17T00:12:00+0300|198.51.100.20|remote:198.51.100.20|1000|2000
2026-05-17T00:30:00+0300|198.51.100.20|remote:198.51.100.20|6000|9000
EOF
run_summary "$TMP_DIR/mobile-remote-delta.tsv" "2026-05-17T00:30:00+0300" "$TMP_DIR/remote-delta.json"

ruby -rjson -e '
  payload = JSON.parse(File.read(ARGV[0]))
  totals = payload.fetch("totals")
  abort "unprofiled mobile leaked into home_reality_ingress_bytes" unless totals["home_reality_ingress_bytes"].to_i == 0
  abort "unprofiled mobile leaked into client_observed_bytes" unless totals["client_observed_bytes"].to_i == totals["lan_wifi_bytes"].to_i
  abort "expected diagnostic unprofiled Home Reality bytes" unless totals["unprofiled_home_reality_bytes"].to_i == 12_000
  abort "unprofiled mobile inflated unknown bytes" if totals["unknown_bytes"].to_i >= 12_000
  warning = payload.fetch("warnings").find { |row| row["code"] == "home_reality_unprofiled_ingress_not_client_observed" }
  abort "expected unprofiled ingress warning" unless warning && warning["bytes"].to_i == 12_000
  diagnostic = payload.fetch("home_reality_unprofiled_sources")
  abort "expected unprofiled diagnostic source total" unless diagnostic["count"].to_i == 1 && diagnostic["total_bytes"].to_i == 12_000
' "$TMP_DIR/remote-delta.json"

cat > "$TMP_DIR/mobile-reset.tsv" <<'EOF'
2026-05-17T00:12:00+0300|198.51.100.10|iphone-6|6000|9000
2026-05-17T00:30:00+0300|198.51.100.10|iphone-6|500|700
EOF
run_summary "$TMP_DIR/mobile-reset.tsv" "2026-05-17T00:30:00+0300" "$TMP_DIR/reset.json"

ruby -rjson -e '
  payload = JSON.parse(File.read(ARGV[0]))
  total = payload.fetch("totals").fetch("home_reality_ingress_bytes").to_i
  abort "unproven reset interval counted as measured bytes" unless total == 0
  abort "missing reset-gap warning" unless payload.fetch("warnings").any? { |row| row["code"] == "counter_reset_gap" }
' "$TMP_DIR/reset.json"

TRAFFIC_REPORT_SKIP_REFRESH=1 \
TRAFFIC_INTERFACE_COUNTERS_FILE="$INTERFACE_COUNTERS" \
TRAFFIC_LAN_COUNTERS_FILE="$LAN_COUNTERS" \
TRAFFIC_MOBILE_COUNTERS_FILE="$TMP_DIR/mobile-single.tsv" \
DEVICE_METADATA_FILE="$METADATA" \
REPORT_REDACT_NAMES=0 \
  "$PROJECT_ROOT/modules/traffic-observatory/bin/traffic-daily-report" --json 2026-05-17 > "$TMP_DIR/daily-single.json"

ruby -rjson -e '
  payload = JSON.parse(File.read(ARGV[0]))
  total = payload.fetch("totals").fetch("home_reality_ingress_bytes").to_i
  abort "daily report single mobile sample leaked into totals" unless total == 0
  boundary = payload.fetch("network_boundary")
  abort "wrong WAN directions" unless boundary.fetch("internet").values_at("rx_bytes","tx_bytes","total_bytes") == [1000,2000,3000]
  abort "legacy LAN was reported as zero" unless boundary.fetch("local").fetch("total_bytes").nil?
  abort "WAN remainder manufactured client bytes" unless payload.fetch("totals").fetch("unknown_bytes") == 1100
' "$TMP_DIR/daily-single.json"

TRAFFIC_REPORT_SKIP_REFRESH=1 \
TRAFFIC_INTERFACE_COUNTERS_FILE="$INTERFACE_COUNTERS" \
TRAFFIC_LAN_COUNTERS_FILE="$LAN_COUNTERS" \
TRAFFIC_MOBILE_COUNTERS_FILE="$TMP_DIR/mobile-remote-delta.tsv" \
DEVICE_METADATA_FILE="$METADATA" \
REPORT_REDACT_NAMES=0 \
  "$PROJECT_ROOT/modules/traffic-observatory/bin/traffic-daily-report" --json 2026-05-17 > "$TMP_DIR/daily-remote.json"

ruby -rjson -e '
  payload = JSON.parse(File.read(ARGV[0]))
  totals = payload.fetch("totals")
  abort "daily unprofiled mobile leaked into home_reality_ingress_bytes" unless totals["home_reality_ingress_bytes"].to_i == 0
  abort "daily unprofiled mobile leaked into client_observed_bytes" unless totals["client_observed_bytes"].to_i == totals["lan_wifi_bytes"].to_i
  abort "daily expected diagnostic unprofiled Home Reality bytes" unless totals["unprofiled_home_reality_bytes"].to_i == 12_000
' "$TMP_DIR/daily-remote.json"

test ! -e "$TMP_DIR/unexpected-ssh" || { echo "unexpected SSH in offline fixture" >&2; exit 1; }
echo "traffic-summary midnight counter tests passed"
