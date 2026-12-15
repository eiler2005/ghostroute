#!/opt/bin/python3
"""One volatile conntrack ledger. Discard the entire instance on input loss."""
import math
import time

MAX_FLOWS = 6000
MAX_EVENTS = 2 * MAX_FLOWS
MAX_ANSWERS = 16000
MAX_NAMES = 32
MAX_EVIDENCE = 60000
HOST_WINDOW = 3
READ_BATCH = 0.1
CONFLICT = object()


def counters(up, down):
    if any(type(n) is not int or not 0 <= n < 2**64 for n in (up, down)):
        raise ValueError("invalid conntrack counter")
    return up, down


class Ledger:
    """Track one generation per tuple and CTA_ID. Call boundary before draining."""

    def __init__(self):
        self.at = None
        self.leases = {}
        self.dns = {}
        self.blocked = {}
        self.global_until = 0
        self.answers = 0
        self.flows = {}  # (tuple, CTA_ID) -> upload, download, pinned name, source
        self.missing = set()
        self.closed = {}
        self.retired = set()
        self.events = 0
        self.observations = 0
        self.recent = {}  # tuple -> generation, opening time, eligible names at birth
        self.hosts_after = {"tcp": 0, "udp": 0}
        self.opened_udp = set()
        self.unnamed_udp_no_open = 0
        self.reason = {}
        self.unnamed = {}  # Only unnamed increments at the most recent boundary.

    def _observe(self):
        # Repeated answers for one peer can consume CPU without adding keys.
        self.observations += 1
        if self.observations > MAX_EVIDENCE:
            raise ValueError("evidence capacity")

    def on_dns(self, stamp, client, remote, name, ttl):
        """Only paired answers validated by the DNS reader. A zero TTL revokes."""
        self._observe()
        if client not in self.leases or stamp < int(self.at):
            return
        if not math.isfinite(stamp) or type(ttl) is not int or ttl < 0 or not 0 < len(name) <= 253:
            raise ValueError("invalid DNS evidence")
        peer = client, remote
        name = name.lower().removesuffix(".")
        end = stamp + min(ttl, 3600)
        if peer in self.blocked:
            self.blocked[peer] = max(self.blocked[peer], end)
            return "peer"
        names = self.dns.get(peer, {})
        if name in names:
            previous, expiry = names[name]
            if stamp < previous:
                return
            if stamp == previous:
                end = min(end, expiry)
        else:
            # Never evict a competing answer and turn ambiguity into a match.
            # A blocked pair replaces at least one slot. If even that cannot
            # fit, suppress new bindings until all omitted answers expire.
            if len(names) >= MAX_NAMES or self.answers + len(self.blocked) >= MAX_ANSWERS:
                if names:
                    self.blocked[peer] = max(end, max(t[1] for t in names.values()))
                    self.answers -= len(names)
                    del self.dns[peer]
                    return "peer"
                self.global_until = max(self.global_until, end)
                return "global"
            self.dns[peer] = names
            self.answers += 1
        names[name] = stamp, end

    def on_event(self, kind, key, identity, up, down, stamp=None):
        if key[0] not in self.leases:
            return
        self.events += 1
        if self.events > MAX_EVENTS:
            raise ValueError("event capacity")
        generation = key, identity
        if generation in self.retired:
            return
        if kind == "close":
            pair = None if up is None or down is None else counters(up, down)
            if generation in self.closed and self.closed[generation] != pair:
                pair = CONFLICT
            self.closed[generation] = pair
            return
        if kind != "open":
            raise ValueError("invalid event kind")
        if generation in self.flows or generation in self.closed:
            return  # A late NEW after the dump must never reset a baseline.
        if len(self.flows) >= 3 * MAX_FLOWS:
            raise ValueError("flow capacity")
        born = time.time() if stamp is None else stamp
        if not math.isfinite(born) or born < self.at:
            raise ValueError("invalid opening time")
        blocked = self.global_until or key[:2] in self.blocked
        names = {} if blocked else self.dns.get(key[:2], {})
        choices = tuple(name for name, (start, end) in names.items() if start <= born < end)
        label = (choices[0], "dns") if len(choices) == 1 else ("", "")
        self.flows[generation] = 0, 0, *label
        if key[3] == "udp":
            self.opened_udp.add(generation)
        if not label[0]:
            self.reason[generation] = ("dns_capacity" if blocked else "ambiguous_dns" if choices else
                                       "observer_off" if born < self.hosts_after[key[3]] else "no_name")
        if blocked:
            self.recent[key] = None, born, ()
        elif born >= self.hosts_after[key[3]]:
            prior = self.recent.get(key)
            # A packet queued during rapid tuple reuse cannot distinguish IDs.
            ambiguous = prior and born - prior[1] <= HOST_WINDOW
            self.recent[key] = (None if ambiguous else generation, born, choices)

    def candidate(self, stamp, key, batch_start):
        """Check eligibility before spending QUIC work, then again at binding."""
        if key not in self.recent:
            return False
        generation, born, _ = self.recent[key]
        if (generation is None or generation in self.closed or not math.isfinite(stamp)
                or stamp - born > HOST_WINDOW or key[3] not in ("tcp", "udp")):
            return False
        # A QUIC Initial can itself trigger NEW. The packet socket can be
        # ready before netlink in the same drain. Do not retain orphan names
        # across drains or bind one to a reused tuple, even after a slow close.
        if stamp >= born:
            return True
        return (key[3] == "udp" and batch_start is not None and
                self.at <= batch_start <= stamp and born - batch_start <= READ_BATCH and
                not any(k == key and (k, ident) != generation
                        for group in (self.flows, self.closed, self.retired) for k, ident in group))

    def on_host(self, stamp, key, name, *, batch_start=None):
        """An opening TLS/QUIC host can disambiguate a live set, never override it."""
        if not 0 < len(name) <= 253 or not self.candidate(stamp, key, batch_start):
            return
        generation, born, choices = self.recent[key]
        name = name.lower().removesuffix(".")
        up, down, pin, source = self.flows[generation]
        if (pin and pin != name) or (choices and name not in choices):
            self.flows[generation] = up, down, "", ""
            self.reason[generation] = "conflict"
            self.recent[key] = None, born, ()
        elif not pin:
            self.flows[generation] = up, down, name, "tls" if key[3] == "tcp" else "quic"
            self.reason.pop(generation, None)
            return stamp < born

    def disable_hosts(self, transport):
        self.hosts_after[transport] = math.inf
        self.recent = {k: v for k, v in self.recent.items() if k[3] != transport}
        for generation, (up, down, _, source) in self.flows.items():
            if generation[0][3] == transport and source in ("tls", "quic"):
                self.flows[generation] = up, down, "", ""
                self.reason[generation] = "observer_off"

    def resume_hosts(self, transport, now):
        # Drain queued births for one whole association window. No label
        # may be attached to a connection opened during the blind period.
        self.hosts_after[transport] = now + HOST_WINDOW

    def boundary(self, snapshot, leases, now):
        """Return verified increments once. Empty input is a valid baseline."""
        if not math.isfinite(now) or (self.at is not None and now <= self.at):
            raise ValueError("non-increasing boundary")
        if len(snapshot) > MAX_FLOWS or len(leases) > MAX_FLOWS:
            raise ValueError("snapshot capacity")
        stable = {client for client, owner in leases.items() if owner and self.leases.get(client) == owner}
        current = {(key, ident): counters(up, down) for key, (ident, up, down) in snapshot.items()
                   if key[0] in leases}
        rows, following = [], {}
        self.unnamed.clear()
        self.unnamed_udp_no_open = 0
        retired = set(self.closed)
        for generation in current.keys() | self.closed.keys():
            key, ident = generation
            prior = self.flows.get(generation) if key[0] in stable else None
            sample = current.get(generation)
            end = self.closed.get(generation)
            if generation in self.retired:
                retired.add(generation)
                continue
            if generation in self.missing and sample is not None:
                # The previous dump omitted this generation. An active flow
                # must rebase instead of assigning two slots to the latest.
                prior = None
            if end is CONFLICT or (end and sample and (end[0] < sample[0] or end[1] < sample[1])):
                continue
            # A complete DESTROY includes the overlapping dump. An incomplete
            # one can still leave a usable pair of independently read snapshots.
            pair = end or sample
            if pair is None:
                continue
            up, down = pair
            name = source = ""
            if prior and up >= prior[0] and down >= prior[1]:
                name, source = prior[2:]
                if up > prior[0] or down > prior[1]:
                    rows.append((key, ident, up - prior[0], down - prior[1], name, source))
                    if not name:
                        self.unnamed[generation] = self.reason.get(generation, "no_open")
                    if key[3] == "udp" and not name and generation not in self.opened_udp:
                        self.unnamed_udp_no_open += up - prior[0] + down - prior[1]
            if generation not in self.closed:
                following[generation] = up, down, name, source
                if prior and (up < prior[0] or down < prior[1]):
                    self.recent.pop(key, None)
                if not prior or up < prior[0] or down < prior[1]:
                    self.opened_udp.discard(generation)
                    self.reason.pop(generation, None)

        # A dump can omit a connection already waiting in the event queue.
        # Retain exactly one grace interval for its final counters.
        missing = {generation for generation in self.flows
                   if generation[0][0] in stable and generation not in current
                   and generation not in self.closed and generation not in self.missing}
        following.update((generation, self.flows[generation]) for generation in missing)
        self.flows, self.missing, self.retired = following, missing, retired
        self.opened_udp.intersection_update(following)
        self.reason = {g: reason for g, reason in self.reason.items() if g in following}
        self.closed.clear()
        self.events = self.observations = 0
        for key, (generation, born, _) in list(self.recent.items()):
            if key[0] not in stable or not 0 <= now - born <= HOST_WINDOW:
                del self.recent[key]
            elif generation not in following:
                # Keep the reuse guard even if the old ID just closed.
                self.recent[key] = None, born, ()
        self.answers = 0
        if self.global_until < int(now):
            self.global_until = 0
        self.blocked = {peer: end for peer, end in self.blocked.items()
                        if peer[0] in stable and end >= int(now)}
        for peer, names in list(self.dns.items()):
            for name, (stamp, end) in list(names.items()):
                if peer[0] not in stable or (end <= now and stamp < int(now)):
                    del names[name]
            if not names:
                del self.dns[peer]
            self.answers += len(names)
        self.at, self.leases = now, dict(leases)
        return rows
