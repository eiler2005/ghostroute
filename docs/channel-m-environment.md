# Channel M: Regional Service Policy

Channel M isolates applications that require an approved country or region of
egress. It is separate from the managed client channels and is not their failover.

## Public contract

- Scope is selected service traffic, including the application's required API
  and content endpoints.
- The operator approves the regional egress and verifies application behavior
  before assigning traffic to it.
- Credentials, application names, geography, infrastructure mapping and detailed
  recovery steps remain in private operator configuration and recovery material.
- Channel M keeps independent policy and recovery ownership. It must not take
  over Channel A/B/C/D routing, LAN/Wi-Fi classification or shared DNS.
- A service-path failure is reported as degraded; it does not authorize an
  unqualified egress change or a change to unrelated client routes.

## Verification and recovery

Verify the selected application's actual requests and required content against
the approved regional policy. Listener availability alone is not application
acceptance. Preserve the existing channel contracts when performing scoped
recovery, and record deployment-specific evidence only in ignored local reports.

The private operator runbook owns exact commands, resource identities and
credentials. Public source-level interfaces retain compatibility; this overview
does not rename runtime fields or migrate client profiles.

The reverse SSH client can enforce hybrid-only key exchange independently
of public HTTPS. Verify the ARM64 OpenSSH client against the package index
before staging it, convert the existing reverse identity on the router, and
pin the VPS host key from an independently trusted management connection.
Set `vault_channel_m_reverse_strict_kex` only after a parallel SSH probe
negotiates an allowed hybrid and authenticates. The strict client rejects
classical-only KEX and does not fall back to the firmware client. Verify
authenticated HTTPS through the existing reverse listener after replacement.
The running application environment can also be probed using its configured
proxy without sending messages or changing application data. The host signature
and the client identity remain Ed25519.

See [routing policy principles](routing-policy-principles.md),
[channel boundaries](channels.md) and the
[egress qualification rule](../modules/ghostroute-health-monitor/docs/egress-qualification.md).
