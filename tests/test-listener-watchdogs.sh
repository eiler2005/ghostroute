#!/bin/bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Substitute only the template parameters and never use a real init or probe.
export PATH="$work:$PATH" GR_EGRESS_GUARD_WRAPPED=1
export EVENTS="$work/events" MOCK_INIT="$work/init"
cat > "$work/netstat" <<'SH'
#!/bin/sh
printf 'tcp 127.0.0.1:19001 LISTEN\n'
if [ "$MODE" = healthy ] || { [ "$MODE" = recover ] && grep -qx restart "$EVENTS"; }; then
  printf 'tcp 127.0.0.1:19002 LISTEN\n'
fi
SH
cat > "$work/nc" <<'SH'
#!/bin/sh
test "$MODE" = fallback
SH
cat > "$work/init" <<'SH'
#!/bin/sh
echo "$1" >> "$EVENTS"
test "$MODE" != broken
SH
printf '%s\n' '#!/bin/sh' 'echo "$*" >> "$EVENTS"' > "$work/logger"
printf '%s\n' '#!/bin/sh' 'exit 0' > "$work/sleep"
chmod +x "$work/"*

for name in dnscrypt singbox; do
  case "$name" in
    dnscrypt) role=dnscrypt_proxy ;;
    singbox) role=singbox_client ;;
  esac
  template="$root/ansible/roles/$role/templates/$name-watchdog.sh.j2"
  if grep -Eq 'STATE_FILE|watchdog\.state|/opt/tmp|FAIL_LIMIT' "$template"; then
    echo "$name must work without a persistent counter" >&2
    exit 1
  fi
  tr -d '\r' < "$template" | sed -e 's/^PORT=.*/PORT=19002/' \
    -e 's/^PORTS=.*/PORTS="19001 19002"/' -e 's/^INIT=.*/INIT="$MOCK_INIT"/' > "$work/probe"
  sh -n "$work/probe"
  for mode in healthy fallback recover broken; do
    : > "$EVENTS"
    MODE="$mode" sh "$work/probe"
    case "$mode" in
      healthy|fallback) test ! -s "$EVENTS" ;;
      recover|broken)
        test "$(grep -cx restart "$EVENTS")" = 1
        grep -q 'listener probe failed' "$EVENTS"
        if [ "$mode" = broken ]; then
          grep -q 'restart command failed' "$EVENTS"
          if [ "$name" = dnscrypt ]; then grep -q 'still missing' "$EVENTS"; fi
        else
          if grep -Eq 'still missing|restart command failed' "$EVENTS"; then exit 1; fi
        fi
        ;;
    esac
  done
done
echo 'Listener watchdog fixtures passed'
