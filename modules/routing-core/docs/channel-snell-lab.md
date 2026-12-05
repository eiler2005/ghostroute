# Channel Snell lab

This additive home-first experiment uses Snell v4 client semantics (the server
calls the compatible implementation v5) and an outer **ShadowTLS v3** transport
in strict mode. Snell v6 is not selected. Three independent
listeners each have distinct Snell and ShadowTLS credentials. The inner Snell
inbounds have no listening socket; only the ShadowTLS listeners are public.

```mermaid
flowchart LR
  Client[New experimental client profile] --> TLS[ShadowTLS v3 strict authentication]
  TLS --> Snell[Internal Snell inbound]
  Snell --> Policy[Reviewed selected-client policy projection]
  Policy --> Direct[Ordinary destinations: home WAN]
  Policy --> Managed[Managed destinations: selected backend]
  Policy --> Sensitive[Sensitive destinations: hermes_vps]
```

## Ownership and lifecycle

Runtime files live in `/opt/etc/ghostroute-snell`; logs, lock and watcher PID
live in `/tmp/ghostroute-snell`. The independent binary is `sing-box-snell`.
The controller `channel-snell.py` supports `start`, `stop` and `status` via
`/opt/bin/python3`. Do not run its internal `watch` action manually alongside
an existing watcher. A process lock prevents duplicate ownership.

The watcher uses the existing AnyTLS policy projector to derive policy directly
from the current main configuration. It does not depend on the running anyT
data-plane process. It checks every two seconds, validates changed configuration
before starting the child, and stops its child if projection/validation fails.
This polling boundary is not atomic policy propagation. Rule-set files retain
their existing sing-box ownership and reload behavior.

Firewall ownership is limited to `GR_SNELL_IN` and three TCP port-scoped INPUT
jumps. No Channel A/B/C/D/M or anyT chains, REDIRECT, OUTPUT, DNS settings or
client artifacts are changed. `stop` removes the owned jumps and accept rules.
Use `enable` to persist the operator's choice and register minute recovery.
The runtime supervisor restores enabled Snell at boot. Use `disable` to
clear that intent and stop the lane. Plain `stop` is temporary and is used
by the emergency egress controller during guarded transitions.
A running watcher repairs its own rules after a firewall rebuild. Settings are immutable during an experiment;
stop and review before changing listener assignments.

The controller records bounded lifecycle events in `lifecycle.jsonl` under
the persistent Snell directory. A recent policy check indicates that the
watcher applied policy and rules. An authenticated probe is separate evidence.

## Policy and security

The projection retains router DNS enforcement, private/literal IPv6 rejection,
UDP/443 rejection, the managed split, and sensitive fail-closed routing. It
does not add automatic sensitive fallback. Client-side bypasses and hidden
hostnames remain outside this guarantee.

ShadowTLS is a separate authenticated camouflage layer, not a guarantee against
DPI. A forum success report on one network does not establish availability on
another. Snell's documented lack of forward secrecy and dedicated replay
protection must still be understood; use end-to-end HTTPS for application data.
Never use `unsafe-raw`, disable certificate verification, expose a naked Snell
listener, or replace a production anyT profile for this experiment.

ShadowTLS `strict_mode` is part of ShadowTLS v3 authentication. It does not
require `X25519MLKEM768` and does not turn the separate Snell stream into
end-to-end TLS. For a strict client-to-router hybrid handshake, use a separate
TLS-based ingress with its own profile. Keep the existing Snell imports
unchanged unless a migration is approved.

The Snell watcher can separately enforce hybrid REALITY on router-to-VPS
connections. Install the qualified patched engine as `strict/sing-box-snell`
under the Snell runtime directory, with its SHA-256 in
`strict-reality.sha256`. Build with the current Snell policy's features,
including `with_v2ray_api` when statistics are enabled. The watcher checks the
digest before starting a child and does not fall back if the pinned artifact
is missing or invalid. Restart only the Snell watcher, then verify every
existing slot and its managed and direct paths. Removing the pin and restoring
the previous watcher state rolls back this egress change without changing the
client transports, rules, or credentials.

## Private profiles and acceptance

Three private slots live under ignored `ansible/out/channel-snell/`. Each has
a matching sing-box JSON client and a Shadowrocket text profile. The JSON
transport chain is exercised by authenticated probes. The Shadowrocket text
import and preservation of its ShadowTLS fields require real-client acceptance;
do not treat a successful text import or a green TCP test as proof.

The private bundle also contains `Channel-Snell-01.png` through
`Channel-Snell-03.png`, matching `.uri` files and `qr-index.html`. Generate them
from the existing three identities without rotating settings:

```sh
python3 modules/routing-core/bin/channel-snell-profile ansible/out/channel-snell
```

The URI shape was obtained from Shadowrocket's own QR export of a manually
entered **fictional** Snell v4 / ShadowTLS v3 node. It encodes the inner Snell
identity as URL-safe Base64 and the `shadow-tls` query field as Base64 JSON with
version, cover name and outer password. No online QR/conversion service is used.
The exporter refuses a conflicting existing URI. Settings, text/JSON profiles,
server listeners and anyT imports are unchanged. Real QR/URI files remain ignored
credential material; do not commit or publish them.

Import using Shadowrocket **Home → Scan QR Code**, not the Config rule-file
import. Confirm the node reports **SNELL / SHADOW-TLS3** and retains Snell version
4, plugin version 3 and its cover name. Local PNG round-trip decoding verifies
the exact URI, not phone import or cellular connectivity. Those remain separate
acceptance steps; do not promote the lab merely because its QR scans.

Before accepting a phone profile, verify Snell v4 and ShadowTLS v3, cover name,
both passwords, and enabled certificate verification in the imported client.
Then compare the same phone/network against anyT: native application messages,
fresh media, HTTPS, video playback, reconnect, and bad-credential rejection.
The server probe covers authenticated application handshakes, ordinary and
sensitive HTTPS, YouTube HTML, wrong inner/outer credentials, and private/IPv6
rejection. HTML fetch does not establish video playback; router loopback probes
do not establish cellular reachability or censorship resistance.

## Upgrade and rollback

### Version boundaries

The compatibility binary is sing-box **1.14.4**. The separately pinned
strict-REALITY egress engine uses patched sing-box **1.14.7**. The server-side Snell
implementation/version label must not be confused with the **v4 client profile**;
the outer transport is **ShadowTLS v3**, not REALITY. The three existing QR
payloads encode that combination and must retain both authentication layers.
Updating the main Entware binary does not automatically update `sing-box-snell`.

Snell changes the client-to-router hop. Managed and sensitive destinations still
use the policy-selected post-router backend. Therefore a backend compatibility
regression can affect a Snell client even when its ShadowTLS handshake succeeds.
The [software compatibility matrix](../../../docs/software-compatibility.md)
records the sensitive-egress core hold and the distinction between tested paths
and installed versions. A working anyT or router loopback probe is not cellular
acceptance of Snell. The three experimental profiles retain their lab status.
Enable boot recovery with the controller's `enable` action.

Keep the proven Entware binary and configuration before updating any shared
runtime. A package upgrade can replace `/opt/etc/init.d/S99sing-box`; restore
the repo-managed rendered init script before relying on its `status`, zombie
handling and recovery contract. Validate the candidate against main and anyT
configurations before activation. Run `channel-anyt-check`, all eight private
identity probes, the platform active deploy gate, and channel-specific checks
after activation. Preserve old package metadata/packages as well as binaries
when a complete package downgrade is required; restoring one executable alone
does not roll back opkg's package database.

For lab rollback, stop the watcher and keep the private profiles/settings for
later review. Production routes and existing QR imports require no migration.

Local tests: `python3 tests/test-channel-snell-policy.py` and
`python3 tests/test-channel-snell-profile.py`. The profile tests compare a fake
native-export fixture and cover outer-password/SNI preservation, IPv6 syntax,
encoding and invalid-field rejection.

References: [Snell inbound](https://sing-box.sagernet.org/configuration/inbound/snell/),
[Snell outbound](https://sing-box.sagernet.org/configuration/outbound/snell/),
[ShadowTLS inbound](https://sing-box.sagernet.org/configuration/inbound/shadowtls/),
[ShadowTLS outbound](https://sing-box.sagernet.org/configuration/outbound/shadowtls/),
[Snell security and versions](https://kb.nssurge.com/surge-knowledge-base/release-notes/snell).
