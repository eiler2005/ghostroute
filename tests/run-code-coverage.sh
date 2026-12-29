#!/bin/bash
# Offline only. Keep the instrumented build, dependencies and raw reports private.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
ROOT="$PWD"
APP=modules/ghostroute-console/app
work=$(mktemp -d "${TMPDIR:-/tmp}/ghostroute-coverage.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
work=$(cd "$work" && pwd -P)
mkdir "$work/python" "$work/v8" "$work/remap"
cp tests/coverage/package*.json "$work/remap"
npm ci --prefix "$work/remap" --ignore-scripts --no-audit --no-fund
export PYTHONDONTWRITEBYTECODE=1 NEXT_TELEMETRY_DISABLED=1

# Give Python subprocesses the same tracer, without writing into a user interpreter.
if ! python3 -c 'import sys; sys.exit(sys.version_info < (3, 13))'; then
  python3.13 -m venv "$work/venv"
else
  python3 -m venv "$work/venv"
fi
export PATH="$work/venv/bin:$PATH"
python3 -m pip install -q --disable-pip-version-check coverage==7.18.1 -r ansible/requirements.txt
site=$(python3 -c 'import sysconfig; print(sysconfig.get_path("purelib"))')
printf 'import coverage; coverage.process_startup()\n' > "$site/ghostroute.pth"
export COVERAGE_RCFILE="$work/coveragerc" COVERAGE_PROCESS_START="$work/coveragerc"
cat > "$COVERAGE_RCFILE" <<EOF
[run]
parallel = True
data_file = $work/python/.coverage
include =
    $ROOT/modules/*
    $ROOT/ansible/*
    $ROOT/scripts/*
omit =
    */tests/*
    */node_modules/*
EOF

./tests/run-fast.sh
./tests/run-traffic.sh --usb
./tests/run-traffic.sh --native-dns
modules/mac-privacy-guard/tests/run.sh
# The normal suite must still pass with -I -S, which deliberately bypasses
# site startup. Repeat just those fixtures for line attribution.
python3 modules/traffic-observatory/tests/test-lan-clash-names.py
python3 modules/traffic-observatory/tests/test-lan-tcp-shadow.py
python3 modules/traffic-observatory/tests/test_pilot_reader.py
python3 modules/traffic-observatory/tests/test_names_runtime.py
(
  cd "$APP"
  node --test --experimental-test-coverage --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=lcov --test-reporter-destination="$work/node.lcov" \
    --test-coverage-include='**/modules/traffic-intelligence/**/*.mjs' \
    --test-coverage-include='**/ghostroute-console/app/src/**/*.*' \
    --test-coverage-include='**/ghostroute-console/app/scripts/**/*.mjs' \
    --test-coverage-include='**/mac-privacy-guard/extension/**/*.js' --test-coverage-exclude='**/tests/**' \
    ../../traffic-intelligence/tests/*.test.mjs ../../../tests/test-traffic-{quality,type-summary,streams}.mjs \
    ../../mac-privacy-guard/tests/{diagnostics,pac,ordinary-routing,counts}.mjs tests/*.test.mjs
)

# Avoid shipping source maps or test instrumentation to the live Console.
export GHOSTROUTE_CONSOLE_BUILD_COMMIT GHOSTROUTE_CONSOLE_BUILD_AT
GHOSTROUTE_CONSOLE_BUILD_COMMIT=$(git rev-parse --short=8 HEAD)
GHOSTROUTE_CONSOLE_BUILD_AT=$(git show -s --format=%cI HEAD)
mkdir -p "$work/$APP" "$work/modules/traffic-intelligence"
cp -R modules/traffic-intelligence/lib "$work/modules/traffic-intelligence/"
cp -R modules/ghostroute-console/vps "$work/modules/ghostroute-console/"
(
  cd "$APP"
  cp -R *.ts *.js *.json scripts src tests public node_modules "$work/$APP/"
  cd "$work/$APP"
  mv next.config.ts original.config.ts
  cat > next.config.ts <<'EOF'
import config from "./original.config";
export default { ...config, experimental: { ...config.experimental, serverSourceMaps: true } };
EOF
  mv playwright.config.ts base.config.ts
  cat > playwright.config.ts <<'EOF'
import base from "./base.config";
if (!Array.isArray(base.webServer)) throw Error("Expected the standalone and proxy servers");
const [server, ...others] = base.webServer;
export default { ...base, webServer: [{
  ...server, gracefulShutdown: { signal: "SIGTERM", timeout: 10000 },
  command: server.command.replace("node .next/standalone/server.js",
    'NODE_V8_COVERAGE="$SERVER_HITS" exec node --enable-source-maps .next/standalone/server.js'),
}, ...others] };
EOF
  export SERVER_HITS="$work/v8" GHOSTROUTE_ALARM_STATE_MODE=file
  npm run test:e2e:gui
  NODE_PATH="$work/remap/node_modules" node "$ROOT/tests/coverage/server.cjs" "$work/v8" > "$work/server.lcov"
)
unset COVERAGE_PROCESS_START
python3 tests/coverage/report.py "$work"
