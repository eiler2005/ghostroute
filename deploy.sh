#!/bin/bash

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "${PROJECT_ROOT}/modules/shared/lib/router-health-common.sh"

# Загружаем персональные переменные из локального secrets-файла.
# Рекомендуемый путь: secrets/router.env
# Для обратной совместимости поддерживается и .env.
[ -f "${PROJECT_ROOT}/secrets/router.env" ] && set -a && . "${PROJECT_ROOT}/secrets/router.env" && set +a
[ -f "${PROJECT_ROOT}/.env" ] && set -a && . "${PROJECT_ROOT}/.env" && set +a

ROUTER_USER="${ROUTER_USER:-admin}"
ROUTER_PORT="${ROUTER_PORT:-22}"
CONNECT_TIMEOUT="${CONNECT_TIMEOUT:-5}"
ROUTER="${ROUTER:-}"
SSH_IDENTITY_FILE="${SSH_IDENTITY_FILE:-${HOME}/.ssh/id_rsa}"
ENABLE_DNSMASQ_LOGGING="${ENABLE_DNSMASQ_LOGGING:-1}"
GHOSTROUTE_SKIP_DEPLOY_GATE="${GHOSTROUTE_SKIP_DEPLOY_GATE:-0}"
REMOTE_STAGE="/tmp/router_configuration.$$"
SCP_OPTS=()

build_scp_opts() {
  local option
  SCP_OPTS=(-O)
  for option in "${SSH_OPTS[@]}"; do
    case "$option" in -p) SCP_OPTS+=(-P) ;; *) SCP_OPTS+=("$option") ;; esac
  done
}

detect_router_ip() {
  local route_gateway=""
  local route_iface=""

  if [ -n "$ROUTER" ]; then
    printf '%s\n' "$ROUTER"
    return 0
  fi

  if command -v route >/dev/null 2>&1; then
    route_gateway="$(route -n get default 2>/dev/null | awk '/gateway:/ { print $2; exit }')"
    route_iface="$(route -n get default 2>/dev/null | awk '/interface:/ { print $2; exit }')"
    if [ -n "$route_gateway" ] && [ -n "$route_iface" ] && [[ ! "$route_iface" =~ ^utun ]]; then
      printf '%s\n' "$route_gateway"
      return 0
    fi
  fi

  if command -v netstat >/dev/null 2>&1; then
    netstat -rn 2>/dev/null | awk '
      $1 == "default" &&
      $2 ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ &&
      $4 !~ /^(utun|wg|tailscale|tun|tap)/ {
        print $2
        exit
      }
    '
    return 0
  fi

  if command -v ip >/dev/null 2>&1; then
    ip route show default 2>/dev/null | awk '
      $1 == "default" &&
      $3 ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ &&
      $5 !~ /^(wg|tailscale|tun|tap)/ {
        print $3
        exit
      }
    '
    return 0
  fi

  return 1
}

require_local_file() {
  local file_path="$1"
  [ -f "$file_path" ] || {
    echo "Missing required file: $file_path" >&2
    exit 1
  }
}

router_has_port() {
  local port="$1"
  nc -z -w "$CONNECT_TIMEOUT" "$ROUTER" "$port" >/dev/null 2>&1
}

ssh_cmd() {
  ssh "${SSH_OPTS[@]}" "${ROUTER_USER}@${ROUTER}" "$@"
}

upload_file() {
  local source_path="$1"
  local target_path="$2"
  scp "${SCP_OPTS[@]}" "$source_path" "${ROUTER_USER}@${ROUTER}:${target_path}"
}

run_deploy_gate() {
  local phase="$1"
  if [ "$GHOSTROUTE_SKIP_DEPLOY_GATE" = "1" ]; then
    echo "WARNING: skipping GhostRoute deploy gate for ${phase}. Use only for emergency recovery." >&2
    return 0
  fi

  echo "Running GhostRoute deploy gate (${phase}); expected duration about 40-90 seconds..."
  local failed=0
  "${PROJECT_ROOT}/modules/ghostroute-health-monitor/bin/live-check" --active-probe --deploy-gate || {
    echo "Main deploy gate failed (${phase})." >&2
    failed=1
  }
  bash "${PROJECT_ROOT}/modules/ghostroute-health-monitor/bin/channel-anyt-check" || {
    echo "Channel anyT gate failed (${phase})." >&2
    failed=1
  }
  return "$failed"
}

router_health_load_env || exit 1
build_scp_opts

require_local_file "${PROJECT_ROOT}/configs/dnsmasq-stealth.conf.add"
require_local_file "${PROJECT_ROOT}/configs/static-networks.txt"
require_local_file "${PROJECT_ROOT}/configs/no-vpn-ip-ports.txt"
require_local_file "${PROJECT_ROOT}/modules/routing-core/router/firewall-start"
require_local_file "${PROJECT_ROOT}/modules/routing-core/router/nat-start"
require_local_file "${PROJECT_ROOT}/modules/routing-core/router/cron-save-ipset"
require_local_file "${PROJECT_ROOT}/modules/routing-core/router/rotate-singbox-log"
require_local_file "${PROJECT_ROOT}/modules/recovery-verification/router/emergency-enable-wgc1.sh"
require_local_file "${PROJECT_ROOT}/modules/routing-core/router/update-singbox-rule-sets.sh"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/cron-traffic-snapshot"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/cron-traffic-daily-close"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/traffic-evidence-lib"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/cron-traffic-evidence"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-traffic-accounting-refresh"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-device-counters-snapshot"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-flow-events.py"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-quic-initial.py"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-flow-hosts.py"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-dns-answers.py"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-flow-facts-snapshot"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/dns-query-snapshot"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/sing-box-route-evidence-snapshot"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-flow-facts-rollback"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/traffic-rollup-lib"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/traffic-rollup-snapshot"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/traffic-rollup-export"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/mobile-reality-accounting-refresh"
require_local_file "${PROJECT_ROOT}/modules/traffic-observatory/router/mobile-reality-counters-snapshot"
require_local_file "${PROJECT_ROOT}/modules/ghostroute-health-monitor/router/lib.sh"
require_local_file "${PROJECT_ROOT}/modules/ghostroute-health-monitor/router/run-probes"
require_local_file "${PROJECT_ROOT}/modules/ghostroute-health-monitor/router/aggregate"
require_local_file "${PROJECT_ROOT}/modules/ghostroute-health-monitor/router/daily-digest"
require_local_file "${PROJECT_ROOT}/modules/ghostroute-health-monitor/router/run-once"
require_local_file "${PROJECT_ROOT}/modules/routing-core/router/services-start"
require_local_file "${PROJECT_ROOT}/modules/dns-catalog-intelligence/router/domain-auto-add.sh"
require_local_file "${PROJECT_ROOT}/modules/dns-catalog-intelligence/router/update-blocked-list.sh"
require_local_file "${PROJECT_ROOT}/modules/recovery-verification/router/restore-last-good-runtime.sh"
if [ "${ENABLE_DNSMASQ_LOGGING}" = "1" ]; then
  require_local_file "${PROJECT_ROOT}/configs/dnsmasq-logging.conf.add"
fi

echo "Router: ${ROUTER}"
echo "SSH target: ${ROUTER_USER}@${ROUTER}:${ROUTER_PORT}"

# Refuse active or interrupted emergency ownership before probing or staging.
router_deploy_preflight() {
  ssh_cmd 'if [ -x /opt/bin/python3 ]; then /opt/bin/python3 -I -B - preflight; else test ! -e /opt/etc/ghostroute-egress-emergency && test ! -e /tmp/ghostroute-egress-emergency.lock; fi' \
    < "${PROJECT_ROOT}/ansible/scripts/router-config-release.py"
}

router_deploy_preflight
run_deploy_gate "pre-deploy"

ssh_cmd "mkdir -p '${REMOTE_STAGE}/configs' '${REMOTE_STAGE}/scripts/health-monitor' '${REMOTE_STAGE}/secrets' /jffs/configs /jffs/scripts"
ssh_cmd "rm -f '${REMOTE_STAGE}/secrets/static-networks.local.txt'"

upload_file "${PROJECT_ROOT}/configs/dnsmasq-stealth.conf.add" "${REMOTE_STAGE}/configs/dnsmasq-stealth.conf.add"
if [ -f "${PROJECT_ROOT}/configs/private/dnsmasq-stealth.local.conf.add" ]; then
  upload_file "${PROJECT_ROOT}/configs/private/dnsmasq-stealth.local.conf.add" "${REMOTE_STAGE}/secrets/dnsmasq-stealth.local.conf.add"
fi
upload_file "${PROJECT_ROOT}/configs/static-networks.txt" "${REMOTE_STAGE}/configs/static-networks.txt"
if [ -f "${PROJECT_ROOT}/secrets/static-networks.local.txt" ]; then
  upload_file "${PROJECT_ROOT}/secrets/static-networks.local.txt" "${REMOTE_STAGE}/secrets/static-networks.local.txt"
fi
upload_file "${PROJECT_ROOT}/configs/no-vpn-ip-ports.txt" "${REMOTE_STAGE}/configs/no-vpn-ip-ports.txt"
if [ -f "${PROJECT_ROOT}/secrets/no-vpn-ip-ports.local.txt" ]; then
  upload_file "${PROJECT_ROOT}/secrets/no-vpn-ip-ports.local.txt" "${REMOTE_STAGE}/secrets/no-vpn-ip-ports.local.txt"
fi
upload_file "${PROJECT_ROOT}/modules/routing-core/router/firewall-start" "${REMOTE_STAGE}/scripts/firewall-start"
upload_file "${PROJECT_ROOT}/modules/routing-core/router/nat-start" "${REMOTE_STAGE}/scripts/nat-start"
upload_file "${PROJECT_ROOT}/modules/routing-core/router/cron-save-ipset" "${REMOTE_STAGE}/scripts/cron-save-ipset"
upload_file "${PROJECT_ROOT}/modules/routing-core/router/rotate-singbox-log" "${REMOTE_STAGE}/scripts/rotate-singbox-log"
upload_file "${PROJECT_ROOT}/modules/recovery-verification/router/emergency-enable-wgc1.sh" "${REMOTE_STAGE}/scripts/emergency-enable-wgc1.sh"
upload_file "${PROJECT_ROOT}/modules/routing-core/router/update-singbox-rule-sets.sh" "${REMOTE_STAGE}/scripts/update-singbox-rule-sets.sh"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/cron-traffic-snapshot" "${REMOTE_STAGE}/scripts/cron-traffic-snapshot"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/cron-traffic-daily-close" "${REMOTE_STAGE}/scripts/cron-traffic-daily-close"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/traffic-evidence-lib" "${REMOTE_STAGE}/scripts/traffic-evidence-lib"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/cron-traffic-evidence" "${REMOTE_STAGE}/scripts/cron-traffic-evidence"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-traffic-accounting-refresh" "${REMOTE_STAGE}/scripts/lan-traffic-accounting-refresh"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-device-counters-snapshot" "${REMOTE_STAGE}/scripts/lan-device-counters-snapshot"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-flow-events.py" "${REMOTE_STAGE}/scripts/lan-flow-events.py"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-quic-initial.py" "${REMOTE_STAGE}/scripts/lan-quic-initial.py"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-flow-hosts.py" "${REMOTE_STAGE}/scripts/lan-flow-hosts.py"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-dns-answers.py" "${REMOTE_STAGE}/scripts/lan-dns-answers.py"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-flow-facts-snapshot" "${REMOTE_STAGE}/scripts/lan-flow-facts-snapshot"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/dns-query-snapshot" "${REMOTE_STAGE}/scripts/dns-query-snapshot"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/sing-box-route-evidence-snapshot" "${REMOTE_STAGE}/scripts/sing-box-route-evidence-snapshot"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/lan-flow-facts-rollback" "${REMOTE_STAGE}/scripts/lan-flow-facts-rollback"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/traffic-rollup-lib" "${REMOTE_STAGE}/scripts/traffic-rollup-lib"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/traffic-rollup-snapshot" "${REMOTE_STAGE}/scripts/traffic-rollup-snapshot"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/traffic-rollup-export" "${REMOTE_STAGE}/scripts/traffic-rollup-export"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/mobile-reality-accounting-refresh" "${REMOTE_STAGE}/scripts/mobile-reality-accounting-refresh"
upload_file "${PROJECT_ROOT}/modules/traffic-observatory/router/mobile-reality-counters-snapshot" "${REMOTE_STAGE}/scripts/mobile-reality-counters-snapshot"
upload_file "${PROJECT_ROOT}/modules/ghostroute-health-monitor/router/lib.sh" "${REMOTE_STAGE}/scripts/health-monitor/lib.sh"
upload_file "${PROJECT_ROOT}/modules/ghostroute-health-monitor/router/run-probes" "${REMOTE_STAGE}/scripts/health-monitor/run-probes"
upload_file "${PROJECT_ROOT}/modules/ghostroute-health-monitor/router/dns-policy-probe.py" "${REMOTE_STAGE}/scripts/health-monitor/dns-policy-probe.py"
upload_file "${PROJECT_ROOT}/modules/ghostroute-health-monitor/router/aggregate" "${REMOTE_STAGE}/scripts/health-monitor/aggregate"
upload_file "${PROJECT_ROOT}/modules/ghostroute-health-monitor/router/daily-digest" "${REMOTE_STAGE}/scripts/health-monitor/daily-digest"
upload_file "${PROJECT_ROOT}/modules/ghostroute-health-monitor/router/run-once" "${REMOTE_STAGE}/scripts/health-monitor/run-once"
upload_file "${PROJECT_ROOT}/modules/routing-core/router/services-start" "${REMOTE_STAGE}/scripts/services-start"
upload_file "${PROJECT_ROOT}/modules/dns-catalog-intelligence/router/domain-auto-add.sh" "${REMOTE_STAGE}/scripts/domain-auto-add.sh"
upload_file "${PROJECT_ROOT}/modules/dns-catalog-intelligence/router/update-blocked-list.sh" "${REMOTE_STAGE}/scripts/update-blocked-list.sh"
upload_file "${PROJECT_ROOT}/modules/recovery-verification/router/restore-last-good-runtime.sh" "${REMOTE_STAGE}/scripts/restore-last-good-runtime.sh"
upload_file "${PROJECT_ROOT}/configs/domains-no-vpn.txt" "${REMOTE_STAGE}/configs/domains-no-vpn.txt"
upload_file "${PROJECT_ROOT}/configs/auto-domain-boundaries.txt" "${REMOTE_STAGE}/configs/auto-domain-boundaries.txt"
if [ "${ENABLE_DNSMASQ_LOGGING}" = "1" ]; then
  upload_file "${PROJECT_ROOT}/configs/dnsmasq-logging.conf.add" "${REMOTE_STAGE}/configs/dnsmasq-logging.conf.add"
fi

router_deploy_preflight
ssh_cmd "REMOTE_STAGE='${REMOTE_STAGE}' ENABLE_DNSMASQ_LOGGING='${ENABLE_DNSMASQ_LOGGING}' sh -s" <<'REMOTE'
set -eu

timestamp="$(date +%Y%m%d%H%M%S)"

backup_if_present() {
  target="$1"
  if [ -f "$target" ]; then
    cp "$target" "${target}.bak.${timestamp}"
  fi
}

create_last_good_bundle() {
  sh "$REMOTE_STAGE/scripts/restore-last-good-runtime.sh" --capture "$REMOTE_STAGE" "$timestamp"
}

merge_managed_block() {
  source_file="$1"
  target_file="$2"
  marker_name="$3"
  strip_shebang="${4:-0}"

  start_marker="# BEGIN ${marker_name}"
  end_marker="# END ${marker_name}"
  base_tmp="/tmp/router_configuration.base.$$"
  source_tmp="/tmp/router_configuration.source.$$"

  if [ -f "$target_file" ]; then
    awk -v start="$start_marker" -v end="$end_marker" '
      $0 == start { skip = 1; next }
      $0 == end { skip = 0; next }
      !skip { print }
    ' "$target_file" > "$base_tmp"
  else
    : > "$base_tmp"
  fi

  if [ "$strip_shebang" = "1" ]; then
    sed '1{/^#!/d;}' "$source_file" > "$source_tmp"
  else
    cp "$source_file" "$source_tmp"
  fi

  {
    cat "$base_tmp"
    if [ -s "$base_tmp" ]; then
      printf '\n'
    fi
    printf '%s\n' "$start_marker"
    cat "$source_tmp"
    printf '\n%s\n' "$end_marker"
  } > "${target_file}.new"

  mv "${target_file}.new" "$target_file"
  rm -f "$base_tmp" "$source_tmp"
}

remove_managed_block() {
  target_file="$1"
  marker_name="$2"

  [ -f "$target_file" ] || return 0

  start_marker="# BEGIN ${marker_name}"
  end_marker="# END ${marker_name}"
  base_tmp="/tmp/router_configuration.remove.$$"

  awk -v start="$start_marker" -v end="$end_marker" '
    $0 == start { skip = 1; next }
    $0 == end { skip = 0; next }
    !skip { print }
  ' "$target_file" > "$base_tmp"

  mv "$base_tmp" "$target_file"
}

install_script() {
  source_file="$1"
  target_file="$2"
  marker_name="$3"

  if [ -f "$target_file" ]; then
    backup_if_present "$target_file"
    merge_managed_block "$source_file" "$target_file" "$marker_name" 1
  else
    cp "$source_file" "$target_file"
  fi

  chmod a+rx "$target_file"
}

install_fully_managed_script() {
  source_file="$1"
  target_file="$2"

  backup_if_present "$target_file"
  cp "$source_file" "$target_file"
  chmod a+rx "$target_file"
}

managed_dns_init=$(
  if [ -r /jffs/scripts/ghostroute-runtime.env ]; then
    . /jffs/scripts/ghostroute-runtime.env
  fi
  printf '%s\n' "${GHOSTROUTE_DNSCRYPT_INIT:-/opt/etc/init.d/S09dnscrypt-proxy2}"
)
managed_dns_ready=0
if [ -x "$managed_dns_init" ]; then
  managed_dns_ready=1
elif grep -Eq '^[[:space:]]*conf-file[[:space:]]*=[[:space:]]*/jffs/configs/dnsmasq-autodiscovered\.conf\.add[[:space:]]*(#.*)?$' /jffs/configs/dnsmasq.conf.add 2>/dev/null; then
  echo "Managed DNS is required before replacing the active raw autodiscovered include. Use the Channel A Ansible deployment." >&2
  exit 1
fi

create_last_good_bundle

backup_if_present /jffs/configs/dnsmasq.conf.add
remove_managed_block /jffs/configs/dnsmasq.conf.add "router_configuration dnsmasq.conf.add"
remove_managed_block /jffs/configs/dnsmasq.conf.add "router_configuration dnsmasq-vpn-upstream.conf.add"
remove_managed_block /jffs/configs/dnsmasq.conf.add "router_configuration dnsmasq-stealth.conf.add"

backup_if_present /jffs/configs/dnsmasq-stealth.conf.add
tr -d '\015' < "$REMOTE_STAGE/configs/dnsmasq-stealth.conf.add" > /jffs/configs/dnsmasq-stealth.conf.add
if [ -f "$REMOTE_STAGE/secrets/dnsmasq-stealth.local.conf.add" ]; then
  {
    printf '\n# BEGIN local private dnsmasq stealth catalog\n'
    tr -d '\015' < "$REMOTE_STAGE/secrets/dnsmasq-stealth.local.conf.add"
    printf '\n# END local private dnsmasq stealth catalog\n'
  } >> /jffs/configs/dnsmasq-stealth.conf.add
fi
grep -q '^conf-file=/jffs/configs/dnsmasq-stealth.conf.add$' /jffs/configs/dnsmasq.conf.add || \
  echo 'conf-file=/jffs/configs/dnsmasq-stealth.conf.add' >> /jffs/configs/dnsmasq.conf.add

rm -f /jffs/configs/dnsmasq-vpn-upstream.conf.add

backup_if_present /jffs/configs/router_configuration.static_nets
cp "$REMOTE_STAGE/configs/static-networks.txt" /jffs/configs/router_configuration.static_nets
if [ -f "$REMOTE_STAGE/secrets/static-networks.local.txt" ]; then
  cat "$REMOTE_STAGE/secrets/static-networks.local.txt" >> /jffs/configs/router_configuration.static_nets
fi

backup_if_present /jffs/configs/router_configuration.no_vpn_ip_ports
cp "$REMOTE_STAGE/configs/no-vpn-ip-ports.txt" /jffs/configs/router_configuration.no_vpn_ip_ports
if [ -f "$REMOTE_STAGE/secrets/no-vpn-ip-ports.local.txt" ]; then
  cat "$REMOTE_STAGE/secrets/no-vpn-ip-ports.local.txt" >> /jffs/configs/router_configuration.no_vpn_ip_ports
fi

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/firewall-start" \
  /jffs/scripts/firewall-start

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/nat-start" \
  /jffs/scripts/nat-start

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/cron-save-ipset" \
  /jffs/scripts/cron-save-ipset

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/rotate-singbox-log" \
  /jffs/scripts/rotate-singbox-log

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/emergency-enable-wgc1.sh" \
  /jffs/scripts/emergency-enable-wgc1.sh

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/update-singbox-rule-sets.sh" \
  /jffs/scripts/update-singbox-rule-sets.sh

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/cron-traffic-snapshot" \
  /jffs/scripts/cron-traffic-snapshot

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/cron-traffic-daily-close" \
  /jffs/scripts/cron-traffic-daily-close

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/traffic-evidence-lib" \
  /jffs/scripts/traffic-evidence-lib

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/lan-traffic-accounting-refresh" \
  /jffs/scripts/lan-traffic-accounting-refresh

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/lan-device-counters-snapshot" \
  /jffs/scripts/lan-device-counters-snapshot

# Older schedulers start any installed reader. Install the opt-in gate first.
install_fully_managed_script \
  "$REMOTE_STAGE/scripts/cron-traffic-evidence" \
  /jffs/scripts/cron-traffic-evidence

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/lan-flow-events.py" \
  /jffs/scripts/lan-flow-events.py
install_fully_managed_script \
  "$REMOTE_STAGE/scripts/lan-quic-initial.py" \
  /jffs/scripts/lan-quic-initial.py
install_fully_managed_script \
  "$REMOTE_STAGE/scripts/lan-flow-hosts.py" \
  /jffs/scripts/lan-flow-hosts.py
install_fully_managed_script \
  "$REMOTE_STAGE/scripts/lan-dns-answers.py" \
  /jffs/scripts/lan-dns-answers.py

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/lan-flow-facts-snapshot" \
  /jffs/scripts/lan-flow-facts-snapshot

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/dns-query-snapshot" \
  /jffs/scripts/dns-query-snapshot

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/sing-box-route-evidence-snapshot" \
  /jffs/scripts/sing-box-route-evidence-snapshot

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/lan-flow-facts-rollback" \
  /jffs/scripts/lan-flow-facts-rollback

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/traffic-rollup-lib" \
  /jffs/scripts/traffic-rollup-lib

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/traffic-rollup-snapshot" \
  /jffs/scripts/traffic-rollup-snapshot

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/traffic-rollup-export" \
  /jffs/scripts/traffic-rollup-export

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/mobile-reality-accounting-refresh" \
  /jffs/scripts/mobile-reality-accounting-refresh

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/mobile-reality-counters-snapshot" \
  /jffs/scripts/mobile-reality-counters-snapshot

mkdir -p /jffs/scripts/health-monitor
for health_monitor_script in lib.sh run-probes dns-policy-probe.py aggregate daily-digest run-once; do
  install_fully_managed_script \
    "$REMOTE_STAGE/scripts/health-monitor/$health_monitor_script" \
    "/jffs/scripts/health-monitor/$health_monitor_script"
done
if [ -r /jffs/scripts/ghostroute-runtime.env ]; then
  # Keep deploy.sh self-sufficient for the health monitor: Ansible renders the
  # same env, but base router deploy should not leave probes in UNKNOWN.
  . /jffs/scripts/ghostroute-runtime.env
  {
    printf 'HEALTH_MONITOR_REDIRECT_PORT=%s\n' "${GHOSTROUTE_REDIRECT_PORT:-}"
    printf 'HEALTH_MONITOR_SOCKS_PORT=%s\n' "${GHOSTROUTE_DNSCRYPT_SOCKS_PORT:-}"
    printf 'HEALTH_MONITOR_HOME_REALITY_PORT=%s\n' "${GHOSTROUTE_HOME_REALITY_PORT:-}"
  } > /jffs/scripts/health-monitor/env
  chmod 0600 /jffs/scripts/health-monitor/env
fi

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/services-start" \
  /jffs/scripts/services-start

install_fully_managed_script \
  "$REMOTE_STAGE/scripts/restore-last-good-runtime.sh" \
  /jffs/scripts/restore-last-good-runtime.sh

mkdir -p /jffs/addons/x3mRouting
cp "$REMOTE_STAGE/scripts/domain-auto-add.sh" /jffs/addons/x3mRouting/domain-auto-add.sh
chmod +x /jffs/addons/x3mRouting/domain-auto-add.sh
cp "$REMOTE_STAGE/scripts/update-blocked-list.sh" /jffs/addons/x3mRouting/update-blocked-list.sh
chmod +x /jffs/addons/x3mRouting/update-blocked-list.sh
cp "$REMOTE_STAGE/configs/domains-no-vpn.txt" /jffs/configs/domains-no-vpn.txt
backup_if_present /jffs/configs/auto-domain-boundaries.txt
cp "$REMOTE_STAGE/configs/auto-domain-boundaries.txt" /jffs/configs/auto-domain-boundaries.txt
DOMAIN_AUTO_ADD_DEFER_REFRESH=1 /jffs/addons/x3mRouting/domain-auto-add.sh --cleanup-only

if [ "${ENABLE_DNSMASQ_LOGGING:-1}" = "1" ]; then
  mkdir -p /opt/var/log
  merge_managed_block \
    "$REMOTE_STAGE/configs/dnsmasq-logging.conf.add" \
    /jffs/configs/dnsmasq.conf.add \
    "router_configuration dnsmasq-logging"
fi

sh /jffs/scripts/nat-start
sh /jffs/scripts/firewall-start
/jffs/scripts/update-singbox-rule-sets.sh --no-restart
CONF=/jffs/configs/dnsmasq.conf.add
awk -v ready="$managed_dns_ready" -v managed="conf-file=/jffs/configs/dnsmasq-vps-managed.conf.add" '
  /^[[:space:]]*conf-file[[:space:]]*=/ {
    line = $0
    sub(/^[[:space:]]*conf-file[[:space:]]*=[[:space:]]*/, "", line)
    sub(/[[:space:]]*(#.*)?$/, "", line)
    if (line == "/jffs/configs/dnsmasq-autodiscovered.conf.add") next
    if ("conf-file=" line == managed) {
      if (!seen++) print managed
      next
    }
  }
  { print }
  END { if (ready && !seen) print managed }
' "$CONF" > "${CONF}.tmp" && mv "${CONF}.tmp" "$CONF" || exit 1
sh /jffs/scripts/services-start
service restart_dnsmasq

rm -rf "$REMOTE_STAGE"
REMOTE

run_deploy_gate "post-deploy" || {
  echo "Post-deploy gate failed. To restore the latest router last-good bundle, run:" >&2
  echo "  ssh -p ${ROUTER_PORT} ${ROUTER_USER}@${ROUTER} '/jffs/scripts/restore-last-good-runtime.sh'" >&2
  exit 1
}

echo "Deployment complete. Run ./verify.sh to validate the router state."
