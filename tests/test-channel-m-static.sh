#!/bin/bash

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

assert_contains() {
  local path="$1"
  local pattern="$2"
  if ! rg -n "$pattern" "${PROJECT_ROOT}/${path}" >/dev/null; then
    echo "Expected ${path} to contain pattern: ${pattern}" >&2
    exit 1
  fi
}

assert_not_contains_fixed() {
  local path="$1"
  local needle="$2"
  if rg -n -F -- "$needle" "${PROJECT_ROOT}/${path}" >/dev/null; then
    echo "Expected ${path} not to contain text: ${needle}" >&2
    rg -n -F -- "$needle" "${PROJECT_ROOT}/${path}" >&2
    exit 1
  fi
}

assert_compact_contains() {
  local path="$1"
  local needle="$2"
  local compact
  compact="$(tr -d '[:space:]' < "${PROJECT_ROOT}/${path}")"
  if ! grep -F -- "$needle" >/dev/null <<<"$compact"; then
    echo "Expected ${path} compact form to contain text: ${needle}" >&2
    exit 1
  fi
}

SINGBOX_TEMPLATE="ansible/roles/singbox_client/templates/config.json.j2"
FIREWALL_TEMPLATE="ansible/roles/stealth_routing/templates/stealth-route-init.sh.j2"
VERIFY="ansible/playbooks/99-verify.yml"

assert_contains "ansible/group_vars/routers.yml" 'channel_m_maxtg_enabled'
assert_contains "ansible/group_vars/routers.yml" 'channel_m_maxtg_allowed_source_cidrs'
assert_contains "ansible/group_vars/routers.yml" 'channel_m_maxtg_tls_cert_path'
assert_contains "ansible/group_vars/routers.yml" 'channel_m_maxtg_clients'
assert_contains "ansible/group_vars/routers.yml" 'channel_m_maxtg_reverse_enabled'
assert_contains "ansible/group_vars/routers.yml" 'channel_m_maxtg_reverse_listen_port'

assert_contains "$SINGBOX_TEMPLATE" '"tag": "channel-m-maxtg-max-egress"'
assert_contains "$SINGBOX_TEMPLATE" '"tag": "channel-m-maxtg-reverse-egress"'
assert_contains "$SINGBOX_TEMPLATE" '"type": "http"'
assert_contains "$SINGBOX_TEMPLATE" 'channel_m_maxtg_tls_cert_path'
assert_compact_contains "$SINGBOX_TEMPLATE" '"inbound":"channel-m-maxtg-max-egress","outbound":"direct-out"'
assert_compact_contains "$SINGBOX_TEMPLATE" '"inbound":"channel-m-maxtg-reverse-egress","outbound":"direct-out"'
assert_not_contains_fixed "$SINGBOX_TEMPLATE" '"inbound": "channel-m-maxtg-max-egress", "rule_set"'
assert_not_contains_fixed "$SINGBOX_TEMPLATE" '"inbound": "channel-m-maxtg-max-egress", "outbound": "reality-out"'
assert_not_contains_fixed "$SINGBOX_TEMPLATE" '"inbound": "channel-m-maxtg-reverse-egress", "rule_set"'
assert_not_contains_fixed "$SINGBOX_TEMPLATE" '"inbound": "channel-m-maxtg-reverse-egress", "outbound": "reality-out"'

assert_contains "$FIREWALL_TEMPLATE" 'CHANNEL_M_MAXTG_ENABLED'
assert_contains "$FIREWALL_TEMPLATE" 'channel_m_maxtg_allowed_source_cidrs'
assert_contains "$FIREWALL_TEMPLATE" 'channel-m-maxtg-allow'
assert_contains "$FIREWALL_TEMPLATE" 'channel-m-maxtg-deny'
assert_contains "$FIREWALL_TEMPLATE" 'CHANNEL_M_MAXTG_PUBLIC_PORT'
assert_contains "$FIREWALL_TEMPLATE" 'CHANNEL_M_MAXTG_PORT'
assert_contains "$FIREWALL_TEMPLATE" 'REDIRECT --to-ports'

assert_contains "$VERIFY" 'Channel M maxtg MAX egress listener is running when enabled'
assert_contains "$VERIFY" 'Channel M maxtg public port redirects to dedicated ingress port'
assert_contains "$VERIFY" 'Channel M maxtg ingress is source allowlisted by INPUT firewall'
assert_contains "$VERIFY" 'sing-box has Channel M HTTP inbound with direct-only routing'
assert_contains "$VERIFY" 'Channel M reverse listener is bound on the VPS docker bridge'
assert_contains "$VERIFY" 'Channel M reverse listener forwards to router HTTP proxy'
assert_contains "$VERIFY" 'Channel M reverse listener watchdog persistence is active'
assert_contains "$VERIFY" 'Channel M reverse tunnel cron watchdog is installed when enabled'
assert_contains "$VERIFY" 'Channel M reverse supervisor cron recovery is installed when enabled'
assert_contains "$VERIFY" 'Channel M supervisor on-demand control is available when enabled'
assert_contains "$VERIFY" 'sing-box has Channel M reverse HTTP inbound with direct-only routing'

assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'channel-m-reverse-firewall.service'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'channel-m-reverse-firewall.timer'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'channel-m-reverse-listener-watchdog.sh'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'channel-m-reverse-listener-watchdog.timer'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'remote_proxy_ok'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'vault_channel_m_reverse_strict_kex'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'KexAlgorithms=mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'StrictHostKeyChecking=yes'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'vault_channel_m_reverse_composite'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'm_reverse_ssh -N -T -f'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'channel_m_reverse_drop\.composite\.conf'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" '[$]i=="-R"'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'ps ww'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'GatewayPorts clientspecified'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'channel-m-reverse-tunnel.lock'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'local_ingress_ok'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'listener_pids'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'kill_tunnel'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'stale Channel M reverse tunnel detected'
assert_contains "ansible/playbooks/23-channel-m-reverse.yml" 'Register runtime supervisor cron ownership for Channel M'
assert_contains "modules/routing-core/router/ghostroute-runtime-supervisor" 'channel-m-recover'
assert_contains "modules/routing-core/router/ghostroute-runtime-supervisor" 'channel-m-status'
assert_contains "modules/routing-core/router/ghostroute-runtime-supervisor" 'recover_channel_m'
assert_contains "modules/ghostroute-health-monitor/bin/live-check" 'channel_m_on_demand_control'
assert_contains "modules/shared/lib/router-health-common.sh" 'CHANNEL_M_ON_DEMAND_CONTROL'
assert_contains "modules/routing-core/router/services-start" 'GhostRouteRuntimeSupervisor'
assert_not_contains_fixed "ansible/playbooks/23-channel-m-reverse.yml" 'sleep 45'
assert_not_contains_fixed "modules/routing-core/router/services-start" 'SingBoxWatchdog'

assert_contains "configs/runtime-inventory.yml" 'channel_m_maxtg_public'
assert_contains "configs/runtime-inventory.yml" 'channel_m_maxtg_ingress'
assert_contains "configs/runtime-inventory.yml" 'channel_m_maxtg_reverse_ingress'
assert_contains "configs/runtime-inventory.yml" 'channel_m_maxtg_reverse_vps_listener'
assert_contains "ansible/roles/stealth_routing/templates/ghostroute-runtime.env.j2" 'GHOSTROUTE_CHANNEL_M_MAXTG_PORT'
assert_contains "ansible/roles/stealth_routing/templates/ghostroute-runtime.env.j2" 'GHOSTROUTE_CHANNEL_M_MAXTG_REVERSE_PORT'

assert_contains "ansible/playbooks/30-generate-client-profiles.yml" 'channel_m_out_dir'
assert_contains "ansible/playbooks/30-generate-client-profiles.yml" 'MAX_EGRESS_PROXY_URL=http://'
assert_contains "ansible/playbooks/30-generate-client-profiles.yml" 'MAX_EGRESS_PROXY_URL=https://'
assert_contains "ansible/playbooks/30-generate-client-profiles.yml" 'MAX_EGRESS_PROXY_HOST='
assert_contains "ansible/playbooks/30-generate-client-profiles.yml" 'MAX_EGRESS_RECOVERY_SUPERVISOR_COMMAND='
assert_contains "ansible/playbooks/30-generate-client-profiles.yml" 'MAX_EGRESS_RECOVERY_STATUS_COMMAND='
assert_contains "ansible/playbooks/30-generate-client-profiles.yml" 'channel_m_artifacts_only'
assert_contains "modules/client-profile-factory/bin/client-profiles" 'channel-m-list'
assert_contains "modules/client-profile-factory/docs/client-profiles.md" 'Channel M — Regional Service Policy'
assert_contains "docs/channel-m-environment.md" 'independent policy and recovery ownership'
assert_contains "docs/channel-m-environment.md" 'private operator runbook'
# Runtime API checks above retain field-level coverage. Public prose is neutral.
assert_contains "docs/channels.md" 'channel-m-environment.md'
assert_contains ".gitignore" '/ansible/out/channel-m-maxtg/*'

extract_function() {
  tr -d '\r' < "$PROJECT_ROOT/ansible/playbooks/23-channel-m-reverse.yml" | awk -v name="$1" '
    $0 == "          " name "() {" { print; active=1; next }
    active { print; if ($0 == "          }") active=0 }
  ' | sed 's/^          //'
}

eval "$(extract_function m_reverse_ssh)"
eval "$(extract_function tunnel_pids)"
m_ssh() { printf '%s\n' "$*"; }
VPS=example.invalid
STRICT_SSH_DIR=/nonexistent
COMPOSITE_SSH=0
STRICT_KEX=0
[ "$(m_reverse_ssh -N)" = "-N example.invalid" ]
COMPOSITE_SSH=1
if m_reverse_ssh -N; then
  echo "Composite Channel M must not fall back without its strict bootstrap" >&2
  exit 1
fi
SSH_MARKER=channel_m_reverse_drop
ps() {
  [ "$*" = ww ]
  printf '%s\n' \
    '101 ssh -F channel_m_reverse_drop.composite.conf -N -R example.invalid target' \
    '102 ssh -i channel_m_reverse_drop.openssh target exec nc' \
    '103 ssh -R example.invalid unrelated'
}
[ "$(tunnel_pids)" = 101 ]

eval "$(extract_function retry_probe)"
eval "$(extract_function remote_proxy_ok)"
eval "$(extract_function listener_pids)"
eval "$(extract_function check_listener)"
sleep() { [ "$*" = 5 ]; }
probe() {
  probe_calls=$((probe_calls + 1))
  [ "$probe_calls" = "$ready_on" ]
}
probe_calls=0
ready_on=2
retry_probe probe
[ "$probe_calls" = 2 ]
probe_calls=0
ready_on=4
if retry_probe probe; then
  echo "Three failed router probes must be treated as a persistent failure" >&2
  exit 1
fi
[ "$probe_calls" = 3 ]

LISTEN_HOST=192.0.2.10
LISTEN_PORT=1234
m_ssh() { return "$ssh_status"; }
ssh_status=255
probe_status=0
retry_probe remote_proxy_ok || probe_status=$?
[ "$probe_status" = 2 ]
ssh_status=10
probe_status=0
retry_probe remote_proxy_ok || probe_status=$?
[ "$probe_status" = 1 ]

gateway="$LISTEN_HOST"
port="$LISTEN_PORT"
ss() {
  [ "$*" = "-H -ltnp ( sport = :$port )" ]
  printf '%s\n' \
    "LISTEN 0 128 192.0.2.20:$port 0.0.0.0:* users:((\"sshd\",pid=201,fd=8))" \
    "LISTEN 0 128 $gateway:$port 0.0.0.0:* users:((\"sshd\",pid=202,fd=8))"
}
[ "$(listener_pids)" = 202 ]

fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
proxy_responds() { probe; }
log() { :; }
kill() { printf '%s\n' "$1" >> "$fixture/killed"; }
probe_calls=0
ready_on=2
check_listener
[ "$probe_calls" = 2 ]
[ ! -e "$fixture/killed" ]

probe_calls=0
ready_on=4
check_listener
[ "$probe_calls" = 3 ]
[ "$(cat "$fixture/killed")" = 202 ]
rm "$fixture/killed"

listener_pids() {
  if [ -e "$fixture/listener_seen" ]; then
    printf '%s\n' 203
  else
    touch "$fixture/listener_seen"
    printf '%s\n' 202
  fi
}
probe_calls=0
check_listener
[ "$probe_calls" = 3 ]
[ ! -e "$fixture/killed" ]

echo "channel-m static tests passed"
