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

The router and VPS watchdogs require three failed proxy checks in one run,
with five seconds between attempts, before retiring a stale reverse SSH
session. An HTTP response confirms proxy reachability for that run. If the
router cannot run the remote check over its management SSH connection, it
retains the reverse session. The VPS rechecks listener ownership before
closing the session. An absent router tunnel is started as soon as its
prerequisites are ready.

See the [scoped Ansible procedure](../ansible/README.md#scoped-watchdog-and-traffic-scheduling-updates)
for updating the two watchdog scripts and restoring their saved copies.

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
proxy without sending messages or changing application data.

The optional `vault_channel_m_reverse_composite` setting moves the reverse
forward to a separate OpenSSH listener. It requires the strict bootstrap to
remain enabled and uses a distinct router-generated composite identity and a
separately pinned composite host key. The listener binds to loopback,
requires `mlkem768x25519-sha256` and `ssh-mldsa44-ed25519` for both
signatures, and permits only the existing reverse bind on the application
bridge. It cannot provide a shell, local forwarding, or another reverse
listener. The existing pinned SSH transport carries the connection to
loopback and remains the transport for scoped health checks. Its signatures
are separate from the signatures on the reverse tunnel.

Before switching, use an isolated loopback reverse port and verify
authenticated HTTPS on it. Do not assign the pilot endpoint to the
application. After the switch, verify the existing application environment
with its unchanged proxy and confirm that the supervisor identifies the
actual `-R` process, not its bootstrap connection. There is no automatic
fallback to the old tunnel when composite mode is enabled. To roll back,
explicitly restore the previous strict-KEX configuration and verify
authenticated HTTPS before disabling the composite service.

See [routing policy principles](routing-policy-principles.md),
[channel boundaries](channels.md) and the
[egress qualification rule](../modules/ghostroute-health-monitor/docs/egress-qualification.md).

For public HTTPS recovery, probe from an already allowed external source
and compare against a working listener at the same WAN address. Confirm
that a SYN reaches the router before changing NAT or the local firewall.
If the control arrives and M does not, investigate the specific port on
the upstream path. Do not move a shared ingress hostname or broaden the
allowlist as a diagnostic shortcut. When TCP is restored, verify the live
certificate, strict hybrid and classical-only refusal, then exercise the
authenticated application path. Keep the separately verified reverse
tunnel intact. [Current acceptance](post-quantum-status.md)
