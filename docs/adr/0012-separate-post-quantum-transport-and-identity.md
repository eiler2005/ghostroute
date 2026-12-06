# ADR-0012 — Separate post-quantum transport and identity

Status — accepted, 6 December 2026.

## Context

Recorded encrypted traffic, active peer impersonation and connection
downgrade are different threats. A hybrid key exchange does not change
the public key or signature in a certificate. An issued profile is also
a compatibility contract, including its endpoint, transport and trust
settings.

## Decision

- Require TLS 1.3 with hybrid X25519MLKEM768 on the verified REALITY
  paths and TLS channel listeners. Qualify an authenticated application
  request and explicitly reject a classical-only offer. Do not treat
  ordinary TLS to the front site as a REALITY application test.
- Keep server identity verification mandatory. SSH management and the
  Channel M reverse tunnel use composite host and client signatures on
  their dedicated paths. Existing pinned bootstrap and recovery paths
  remain independently usable. Public X.509 identities still use
  classical signatures and remain a separate migration.
- Preserve issued profiles wherever their trust contract permits it.
  Certificate renewal needs no new QR when hostname, transport, port,
  credentials and compatible trust remain unchanged and no incompatible
  certificate or public-key pin is embedded. B and the old Snell
  successor were approved exceptions requiring new imports. Preserve all
  eight anyT identities and the Amn AWG 3.1 imports. AWG PSK and REALITY
  identity pins are not public WebPKI.
- Do not widen the public M source allowlist to recover service. Its
  HTTPS listener and its independently working reverse tunnel have
  separate acceptance criteria. Leave cold WireGuard inactive.

## Consequences

New hybrid sessions reduce the risk of future passive decryption as
long as the hybrid construction and at least one key-exchange component
remain secure. They do not retroactively protect old sessions and do not
prevent a future attacker that can forge a trusted classical identity
from impersonating a server in a new connection. P-384 and ECDSA with
SHA-384 are not post-quantum signatures. Endpoint compromise and
availability failures are outside this cryptographic control.

Evaluate public post-quantum authentication once a trusted issuance path
and deployed clients support it. Qualify an unchanged profile and a
wrong-identity rejection before rolling out, and recheck the full actual
chain after renewal. Never turn off certificate validation to preserve a QR.

[Rollout plan](../post-quantum-migration.md) ·
[Acceptance and remaining work](../post-quantum-status.md) ·
[Chrome's public authentication direction](https://blog.google/security/keeping-https-connections-safe-in-chrome/)
