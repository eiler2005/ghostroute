#!/bin/bash

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
MONITOR_DIR="${PROJECT_ROOT}/modules/ghostroute-health-monitor/router"
TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT

# Test the exact router-side parser with reordered fields and array inbounds.
python3 - "${PROJECT_ROOT}/modules/ghostroute-health-monitor/bin/live-check" "$TMPDIR" <<'PY'
import json
from pathlib import Path
import subprocess
import sys

source = Path(sys.argv[1]).read_text()
parser = source.split("<<'POLICY_CHECKS'\n", 1)[1].split("\nPOLICY_CHECKS", 1)[0]
fixture = Path(sys.argv[2]) / "singbox.json"
inbound = ["reality-in"]
rules = [
    {"outbound": "reality-out", "action": "route", "rule_set": ["stealth-static", "stealth-domains"], "inbound": inbound},
    {"outbound": "direct-out", "inbound": inbound},
]
config = {"route": {"default_domain_resolver": "cover-dns-server", "rules": rules},
          "dns": {"servers": [{"server_port": 53, "type": "udp", "server": "127.0.0.1",
                              "tag": "cover-dns-server"}], "rules": [{"server": "cover-dns-server"}]}}
def accepted():
    fixture.write_text(json.dumps(config))
    return subprocess.check_output([sys.executable, "-c", parser, str(fixture)], text=True).splitlines()
assert accepted() == ["reality-in", "cover-dns-server"]
rules[0]["outbound"] = "direct-out"
config["dns"]["servers"][0]["server_port"] = 5353
assert accepted() == []
PY

export HEALTH_MONITOR_LOG_DIR="$TMPDIR/health-monitor"
export HEALTH_MONITOR_ALERT_COOLDOWN_SECONDS=3600
export HEALTH_MONITOR_REDIRECT_PORT=61001
export HEALTH_MONITOR_HOME_REALITY_PORT=61002
export HEALTH_MONITOR_SOCKS_PORT=61003

TODAY="$(date +%F)"
RAW_DIR="$HEALTH_MONITOR_LOG_DIR/raw"
RAW_FILE="$RAW_DIR/${TODAY}.jsonl"
mkdir -p "$RAW_DIR"

assert_contains() {
  local file="$1"
  local pattern="$2"
  if ! grep -F -- "$pattern" "$file" >/dev/null 2>&1; then
    echo "Expected pattern not found: $pattern" >&2
    echo "--- file: $file ---" >&2
    cat "$file" >&2
    exit 1
  fi
}

assert_json_valid() {
  local file="$1"
  ruby -rjson -e 'JSON.parse(File.read(ARGV[0]))' "$file"
}

assert_jsonl_valid() {
  local file="$1"
  ruby -rjson -e 'File.foreach(ARGV[0]) { |line| JSON.parse(line) unless line.strip.empty? }' "$file"
}

cat > "$RAW_FILE" <<EOF
{"ts":"2026-04-26T09:59:00+0300","probe":"channel_b_reality","status":"OK","risk":"Channel B / Reality path down","message":"legacy ok","evidence":"exit_ip=198.51.100.10","action":"No action.","version":1}
{"ts":"2026-04-26T10:00:00+0300","probe":"channel_a_reality","status":"OK","risk":"Channel A / Reality path down","message":"ok","evidence":"exit_ip=198.51.100.10","action":"No action.","version":1}
{"ts":"2026-04-26T10:00:00+0300","probe":"rule_set_sync","status":"CRIT","risk":"rule-set drift","message":"drift","evidence":"only_dns=1","action":"Regenerate rule-sets after approval.","version":1}
EOF

"$MONITOR_DIR/aggregate"

assert_json_valid "$HEALTH_MONITOR_LOG_DIR/status.json"
assert_contains "$HEALTH_MONITOR_LOG_DIR/status.json" '"overall":"CRIT"'
assert_contains "$HEALTH_MONITOR_LOG_DIR/status.json" '"channel_a_reality"'
if grep -F -- 'channel_b_reality' "$HEALTH_MONITOR_LOG_DIR/status.json" >/dev/null 2>&1; then
  echo "Expected legacy channel_b_reality to be canonicalized" >&2
  exit 1
fi
assert_contains "$HEALTH_MONITOR_LOG_DIR/summary-latest.md" '# Модуль мониторинга работоспособности GhostRoute'
assert_contains "$HEALTH_MONITOR_LOG_DIR/summary-latest.md" '| `rule_set_sync` | `CRIT` |'
assert_contains "$HEALTH_MONITOR_LOG_DIR/alerts/${TODAY}.md" '| `rule_set_sync` | `CRIT` | `UNKNOWN` |'
assert_jsonl_valid "$HEALTH_MONITOR_LOG_DIR/alerts/${TODAY}.jsonl"

LIVE_CHECK_SSH_DIR="$TMPDIR/live-check-ssh"
LIVE_CHECK_ROUTER_ENV="$TMPDIR/live-check-router.env"
LIVE_CHECK_OUT="$TMPDIR/live-check.out"
mkdir -p "$LIVE_CHECK_SSH_DIR"
cat > "$LIVE_CHECK_ROUTER_ENV" <<'EOF'
ROUTER=router.test
ROUTER_PORT=22
ROUTER_USER=test
SSH_IDENTITY_FILE=/dev/null
ROUTER_ACCESS_MODE=remote
EOF
cat > "$LIVE_CHECK_SSH_DIR/ssh" <<'EOF'
#!/bin/sh
last_arg=""
for arg in "$@"; do
  last_arg="$arg"
done
if [ "$last_arg" = "true" ]; then
  exit 0
fi
case "$last_arg" in
  *"GHOSTROUTE_MANAGED_CHECK_DOMAIN='chatgpt.com'"*)
    printf 'CHECK|managed_domain_forwarding|OK|Live check fixture|Managed domain reached remote check|domain=chatgpt.com|No action.\n'
    ;;
  *)
    exit 1
    ;;
esac
EOF
chmod +x "$LIVE_CHECK_SSH_DIR/ssh"
PATH="$LIVE_CHECK_SSH_DIR:$PATH" \
  GHOSTROUTE_ROUTER_ENV_FILE="$LIVE_CHECK_ROUTER_ENV" \
  GHOSTROUTE_LIVE_CHECK_VPS_ROUTER=0 \
  GHOSTROUTE_MANAGED_CHECK_DOMAIN=chatgpt.com \
  "$PROJECT_ROOT/modules/ghostroute-health-monitor/bin/live-check" --no-log all > "$LIVE_CHECK_OUT"
assert_contains "$LIVE_CHECK_OUT" "Overall: OK"
assert_contains "$LIVE_CHECK_OUT" "domain=chatgpt.com"

initial_alerts="$(wc -l < "$HEALTH_MONITOR_LOG_DIR/alerts/${TODAY}.jsonl" | tr -d ' ')"
"$MONITOR_DIR/aggregate"
second_alerts="$(wc -l < "$HEALTH_MONITOR_LOG_DIR/alerts/${TODAY}.jsonl" | tr -d ' ')"
if [ "$initial_alerts" != "$second_alerts" ]; then
  echo "Expected no duplicate alert inside cooldown window" >&2
  exit 1
fi

cat >> "$RAW_FILE" <<EOF
{"ts":"2026-04-26T10:05:00+0300","probe":"rule_set_sync","status":"OK","risk":"rule-set drift","message":"ok","evidence":"domains=2","action":"No action.","version":1}
EOF
"$MONITOR_DIR/aggregate"
assert_contains "$HEALTH_MONITOR_LOG_DIR/status.json" '"overall":"OK"'
assert_contains "$HEALTH_MONITOR_LOG_DIR/alerts/${TODAY}.md" '| `rule_set_sync` | `OK` | `CRIT` |'

FIXTURE="$TMPDIR/rules"
mkdir -p "$FIXTURE"
cat > "$FIXTURE/dnsmasq.conf" <<'EOF'
ipset=/youtube.com/STEALTH_DOMAINS
ipset=/github.com/STEALTH_DOMAINS
EOF
cat > "$FIXTURE/rules.json" <<'EOF'
{
  "version": 3,
  "rules": [
    { "domain_suffix": [
      "github.com",
      "youtube.com"
    ] }
  ]
}
EOF

export HEALTH_MONITOR_DNSMASQ_FILE="$FIXTURE/dnsmasq.conf"
export HEALTH_MONITOR_DNSMASQ_AUTO_FILE="$FIXTURE/missing-auto.conf"
export HEALTH_MONITOR_RULESET_FILE="$FIXTURE/rules.json"
export HEALTH_MONITOR_PROBE_FILTER=rule_set_sync
"$MONITOR_DIR/run-probes"
assert_jsonl_valid "$RAW_FILE"
tail -1 "$RAW_FILE" | grep -F '"probe":"rule_set_sync"' | grep -F '"status":"OK"' >/dev/null

cat > "$FIXTURE/rules.json" <<'EOF'
{
  "version": 3,
  "rules": [
    { "domain_suffix": [
      "github.com"
    ] }
  ]
}
EOF
"$MONITOR_DIR/run-probes"
tail -1 "$RAW_FILE" | grep -F '"probe":"rule_set_sync"' | grep -F '"status":"CRIT"' >/dev/null

old_raw="$RAW_DIR/2000-01-01.jsonl"
old_alert="$HEALTH_MONITOR_LOG_DIR/alerts/2000-01-01.md"
mkdir -p "$HEALTH_MONITOR_LOG_DIR/alerts"
: > "$old_raw"
: > "$old_alert"
touch -t 200001010000 "$old_raw" "$old_alert"
"$MONITOR_DIR/aggregate"
[ ! -e "$old_raw" ] || { echo "Old raw file was not removed by retention" >&2; exit 1; }
[ ! -e "$old_alert" ] || { echo "Old alert md file was not removed by retention" >&2; exit 1; }

unset HEALTH_MONITOR_DNSMASQ_FILE HEALTH_MONITOR_DNSMASQ_AUTO_FILE HEALTH_MONITOR_RULESET_FILE
cat > "$FIXTURE/dnsmasq.conf" <<'EOF'
ipset=/openai.com/STEALTH_DOMAINS
ipset=/github.com/STEALTH_DOMAINS
ipset=/googleapis.com/STEALTH_DOMAINS
EOF
export HEALTH_MONITOR_DNSMASQ_FILE="$FIXTURE/dnsmasq.conf"
export HEALTH_MONITOR_DNSMASQ_AUTO_FILE="$FIXTURE/missing-auto.conf"
export SINGBOX_LOG_PATH="$TMPDIR/sing-box.log"
export HEALTH_MONITOR_SPLIT_SINCE_TS="${TODAY} 00:00:00"

cat > "$SINGBOX_LOG_PATH" <<EOF
+0300 ${TODAY} 10:00:00 INFO [100 0ms] inbound/socks[dnscrypt-socks-in]: inbound connection from 127.0.0.1:50000
+0300 ${TODAY} 10:00:00 INFO [100 0ms] inbound/socks[dnscrypt-socks-in]: inbound connection to vtb.ru:443
+0300 ${TODAY} 10:00:00 INFO [100 10ms] outbound/vless[reality-out]: outbound connection to vtb.ru:443
+0300 ${TODAY} 10:01:00 INFO [101 0ms] inbound/vless[reality-in]: inbound connection from 198.51.100.1:50001
+0300 ${TODAY} 10:01:00 INFO [101 0ms] inbound/vless[reality-in]: [iphone-1] inbound connection to mc.yandex.ru:443
+0300 ${TODAY} 10:01:00 INFO [101 10ms] outbound/direct[direct-out]: outbound connection to mc.yandex.ru:443
+0300 ${TODAY} 10:02:00 INFO [102 0ms] inbound/vless[reality-in]: inbound connection from 198.51.100.1:50002
+0300 ${TODAY} 10:02:00 INFO [102 0ms] inbound/vless[reality-in]: [iphone-1] inbound connection to openai.com:443
+0300 ${TODAY} 10:02:00 INFO [102 10ms] outbound/vless[reality-out]: outbound connection to openai.com:443
EOF
export HEALTH_MONITOR_PROBE_FILTER=mobile_routing_leaks
"$MONITOR_DIR/run-probes"
tail -1 "$RAW_FILE" | grep -F '"probe":"mobile_routing_leaks"' | grep -F '"status":"OK"' | grep -F 'total=2' >/dev/null
if tail -1 "$RAW_FILE" | grep -F 'dnscrypt-socks-in' >/dev/null 2>&1; then
  echo "mobile_routing_leaks should not report router-local dnscrypt-socks-in evidence" >&2
  exit 1
fi

cat >> "$SINGBOX_LOG_PATH" <<EOF
+0300 ${TODAY} 10:03:00 INFO [103 0ms] inbound/vless[reality-in]: inbound connection from 198.51.100.1:50003
+0300 ${TODAY} 10:03:00 INFO [103 0ms] inbound/vless[reality-in]: [iphone-1] inbound connection to openai.com:443
+0300 ${TODAY} 10:03:00 INFO [103 10ms] outbound/direct[direct-out]: outbound connection to openai.com:443
EOF
"$MONITOR_DIR/run-probes"
tail -1 "$RAW_FILE" | grep -F '"probe":"mobile_routing_leaks"' | grep -F '"status":"WARN"' | grep -F 'managed_direct=1' | grep -F 'sample_managed_direct=openai.com' >/dev/null

cat > "$FIXTURE/sing-box-config.json" <<'EOF'
{
  "route": {
    "rules": [
      {
        "inbound": "reality-in",
        "domain_suffix": [
          "app-analytics-services-att.com",
          "firebaseinstallations.googleapis.com"
        ],
        "outbound": "direct-out"
      }
    ]
  }
}
EOF
export SINGBOX_CONFIG_PATH="$FIXTURE/sing-box-config.json"
cat > "$SINGBOX_LOG_PATH" <<EOF
+0300 ${TODAY} 10:04:00 INFO [104 0ms] inbound/vless[reality-in]: inbound connection from 198.51.100.1:50004
+0300 ${TODAY} 10:04:00 INFO [104 0ms] inbound/vless[reality-in]: [iphone-1] inbound connection to firebaseinstallations.googleapis.com:443
+0300 ${TODAY} 10:04:00 INFO [104 10ms] outbound/direct[direct-out]: outbound connection to firebaseinstallations.googleapis.com:443
+0300 ${TODAY} 10:05:00 INFO [105 0ms] inbound/vless[reality-in]: inbound connection from 198.51.100.1:50005
+0300 ${TODAY} 10:05:00 INFO [105 0ms] inbound/vless[reality-in]: [iphone-1] inbound connection to app-analytics-services-att.com:443
+0300 ${TODAY} 10:05:00 INFO [105 10ms] outbound/direct[direct-out]: outbound connection to app-analytics-services-att.com:443
EOF
"$MONITOR_DIR/run-probes"
tail -1 "$RAW_FILE" | grep -F '"probe":"mobile_routing_leaks"' | grep -F '"status":"OK"' | grep -F 'managed_direct=0' >/dev/null
unset SINGBOX_CONFIG_PATH

# Match complete labels, including nested direct exceptions. Suffix lookalikes
# must not match and the first outbound for each connection remains decisive.
cat >> "$FIXTURE/dnsmasq.conf" <<'EOF'
ipset=/managed.invalid/STEALTH_DOMAINS
EOF
printf '%s\n' 'direct.managed.invalid' > "$FIXTURE/direct-domains"
export HEALTH_MONITOR_DIRECT_DOMAINS_FILE="$FIXTURE/direct-domains"
export SINGBOX_CONFIG_PATH="$FIXTURE/scoped.json"
cat > "$SINGBOX_CONFIG_PATH" <<'EOF'
{
  "route": {
    "rules": [
      {
        "domain": [
          "probe.managed.invalid"
        ],
        "inbound": "reality-in",
        "outbound": "direct-out",
        "port": 8443
      },
      {
        "auth_user": ["other"],
        "domain": ["restricted.managed.invalid"],
        "inbound": "reality-in",
        "outbound": "direct-out",
        "port": 8443
      }
    ]
  }
}
EOF
cat > "$SINGBOX_LOG_PATH" <<EOF
+0300 ${TODAY} 10:06:00 INFO [201 0ms] inbound/vless[reality-in]: inbound connection to probe.managed.invalid:8443
+0300 ${TODAY} 10:06:00 INFO [201 1ms] outbound/direct[direct-out]: outbound connection to probe.managed.invalid:8443
+0300 ${TODAY} 10:06:00 INFO [202 0ms] inbound/vless[reality-in]: inbound connection to probe.managed.invalid:8444
+0300 ${TODAY} 10:06:00 INFO [202 1ms] outbound/direct[direct-out]: outbound connection to probe.managed.invalid:8444
+0300 ${TODAY} 10:06:00 INFO [203 0ms] inbound/vless[reality-in]: inbound connection to sub.probe.managed.invalid:8443
+0300 ${TODAY} 10:06:00 INFO [203 1ms] outbound/direct[direct-out]: outbound connection to sub.probe.managed.invalid:8443
+0300 ${TODAY} 10:06:00 INFO [204 0ms] inbound/vless[reality-in]: inbound connection to restricted.managed.invalid:8443
+0300 ${TODAY} 10:06:00 INFO [204 1ms] outbound/direct[direct-out]: outbound connection to restricted.managed.invalid:8443
+0300 ${TODAY} 10:06:00 INFO [205 0ms] inbound/socks[channel-b-relay-socks]: inbound connection to probe.managed.invalid:8443
+0300 ${TODAY} 10:06:00 INFO [205 1ms] outbound/direct[direct-out]: outbound connection to probe.managed.invalid:8443
+0300 ${TODAY} 10:06:00 INFO [206 0ms] inbound/vless[reality-in]: inbound connection to probe.managed.invalid:8443
+0300 ${TODAY} 10:06:00 INFO [206 1ms] outbound/vless[reality-out]: outbound connection to probe.managed.invalid:8443
EOF
"$MONITOR_DIR/run-probes"
tail -1 "$RAW_FILE" | grep -F 'total=5 reality=1 direct=4 unresolved=0 managed_direct=3 direct_via_vps=1' >/dev/null
HEALTH_MONITOR_PROBE_FILTER=channel_b_routing_leaks "$MONITOR_DIR/run-probes"
tail -1 "$RAW_FILE" | grep -F 'total=1 reality=0 direct=1 unresolved=0 managed_direct=1' >/dev/null
sed 's/"reality-in"/"channel-b-relay-socks"/g' "$FIXTURE/scoped.json" > "$FIXTURE/relay.json"
SINGBOX_CONFIG_PATH="$FIXTURE/relay.json" HEALTH_MONITOR_PROBE_FILTER=channel_b_routing_leaks "$MONITOR_DIR/run-probes"
tail -1 "$RAW_FILE" | grep -F 'total=1 reality=0 direct=1 unresolved=0 managed_direct=0' >/dev/null
unset SINGBOX_CONFIG_PATH
cat > "$SINGBOX_LOG_PATH" <<EOF
+0300 ${TODAY} 10:06:00 INFO [110 0ms] inbound/vless[reality-in]: inbound connection to a.B.Managed.Invalid:443
+0300 ${TODAY} 10:06:00 INFO [110 1ms] outbound/direct[direct-out]: outbound connection to a.b.managed.invalid:443
+0300 ${TODAY} 10:06:00 INFO [110 2ms] outbound/vless[reality-out]: outbound connection to a.b.managed.invalid:443
+0300 ${TODAY} 10:06:00 INFO [111 0ms] inbound/vless[reality-in]: inbound connection to unmanaged.invalid:443
+0300 ${TODAY} 10:06:00 INFO [111 1ms] outbound/direct[direct-out]: outbound connection to unmanaged.invalid:443
+0300 ${TODAY} 10:06:00 INFO [112 0ms] inbound/vless[reality-in]: inbound connection to x.direct.managed.invalid:443
+0300 ${TODAY} 10:06:00 INFO [112 1ms] outbound/direct[direct-out]: outbound connection to x.direct.managed.invalid:443
+0300 ${TODAY} 10:06:00 INFO [113 0ms] inbound/vless[reality-in]: inbound connection to y.direct.managed.invalid:443
+0300 ${TODAY} 10:06:00 INFO [113 1ms] outbound/vless[reality-out]: outbound connection to y.direct.managed.invalid:443
+0300 ${TODAY} 10:06:00 INFO [114 0ms] inbound/vless[reality-in]: inbound connection to indirect.managed.invalid:443
+0300 ${TODAY} 10:06:00 INFO [114 1ms] outbound/vless[reality-out]: outbound connection to indirect.managed.invalid:443
EOF
"$MONITOR_DIR/run-probes"
tail -1 "$RAW_FILE" | grep -F 'total=5 reality=2 direct=3 unresolved=0 managed_direct=1 direct_via_vps=1' \
  | grep -F 'sample_managed_direct=a.b.managed.invalid sample_direct_via_vps=y.direct.managed.invalid' >/dev/null
unset HEALTH_MONITOR_DIRECT_DOMAINS_FILE
if grep -Eq 'for *\([^)]* in (managed|direct_allow)\)' "$MONITOR_DIR/run-probes"; then
  echo 'Client leak checks must not iterate the entire domain catalog for each connection' >&2
  exit 1
fi

cat > "$SINGBOX_LOG_PATH" <<EOF
+0300 ${TODAY} 11:00:00 INFO [200 0ms] inbound/socks[dnscrypt-socks-in]: inbound connection from 127.0.0.1:50010
+0300 ${TODAY} 11:00:00 INFO [200 0ms] inbound/socks[dnscrypt-socks-in]: inbound connection to vtb.ru:443
+0300 ${TODAY} 11:00:00 INFO [200 10ms] outbound/vless[reality-out]: outbound connection to vtb.ru:443
+0300 ${TODAY} 11:01:00 INFO [201 0ms] inbound/socks[channel-b-relay-socks]: inbound connection from 127.0.0.1:50011
+0300 ${TODAY} 11:01:00 INFO [201 0ms] inbound/socks[channel-b-relay-socks]: inbound connection to yandex.ru:443
+0300 ${TODAY} 11:01:00 INFO [201 10ms] outbound/direct[direct-out]: outbound connection to yandex.ru:443
+0300 ${TODAY} 11:02:00 INFO [202 0ms] inbound/socks[channel-b-relay-socks]: inbound connection from 127.0.0.1:50012
+0300 ${TODAY} 11:02:00 INFO [202 0ms] inbound/socks[channel-b-relay-socks]: inbound connection to openai.com:443
+0300 ${TODAY} 11:02:00 INFO [202 10ms] outbound/vless[reality-out]: outbound connection to openai.com:443
EOF
export HEALTH_MONITOR_PROBE_FILTER=channel_b_routing_leaks
"$MONITOR_DIR/run-probes"
tail -1 "$RAW_FILE" | grep -F '"probe":"channel_b_routing_leaks"' | grep -F '"status":"OK"' | grep -F 'total=2' >/dev/null

cat >> "$SINGBOX_LOG_PATH" <<EOF
+0300 ${TODAY} 11:03:00 INFO [203 0ms] inbound/socks[channel-b-relay-socks]: inbound connection from 127.0.0.1:50013
+0300 ${TODAY} 11:03:00 INFO [203 0ms] inbound/socks[channel-b-relay-socks]: inbound connection to vtb.ru:443
+0300 ${TODAY} 11:03:00 INFO [203 10ms] outbound/vless[reality-out]: outbound connection to vtb.ru:443
EOF
"$MONITOR_DIR/run-probes"
tail -1 "$RAW_FILE" | grep -F '"probe":"channel_b_routing_leaks"' | grep -F '"status":"WARN"' | grep -F 'direct_via_vps=1' | grep -F 'sample_direct_via_vps=vtb.ru' >/dev/null

cat > "$SINGBOX_LOG_PATH" <<EOF
+0300 ${TODAY} 12:01:00 INFO [301 0ms] inbound/naive[channel-c-naive-in]: inbound connection from 198.51.100.2:50021
+0300 ${TODAY} 12:01:00 INFO [301 0ms] inbound/naive[channel-c-naive-in]: inbound connection to yandex.ru:443
+0300 ${TODAY} 12:01:00 INFO [301 10ms] outbound/direct[direct-out]: outbound connection to yandex.ru:443
+0300 ${TODAY} 12:02:00 INFO [302 0ms] inbound/naive[channel-c-naive-in]: inbound connection from 198.51.100.2:50022
+0300 ${TODAY} 12:02:00 INFO [302 0ms] inbound/naive[channel-c-naive-in]: inbound connection to openai.com:443
+0300 ${TODAY} 12:02:00 INFO [302 10ms] outbound/vless[reality-out]: outbound connection to openai.com:443
EOF
export HEALTH_MONITOR_PROBE_FILTER=channel_c_routing_leaks
"$MONITOR_DIR/run-probes"
tail -1 "$RAW_FILE" | grep -F '"probe":"channel_c_routing_leaks"' | grep -F '"status":"OK"' | grep -F 'total=2' >/dev/null

cat >> "$SINGBOX_LOG_PATH" <<EOF
+0300 ${TODAY} 12:03:00 INFO [303 0ms] inbound/naive[channel-c-naive-in]: inbound connection from 198.51.100.2:50023
+0300 ${TODAY} 12:03:00 INFO [303 0ms] inbound/naive[channel-c-naive-in]: inbound connection to vtb.ru:443
+0300 ${TODAY} 12:03:00 INFO [303 10ms] outbound/vless[reality-out]: outbound connection to vtb.ru:443
EOF
"$MONITOR_DIR/run-probes"
tail -1 "$RAW_FILE" | grep -F '"probe":"channel_c_routing_leaks"' | grep -F '"status":"WARN"' | grep -F 'direct_via_vps=1' | grep -F 'sample_direct_via_vps=vtb.ru' >/dev/null

unset HEALTH_MONITOR_DNSMASQ_FILE HEALTH_MONITOR_DNSMASQ_AUTO_FILE HEALTH_MONITOR_SPLIT_SINCE_TS
export HEALTH_MONITOR_PROBE_FILTER=performance_rtt
rm -rf "$HEALTH_MONITOR_LOG_DIR/state/baselines"
cat > "$SINGBOX_LOG_PATH" <<'EOF'
INFO [abc 100ms] outbound/vless[reality-out]: test
EOF
"$MONITOR_DIR/run-probes"
tail -1 "$RAW_FILE" | grep -F '"probe":"performance_rtt"' | grep -F '"status":"OK"' | grep -F 'baseline=learning' >/dev/null

rm -rf "$HEALTH_MONITOR_LOG_DIR/state/baselines"
(
  . "$MONITOR_DIR/lib.sh"
  now="$(date +%s)"
  i=0
  while [ "$i" -lt 24 ]; do
    hm_baseline_observe performance_rtt 100 $((now - 1000 + i))
    i=$((i + 1))
  done
)
cat > "$SINGBOX_LOG_PATH" <<'EOF'
INFO [abc 500ms] outbound/vless[reality-out]: test
EOF
"$MONITOR_DIR/run-probes"
tail -1 "$RAW_FILE" | grep -F '"probe":"performance_rtt"' | grep -F '"status":"WARN"' | grep -F 'baseline_p95_ms=100' >/dev/null

rm -rf "$HEALTH_MONITOR_LOG_DIR/state/baselines"
cat > "$SINGBOX_LOG_PATH" <<'EOF'
INFO [abc 3101ms] outbound/vless[reality-out]: test
EOF
"$MONITOR_DIR/run-probes"
tail -1 "$RAW_FILE" | grep -F '"probe":"performance_rtt"' | grep -F '"status":"CRIT"' | grep -F 'hard_crit_ms=3000' >/dev/null

STATUS_STATE="$TMPDIR/status-state.env"
STATUS_TRAFFIC="$TMPDIR/status-traffic.txt"
STATUS_HEALTH="$TMPDIR/status.json"
cat > "$STATUS_STATE" <<'EOF'
VPN_DOMAINS_EXISTS=0
VPN_STATIC_NETS_EXISTS=1
STEALTH_DOMAINS_EXISTS=1
STEALTH_DOMAINS_CURRENT=42
STEALTH_DOMAINS_MAX=65536
WGS1_ENABLE=0
WGC1_ENABLE=0
WGC1_NVRAM_PRESERVED=1
CHAIN_RC_VPN_ROUTE=0
RULE_MARK_0X1000=0
CHANNEL_B_REDIRECT_LISTENER=1
HOME_REALITY_LISTENER=1
HOME_REALITY_IPV4_ONLY=1
HOME_REALITY_INPUT_ACCEPT=1
HOME_REALITY_CONNLIMIT_DROP=1
HOME_REALITY_MSS_CLAMP=1
ROUTER_TCP_PERF_TUNING=1
HOME_REALITY_DNS_GUARD_RULE=1
HOME_REALITY_DOT_RELAY_RULE=1
MANAGED_VPS_DNS_INCLUDE=1
VPS_DNS_FORWARD_LISTENER=1
VPS_DNS_FORWARD_RULE=1
LAN_DNS_CAPTURE_UDP=1
LAN_DNS_CAPTURE_TCP=1
HOME_REALITY_SPLIT_RULE=1
HOME_REALITY_DIRECT_RULE=1
HOME_REALITY_ALL_RELAY_RULE=0
CHANNEL_B_DNSCRYPT_SOCKS_LISTENER=1
CHANNEL_B_DNSCRYPT_PROXY=1
CHANNEL_B_SINGBOX_KEEPALIVE=1
CHANNEL_B_REDIRECT_STEALTH=1
CHANNEL_B_REDIRECT_STATIC=1
CHANNEL_B_DROP_QUIC_STEALTH=1
CHANNEL_B_DROP_QUIC_STATIC=1
CHANNEL_B_REJECT_QUIC_STEALTH=0
CHANNEL_B_REJECT_QUIC_STATIC=0
RULE_MARK_0X2000=0
ROUTE_TABLE_200_SINGBOX=0
HOOK_STEALTH_PREROUTING_BR0=0
HOOK_STEALTH_OUTPUT=0
HOOK_PREROUTING_BR0=0
HOOK_PREROUTING_WGS1=0
HOOK_OUTPUT=0
HOOK_STEALTH_PREROUTING_WGS1=0
DNS_REDIRECT_UDP=0
DNS_REDIRECT_TCP=0
WGS1_IFACE_EXISTS=0
CRON_SINGBOX_WATCHDOG=1
CRON_MOBILE_REALITY_COUNTERS=1
IPV6_SERVICE=disabled
IPV6_DISABLE_ALL=1
IPV6_DISABLE_DEFAULT=1
IPV6_DISABLE_BR0=1
IPV6_DISABLE_WAN0=1
IPV6_DISABLE_WGC1=missing
IPV6_DISABLE_WGS1=missing
IPV6_ADDR_BR0=0
IPV6_ADDR_WAN0=0
IPV6_ADDR_WGC1=0
IPV6_ADDR_WGS1=0
IPV6_ROUTE_MAIN=0
IPV6_ROUTE_WGC1=0
EOF
cat > "$STATUS_TRAFFIC" <<'EOF'
Channel B ingress:       12.3 MiB observed on Channel B ingress enabled on home:45678 (99 accepted packets; router INPUT counter)
Channel B relay split:   VPS 7/10 conn + direct 3/10 + unresolved 0/10  (sing-box channel-b-relay-socks log)
Home Reality profile split: A 1.0 MiB + B 12.3 MiB + C1 0 B  (estimated, Home Reality profile-derived)
EOF
cat > "$STATUS_HEALTH" <<'EOF'
{"overall":"OK","checks":{"channel_a_reality":{"status":"OK","message":"ok"}}}
EOF
STATUS_OUT="$TMPDIR/status.out"
GHOSTROUTE_STATUS_STATE_FILE="$STATUS_STATE" \
  GHOSTROUTE_STATUS_TRAFFIC_FILE="$STATUS_TRAFFIC" \
  GHOSTROUTE_STATUS_HEALTH_STATUS_FILE="$STATUS_HEALTH" \
  GHOSTROUTE_STATUS_MIRROR_COUNT=42 \
  "${PROJECT_ROOT}/modules/ghostroute-health-monitor/bin/status" > "$STATUS_OUT"
assert_contains "$STATUS_OUT" "Overall: OK (drift=0)"
assert_contains "$STATUS_OUT" "Rule-set mirror: 42 /32"
assert_contains "$STATUS_OUT" "home:<channel-b-port>"
assert_contains "$STATUS_OUT" "Home Reality split (Channel A):"
assert_contains "$STATUS_OUT" "Channel C: C1-SR / Shadowrocket :4443 works now"

LEAK_RAW="$TMPDIR/leak-ok-skip.jsonl"
cat > "$LEAK_RAW" <<'EOF'
{"ts":"2026-04-28T10:00:00+0300","probe":"channel_a_reality","status":"OK","message":"Active SOCKS exit-IP probe is unavailable, but recent reality-out traffic is visible.","evidence":"active_check=unavailable curl_rc=127 recent_reality_out=4 expected=203.0.113.1"}
{"ts":"2026-04-28T10:00:00+0300","probe":"mobile_routing_leaks","status":"OK","message":"No obvious Home Reality split-routing leak was found in today's client connection IDs.","evidence":"total=2 reality=1 direct=1 unresolved=0 managed_direct=0 direct_via_vps=0"}
{"ts":"2026-04-28T10:00:00+0300","probe":"channel_b_routing_leaks","status":"OK","message":"No obvious Channel B split-routing leak was found in today's relay connection IDs.","evidence":"total=2 reality=1 direct=1 unresolved=0 managed_direct=0 direct_via_vps=0"}
{"ts":"2026-04-28T10:00:00+0300","probe":"channel_c_routing_leaks","status":"OK","message":"No obvious Channel C split-routing leak was found in today's Naive connection IDs.","evidence":"total=0 reality=0 direct=0 unresolved=0 managed_direct=0 direct_via_vps=0"}
{"ts":"2026-04-28T10:00:00+0300","probe":"dns_ipv6_leaks","status":"OK","message":"IPv6 policy and DNS leak sample are clean.","evidence":"plain_dns_sample=skip"}
{"ts":"2026-04-28T10:00:00+0300","probe":"rule_set_sync","status":"OK","message":"dnsmasq STEALTH catalog and sing-box domain_suffix rule-set are in sync.","evidence":"domains=42"}
EOF
LEAK_OUT="$TMPDIR/leak-ok-skip.out"
GHOSTROUTE_LEAK_RAW_FILE="$LEAK_RAW" \
  GHOSTROUTE_LEAK_SKIP_REMOTE=1 \
  GHOSTROUTE_LEAK_IPSET_COUNT=42 \
  GHOSTROUTE_LEAK_MIRROR_COUNT=42 \
  "${PROJECT_ROOT}/modules/ghostroute-health-monitor/bin/leak-check" > "$LEAK_OUT"
assert_contains "$LEAK_OUT" "Overall: SKIP"
assert_contains "$LEAK_OUT" "Reality exit: SKIP"
assert_contains "$LEAK_OUT" "Home Reality split (Channel A): OK"
assert_contains "$LEAK_OUT" "Channel B split: OK"
assert_contains "$LEAK_OUT" "Channel C split: OK"
assert_contains "$LEAK_OUT" "Channel C note: INFO"
assert_contains "$LEAK_OUT" "Static IP mirror: OK"

LEAK_CRIT_RAW="$TMPDIR/leak-crit.jsonl"
cat > "$LEAK_CRIT_RAW" <<'EOF'
{"ts":"2026-04-28T10:00:00+0300","probe":"channel_a_reality","status":"OK","message":"Reality SOCKS path is reachable.","evidence":"exit_ip=203.0.113.1 expected=203.0.113.1"}
{"ts":"2026-04-28T10:00:00+0300","probe":"mobile_routing_leaks","status":"OK","message":"No obvious Home Reality split-routing leak was found in today's client connection IDs.","evidence":"total=2 reality=1 direct=1 unresolved=0 managed_direct=0 direct_via_vps=0"}
{"ts":"2026-04-28T10:00:00+0300","probe":"channel_b_routing_leaks","status":"OK","message":"No obvious Channel B split-routing leak was found in today's relay connection IDs.","evidence":"total=2 reality=1 direct=1 unresolved=0 managed_direct=0 direct_via_vps=0"}
{"ts":"2026-04-28T10:00:00+0300","probe":"channel_c_routing_leaks","status":"OK","message":"No obvious Channel C split-routing leak was found in today's Naive connection IDs.","evidence":"total=0 reality=0 direct=0 unresolved=0 managed_direct=0 direct_via_vps=0"}
{"ts":"2026-04-28T10:00:00+0300","probe":"dns_ipv6_leaks","status":"CRIT","message":"Potential DNS or IPv6 leak signal was detected.","evidence":"plain_dns_packets=2"}
{"ts":"2026-04-28T10:00:00+0300","probe":"rule_set_sync","status":"OK","message":"dnsmasq STEALTH catalog and sing-box domain_suffix rule-set are in sync.","evidence":"domains=42"}
EOF
LEAK_CRIT_OUT="$TMPDIR/leak-crit.out"
GHOSTROUTE_LEAK_RAW_FILE="$LEAK_CRIT_RAW" \
  GHOSTROUTE_LEAK_SKIP_REMOTE=1 \
  GHOSTROUTE_LEAK_IPSET_COUNT=42 \
  GHOSTROUTE_LEAK_MIRROR_COUNT=42 \
  "${PROJECT_ROOT}/modules/ghostroute-health-monitor/bin/leak-check" > "$LEAK_CRIT_OUT"
assert_contains "$LEAK_CRIT_OUT" "Overall: CRIT"
assert_contains "$LEAK_CRIT_OUT" "DNS/IPv6 policy: CRIT"

echo "health-monitor fixture tests passed"
