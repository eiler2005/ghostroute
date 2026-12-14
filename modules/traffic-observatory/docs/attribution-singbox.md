# Connection host candidates from sing-box

This experiment runs on a private test machine. It leaves the router,
production proxies and Console untouched. Direct connections that bypass
the test proxy have no corresponding events. A host in this stream is
evidence for a possible connection name. It cannot prove a DNS lookup,
an application or an Internet crossing.

## Test the reader first

Run from the repository root. The first command needs only Python.
The second adds a local gRPC fixture using an isolated optional dependency.
It verifies the method, request interval, response decoding, authenticated
subscription and rejection of an invalid test secret. The fixture emulates
the server. It cannot validate the installed firmware or its build flags.

```sh
python3 -B tests/test-attribution-singbox.py
uv run --isolated --no-project --with grpcio-tools==1.80.0 python -B tests/test-attribution-singbox.py --loopback
```

[singbox_observation.proto](../tools/attribution/singbox_observation.proto)
projects the [1.14.4 wire schema](https://github.com/SagerNet/sing-box/blob/v1.14.4/daemon/started_service.proto#L147-L189)
onto a single method. The client discards user, process, policy and outbound
metadata. Use the same version for the isolated instance. Verify the binary
can start the API and track connections before interpreting an empty result.

### Reference check with a real binary

The [official 1.14.4 release](https://github.com/SagerNet/sing-box/releases/tag/v1.14.4)
for Darwin arm64 passed an isolated loopback check after verification of the
archive SHA-256 against GitHub release metadata. A disposable direct TCP
inbound forwarded one synthetic HTTP request to a local responder. The
instance had HTTP sniffing enabled, a random API secret, no dashboard and
outbound connectivity restricted to loopback by the OS sandbox.

The server rejected a wrong secret. The authenticated subscription began
with a reset. Both NEW and CLOSED reported the test host, protocol, numeric
endpoints, connection ID and start time. The opening omitted zero totals
and CLOSED carried both directional totals. Reconnecting replayed the closed
ID in the next reset. The reader gave the local direct connection zero
credit. This verifies the transport and event layout on that platform.
The router build, transparent ingress and real-world name coverage require
separate validation.

## Collect one private interval

The [API service](https://github.com/SagerNet/sing-box/blob/v1.14.4/docs/configuration/service/api.md)
also permits control operations. Use a disposable instance with a test-only
configuration under an isolated account. Bind solely to IPv4 loopback on
an unused port. Use a fresh high-entropy secret and disable the dashboard,
private network access and browser access. Set an explicit restricted
origin because an empty CORS list permits any origin. Leave reverse DNS
mapping, fake addresses, destination rewriting and debug logging disabled.
Use transparent test traffic whose original numeric address and client
tuple survive redirection. Confirm which protocols the test proxy sniffs.

The [optional client](../tools/attribution/singbox_subscribe.py) uses
[gRPC local credentials](https://grpc.github.io/grpc/python/grpc.html#grpc.local_channel_credentials)
on loopback. Local TCP does not encrypt the transport. Run only on a trusted
isolated machine. Supply the disposable secret as one line from an inherited
pipe on standard input. Never pass it in command arguments. Standard output
contains private evidence. Pipe it to a local consumer with recording disabled.
For example, with the secret pipe already open on descriptor 3, this smoke
check prints only a candidate count.

```sh
set -o pipefail
cd modules/traffic-observatory/tools/attribution
uv run --isolated --no-project --with grpcio-tools==1.80.0 \
  python -B singbox_subscribe.py --port "$LAB_PORT" --seconds 60 <&3 |
  python3 -B -c 'import sys, singbox_events as s; print(sum(1 for _ in s.read_hosts(sys.stdin)))'
```

The client accepts 1–300 seconds, requests one-second traffic updates and
publishes a bounded JSON-lines window after its deadline. A missing initial
reset, authorization failure, interruption or limit breach prevents
publication. Discard the result if either command fails. Retire the isolated
instance and secret when finished. No production service restart is needed.

## Interpret the projection

- Pass one JSON object per batch to `singbox_events.read_hosts(lines)`.
  Preserve batch boundaries and the initial reset. The server
  [replays both active and closed IDs](https://github.com/SagerNet/sing-box/blob/v1.14.4/daemon/started_service.go#L845-L868)
  on subscription. These entries supply no new candidates. Numeric event
  codes, symbolic enum names and the omitted default NEW are accepted.
- The reader requires an unambiguous ID, original source and destination IP
  with ports, millisecond start time and a valid domain. Eligible sources are
  HTTP or TLS over transparent TCP and QUIC over transparent UDP. A name
  inferred from an encrypted outer handshake still needs independent proof.
- A slice retains at most 8,192 IDs and 16 MiB of JSON. Conflicting identities,
  decreasing cumulative totals or mismatched closes remove the affected
  candidate. Missing resets, malformed batches and over-limit slices fail
  the comparison. A valid idle slice can report zero candidates.
- Join by tuple, unique lease and opening time. Reject ambiguous matches and
  conflicts with independent observations. Count the measured flow once.
  Updates and closing totals supply no additional bytes. Keep DNS-only and
  all-source name coverage separate.
