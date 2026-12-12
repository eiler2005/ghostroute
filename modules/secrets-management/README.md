# Secrets Management Module Overview

## Purpose

Secrets Management protects Vault values, generated artifacts, local reports and
public docs from accidental credential or production endpoint exposure.

## Features

- Vault bootstrap helper.
- Repo-specific secret scanner.
- Dry-run cleanup helper for stale local Vault backup files.
- Rules for local/private files and generated artifacts.
- Separate operator/Console router credentials and encrypted local recovery
  backups, with router-side report restrictions owned by Console.
- Public documentation placeholders for sensitive values.

## How It Works

Vault and local private directories hold real secrets. The scanner checks tracked
and untracked candidate files for real IPs, UUIDs, keys, VLESS URIs and known
production literals before commit/push.

The optional local list `secrets/private-scan-literals.txt` contains one
exact value per line. Keep it outside Git with owner-only permissions
(`0600`). The scanner rejects symbolic links and reports only the location
of a match. Without the list, including on fresh CI checkouts, the generic
rules and documentation checks still run. Never encode a deployment value
in the scanner or its fixtures, even in fragments. Use synthetic values
when testing the private rules.

This check covers files in the checkout. For a history review, scan all
reachable revisions separately with redacted output. Removing a value in a
new commit leaves earlier revisions intact.

## Architecture

- `bin/init-stealth-vault.sh` bootstraps Vault templates.
- `bin/secret-scan` performs repository hygiene checks.
- `bin/cleanup-vault-backups` lists or removes stale local Vault backup files.
- `.gitignore` keeps generated credentials and reports out of public history.

## Read-only / Mutating Contract

Scanning is read-only. Vault bootstrap and edits are local/private mutations.
Secrets must never be moved into tracked docs or module READMEs.

## Public Commands

- `./modules/secrets-management/bin/init-stealth-vault.sh`
- `./modules/secrets-management/bin/secret-scan`
- `./modules/secrets-management/bin/cleanup-vault-backups --dry-run`

## Runtime Storage & Artifacts

- `secrets/`
- `ansible/secrets/`
- `configs/private/`
- `docs/private/`
- `reports/`
- `ansible/out/clients*`
- `ansible/out/channel-amn/` (server/client lab credentials and imports)
- `ansible/out/console-router-access/` (generated report policy)

## Dependencies On Other Modules

- Client Profile Factory depends on Vault values.
- Reality SNI Rotation depends on private endpoint/SNI values.
- Traffic and DNS reports depend on local redacted device metadata.

## Failure Modes

- Real endpoint or port leaked into public docs.
- Generated QR/client artifact staged for git.
- Vault value referenced directly instead of through a placeholder.
- Scanner allowlist widened without review.
- Local Vault backup files accumulate in `ansible/secrets/` and obscure which
  copy is current.

## Tests

- `./modules/secrets-management/bin/secret-scan`
- `python3 modules/secrets-management/tests/test-secret-scan.py`
- `./tests/run-all.sh`

## Related Docs

- `modules/secrets-management/docs/secrets-management.md`
- `modules/secrets-management/docs/vault-offsite-backup.md`
- [Operator/Console router access](../../docs/console-router-ssh-access.md)
