# Changelog

All notable changes to this repository are documented here. The format is based
on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). This is a
single-operator platform without published release tags, so changes are grouped
by date under **Unreleased** as they land on `master`.

## [Unreleased]

### Fixed
- Console snapshot cleanup uses four indexed time ranges and deduplicates
  expired snapshot IDs in SQLite. Retention and the latest snapshot stay intact.
- The collector queue now returns the completed job's result to the scheduler.
  Successful full runs no longer incur an extra full interval of idle time.

### Added
- [Traffic Intelligence](docs/traffic-publication.md) publishes LAN quality
  from a separate five-minute VPS reader. The full collector verifies the
  Moscow day boundary and schedules SQLite maintenance off peak. Indexed
  expiry and read model updates keep rolling retention independent of that window.
- Release views include application coverage over all measured bytes,
  processing time and version comparisons. The private catalog report
  separates transports and shows sensitivity to the largest identifiable
  connection. Behavioral UDP observations never raise confirmed coverage.
- The full collector reports stage durations and counts successful work
  toward its interval. Hourly traffic updates commit atomically. Replaying
  unchanged route evidence preserves existing rows across all five layers.
- [Release Quality](docs/release-quality.md) reports integrity, name and
  application coverage separately in Console and the CLI. Verified slots
  feed weighted history and local drop warnings. Catalog gap reports now
  identify partial observation. Application totals include devices and
  destinations beyond the displayed page.
- Hermes outer Caddy supports additional app-owned **exact-SNI web routes**
  (`caddy_l4_extra_web_routes`). `13-hermes-app-web-route.yml` derives the
  Career Copilot gateway route from `/opt/career-copilot/.env` (`CC_PUBLIC_HOST`,
  `CC_GATEWAY_PORT`) with shape, collision and port assertions; the existing
  digest route and the Reality default route render unchanged.
- Owned **Hermes** managed-egress backend and a Channel A/B/C egress switcher
  (`managed-egress-mode`) behind the stable `reality-out` contract.
- Independent **Channel D** managed-egress selector (`reality-out-d`) with
  operator command parity (`managed-egress-mode --channel d`,
  `live-check channel-d`, `managed-egress-check` Channel D reporting).
- **`egress-backend-health`** read-only tool: role-only backend bank resolved
  from Vault, router-side TCP/TLS probes plus application canaries through the
  active managed SOCKS path, with a mock-driven fixture test.
- Product and contributor docs: `docs/prd.md`, `docs/testing.md`,
  `docs/repo-presentation-roadmap.md`; `CODE_OF_CONDUCT.md`, `CODEOWNERS`,
  `.editorconfig`, issue/PR templates and Dependabot config.
- README "Engineering Highlights" section and a Mermaid architecture diagram.

### Changed
- Sample DNS and route evidence into private RAM windows every five minutes.
  Import traffic facts and evidence from one router poll per full collection.
  Limit Console history to 14 days with shorter raw retention and preserve
  only daily client totals for up to 31 days for monthly budgeting. Run
  SQLite maintenance on the full writer every two weeks.
- Keep the five-minute LAN flow window in bounded RAM. Both deployment paths
  install the readers and rollup dependencies. Console accepts the two fixed
  RAM reads and rejects the retired disk reads.
- Verify C and D listener identity during TLS checks. Keep authenticated anyT
  application checks in the release procedure.
- Serialize Console collection and keep published sessions available during
  rebuilds. Compare traffic totals per UTC bucket across the retained overlap
  and report older lane buckets separately.
- Start a fresh accounting period from saved per-source counters. Filter
  earlier observations before publication and retain reviewed decisions,
  alarm identities and operator settings during an authorized reset.
- Interpret live event timestamps in the router's timezone when no explicit
  offset is present. Retry the initial Console health request during startup.
- Refined the Telegram managed-domain and static-CIDR coverage.
- Refreshed the contributor review gate and repository conventions framing.

### Security
- Document recovery verification, review criteria for post-quantum TLS
  authentication, and deferred work on automation privileges.
- Require preverified SSH host keys in Ansible and Console, including older
  Console rollback images. Retire SHA-1 SSH signature allowances from router
  management profiles and verify hybrid-only KEX on both stock VPS listeners.
- Record the Tailscale 1.106.4 upgrade and observed ML-KEM-768 hybrid
  handshakes from the operator Mac to the router and both managed VPS nodes.
- Preserve the digest-pinned anyT and Amn engines during deployment. Block
  startup when strict policy files are missing, and validate staged policy
  before replacing a listener. Block generation of retired B home imports.
- Validate the name, trust chain and key pair before renewing C/D TLS, then
  check the running listener and restore the previous pair if verification fails.
- Recorded [the post-quantum rollout decision](docs/adr/0012-separate-post-quantum-transport-and-identity.md),
  with distinct gates for hybrid key exchange, certificate validation and
  composite SSH authentication. Strict REALITY and TLS run in the verified
  channels, and dedicated SSH paths cover ASUS, both VPS roles and the
  Channel M reverse tunnel. Public WebPKI signatures remain classical.
- Published a [current acceptance matrix](docs/post-quantum-status.md) and
  [Mac Tailscale upgrade plan](docs/tailscale-mac-pq-upgrade.md). Existing
  profile compatibility and cold WireGuard boundaries are unchanged.
- Introduced a policy keeping role-to-country/provider metadata in a gitignored
  `docs/private/` note and Vault only; tooling output stays role-only and
  sanitized.

[Unreleased]: https://github.com/eiler2005/ghostroute/commits/master
