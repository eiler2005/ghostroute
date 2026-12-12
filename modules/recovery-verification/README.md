# Recovery & Verification Toolkit Module Overview

## Purpose

Recovery & Verification provides live invariant checks, incident triage and
controlled manual fallback procedures for Reality, VPS, DNS and routing drift.

## Features

- Platform health gate through root `./verify.sh`.
- Module-native verification implementation in `bin/verify.sh`.
- Static architecture/security audit through `bin/audit-fixes`.
  Its role metadata check applies to executable roles with `tasks/main.yml`;
  task-only collections such as router management are checked by their own tests.
- Manual cold fallback tooling for catastrophic Reality outage.
- Fixture tests for router health parsing and rendering.

## How It Works

`./verify.sh` is the top-level operator command. It delegates to the module
implementation, which reads router state through SSH, checks routing invariants
and prints a compact health summary by default.

## Architecture

- `bin/verify.sh` contains the verification implementation.
- `router/` contains manual fallback tooling installed to `/jffs/scripts`.
- `tests/` contains local fixture tests.

## Read-only / Mutating Contract

Verification is read-only. Fallback scripts are mutating and must be run only by
an operator after reading the relevant runbook.

## Router runtime rollback

The root shell deployment uses its staged `restore-last-good-runtime.sh`
helper to capture a private archive before replacing runtime files. It covers
the staged scripts, including collectors, monitor scripts and the two catalog
add-ons, along with their runtime environment files, managed DNS includes,
catalogs, sing-box configuration, generated rule sets and resolver settings.
Traffic history, client bundles, packages and controller state are outside
the archive. Keep archives private. The manifest records file hashes and
previously absent paths. Checksums detect damaged content but cannot establish
who created an archive. Only use trusted backups.

1. Obtain explicit authorization for the interruption. Follow the
   [emergency controller procedure](../routing-core/docs/emergency-egress.md#manual-return-and-incident-recovery)
   and confirm a normal, disarmed, idle controller. Check anyT before the change.
   Both capture and restore require the router Python runtime with `fcntl`
   and `tarfile`, and refuse a busy recovery lease or pending transition.
2. Select the reviewed archive. Run the installed
   `/jffs/scripts/restore-last-good-runtime.sh <bundle-path>` only on the
   intended router. Omitting the path selects the latest bundle. Check its
   source since Ansible also uses this directory.
3. Expect per-file replacement and service restarts. A failure can leave a
   partial rollback. The helper keeps newly introduced files and reports them
   for operator review. Older bundles, including Ansible bundles without this
   manifest, restore recognized files and report incomplete coverage. Either
   condition or a failed required step returns a nonzero exit status. Inspect
   remaining differences, including the version of the restored helper itself.
4. A zero exit only confirms the file and restart steps. Verify readiness
   separately on the control machine with `live-check --active-probe --deploy-gate`
   and `channel-anyt-check`. Confirm approved imports, current policy, both
   owned processes, persistent recovery and authenticated application probes
   before accepting the rollback.

## Public Commands

- `./verify.sh`
- `./verify.sh --verbose`
- `./modules/recovery-verification/bin/verify.sh`
- `./modules/recovery-verification/bin/audit-fixes`
- Runtime-only router fallback: `/jffs/scripts/emergency-enable-wgc1.sh`

## Runtime Storage & Artifacts

- Verification stdout.
- Router runtime state.
- Cold fallback state controlled by ASUS NVRAM and Merlin hooks.

## Dependencies On Other Modules

- Routing Core provides the runtime state being verified.
- Health Monitor supplies status summaries for incident workflows.
- DNS & Catalog Intelligence and Traffic Observatory provide supporting context.

## Failure Modes

- Reality/VPS path unavailable.
- Rule-set drift or missing cron hooks.
- WireGuard fallback unexpectedly active.
- IPv6, DNS or direct traffic leaks.

## Tests

- `./modules/recovery-verification/tests/test-router-health.sh`
- `./modules/recovery-verification/tests/test-audit-fixes.sh`
- `python3 tests/test-router-last-good.py` (offline capture and restore)
- `./tests/run-all.sh`
- Ansible `playbooks/99-verify.yml`

## Related Docs

- `modules/recovery-verification/docs/failure-modes.md`
- `docs/archive/roadmaps/architecture-improvement-roadmap-2026-04-26.md`
- `docs/adr/`
- `docs/troubleshooting.md`
- `modules/ghostroute-health-monitor/docs/stealth-monitor-runbook.md`
- `modules/routing-core/docs/channel-routing-operations.md`
