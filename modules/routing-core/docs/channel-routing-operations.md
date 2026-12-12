# Channel Routing Operations

Operational runbook for checking, switching and debugging GhostRoute channels.

## Current Policy

| Source | Match sets | Mechanism | Egress |
|---|---|---|---|
| LAN clients (`br0`) | `STEALTH_DOMAINS`, `VPN_STATIC_NETS` | TCP nat `REDIRECT :<lan-redirect-port>`; UDP/443 DROP | sing-box redirect -> VLESS+Reality |
| Selected home Wi-Fi/LAN full-VPS clients | reserved source IPs in `GR_A_FULL_VPS` | TCP/UDP TPROXY to `channel-a-selected-lan-full-vps-in`; local/private bypass; local/private DNS `:53` captured and overridden to strict DNS | `reality-out` for internet-bound traffic |
| Remote mobile QR clients | generated VLESS/Reality profile plus sing-box rule-sets | TCP/<home-reality-port> to home ASUS Reality inbound | managed -> VPS Reality; non-managed -> home WAN |
| Selected Home Reality full-VPS profiles | `reality-in` `auth_user` set | selected-user rule before managed split; private/local bypass | `reality-out` for internet-bound traffic |
| Router-originated traffic (`OUTPUT`) | not transparently captured | main routing by default | router default / explicit proxy only |
| Channel A WireGuard | n/a | inactive in steady state | cold fallback only |

DNS is policy-split through router dnsmasq:

```text
managed/foreign names -> dnsmasq -> dnscrypt-proxy
                      -> sing-box SOCKS -> reality-out

RU/direct/default names -> dnsmasq -> home/RF/default resolver
```

Selected home Wi-Fi/LAN full-VPS clients are the explicit exception to the
normal LAN DNS and managed REDIRECT path: their source IPs return early from
normal NAT `PREROUTING`, DHCP advertises a strict resolver, and plain DNS `:53`
to a local/private resolver is captured by the selected TPROXY path and sent
through `reality-out`.

Per-domain `@wgc1` DNS upstreams are retired. `wgs1`/`wgc1` are inactive in
steady state; `wgc1_*` NVRAM is preserved only for cold fallback. New mobile
clients should use the QR profile that points at the home public IP.

Full flow map: [modules/routing-core/docs/network-flow-and-observer-model.md](network-flow-and-observer-model.md).

---

## Fast Health Check

From the repo:

```bash
./verify.sh
./modules/ghostroute-health-monitor/bin/router-health-report
```

Router-side stealth verification:

```bash
cd ansible
ansible-playbook playbooks/99-verify.yml --limit routers
```

Expected high-level result:

```text
Result: OK
Drift items: 0
```

---

## Live Router Checks

### Channel C/D TLS Renewal

Channel C and Channel D normally share the router ASUS ACME certificate. Check
the deployed listener material and the supervisor-owned jobs without exposing
the certificate contents:

```sh
/jffs/scripts/ghostroute-runtime-supervisor.sh status
cru l | grep -E 'ChannelCTlsSync|ChannelCAcmeRenew'
openssl x509 -in /opt/etc/sing-box/channel-c-home-fullchain.pem -noout -checkend 0
```

Expected: `channel_c_tls=ok`, `channel_d_tls=ok` when D is enabled, a six-hour
TLS sync job and a daily ACME renewal job. The renewal job opens WAN TCP/80
only for an HTTP-01 attempt near certificate expiry and removes its temporary
rules before it exits. It does not change the managed egress, LAN REDIRECT,
DNS policy or Channel A/B/M ownership.

TLS sync validates the candidate name, chain and private-key match before
restarting its owner. On strict listeners it verifies a trusted hybrid TLS
session and requires an explicit handshake rejection with only X25519.
The router needs an OpenSSL build with `X25519MLKEM768` and the public trust
store. If live verification fails, sync restores the previous pair and
restarts the owner again. If rollback fails, check the supervisor log for
the location of the retained private rollback files.

If a client times out before it appears in the Channel C HTTP or Channel D
SOCKS logs, verify this certificate state first. A stale PEM from the legacy
Vault source is deployment-blocking and must not be copied back over the ACME
material.

### Channel C From Home Wi-Fi

When Channel C works over cellular but fails on the main home Wi-Fi, inspect
`iptables -t nat -S GR_C_LAN`. Enabled C public-to-internal mappings must match
only the current router WAN IPv4 address; the `br0` jump must precede ordinary
LAN managed NAT rules. The WAN-only redirect is not sufficient for this path.
Confirm TLS and an authenticated transfer through the same existing public
endpoint from both networks. Do not replace certificates or client profiles
solely because a home-LAN connection fails.

`stealth-route-init.sh` rebuilds the owned LAN chain during normal routing
recovery. To roll back only this addition, remove the `br0 -> GR_C_LAN` NAT
jump and restore the previous routing-init script from the local deployment
backup. Do not flush global NAT or restart DNS. Local regression coverage:
`python3 tests/test-channel-c-lan.py`.

### Strict Client TLS for C and anyT

The strict ingress mode accepts only TLS 1.3 with `X25519MLKEM768`. It
does not change endpoint names, certificate validation, accounts, or profile
payloads. Clients unable to negotiate the hybrid will fail to connect with
their existing import. Test the actual client implementation before enforcing
the restriction on a shared listener.

- Set `vault_channel_c_home_tls_strict_hybrid` and
  `vault_channel_c_shadowrocket_tls_strict_hybrid` independently for the
  Naive and HTTPS CONNECT listeners. The default is compatibility mode.
  Validate the rendered config with the installed binary and reserve a
  maintenance window for the shared sing-box restart. Restore the previous
  config and flags on rollback.
- Channel anyT requires the server-only `strict-tls-hybrid` marker and a
  matching `strict-reality.sha256` for its dedicated REALITY engine. Restore
  both files and the pinned binary from the private deployment backup before
  starting the channel. The playbook checks the installed binary and staged
  policy before stopping the listener. If the deployment fails, restore the
  previous verified strict release and reconcile. Leave the protected
  settings bundle, credentials, certificate and recovery hooks in place.

After each change, verify certificate name and chain, an authenticated
application request over the existing import, successful hybrid TLS 1.3, and
an explicit handshake rejection with classical X25519 only. Check both anyT
processes and recovery after restarting the shared runtime. Local coverage
runs through `bash tests/test-sensitive-sites.sh` and `bash tests/test-channel-anytls.sh`.
An HTTP/1.1 CONNECT probe validates the C1-Shadowrocket listener only. Native
Naive requires a compatible client for application-level acceptance.

### Strict Client TLS for A and M

The Home REALITY ingress for A accepts `X25519MLKEM768` only when
`vault_home_reality_tls_strict_hybrid` is enabled and the running sing-box
contains the paired server-side patches. Keep the existing outbound REALITY
patch and verify both directions independently. The authenticated server
handshake checks the actual group copied from the cover server. Requiring a
hybrid on unrelated client HTTPS listeners does not harden Home REALITY.
Validate the new artifact with the current cover and the existing import.
For rollback, restore the previous pinned artifact and init configuration
with the previous ingress flag, then check both C and anyT.
[Build and qualification](../../ghostroute-health-monitor/docs/egress-qualification.md)

For M, the strict hybrid TLS setting limits only its public HTTPS
listener. It leaves the source admission rules, reverse SSH tunnel and
local HTTP listener unchanged. Validate the existing hostname and chain,
authenticated CONNECT and a classical-only rejection from an authorized
source. Restore the previous renderer flag and live config to roll back.

### Strict B and Snell migration lanes

The parallel B XHTTP and Snell replacement AnyTLS listeners use TLS 1.3
with only `X25519MLKEM768` and the trusted router certificate. The private
packages contain QR images, matching URIs and an offline index. Import
B in an XHTTP-capable client and the Snell replacement as AnyTLS. Do not
disable certificate checks. Keep working legacy imports until each device
has confirmed the replacement, then retire the legacy listeners separately.
The general profile playbook refuses to issue profiles for the retired B home
relay. Use the approved private B Strict bundle for existing devices.

The migration controller is registered with the existing boot and cron
supervisor. It owns only the two migration listeners and their INPUT rules.
The new paths use the shared selected-client relay, so they cannot keep a
separate REALITY session to a retired backend during emergency switching.
To roll back the added paths, remove the migration controller's `enabled`
marker and run its `stop` action. Do not interrupt existing B or Snell.

After confirming migration of all clients, retire only the legacy
listeners. The main runtime's local B SOCKS relay remains in service
for strict XHTTP and AnyTLS. Do not stop Xray by executable name:
the strict XHTTP listener uses a separate Xray process.

When B Strict is enabled, `live-check --deploy-gate` checks its owned XHTTP
listener, WAN admission rule, hybrid-only TLS configuration and shared relay
split. The legacy enable flag is not an indicator of B Strict health. If the
strict check fails, inspect the strict controller and its scoped recovery
instead of re-enabling the retired listener.

### Channel A REDIRECT

```sh
netstat -nlp 2>/dev/null | grep ':<lan-redirect-port> '
iptables -t nat -S PREROUTING | grep <lan-redirect-port>
iptables -S FORWARD | head -n 4
iptables -S GR_A_EGRESS_GUARD
iptables -S FORWARD | grep 'dport 443'
```

Expected:

```text
0.0.0.0:<lan-redirect-port> ... LISTEN ... sing-box
-A PREROUTING -i br0 -p tcp -m set --match-set STEALTH_DOMAINS dst -j REDIRECT --to-ports <lan-redirect-port>
-A PREROUTING -i br0 -p tcp -m set --match-set VPN_STATIC_NETS dst -j REDIRECT --to-ports <lan-redirect-port>
-A FORWARD -i br0 -j GR_A_EGRESS_GUARD  # first FORWARD rule
-A GR_A_EGRESS_GUARD -p tcp -m set --match-set STEALTH_DOMAINS dst -j DROP
-A GR_A_EGRESS_GUARD -p tcp -m set --match-set VPN_STATIC_NETS dst -j DROP
-A GR_A_EGRESS_GUARD -p udp --dport 443 -m set --match-set STEALTH_DOMAINS dst -j DROP
-A GR_A_EGRESS_GUARD -p udp --dport 443 -m set --match-set VPN_STATIC_NETS dst -j DROP
-A FORWARD -i br0 -p udp --dport 443 -m set --match-set STEALTH_DOMAINS dst -j DROP
-A FORWARD -i br0 -p udp --dport 443 -m set --match-set VPN_STATIC_NETS dst -j DROP
```

`firewall-start` prepares a replacement `VPN_STATIC_NETS` set and swaps it
into place after every entry loads. If loading fails, the previous live set
remains active and the hook exits unsuccessfully. Catalog comments and trailing
whitespace are removed before passing CIDRs to `ipset`; the guard fixture
includes CIDRs with trailing spaces. The guard runs before service
recovery and after a Merlin firewall rebuild. It cannot cover packets sent
before Merlin invokes the hook. `ghostroute-runtime-supervisor.sh recover`
checks the first FORWARD jump, its four set rules, REDIRECT and the existing
UDP/443 rules; a missing rule is a recovery failure.

Each stabilization attempt requires successful execution of both routing hooks
and a complete rule check. Old rules left in place after a failed catalog load
do not establish a successful refresh. Three failed attempts cause `recover`
to return nonzero. A successful retry within the same pass clears that
attempt's failure. Boot also checks the delayed stabilization pass. Failures
in required services or enabled channel recovery are reported after independent
steps have run. Disabled channels are skipped.

Supervisor operations share a volatile lock with a process owner. A concurrent
invocation waits briefly and fails if the owner stays active. Normal exit or a
handled termination releases the owner's lock. After an abrupt process loss the
next invocation checks the recorded PID and kernel start time before reclaiming
an orphan. Never remove a live owner's lock. Exercise retries, competing callers
and interruption locally with `bash tests/test-runtime-supervisor-static.sh`.

`cron-save-ipset` writes the dynamic set through a private temporary file. If
`ipset save` fails, emits no `STEALTH_DOMAINS` create header or contains fewer
entries than the live set, it keeps the previous snapshot and exits
unsuccessfully. The atomic snapshot fixture is
`bash tests/test-ipset-snapshot-atomic.sh`. For live exit-identity and recovery
acceptance, follow [privacy assurance](../../../docs/privacy-assurance.md).

The Ansible router playbooks dispatch their final sing-box restart in the
background, then reconnect over management SSH and verify the job result and
process status before restoring routing rules. A failed restart is a failed
deploy; it is not masked by a subsequent active probe.

Must not exist in current policy:

```text
fwmark 0x2000
table 200 default dev singbox0
live singbox0 interface
```

Check absence:

```sh
ip rule show | grep 0x2000 || true
ip route show table 200 || true
ip -br link show singbox0 2>&1 || true
```

### Home Reality Mobile Ingress

```sh
netstat -nlp 2>/dev/null | grep ':<home-reality-port> '
iptables -S INPUT | grep -- '--dport <home-reality-port>'
```

Expected:

```text
0.0.0.0:<home-reality-port> ... LISTEN ... sing-box
-A INPUT -p tcp -m tcp --dport <home-reality-port> -j ACCEPT
```

Generated mobile QR profiles (`iphone-*`, `macbook`) must point at the home public IP or home DNS name. The `router` profile is the exception: it points directly at the VPS because it is the router's outbound identity.

### Channel A Selected Full-VPS

Use this only for generic runtime verification. Keep real MACs, reserved IPs,
resolver IPs and profile names in Vault or gitignored local notes.

```sh
ipset list GR_A_FULL_VPS
iptables -t mangle -S GR_A_FULL_VPS
iptables -t mangle -S GR_A_FULL_VPS | grep -- '--dport 53 .*TPROXY'
iptables -t nat -S PREROUTING | grep 'GR_A_FULL_VPS.*src.*RETURN'
ip rule show | grep '<full_vps_fwmark>'
ip route show table <full_vps_route_table>
netstat -nlp 2>/dev/null | grep ':<full_vps_tproxy_port> '
grep 'channel-a-selected-lan-full-vps-in' /opt/etc/sing-box/config.json
grep '"override_address"' /opt/etc/sing-box/config.json
grep '"auth_user"' /opt/etc/sing-box/config.json
```

Expected:

```text
selected home Wi-Fi/LAN source IPs are present in GR_A_FULL_VPS
GR_A_FULL_VPS has TPROXY rules for TCP, UDP and selected-client DNS :53
selected source IPs return before normal NAT REDIRECT/DNS capture
the full-VPS fwmark has a local route table
sing-box has channel-a-selected-lan-full-vps-in when LAN set is non-empty
sing-box overrides selected-client DNS :53 to the strict resolver before reality-out
selected Home Reality profiles have auth_user rules before the managed split
non-selected devices and profiles keep the managed-domain split
```

### Channel A Cold Fallback Absence

```sh
iptables -t mangle -S PREROUTING | grep 'wgs1 -j RC_VPN_ROUTE'
iptables -t mangle -S RC_VPN_ROUTE
ip rule show | grep '0x1000'
ip route show table wgc1
```

Expected:

```text
no active wgs1/wgc1 runtime hooks
no RC_VPN_ROUTE
no fwmark 0x1000 rule
```

Cold fallback NVRAM is intentionally preserved, but runtime rules must not
exist unless `modules/recovery-verification/router/emergency-enable-wgc1.sh --enable` was explicitly used.

```text
-A PREROUTING -i br0 -j RC_VPN_ROUTE
-A OUTPUT -j RC_VPN_ROUTE
-A PREROUTING -i wgs1 -m set --match-set STEALTH_DOMAINS dst ...
```

### DNS

```sh
grep '^conf-file=/jffs/configs/dnsmasq-vps-managed.conf.add$' /jffs/configs/dnsmasq.conf.add
grep '^server=/browserleaks.com/127.0.0.1#<dnscrypt-port>$' /jffs/configs/dnsmasq-vps-managed.conf.add
grep '@wgc1' /jffs/configs/dnsmasq.conf.add
netstat -nlp 2>/dev/null | grep ':<dnscrypt-port> '
```

Expected:

- managed DNS include exists and contains managed foreign domains pointed at the dnscrypt-backed local forwarder.
- RU/direct/default domains are absent from the managed DNS include.
- active `@wgc1` entries do not exist.
- dnscrypt listens on `127.0.0.1:<dnscrypt-port>` and routes DoH through sing-box SOCKS/Reality.
- `vps-dns-in` may still listen locally for DNS hijack compatibility, but it is
  not the primary generated target for managed-domain dnsmasq entries.
- On VPS, public DNS `:53` is closed. Optional restricted DNS listeners, when
  enabled, are not public and are reachable only from their intended private
  source.

### VPS Port Boundary

Use two firewall layers: provider firewall and host firewall. They must agree.

Expected:

- public TCP/443 is open for the router source so Caddy/layer4 can accept
  Reality traffic;
- public TCP/UDP 53 is denied;
- SSH/admin ports are restricted to operator/control sources and are not part of
  the data-plane Reality health decision;
- optional private DNS ports are not exposed to the public internet.

Examples with placeholders only:

```sh
# Provider firewall:
#   allow TCP/443 from <router_wan_or_allowed_source>
#   deny TCP/UDP/53 from Internet
#
# VPS host firewall:
sudo ufw allow proto tcp from <router_wan_or_allowed_source> to any port 443 comment 'GhostRoute Reality/Caddy'
sudo ufw deny 53/tcp comment 'No public DNS'
sudo ufw deny 53/udp comment 'No public DNS'
sudo ss -tulpn | grep ':443'
```

If the router can resolve managed domains through dnsmasq but Reality egress
times out, check Caddy listening on public TCP/443 and both firewall layers
before changing catalogs.

### ipsets

```sh
ipset list STEALTH_DOMAINS | awk '/^Number of entries:/ {print $4}'
ipset list VPN_DOMAINS | awk '/^Number of entries:/ {print $4}'
ipset list VPN_STATIC_NETS | awk '/^Number of entries:/ {print $4}'
```

`STEALTH_DOMAINS` is populated dynamically after DNS resolution. A low value
immediately after restart is not necessarily a failure. `VPN_DOMAINS` should not
exist in steady state. `VPN_STATIC_NETS` should exist because Channel A still
uses that historical static-CIDR set name.

---

## Deploy Sequence

Use this order after changing local repo files:

```bash
ROUTER=<router_lan_ip> ./deploy.sh
cd ansible
ansible-playbook playbooks/20-stealth-router.yml
ansible-playbook playbooks/99-verify.yml --limit routers
cd ..
./verify.sh
./modules/ghostroute-health-monitor/bin/router-health-report
```

Why both deploy mechanisms exist:

- `deploy.sh` manages historical router scripts, dnsmasq managed blocks and catalogs.
- Ansible manages `sing-box`, `dnscrypt-proxy`, stealth redirect init,
  reboot-safe Channel A hooks, runtime env, catalogs and VPS/router Reality
  pieces.

The router Ansible path must install these files for Channel A to survive reboot
and Merlin firewall rebuilds:

```text
/jffs/scripts/firewall-start
/jffs/scripts/nat-start
/jffs/scripts/cron-save-ipset
/jffs/scripts/services-start
/jffs/scripts/stealth-route-init.sh
/jffs/scripts/ghostroute-runtime.env
/jffs/addons/x3mRouting/domain-auto-add.sh
/jffs/addons/x3mRouting/update-blocked-list.sh
```

Post-deploy invariants:

- `STEALTH_DOMAINS` is `hash:ip`, not `hash:net`.
- `firewall-start` restores persisted entries by replaying `add
  STEALTH_DOMAINS ...`, not by replaying the saved `create` line.
- `stealth-route-init.sh` installs both REDIRECT rules and both UDP/443 DROP
  rules.
- `update-blocked-list.sh` can refresh via SOCKS or direct fallback and
  `./verify.sh` reports blocked-list freshness as OK.

---

## Switch LAN Back To WGC1 Temporarily

Use only as an emergency rollback if Channel A is unhealthy.

Implementation intent:

1. Hook `RC_VPN_ROUTE` back to `br0`.
2. Disable or remove Channel A REDIRECT rules in `stealth-route-init.sh`.
3. Optionally handle router `OUTPUT` explicitly only if needed.
4. Deploy and verify.

Concrete files:

```text
modules/routing-core/router/firewall-start
ansible/roles/stealth_routing/templates/stealth-route-init.sh.j2
modules/shared/lib/router-health-common.sh
ansible/playbooks/99-verify.yml
```

Expected rollback matrix:

| Source | Egress after rollback |
|---|---|
| `br0` | `wgc1` |
| `OUTPUT` | main routing unless a separate explicit rule is added |
| `wgs1` | `wgc1` |

Do not leave both `RC_VPN_ROUTE` and REDIRECT rules active for the same LAN source unless you intentionally design precedence.

---

## Move Remote WGS1 Clients To Channel A

Not the current baseline.

Channel A now has a narrow TPROXY path for selected home Wi-Fi/LAN full-VPS
source IPs, but active `wgs1` remains outside the production baseline. Moving
`wgs1` to Channel A should be designed separately instead of reusing the LAN
selected-device override by accident. A naive mangle mark is not enough in the
current REDIRECT model.

Implementation options:

- Keep active `wgs1` disabled, which is the supported baseline.
- Add explicit client-side VLESS/Home Reality profiles for those remote devices.
- Design a separate router-side proxy path for `wgs1` only if there is a strong reason to restore it later.

Acceptance for the current baseline:

```sh
iptables -t mangle -S PREROUTING | grep 'wgs1 -j RC_VPN_ROUTE'
iptables -t mangle -S PREROUTING | grep 'wgs1.*STEALTH_DOMAINS' && echo "unexpected"
```

---

## Add A Domain To The Active Catalog

Managed domains should be present in the single active catalog:

```text
configs/dnsmasq-stealth.conf.add
```

Example:

```text
ipset=/example.com/STEALTH_DOMAINS
```

No new `server=/example.com/...@wgc1` lines are needed.

Deploy:

```bash
ROUTER=<router_lan_ip> ./deploy.sh
cd ansible && ansible-playbook playbooks/20-stealth-router.yml
```

Warm and verify:

```sh
nslookup example.com 127.0.0.1
ipset list STEALTH_DOMAINS | grep <resolved-ip>
iptables -t nat -vnL PREROUTING | grep 'redir ports <lan-redirect-port>'
```

---

## Client QR Operations

Generate client profiles:

```bash
cd ansible
ansible-playbook playbooks/30-generate-client-profiles.yml
```

Local artifacts:

```text
ansible/out/clients/router.conf
ansible/out/clients-home/iphone-1.png
ansible/out/clients-home/iphone-1.conf
ansible/out/clients-home/macbook.png
ansible/out/clients-home/macbook.conf
ansible/out/clients-home/qr-index.html
```

Security rule:

- Real files under `ansible/out/clients/` and `ansible/out/clients-home/` are operational secrets.
- Do not paste real VLESS URI or QR payload in issues/docs/chat.
- Documentation may use fake placeholders only.

Fake example:

```text
vless://00000000-0000-4000-8000-000000000000@example.invalid:443?type=tcp&security=reality&pbk=FAKE_PUBLIC_KEY&sid=FAKE_SHORT_ID&sni=gateway.icloud.com&fp=chrome#example-client
```

---

## Troubleshooting Quick Map

| Symptom | First checks |
|---|---|
| LAN site does not use Reality exit | `STEALTH_DOMAINS`, REDIRECT `:<lan-redirect-port>`, UDP/443 DROP, sing-box log |
| Emergency WGC1 fallback unexpectedly active | `wgs1`, `RC_VPN_ROUTE`, `0x1000`, table `wgc1`, emergency script state |
| DNS looks wrong | managed dnsmasq include, dnscrypt listener/SOCKS path, `vps-dns-in` compatibility listener, no active `@wgc1`, app-level DoH/DoT |
| Static service broken | `VPN_STATIC_NETS`, REDIRECT counters, source-specific route |
| Reality tunnel down | `sing-box` status/log, VPS Caddy/Xray, `99-verify.yml` |

Full guide: [troubleshooting.md](../../../docs/troubleshooting.md).
