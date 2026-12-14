# Replacing the Entware USB volume

The main storage mode uses writable Linux ext4 USB for Entware programs,
`/opt/etc` and persistent service directories. The
[read-only recovery bridge](readonly-entware-boot-recovery.md) is temporary;
disable it only after a replacement is verified. Router management SSH runs
from firmware/JFFS. The Tailscale client is installed on Entware. Before
disconnecting USB, open a fresh SSH session through LAN or an approved WAN
bastion and keep it available. [Management and recovery paths](../../../docs/router-management-access.md)

## Active filesystem errors

Compare the mounted volume's EXT4 error count and last error time across a
sampling interval. A quiet counter after moving LAN detail to RAM does not
establish filesystem integrity or the cause of the damage. Keep the retired
`/opt/var/log/router_configuration/lan-flow-facts.tsv` out of diagnostics,
backup, restore and rollback. Avoid opening, inspecting metadata, renaming or
deleting a known damaged file. Avoid recursive scans of its directory.

**Before interruption**, verify a known-good encrypted backup on a separate
machine. Check the archive checksum, decrypt it privately and verify that the
expected files can be read under the documented restore paths. Include the
latest live configuration and the anyT server identity, probe credential,
approved imports and private approval manifest. A client-only ZIP cannot
restore the server. If the backup is incomplete, preserve the original media
and resolve the missing recovery material before a destructive repair.

Record the last successful Console import. The
[LAN detail window](../../traffic-observatory/README.md#lan-detail-in-ram)
is volatile in both modes. During temporary read-only recovery, counter
histories, published rollups and the isolated-channel spool also live in RAM.
Preserve any required healthy state privately before shutdown. The bridge
still uses USB binaries, so removing that device interrupts service.

Obtain explicit approval for the maintenance window, including anyT and
other affected channels. Check the
executables, open files and mapped libraries on the target volume. Shared DNS,
proxy engines, logging and management tools can all keep it busy. Pausing
anyT alone does not release a shared volume. Verify independent firmware
SSH over LAN or the approved bastion before stopping any service. Preserve
the emergency controller's selected profile, latch and ownership. If a
transition is running, defer maintenance until the owner completes it.
Confirm independent management access and complete the
[anyT maintenance checks](../../routing-core/docs/channel-anytls-lab.md#maintenance-acceptance-checklist)
before and after storage work. Verify the current policy, both owned processes,
enabled marker, cron, boot and firewall recovery, authenticated application
probes and all eight unchanged client imports. Never regenerate identities
during recovery.

**Offline check.** Stop applications, scheduled jobs and watchdogs using the
volume during the approved window. Release bind mounts and confirm that the
identified filesystem is unmounted everywhere, including after connecting
it to a maintenance host. If it is busy, stop and identify the remaining
owner. Follow the [e2fsck manual](https://man7.org/linux/man-pages/man8/e2fsck.8.html)
for an offline assessment. For a check without repairs, use `e2fsck -fn`
on the confirmed unmounted filesystem. Record the exit status and findings
privately. A mounted check cannot establish filesystem integrity. If the
check reports damage, obtain a separate repair or replacement decision.
Preserve the original media and prefer a separate
recovery copy for repairs. Check power, USB connections and device health
before returning storage to service. Confirm writable mounts and compare EXT4
error counters again after normal sampling resumes.

## Emergency DNS mode until USB replacement

**Keep the router powered and the USB connected.** This temporary measure
lasts for the current boot. Use it when Entware still runs, ext4 has become
read-only and the firmware resolver cannot reopen its query log. Wi-Fi clients
can stay associated while DNS and new DHCP leases fail. A working HTTPS
request from the router alone does not test the resolver used by clients.

### Recognise the failure

1. Keep a working management session and independent internet access.
   Check for I/O errors, an aborted journal and a read-only mount. A device
   can reject writes even when its block-level read-only flag is clear.
   Leave the filesystem read-only and follow the offline checks above.
2. Verify the configured log path and a successful `dnsmasq --test`. Look
   for a failure opening the log on a read-only filesystem at service startup.
   Check both the listener and DNS replies on loopback and the LAN address.
3. Check the [boot recovery helper](readonly-entware-boot-recovery.md)
   separately. Its status describes directory mounts and boot preparation.
   A single writable log can coexist with a disabled helper.

### Scope of the live workaround

The operator mounts a private 12 MiB tmpfs at
`/tmp/ghostroute-dns-rescue` and bind-mounts its regular `dnsmasq.log`
over the existing regular file at `/opt/var/log/dnsmasq.log`. Verify the
original owner and permissions, exclude symlinks, check memory headroom,
and verify that the bind is writable before starting the missing resolver
through firmware. The original file stays on USB. DNS policy, service
configuration, USB mount flags and the other log paths stay unchanged.

A temporary shell process in that private directory checks the mounts and
file size once a minute. At 6 MiB it truncates only the RAM log in place.
The open writer uses append mode. The size cap limits RAM use even if the
process exits. A full RAM volume can still interrupt logging. The process,
mounts and log disappear on reboot. This containment is operator-managed
and has no startup hook in this mode.

### Check service and data separately

- Confirm the underlying ext4 mount remains read-only. Check both tmpfs
  mounts in `/proc/mounts`, verify the same inode through both log paths,
  and check that `rotate.pid` still identifies the expected process.
  Verify new queries and replies without exporting client or domain details.
- Check direct and managed DNS, HTTPS, and the protected anyT gate. Verify
  browsing and DHCP from a home client when available. Repeat after the
  hour changes. The hourly `DomainAutoAdd` job can request a resolver
  restart even if renaming a mounted log fails. Running that job manually
  can change policy.
- Check the latest LAN and DNS sample times separately from counter history,
  rollups, isolated-channel data and the last successful Console import.
  A fresh RAM window can coexist with stale USB history. Treat unobserved
  intervals as gaps and exclude the incident from release qualification.

### Exit during approved maintenance

Follow the [preparation](#preparation) and [migration](#migration) steps
below. After the service owners and scheduled jobs release the volume,
create the `stop` marker in the private rescue directory. Allow one check
interval and verify the size guard has exited. Release the file bind before
its tmpfs. Never detach either mount under a live writer. Preserve the old
media. On the replacement verify normal log rotation, a new scheduled
counter snapshot and a successful Console import in addition to the DNS,
channel and reboot checks. Keep the missing history marked as unavailable.

## Preparation

- Obtain explicit approval to erase the identified replacement device. Verify
  its removable-device identity, capacity and a write/readback sample. macOS
  HFS/exFAT is not the final Entware filesystem.
- Verify the complete portable Entware backup checksum and archive paths. Keep
  an up-to-date JFFS + live `/opt/etc` + resolver-cache overlay, encrypted Vault,
  package/cron/mount inventory and the recovery seed on the control machine.
- A readable old USB may contain stale configuration under RAM bind mounts.
  The latest live overlay must supersede the base volume archive.
- Keep old media and backups intact until the replacement passes a real boot.
- Confirm independent internet, an operator at the router, and a fresh SSH
  management session. A router with one USB port needs a controlled interruption
  while the old device is removed and the new one inserted.

## Migration

1. Capture the final live overlay and inventory. Stop Entware applications and
   their owned watchdogs before unmounting. Keep firmware SSH running.
2. Unmount the temporary writable binds and the old USB only after services
   release them. Do not force-detach a busy filesystem.
3. Safely eject the new device from the Mac and insert it into the router.
   Re-identify it by capacity/device metadata; device names alone are not stable.
   Firmware may automount an HFS volume from the whole device rather than a
   numbered partition. Check both the identified disk and its child partitions
   in `/proc/mounts` before repartitioning. Stop a media scanner that holds that
   specific mount; never force-unmount it or ignore a failed partition reread.
4. Use the router's compatible partition/filesystem tools to create a Linux
   partition and ext4. Never copy a raw destructive command against an assumed
   device name. A compatible volume label can preserve existing mount paths;
   use a new filesystem UUID.
   Verify extents/journaling and avoid unsupported modern feature flags. Older
   firmware `blkid` output may omit the filesystem type; confirm ext4 and `rw`
   through `/proc/mounts`, and inspect the superblock when feature evidence is
   needed. An omitted `TYPE` field alone does not mean formatting failed.
5. Restore the verified portable archive into the USB root. Preserve Linux
   modes, ownership and symlinks. Stream through authenticated end-to-end SSH;
   do not place unencrypted credential-bearing backups on the bastion.
6. Overlay the latest live configuration and resolver cache at the Entware
   prefix. Do not extract a `jffs/` + `opt/` archive blindly into the USB root,
   and do not overwrite router JFFS for a normal USB-only replacement.
   A smaller verified restore archive may omit old logs, PID/lock state and
   temporary downloads while replacing the base configuration with the live
   overlay. Keep the complete original backup intact. Preserve installed
   programs, package metadata, persistent application data and symlinks.
   Keep archived Channel D access logs outside the active sampler directory.
   On a new volume their changed file identities can cause duplicate accounting.
7. Remove stale runtime PID/lock/temp state from the replacement before startup.
   Restore the normal `/opt` link, start existing Entware services and reconcile
   the existing runtime supervisor/watchdogs.
8. Verify that `/opt` resolves to the new writable device, selected `/opt`
   directories are no longer RAM binds, and a write/readback succeeds. Compare
   critical custom binaries/configurations with the verified archives.
   Check tar hard links as well as regular members. A selective restore
   can omit a pinned executable when its archive entry contains only a
   link target. Verify the archive target, engine digest and executable
   mode before restoring that link on the same filesystem. Retain all
   pins and issued profiles. Check the actual volume label against the
   firmware mount hook and verify the exact init path called by the hook.
   A working temporary mount alone cannot prove a successful cold boot.
9. Set `ENABLED=0` in the private read-only recovery config after writable
   startup is proven. Preserve its previous config and seed for rollback.
10. Check DNS, managed/sensitive egress, client ingress, collector and SSH source
    restriction. Perform the authorized controlled reboot with independent
    internet, then verify persistent config/marker and all required services.
    If a `channel_d_spool.py` update was deferred, follow the
    [Channel D reader restoration checks](../../traffic-observatory/docs/traffic-observability.md#restoring-the-channel-d-log-reader)
    only after healthy writable storage is confirmed.

The bastion is a TCP forwarder, not a backup store. Private keys and decrypted
archives are not copied to it. A pass-through SSH connection keeps backup data
encrypted between the Mac and the router.

Update `docs/private/current-router-backup.local.md` and the ignored restore
bundle after verification. Keep incident device identifiers and transcripts
private. Tests/syntax checks do not substitute for the actual new-media boot.

## Channel acceptance after storage recovery

Record which channels were running and which had persistent recovery enabled
before the interruption. Keep the two lists separate. Use the same matrix
after restoring services and again after an authorized cold boot. Save any
[volatile observations and USB counters](../../../docs/traffic-pilot-acceptance.md)
before rebooting. Do not compare disk counters across boots.

1. Establish firmware management independently of Entware. Verify the actual
   writable mount, init hook, executable pins and available memory. Confirm
   a new management session through the restored management service. Verify
   the emergency controller remains in its intended state. Restore only
   reviewed binaries and the original private configuration.
2. Verify LAN address assignment, ordinary DNS, direct HTTPS and managed
   destinations from a LAN client. Check the current domain catalog and
   route policy plus the control checkout's authenticated egress checks.
   Record probe origin. A router loopback success cannot establish that
   a remote client can enter from a mobile network.
3. Use each [channel's owner](../../../docs/channels.md) to reconcile the
   previously enabled services. Never kill a process by executable name,
   enable an old listener to satisfy a probe or regenerate a client profile.

| Scope | Required evidence |
|---|---|
| A, C, D and M where enabled | Original supervised processes and entry paths, independent policy ownership and an authenticated application check over each intended route |
| [B Strict and companion listener](../../routing-core/docs/channel-routing-operations.md#strict-b-and-snell-migration-lanes) | Check the strict controller, both enabled listeners, certificate validation, scoped admission and shared relay. A disabled legacy B listener can be correct |
| [Snell](../../routing-core/docs/channel-snell-lab.md) | Check the original engine hard link, pinned digest, policy and actual running executable, then probe the three original slots with application authentication. Test the separate migration listener independently |
| [Amn](../../routing-core/docs/channel-amn-research.md) | Check the authorized manual or persistent mode, isolated userspace engine and policy, current projection, expected peer inventory and diagnostic handshake followed by a transfer. Do not enable legacy WireGuard |
| [anyT](../../routing-core/docs/channel-anytls-lab.md#maintenance-acceptance-checklist) | Verify both processes, current policy, persistent recovery, eight unchanged imports and authenticated probes before and after maintenance |

4. For manually started services record the manual action separately from
   automatic boot recovery. Restore only their previously authorized state.
   On failure retain the independent management session and follow the
   affected owner's rollback. Recheck DNS, route isolation and existing
   clients. Record unresolved failures explicitly.
5. Check fresh Console evidence through the restricted key after the first
   baseline and subsequent delta. Record active, manual, disabled and
   unverified paths privately. Do not infer successful reboot recovery
   from the pre-reboot process list.
