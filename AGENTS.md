# Agent Instructions

This is the shared instruction file for Codex, Claude Code, and other coding
agents working in GhostRoute. Keep durable project rules here so the agent
briefing does not drift between tools.

## Project Snapshot

GhostRoute is a single-operator routing platform for an ASUS RT-AX88U Pro
running Asuswrt-Merlin. It keeps home LAN/Wi-Fi devices app-free, gives
selected remote clients home-first ingress, and sends only managed destinations
through a VPS Reality/Vision egress.

Core model:
- Router runtime: BusyBox `ash`, `dnsmasq`, `ipset`, `iptables`, `sing-box`,
  and selected Xray/Reality support.
- VPS edge: Caddy layer4 on public TCP/443 in front of Xray/3x-ui Reality, with
  restricted managed DNS where configured.
- Channel A: production automatic router data plane for LAN/Wi-Fi split routing
  and Home Reality clients.
- Channel B: production selected-client home-first lane with its own ingress and
  relay; it must stay isolated from Channel A ownership.
- Channel C: selected-client home-first Naive/HTTPS CONNECT compatibility lane;
  C1-Shadowrocket is live-proven, C1-sing-box native Naive depends on client
  support.
- Channel Amn: opt-in home-first AmneziaWG lab, with isolated userspace and
  `sing-box-amn` processes. Eight named clients plus one diagnostic peer;
  manual start after reboot or firewall rebuild, outside production supervisors.
- Legacy WireGuard (`wgs1` + `wgc1`) is disabled in steady state and preserved
  only as an explicit cold fallback.
- Channel anyT is a working additional home-first AnyTLS/TLS channel, with
  eight client identities and a separate probe. Its isolated process projects
  the selected-client policy and has scoped boot/firewall/cron recovery. Preserve
  all eight issued client credentials and existing A/B/C/D/M ownership. Amn and
  legacy WireGuard are retained but disabled unless explicitly re-enabled.

## Karpathy-Style Agent Workflow

These Karpathy-style rules are here to reduce common LLM coding mistakes:
hidden assumptions, over-engineering, broad diffs, and weak verification.

- Think before coding: state assumptions for non-trivial work, surface real
  ambiguity, and ask only when the repo cannot answer the question. If multiple
  interpretations are plausible, present them instead of silently choosing. If
  a simpler path exists, say so and push back when warranted.
- Read the relevant docs before changing behavior: start with `README.md`,
  `README-ru.md`, `SECURITY.md`, `docs/operational-modules.md`,
  `ansible/README.md`, and the module docs for the area being touched.
- Keep changes simple. Implement the minimum useful change; do not add features,
  flexibility, configurability, abstractions, or error handling that the request
  does not need. If the solution is growing large, simplify before continuing.
- Make surgical edits. Touch only files needed for the request, avoid unrelated
  refactors, and do not improve adjacent code, comments, or formatting just
  because they are nearby.
- Match local style, naming, shell dialect, and documentation tone. Router-side
  scripts must remain compatible with BusyBox `ash` unless a file clearly uses
  Bash.
- Preserve user work. The worktree may contain unrelated local edits; do not
  revert or reformat them.
- Clean up only your own leftovers. Remove imports, variables, functions, or
  docs that your change made obsolete; leave pre-existing dead code alone unless
  the user asked to remove it.
- Work toward verifiable goals. For multi-step tasks, identify the relevant
  checks before or while editing, then run the safe ones before finishing. For
  bug fixes, prefer a reproducing test or fixture before the fix when practical;
  for refactors, preserve behavior and verify before/after expectations.
- For GhostRoute Console GUI work, use a local seeded GUI database and local
  test server before any deploy. Run or offer `cd modules/ghostroute-console/app
  && npm run dev:gui` for visual review and `npm run test:e2e:gui` for browser
  coverage. Do not use the VPS deployment as the first place to discover layout,
  pagination, filtering, or responsive regressions.
- For GhostRoute Console iPhone/Safari fixes, verify the public URL with a
  WebKit/iPhone Playwright profile or real Safari Web Inspector before declaring
  the issue fixed. A fast HTML response is not enough: assert that CSS is
  applied via computed styles or screenshot evidence, and keep the first mobile
  paint independent of render-blocking external CSS/JS when the public path uses
  the shared HTTPS alias.
- For GhostRoute Console browser, frontend dependency or public-delivery changes
  (Next.js, React, Playwright, CSS/build output, nginx, Caddy, middleware or the
  buffer proxy), treat cross-browser delivery as a protected contract. Before
  deploy, run the seeded GUI checks that cover desktop and mobile. After deploy,
  run the live performance gate and verify the public no-port URL with a
  WebKit/iPhone profile or real Safari Web Inspector. Required evidence: `/`
  reaches the mobile shell on iPhone, critical mobile CSS is applied, `/m/live`
  renders its activity summary, `/traffic` keeps its inline detail panel, and
  public browser-compressed requests stay fast. Do not "fix" Console browser
  delivery by changing Channel A/B/C/D/M ownership, managed DNS, sing-box,
  dnsmasq or router firewall state.
- If Console stalls on the home network, use the first failed attempt as
  evidence. Skip home checks when the operator asks. Run the same browser
  scenario against the public URL from the VPS or another independent network,
  and check the application on the VPS separately. If both pass, record the
  home path as unresolved and stop retrying from home. ISP filtering is one
  possible cause. A timeout alone cannot establish blocking. If a control
  fails, investigate that failure. Keep the browser and performance checks
  above and report which path passed. See the [runbook](modules/ghostroute-console/docs/operator-runbook.md#browser-loading-diagnostics).
- Prefer the narrowest check that proves the current change. Do not run broad
  suites such as `./tests/run-all.sh`, full Ansible verification, live reports,
  or long browser/e2e checks unless the user explicitly asks for them or the
  change touches the shared contract they cover. When a broad check would be
  useful but not strictly required, ask first and name the time/risk tradeoff.
- For every significant change, update the relevant docs before recommending or
  making a git commit. If tests exist for the changed behavior, run them first;
  if there are no applicable tests, explicitly say that the change is docs-only
  or has no test coverage and still update any affected README, module doc, ADR,
  runbook, or operator note.
- If you notice unrelated dead code, stale docs, or risky architecture drift,
  mention it instead of silently editing outside the request.
- Before moving an application to another egress, follow the module-owned
  [egress qualification rule](modules/ghostroute-health-monitor/docs/egress-qualification.md).
  Compare candidates from the router using isolated authenticated application
  probes; for Telegram use `telegram-egress-check`, then real-client messages
  and media acceptance. TCP/raw TLS alone is insufficient. A failing candidate
  must not receive production traffic as a test. Preserve the working route,
  distinguish path-interference hypotheses from proven causes, and keep raw
  deployment evidence in ignored local reports.

## Safety Rules

- Never run `git commit` or `git push` without explicit user permission.
- Never run `./deploy.sh` without explicit user permission.
- Never deploy to, copy files to, or mutate the router/VPS with `ssh`, `scp`,
  `rsync`, router scripts, or mutating Ansible playbooks without explicit user
  permission.
- Never deploy or recommend deploy until the relevant local tests/checks for the
  change have passed. If tests are unavailable or intentionally skipped, say so
  clearly and get explicit user confirmation before any deploy step.
- Treat Ansible playbooks `00-*`, `10-*`, `11-*`, `20-*`, `21-*`, `22-*`, and
  `30-generate-client-profiles.yml` as mutating or artifact-generating. Run them
  only when the user explicitly authorizes that class of action.
- `ansible/playbooks/99-verify.yml`, `./verify.sh`, health reports, traffic
  reports, syntax checks, fixture tests, and secret scans are read-only/safe
  checks unless the current docs for a command say otherwise.
- Before any broad mutating playbook, confirm deploy-critical Vault values are
  present and prefer read-only verification first.

## Client Profile Compatibility

- Treat a change to a client-visible ingress host, public port, transport,
  credential, subscription payload, or generated QR/profile format as a
  compatibility-breaking migration. A green server-side health check does not
  make existing client imports compatible.
- Before proposing, generating, or deploying such a change, explicitly ask the
  operator for approval. State which channels and selected clients need an
  update, whether old imports will stop working, and whether a parallel
  migration is available. General permission to deploy does not authorize a
  client-profile-breaking change.
- Do not regenerate or distribute affected QR/profile artifacts until that
  approval is received. If the operator approves, update the relevant runbook
  with the migration and rollback path before recommending the client refresh.

### Channel anyT protected production contract

- Channel anyT 01–08 are operator-approved production profiles used by real
  clients. All eight issued QR/URI imports are a protected compatibility
  baseline; the earlier first/second imports remain valid too.
- Preserve their credentials, ingress host/port/transport, TLS server name and
  certificate validation, and issued profile payloads. Routine work must not
  regenerate, replace, remove or rekey these artifacts. Restore a missing private
  bundle from verified encrypted backup instead of creating replacement identities.
- Keep anyT enabled with its boot/firewall/minute recovery. Shared routing, DNS,
  firewall, TLS, storage, supervisor and package changes must include anyT in
  pre/post checks: current policy, both owned processes, persistent enable/cron,
  verified authenticated application probes and preserved client imports.
- General deploy permission does not authorize disabling this production channel,
  breaking issued imports or scheduling a service interruption. Obtain explicit
  approval for those actions, describe affected clients and prefer a parallel
  migration with a tested rollback. Emergency containment must retain fail-closed
  behavior, preserve identities and be reported with a recovery path.
- If relevant checks regress, do not declare the work complete: restore the
  reviewed working version or report the unresolved outage. Never bypass TLS
  checks or add a direct sensitive fallback to make an availability check pass.
- Keep real QR/URI files, credentials and approval fingerprints out of git;
  tracked docs record symbolic slots and the contract only. The private approval
  manifest belongs with the ignored client bundle and encrypted backups.

## Secrets and Privacy

- No sensitive information belongs in git, public docs, commit messages, issue
  text, chat transcripts, or other shareable history. This includes credentials,
  tokens, passwords, usernames, hostnames, public IPs, private IPs, ports, local
  device names, traffic evidence, provider details, and any value that could
  identify or access the real deployment.
- Never commit or paste real endpoints, listener ports, private IP details,
  SSH users, local-only aliases, bypass rules, UUIDs, Reality keys, short IDs,
  admin paths, QR payloads, VLESS URIs, Vault values, or generated client
  profiles.
- Public managed-egress documentation and commit text must use mnemonic backend
  roles only: `primary_vps`, `backup_reality`, `hermes_vps` and future
  role-style names. Do not name the real provider, ASN, account, host family,
  SNI, endpoint, or any detail that lets a public reader identify the actual
  egress.
- Public service-egress descriptions must stay application-, country- and
  deployment-neutral: describe selected applications with regional requirements
  and isolated policy ownership. Keep application mappings, host aliases and
  detailed service topology in private operator material. Preserve existing
  runtime identifiers and client compatibility when editing publication text.
- Keep real secrets and deployment-specific values in Ansible Vault, the
  appropriate secrets store, or gitignored local files only.
- Console router access must use its dedicated forced-command service key;
  never copy an operator private key to the VPS or restore operator-key fallback.
  Changes to report scripts consumed by the Console router gate require local
  tests and an explicitly authorized allowlist refresh from the trusted control
  checkout. Follow `docs/console-router-ssh-access.md` for staged key changes.
- Generated artifacts under `ansible/out/`, local `reports/`, private docs, and
  domain journals are local/operator data and must stay out of public tracked
  docs unless explicitly sanitized.
- When documentation needs a concrete value to explain a concept, use fake or
  obfuscated examples such as `<router_lan_ip>`, `<home-reality-port>`,
  `<lan-redirect-port>`, `example.invalid`, `198.51.100.10`, or clearly masked
  values like `user-***` and `uuid-...`.
- Run `./modules/secrets-management/bin/secret-scan` only when the user asks
  for a commit/push, when recommending a commit/push, or when a change directly
  touches secrets-sensitive paths or generated artifacts. For ordinary local
  edit/test loops, ask before running it; it is safe but can be noisy and
  expensive in agent context.

## Architecture Invariants

- LAN/Wi-Fi managed TCP matches `STEALTH_DOMAINS` / `VPN_STATIC_NETS`, enters
  NAT `REDIRECT`, then goes through sing-box to Reality/Vision egress.
- LAN/Wi-Fi UDP/443 for managed destinations is dropped to force TCP fallback.
- Router `OUTPUT` uses main routing by default; explicit proxying is for
  router-local diagnostics only.
- Do not reintroduce legacy `VPN_DOMAINS`, `RC_VPN_ROUTE`, `0x1000`, active
  `wgs1`, active `wgc1`, or per-domain WireGuard DNS upstreams as normal
  production state.
- Channel B and Channel C are selected-client lanes, not automatic failover for
  Channel A. They must not take over Channel A REDIRECT, router DNS, TUN, or
  recovery ownership.
- Channel Amn projects the selected-client managed/sensitive split into its own
  gVisor TUN. Keep its credentials, interfaces, chains and process ownership
  separate from A/B/C/D/M. Its current AWG2 client proof is not AWG 3.1 proof.
- Mobile/home-first managed traffic must apply the same post-router
  `STEALTH_DOMAINS` / `VPN_STATIC_NETS` split as LAN/Wi-Fi.
- `STEALTH_DOMAINS` is the active managed domain catalog; `VPN_STATIC_NETS` is
  the shared static CIDR catalog; `configs/domains-no-vpn.txt` contains
  exceptions.
- Optional Sensitive sites mode uses `configs/sensitive-domains.txt` and
  `sensitive-out` before general managed rules, with `hermes_vps` as the default
  or an explicitly qualified `backup_reality` recovery selection. It preserves the
  general managed backend and client ingress, excludes Channel M, and has no
  automatic fallback for matched destinations. See the Routing Core mode doc;
  hidden hostnames and client bypasses are outside its domain-routing guarantee.
- The experimental `vault_router_sensitive_telegram_enabled` extension requires
  Sensitive sites mode and sends reviewed Telegram domains plus its native IPv4
  ranges to the same `sensitive-out`. Derive CIDRs from the Telegram section of
  the shared static catalog, preserve Channel M exclusion and explicitly refresh
  an active Amn projection. Review windows are operator notes, not expiry timers.
- Public docs should describe stable behavior, interfaces, and recovery paths.
  Incident snapshots and one-off execution plans should remain local or be
  summarized into stable docs.
- Traffic Intelligence owns traffic data processing on the VPS. Put ingestion
  rules, counter selection, deduplication, attribution, aggregation, historical
  windows and coverage in `modules/traffic-intelligence/lib`. Keep that library
  independent of Console, React and Next.js. The existing collector supplies
  transport, scheduling and a single SQLite writer. Keep source facts intact.
- Keep name evidence upstream of application classification. Only DNS and
  connection evidence can add named bytes. Compare the same facts with and
  without the app catalog in tests. Require unchanged names, measured bytes
  and destination coverage. Keep consensus and shared infrastructure separate
  from catalog matches among named bytes.
- GhostRoute Console presents prepared traffic data. UI work may format values,
  paginate, filter or scale a chart. Do not select a new source of bytes,
  calculate a coverage denominator, classify a destination or repair history
  in a page, API route or selector. Keep WAN, client counters, LAN forwarding
  and flow samples separate. Never assign the difference to unknown apps.
- Test data changes in `modules/traffic-intelligence/tests` with
  `node --test modules/traffic-intelligence/tests/*.test.mjs` before Console
  integration and GUI tests. Include a regression with different client and
  flow volumes when changing coverage. Preserve historical observations when
  correcting a derived value. A reset is a separate operator action.
- Traffic accounting machine contract is `traffic-facts --json`
  (`schema_version: 3`) reading raw `traffic-evidence --json`. `traffic-report`
  is operator-facing/debug only and **must not** be added as a new machine
  consumer. Console reads `traffic-facts` and the Console SQLite pyramid,
  never `traffic-report`. See
  [`docs/traffic-facts-v3-and-pyramid-plan.md`](docs/traffic-facts-v3-and-pyramid-plan.md).
- Router-side evidence collection (`lan-flow-facts-snapshot`,
  `dns-query-snapshot`, `traffic-rollup-snapshot`, etc.) must remain read-only:
  it reads conntrack, ipset, dnsmasq logs and never changes routing decisions,
  ipset contents, sing-box config, dnsmasq config or iptables rules.

- The opt-in cold emergency controller is an explicitly authorized exception to
  manual egress selection: only `backup_reality` and `backup_reality_emergency`,
  with one active profile, thirty continuously failed minutes and manual return.
  Run `modules/routing-core/bin/emergency-egress status` before backend work.
  Never authenticate both profiles concurrently, including isolated probes.
  Disarm this controller before replacing router configuration; do not bypass
  its recovery-owner lease or silently clear its latch. See
  `modules/routing-core/docs/emergency-egress.md`. Issued ingress profiles remain
  protected independently of this router-only backend selection.

- For each Traffic Intelligence change include a regression or acceptance test,
  user-facing text, technical notes, current English and Russian documentation,
  architecture and data-flow updates where affected, verification and rollback.
  Follow [Release Quality](docs/release-quality.md). Keep integrity, domain
  coverage and application coverage independent. Check complete groups before
  pagination. Every application catalog activation requires explicit operator
  approval, including changes bundled with other modules.

## Where Things Live

- Module-owned commands live in `modules/<module>/bin`.
- Router runtime implementations live in `modules/<module>/router`.
- VPS runtime implementations live in `modules/<module>/vps`.
- Shared shell helpers live in `modules/shared/lib`.
- Module-owned deep dives live in `modules/<module>/docs`.
- Root `deploy.sh` and `verify.sh` are platform entrypoints and should remain at
  the repository root.
- The top-level `scripts/` directory is reserved for future cross-repo utilities
  without a clear module owner.
- Ansible deployment and verification live under `ansible/`; generated profile
  output under `ansible/out/` is gitignored local credential material.

## Checks

- Require at least **80% line coverage** for production code in the repository.
  Run `./tests/run-code-coverage.sh` for Python and Node, including files
  with zero hits. It checks the combined measured sources and the Traffic
  Intelligence and Console modules separately. Run `./tests/run-native-coverage.sh`
  for independent Ruby accounting, Go channel statistics and C DNS thresholds.
  Keep stricter module targets.
  See [scope and gaps](docs/testing.md#code-coverage) before quoting results.
  For runtimes without a line tracer require behavior fixtures and disclose
  the unmeasured surface. Never count source inspections as executed lines.
  Do not lower the threshold or exclude a failing source to pass a build.
  Keep this metric separate from the fraction of traffic attributed to apps.
- For per-client app changes verify the client key, lane, period and evidence
  type on desktop and mobile. Test both supported connection events and
  counters with no destination. No connection count implies measured bytes.

Prefer the narrowest check that proves the change. Useful safe checks:

```bash
./modules/secrets-management/bin/secret-scan
./tests/run-all.sh
bash -n verify.sh tests/run-all.sh tests/test-module-entrypoints.sh
sh -n modules/routing-core/router/firewall-start modules/routing-core/router/nat-start
```

For Ansible changes, run relevant syntax checks from `ansible/`, for example:

```bash
cd ansible
ansible-playbook --syntax-check playbooks/20-stealth-router.yml
ansible-playbook --syntax-check playbooks/21-channel-b-router.yml
ansible-playbook --syntax-check playbooks/22-channel-c-router.yml
ansible-playbook --syntax-check playbooks/99-verify.yml
```

After documentation changes that touch routing state, run:

```bash
rg '[@]wgc1|[O]UTPUT -j RC_VPN_ROUTE|[P]REROUTING -i br0 -j RC_VPN_ROUTE|server=/.*[@]wgc1' README*.md docs AGENTS.md CLAUDE.md
```

Any remaining matches must be explicitly legacy, retired, rollback-only, or
historical.

Live checks such as `./verify.sh --verbose`,
`./modules/ghostroute-health-monitor/bin/router-health-report`,
`./modules/traffic-observatory/bin/traffic-report today`, and
`cd ansible && ansible-playbook playbooks/99-verify.yml` may require network
access and live targets; run them only when appropriate for the task.

## Docs to Read

- `README.md` and `README-ru.md` for the top-level GhostRoute model.
- `SECURITY.md` for protected assets, secret handling, and recovery boundaries.
- `docs/operational-modules.md` for module ownership and public commands.
- `ansible/README.md` for deployment, Vault, generated profiles, and live
  verification.
- `docs/architecture.md`, `docs/channels.md`, and
  `docs/routing-policy-principles.md` for routing behavior.
- Relevant `modules/<module>/docs/` files before changing a module.

<!-- lean-ctx -->
## lean-ctx

Prefer lean-ctx MCP tools over native equivalents for token savings.
Full rules: @LEAN-CTX.md
<!-- /lean-ctx -->
