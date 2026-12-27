# Testing Strategy

`tests/run-fast.sh` includes `python3 tests/test-public-service-docs.py`.
This checks that public documentation and
diagram sources keep service-egress descriptions application-neutral and do not
reference retired raster disclosures. Runtime identifiers are a separate
compatibility contract and are not renamed by publication maintenance.

The optional Mac application has independent checks:
`./modules/mac-privacy-guard/tests/run.sh`,
`swift run --package-path modules/mac-privacy-guard/native GuardNativeChecks` and
`node modules/mac-privacy-guard/tests/browser.mjs`. Its
[security/test contract](../modules/mac-privacy-guard/docs/security-and-testing.md)
separates unit/fixture evidence, real Chrome failure tests, extension activation
and live VPN acceptance. These checks require no router mutation or Console deploy.

GhostRoute is infrastructure: most behavior lives in shell, Ansible templates,
router runtime hooks and a Node/SQLite Console. The test strategy is built so the
**contract** of each layer can be verified **offline, deterministically, and in
CI**, without touching a live router or VPS.

## Code coverage

The repository floor is **80%**. The automated checks run on pushes and pull
requests. Install Console dependencies with
`npm --prefix modules/ghostroute-console/app ci` and install the matching
Chromium and WebKit browsers. Use the Python and Node versions in CI.

| Command | What blocks a release |
|---|---|
| `./tests/run-code-coverage.sh` | Below 80% of the combined measured lines, or below 80% in Traffic Intelligence or Console separately. Empty Python, Node or mapped desktop/mobile results also fail. |
| `./tests/run-native-coverage.sh` | Below 80% in any of three independent reports. Ruby measures the traffic accounting libraries by line, Go measures channel statistics by statement and LLVM measures the compiled DNS fixtures by line. Requires Ruby, Go, Clang and LLVM. |
| `./tests/run-traffic.sh --code-coverage` | Quick V8 check of the loaded Traffic Intelligence library. Keep the higher targets for changed data processing code. |

The full line check runs the fast fixtures, optional channel and USB tests,
Mac guard unit tests, Node integration and seeded GUI suites. It creates a
temporary virtual environment and a private copy of the app for server source
maps. Dependencies may need network access. No deployment credentials or live
router are required. The production build does not publish these maps.

The denominator includes production JS, TS, TSX and Python in `modules/`,
`ansible/` and `scripts/`, including Python entrypoints without an extension.
V8 hits are merged once per original line across unit and server runs.
Nonblank source lines count except comment prefixes. Python uses executable
statements from coverage.py. Unloaded files count as zero. Test harnesses,
declarations, app build configuration and generated dependencies are excluded.
The gate compares integer counts before rounding. Each module is listed so
that gaps remain visible even if the combined percentage passes.

The mapped lines cover Next.js server rendering. Browser hydration is outside
that measurement. Ruby and compiler reports use their own denominators.
Shell and embedded scripts, Swift, the separate tunnel probe, live socket paths excluded
from the DNS fixture and deployment templates are outside the automated line
total. Keep their behavioral and platform checks. A static text match never
counts as an executed line. Report the scope with every percentage.

**По-русски.** Порог покрытия кода 80% проверяется по общему числу измеряемых
строк JS, TS, TSX и Python и отдельно для Traffic Intelligence и Console.
Файл без вызовов даёт ноль покрытых строк. Повторный запуск строки не увеличивает
результат. Для утилиты статистики Go и автономного кода DNS на C действуют
отдельные пороги 80%. Shell, Ruby, Swift, встроенные сценарии, шаблоны, отдельная
туннельная проба и работа DNS с реальным сокетом в общий процент не входят.
Для них сохраняются функциональные проверки. Распознавание доменов и приложений
измеряется независимо от покрытия кода.

## Test pyramid

### Traffic accounting

| Layer | Command | Acceptance |
|---|---|---|
| Router collection | `./tests/run-traffic.sh --collection` | Synthetic observations preserve source times, direction, reset gaps and counter ownership |
| [Traffic Intelligence](../modules/traffic-intelligence/tests/) | `./tests/run-traffic.sh --intelligence` | Pure data and in-memory SQLite fixtures require only Node. Keep WAN, client volume and destination detail independent |
| Cross-module traffic | `./tests/run-traffic.sh --coverage` | Runs the module gate and then exercises exported facts and attribution quality |
| [Release Quality](release-quality.md) | `./tests/run-traffic.sh --release-quality` | Offline receipt checks, revision changes, weighted retention, non-overlapping alerts, CLI and restart recovery |
| Console integration | `./tests/run-traffic.sh --data` | Prepared data survives persistence and matches the API |
| Console GUI | `./tests/run-traffic.sh --gui` | Desktop and mobile show the prepared values, dates and empty states |

`./tests/run-traffic.sh --code-coverage` measures execution of
`modules/traffic-intelligence/lib` across the module, evidence and Console
Node tests. Its percentages refer to code. Destination coverage measures
labelled bytes in the selected flow sample. The live quality check uses
its own observation interval. Report each separately.

```text
            Playwright Console GUI         (browser, slow)        run-traffic --gui
                  ^
            Seeded browser smoke           (browser, targeted)    run-smoke
                  ^
            Console Node tests and build   (local)                run-console --fast
                  ^
            Mock / fixture integration      (offline, fast)      run-fast (subset)
                  ^
            Static contract checks          (offline, fastest)   run-fast
```

- **Static contract checks** — assert that rendered Ansible templates, router
  scripts, catalogs and docs keep their invariants (e.g. the managed split routes
  to `reality-out`, ports stay sanitized in docs, no legacy WireGuard state
  reappears). Pure `grep`/`rg` over tracked files; no network. Examples:
  [`tests/test-channel-a-deploy-static.sh`](../tests/test-channel-a-deploy-static.sh),
  [`tests/test-managed-split-parity-static.sh`](../tests/test-managed-split-parity-static.sh),
  [`tests/test-docs-port-sanitization.sh`](../tests/test-docs-port-sanitization.sh).
- **Mock / fixture integration** — drive a tool end-to-end against **stubbed**
  external binaries and fixtures so real logic runs without a live target. The
  canonical example stubs `ssh`, `ansible-vault`, `curl`, `ncat` and `openssl` to
  exercise the egress health tool:
  [`modules/ghostroute-health-monitor/tests/test-egress-backend-health.sh`](../modules/ghostroute-health-monitor/tests/test-egress-backend-health.sh).
  Traffic accounting is verified against recorded fixtures, e.g.
  [`tests/test-traffic-evidence-v3.sh`](../tests/test-traffic-evidence-v3.sh).
  [`tests/test-ipset-snapshot-atomic.sh`](../tests/test-ipset-snapshot-atomic.sh)
  injects failed and malformed `ipset save` output and checks that the previous
  boot snapshot survives.
- **Console fast checks** cover JSON contracts, source synchronization, rollback,
  Node unit tests and a production build.
- **Playwright** uses a seeded local database and the standalone build. Smoke
  covers the core screens and Dashboard volume. The full local GUI run adds
  Budget windows, mobile traffic and universal measurement. Both use Chromium
  for desktop and Android emulation and WebKit for iPhone emulation.
  The [Console test guide](../modules/ghostroute-console/docs/testing.md#what-a-model-test-can-isolate)
  covers DNS replay, partial flow coverage and ranking comparisons across
  desktop and mobile.

## Runners

| Runner | Scope | Network | Used by |
|---|---|---|---|
| [`tests/check-shell-syntax.sh`](../tests/check-shell-syntax.sh) | `bash -n` / `sh -n` across scripts | none | local, CI |
| [`tests/run-fast.sh`](../tests/run-fast.sh) | static + fixture suites + Console fast tests | none | **CI (every push/PR)** |
| [`tests/run-smoke.sh`](../tests/run-smoke.sh) | Console smoke, two specs | local Chromium and WebKit | CI, local |
| [`tests/run-all.sh`](../tests/run-all.sh) | Fast checks plus smoke by default, fast checks plus five GUI specs with `--full` | local Chromium and WebKit | local |
| [`tests/run-console.sh`](../tests/run-console.sh) | Choose `--fast`, `--smoke`, `--perf` or the module's `--all` | local browser except `--fast` | CI, local |
| [`tests/run-performance.sh`](../tests/run-performance.sh) | Desktop performance budget | local Chromium | local |

Module-owned tests live next to their module under
`modules/<module>/tests/` and are invoked by the runners above.
The [manual Home Reality fixture](../tests/README.md#manual-home-reality-fixture)
requires a supplied patched binary. Public browser delivery and real client
acceptance are separate from seeded runs.

## What is intentionally NOT unit-tested here

Live behavior that requires a real router/VPS — actual Reality handshakes, live
DNS, real egress reachability — is validated by **read-only operator checks**, not
CI: `./verify.sh`, `ansible-playbook playbooks/99-verify.yml`,
`./modules/ghostroute-health-monitor/bin/live-check`, and
`./modules/ghostroute-health-monitor/bin/egress-backend-health`. These connect to
real targets and are run by the operator, deliberately outside CI.
The router play in `99-verify.yml` inspects existing rules and set membership.
It does not run routing initialization or issue DNS lookups to populate the
managed set. Missing rules or an empty required set fail verification. Record
the initial failure and request explicit authorization before recovery. If an
emergency controller is installed, check its [guard version and transition
state](../modules/routing-core/docs/emergency-egress.md#manual-return-and-incident-recovery)
before using channel diagnostics on older installations.
The [privacy assurance contract](privacy-assurance.md) distinguishes these
router-side checks from real-client exit, DNS and app-transfer evidence.

## Channel anyT verification

Channel anyT is production for its eight issued imports. Use
`bash tests/test-channel-anytls.sh` for the narrow offline gate; `run-fast.sh`
already includes it. Tests use fixture identities and mocked router operations,
never the private production QR bundle.

| Layer | Coverage / required evidence | Boundary |
|---|---|---|
| Policy fixtures | Selected-client sensitive / managed / direct projection; port-53 override; private, IPv6 and payload UDP/443 rejection; unsupported-policy refusal | Does not prove live route reachability or a client's DoH behavior |
| Profile fixtures | Eight distinct identities; stable payloads; probe exclusion; rekey refusal; approval verification, tampering/incomplete approval rejection and no writes on approved export refusal | Live private approval is checked by `channel-anyt-check`; QR scanning still needs real-client acceptance |
| Lifecycle fixtures | Owned-process isolation, input signatures, cold volatile state, port reuse, missing-firewall repair and scoped restart | Does not measure a complete firmware reboot or all failure windows |
| Router acceptance | `channel-anyt-check`: approved settings/artifacts, recovery prerequisites, exact INPUT rules and authenticated HTTPS; fixtures cover failed watch/cron/firewall/HTTPS and probe cleanup | Separate extended checks cover each identity, external ingress, DNS and route outcomes |
| Real-client acceptance | Messages/media after reboot; separately record configured DNS, idle/roaming, calls, carriers and concurrent load | One successful device/session is not all-client or capacity proof |

For hook changes also run the relevant supervisor/firewall fixtures; for Ansible
changes syntax-check `playbooks/31-channel-anytls-lab.yml`. After a separately
authorized runtime change, follow the
[maintenance checklist](../modules/routing-core/docs/channel-anytls-lab.md#maintenance-acceptance-checklist).
Destructive failure/reboot drills require an approved interruption window. For
documentation/diagram changes, local diagram, public-doc and narrow fixture
checks are sufficient; no live restart is needed.

Diagram QA uses `node docs/assets/diagrams/render-platform.cjs`: it renders the
RU/EN sources and checks label bounds, connector clearance, complexity, mobile
scrolling and print sizing. Inspect the resulting PNGs too. Layout success is
not routing verification.

## CI

[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs three jobs on every
push and pull request:

1. **Repo checks** installs Python and Node, the Ansible and Console dependencies,
   `ripgrep`, `rsync` and Ruby, then runs `./tests/run-fast.sh`.
2. **Console smoke** installs Playwright Chromium and WebKit and runs
   `./tests/run-smoke.sh`, uploading traces on failure.
3. **Runtime line coverage** runs the native and combined checks above. Raw
   reports and test source maps stay in temporary storage.

Manual workflow dispatch also runs the desktop Chromium performance job.

The `secret-scan` gate
([`modules/secrets-management/bin/secret-scan`](../modules/secrets-management/bin/secret-scan))
also runs as part of the fast checks. Review sensitive changes separately.

## Running locally

```bash
./tests/check-shell-syntax.sh          # shell syntax
./tests/run-fast.sh                    # the CI fast gate (offline)
./tests/run-all.sh                     # fast checks and seeded browser smoke
./tests/run-all.sh --full              # fast checks and full local GUI coverage
./modules/secrets-management/bin/secret-scan
cd ansible && ansible-playbook --syntax-check playbooks/99-verify.yml && cd ..

# Console (Node) work:
cd modules/ghostroute-console/app
npx playwright install chromium webkit # once after installing npm dependencies
npm run dev:gui          # seeded local GUI for visual review
npm run test:e2e:smoke   # seeded smoke
npm run test:e2e:gui     # five local GUI specs
```

## Conventions for new tests

- Prefer the **narrowest** check that proves the change (a static contract test
  over a broad suite).
- New behavior that calls an external binary should ship a **stubbed** fixture
  test (see the egress-backend-health example) so it runs offline.
- Keep router scripts BusyBox `ash`-compatible; keep tests `bash`/`rg`-portable.
- Register new suites in the appropriate runner so CI picks them up.
