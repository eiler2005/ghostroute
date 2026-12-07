# Router SSH access and recovery

Ansible and the router health scripts require a preverified SSH host key. The
health scripts use the operator's `~/.ssh/known_hosts` unless
`SSH_KNOWN_HOSTS_FILE` points to the managed pin file. Provision the pin for
each direct destination and bastion via a trusted session or console before
switching routes. Keep trust files on persistent storage. The operator
profiles use OpenSSH's current signature defaults, including RSA/SHA-2 where
supported by the peer.

The approved operator Mac reaches the router's Dropbear server over Tailscale.
The Mac pins the router's host key and authenticates with its operator key.
Direct LAN SSH and the approved bastions provide recovery. The WAN source
list also covers the Console collector, which uses its own restricted key.

![Operator and Console SSH paths and outbound Merlin syslog](assets/diagrams/ghostroute-management-en.png)

| When | Path to firmware SSH |
|---|---|
| Daily administration | Enable Tailscale on the operator Mac and use its pinned private router SSH profile. |
| Tailscale or Entware is down at home | Use the pinned LAN profile from home Ethernet or Wi-Fi. |
| Remote recovery | `ssh ghostroute-router` uses the restricted bastion on `hermes_vps`. The independent `ssh ghostroute-router-backup` uses the dedicated public listener on `primary_vps` without Tailscale. Test it from the network where recovery is needed. |

[Editable diagram in English](assets/diagrams/ghostroute-platform-en.html#management) · [Схема на русском](assets/diagrams/ghostroute-management-ru.png)

## Router security settings

The router runs Merlin with AiProtection and Two-Way IPS enabled. UPnP/NAT-PMP
and SSH password login are disabled. After changing port mapping, test the
actual sync peer and any service that previously requested a dynamic mapping.
[Firmware and package versions](runtime-inventory.md#router-management-baseline-reviewed-on-2026-11-27)

### Reviewing a suspected login

Merlin sends native syslog over UDP inside Tailscale. The VPS firewall and
dedicated rsyslog receiver accept the router's private sender address. The
root-only archive is `/var/log/praefectus-router-syslog/router.log`, rotated
daily and retained for up to 30 days.

1. Check the time range in the active and rotated files. Match successful
   Dropbear logins to an operator session or a scheduled Console report.
2. Compare failed logins with the router's firewall counters and AiProtection
   history. Packets dropped before authentication never reach Dropbear. Firewall
   counters can reset on reload. AiProtection entries reach the archive when
   Merlin emits them to syslog.
3. After a change or rotation, send a unique, harmless `logger` marker from
   the router. Confirm the new marker in the active file and an earlier marker
   in the rotated file. UDP can lose messages. Record gaps and investigation
   results privately. [Archive commands and scheduled VPS audits](https://github.com/eiler2005/praefectus-ai/blob/main/docs/runbooks/security-audit.md)

## Bastion keys and forwarding

The bastion account has no shell, agent forwarding, TTY or reverse forwarding.
`PermitOpen` and authorized-key restrictions permit only the router SSH
destination. The existing bastion-host administration key and router key must
be distinct. The bastion receives a public key only; router and workstation
private keys are not copied to the bastion. Bastion-host SSH requires public
keys, with password and keyboard-interactive authentication disabled.

This provisioning rule does not remove credentials previously installed for
the Console collector or another service. Separate them with the
[Console router credential migration](console-router-ssh-access.md): the Mac
operator key remains administrative, while the dedicated Console key is forced
through the router report allowlist. A source allow list does not make a
privileged collector key read-only. Revoke the legacy shared key and remove its
server copies only after proving both new identities and all required callers.

## Sources and private artifacts

Tracked templates, tests and playbooks contain no real endpoints or accounts.
The `vault_router_management_*` inputs and verified host-key pins are stored in
the existing gitignored encrypted Vault. The decryption credential and private
key files remain local and must not enter Git.

`26-router-management-access.yml` renders a private `ssh_config`, pinned
`known_hosts`, and `secrets/router-management.env`. The local SSH configuration
includes a generic `~/.ssh/ghostroute-management.conf` link. To select the
`hermes_vps` bastion explicitly, use the following command.

```sh
ssh ghostroute-router
```

If the original Hermes address is unreachable but a separately verified
address reaches the same SSH server, set
`vault_router_management_hermes_dial_host` to the reachable address and
`vault_router_management_hermes_host_key_alias` to the exact existing
`known_hosts` lookup token. Use the existing bracketed token for a
non-default port. Confirm the already pinned key over an independent trusted
route before making this change. Do not fetch a replacement pin from the
unverified address. The override applies only to the client jump profile
and does not change the router destination, VPS services, or firewall.
Verify both router profiles with fresh connections before publishing.

### Composite signature bastion

The optional parallel Hermes service uses Portable OpenSSH 10.6p2, not the
distribution SSH server. It listens only on loopback and accepts only
`mlkem768x25519-sha256` and `ssh-mldsa44-ed25519` for host and
user signatures. It cannot provide a shell, accept a password, or forward
anywhere except the existing ASUS management endpoint. Connect to it via
the pre-existing pinned administrative transport. The outer transport
and the firmware SSH hop each keep their own cryptographic policies.

The Mac's private profile uses the new portable client for the composite
hop and the system client for the final firmware hop.

```sh
/usr/bin/ssh -F ~/.ssh/ghostroute-composite/router.conf \
  ghostroute-router-composite true
```

For rollout, verify the upstream OpenSSH archive's published signature and
checksum. Build with PAM for the target VPS distribution in an isolated
environment. Stage the daemon and its session and authentication helpers
under a separate, root-owned prefix. The
`composite_bastion_sshd_config.j2` and
`ghostroute-composite-bastion.service` templates are in the
`router_management` role. Generate separate host and client keys.
Enroll only the new client public key, restricted to the same forwarding
target. Retrieve the new host public key over the existing pinned connection.

Before enabling the unit at boot, validate with `sshd -t`, prove a command
through the new route, and verify both established management routes.
Test a classical key exchange, host signature, and an enrolled classical
user key on a separately scoped test listener. All three must be rejected.
To roll back, use an established management route and disable the
`ghostroute-composite-bastion.service` unit. Do not remove the existing
host pins, edit the stock SSH daemon, or add public firewall rules for
the loopback listener.
[OpenSSH release notes and checksums](https://www.openssh.org/releasenotes.html)

The primary VPS has a separate operator listener using the same composite
signature and ML-KEM policy. If the private inventory address does not
respond, the existing inventory SSH address is a valid alternate only after
the pre-existing host pin authenticates and the operator account is verified.
A working backup transit listener is not proof that operator SSH is reachable.
The alternative address does not authorize changing firewall rules or
replacing a host key.

The private Mac profile uses the portable client for the authenticated inner
session. The existing pinned administrative path carries the loopback
connection. It remains a separate classical-signature recovery path.

```sh
~/.ssh/ghostroute-composite/ssh -F ~/.ssh/ghostroute-composite/primary.conf \
  ghostroute-primary-composite 'sudo -n true'
```

The primary VPS uses `ghostroute-composite-primary@admin.service` and
the `composite_primary_sshd_config.j2` template. The admin instance
disables all forwarding. Channel M uses a separate instance, host key
and authorized key with no shell or terminal and exactly one allowed
reverse listener. To roll back, use the existing pinned stock SSH or web
console and stop only the affected instance. Keep the primary VPS
backup transit listener untouched.

### ASUS on-demand composite SSH

The ASUS configuration runs a separate OpenSSH 10.6p2 instance from Entware
on demand, over standard input and output of an already authenticated
firmware SSH session. It does not open a port or replace Dropbear. The
portable client authenticates the ASUS host and operator with
`ssh-mldsa44-ed25519` and uses only `mlkem768x25519-sha256` for
the inner connection. The stock firmware connection remains independently
usable for recovery.

```sh
~/.ssh/ghostroute-composite/ssh -F ~/.ssh/ghostroute-composite/asus.conf \
  ghostroute-asus-composite true
```

Verify the upstream archive and build the ARM64 server and its session and
authentication helpers with the upstream `rlimit` sandbox and
privilege separation. The tested firmware rejected seccomp filters and
native poll at a zero descriptor limit. Select worked under the same limit,
so the build uses upstream's select-backed poll compatibility code. When
cross-configuring, override the probe's pessimistic answer only for the
tested firmware environment. Apply
[the narrow shadow-field compatibility patch](../modules/routing-core/router/openssh-asus-shadow-zero.patch)
only to this key-only build. It treats the firmware's zero expiry field as
unset and leaves positive expiry dates and password-lock markers in force.
It does not edit `/etc/shadow` or existing firmware account entries.
[shadow(5) on zero expiry](https://man7.org/linux/man-pages/man5/shadow.5.html)

The [launcher](../modules/routing-core/router/router-composite-ssh) checks
the persistent files against the installation manifest and restores the
dedicated unprivileged separation identity if absent. It publishes only
the verified composite public key under the existing operator's secure home,
separately from the firmware key file. The SSH daemon retains strict mode
checks and denies forwarding. If the disk or a required file is missing
or altered, the new profile fails without falling back to classic signatures.

Validate a real authenticated shell command through the pinned profile.
Separately reject classical key exchange, host signature, and user key on
the pilot while verifying that the primary and independent firmware paths
still work. Roll back using either established firmware path and remove only
the composite launcher, private profile, and dedicated key file.

An optional independent management path uses `primary_vps`. After its host key
and fixed source are verified, set `vault_router_management_backup_enabled` in
the private Vault, choose a separate unused high port in
`vault_router_management_backup_ssh_port`, and run
`27-router-management-backup.yml`. It installs a dedicated SSH listener with
only the forwarding account allowed, leaving the host's administrative SSH port
and its source firewall rules intact. The existing trusted host identity is
pinned for the new port; no new unverified identity is accepted. It proves a
fresh end-to-end session before
retiring that server's SSH rollback timer. Its explicit operator command is:

```sh
ssh ghostroute-router-backup
```

The first alias continues to use `hermes_vps`. The backup connects directly
through `primary_vps` and does not depend on the first bastion. There is no
automatic SSH fallback or change to managed/sensitive traffic exits. Both paths
use the workstation's router key; only its bastion public key is installed on
the forwarding accounts. Store both server host-key pins privately. A backup
must be tested from the intended external network: carrier filtering can make
one VPS unreachable even when its SSH service and router path are healthy.
An explicitly supplied `router_management_proof_config` may use a trusted
temporary transport during setup; this does not prove direct independence.
Record that limitation privately and separately test the published direct alias.
The dedicated service and its single IPv4 firewall rule have their own timed
rollback. That rollback closes the new listener if setup proof fails; it does
not open or replace administrative SSH rules. Passwords, root login and session
channels are disabled on the dedicated listener; only forwarding to router SSH
is accepted.

The host firewall and the provider's cloud firewall are separate gates. A
running listener plus an OS allow rule is insufficient when the cloud firewall
still drops that port. Review a provider-side rule for the dedicated TCP port,
scope it to the intended server, and preserve existing administrative SSH
source restrictions. Do not inherit a provider wizard's default unrestricted
administrative SSH or additional protocol rules. Keep cloud resource identifiers
and console links in ignored operator records. The playbook manages the host
listener/firewall, not provider-specific cloud objects.

Test the published backup alias without an intermediate primary bastion and
verify that ordinary administrative accounts are rejected on the dedicated
listener. A successful test through a temporary transit host proves server
configuration, but not an independent recovery path. Retire both host rollback
timers only after fresh-session proof. Site egress does not switch when the
operator chooses another management alias.

Project health/deploy helpers load the private environment automatically. They
use the bastion only for the remote endpoint; home LAN selection stays direct.
SCP inherits the same SSH options. Router Ansible inventory resolves the remote
endpoint and bastion arguments from Vault when management mode is enabled.
With management mode disabled, supply the LAN host in Vault or `ROUTER_LAN`.

Strict host-key checking uses pins obtained through an existing verified access
path. Do not replace it with `StrictHostKeyChecking=no` or trust a fresh network
key scan as independent identity verification. Do not enable agent forwarding.

The generated operator profile accepts only hybrid KEX for both bastion
and router hops. The isolated backup daemon also enforces hybrid KEX
and rejects a classical-only client. Use the narrow
`29-backup-ssh-strict-kex.yml` playbook on the existing backup service.
It preserves the main administrative SSH daemon, proves fresh access
before and after changing the isolated service, and restores the
previous configuration if proof fails. Host and user signatures are
separate from KEX. The installed Dropbear and VPS daemons do not
negotiate the final `ssh-mldsa44-ed25519` signature algorithm.
The portable 10.6p2 build negotiated a hybrid host signature in an isolated
loopback test on the VPS. The temporary server then rejected the locked
account, so that test does not qualify composite user authentication or
authorize replacing the stock daemon. Keep the firmware recovery server
independent of packages on Entware.

## Safe migration

### Stage private Tailscale administration

Use `vault_router_management_tailnet_admin_source` to add the registered Mac's
private Tailscale IPv4 as a single `/32`. The guard permits new IPv4
connections from that source to the router's SSH port on `tailscale0`.
It permits replies to established IPv4 flows and drops other inbound traffic
and forwarding from that interface. Outbound private syslog is independent
of the administrative allowlist.
IPv6 ingress and forwarding on `tailscale0` are blocked. The approved LAN and
bastion routes provide independent recovery.

The router supervisor registers `TailscaleWatchdog` every two minutes. If
`tailscaled` is absent, the watchdog calls the existing Entware init script.
It preserves the registered node and defers while storage I/O is congested or
memory is low. It leaves a running daemon alone even if a peer is offline.
For intentional maintenance, create `/jffs/scripts/tailscale-watchdog.disabled`
before stopping the daemon. Remove the marker when maintenance is complete.
Verify both the watchdog's cron entry and a fresh tailnet session after work.

For an ARM64 Tailscale update while Entware is behind the vendor release, verify
the official archive and stage both executables in a versioned directory on the
Entware volume. Keep the existing init script, daemon arguments, state file and
local control socket. Some upstream builds use a different default socket.
Verify that their CLI can read the existing node before switching both binaries.
Keep an encrypted backup of state and a rollback to the original binaries.
Suspend the watchdog only during the switch and use independent firmware SSH
throughout. Verify the same node identity and fresh tailnet connectivity after
the update. The Entware package database may still show the older package;
check the version of the active CLI and daemon and recheck after package updates.

Tailscale uses hybrid device-to-device handshakes when both endpoints run
compatible versions from 1.106 onward. This is separate from SSH key exchange,
SSH host signatures and Tailscale control-plane cryptography. Verify both
endpoints' versions and a fresh application or tailnet probe.
[Tailscale post-quantum cryptography](https://tailscale.com/docs/concepts/post-quantum-cryptography)

Enroll with Tailscale Shields Up enabled. This policy assumes the router is
a regular tailnet node with no subnet or exit routes. Verify the live IPv4
and IPv6 filters and the `firewall-start` hook before switching Tailscale
to `--netfilter-mode=off` so its own chains cannot precede the router guard.
Then disable Shields Up and test a fresh SSH session using the router host
key pinned through LAN. Restore Shields Up if verification fails.
Keep the private Tailscale SSH profile in the operator Mac's local configuration.
Repeat that check from a second network and verify denial from another
tailnet device before changing the WAN source policy.

Closing direct WAN SSH also affects the Console collector and any bastion that
forwards to the router WAN address. Move and verify those dependencies before
retiring the existing rules. Keep an independent recovery route until the
operator verifies and accepts its replacement.

The operator must authorize deployment. Before applying the migration:

1. Back up encrypted Vault, existing SSH configuration and router hooks.
2. Check that separate bastion/router keys already authenticate and that server
   host-key pins are trusted. Inventory all required management callers.
3. Record approved `/32` source addresses in Vault. Do not allow a dynamic
   workstation network or a broad public subnet merely for convenience.
4. Run the local checks below and retain a local/out-of-band recovery path.

```sh
bash tests/test-router-management-access.sh
bash tests/test-router-access-selection.sh
cd ansible
ansible-playbook --syntax-check playbooks/26-router-management-access.yml
ansible-playbook playbooks/26-router-management-access.yml
```

The playbook stages local files, arms a bastion SSH rollback, creates the
forwarding-only account and proves a fresh Mac -> bastion -> router session
before restricting the router. A separate router management-only rollback is
armed before applying the source guard. Fresh-session proof confirms the guard,
then the private workstation environment and SSH alias are published. Routers
use the existing firmware SSH daemon. LAN and WAN recovery operate independently
of Entware. Private SSH also needs the Entware Tailscale service.

`router-management-ssh` builds an unreferenced chain before switching the INPUT
jump, alternates its two owned chains on refresh, and never flushes other
firewall chains. The guard is reapplied by `firewall-start`; manual late rules
would not provide the same persistence. IPv6 must remain disabled for this
IPv4-only management policy. A healthy default mode remains unchanged when
management is not enabled.

After deployment, check fresh bastion and collector sessions, the intended LAN
path, and a rejected connection from an independent unapproved internet source.
Compare proxy listeners, routing config and DNS before/after. Confirm local
Ansible inventory, `verify.sh` and health reports use the new path. Refresh
private backups and any opted-in JFFS recovery snapshot. A true reboot check is
separate and needs independent internet and an operator nearby.

## Recovery and residual risk

For a router guard rollback, open a trusted LAN session first. If private
Tailscale administration is enabled, set Shields Up from that session and
verify new inbound tailnet SSH is blocked. Review the WAN policy that Merlin
will restore. To disable the router guard from the LAN session, run the command below.

```sh
/jffs/scripts/router-management-ssh disable
```

This restores the prior Merlin-controlled SSH exposure and disables the private
guard configuration. Correct the Vault setting before another deployment. Keep
the timed rollback armed until a fresh session has succeeded. The bastion also
keeps a private SSH configuration backup and validates `sshd` before reload.

Source restrictions reduce exposure; they do not eliminate private-key theft,
compromise of an approved VPS, firmware vulnerabilities or attacks on the
separate public proxy services. Update both systems and review authorized keys.
An inaccessible bastion does not silently widen the router allow list.
Existing bastion `AllowUsers` entries are preserved. Where such a list exists,
the restricted account is appended; a host without a list is not converted to
one that accidentally excludes its administrators.

For USB migration, see the
[normal-storage replacement procedure](../modules/recovery-verification/docs/usb-replacement.md).
