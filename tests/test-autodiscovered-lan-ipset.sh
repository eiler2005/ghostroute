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
export RESTART_LOG="$WORK/restart.log"
export CHECK_LOG="$WORK/check.log"
export VPS_DNS_FORWARD_HOST=127.0.0.1 VPS_DNS_FORWARD_PORT=5354

cat > "$SINGBOX_BIN" <<'EOF'
#!/bin/sh
printf 'legacy check\n' >> "$CHECK_LOG"
test "$#" = 3 && test "$1" = check && test "$2" = -C && test "$3" = "$SINGBOX_DIR"
EOF
printf '#!/bin/sh\nprintf "sing-box\\n" >> "$RESTART_LOG"\n' > "$SINGBOX_INIT"
printf '#!/bin/sh\nprintf "dnsmasq\\n" >> "$RESTART_LOG"\n' > "$DNSMASQ_RESTART"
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
printf 'ipset=/strict-failure.example/STEALTH_DOMAINS\n' > "$AUTO_DNSMASQ"
export STRICT_CHECK_EXIT=1 LEGACY_CHECK_EXIT=0
if generate --restart-if-changed; then
  echo 'A failed strict configuration check must abort the restart' >&2
  exit 1
fi
test "$(cat "$CHECK_LOG")" = 'strict check'
test ! -s "$RESTART_LOG"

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
