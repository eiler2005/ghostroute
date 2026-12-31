#!/bin/bash
set -euo pipefail
export PYTHONDONTWRITEBYTECODE=1
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
case "${1:-}" in
  --usb)
    echo '[traffic/usb] Local spool, counters and USB observer fixtures'
    for fixture in isolated_channel_snapshot isolated_channel_store isolated_channel_collector channel_d_spool channel_transport mobile_reality_accounting activate_anyt_stats activate_snell_stats amn_counters channel_d_log channel_d_profiles; do
      python3 "$ROOT/modules/traffic-observatory/tests/test_$fixture.py"
    done
    bash "$ROOT/modules/traffic-observatory/tests/test-isolated-channel-evidence.sh"
    bash "$ROOT/modules/traffic-observatory/tests/test-traffic-facts-isolated-channels.sh"
    for fixture in traffic-usb-io usb-io-watch lan-ram-usb; do
      python3 "$ROOT/tests/test-$fixture.py"
    done
    ;;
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
  --tcp-shadow)
    echo '[traffic/tcp] Guarded TCP metadata and paired VPS coverage'
    python3 -I -S -B "$ROOT/modules/traffic-observatory/tests/test-lan-clash-names.py"
    python3 -I -S -B "$ROOT/modules/traffic-observatory/tests/test-lan-tcp-shadow.py"
    python3 -I -S -B "$ROOT/modules/traffic-observatory/tests/test_pilot_reader.py"
    python3 -I -S -B "$ROOT/modules/traffic-observatory/tests/test_names_runtime.py"
    node --test "$ROOT/modules/traffic-intelligence/tests/tcp-shadow.test.mjs"
    ;;
  --native-dns)
    echo '[traffic/native-dns] Offline DNS differential fixtures and admission limits'
    python3 "$ROOT/modules/traffic-observatory/tests/test_native_dns.py"
    python3 "$ROOT/modules/traffic-observatory/tests/test_native_day.py"
    ;;
  --dns)
    echo '[traffic/dns] DNS logs, correlation and raw report compatibility'
    python3 "$ROOT/tests/test-traffic-evidence-ram.py"
    bash "$ROOT/tests/test-dns-query-snapshot.sh"
    python3 "$ROOT/tests/test-lan-flow-hosts.py"
    python3 "$ROOT/tests/test-lan-quic-initial.py"
    python3 "$ROOT/tests/test-lan-dns-answers.py"
    python3 "$ROOT/modules/traffic-observatory/tests/test-lan-dns-guard.py"
    python3 "$ROOT/modules/traffic-observatory/tests/test-lan-name-trial.py"
    python3 "$ROOT/modules/traffic-observatory/tests/test-lan-name-v2.py"
    python3 "$ROOT/modules/traffic-observatory/tests/test_observer_receipts.py"
    bash "$ROOT/tests/test-traffic-evidence-v3.sh"
    ;;
  --intelligence)
    echo '[traffic/intelligence] Traffic Intelligence data contracts, offline'
    cd "$ROOT"
    python3 modules/traffic-intelligence/tests/test_network_catalog.py
    python3 -B modules/traffic-intelligence/tests/test_fresh_pair.py
    python3 -B modules/traffic-intelligence/tests/test_compare_day.py
    node --test modules/traffic-intelligence/tests/*.test.mjs
    ;;
  --release-quality)
    echo '[traffic/release-quality] Integrity, release gates, history, alerts and CLI'
    cd "$ROOT"
    node --test modules/traffic-intelligence/tests/release-quality*.test.mjs \
      modules/traffic-intelligence/tests/{previous-day,traffic-watch,traffic-snapshot,catalog-gaps}.test.mjs
    ;;
  --coverage)
    "$0" --intelligence
    echo '[traffic/coverage] Cross-module evidence, catalog and release thresholds'
    node --test "$ROOT/tests/test-traffic-quality.mjs" "$ROOT/tests/test-traffic-type-summary.mjs" "$ROOT/tests/test-traffic-streams.mjs"
    ;;
  --code-coverage)
    echo '[traffic/code-coverage] Traffic Intelligence library exercised by module, evidence and SQLite integration tests'
    cd "$ROOT/modules/ghostroute-console/app"
    node --test --experimental-test-coverage --test-coverage-lines=80 --test-coverage-include='**/modules/traffic-intelligence/lib/**/*.mjs' \
      ../../traffic-intelligence/tests/*.test.mjs ../../../tests/test-traffic-{quality,type-summary,streams}.mjs tests/*.test.mjs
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
  --quality)
    shift
    if (( $# != 0 )) && { (( $# != 2 )) || [[ "$1" != --summary || ( "$2" != ru && "$2" != en ) ]]; }; then
      echo 'Usage: tests/run-traffic.sh --quality [--summary ru|en]' >&2
      exit 2
    fi
    # Live observation only. Do not select a convenient fixture or period.
    unset GHOSTROUTE_TRAFFIC_STATE_DIR GHOSTROUTE_TRAFFIC_WINDOW_NOW GHOSTROUTE_TRAFFIC_FACTS_EVIDENCE_FILE
    export GHOSTROUTE_TRAFFIC_REQUIRE_REMOTE=1
    export GHOSTROUTE_TRAFFIC_FACTS_SOURCE=evidence GHOSTROUTE_TRAFFIC_EVIDENCE_REFRESH_REMOTE=1
    export GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_LAN=0 GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE=0
    "$ROOT/modules/traffic-observatory/bin/traffic-facts" --json today --with-evidence |
      node "$ROOT/modules/traffic-intelligence/bin/traffic-coverage.mjs" --check "$@"
    ;;
  --collection)
    echo '[traffic/collection] Router readers, cadence, DNS cursor and source contracts'
    "$0" --accounting
    "$0" --tcp-shadow
    "$0" --dns
    "$0" --lab
    python3 "$ROOT/tests/test-traffic-evidence-cadence.py"
    python3 "$ROOT/modules/traffic-observatory/tests/test_traffic_origin.py"
    python3 "$ROOT/modules/traffic-observatory/tests/test_channel_d_spool.py"
    python3 "$ROOT/tests/test-traffic-facts-index.py"
    python3 "$ROOT/tests/test-traffic-evidence-retention.py"
    python3 "$ROOT/tests/test-universal-traffic-evidence.py"
    bash "$ROOT/tests/test-traffic-summary-midnight.sh"
    bash "$ROOT/modules/traffic-observatory/tests/test-router-rollups.sh"
    bash "$ROOT/modules/traffic-observatory/tests/test-isolated-channel-evidence.sh"
    bash "$ROOT/modules/traffic-observatory/tests/test-traffic-facts-home-reality.sh"
    bash "$ROOT/modules/traffic-observatory/tests/test-traffic-facts-isolated-channels.sh"
    ;;
  --data)
    echo '[traffic/data] Console integration with the collector, SQLite and prepared windows'
    npm --prefix "$ROOT/modules/ghostroute-console/app" test
    ;;
  --gui)
    echo '[traffic/gui] Seeded desktop/mobile rendering and API-to-card parity'
    npm --prefix "$ROOT/modules/ghostroute-console/app" run test:e2e:gui
    ;;
  --all)
    "$0" --collection
    "$0" --usb
    "$0" --release-quality
    "$0" --coverage
    "$0" --data
    "$0" --gui
    ;;
  *) echo 'Usage: tests/run-traffic.sh --accounting|--tcp-shadow|--dns|--native-dns|--collection|--intelligence|--release-quality|--coverage|--code-coverage|--lab|--quality|--data|--gui|--usb|--all' >&2; exit 2 ;;
esac
