#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

export SINGBOX_DIR="$WORK/sing-box"
export DNSMASQ_VPS_DNS_CONF="$WORK/dnsmasq-managed.conf"
export MANUAL_DNSMASQ="$WORK/manual.conf"
export AUTO_DNSMASQ="$WORK/auto.conf"
export DOMAINS_NO_VPN="$WORK/direct.txt"
export AUTO_DOMAIN_BOUNDARIES="$WORK/boundaries.txt"
export STATIC_NETS="$WORK/static.txt"
export SINGBOX_BIN="$WORK/check-singbox"
export SINGBOX_INIT="$WORK/restart-singbox"
export DNSMASQ_RESTART="$WORK/restart-dnsmasq"
export SINGBOX_RULESET_LOCK="$WORK/rule-sets.lock"
export DOMAIN_AUTO_ADD_LOCK="$WORK/domain-auto-add.lock"
export RESTART_LOG="$WORK/restart.log"
export CHECK_LOG="$WORK/check.log"
export VPS_DNS_FORWARD_HOST=127.0.0.1 VPS_DNS_FORWARD_PORT=5354

cat > "$SINGBOX_BIN" <<'EOF'
#!/bin/sh
printf 'legacy check\n' >> "$CHECK_LOG"
test "$#" = 3 && test "$1" = check && test "$2" = -C && test "$3" = "$SINGBOX_DIR"
EOF
printf '#!/bin/sh\nprintf "sing-box\\n" >> "$RESTART_LOG"\n' > "$SINGBOX_INIT"
cat > "$DNSMASQ_RESTART" <<'EOF'
#!/bin/sh
printf 'dnsmasq\n' >> "$RESTART_LOG"
if [ "$EXPECT_ROTATED_LOG" = 1 ]; then
  test -f "$DOMAIN_AUTO_ADD_LOG_FILE.prev" && test ! -f "$DOMAIN_AUTO_ADD_LOG_FILE" || exit 2
fi
if [ "$DNSMASQ_RESTART_EXIT" = 0 ] && [ "$EXPECT_ROTATED_LOG" = 1 ]; then
  : > "$DOMAIN_AUTO_ADD_LOG_FILE"
fi
exit "$DNSMASQ_RESTART_EXIT"
EOF
export DNSMASQ_RESTART_EXIT=0 EXPECT_ROTATED_LOG=0
chmod +x "$SINGBOX_BIN" "$SINGBOX_INIT" "$DNSMASQ_RESTART"

cat > "$MANUAL_DNSMASQ" <<'EOF'
ipset=/manual.example/STEALTH_DOMAINS
EOF
for domain in cloudflare-dns.com one.one.one.one; do
  rule="ipset=/$domain/STEALTH_DOMAINS"
  test "$(grep -xcF "$rule" "$ROOT/configs/dnsmasq-stealth.conf.add")" = 1
  printf '%s\n' "$rule" >> "$MANUAL_DNSMASQ"
done
cat > "$DOMAINS_NO_VPN" <<'EOF'
x.direct.example
private.parent.example
EOF
: > "$STATIC_NETS"
cat > "$AUTO_DOMAIN_BOUNDARIES" <<'EOF'
public.example # exact boundary
*.wild.example
EOF

generate() {
  sh "$ROOT/modules/routing-core/router/update-singbox-rule-sets.sh" "$1" > "$WORK/output"
}

reject_match() {
  if grep "$@"; then
    echo 'Unexpected generated rule' >&2
    exit 1
  fi
}

generate --no-restart
test -f "$DNSMASQ_VPS_DNS_CONF"
test ! -e "$RESTART_LOG"

cat > "$AUTO_DNSMASQ" <<'EOF'
ipset=/managed.example/STEALTH_DOMAINS
ipset=/fixture-router.apple/STEALTH_DOMAINS
ipset=/.MULTI.EXAMPLE/second.example/STEALTH_DOMAINS # multi-domain rule
ipset=/managed.example/manual.example/STEALTH_DOMAINS
ipset=/host.ru/host.xn--p1ai/STEALTH_DOMAINS
ipset=/x.direct.example/sub.x.direct.example/STEALTH_DOMAINS
ipset=/sub.x-direct.example/STEALTH_DOMAINS
ipset=/parent.example/STEALTH_DOMAINS
ipset=/sibling.parent.example/STEALTH_DOMAINS
ipset=/public.example/tenant.public.example/STEALTH_DOMAINS
ipset=/wild.example/neighbor.wild.example/tenant.neighbor.wild.example/STEALTH_DOMAINS
ipset=/evil.example/OTHER_SET
ipset=/mixed-set.example/STEALTH_DOMAINS,OTHER_SET
ipset=/bad label.example/STEALTH_DOMAINS
ipset=/good-label.example/*/STEALTH_DOMAINS
ipset=/example/STEALTH_DOMAINS
ipset=/bad..example/STEALTH_DOMAINS
ipset=/192.0.2.1/STEALTH_DOMAINS
ipset=//STEALTH_DOMAINS
server=/foreign.example/192.0.2.1
conf-file=/tmp/arbitrary.conf
EOF
printf 'ipset=/crlf.example/STEALTH_DOMAINS\r\n' >> "$AUTO_DNSMASQ"

generate --restart-if-changed
test "$(grep -xcF 'legacy check' "$CHECK_LOG")" = 1
cat > "$WORK/expected-ipset" <<'EOF'
ipset=/crlf.example/STEALTH_DOMAINS
ipset=/fixture-router.apple/STEALTH_DOMAINS
ipset=/host.ru/STEALTH_DOMAINS
ipset=/host.xn--p1ai/STEALTH_DOMAINS
ipset=/managed.example/STEALTH_DOMAINS
ipset=/multi.example/STEALTH_DOMAINS
ipset=/second.example/STEALTH_DOMAINS
ipset=/sibling.parent.example/STEALTH_DOMAINS
ipset=/sub.x-direct.example/STEALTH_DOMAINS
ipset=/tenant.neighbor.wild.example/STEALTH_DOMAINS
ipset=/tenant.public.example/STEALTH_DOMAINS
EOF
sed -n '/^ipset=/p' "$DNSMASQ_VPS_DNS_CONF" > "$WORK/actual-ipset"
diff -u "$WORK/expected-ipset" "$WORK/actual-ipset"

cat > "$WORK/expected-forward" <<'EOF'
cloudflare-dns.com
crlf.example
fixture-router.apple
managed.example
manual.example
multi.example
one.one.one.one
second.example
sibling.parent.example
sub.x-direct.example
tenant.neighbor.wild.example
tenant.public.example
EOF
sed -n 's|^server=/\([^/]*\)/127\.0\.0\.1#5354$|\1|p' "$DNSMASQ_VPS_DNS_CONF" > "$WORK/actual-forward"
diff -u "$WORK/expected-forward" "$WORK/actual-forward"
reject_match -Eq '^conf-file=|192\.0\.2\.1' "$DNSMASQ_VPS_DNS_CONF"
{
  sed -n 's|^ipset=/\([^/]*\)/STEALTH_DOMAINS$|\1|p' "$WORK/expected-ipset"
  printf '%s\n' cloudflare-dns.com manual.example one.one.one.one
} | sort > "$WORK/expected-domains"
sed -n 's/^      "\([^"]*\)".*/\1/p' "$SINGBOX_DIR/rule-sets/stealth-domains.json" > "$WORK/actual-domains"
diff -u "$WORK/expected-domains" "$WORK/actual-domains"
test "$(grep -xc dnsmasq "$RESTART_LOG")" = 1

generate --restart-if-changed
test "$(grep -xc dnsmasq "$RESTART_LOG")" = 1
cp "$DNSMASQ_VPS_DNS_CONF" "$WORK/old-managed.conf"
cp "$SINGBOX_DIR/rule-sets/stealth-domains.json" "$WORK/old-domains.json"
mv "$AUTO_DOMAIN_BOUNDARIES" "$WORK/boundaries-away.txt"
if generate --restart-if-changed 2>"$WORK/error"; then
  echo 'Generation should fail if an existing auto catalog has no boundary policy' >&2
  exit 1
fi
cmp "$WORK/old-managed.conf" "$DNSMASQ_VPS_DNS_CONF"
cmp "$WORK/old-domains.json" "$SINGBOX_DIR/rule-sets/stealth-domains.json"
mv "$WORK/boundaries-away.txt" "$AUTO_DOMAIN_BOUNDARIES"
printf 'ipset=/replacement.example/STEALTH_DOMAINS\n' > "$AUTO_DNSMASQ"
generate --restart-if-changed
grep -qxF 'ipset=/replacement.example/STEALTH_DOMAINS' "$DNSMASQ_VPS_DNS_CONF"
reject_match -Fq 'managed.example' "$DNSMASQ_VPS_DNS_CONF"

rm "$AUTO_DNSMASQ"
generate --restart-if-changed
reject_match -q '^ipset=' "$DNSMASQ_VPS_DNS_CONF"
grep -qxF 'server=/manual.example/127.0.0.1#5354' "$DNSMASQ_VPS_DNS_CONF"
reject_match -Fq 'replacement.example' "$SINGBOX_DIR/rule-sets/stealth-domains.json"
test "$(grep -xc dnsmasq "$RESTART_LOG")" = 3

# Promoting a discovered hostname must keep its DNS and sing-box rules while
# leaving a single LAN ipset rule in the manual include.
rule='ipset=/cloudflare-dns.com/STEALTH_DOMAINS'
cp "$MANUAL_DNSMASQ" "$WORK/manual-with-pins.conf"
grep -vxF "$rule" "$WORK/manual-with-pins.conf" > "$MANUAL_DNSMASQ"
printf '%s\n' "$rule" > "$AUTO_DNSMASQ"
generate --no-restart
test "$(grep -xcF "$rule" "$DNSMASQ_VPS_DNS_CONF")" = 1
mv "$WORK/manual-with-pins.conf" "$MANUAL_DNSMASQ"
generate --no-restart
test "$(grep -xcF "$rule" "$MANUAL_DNSMASQ")" = 1
reject_match -qxF "$rule" "$DNSMASQ_VPS_DNS_CONF"
test "$(grep -xcF 'server=/cloudflare-dns.com/127.0.0.1#5354' "$DNSMASQ_VPS_DNS_CONF")" = 1
sed -n 's/^      "\([^"]*\)".*/\1/p' "$SINGBOX_DIR/rule-sets/stealth-domains.json" > "$WORK/promoted-domains"
test "$(grep -xcF 'cloudflare-dns.com' "$WORK/promoted-domains")" = 1

cat > "$SINGBOX_INIT" <<'EOF'
#!/bin/sh
case "$1" in
  check-config)
    printf 'strict check\n' >> "$CHECK_LOG"
    if [ -n "${CHECK_DOMAIN:-}" ]; then
      grep -qF "$CHECK_DOMAIN" "$SINGBOX_DIR/rule-sets/stealth-domains.json" || exit 2
      grep -qF '192.0.2.0/24' "$SINGBOX_DIR/rule-sets/stealth-static.json" || exit 2
      printf 'checked new rules\n' >> "$CHECK_LOG"
      if grep -qF "$CHECK_DOMAIN" "$DNSMASQ_VPS_DNS_CONF"; then
        exit 2
      fi
    fi
    exit "${STRICT_CHECK_EXIT:-0}"
    ;;
  restart) printf 'sing-box\n' >> "$RESTART_LOG" ;;
  *) exit 2 ;;
esac
EOF
cat > "$SINGBOX_BIN" <<'EOF'
#!/bin/sh
printf 'legacy check\n' >> "$CHECK_LOG"
exit "${LEGACY_CHECK_EXIT:-1}"
EOF
: > "$CHECK_LOG"
: > "$RESTART_LOG"
printf 'ipset=/strict-success.example/STEALTH_DOMAINS\n' > "$AUTO_DNSMASQ"
generate --restart-if-changed
test "$(cat "$CHECK_LOG")" = 'strict check'
test "$(grep -xcF 'sing-box' "$RESTART_LOG")" = 1
test "$(grep -xcF 'dnsmasq' "$RESTART_LOG")" = 1

: > "$CHECK_LOG"
: > "$RESTART_LOG"
cp "$DNSMASQ_VPS_DNS_CONF" "$WORK/old-managed.conf"
cp "$SINGBOX_DIR/rule-sets/stealth-domains.json" "$WORK/old-domains.json"
cp "$SINGBOX_DIR/rule-sets/stealth-static.json" "$WORK/old-static.json"
printf 'ipset=/strict-failure.example/STEALTH_DOMAINS\nipset=/manual.example/STEALTH_DOMAINS\n' > "$AUTO_DNSMASQ"
printf '192.0.2.0/24\n' > "$STATIC_NETS"
export STRICT_CHECK_EXIT=1 LEGACY_CHECK_EXIT=0 CHECK_DOMAIN=strict-failure.example

mkdir "$WORK/bin"
printf '#!/bin/sh\nexit 0\n' > "$WORK/bin/logger"
cat > "$WORK/bin/service" <<'EOF'
#!/bin/sh
test "$#" = 1 && test "$1" = restart_dnsmasq || exit 2
printf 'log rotation\n' >> "$RESTART_LOG"
EOF
chmod +x "$WORK/bin/logger" "$WORK/bin/service"
export DOMAIN_AUTO_ADD_LOG_FILE="$WORK/dns.log"
printf 'Jan  1 00:00:00 dnsmasq[1]: query[A] manual.example from 192.0.2.1\n' > "$DOMAIN_AUTO_ADD_LOG_FILE"

auto_add() {
  PATH="$WORK/bin:$PATH" DOMAIN_AUTO_ADD_ACTIVITY_LOG_FILE="$WORK/activity.log" \
    DOMAIN_AUTO_ADD_MANAGED_FILE="$MANUAL_DNSMASQ" DOMAIN_AUTO_ADD_AUTO_FILE="$AUTO_DNSMASQ" \
    DOMAIN_AUTO_ADD_NO_VPN_FILE="$DOMAINS_NO_VPN" DOMAIN_AUTO_ADD_LEASES_FILE="$WORK/leases" \
    DOMAIN_AUTO_ADD_BLOCKED_LIST_FILE="$WORK/blocked-domains" DOMAIN_AUTO_ADD_FORENSICS_DIR="$WORK/forensics" \
    CANDIDATE_EVENTS_STATE="$WORK/events" PROBE_HISTORY_STATE="$WORK/probes" \
    DOMAIN_AUTO_ADD_RULESET_SCRIPT="$ROOT/modules/routing-core/router/update-singbox-rule-sets.sh" \
    sh "$ROOT/modules/dns-catalog-intelligence/router/domain-auto-add.sh" "$@"
}

if auto_add; then
  echo 'A failed strict configuration check must abort the restart' >&2
  exit 1
fi
test "$(grep -xcF 'checked new rules' "$CHECK_LOG")" = 1
cmp "$WORK/old-managed.conf" "$DNSMASQ_VPS_DNS_CONF"
cmp "$WORK/old-domains.json" "$SINGBOX_DIR/rule-sets/stealth-domains.json"
cmp "$WORK/old-static.json" "$SINGBOX_DIR/rule-sets/stealth-static.json"
test ! -s "$RESTART_LOG"
test -f "$DOMAIN_AUTO_ADD_LOG_FILE"

cp "$AUTO_DNSMASQ" "$WORK/retry-auto.conf"
unset STRICT_CHECK_EXIT
export DNSMASQ_RESTART_EXIT=1 EXPECT_ROTATED_LOG=1
if auto_add; then
  echo 'A failed dnsmasq restart must leave the refresh pending' >&2
  exit 1
fi
cmp "$WORK/retry-auto.conf" "$AUTO_DNSMASQ"
printf 'sing-box\ndnsmasq\n' > "$WORK/expected-restarts"
cmp "$WORK/expected-restarts" "$RESTART_LOG"
grep -qxF 'ipset=/strict-failure.example/STEALTH_DOMAINS' "$DNSMASQ_VPS_DNS_CONF"

# A stopped dnsmasq may leave no current log. Retry the published include
# without requiring another catalog change or another sing-box restart.
rm -f "$DOMAIN_AUTO_ADD_LOG_FILE"
export DNSMASQ_RESTART_EXIT=0 EXPECT_ROTATED_LOG=0
auto_add
cmp "$WORK/retry-auto.conf" "$AUTO_DNSMASQ"
test "$(grep -xcF 'strict check' "$CHECK_LOG")" = 2
test "$(grep -xcF 'checked new rules' "$CHECK_LOG")" = 2
printf 'sing-box\ndnsmasq\ndnsmasq\n' > "$WORK/expected-restarts"
cmp "$WORK/expected-restarts" "$RESTART_LOG"

# The explicit cleanup path must likewise retry a published DNS include.
printf 'ipset=/cleanup-retry.example/STEALTH_DOMAINS\n' > "$AUTO_DNSMASQ"
unset CHECK_DOMAIN
export DNSMASQ_RESTART_EXIT=1
if auto_add --cleanup-only; then
  echo 'Cleanup must report a failed dnsmasq restart' >&2
  exit 1
fi
export DNSMASQ_RESTART_EXIT=0
auto_add --cleanup-only
printf 'sing-box\ndnsmasq\ndnsmasq\nsing-box\ndnsmasq\ndnsmasq\n' > "$WORK/expected-restarts"
cmp "$WORK/expected-restarts" "$RESTART_LOG"

hold_fixture_lock() {
  exec 7>>"$1"
  python3 - <<'PY'
import fcntl
fcntl.flock(7, fcntl.LOCK_EX | fcntl.LOCK_NB)
PY
}

printf 'ipset=/cleanup-retry.example/STEALTH_DOMAINS\nipset=/manual.example/STEALTH_DOMAINS\n' > "$AUTO_DNSMASQ"
cp "$AUTO_DNSMASQ" "$WORK/locked-auto.conf"
hold_fixture_lock "$DOMAIN_AUTO_ADD_LOCK"
if auto_add --cleanup-only 2>"$WORK/lock-error"; then
  echo 'A second catalog writer must be rejected' >&2
  exit 1
fi
cmp "$WORK/locked-auto.conf" "$AUTO_DNSMASQ"
exec 7>&-

printf 'ipset=/lock-released.example/STEALTH_DOMAINS\nipset=/manual.example/STEALTH_DOMAINS\n' > "$AUTO_DNSMASQ"
cp "$DNSMASQ_VPS_DNS_CONF" "$WORK/locked-managed.conf"
hold_fixture_lock "$SINGBOX_RULESET_LOCK"
if generate --restart-if-changed 2>"$WORK/lock-error"; then
  echo 'A second rule-set publisher must be rejected' >&2
  exit 1
fi
cmp "$WORK/locked-managed.conf" "$DNSMASQ_VPS_DNS_CONF"
exec 7>&-

# Both lock files still exist, but the next run can acquire both locks.
# Its one DNS restart recreates the active log.
printf 'Jan  1 00:00:00 dnsmasq[1]: query[A] manual.example from 192.0.2.1\n' > "$DOMAIN_AUTO_ADD_LOG_FILE"
export EXPECT_ROTATED_LOG=1
: > "$RESTART_LOG"
auto_add
test -f "$DOMAIN_AUTO_ADD_LOG_FILE"
printf 'sing-box\ndnsmasq\n' > "$WORK/expected-restarts"
cmp "$WORK/expected-restarts" "$RESTART_LOG"

awk '
  /dest: "{{ stealth_dnsmasq_conf_path }}"/ { manual = NR }
  /dest: "{{ domains_no_vpn_path }}"/ { direct = NR }
  /update-singbox-rule-sets\.sh --no-restart/ { generate = NR }
  /service restart_dnsmasq/ { reload = NR }
  END { exit !(manual && direct && manual < generate && direct < generate && generate < reload) }
' "$ROOT/ansible/roles/stealth_routing/tasks/main.yml"

export CONF="$WORK/dnsmasq.conf.add"
sed -n '/^    awk -v managed=/,/^    .*exit 1/p' "$ROOT/ansible/roles/stealth_routing/tasks/main.yml" |
  sed 's|{{ router_vps_dnsmasq_conf_path }}|/jffs/configs/dnsmasq-vps-managed.conf.add|' > "$WORK/role-include.sh"
sed -n '/^awk -v ready=/,/^.*exit 1/p' "$ROOT/deploy.sh" > "$WORK/deploy-include.sh"
for include in role deploy; do
  cat > "$CONF" <<'EOF'
conf-file=/jffs/configs/dnsmasq-stealth.conf.add
conf-file = /jffs/configs/dnsmasq-autodiscovered.conf.add # old raw include
conf-file=/jffs/configs/dnsmasq-vps-managed.conf.add
conf-file=/jffs/configs/dnsmasq-vps-managed.conf.add
EOF
  managed_dns_ready=1 sh "$WORK/$include-include.sh"
  test "$(grep -xcF 'conf-file=/jffs/configs/dnsmasq-vps-managed.conf.add' "$CONF")" = 1
  reject_match -qF 'dnsmasq-autodiscovered.conf.add' "$CONF"
  cp "$CONF" "$WORK/expected-includes"
  managed_dns_ready=1 sh "$WORK/$include-include.sh"
  cmp "$WORK/expected-includes" "$CONF"
done

printf 'conf-file=/jffs/configs/dnsmasq-stealth.conf.add\n' > "$CONF"
managed_dns_ready=0 sh "$WORK/deploy-include.sh"
reject_match -qF 'dnsmasq-vps-managed.conf.add' "$CONF"
managed_dns_ready=1 sh "$WORK/deploy-include.sh"
test "$(grep -xcF 'conf-file=/jffs/configs/dnsmasq-vps-managed.conf.add' "$CONF")" = 1

echo 'Autodiscovered LAN ipset projection passed'
