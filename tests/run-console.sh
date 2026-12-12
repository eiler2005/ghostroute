#!/bin/bash
set -euo pipefail
PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONSOLE_APP="${PROJECT_ROOT}/modules/ghostroute-console/app"

usage() {
  cat >&2 <<'EOF'
usage: ./tests/run-console.sh <--data|--gui|--fast|--smoke|--perf|--all>

  --data   Console data tests, seeded selectors and aggregate checks
  --gui    Desktop and mobile Playwright checks, then performance
  --fast   Console JSON contracts, unit/model tests, production build
  --smoke  Seeded functional Playwright GUI/API smoke
  --perf   Seeded Playwright performance budget suite
  --all    Full Console local gate from the module npm script
EOF
}

case "${1:-}" in
  --data)
    npm --prefix "${CONSOLE_APP}" run test:data
    ;;
  --gui)
    npm --prefix "${CONSOLE_APP}" run test:gui
    ;;
  --fast)
    "${PROJECT_ROOT}/modules/ghostroute-console/tests/test-json-contracts.sh"
    python3 "${PROJECT_ROOT}/tests/test-console-router-policy-merge.py"
    python3 "${PROJECT_ROOT}/tests/test-console-source-sync.py"
    for fixture in channel-inventory console-rollback mobile-styles reset-traffic-history; do
      python3 "${PROJECT_ROOT}/modules/ghostroute-console/tests/test-$fixture.py"
    done
    "${PROJECT_ROOT}/tests/run-traffic.sh" --data
    npm --prefix "${CONSOLE_APP}" run build
    echo "console fast tests passed"
    ;;
  --smoke)
    npm --prefix "${CONSOLE_APP}" run test:e2e:smoke
    echo "console smoke tests passed"
    ;;
  --perf)
    npm --prefix "${CONSOLE_APP}" run test:perf
    echo "console performance tests passed"
    ;;
  --all)
    npm --prefix "${CONSOLE_APP}" run test:gui:all
    echo "console full local gate passed"
    ;;
  -h|--help)
    usage
    ;;
  *)
    usage
    exit 2
    ;;
esac
