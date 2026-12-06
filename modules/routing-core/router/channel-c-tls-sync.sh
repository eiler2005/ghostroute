#!/bin/sh
# Keep Channel C and Channel D TLS material in sync with the router's ASUS ACME
# store.  This script never changes routing, firewall, DNS, or egress state.

RUNTIME_ENV=${GHOSTROUTE_RUNTIME_ENV:-/jffs/scripts/ghostroute-runtime.env}
LOG=${GHOSTROUTE_CHANNEL_C_TLS_SYNC_LOG:-/opt/var/log/ghostroute-channel-c-tls-sync.log}
LOCKDIR=/tmp/ghostroute-channel-c-tls-sync.lock

[ -r "$RUNTIME_ENV" ] && . "$RUNTIME_ENV"

SINGBOX_INIT=${GHOSTROUTE_SINGBOX_INIT:-/opt/etc/init.d/S99sing-box}
CHANNEL_D_INIT=${GHOSTROUTE_CHANNEL_D_NAIVEPROXY_CADDY_INIT:-/opt/etc/init.d/S99caddy-channel-d-naiveproxy}
WARN_SECONDS=${GHOSTROUTE_CHANNEL_C_TLS_WARN_SECONDS:-2592000}
OPENSSL=${GHOSTROUTE_TLS_OPENSSL:-/opt/bin/openssl}
[ -x "$OPENSSL" ] || OPENSSL=openssl

log() {
  mkdir -p "$(dirname "$LOG")" 2>/dev/null || true
  printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*" >>"$LOG" 2>/dev/null || true
  logger -t ghostroute-channel-c-tls-sync "$*" 2>/dev/null || true
}

lock() {
  mkdir "$LOCKDIR" 2>/dev/null
}

unlock() {
  rmdir "$LOCKDIR" 2>/dev/null || true
}

certificate_valid() {
  cert="$1"
  [ -s "$cert" ] && "$OPENSSL" x509 -in "$cert" -noout -checkend 0 >/dev/null 2>&1
}

certificate_expires_soon() {
  cert="$1"
  "$OPENSSL" x509 -in "$cert" -noout -checkend "$WARN_SECONDS" >/dev/null 2>&1
}

copy_atomic() {
  source_file="$1"
  destination="$2"
  mode="$3"
  temporary="${destination}.new.$$"

  mkdir -p "$(dirname "$destination")" 2>/dev/null || return 1
  umask 077
  cp "$source_file" "$temporary" || return 1
  chmod "$mode" "$temporary" || {
    rm -f "$temporary"
    return 1
  }
  mv "$temporary" "$destination" || {
    rm -f "$temporary"
    return 1
  }
}

valid_pair() {
  [ -n "$3" ] &&
    "$OPENSSL" verify -purpose sslserver -verify_hostname "$3" -untrusted "$1" "$1" >/dev/null 2>&1 &&
    cert_public="$("$OPENSSL" x509 -in "$1" -noout -pubkey 2>/dev/null)" &&
    key_public="$("$OPENSSL" pkey -in "$2" -passin pass: -pubout 2>/dev/null)" &&
    [ -n "$cert_public" ] && [ "$cert_public" = "$key_public" ]
}

probe_listener() {
  [ -n "$2" ] || return 1
  if [ "$3" = 1 ]; then
    response="$(timeout 8 "$OPENSSL" s_client -brief -tls1_3 -groups X25519MLKEM768 \
      -connect "127.0.0.1:$2" -servername "$1" -verify_hostname "$1" -verify_return_error </dev/null 2>&1)" || return 1
    printf '%s\n' "$response" | grep -q 'X25519MLKEM768' || return 1
    if response="$(timeout 8 "$OPENSSL" s_client -brief -tls1_3 -groups X25519 \
      -connect "127.0.0.1:$2" -servername "$1" -verify_hostname "$1" -verify_return_error </dev/null 2>&1)"; then
      return 1
    fi
    printf '%s\n' "$response" | grep -Eiq 'alert handshake failure|no suitable key share'
  else
    timeout 8 "$OPENSSL" s_client -brief -connect "127.0.0.1:$2" -servername "$1" \
      -verify_hostname "$1" -verify_return_error </dev/null >/dev/null 2>&1
  fi
}

sync_pair() (
  label="$1"; source_mode="$2"; source_cert="$3"; source_key="$4"
  destination_cert="$5"; destination_key="$6"; server_name="$7"; init="$8"
  shift 8
  [ "$source_mode" = "asus_acme" ] || return 0
  if cmp -s "$source_cert" "$destination_cert" && cmp -s "$source_key" "$destination_key"; then
    return 0
  fi
  umask 077
  stage="$(mktemp -d /tmp/ghostroute-tls-sync.XXXXXX)" || return 1
  retain_stage=0
  trap '[ "$retain_stage" = 1 ] || rm -rf "$stage"' EXIT
  if ! cp "$source_cert" "$stage/new.cert" || ! cp "$source_key" "$stage/new.key" ||
      ! valid_pair "$stage/new.cert" "$stage/new.key" "$server_name"; then
    log "$label rejected the ACME candidate before installation"
    return 1
  fi
  if [ ! -x "$init" ] || ! cp "$destination_cert" "$stage/old.cert" ||
      ! cp "$destination_key" "$stage/old.key"; then
    log "$label cannot stage a rollback for certificate renewal"
    return 1
  fi
  if copy_atomic "$stage/new.cert" "$destination_cert" 0644 &&
      copy_atomic "$stage/new.key" "$destination_key" 0600 &&
      "$init" restart >/dev/null 2>&1; then
    healthy=1
    while [ "$#" -gt 0 ]; do
      accepted=0
      for attempt in 1 2 3; do
        if probe_listener "$server_name" "$1" "$2"; then
          accepted=1
          break
        fi
        [ "$attempt" = 3 ] || sleep 1
      done
      [ "$accepted" = 1 ] || healthy=0
      shift 2
    done
    if [ "$healthy" = 1 ]; then
      log "$label installed and verified updated ACME TLS material"
      return 0
    fi
  fi
  if copy_atomic "$stage/old.cert" "$destination_cert" 0644 &&
      copy_atomic "$stage/old.key" "$destination_key" 0600 &&
      "$init" restart >/dev/null 2>&1; then
    log "$label TLS renewal failed; restored the previous pair"
  else
    retain_stage=1
    log "$label TLS rollback failed; restore the previous pair from $stage"
  fi
  return 1
)

status_pair() {
  label="$1"
  source_mode="$2"
  source_cert="$3"
  source_key="$4"
  destination_cert="$5"
  destination_key="$6"

  if ! certificate_valid "$destination_cert" || [ ! -s "$destination_key" ]; then
    printf '%s=invalid\n' "$label"
    return 1
  fi
  if [ "$source_mode" = "asus_acme" ] && { ! certificate_valid "$source_cert" || [ ! -s "$source_key" ]; }; then
    printf '%s=acme-source-invalid\n' "$label"
    return 1
  fi
  if ! certificate_expires_soon "$destination_cert"; then
    printf '%s=expires-soon\n' "$label"
    return 1
  fi
  printf '%s=ok\n' "$label"
}

status() {
  result=0
  if [ "${GHOSTROUTE_CHANNEL_C_HOME_ENABLED:-0}" = "1" ] || [ "${GHOSTROUTE_CHANNEL_C_SHADOWROCKET_ENABLED:-0}" = "1" ]; then
    status_pair channel_c_tls \
      "${GHOSTROUTE_CHANNEL_C_TLS_SOURCE:-vault}" \
      "${GHOSTROUTE_CHANNEL_C_ACME_CERT_PATH:-}" \
      "${GHOSTROUTE_CHANNEL_C_ACME_KEY_PATH:-}" \
      "${GHOSTROUTE_CHANNEL_C_TLS_CERT_PATH:-}" \
      "${GHOSTROUTE_CHANNEL_C_TLS_KEY_PATH:-}" || result=1
  else
    printf 'channel_c_tls=disabled\n'
  fi
  if [ "${GHOSTROUTE_CHANNEL_D_NAIVEPROXY_ENABLED:-0}" = "1" ]; then
    status_pair channel_d_tls \
      "${GHOSTROUTE_CHANNEL_D_TLS_SOURCE:-vault}" \
      "${GHOSTROUTE_CHANNEL_D_ACME_CERT_PATH:-}" \
      "${GHOSTROUTE_CHANNEL_D_ACME_KEY_PATH:-}" \
      "${GHOSTROUTE_CHANNEL_D_TLS_CERT_PATH:-}" \
      "${GHOSTROUTE_CHANNEL_D_TLS_KEY_PATH:-}" || result=1
  else
    printf 'channel_d_tls=disabled\n'
  fi
  return "$result"
}

sync() {
  failed=0
  set --
  if [ "${GHOSTROUTE_CHANNEL_C_HOME_ENABLED:-0}" = "1" ]; then
    set -- "${GHOSTROUTE_CHANNEL_C_HOME_PORT:-}" "${GHOSTROUTE_CHANNEL_C_HOME_TLS_STRICT:-0}"
  fi
  if [ "${GHOSTROUTE_CHANNEL_C_SHADOWROCKET_ENABLED:-0}" = "1" ]; then
    set -- "$@" "${GHOSTROUTE_CHANNEL_C_SHADOWROCKET_PORT:-}" "${GHOSTROUTE_CHANNEL_C_SHADOWROCKET_TLS_STRICT:-0}"
  fi
  if [ "$#" -gt 0 ]; then
    sync_pair "Channel C" \
      "${GHOSTROUTE_CHANNEL_C_TLS_SOURCE:-vault}" \
      "${GHOSTROUTE_CHANNEL_C_ACME_CERT_PATH:-}" \
      "${GHOSTROUTE_CHANNEL_C_ACME_KEY_PATH:-}" \
      "${GHOSTROUTE_CHANNEL_C_TLS_CERT_PATH:-}" \
      "${GHOSTROUTE_CHANNEL_C_TLS_KEY_PATH:-}" \
      "${GHOSTROUTE_CHANNEL_C_ACME_DOMAIN:-}" "$SINGBOX_INIT" "$@" || failed=1
  fi

  if [ "${GHOSTROUTE_CHANNEL_D_NAIVEPROXY_ENABLED:-0}" = "1" ]; then
    sync_pair "Channel D" \
      "${GHOSTROUTE_CHANNEL_D_TLS_SOURCE:-vault}" \
      "${GHOSTROUTE_CHANNEL_D_ACME_CERT_PATH:-}" \
      "${GHOSTROUTE_CHANNEL_D_ACME_KEY_PATH:-}" \
      "${GHOSTROUTE_CHANNEL_D_TLS_CERT_PATH:-}" \
      "${GHOSTROUTE_CHANNEL_D_TLS_KEY_PATH:-}" \
      "${GHOSTROUTE_CHANNEL_D_TLS_NAME:-}" "$CHANNEL_D_INIT" \
      "${GHOSTROUTE_CHANNEL_D_NAIVEPROXY_PORT:-}" "${GHOSTROUTE_CHANNEL_D_TLS_STRICT:-0}" || failed=1
  fi
  return "$failed"
}

case "${1:-sync}" in
  sync)
    lock || exit 0
    sync
    result=$?
    unlock
    exit "$result"
    ;;
  status)
    status
    ;;
  *)
    echo "usage: $0 {sync|status}" >&2
    exit 64
    ;;
esac
