#!/bin/bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
d="$(mktemp -d)"
trap 'rm -rf "$d"' EXIT
export PATH="$d:$PATH" SINGBOX_LOG="$d/events" GHOSTROUTE_TRAFFIC_STATE_DIR="$d"
cat > "$d/date" <<'STUB'
#!/bin/sh
case "$*" in
  "-u +%Y-%m-%d") echo 2026-04-14 ;;
  "+%Y-%m-%d") echo 2026-04-15 ;;
  *) exit 2 ;;
esac
STUB
cat > "$d/iptables-save" <<'STUB'
#!/bin/sh
echo '*mangle'
echo ':INPUT ACCEPT [0:0]'
echo '[5:987] -A FORWARD -j unrelated'
echo '[1:500] -A RC_MOBILE_REALITY_IN -s 192.0.2.14/32 -j RETURN'
echo '[1:300] -A RC_MOBILE_REALITY_OUT -d 192.0.2.14/32 -j RETURN'
echo 'COMMIT'
STUB
chmod +x "$d/date" "$d/iptables-save"
read_sample() { sh "$root/router/mobile-reality-counters-snapshot"; }
expect() { [ "$(read_sample)" = "192.0.2.14|$1|500|300" ] || { echo "unexpected $1 sample"; exit 1; }; }
expect remote:192.0.2.14
event() {
  printf '%s 22:30:00 INFO [%d 0ms] inbound/vless[reality-in]: inbound connection from 192.0.2.14:50000\n' "$1" "$2"
  printf '%s 22:30:01 INFO [%d 1ms] inbound/vless[reality-in]: [%s] inbound connection to example.invalid:443\n' "$1" "$2" "$3"
}
event '+0000 2026-04-13' 100 obsolete > "$SINGBOX_LOG"
expect remote:192.0.2.14
event '+0000 2026-04-14' 101 first >> "$SINGBOX_LOG"
expect first
event '+0300 2026-04-15' 102 second >> "$SINGBOX_LOG"
expect remote:192.0.2.14
event '+0300 2026-04-15' 103 first > "$SINGBOX_LOG"
expect first
cat > "$d/mobile-reality-counters.tsv" <<'ROWS'
2026-04-15T00:01:00+0300|192.0.2.14|first|100|100
2026-04-15T00:02:00+0300|192.0.2.14|first+second|140|150
2026-04-15T00:03:00+0300|192.0.2.14|first+second|180|250
2026-04-15T00:04:00+0300|192.0.2.14|first|200|300
2026-04-15T00:05:00+0300|192.0.2.14|first|250|300
2026-04-15T00:05:00+0300|[5:987] -A FORWARD -j unrelated|unexpected|0|0
ROWS
export GHOSTROUTE_TRAFFIC_WINDOW_NOW="2026-04-15T00:10:00+0300"
export GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_LAN=0 GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE=0
"$root/bin/traffic-evidence" --json today | ruby -rjson -e '
  report = JSON.parse(STDIN.read)
  rows = report.fetch("home_reality_samples")
  abort "shared address attributed" unless rows.map { |r| r.values_at("client_key","total_bytes") } == [["first",50]]
  abort "rule text escaped" if report.to_json.include?("FORWARD")
'
echo 'Home Reality clock and identity fixtures passed'
