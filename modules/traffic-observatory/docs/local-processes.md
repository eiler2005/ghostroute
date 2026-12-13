# Private Linux process comparison

Use this one-shot diagnostic on an operator-controlled Linux host to check
which executable held a socket during a short router counter interval. It
adds no traffic facts, makes no routing changes and never feeds the Console.
A process can carry several services. Its bytes do not establish which
service the user watched or how much traffic it used outside the interval.

## Manual comparison

Use a trusted workstation checkout, the [isolated router lab](traffic-lab.md)
with process-snapshot support, synchronized clocks and an existing, authorized
SSH alias for the Linux host. Confirm its host key independently and review
the alias configuration before use. The tool does no discovery or enrollment.
The account must be able to inspect the relevant processes in the host's
network and mount namespaces. Skip the check if access is unavailable.

Set NAS_ALIAS privately to the existing alias. Run once during the activity
of interest. Keep stdout private.

    ./modules/traffic-observatory/bin/traffic-lab-processes --nas "$NAS_ALIAS"

Optionally add --roles "$PRIVATE_ROLES". Use a regular operator-owned file
outside the repository with mode 0400 or 0600, no symlinks or hard links.
Supply a JSON object mapping exact absolute executable paths to neutral
roles, for example {"/example/application":"media_player"}. Use up to
64 entries. Each role starts with a lowercase ASCII letter and contains
only lowercase letters, digits and underscores, up to 32 characters.
Only the selected Linux host receives this map.

The command takes a router snapshot, executes the source from the checkout
over non-interactive SSH, waits three seconds and reads the router again.
SSH verifies the stored host key and disables forwarding. The command sends
a fresh random key through stdin. It installs no agent and saves no report.
Use a private workstation without persistent swap or terminal recording.

The output groups upload, download and total bytes into roles and anonymous
executable hashes. The top-level up, down and bytes already include both
groups. Count each delta once. A zero result means no measurable match.
The comparison requires the entire host observation inside a positive
router interval of at most 60 seconds. Both router snapshots must agree on
the flow and connection identity. A decrease in either direction discards
that flow. Missing observations, malformed data or clock mismatch can make
the command return status unavailable and exit 1. Do not treat this as zero
usage. Each run has a different key, so anonymous hashes cannot be joined
across runs.

## Standalone host source

On the authorized Linux host, the following Python example runs the source
locally from a trusted checkout. It sends nothing over the network. The
caller keeps the result in memory and prints only aggregate counts.

    import json, secrets, subprocess

    request = {"key": secrets.token_hex(32)}
    response = subprocess.run(
        ["python3", "-I", "-S", "-B", "modules/traffic-observatory/router/lan-local-processes.py"],
        input=(json.dumps(request) + "\n").encode(), stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, timeout=7, check=True,
    )
    sample = json.loads(response.stdout)
    print(len(sample["flows"]), sample["unknown"], sample["excluded"])

The v1 source expects one UTF-8 JSON line up to 32 KiB with key (64 lowercase
hex digits from a cryptographic random source) and an optional roles object.
Only pipes and unnamed local socket pairs are accepted. It disables core
dumps, caps its address space at 80 MiB and requires memory locking if
swap is active. It refuses hidden process mounts or denied descriptor scans.
Each observation allows five seconds, 4,096 socket rows, 4,096 processes
and 65,536 descriptors per pass. Failure returns an empty unavailable
response. No raw endpoints, user or process names, arguments or paths are
exported. Role labels are visible in the report.

An ok response includes schema_version 1, started_at and ended_at in Unix
seconds, flows mapping flow digests to executable digests and roles mapping
observed executable digests to approved labels. Both digests are lowercase
hex HMAC-SHA256 with the decoded one-time key. The flow input is the ASCII
prefix ghostroute-flow-v1, a NUL and network-order bytes packed with
!B4sH4sH for IP protocol, local IPv4, local port, peer IPv4 and peer port.
The executable input is ghostroute-process-v1, a NUL and the filesystem
bytes of the executable path.

## Interpretation limits

The source compares two IPv4 socket tables and two descriptor scans. It
requires a unique process, consistent UID, PID, start time, executable and
socket inode. Unknown counts unresolved candidate tuples across the two
tables. Excluded counts ineligible rows in the final table, including
listeners, wildcard endpoints and unconnected UDP. A potentially overlapping
UDP socket can also invalidate a connected candidate. IPv6, short-lived
sockets and addresses translated before the router may be missed. Sampling
cannot prove ownership throughout the entire interval. Interpreters, proxies
and applications sharing the same executable path share a digest.

Run the offline fixtures from the repository root.

    python3 -I -S -B tests/test-lan-local-processes.py
    python3 -I -S -B tests/test-traffic-lab-processes.py
