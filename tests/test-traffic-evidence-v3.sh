#!/bin/bash
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
export GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_LAN=0

cat > "$TMP_DIR/lan-flow-facts.tsv" <<'EOF'
2026-05-10T09:00:00+0300|192.168.1.10|192.0.2.10|443|tcp|VPS|1|2|3|1|conntrack_connection_delta|observed_delta|ip|ok|ipset|ipset_membership|STEALTH_DOMAINS|||
not-a-time|192.168.1.10|192.0.2.11|443|tcp|VPS|1|2|3|1|conntrack_connection_delta|observed_delta|ip|ok|ipset|ipset_membership|STEALTH_DOMAINS|||
2026-05-11T09:00:00+0300|192.168.1.10|192.0.2.20|443|tcp|VPS|1200|3000|4200|1|conntrack_connection_delta|observed_delta|ip|ok|ipset|ipset_membership|STEALTH_DOMAINS|||
2026-05-11T09:05:00+0300|192.168.1.10|192.0.2.40|443|tcp|Direct|100|200|300|1|conntrack_connection_delta|observed_delta|ip|ok|route_lookup|default_direct||||
2026-05-11T09:10:00+0300|192.168.1.10|192.0.2.50|443|tcp|VPS|10|20|30|1|conntrack_connection_delta|observed_delta|ip|ok|ipset|ipset_membership|STEALTH_DOMAINS|||
2026-05-11T09:15:00+0300|192.168.1.11|192.0.2.70|443|tcp|Direct|10|15|25|1|conntrack_connection_delta|observed_delta|ip|ok|none|no_ipset||||
2026-05-11T09:15:00+0300|192.0.2.12|198.51.100.12|443|tcp|VPS|1000000|2000000|3000000|1|conntrack_snapshot_delta|observed_delta|ip|ok||||||
EOF

cat > "$TMP_DIR/dns-query-facts.tsv" <<'EOF'
2026-05-10T09:00:00+0300|192.168.1.10|yesterday.invalid|A|192.0.2.10|answer|dnsmasq|ok|parsed_log
2026-05-11T09:00:00+0300|192.168.1.10|example.invalid|A|192.0.2.20|answer|dnsmasq|ok|parsed_log
2026-05-11T09:20:00+0300|192.168.1.10|future.invalid|A|192.0.2.40|answer|dnsmasq|ok|parsed_log
2026-05-11T09:00:00+0300|192.168.1.10|cdn-one.invalid|A|192.0.2.50|answer|dnsmasq|ok|parsed_log
2026-05-11T09:01:00+0300|192.168.1.10|cdn-two.invalid|A|192.0.2.50|answer|dnsmasq|ok|parsed_log
bad-time|192.168.1.10|bad.invalid|A|192.0.2.60|answer|dnsmasq|ok|parsed_log
EOF

cat > "$TMP_DIR/lan-device-counters.tsv" <<'EOF'
2026-05-11T08:55:00+0300|192.168.1.10|test-laptop|0|0|0|0|0|0
2026-05-11T09:20:00+0300|192.168.1.10|test-laptop|2000|4000|1000|2000|0|0|aa:bb|test-laptop
bad-time|192.168.1.10|bad|0|0|0|0|0|0|aa|bad
EOF

cat > "$TMP_DIR/sing-box-route-evidence.tsv" <<'EOF'
2026-05-11T09:10:02+0300|77|Direct|direct-out|192.0.2.50:443|192.0.2.50|443|sing-box.log|ok||
2026-05-11T09:05:02+0300|88|VPS|reality-out|api.example.invalid:443|api.example.invalid|443|sing-box.log|ok|reality-in|iphone-4
2026-05-11T09:05:03+0300|89|Direct|direct-out|direct.example.invalid:443|direct.example.invalid|443|sing-box.log|ok|reality-in|iphone-4
2026-05-11T09:05:04+0300|90|VPS|reality-out|channel-b.example.invalid:443|channel-b.example.invalid|443|sing-box.log|ok|channel-b-relay-socks|
EOF

cat > "$TMP_DIR/mobile-reality-counters.tsv" <<'EOF'
2026-05-10T09:00:00+0300|198.51.100.10|iphone-4|1000|2000
2026-05-11T08:55:00+0300|198.51.100.10|iphone-4|2000|4000
2026-05-11T09:05:00+0300|198.51.100.10|iphone-4|2600|4600
2026-05-11T09:10:00+0300|198.51.100.10|iphone-4|100|200
2026-05-11T09:15:00+0300|198.51.100.10|iphone-4|150|250
bad-time|198.51.100.11|iphone-5|1|2
EOF

GHOSTROUTE_TRAFFIC_WINDOW_NOW="2026-05-11T12:00:00+0300" \
GHOSTROUTE_TRAFFIC_STATE_DIR="$TMP_DIR" \
GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE=0 \
  "$PROJECT_ROOT/modules/traffic-observatory/bin/traffic-evidence" --json today > "$TMP_DIR/evidence.json"

GHOSTROUTE_TRAFFIC_FACTS_EVIDENCE_FILE="$TMP_DIR/evidence.json" \
  "$PROJECT_ROOT/modules/traffic-observatory/bin/traffic-facts" --json today > "$TMP_DIR/facts.json"

ruby -rjson -e '
  evidence = JSON.parse(File.read(ARGV[0]))
  facts = JSON.parse(File.read(ARGV[1]))
  abort "expected evidence schema v1" unless evidence["schema_version"] == 1
  abort "expected window bounds" unless evidence.dig("window", "start_ts_utc") && evidence.dig("window", "end_ts_utc")
  abort "expected four today flow samples" unless evidence["flow_samples"].length == 4
  abort "legacy grouped counter gap missing" unless evidence["warnings"].any? { |row| row["code"] == "legacy_grouped_flow_bytes_excluded" }
  abort "expected LAN route counter delta" unless evidence["lan_device_route_deltas"].length == 1
  abort "expected sing-box route evidence" unless evidence["sing_box_route_evidence"].length == 4
  abort "expected two observed Home Reality increments" unless evidence["home_reality_samples"].length == 2
  abort "yesterday flow leaked into today evidence" if evidence["flow_samples"].any? { |row| row["remote_ip"] == "192.0.2.10" }
  abort "expected timestamp warnings" unless evidence["warnings"].any? { |row| row["code"] == "unparsable_timestamp" }
  abort "expected traffic-facts schema v3" unless facts["schema_version"] == 3
  abort "expected destination facts plus measured LAN total" unless facts["traffic_facts"].length == 7
  volume = facts["traffic_facts"].select { |row| row["measurement_scope"] == "lan_route_counter" }
  abort "LAN counter volume missing" unless volume.sum { |row| row["bytes"].to_i } == evidence["lan_device_route_deltas"].sum { |row| row["total_bytes"].to_i }
  abort "counter volume acquired an application" unless volume.all? { |row| row["destination"].to_s.empty? }
  abort "yesterday flow leaked into today facts" if facts["traffic_facts"].any? { |row| row["destination_ip"] == "192.0.2.10" }
  facts["traffic_facts"].each do |row|
    sum = row["via_vps_bytes"].to_i + row["direct_bytes"].to_i + row["unknown_bytes"].to_i
    abort "byte split mismatch: #{row.inspect}" unless row["bytes"].to_i == sum
  end
  linked = facts["traffic_facts"].find { |row| row["destination_ip"] == "192.0.2.20" }
  abort "expected dns link" unless linked && linked["dns_qname"] == "example.invalid" && linked["dns_link_confidence"] == "high" && linked["dns_status"] == "exact"
  abort "expected counter allocated route" unless linked["route"] == "Unknown" && linked["intended_route"] == "VPS" && linked["route_verification"] == "intent_only" && linked["route_status"] == "intent_only"
  abort "accounting_status should only describe accounting" unless linked["accounting_status"] == "ok"
  abort "expected no synthetic outbound" unless linked["outbound"].to_s.empty?
  abort "expected counter allocated split" unless linked["unknown_bytes"].to_i == 4200 && linked["via_vps_bytes"].to_i == 0 && linked["direct_bytes"].to_i == 0
  future = facts["traffic_facts"].find { |row| row["destination_ip"] == "192.0.2.40" }
  abort "future DNS was linked" unless future && future["dns_link_confidence"] == "no_dns_match" && future["dns_qname"].to_s.empty?
  shared = facts["traffic_facts"].find { |row| row["destination_ip"] == "192.0.2.50" }
  abort "shared answer should be low confidence" unless shared && shared["dns_link_confidence"] == "low" && shared["dns_qname"].to_s.empty? && shared["destination"] == "192.0.2.50"
  abort "shared address was labelled as a hostname" unless shared["destination_kind"] == "ip" && shared["destination_confidence"] == "ip_only" &&
    shared["dns_status"] == "shared" && !shared["dns_link_id"].empty?
  abort "unscoped outbound log was assigned to a LAN client" unless shared["route_verification"] == "intent_only" && shared["outbound"].empty? && shared["unknown_bytes"].to_i == shared["bytes"].to_i
  no_ipset = facts["traffic_facts"].find { |row| row["destination_ip"] == "192.0.2.70" }
  abort "no_ipset should not become intent_only" unless no_ipset && no_ipset["route_verification"] == "unknown" && no_ipset["route_status"] == "unknown"
   home = facts["traffic_facts"].select { |row| row["evidence_level"] == "home_reality_profile_counter" }
   abort "profile counters missing" unless home.length == 2
   abort "connection counts manufactured app bytes" unless home.all? { |row| row["destination"].empty? && row["measurement_role"] == "volume" }
   abort "profile byte totals differ from source" unless home.sum { |row| row["bytes"] } == evidence["home_reality_samples"].sum { |row| row["total_bytes"] }
   abort "connection counts manufactured route bytes" unless home.all? { |row| row["unknown_bytes"] == row["bytes"] && row["route"] == "Unknown" }
   abort "counter reset gap missing" unless evidence["warnings"].any? { |row| row["code"] == "counter_reset_gap" }
' "$TMP_DIR/evidence.json" "$TMP_DIR/facts.json"

# Equal byte counts for distinct destinations must survive a replay of one row.
EVENT_DIR="$TMP_DIR/events"
mkdir "$EVENT_DIR"
cat > "$EVENT_DIR/lan-flow-facts.tsv" <<'EOF'
2026-05-11T09:10:00+0300|192.0.2.4|198.51.100.10|443|tcp|Unknown|800|778000|778800|1|conntrack_event_delta|observed_delta|ip|ok|none|no_ipset||||TIME_WAIT
2026-05-11T09:10:00+0300|192.0.2.4|198.51.100.11|443|tcp|Unknown|800|778000|778800|1|conntrack_event_delta|observed_delta|ip|ok|none|no_ipset||||TIME_WAIT
2026-05-11T09:10:00+0300|192.0.2.4|198.51.100.10|443|tcp|Unknown|800|778000|778800|1|conntrack_event_delta|observed_delta|ip|ok|none|no_ipset||||TIME_WAIT
2026-05-11T09:10:00+0300|192.0.2.5|198.51.100.10|443|tcp|Unknown|100|500|600|1|conntrack_event_delta|observed_delta|ip|ok|none|no_ipset||||TIME_WAIT
2026-05-11T09:10:01+0300|192.0.2.4|198.51.100.10|443|tcp|Unknown|400|444000|444400|1|conntrack_event_delta|observed_delta|ip|ok|none|no_ipset||||TIME_WAIT
EOF
cat > "$EVENT_DIR/dns-query-facts.tsv" <<'EOF'
2026-05-11T09:00:00+0300|192.0.2.4|video.invalid|A|198.51.100.10|answer|dnsmasq|ok|source_seconds
2026-05-11T09:09:00+0300|192.0.2.4|music.invalid|A|198.51.100.11|answer|dnsmasq|ok|source_seconds
EOF
cat > "$EVENT_DIR/lan-device-counters.tsv" <<'EOF'
2026-05-11T09:00:00+0300|192.0.2.4|fixture|0|0|0|0|0|0
2026-05-11T09:15:00+0300|192.0.2.4|fixture|0|3100000|0|0|0|0
EOF
read_event_facts() {
  GHOSTROUTE_TRAFFIC_STATE_DIR="$1" \
  GHOSTROUTE_TRAFFIC_WINDOW_NOW="2026-05-11T12:00:00+0300" \
  GHOSTROUTE_TRAFFIC_WINDOW_TZ=Europe/Moscow \
  GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE=0 \
  GHOSTROUTE_DNS_LINK_WINDOW_SECONDS=600 \
    "$PROJECT_ROOT/modules/traffic-observatory/bin/traffic-facts" --json today --with-evidence
}
read_event_facts "$EVENT_DIR" > "$EVENT_DIR/facts.json"
ruby -rjson -e '
  payload = JSON.parse(File.read(ARGV[0]))
  events = payload.fetch("traffic_facts").select { |row| row.fetch("sources").include?("conntrack_event_delta") }
  abort "event replay changed byte totals" unless events.length == 4 && events.sum { |row| row["bytes"] } == 2002600
  named, unnamed = events.partition { |row| row["dns_status"] == "exact" }
  abort "same-client services merged or swapped" unless named.map { |row| [row["destination_ip"], row["dns_qname"]] }.sort ==
    [["198.51.100.10", "video.invalid"], ["198.51.100.11", "music.invalid"]]
  abort "event measurement changed" unless named.all? { |row| row["bytes_up"] == 800 && row["bytes_down"] == 778000 &&
    row["measurement_kind"] == "flow_sample" && row["measurement_role"] == "detail" && row["dns_link_confidence"] == "high" }
  abort "stale or cross-client answer leaked" unless unnamed.map { |row| row["bytes"] }.sort == [600, 444400] &&
    unnamed.all? { |row| row["dns_status"] == "no_match" && row["dns_qname"].empty? && row["destination"] == "198.51.100.10" }
  # The device counter owns the first client. Only the second client adds event volume.
  abort "event detail counted twice with device volume" unless payload.dig("coverage", "traffic_fact_bytes") == 3100600
' "$EVENT_DIR/facts.json"

# Compare covered flow detail with the same client's counters only. A replay,
# an uncovered flow and intervals without samples cannot change the comparison.
SCOPE_DIR="$TMP_DIR/counter-scope"
mkdir "$SCOPE_DIR"
cat > "$SCOPE_DIR/lan-flow-facts.tsv" <<'EOF'
2026-05-11T09:05:00+0300|192.0.2.4|198.51.100.10|8443|udp|Direct|0|73400320|73400320|1|conntrack_connection_delta|observed_delta|ip|ok|policy|udp_direct||||
2026-05-11T09:05:00+0300|192.0.2.4|198.51.100.10|8443|udp|Direct|0|73400320|73400320|1|conntrack_connection_delta|observed_delta|ip|ok|policy|udp_direct||||
2026-05-11T09:15:00+0300|192.0.2.4|198.51.100.10|8443|udp|Direct|1|0|1|1|conntrack_event_delta|observed_delta|ip|ok|policy|udp_direct||||
2026-05-11T09:05:00+0300|192.0.2.6|198.51.100.10|8443|udp|Direct|0|73400320|73400320|1|conntrack_connection_delta|observed_delta|ip|ok|policy|udp_direct||||
EOF
for counter in 1048576 73400320; do
  cat > "$SCOPE_DIR/lan-device-counters.tsv" <<EOF
2026-05-11T09:00:00+0300|192.0.2.4|fixture|0|0|0|0|0|0
2026-05-11T09:05:00+0300|192.0.2.4|fixture|0|0|0|$counter|0|0
2026-05-11T09:10:00+0300|192.0.2.4|fixture|0|0|0|209715200|0|0
2026-05-11T09:00:00+0300|192.0.2.5|other|0|0|0|0|0|0
2026-05-11T09:05:00+0300|192.0.2.5|other|0|0|0|104857600|0|0
EOF
  read_event_facts "$SCOPE_DIR" > "$SCOPE_DIR/$counter.json"
done
ruby -rjson -e '
  ARGV.each_with_index do |file, index|
    report = JSON.parse(File.read(file))
    warnings = report.dig("collector_metrics", "warnings").select { |row| row["code"] == "lan_flow_counter_scope" }
    abort "wrong LAN comparison" unless warnings.length == (index.zero? ? 1 : 0)
    abort "LAN diagnostic exposed client evidence" if warnings.to_json.match?(/192\.0\.2\.|198\.51\.100\.|sample_id|fact_id/)
    detail = report["traffic_facts"].select { |row| row["measurement_role"] == "detail" }
    abort "flow samples changed" unless detail.length == 1 && detail.first.values_at("protocol", "bytes") == ["udp", 70 * 1024**2]
    abort "LAN diagnostic changed volume" unless report.dig("coverage", "traffic_fact_bytes") == 370 * 1024**2 + 1
  end
' "$SCOPE_DIR/1048576.json" "$SCOPE_DIR/73400320.json"

# Compare identical measurements with and without a witnessed TCP start.
START_DIR="$TMP_DIR/started"
mkdir "$START_DIR"
ruby -rtime - "$START_DIR" <<'RUBY'
Dir.chdir(ARGV.fetch(0))
at = Time.iso8601("2026-05-11T10:00:00+03:00")
start = at - 1800
def flow(ip, at, start, count: 1, source: "conntrack_connection_delta")
  row = [at.iso8601, "192.0.2.4", "198.51.100.#{ip}", 443, "tcp", "Unknown", 100, 900, 1000, count,
    source, "observed_delta", "ip", "ok", "none", "no_ipset", "", "", "", "ESTABLISHED", start]
  File.open("lan-flow-facts.tsv", "a") { |file| file.puts row.join("|") }
end
def answer(ip, ts, name = "video.invalid", client: "192.0.2.4", precision: "source_seconds")
  row = [ts.iso8601, client, name, "A", "198.51.100.#{ip}", "answer", "dnsmasq", "ok", precision]
  File.open("dns-query-facts.tsv", "a") { |file| file.puts row.join("|") }
end
flow(1, at, (at - 3600).to_i)
answer(1, at - 4200)
answer(1, at - 3601, "other.invalid", client: "192.0.2.5")
answer(1, at + 1, "future.invalid")
flow(2, at, start.to_i, source: "conntrack_event_delta")
answer(2, start - 60)
answer(2, start, precision: "source_timestamp")
(3..6).each { |ip| flow(ip, at, start.to_i); answer(ip, start - 60) }
answer(3, at - 30, "other.invalid")
answer(4, start - 90, "other.invalid")
answer(5, start + 60, "other.invalid")
answer(6, at - 30)
(7..10).each { |ip| flow(ip, at, start.to_i) }
answer(7, start - 60, client: "192.0.2.5")
answer(8, start - 60, precision: "snapshot_approx")
answer(9, start - 601)
answer(10, start + 1)
flow(11, at, start.to_i, count: 2)
flow(12, at, start.to_i, source: "other")
flow(13, at, "#{start.to_i}.5")
flow(14, at, (at + 1).to_i)
flow(15, at, (at - 3601).to_i)
flow(16, at - 34200, (at - 36001).to_i) # Before local midnight
(11..15).each { |ip| answer(ip, start - 60) }
# Losing an expired, malformed or cross-midnight start must not restore a
# fresh name from a later connection. A blank start alone is still legacy.
(13..15).each { |ip| answer(ip, at - 5) }
answer(16, at - 34205)
# A fresh lookup can belong to a newer connection using the same address.
flow(17, at, start.to_i)
answer(17, at - 5)
flow(18, at, "", count: 2)
answer(18, at - 5)
flow(19, at, "", count: 2)
answer(19, at - 5, "a.zoom.us")
answer(19, at - 3, "b.zoom.us")
flow(20, at, "#{start.to_i}||||bad-key")
answer(20, at - 5)
flow(21, at, "")
answer(21, at - 5)
flow(22, at, (at - 10).to_i)
answer(22, at - 15, "a.zoom.us")
answer(22, at - 5, "b.zoom.us")
flow(23, at, "")
answer(23, at - 15, "a.zoom.us")
answer(23, at - 5, "b.zoom.us")
flow(24, at, "||bindings_failed||")
answer(24, at - 5)
File.write("sing-box-route-evidence.tsv",
  "#{at.iso8601}|1|VPS|reality-out|video.invalid:443|video.invalid|443|sing-box.log|ok|||192.0.2.4|Home Wi-Fi/LAN|tcp\n")
RUBY
read_event_facts "$START_DIR" > "$START_DIR/started.json"
cut -d'|' -f1-20 "$START_DIR/lan-flow-facts.tsv" > "$START_DIR/ordinary.tsv"
mv "$START_DIR/ordinary.tsv" "$START_DIR/lan-flow-facts.tsv"
read_event_facts "$START_DIR" > "$START_DIR/legacy.json"
ruby -rjson - "$START_DIR/started.json" "$START_DIR/legacy.json" <<'RUBY'
started, legacy = ARGV.map { |path| JSON.parse(File.read(path)) }
stable = %w[fact_id sample_id event_ts_utc bytes bytes_up bytes_down route route_verification via_vps_bytes direct_bytes unknown_bytes measurement_role]
rows = ->(payload) { payload.fetch("traffic_facts").map { |fact| fact.values_at(*stable) } }
abort "connection start changed accounting or route" unless rows.call(started) == rows.call(legacy)
samples = started.fetch("traffic_evidence").fetch("flow_samples")
abort "wrong set of accepted connection starts" unless samples.select { |s| s["connection_start_utc"] }.map { |s| s["remote_ip"] } ==
  ((1..10).to_a + [17, 22]).map { |i| "198.51.100.#{i}" }
find = ->(ip) { started.fetch("traffic_facts").find { |f| f["destination_ip"] == "198.51.100.#{ip}" } }
[1, 2].each do |ip|
  fact = find.call(ip)
  link = started.fetch("dns_links").find { |row| row["id"] == fact["dns_link_id"] }
  abort "missing qualified start link" unless fact["dns_qname"] == "video.invalid" && fact["dns_link_confidence"] == "medium" &&
    fact["dns_status"] == "approximate_ts" && link["link_type"] == "connection_start" && link["confidence"] == "medium"
  abort "start link altered event times" unless link["flow_event_ts_utc"] == "2026-05-11T07:00:00.000Z" &&
    link["dns_event_ts_utc"] == (ip == 1 ? "2026-05-11T05:50:00.000Z" : "2026-05-11T06:30:00.000Z")
  evidence = JSON.parse(link["evidence_json"])
  abort "missing start evidence" unless JSON.parse(fact["evidence_json"])["dns_link_type"] == "connection_start" &&
    evidence["connection_start_utc"] == samples[ip - 1]["connection_start_utc"] && evidence["age_seconds"] == (ip == 1 ? 4200 : 1800)
end
(3..5).map(&find).each do |row|
  abort "conflicting name attached to stream" unless row["dns_status"] == "shared" && row["dns_link_confidence"] == "low" &&
    row["dns_qname"].empty? && row["destination_kind"] == "ip" && row["destination_confidence"] == "ip_only"
end
refreshed = find.call(6)
original = started.fetch("dns_links").find { |row| row["id"] == refreshed["dns_link_id"] }
abort "post-start refresh displaced the original answer" unless refreshed["dns_qname"] == "video.invalid" &&
  original["link_type"] == "connection_start" && original["dns_event_ts_utc"] == "2026-05-11T06:29:00.000Z" &&
  refreshed["dns_link_confidence"] == "medium"
(7..20).map(&find).each do |row|
  abort "unsafe start link accepted at #{row["destination_ip"]}" unless row["dns_status"] == "no_match" &&
    row["dns_qname"].empty? && !row["dns_candidate_domains"]
end
abort "missing start confused with invalid start" unless find.call(21)["dns_status"] == "exact"
abort "post-start answer became a family hint" if find.call(22)["dns_candidate_domains"]
abort "single legacy flow lost same-client candidates" unless find.call(23)["dns_candidate_domains"] == %w[a.zoom.us b.zoom.us]
abort "failed enrichment inherited a fresh DNS answer" unless find.call(24)["dns_status"] == "no_match" &&
  find.call(24)["dns_qname"].empty? && find.call(24)["bytes"] == 1000
RUBY

CURRENT_DIR="$TMP_DIR/current-home-reality"
mkdir -p "$CURRENT_DIR"
cat > "$CURRENT_DIR/mobile-reality-counters.tsv" <<'EOF'
2026-05-11T09:00:00+0300|198.51.100.20|remote:198.51.100.20|1000|2000
EOF
cat > "$CURRENT_DIR/current-mobile.tsv" <<'EOF'
198.51.100.20|remote:198.51.100.20|1250|2600
EOF

GHOSTROUTE_TRAFFIC_WINDOW_NOW="2026-05-11T09:10:00+0300" \
GHOSTROUTE_TRAFFIC_STATE_DIR="$CURRENT_DIR" \
TRAFFIC_MOBILE_CURRENT_FILE="$CURRENT_DIR/current-mobile.tsv" \
  "$PROJECT_ROOT/modules/traffic-observatory/bin/traffic-evidence" --json today > "$CURRENT_DIR/evidence-current.json"

GHOSTROUTE_TRAFFIC_FACTS_EVIDENCE_FILE="$CURRENT_DIR/evidence-current.json" \
  "$PROJECT_ROOT/modules/traffic-observatory/bin/traffic-facts" --json today > "$CURRENT_DIR/facts-current.json"

ruby -rjson -e '
  evidence = JSON.parse(File.read(ARGV[0]))
  facts = JSON.parse(File.read(ARGV[1]))
  home_samples = evidence["home_reality_samples"]
  abort "unprofiled current Home Reality sample leaked into client evidence" unless home_samples.empty?
  home = facts["traffic_facts"].select { |row| row["destination"] == "Home Reality ingress" }
  abort "unprofiled current Home Reality fact leaked into traffic facts" unless home.empty?
  warning = evidence.fetch("warnings").find { |row| row["code"] == "home_reality_unprofiled_ingress_not_client_observed" }
  abort "expected unprofiled current Home Reality warning" unless warning && warning["bytes"].to_i == 850
' "$CURRENT_DIR/evidence-current.json" "$CURRENT_DIR/facts-current.json"

IPTABLES_DIR="$TMP_DIR/current-home-reality-iptables"
FAKE_BIN="$IPTABLES_DIR/bin"
mkdir -p "$FAKE_BIN"
cat > "$IPTABLES_DIR/mobile-reality-counters.tsv" <<'EOF'
2026-05-11T09:00:00+0300|198.51.100.30|phone-profile|1000|2000
EOF
cat > "$FAKE_BIN/iptables-save" <<'EOF'
#!/bin/sh
cat <<'RULES'
[10:2000] -A RC_MOBILE_REALITY_IN -s 198.51.100.30/32 -j RETURN
[20:5000] -A RC_MOBILE_REALITY_OUT -d 198.51.100.30/32 -j RETURN
RULES
EOF
chmod +x "$FAKE_BIN/iptables-save"

PATH="$FAKE_BIN:$PATH" \
GHOSTROUTE_TRAFFIC_WINDOW_NOW="2026-05-11T09:10:00+0300" \
GHOSTROUTE_TRAFFIC_STATE_DIR="$IPTABLES_DIR" \
  "$PROJECT_ROOT/modules/traffic-observatory/bin/traffic-evidence" --json today > "$IPTABLES_DIR/evidence-current.json"

ruby -rjson -e '
  evidence = JSON.parse(File.read(ARGV[0]))
  home_samples = evidence["home_reality_samples"]
  abort "expected iptables Home Reality current sample" unless home_samples.length == 1
  sample = home_samples.first
  abort "expected iptables current Home Reality delta bytes" unless sample["bytes_up"].to_i == 1000 && sample["bytes_down"].to_i == 3000 && sample["total_bytes"].to_i == 4000
  abort "expected iptables current sample to preserve known profile label" unless sample["client_label"] == "phone-profile"
' "$IPTABLES_DIR/evidence-current.json"

LAN_DIR="$TMP_DIR/current-lan"
mkdir -p "$LAN_DIR"
cat > "$LAN_DIR/lan-device-counters.tsv" <<'EOF'
2026-05-11T09:00:00+0300|192.0.2.5|fixture|100|200|300|400|0|0
EOF
cat > "$LAN_DIR/current.tsv" <<'EOF'
192.0.2.5|fixture|10737418340|10737418440|300|400|0|0
EOF
for observation in first repeated; do
  GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_LAN=1 \
  GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE=0 \
  GHOSTROUTE_TRAFFIC_WINDOW_NOW="2026-05-11T09:10:00+0300" \
  GHOSTROUTE_TRAFFIC_STATE_DIR="$LAN_DIR" \
  TRAFFIC_LAN_CURRENT_FILE="$LAN_DIR/current.tsv" \
    "$PROJECT_ROOT/modules/traffic-observatory/bin/traffic-evidence" --json today > "$LAN_DIR/$observation.json"
done
ruby -rjson -e '
  first, repeated = ARGV.take(2).map { |p| JSON.parse(File.read(p))["lan_device_route_deltas"] }
  abort "fresh LAN interval missing" unless first.length == 1
  abort "fresh LAN bytes truncated" unless first.first["total_bytes"] == 20 * 1024**3
  abort "repeated live read changed interval identity" unless first == repeated
  abort "live read mutated retained source" unless File.readlines(ARGV[2]).length == 1
' "$LAN_DIR/first.json" "$LAN_DIR/repeated.json" "$LAN_DIR/lan-device-counters.tsv"

echo "traffic evidence/facts v3 tests passed"
