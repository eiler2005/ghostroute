#!/bin/bash
set -euo pipefail
export PYTHONDONTWRITEBYTECODE=1
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
case "${1:-}" in
  --accounting)
    echo '[traffic/accounting] Connection deltas, source counters and byte conservation'
    python3 "$ROOT/tests/test-lan-flow-connection-deltas.py"
    python3 "$ROOT/tests/test-lan-flow-events.py"
    python3 "$ROOT/tests/test-lan-client-intervals.py"
    python3 "$ROOT/tests/test-lan-accounting.py"
    python3 "$ROOT/tests/test-traffic-byte-accounting.py"
    python3 "$ROOT/tests/test-traffic-measurement-core.py"
    ruby "$ROOT/tests/test-traffic-counter-intervals.rb"
    ;;
  --dns)
    echo '[traffic/dns] DNS logs, correlation and raw report compatibility'
    python3 "$ROOT/tests/test-traffic-evidence-ram.py"
    bash "$ROOT/tests/test-dns-query-snapshot.sh"
    python3 "$ROOT/tests/test-lan-flow-hosts.py"
    python3 "$ROOT/tests/test-lan-quic-initial.py"
    python3 "$ROOT/tests/test-lan-dns-answers.py"
    bash "$ROOT/tests/test-traffic-evidence-v3.sh"
    ;;
  --coverage)
    echo '[traffic/coverage] Offline catalog and release threshold fixtures'
    node --test "$ROOT/modules/ghostroute-console/app/tests/application-coverage.test.mjs" "$ROOT/tests/test-traffic-quality.mjs" "$ROOT/tests/test-traffic-streams.mjs" "$ROOT/tests/test-client-day.mjs" "$ROOT/tests/test-pilot-summary.mjs"
    ;;
  --lab)
    echo '[traffic/lab] Volatile observers, acceleration and classifier comparisons'
    python3 "$ROOT/tests/test-lan-asus-labels.py"
    python3 "$ROOT/tests/test-lan-asus-hourly.py"
    python3 "$ROOT/tests/test-lan-flow-accel.py"
    python3 "$ROOT/tests/test-lan-fc-check.py"
    python3 "$ROOT/tests/test-lan-local-processes.py"
    python3 "$ROOT/tests/test-traffic-lab-processes.py"
    python3 "$ROOT/tests/test-lan-traffic-lab.py"
    python3 "$ROOT/tests/test-lan-lab-sample.py"
    python3 "$ROOT/tests/test-lan-lab-run.py"
    python3 "$ROOT/tests/test-traffic-lab-bundle.py"
    python3 "$ROOT/tests/test-traffic-lab-control.py"
    ;;
  --attribution)
    echo '[traffic/attribution] Offline, identical byte populations. No live gate.'
    bash "$ROOT/tests/test-attribution-dns.sh"
    python3 "$ROOT/tests/test-attribution-singbox.py"
    python3 "$ROOT/tests/test-attribution-suricata.py"
    python3 "$ROOT/tests/test-attribution-asus.py"
    node --test "$ROOT/tests/test-pilot-catalog.mjs"
    python3 "$ROOT/tests/test-attribution-compare.py"
    ;;
  --udp-pilot)
    echo '[traffic/udp-pilot] Selective WAN verification, UDP signals, RAM guards and accounting'
    python3 "$ROOT/tests/test-lan-ndpi-extended.py"
    python3 "$ROOT/tests/test-lan-udp-observer.py"
    python3 "$ROOT/tests/test-lan-udp-wan.py"
    python3 "$ROOT/tests/test-lan-udp-pilot.py"
    python3 "$ROOT/tests/test-udp-summary.py"
    ;;
  --ram-pilot)
    echo '[traffic/ram-pilot] Continuous conntrack, paired answers, host and app evidence, memory guards'
    python3 "$ROOT/tests/test-traffic-usb-io.py"
    python3 "$ROOT/tests/test-lan-ram-stream.py"
    python3 "$ROOT/tests/test-lan-ram-ledger.py"
    python3 "$ROOT/tests/test-lan-ram-catalog.py"
    python3 "$ROOT/tests/test-lan-ram-scope.py"
    python3 "$ROOT/tests/test-lan-ram-policy.py"
    python3 "$ROOT/tests/test-lan-ram-compare.py"
    python3 "$ROOT/tests/test-lan-ram-pilot.py"
    ;;
  --quality)
    # Live observation only. Do not select a convenient fixture or period.
    unset GHOSTROUTE_TRAFFIC_STATE_DIR GHOSTROUTE_TRAFFIC_WINDOW_NOW GHOSTROUTE_TRAFFIC_FACTS_EVIDENCE_FILE
    export GHOSTROUTE_TRAFFIC_REQUIRE_REMOTE=1
    export GHOSTROUTE_TRAFFIC_FACTS_SOURCE=evidence GHOSTROUTE_TRAFFIC_EVIDENCE_REFRESH_REMOTE=1
    export GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_LAN=0 GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE=0
    "$ROOT/modules/traffic-observatory/bin/traffic-facts" --json today --with-evidence |
      node "$ROOT/modules/traffic-intelligence/bin/traffic-coverage.mjs" --check
    ;;
  --channels)
    echo '[traffic/channels] Counter ownership, transport isolation and v3 handoff'
    python3 "$ROOT/modules/traffic-observatory/tests/test_isolated_channel_snapshot.py"
    python3 "$ROOT/modules/traffic-observatory/tests/test_channel_transport.py"
    python3 "$ROOT/modules/traffic-observatory/tests/test_channel_d_spool.py"
    bash "$ROOT/modules/traffic-observatory/tests/test-isolated-channel-evidence.sh"
    bash "$ROOT/modules/traffic-observatory/tests/test-home-reality-reader.sh"
    bash "$ROOT/modules/traffic-observatory/tests/test-traffic-facts-home-reality.sh"
    bash "$ROOT/modules/traffic-observatory/tests/test-traffic-facts-isolated-channels.sh"
    ;;
  --collection)
    echo '[traffic/collection] Router readers, cadence, DNS cursor and source contracts'
    "$0" --accounting
    "$0" --dns
    "$0" --lab
    python3 "$ROOT/tests/test-traffic-evidence-cadence.py"
    python3 "$ROOT/modules/traffic-observatory/tests/test_traffic_origin.py"
    "$0" --channels
    python3 "$ROOT/tests/test-traffic-facts-index.py"
    python3 "$ROOT/tests/test-traffic-evidence-retention.py"
    python3 "$ROOT/tests/test-universal-traffic-evidence.py"
    bash "$ROOT/tests/test-traffic-summary-midnight.sh"
    bash "$ROOT/modules/traffic-observatory/tests/test-router-rollups.sh"
    ;;
  --data)
    echo '[traffic/data] SQLite normalization, aggregate ownership, prepared windows and reconciliation'
    npm --prefix "$ROOT/modules/ghostroute-console/app" test
    ;;
  --gui)
    echo '[traffic/gui] Seeded desktop/mobile rendering and API-to-card parity'
    npm --prefix "$ROOT/modules/ghostroute-console/app" run test:e2e:gui
    ;;
  --all)
    "$0" --collection
    "$0" --coverage
    "$0" --attribution
    "$0" --udp-pilot
    "$0" --ram-pilot
    "$0" --data
    "$0" --gui
    ;;
  *) echo 'Usage: tests/run-traffic.sh --accounting|--dns|--collection|--channels|--coverage|--lab|--attribution|--udp-pilot|--ram-pilot|--quality|--data|--gui|--all' >&2; exit 2 ;;
esac
