# Router Runtime Map

This document is the operator-facing map of what GhostRoute installs and
manages on the ASUS Merlin router for the current setups. It is a sanitized
expected-runtime view, not a live snapshot: real hosts, numeric ports, client
credentials and deployment-specific values stay in Vault, gitignored
`secrets/`, generated artifacts or health reports.

For the machine-readable source of truth, see
[`configs/runtime-inventory.yml`](../configs/runtime-inventory.yml). For live
verification, run `./verify.sh --verbose` or
`cd ansible && ansible-playbook playbooks/99-verify.yml`.

This map covers the router side. The companion VPS-side runtime map for
Channel M, GhostRoute Console and routing/app surfaces lives in
[`praefectus-ai/docs/vps-runtime-map.md`](https://github.com/eiler2005/praefectus-ai/blob/main/docs/vps-runtime-map.md).

## At A Glance

![GhostRoute lifecycle and ownership](assets/diagrams/ghostroute-lifecycle-en.png)

[Editable platform diagrams](assets/diagrams/ghostroute-platform-en.html) · [Router SSH and security log paths](assets/diagrams/ghostroute-management-en.png)
· [Русские схемы](assets/diagrams/ghostroute-platform-ru.html).

The lifecycle figure shows control relationships. Packets do not pass through
Merlin hooks or the supervisor. Firmware owns dnsmasq; GhostRoute supplies its
policy includes and managed-egress helpers. Packet paths are:

```mermaid
flowchart LR
  lan[LAN / Wi-Fi classified TCP] --> redirect[iptables REDIRECT]
  redirect --> policy[Main sing-box policy]
  mobile[Home Reality / B Xray relay / C] --> policy
  caddyD[Channel D Caddy lab] --> policy
  policy -->|sensitive match first| sensitive[sensitive-out / hermes_vps]
  policy -->|general managed| managed[Configured managed backend]
  policy -->|non-managed| wan[Home WAN direct-out]
  isolated[Amn lab: retained, disabled]
  isolated --> sensitive
  isolated --> managed
  isolated --> wan
  anyT[Channel anyT: separate sing-box-atls] --> sensitive
  anyT --> managed
  anyT --> wan
```

The diagram shows the default split. Selected Channel A full-VPS changes the
general Internet route; sensitive overrides and private/control exceptions still
apply. Channel D can pin its general managed backend. Managed LAN UDP/443 is
dropped for TCP fallback; an already classified managed IPv4 TCP/UDP443 guard
covers the documented REDIRECT failure case. See [privacy assurance](privacy-assurance.md)
for the exact scope and [the engineering register](routing-assurance-roadmap.md)
for remaining acceptance work.

Channel M has a separate service data path. The router establishes the outbound
SSH remote-forward; the application then sends requests in the reverse direction:

```mermaid
flowchart LR
  service[Service on VPS] --> listener[VPS-local reverse listener]
  listener -->|existing SSH tunnel| inbound[Router loopback M inbound]
  inbound --> wan[Home WAN direct-out]
```

Managed DNS is another distinct path: dnsmasq sends managed queries to
dnscrypt-proxy, which uses a sing-box SOCKS inbound and the managed egress.
Default/direct DNS follows the default resolver policy. Neither DNS nor M is
an ingress relay for Channel B. Amn remains outside production supervisors and
requires explicit manual recovery after reboot or firewall rebuild.
Channel anyT has independent boot, minute-cron and firewall reconciliation;
its [runbook](../modules/routing-core/docs/channel-anytls-lab.md) includes the
packet and recovery diagrams. WireGuard and Amn can remain disabled without
affecting anyT.
The anyT status command only reports owned process presence, a source-JSON hash,
an enabled marker and configured client count. Separate checks establish cron,
firewall, TLS, authentication and unchanged issued imports; see
[status semantics and maintenance acceptance](../modules/routing-core/docs/channel-anytls-lab.md#reading-status-correctly).

## Local DNS and DHCP during an offline boot

If firmware starts before the USB configuration is readable, dnsmasq can
exit before serving DHCP. During boot and recovery, the supervisor still
reports a failure when DNSCrypt is unavailable. It leaves a running dnsmasq
alone. For a missing process it requests a firmware start only when
`/etc/dnsmasq.conf` contains an active `no-resolv` line and `dnsmasq --test`
accepts all includes. No upstream or policy is changed. Check a fresh client
lease and a local DNS answer separately from external HTTPS after WAN returns.
If the test fails, inspect the [USB recovery procedure](../modules/recovery-verification/docs/usb-replacement.md#active-filesystem-errors)
before changing storage.

### Локальные DNS и DHCP при загрузке без интернета

Если при старте прошивки файлы на USB ещё недоступны, dnsmasq может
завершиться до начала выдачи адресов. При загрузке и восстановлении
супервизор сохраняет признак ошибки DNSCrypt. Работающий dnsmasq продолжает
обслуживать клиентов. Если процесс отсутствует, супервизор запрашивает
у прошивки его запуск только при действующей строке `no-resolv` в
`/etc/dnsmasq.conf` и успешной проверке всех подключаемых файлов через
`dnsmasq --test`. Политика и серверы DNS сохраняются. Проверьте получение
новой аренды и локальный ответ DNS. После подключения WAN отдельно проверьте
внешний HTTPS. При ошибке конфигурации сначала выполните
[диагностику USB](../modules/recovery-verification/docs/usb-replacement.md#active-filesystem-errors).

## Storage ownership and operating modes

The **main operating mode** uses a healthy writable ext4 USB volume for Entware.
Internal JFFS stores boot hooks and router-owned configuration; RAM holds running
processes and the live network state. The **temporary read-only recovery mode**
keeps reading Entware binaries from USB. A private JFFS archive restores
`/opt/etc` and the dnscrypt-proxy cache to RAM. The temporary log, PID and
scratch directories start empty after reboot.

**Emergency DNS mode while awaiting USB replacement** is limited to the
current boot. Only `/opt/var/log/dnsmasq.log` is mounted from a bounded
tmpfs. The other Entware paths stay on read-only USB. DNS and LAN samples
can advance in RAM while saved counter histories stall. Keep the device
connected and the router powered. See the [single-file recovery and exit
checks](../modules/recovery-verification/docs/usb-replacement.md#emergency-dns-mode-until-usb-replacement).

| Storage / path | Main mode | Temporary read-only recovery mode | Survives reboot |
|---|---|---|---|
| Firmware image: `/bin`, `/sbin`, `/usr` | Merlin system tools and built-in services | Same firmware tools bootstrap recovery | Yes; managed by firmware updates |
| NVRAM | Firmware settings such as WAN, Wi-Fi, SSH and custom-script enablement | Same firmware settings | Yes |
| Internal writable flash: `/jffs/scripts`, `/jffs/configs`, `/jffs/keys` | Boot hooks, supervisor/watchdogs, dnsmasq includes and router-owned keys | Same, plus the opt-in recovery helper and private seed under `/jffs/ghostroute-recovery` | Yes |
| USB ext4: `/opt/bin`, `/opt/sbin`, `/opt/lib` | Entware programs and libraries; package installation and upgrades write to USB | Existing programs and libraries are still read from USB; package writes remain unavailable | Yes, while the USB remains readable |
| `/opt/etc` | Configurations, service init scripts, TLS material and rule-sets stored on writable USB | RAM bind mount restored from the private JFFS seed | USB files persist; temporary changes require a refreshed seed |
| `/opt/var/run`, `/opt/var/log`, `/opt/var/cache/dnscrypt-proxy`, `/opt/tmp` | Entware service directories on writable USB in the normal layout | RAM bind mounts; resolver cache is seeded, PID/log/tmp directories start empty | RAM content does not persist |
| LAN detail under `/tmp/ghostroute-lan-flow` | Private RAM window, connection baseline, status and locks | Same private RAM window | No |
| DNS and route detail under `/tmp/ghostroute-traffic-evidence` | Two private RAM windows with byte cursors and status | Same private RAM windows | No |
| Traffic history under `/opt/var/log/router_configuration` | Saved counter snapshots, published rollups and isolated-channel spool on USB | Volatile files under the RAM log mount | Only in normal writable USB mode, subject to retention |
| Optional observer under `/tmp/ghostroute-io-watch` | Minute series and current diagnostic report in RAM | Leave the observer off during recovery | No |
| Optional `/opt/.ghostroute-io-v1` | One cumulative device checkpoint on USB, replaced on confirmation | No writes to the read-only volume | Last saved checkpoint only |
| `/tmp`, running processes, live iptables/ipset/conntrack state | Volatile runtime, reconstructed by firmware and GhostRoute startup | Volatile runtime, reconstructed after RAM directory preparation | No |
| Control-machine private backup under ignored `reports/router-backups/` | Recovery copy outside the router | Recovery copy for replacing the USB and restoring current config | Yes on the control machine; not an offsite copy |

`/opt` is a link to the Entware directory on the USB volume, normally through
`/tmp/opt`. A USB mountpoint can be under `/tmp/mnt/<volume>` while its files
still live on USB; the path prefix alone does not identify the storage medium.
In temporary mode the same `/opt/etc` path instead resolves to a RAM bind mount.

The [experimental isolated-channel sampler](../modules/traffic-observatory/docs/usb-polling.md)
groups counter updates in SQLite. An unchanged export can keep its timestamp.
Use the stored sample times, gaps and event rows to check progress. Only the
separately started USB diagnostic uses the half-hour checkpoint cadence.

[Сборщик каналов](../modules/traffic-observatory/docs/usb-polling-ru.md)
сохраняет показания пакетом в SQLite. При одинаковом содержимом время
выгрузки может остаться прежним. Проверяйте время опросов, разрывы и строки
событий. Только отдельный часовой замер сохраняет сводку раз в полчаса.
Его минутный ряд в `/tmp/ghostroute-io-watch` теряется при перезапуске.
На USB остаётся последняя сводка в `/opt/.ghostroute-io-v1`.

Every five minutes `TrafficEvidence` runs three readers in sequence. The
[LAN window](../modules/traffic-observatory/README.md#lan-detail-in-ram)
holds up to 50,000 complete rows or 12 MiB. The first observation after boot
establishes a connection baseline. The [DNS and route windows](../modules/traffic-observatory/docs/traffic-observability.md#cron-traffic-evidence)
each hold up to 20,000 rows or 4 MiB. Each log reader starts at the end of
its source. The original service logs remain under their existing owners.
`traffic-evidence --json` reads all three windows. The separate router rollup
uses only the LAN window. Retired disk detail is never a recovery source.
Uncollected detail can expire or disappear on reboot. Completed Console
imports remain subject to their own retention policy.

If `/opt/bin/opkg` is unavailable, the counter snapshot, daily close and
rollup jobs select `/jffs/addons/router_configuration/traffic`. The hourly
DNS archive selects `/jffs/addons/router_configuration/dns-forensics`.
This selection happens before writing. A failed USB write does not redirect
these jobs to JFFS. The three RAM windows and the isolated-channel spool
have no JFFS fallback.

Normal startup mounts writable USB, establishes the Entware link and starts
`rc.unslung`; the runtime supervisor reconciles DNS, listeners, routing and cron.
Temporary recovery first identifies the configured USB UUID, mounts readable
write-protected ext4 with `ro,noload` if firmware could not mount it, restores
the selected RAM directories, and then hands startup to the same service owners.
It does not change sensitive-site or general managed-egress policy.

The temporary mode is a bridge until writable storage is restored. It does not
make the whole installation resident in internal flash or RAM: unreadable USB
binaries still prevent recovery. Manual config/certificate changes need a seed
refresh; successful opted-in Ansible router deployments refresh it automatically.
After USB replacement, verify normal writable mounts, restore current config,
disable emergency recovery and verify a controlled reboot.

See the [temporary-mode runbook](../modules/recovery-verification/docs/readonly-entware-boot-recovery.md)
for installation, private snapshots, limits and replacement steps. Sensitive
sites mode is a separate routing policy and can operate in either storage mode.

## Router-Owned Runtime Objects

| Area | Runtime objects | Installed or rendered by | Verification signal |
|---|---|---|---|
| Merlin boot hooks | `/jffs/scripts/nat-start`, `/jffs/scripts/firewall-start`, `/jffs/scripts/services-start`, `/jffs/scripts/ghostroute-runtime-supervisor.sh` | `deploy.sh`, routing Ansible roles | `99-verify.yml` checks firewall/NAT rules, supervisor bootstrap and listener ownership |
| Routing core | `/opt/bin/sing-box`, `/opt/etc/sing-box/config.json`, `/opt/etc/init.d/S99sing-box`, `/opt/etc/sing-box/rule-sets/` | `20-stealth-router.yml`, `singbox_client`, routing-core scripts | REDIRECT listener, Home Reality listener, rule-set mirror, direct/reality routing |
| Catalog DNS | `/jffs/configs/dnsmasq-stealth.conf.add`, `/jffs/configs/dnsmasq-vps-managed.conf.add`, optional selected full-VPS include | `stealth_routing`, DNS catalog inputs | managed domains resolve into `STEALTH_DOMAINS`; direct/RU domains stay out of managed DNS |
| Managed DNS egress | `/opt/sbin/dnscrypt-proxy`, `/opt/etc/dnscrypt-proxy.toml`, `/opt/etc/init.d/S09dnscrypt-proxy2` | `dnscrypt_proxy` | local dnscrypt listener plus sing-box SOCKS listener for dnscrypt |
| Channel B home relay | `/opt/bin/xray`, `/opt/etc/xray/channel-b-home-relay.json`, `/opt/etc/init.d/S99xray-channel-b-home` | `21-channel-b-router.yml`, `channel_b_home_relay` | Channel B listener, firewall allow, connlimit and MSS clamp |
| Channel C native and compatibility lanes | sing-box inbounds and TLS assets under `/opt/etc/sing-box/` | `22-channel-c-router.yml`, `singbox_client` | native Naive and Shadowrocket compatibility listeners plus firewall redirect/allow checks |
| Channel D NaiveProxy lab | `/opt/bin/caddy-channel-d-naiveproxy`, `/opt/etc/caddy/channel-d-naiveproxy/Caddyfile`, `/opt/etc/init.d/S99caddy-channel-d-naiveproxy`, `/opt/share/channel-d-naiveproxy/` | `24-channel-d-router.yml`, `channel_d_naiveproxy` | Caddy listener, config markers, SOCKS upstream, cover-site proof and firewall checks |
| Channel Amn compatibility lab | `/opt/etc/ghostroute-amn/` persistent engines/settings/policy; `/tmp/ghostroute-amn/` volatile state; separate AmneziaWG and `sing-box-amn` | `28-channel-amn-lab.yml`, Routing Core controller | Explicit status, diagnostic peer and client tests; manual start/stop and additive `sync-peers`, outside production recovery |
| Channel anyT | `/opt/etc/ghostroute-anytls/` persistent settings/projector/engine; `/tmp/ghostroute-anytls/` volatile ownership; separate `sing-box-atls` | `31-channel-anytls-lab.yml`, Routing Core controller | Eight authenticated identities, verified TLS, current policy, boot/firewall/minute recovery and isolated failure drills |
| Channel M reverse lane | `/jffs/keys/channel-m-reverse-key`, `/jffs/scripts/channel-m-reverse-tunnel.sh`, supervisor-owned cron, supervisor `channel-m-recover`/`channel-m-status` | `23-channel-m-reverse.yml`, runtime supervisor | local router ingress, `ChannelMReverse` cron, on-demand Channel M control and VPS reverse listener validation |
| Recovery supervisor/watchdogs | `/jffs/scripts/ghostroute-runtime-supervisor.sh`, `/jffs/scripts/singbox-watchdog.sh`, `/jffs/scripts/dnscrypt-watchdog.sh`, Channel M reverse watchdog cron | `stealth_routing`, `singbox_client`, `dnscrypt_proxy`, `23-channel-m-reverse.yml` | `services-start` single-owner bootstrap, delayed LAN REDIRECT / UDP/443 DROP stabilization, minute-level listener probes, Channel M on-demand recovery and targeted restarts or stale tunnel replacement |
| Health monitor | `/jffs/scripts/health-monitor/run-probes`, `aggregate`, `daily-digest`, `lib.sh` | `health_monitor` | hourly probes, aggregate state and daily digest cron jobs |
| Traffic evidence | `/jffs/scripts/cron-traffic-evidence`, `lan-flow-facts-snapshot`, `dns-query-snapshot`, `sing-box-route-evidence-snapshot`, `traffic-evidence-lib` | `stealth_routing` or `deploy.sh` | Fresh status files in both RAM directories, new observations after the baselines and a successful Console import |
| Counter snapshots and LAN rollups | `/jffs/scripts/cron-traffic-snapshot`, `traffic-rollup-snapshot`, `traffic-rollup-lib`, `traffic-rollup-export` | `stealth_routing` or `deploy.sh` | Counter timestamps and published layers from the latest completed LAN window |
| Operator SSH | Firmware Dropbear, Entware Tailscale, `/jffs/scripts/router-management-ssh` and its private JFFS config | Merlin, operator enrollment, `26-router-management-access.yml` and `firewall-start` | Fresh private SSH from the registered Mac, another tailnet peer denied, physical LAN and independent bastion checked separately |
| Console router SSH boundary | `/jffs/addons/ghostroute-console-readonly/` gate/policy, live authorized keys and persistent `sshd_authkeys` | staged `29-console-router-access.yml` | dedicated service key accepts reports and rejects shell/uploads/forwarding; operator key is separate |
| Security log forwarding | Native Merlin syslog sender over Tailscale, private rsyslog archive on VPS | Merlin logging settings on the router, companion VPS project on the receiver | After rotation an earlier marker is in the rotated file and a new one reaches the active file |
| Cold fallback | preserved `wgc1_*` NVRAM and `/jffs/scripts/emergency-enable-wgc1.sh` | recovery tooling | WireGuard disabled in steady state; emergency script is manual only |

## Installed Software Versions

The [firmware and package inventory reviewed on 2026-11-27](runtime-inventory.md#router-management-baseline-reviewed-on-2026-11-27)
records the versions used to verify private access, LAN recovery and log delivery.
Use Merlin build fields for firmware and `opkg list-installed` for Entware packages.

After a change, check the running services as well as the installed versions.
The sing-box init script rejects zombie processes. The dnscrypt startup guard
sets `vm.overcommit_memory=1`; read `/proc/sys/vm/overcommit_memory` to confirm.
Use `99-verify.yml` for the custom Channel D Caddy module and configuration.
Reading the installed package list avoids starting another Go process on the router.

## Channel Data Planes

```mermaid
flowchart TB
  subgraph channelA[Channel A - production router data plane]
    a1[LAN / Wi-Fi managed TCP]
    a2[dnsmasq + ipset classification]
    a3[NAT REDIRECT into sing-box]
    a4{Destination policy}
    a5[reality-out to active VPS egress]
    a6[direct-out via home WAN]
    a1 --> a2 --> a3 --> a4
    a4 -->|managed / selected full-VPS| a5
    a4 -->|direct / local / RF-default| a6
  end

  subgraph selected[Selected home-first client lanes]
    b[Channel B<br/>XHTTP/TLS -> Xray relay]
    c[Channel C<br/>Naive / HTTPS CONNECT compatibility]
    d[Channel D<br/>Caddy forward_proxy@naive]
    sb[sing-box managed split]
    b --> sb
    c --> sb
    d --> sb
  end

  sb -->|managed| a5
  sb -->|non-managed| a6
```

Channel A is the default production router data plane. Channel B is production
for selected device-client profiles. Channel C keeps the Shadowrocket-proven
compatibility lane and the native Naive design. Channel D is a separate
router-native NaiveProxy lab lane; it must not be treated as Channel C proof.

## Channel M — Regional Service Policy

Channel M supports applications with regional egress requirements through an
isolated service policy.

## Channel Amn Manual Lab

Amn adds a separate home-first UDP ingress:
`iPhone -> AmneziaWG -> sing-box-amn / gVisor TUN -> selected exit`.
Sensitive matches use `sensitive-out -> hermes_vps` without automatic fallback;
other managed matches use the active Reality/Vision backend, and ordinary
destinations use home WAN. It reads the existing policy and DNS services without
taking their ownership. A missing Amn TUN retains a terminal unreachable guard.

Persistent binaries, settings and policy live on writable Entware USB under
`/opt/etc/ghostroute-amn/`; PID, lock, logs and the active ownership snapshot live
in RAM under `/tmp/ghostroute-amn/`. The complete private bundle, eight named
client slots and a separate diagnostic identity stay on the control Mac under
ignored `ansible/out/channel-amn/`, with an encrypted local backup.

The current lab has no boot hook or watchdog. After reboot start it explicitly;
after firewall or shared-policy changes use stop/start. This AWG2 compatibility
proof does not imply AWG 3.1 support or eight-client concurrent throughput.
See the [runbook](../modules/routing-core/docs/channel-amn-research.md) and the
editable diagrams in [English](assets/diagrams/channel-amn-architecture-en.html)
or [Русский](assets/diagrams/channel-amn-architecture.html). Existing overview
images above show the production runtime; these separate figures cover Amn.

## Channel anyT

AnyT terminates AnyTLS over verified TLS/TCP in an isolated process and projects
the selected-client sensitive / managed / ordinary split. Port 53 uses the
router resolver; private targets, IPv6 and payload UDP/443 are rejected. Other
UDP is carried over TCP; call quality needs client acceptance.

The persistent enable marker controls the shared supervisor's boot handoff,
`ChannelAnyT` minute recovery and scoped firewall repair. Invalid or changed
inputs close stale anyT traffic before validated regeneration. Healthy firewall
repair preserves its process identities. It owns neither LAN REDIRECT nor other
channel recovery. See the [runbook and editable Mermaid diagrams](../modules/routing-core/docs/channel-anytls-lab.md).

## Test Schemes

The test schemes below show how to prove the installed runtime without changing
router state. They complement the command checklist in the next section.

```mermaid
flowchart LR
  static[Static repository checks<br/>runtime inventory, syntax, secret hygiene]
  routerVerify[Router-only verify<br/>99-verify.yml --limit router-home]
  health[Read-only health reports<br/>live-check / router-health-report]
  active[Operator active probes<br/>selected client or LAN test traffic]
  evidence[Evidence review<br/>listeners, rule-sets, DNS, egress path]

  static --> routerVerify --> health --> active --> evidence

  routerVerify -->|pass| ok1[Runtime matches expected install map]
  routerVerify -->|fail| drift[Read failing assertion<br/>compare with runtime inventory]
  active -->|unexpected egress| drift
  drift --> checkdiff[Run matching playbook<br/>with --check --diff before deploy]
```

```mermaid
flowchart TB
  subgraph proofs[Channel proof matrix]
    lanTest[LAN managed-domain test]
    homeRealityTest[Home Reality profile test]
    channelBTest[Channel B selected profile test]
    channelCTest[Channel C compatibility test]
    channelDTest[Channel D Karing / NaiveProxy test]
    channelMTest[Selected service acceptance]
  end

  subgraph expected[Expected evidence]
    managedDns[managed DNS -> local dnscrypt -> sing-box SOCKS]
    realityEgress[managed traffic -> reality-out -> VPS egress]
    homeDirect[non-managed traffic -> direct-out -> home WAN]
    mDirect[Approved regional egress]
    noWireGuard[no active legacy wgs1 / wgc1 or old policy route]
  end

  lanTest --> managedDns
  lanTest --> realityEgress
  homeRealityTest --> managedDns
  homeRealityTest --> realityEgress
  channelBTest --> realityEgress
  channelCTest --> realityEgress
  channelDTest --> realityEgress
  channelDTest --> homeDirect
  channelMTest --> mDirect
  proofs --> noWireGuard
```

Test interpretation:

- Channel A/LAN and Home Reality tests should prove managed DNS plus managed
  traffic through Reality while direct/default destinations stay direct.
- Channel B/C/D tests prove selected home-first client entry and then the same
  managed split. Channel D proof is D-specific and must not be used as Channel
  C native proof.
- Channel M proof verifies real application requests against the approved
  regional policy; a healthy listener alone is insufficient.
- Legacy `wgs1`/`wgc1` remain a manual cold fallback and should not appear in
  production proof output. The separately enabled Amn interface is a lab object,
  not activation of either legacy lane.

## Ports And Exposure

The tracked docs use symbolic port names. Numeric values are deployment
material and must stay out of shareable documentation.

| Symbolic listener | Owner | Bind scope | Exposure model |
|---|---|---|---|
| Firmware SSH (`ROUTER_LAN_PORT`, `ROUTER_WAN_PORT` in client profiles) | `router_firmware_ssh` | LAN, WAN and `tailscale0` access the firmware service | Direct from home LAN, approved fixed WAN sources, or the operator Mac's private IPv4 on Tailscale. Other new tailnet connections are dropped. |
| `singbox_redirect_port` | `router_sing_box` | router interfaces | LAN transparent REDIRECT |
| `home_reality_ingress` | `router_sing_box` | router WAN / selected ingress | selected remote clients |
| `channel_b_home_ingress_port` | `router_channel_b_xray_relay` | router WAN / selected ingress | selected Channel B clients |
| `channel_c_native_public_port` | `router_sing_box` | router WAN | selected Channel C clients |
| `channel_c_shadowrocket_public_port` | `router_sing_box` | router WAN | selected compatibility clients |
| `channel_d_naiveproxy_public_port` | `router_channel_d_caddy_naiveproxy` | router WAN | selected Channel D clients |
| Amn private `settings.json` field `port` | `router_channel_amn_lab` | router UDP ingress | authenticated selected lab peers; opened only during explicit start |
| AnyT private `settings.json` field `port` | `router_anytls_lab` | router TCP ingress | authenticated selected clients; scoped INPUT rule while enabled |
| Channel M private service settings | service-owned | private policy | authenticated selected services |
| `dnscrypt_port` | `router_dnscrypt_proxy` | router loopback | local managed DNS forwarder |
| `singbox_dnscrypt_socks_port` | `router_sing_box` | router loopback | dnscrypt egress over Reality |

Public firewall exposure must be deliberate, channel-specific and verified by
`99-verify.yml`. Channel M reverse must remain loopback on the router and
Docker-bridge scoped on the VPS side.

## Watchdogs And Recovery Jobs

| Job | Cadence | Purpose |
|---|---:|---|
| `SingBoxWatchdog` | every minute | Probes critical sing-box listeners and restarts only sing-box when they disappear. |
| `DnscryptWatchdog` | every minute | Probes the dnscrypt listener and restarts only dnscrypt-proxy when needed. |
| `ChannelMReverse` | every minute | Starts a missing reverse tunnel and requires three failed proxy checks before replacing a stale session. |
| `TrafficEvidence` | every 5 minutes from minute 1 | Reads LAN flow, DNS and route-log evidence. |
| `TrafficSnapshot` | every 6 hours | Refreshes accounting rules, saves counter snapshots and schedules a rollup of the current LAN window. |
| `TrafficDailyClose` | 23:55 when installed | Runs the counter snapshot job again and saves private lease and conntrack data. |
| `MobileRealityCounters` | every 5 minutes from minute 3 | Maintains Home Reality accounting rules. |
| `IsolatedChannelCounters` | every 5 minutes from minute 4 | Reads isolated-channel evidence when the sampler is enabled. |
| `RotateSingBoxLog` | hourly | Rotates the sing-box log without changing routing state. |
| `SaveIPSet` | every 6 hours | Persists managed ipset state for router reboot recovery. |
| `DomainAutoAdd` | hourly | Curates auto-discovered domain candidates through the routing-core workflow. |
| `UpdateBlockedList` | daily | Refreshes the controlled blocked-domain list. |
| `HealthMonitorProbes` | hourly | Runs router health probes. |
| `HealthMonitorAggregate` | hourly | Aggregates router health state. |
| `HealthMonitorDaily` | daily | Emits the daily health digest. |

These jobs are recovery and observability guardrails. They must not silently
turn one channel into another, enable WireGuard, change client credentials or
add public listeners.
They do not start or repair Amn; the lab has a separate manual lifecycle.

## Live Verification Checklist

Use read-only checks before and after router changes:

```bash
./verify.sh --verbose
./tests/test-runtime-inventory.sh
(cd ansible && ansible-playbook playbooks/99-verify.yml --limit router-home)
```

Expected healthy signals:

- On the operator Mac, a fresh pinned SSH session works over Tailscale from
  home and an independent network. Another tailnet device is denied before
  Dropbear. With inbound Tailscale blocked, check LAN and the dedicated public
  backup separately. Record which external networks reached the backup.
- Merlin's test log arrives in the private archive after rotation.
  [Management checks and archive location](router-management-access.md)
- `sing-box` REDIRECT, Home Reality, router DNS-forward and dnscrypt SOCKS
  listeners are present.
- `STEALTH_DOMAINS` exists and managed DNS includes route through local
  dnscrypt, while direct/RU domains stay out of the managed include.
- Channel B/C/D checks pass only when the corresponding channel is enabled.
- Channel M reverse checks confirm router cron, local ingress and bridge-scoped
  VPS listener behavior.
- Legacy `wgs1`/`wgc1` interfaces and old policy routes remain absent.
- Amn status is checked separately with `28-channel-amn-lab.yml`; a green
  production verification does not prove that the manual lab is running.

If a live check disagrees with this map, treat the live check as drift evidence:
read the failing assertion, compare with `configs/runtime-inventory.yml`, then
run the matching playbook in `--check --diff` before any deploy.

## Related Docs

- [`architecture.md`](architecture.md) - layered routing model.
- [`channels.md`](channels.md) - channel handoff view.
- [`channel-d.md`](channel-d.md) - Channel D NaiveProxy lab details.
- [`channel-m-environment.md`](channel-m-environment.md) - Channel M reverse egress details.
- [`dns-policy.md`](dns-policy.md) - DNS consistency and leak policy.
- [`runtime-inventory.md`](runtime-inventory.md) - inventory policy and upgrade gates.
- [`praefectus-ai/docs/vps-runtime-map.md`](https://github.com/eiler2005/praefectus-ai/blob/main/docs/vps-runtime-map.md) - companion VPS-side runtime map.
- [`modules/routing-core/README.md`](../modules/routing-core/README.md) - routing-core module ownership.
- [`modules/recovery-verification/docs/failure-modes.md`](../modules/recovery-verification/docs/failure-modes.md) - recovery runbook.
