#!/bin/bash
# Keep compiler metrics separate from the Python and V8 line totals.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d "${TMPDIR:-/tmp}/ghostroute-native.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
work=$(cd "$work" && pwd -P)
export LC_ALL=C
ruby tests/test-traffic-channel-history.rb
(
  cd modules/traffic-observatory/tools/channel-stats
  go test -mod=readonly -count=1 -coverprofile="$work/go.cover" .
)
awk 'NR > 1 { total += $2; if ($3 > 0) hit += $2 }
     END { print "Channel statistics statements", hit, "/", total; exit !(total && 100*hit >= 80*total) }' "$work/go.cover"

# The fixture runner manages its own temporary directory. Retain the two
# instrumented test executables just long enough for llvm-cov to read them.
cat > "$work/cc" <<'EOF'
#!/bin/bash
set -eu
clang -fprofile-instr-generate -fcoverage-mapping "$@"
output="${!#}"
cp "$output" "$PROFILE_DIR/$(basename "$output")"
EOF
chmod +x "$work/cc"
CC="$work/cc" PROFILE_DIR="$work" LLVM_PROFILE_FILE="$work/%m.profraw" ./tests/run-traffic.sh --native-dns
run_llvm() {
  if [[ "$(uname -s)" == Darwin ]]; then xcrun "$@"; else "$@"; fi
}
run_llvm llvm-profdata merge -sparse "$work"/*.profraw -o "$work/dns.profdata"
run_llvm llvm-cov export "$work/fixture" -object "$work/policy" \
  -instr-profile "$work/dns.profdata" -format=lcov |
  awk -F '[:,]' '/^SF:/ { native = ($0 ~ /\/native\/(dns-shadow|lan-dns-answers)\.c$/); if (native) files[$0]=1 }
         native && /^DA:/ { total++; if ($3 > 0) hit++ }
         END { print "Offline DNS lines", hit, "/", total; exit !(length(files)==2 && total && 100*hit >= 80*total) }'
