#!/bin/sh
# Generate sing-box source rule-sets from the same catalogs that populate
# STEALTH_DOMAINS and VPN_STATIC_NETS. Used by mobile Home Reality ingress so
# reality-in follows the same managed-vs-direct split as home LAN traffic.

set -eu

MODE="${1:---no-restart}"
[ "$MODE" = "--no-restart" ] || [ "$MODE" = "--restart-if-changed" ] || {
  echo "Usage: $0 [--no-restart|--restart-if-changed]" >&2
  exit 2
}

SINGBOX_DIR="${SINGBOX_DIR:-/opt/etc/sing-box}"
RULE_DIR="${SINGBOX_RULE_DIR:-${SINGBOX_DIR}/rule-sets}"
DOMAINS_JSON="${SINGBOX_STEALTH_DOMAINS_JSON:-${RULE_DIR}/stealth-domains.json}"
STATIC_JSON="${SINGBOX_STATIC_NETS_JSON:-${RULE_DIR}/stealth-static.json}"
DNSMASQ_VPS_DNS_CONF="${DNSMASQ_VPS_DNS_CONF:-/jffs/configs/dnsmasq-vps-managed.conf.add}"
MANUAL_DNSMASQ="${MANUAL_DNSMASQ:-/jffs/configs/dnsmasq-stealth.conf.add}"
AUTO_DNSMASQ="${AUTO_DNSMASQ:-/jffs/configs/dnsmasq-autodiscovered.conf.add}"
DOMAINS_NO_VPN="${DOMAINS_NO_VPN:-/jffs/configs/domains-no-vpn.txt}"
AUTO_DOMAIN_BOUNDARIES="${AUTO_DOMAIN_BOUNDARIES:-$(dirname "$DOMAINS_NO_VPN")/auto-domain-boundaries.txt}"
STATIC_NETS="${STATIC_NETS:-/jffs/configs/router_configuration.static_nets}"
for runtime_env in /jffs/scripts/ghostroute-runtime.env /jffs/scripts/ghostroute-runtime-env; do
  if [ -r "$runtime_env" ]; then
    # shellcheck disable=SC1090
    . "$runtime_env"
    break
  fi
done

if [ -s "$AUTO_DNSMASQ" ] && { [ ! -s "$AUTO_DOMAIN_BOUNDARIES" ] || [ ! -r "$AUTO_DOMAIN_BOUNDARIES" ]; }; then
  echo "Autodiscovered domain boundaries are unavailable; leaving current rules in place." >&2
  exit 1
fi

MANAGED_DNS_FORWARD_HOST="${MANAGED_DNS_FORWARD_HOST:-${GHOSTROUTE_MANAGED_DNS_FORWARD_HOST:-127.0.0.1}}"
MANAGED_DNS_FORWARD_PORT="${MANAGED_DNS_FORWARD_PORT:-${GHOSTROUTE_MANAGED_DNS_FORWARD_PORT:-${GHOSTROUTE_DNSCRYPT_PORT:-5354}}}"
# Backward-compatible overrides for older operator scripts.
VPS_DNS_FORWARD_HOST="${VPS_DNS_FORWARD_HOST:-$MANAGED_DNS_FORWARD_HOST}"
VPS_DNS_FORWARD_PORT="${VPS_DNS_FORWARD_PORT:-$MANAGED_DNS_FORWARD_PORT}"
STEALTH_IPSET_NAME="${STEALTH_IPSET_NAME:-STEALTH_DOMAINS}"
STEALTH_IPSET_SNAPSHOT="${STEALTH_IPSET_SNAPSHOT:-}"
SINGBOX_BIN="${SINGBOX_BIN:-/opt/bin/sing-box}"
SINGBOX_INIT="${SINGBOX_INIT:-/opt/etc/init.d/S99sing-box}"
DNSMASQ_RESTART="${DNSMASQ_RESTART:-service restart_dnsmasq}"
DNSMASQ_ROTATE_LOG="${DNSMASQ_ROTATE_LOG:-}"
DNSMASQ_RELOAD_PENDING="$DNSMASQ_VPS_DNS_CONF.reload-pending"

lock_python=/opt/bin/python3
[ -x "$lock_python" ] || lock_python=python3
# The shell owns the descriptor. The kernel releases this RAM-backed lock
# when the last descriptor closes, including on an unclean exit.
exec 8>>"${SINGBOX_RULESET_LOCK:-/tmp/ghostroute-rule-sets.lock}"
if ! "$lock_python" -I -S -B -c 'import fcntl; fcntl.flock(8, fcntl.LOCK_EX | fcntl.LOCK_NB)'; then
  echo "Cannot acquire rule-set update lock" >&2
  exit 1
fi

TMP_PREFIX="/tmp/singbox-rule-sets.$$"
DOMAINS_ALL_TXT="${TMP_PREFIX}.domains-all"
MANUAL_DOMAINS_TXT="${TMP_PREFIX}.manual-domains"
AUTO_DOMAINS_TXT="${TMP_PREFIX}.auto-domains"
DOMAINS_TXT="${TMP_PREFIX}.domains"
DIRECT_DOMAINS_TXT="${TMP_PREFIX}.direct-domains"
VPS_DNS_DOMAINS_TXT="${TMP_PREFIX}.vps-dns-domains"
STATIC_TXT="${TMP_PREFIX}.static"
DOMAINS_NEW="${TMP_PREFIX}.domains.json"
STATIC_NEW="${TMP_PREFIX}.static.json"
DNSMASQ_VPS_DNS_NEW="${TMP_PREFIX}.vps-dns.conf"
DOMAINS_CHANGED=0
STATIC_CHANGED=0
DNSMASQ_CHANGED=0
ROLLBACK_RULES=0

restore_rule() {
  target_file="$1"
  if [ -f "$target_file.last-good.$$" ]; then
    mv -f "$target_file.last-good.$$" "$target_file"
  else
    rm -f "$target_file"
  fi
}

cleanup() {
  if [ "$ROLLBACK_RULES" = 1 ]; then
    if [ "$DOMAINS_CHANGED" = 1 ]; then
      restore_rule "$DOMAINS_JSON" || echo "Could not restore $DOMAINS_JSON" >&2
    fi
    if [ "$STATIC_CHANGED" = 1 ]; then
      restore_rule "$STATIC_JSON" || echo "Could not restore $STATIC_JSON" >&2
    fi
  else
    rm -f "$DOMAINS_JSON.last-good.$$" "$STATIC_JSON.last-good.$$"
  fi
  rm -f "$DOMAINS_JSON.pending.$$" "$STATIC_JSON.pending.$$" "$DNSMASQ_VPS_DNS_CONF.pending.$$"
  rm -f "$DOMAINS_ALL_TXT" "$MANUAL_DOMAINS_TXT" "$AUTO_DOMAINS_TXT" "$DOMAINS_TXT" "$DIRECT_DOMAINS_TXT" "$VPS_DNS_DOMAINS_TXT" "$STATIC_TXT" "$DOMAINS_NEW" "$STATIC_NEW" "$DNSMASQ_VPS_DNS_NEW"
}

mkdir -p "$RULE_DIR"
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

extract_stealth_domains() {
  strict="$1"
  shift
  LC_ALL=C awk -v target_set="STEALTH_DOMAINS" -v strict="$strict" '
    function valid_domain(domain, labels, count, j) {
      count = split(domain, labels, /[.]/)
      if (count < 2 || length(domain) > 253 || labels[count] !~ /^[a-z]/) return 0
      for (j = 1; j <= count; j++) {
        if (length(labels[j]) > 63 || labels[j] !~ /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/) return 0
      }
      return 1
    }
    /^ipset=\// {
      line = $0
      sub(/\r$/, "", line)
      sub(/[[:space:]]*#.*/, "", line)
      sub(/[[:space:]]+$/, "", line)
      n = split(line, parts, "/")
      if (n < 3) next
      set_name = parts[n]
      if (set_name != target_set) next
      for (i = 2; i < n; i++) {
        domain = tolower(parts[i])
        gsub(/^[.]+/, "", domain)
        if (strict && !valid_domain(domain)) next
        if (!strict) gsub(/[[:space:]]/, "", domain)
        parts[i] = domain
      }
      for (i = 2; i < n; i++) {
        if (parts[i] != "" && parts[i] !~ /[*]/) print parts[i]
      }
    }
  ' "$@" 2>/dev/null | sort -u
}

extract_static_cidrs() {
  awk '
    {
      gsub(/\r/, "", $0)
      sub(/[[:space:]]*#.*/, "", $0)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", $0)
      if ($0 ~ /^[0-9A-Fa-f:.]+\/[0-9]+$/) print $0
    }
  ' "$@" 2>/dev/null | sort -u
}

extract_direct_domains() {
  awk '
    {
      gsub(/\r/, "", $0)
      sub(/[[:space:]]*#.*/, "", $0)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", $0)
      if ($0 == "") next
      gsub(/^[.]+/, "", $0)
      if ($0 !~ /[*]/) print tolower($0)
    }
  ' "$@" 2>/dev/null | sort -u
}

filter_auto_domains() {
  # A positive dnsmasq ipset suffix cannot carve out a direct child.
  awk '
    FILENAME == ARGV[1] {
      sub(/[[:space:]]*#.*/, "", $0)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", $0)
      if ($0 != "") boundary[$0] = 1
      next
    }
    FILENAME == ARGV[2] {
      direct[$0] = 1
      parent = $0
      while (sub(/^[^.]+[.]/, "", parent)) direct_parent[parent] = 1
      next
    }
    FILENAME == ARGV[3] {
      manual[$0] = 1
      next
    }
    function is_direct(domain) {
      do {
        if (domain in direct) return 1
      } while (sub(/^[^.]+[.]/, "", domain))
      return 0
    }
    function is_boundary(domain, suffix) {
      suffix = domain
      sub(/^[^.]+[.]/, "", suffix)
      return domain in boundary || ("*." domain) in boundary || ("*." suffix) in boundary
    }
    !($0 in manual) && !($0 in direct_parent) && !is_direct($0) && !is_boundary($0)
  ' "$AUTO_DOMAIN_BOUNDARIES" "$1" "$2" "$3"
}

filter_direct_domains() {
  managed_file="$1"
  direct_file="$2"

  awk '
    FILENAME == ARGV[1] {
      direct[$0] = 1
      next
    }
    function is_direct(domain) {
      do {
        if (domain in direct) return 1
      } while (sub(/^[^.]+[.]/, "", domain))
      return 0
    }
    {
      domain = tolower($0)
      if (domain == "") next
      if (is_direct(domain)) next
      print domain
    }
  ' "$direct_file" "$managed_file" | sort -u
}

filter_vps_dns_domains() {
  awk '$0 !~ /(^|[.])(ru|su|рф|xn--p1ai)$/' "$1"
}

extract_stealth_ipset_cidrs() {
  {
    ipset_bin="$(which ipset 2>/dev/null || true)"
    if [ -z "$ipset_bin" ] && [ -x /usr/sbin/ipset ]; then
      ipset_bin=/usr/sbin/ipset
    fi
    if [ -n "$ipset_bin" ]; then
      "$ipset_bin" save "$STEALTH_IPSET_NAME" 2>/dev/null || true
    fi
    if [ -n "$STEALTH_IPSET_SNAPSHOT" ] && [ -f "$STEALTH_IPSET_SNAPSHOT" ]; then
      cat "$STEALTH_IPSET_SNAPSHOT"
    fi
  } | awk -v set_name="$STEALTH_IPSET_NAME" '
    $1 == "add" && $2 == set_name && $3 ~ /^[0-9]+(\.[0-9]+){3}$/ {
      print $3 "/32"
    }
  ' | sort -u
}

write_source_rule_set() {
  input_file="$1"
  output_file="$2"
  field_name="$3"

  {
    printf '{\n'
    printf '  "version": 3,\n'
    if [ -s "$input_file" ]; then
      printf '  "rules": [\n'
      printf '    { "%s": [\n' "$field_name"
      awk '
        {
          gsub(/\\/,"\\\\")
          gsub(/"/,"\\\"")
          printf "%s      \"%s\"", (NR == 1 ? "" : ",\n"), $0
        }
        END { if (NR > 0) printf "\n" }
      ' "$input_file"
      printf '    ] }\n'
      printf '  ]\n'
    else
      printf '  "rules": []\n'
    fi
    printf '}\n'
  } > "$output_file"
}

write_dnsmasq_vps_dns() {
  input_file="$1"
  auto_file="$2"
  output_file="$3"

  {
    printf '# Generated by update-singbox-rule-sets.sh; do not edit.\n'
    printf '# Managed/foreign DNS only. RU/direct/default domains use normal dnsmasq upstreams.\n'
    printf '# Forward target is dnscrypt-backed by default; dnscrypt uses sing-box SOCKS/Reality.\n'
    awk -v host="$VPS_DNS_FORWARD_HOST" -v port="$VPS_DNS_FORWARD_PORT" '
      {
        printf "server=/%s/%s#%s\n", $0, host, port
      }
    ' "$input_file"
    printf '# Autodiscovered LAN routing rules. Manual rules use the stealth catalog include.\n'
    awk '{ printf "ipset=/%s/STEALTH_DOMAINS\n", $0 }' "$auto_file"
  } > "$output_file"
}

stage_file() {
  new_file="$1"
  target_file="$2"
  mkdir -p "$(dirname "$target_file")"
  cp "$new_file" "$target_file.pending.$$"
  chmod 0644 "$target_file.pending.$$" 2>/dev/null || true
}

backup_rule() {
  if [ -f "$1" ]; then
    cp -p "$1" "$1.last-good.$$"
  fi
}

extract_stealth_domains 0 "$MANUAL_DNSMASQ" > "$MANUAL_DOMAINS_TXT"
extract_direct_domains "$DOMAINS_NO_VPN" > "$DIRECT_DOMAINS_TXT"
: > "$AUTO_DOMAINS_TXT"
if [ -s "$AUTO_DNSMASQ" ]; then
  extract_stealth_domains 1 "$AUTO_DNSMASQ" |
    filter_auto_domains "$DIRECT_DOMAINS_TXT" "$MANUAL_DOMAINS_TXT" - > "$AUTO_DOMAINS_TXT"
fi
sort -u "$MANUAL_DOMAINS_TXT" "$AUTO_DOMAINS_TXT" > "$DOMAINS_ALL_TXT"
filter_direct_domains "$DOMAINS_ALL_TXT" "$DIRECT_DOMAINS_TXT" > "$DOMAINS_TXT"
filter_vps_dns_domains "$DOMAINS_TXT" > "$VPS_DNS_DOMAINS_TXT"
{
  extract_static_cidrs "$STATIC_NETS"
  extract_stealth_ipset_cidrs
} | sort -u > "$STATIC_TXT"

write_source_rule_set "$DOMAINS_TXT" "$DOMAINS_NEW" "domain_suffix"
write_source_rule_set "$STATIC_TXT" "$STATIC_NEW" "ip_cidr"
write_dnsmasq_vps_dns "$VPS_DNS_DOMAINS_TXT" "$AUTO_DOMAINS_TXT" "$DNSMASQ_VPS_DNS_NEW"

if ! cmp -s "$DOMAINS_NEW" "$DOMAINS_JSON"; then
  stage_file "$DOMAINS_NEW" "$DOMAINS_JSON"
  backup_rule "$DOMAINS_JSON"
  DOMAINS_CHANGED=1
fi
if ! cmp -s "$STATIC_NEW" "$STATIC_JSON"; then
  stage_file "$STATIC_NEW" "$STATIC_JSON"
  backup_rule "$STATIC_JSON"
  STATIC_CHANGED=1
fi
if ! cmp -s "$DNSMASQ_VPS_DNS_NEW" "$DNSMASQ_VPS_DNS_CONF"; then
  stage_file "$DNSMASQ_VPS_DNS_NEW" "$DNSMASQ_VPS_DNS_CONF"
  DNSMASQ_CHANGED=1
fi

CHANGED=0
if [ "$DOMAINS_CHANGED" = 1 ] || [ "$STATIC_CHANGED" = 1 ]; then
  CHANGED=1
  # sing-box checks the rule-sets at their configured paths. Keep the
  # previous JSON until the new rules are accepted and the restart succeeds.
  ROLLBACK_RULES=1
  if [ "$DOMAINS_CHANGED" = 1 ]; then
    mv -f "$DOMAINS_JSON.pending.$$" "$DOMAINS_JSON"
  fi
  if [ "$STATIC_CHANGED" = 1 ]; then
    mv -f "$STATIC_JSON.pending.$$" "$STATIC_JSON"
  fi
  if [ "$MODE" = "--restart-if-changed" ]; then
    # The managed init checks with the same verified binary it uses at startup.
    if grep -qE '^[[:space:]]*check-config[[:space:]]*\)' "$SINGBOX_INIT" 2>/dev/null; then
      "$SINGBOX_INIT" check-config >/dev/null
    else
      "$SINGBOX_BIN" check -C "$SINGBOX_DIR" >/dev/null
    fi
    "$SINGBOX_INIT" restart 8>&-
    echo "sing-box restarted after rule-set update"
  fi
  ROLLBACK_RULES=0
fi

if [ "$DNSMASQ_CHANGED" = 1 ]; then
  if [ "$MODE" = "--restart-if-changed" ]; then
    touch "$DNSMASQ_RELOAD_PENDING"
  fi
  mv -f "$DNSMASQ_VPS_DNS_CONF.pending.$$" "$DNSMASQ_VPS_DNS_CONF"
fi

domain_count=$(wc -l < "$DOMAINS_TXT" 2>/dev/null | tr -d ' ')
vps_dns_domain_count=$(wc -l < "$VPS_DNS_DOMAINS_TXT" 2>/dev/null | tr -d ' ')
static_count=$(wc -l < "$STATIC_TXT" 2>/dev/null | tr -d ' ')
domain_count=${domain_count:-0}
vps_dns_domain_count=${vps_dns_domain_count:-0}
static_count=${static_count:-0}

echo "sing-box rule-sets: domains=${domain_count}, static=${static_count}, changed=${CHANGED}"
echo "dnsmasq managed DNS: domains=${vps_dns_domain_count}, changed=${DNSMASQ_CHANGED}, target=${DNSMASQ_VPS_DNS_CONF}, forward=${VPS_DNS_FORWARD_HOST}#${VPS_DNS_FORWARD_PORT}"

if [ "$MODE" = "--restart-if-changed" ] && { [ -f "$DNSMASQ_RELOAD_PENDING" ] || [ -f "$DNSMASQ_ROTATE_LOG" ]; }; then
  touch "$DNSMASQ_RELOAD_PENDING"
  if [ -f "$DNSMASQ_ROTATE_LOG" ]; then
    mv -f "$DNSMASQ_ROTATE_LOG" "$DNSMASQ_ROTATE_LOG.prev"
  fi
  $DNSMASQ_RESTART 8>&-
  rm -f "$DNSMASQ_RELOAD_PENDING"
  echo "dnsmasq restarted"
fi
