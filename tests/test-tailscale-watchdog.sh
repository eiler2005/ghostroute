#!/bin/bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export PATH="$tmp:$PATH" WATCHDOG_TEST_DIR="$tmp"
export GHOSTROUTE_TAILSCALE_INIT="$tmp/init" GHOSTROUTE_TAILSCALE_PAUSE="$tmp/paused"
export GHOSTROUTE_TAILSCALE_LOCK="$tmp/lock" GHOSTROUTE_TAILSCALE_MEMINFO="$tmp/mem"
export GHOSTROUTE_TAILSCALE_PROCSTAT="$tmp/stat"
cat >"$tmp/pidof" <<'SH'
#!/bin/sh
[ "$1" = tailscaled ] && [ -f "$WATCHDOG_TEST_DIR/running" ]
SH
cat >"$tmp/init" <<'SH'
#!/bin/sh
[ "$1" = start ] && printf 'start\n' >> "$WATCHDOG_TEST_DIR/calls"
SH
cat >"$tmp/logger" <<'SH'
#!/bin/sh
exit 0
SH
chmod +x "$tmp/pidof" "$tmp/init" "$tmp/logger"
printf 'MemAvailable: 480000 kB\n' >"$tmp/mem"
printf 'procs_blocked 0\n' >"$tmp/stat"
watchdog="$root/modules/routing-core/router/tailscale-watchdog"
touch "$tmp/running"
sh "$watchdog"
[ ! -e "$tmp/calls" ]
rm "$tmp/running"
touch "$tmp/paused"
sh "$watchdog"
[ ! -e "$tmp/calls" ]
rm "$tmp/paused"
printf 'procs_blocked 42\n' >"$tmp/stat"
sh "$watchdog"
[ ! -e "$tmp/calls" ]
printf 'procs_blocked 0\n' >"$tmp/stat"
printf 'MemAvailable: 30000 kB\n' >"$tmp/mem"
sh "$watchdog"
[ ! -e "$tmp/calls" ]
printf 'MemAvailable: 480000 kB\n' >"$tmp/mem"
mkdir "$tmp/lock"
sh "$watchdog"
[ ! -e "$tmp/calls" ]
rmdir "$tmp/lock"
sh "$watchdog"
[ "$(cat "$tmp/calls")" = start ] && [ ! -e "$tmp/lock" ]
echo "Tailscale watchdog: running, paused, resource pressure, lock, and recovery checks passed"
