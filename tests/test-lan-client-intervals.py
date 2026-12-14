#!/usr/bin/env python3
"""Replay private, five-minute netlink counters through the real shell sampler."""
import hashlib
import io
import json
from pathlib import Path
import runpy
import shutil
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

ROUTER = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/router"
fixtures = runpy.run_path(str(Path(__file__).with_name("test-lan-flow-connection-deltas.py")))
ledger = runpy.run_path(str(ROUTER / "lan-client-intervals.py"))
listener = runpy.run_path(str(ROUTER / "lan-flow-events.py"))
START = 1767225600
CLIENT = "192.0.2.10"
MAC = "02:00:00:00:00:11"
OTHER_MAC = "02:00:00:00:00:22"
IDENTITY = "000000aa"


class ClientIntervals(unittest.TestCase):
    def setUp(self):
        f = self.fixture = fixtures["SamplerWindow"]()
        f.setUp()
        self.addCleanup(f.doCleanups)
        self.output = f.ram / "lan-client-intervals.json"
        shutil.copyfile(ROUTER / "lan-client-intervals.py", f.root / "lan-client-intervals.py")
        f.script.write_text(f.script.read_text()
                            .replace("/opt/bin/python3", sys.executable)
                            .replace("start_epoch=\"$(date '+%s')\"", 'start_epoch="$INTERVAL_AT"'))
        (f.root / "lan-flow-events.py").write_text("""
import os, sys
assert sys.argv[1] == "--identities"
print(os.environ["DUMP"])
""")

    def sample(self, tick, up, down, *, mac=MAC, ident=IDENTITY, counters=True, parallel=None, lease=0):
        f = self.fixture
        (f.root / "leases").write_text(f"{lease} {mac} {CLIENT} fixture *\n")
        ids, values = [], []
        if ident:
            key = f"{CLIENT}|198.51.100.20|443|tcp|10001|{ident}"
            ids.append(key)
            if counters:
                values.append(f"counter|{key}|{up}|{down}")
        if parallel:
            peer = f"{CLIENT}|198.51.100.20|443|tcp|10002|000000cc"
            ids.append(peer)
            values.append(f"counter|{peer}|{parallel[0]}|{parallel[1]}")
        dump = "\n".join([*ids, f"snapshot|{len(ids)}|{len(values)}", *values])
        # The independent shell counter has a different increment. Adding
        # it to the netlink delta would double count a single TCP connection.
        f.sample(1000 + tick, INTERVAL_AT=str(START + tick * 300), DUMP=dump)

    def intervals(self):
        report = json.loads(self.output.read_text())
        self.assertIs(type(report["at"]), int)
        self.assertEqual(self.output.stat().st_mode & 0o777, 0o600)
        deltas = {}
        for item in report["history"]:
            self.assertIs(type(item["events"]), bool)
            self.assertNotIn(item["end"], deltas)
            clients = item["clients"]
            self.assertLessEqual(len(clients), 1)
            delta = (0, 0)
            if clients:
                row = clients[0]
                self.assertEqual(row["ip"], CLIENT)
                self.assertIs(type(row["up"]), int)
                self.assertIs(type(row["down"]), int)
                delta = row["up"], row["down"]
            deltas[item["end"]] = delta
        return {end: pair for end, pair in deltas.items() if pair != (0, 0)}

    def test_large_counters_and_repeated_poll_never_replay_bytes(self):
        base = 2**38
        self.sample(0, base, 2 * base)
        self.sample(1, base + 17, 2 * base + 700)
        expected = {START + 300: (17, 700)}
        self.assertEqual(self.intervals(), expected)
        self.sample(1, base + 17, 2 * base + 700)
        self.assertEqual(self.intervals(), expected)
        self.sample(2, base + 17, 2 * base + 700)
        self.sample(3, base + 19, 2 * base + 711)
        expected[START + 900] = (2, 11)
        self.assertEqual(self.intervals(), expected)

    def test_new_mac_on_same_ip_requires_a_fresh_baseline(self):
        self.sample(0, 10, 100)
        self.sample(1, 200, 300, mac=OTHER_MAC)
        self.sample(2, 210, 301, mac=OTHER_MAC)
        self.assertEqual(self.intervals(), {START + 600: (10, 1)})

    def test_relative_lease_duration_is_not_an_expired_epoch(self):
        self.sample(0, 20, 200, lease=86400)
        self.sample(1, 21, 250, lease=86100)
        self.sample(2, 70, 800, lease=START + 500)
        self.assertEqual(self.intervals(), {START + 300: (1, 50)})

    def test_parallel_sockets_to_same_destination_are_counted_once_each(self):
        self.fixture.stub("conntrack", """cat "$FIXTURE"
            sed 's/10001/10002/g' "$FIXTURE" """)
        self.sample(0, 100, 200, parallel=(800, 900))
        self.sample(1, 115, 370, parallel=(848, 929))
        self.assertEqual(self.intervals(), {START + 300: (63, 199)})

    def test_tuple_reuse_with_larger_counters_does_not_transfer_bytes(self):
        self.sample(0, 10, 100)
        self.sample(1, 200, 300, ident="000000bb")
        self.sample(2, 208, 303, ident="000000bb")
        self.assertEqual(self.intervals(), {START + 600: (8, 3)})

    def test_one_direction_reset_drops_the_entire_connection_delta(self):
        self.sample(0, 500, 300)
        self.sample(1, 10, 500)
        self.sample(2, 20, 508)
        self.assertEqual(self.intervals(), {START + 600: (10, 8)})

    def test_missing_identity_or_missing_netlink_counters_cannot_bridge_a_gap(self):
        self.sample(0, 10, 100)
        self.sample(1, 200, 300, ident=None)
        self.sample(2, 210, 310)
        self.sample(3, 240, 340, counters=False)
        self.sample(4, 250, 350)
        self.sample(5, 270, 355)
        self.assertEqual(self.intervals(), {START + 1500: (20, 5)})


class PartialHostLab(unittest.TestCase):
    key = f"{CLIENT}|198.51.100.20|8443|udp|10001"
    born = START + 13

    def setUp(self):
        helper = ClientIntervals()
        helper.setUp()
        self.addCleanup(helper.doCleanups)
        f = self.fixture = helper.fixture
        self.ledger = helper.output
        lab = str(f.ram.resolve())
        f.env.update(GHOSTROUTE_TRAFFIC_STATE_DIR=lab, GHOSTROUTE_LAB_STATE=lab, TZ="UTC")
        f.script.write_text(f'cd "{f.root}"\n' + f.script.read_text())
        reader = f.root / "lan-client-intervals.py"
        reader.write_text(reader.read_text().replace("/tmp/ghostroute-lab/state", lab)
                          .replace("LAB_OWNER = 0", f"LAB_OWNER = {f.root.stat().st_uid}"))
        f.stub("date", 'case "$1" in +%s) echo "$INTERVAL_AT" ;; *) echo "2026-01-01T10:00:00+0000" ;; esac')
        f.stub("conntrack", """sed 's/tcp 6 100 ESTABLISHED/udp 17 100/;s/=443 /=8443 /g' "$FIXTURE" |
                              sed "s/192.0.2.10/${SRC}/g" """)
        self.stream = hashlib.sha256(f"{self.key}|{IDENTITY}|{self.born}".encode()).hexdigest()[:16]
        self.proof = f"bind|{self.key}|{IDENTITY}|{self.born}|media.example|flow_host|{self.born}|{self.stream}"
        self.poll(0)

    def poll(self, tick, *, partial=False, gap=False, extra="", event="", ident=IDENTITY, mac=MAC,
             sent=None, received=None, shell=None, day="2026-01-01"):
        f = self.fixture
        (f.root / "leases").write_text(f"0 {mac} {CLIENT} fixture *\n")
        now = START + 300*tick
        dump = "snapshot|0|0"
        if tick:
            if not gap:
                marker = "|partial" if partial else ""
                end = now - (200 if partial else 4)
                header = f"{f.baseline.stat().st_ino}|{now-299}|{end}|{day}{marker}"
                (f.ram / "lan-flow-facts.events").write_text(header + "\n" + event)
            identity = f"{self.key}|{ident}"
            dump = (f"{identity}\nsnapshot|1|1\ncounter|{identity}|"
                    f"{tick*10 if sent is None else sent}|{tick*50 if received is None else received}\n{extra}")
        f.sample(1000 + tick if shell is None else shell, INTERVAL_AT=str(now), DUMP=dump,
                 SRC=CLIENT if tick else "192.0.2.11")
        state = json.loads(self.ledger.read_text())
        self.assertEqual(state["inode"], f.baseline.stat().st_ino)
        return state["history"]

    def start(self, partial=False, proof=None):
        return self.poll(1, partial=partial, extra=proof or self.proof,
                         event=f"{self.key}|open|{IDENTITY}|{self.born}\n")

    def test_full_partial_full_and_quiet_continuation_keep_only_the_direct_pin(self):
        self.start()
        self.poll(2, partial=True)
        self.assertIn("|media.example|flow_host|", self.fixture.baseline.read_text())
        # Partial event evidence must never promote this slot to a full v3 row.
        self.assertEqual(len(self.fixture.facts.read_text().splitlines()[-1].split("|")), 20)
        self.poll(3, partial=True, sent=20, received=100)
        rows = self.poll(4)
        self.assertEqual([r["events"] for r in rows], [True, False, False, True])
        self.assertFalse(rows[2]["clients"])
        self.assertEqual([r["clients"][0]["names"] for r in rows if r["clients"]],
                         [[["flow_host", "media.example", n]] for n in (60, 60, 120)])

    def test_partial_open_retains_exact_birth_without_replaying_initial_bytes(self):
        self.start(partial=True)
        self.assertIn(f"|id-{IDENTITY}|{self.born}|", self.fixture.baseline.read_text())
        rows = self.poll(2)
        self.assertEqual([r["clients"][0]["names"] for r in rows],
                         [[["flow_host", "media.example", 60]]] * 2)

    def test_no_anchor_across_a_gap_or_invalidated_identity(self):
        for kwargs in ({"gap": True}, {"extra": "bindings_failed"}, {"mac": OTHER_MAC},
                       {"ident": "11112222"}, {"sent": 9}, {"received": 49}, {"shell": 500}, {"day": "wrong"},
                       {"event": f"{self.key}|skip\n"},
                       {"extra": self.proof.replace("media.example", "different.example")},
                       {"extra": self.proof.replace("media.example|flow_host", "|conflict")}):
            with self.subTest(kwargs=kwargs):
                self.start()
                self.poll(2, partial=True, **kwargs)
                self.assertNotIn("flow_host", self.fixture.baseline.read_text())
                self.fixture.baseline.unlink()
                self.ledger.unlink()
                self.poll(0)
        self.start()
        self.poll(3, partial=True)
        self.assertNotIn("flow_host", self.fixture.baseline.read_text())

    def test_invalid_fresh_proof_and_non_lab_handoffs_never_seed_the_next_poll(self):
        for proof in [self.proof.replace(self.stream, "0"*16),
                      self.proof.replace("flow_host", "dns_answer"),
                      self.proof.replace(f"|{self.born}|{self.stream}", f"|{self.born+4}|{self.stream}"),
                      self.proof + "\n" + self.proof.replace("media.example", "other.example")]:
            self.start(True, proof)
            self.assertNotIn("media.example", self.fixture.baseline.read_text())
            self.fixture.baseline.unlink()
            self.ledger.unlink()
            self.poll(0)
        del self.fixture.env["GHOSTROUTE_LAB_STATE"]
        self.start()
        self.poll(2, partial=True)
        self.assertNotIn("flow_host", self.fixture.baseline.read_text())


class LedgerEvents(unittest.TestCase):
    key = f"{CLIENT}|198.51.100.20|443|tcp|10001"
    other = f"{CLIENT}|198.51.100.20|443|tcp|10002"

    def shared_binding(self, descriptor, born=START + 20, stream=None):
        prefix = f"{self.key}|{IDENTITY}|{born}"
        stream = stream or hashlib.sha256(prefix.encode()).hexdigest()[:16]
        payload = f"shared-v1|{self.key.rsplit('|', 1)[0]}|{stream}|{born}|{descriptor}"
        digest = hashlib.sha256(payload.encode()).hexdigest()
        return f"bind|{prefix}|{digest}|shared|{descriptor}|{stream}"

    def test_complete_shared_sets_survive_open_continuation_and_close_without_naming_a_domain(self):
        # Generate the initial set via the real DNS binder, including both age boundaries.
        owners = {CLIENT: "owner"}
        born = START + 20
        expected = ["a.example", "b.example"]
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            (path / "events").write_text(f"{self.key}|open|{IDENTITY}|{born}\n")
            (path / "dns").write_text("".join(
                f"{time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(born - age))}|{CLIENT}|{domain}"
                "|A|198.51.100.20|answer|fixture|ok|source_seconds\n"
                for domain, age in zip(reversed(expected), [600, 0])))
            binding, = listener["bindings"](path / "events", path / "dns", path / "hosts", START + 300)
        proof = "|".join(map(str, binding))
        self.assertEqual(proof, self.shared_binding("0:a.example,600:b.example"))
        pin = (f"{CLIENT}|198.51.100.20|443|tcp|4|8|1|direct|10001|id-{IDENTITY}|"
               f"{born}|{START + 300}|" + "|".join(proof.split("|")[8:]))
        prev = dict(at=START, owners=owners, flows={})
        history = []
        for batch, fresh, baseline, evidence, previous, amount in [
                ({self.key: ("open", IDENTITY, born)}, {self.key: [IDENTITY, 4, 8]}, [pin], [proof], [], 12),
                ({}, {self.key: [IDENTITY, 10, 13]}, [pin], [], [pin], 11),
                ({self.key: ("end", IDENTITY, 11, 26, None)}, {}, [], [], [pin], 14)]:
            labels = ledger["names"](baseline, evidence, previous, batch)
            end = prev["at"] + 300
            row = ledger["interval"](prev, end, fresh, owners, batch, 0, labels)
            self.assertEqual(row["unnamed"], {"shared": amount})
            self.assertNotIn("names", row["clients"][0])
            self.assertEqual(row["clients"][0]["shared"], [[expected, amount]])
            history.append(row)
            prev.update(at=end, flows=fresh)
        report = ledger["report"](dict(history=history, at=end, owners=owners), end + 1)
        self.assertEqual(report["measured_bytes"], 37)
        self.assertEqual(report["unnamed_bytes"], {"shared": 37})
        self.assertEqual(report["clients"][0]["names"], [])
        self.assertEqual(report["clients"][0]["shared"], [[expected, 37]])
        self.assertNotIn(binding[-1], json.dumps(report))

    def test_invalid_or_reused_shared_proof_never_promotes_bytes(self):
        owners = {CLIENT: "owner"}
        prev = dict(at=START, owners=owners, flows={})
        batch = {self.key: ("close", IDENTITY, 5, 65, START + 20)}
        desc = "0:a.example,1:b.example"
        proof = self.shared_binding(desc)
        veto = f"bind|{self.key}|{IDENTITY}|{START + 20}||expired||hash"
        rejected = [[self.shared_binding(bad)] for bad in [
            "", "0:a.example", "01:a.example,5:b.example", "601:a.example,0:b.example",
            "1:a.example,2:a.example", "1:b.example,2:a.example", "0:A.example,5:b.example",
            "0:a.example,5:b.x", "0:a.example,5:b.xx-", "0:a.example,5:b." + "a"*64,
            "0:a.example,5:b.example,", "0:a.example,5:192.0.2.1", "0:a.example,5:b-.example",
            "0:a.example,5:b..example", "0:a.example,5:é.example", "0:a.example,5:b.example:x",
            "0:" + ("a" * 64) + ".example,5:b.example", ",".join(f"0:a{i:02}.ex" for i in range(33)),
            ",".join(f"0:a{i:02}.example" for i in range(32))]]
        rejected += [[proof.replace("a.example", "a.invalid")], [self.shared_binding(desc, stream="0" * 16)],
                     [self.shared_binding(desc, START + 21)], [proof.replace(IDENTITY, "000000fe")],
                     [proof.replace(self.key, self.other)], [proof, veto], [veto, proof],
                     [proof, "bindings_failed"], [proof, self.shared_binding("0:a.example,1:c.example")]]
        for evidence in rejected:
            with self.subTest(evidence=evidence):
                labels = ledger["names"]([], evidence, [], batch)
                row = ledger["interval"](prev, START+300, {}, owners, batch, 0, labels)
                self.assertEqual(sum(row["unnamed"].values()), 70)
                self.assertNotIn("shared", row["clients"][0])
        labels = ledger["names"]([], [proof], [], batch)
        row = ledger["interval"](prev, START+300, {}, owners, batch, 0, labels)
        self.assertEqual(row["clients"][0]["shared"], [[["a.example", "b.example"], 70]])
        for bad in [None, ("close", "11111111", 5, 65, START+20)]:
            row = ledger["interval"](prev, START+300, {}, owners, {self.key: bad}, 0, labels)
            self.assertFalse(any(c.get("shared") for c in row["clients"]))

    def test_late_shared_set_cannot_replace_a_veto_or_fill_a_blank_anchor(self):
        owners = {CLIENT: "owner"}
        prev = dict(at=START, owners=owners, flows={self.key: [IDENTITY, 4, 8]})
        proof = self.shared_binding("1:a.example,2:b.example", START - 10)
        prefix = (f"{CLIENT}|198.51.100.20|443|tcp|4|8|1|direct|10001|id-{IDENTITY}|"
                  f"{START - 10}|{START}|")
        for batch, current in [({}, {self.key: [IDENTITY, 11, 16]}),
                               ({self.key: ("end", IDENTITY, 11, 16, None)}, {})]:
            for source in ("expired", "conflict", ""):
                pin = f"{prefix}|{source}||{proof.split('|')[-1]}"
                labels = ledger["names"]([], [proof], [pin], batch)
                row = ledger["interval"](prev, START+300, current, owners, batch, 0, labels)
                self.assertEqual(row["unnamed"], {source or "shared": 15})
                self.assertNotIn("shared", row["clients"][0])
            # A different (even correctly signed) set cannot replace the original.
            earlier = self.shared_binding("1:a.example,2:b.example,2:c.example", START - 10)
            pin = prefix + "|".join(earlier.split("|")[8:])
            labels = ledger["names"]([], [proof], [pin], batch)
            row = ledger["interval"](prev, START+300, current, owners, batch, 0, labels)
            self.assertNotIn("shared", row["clients"][0])

    def test_shared_sets_never_displace_named_bytes_at_the_interval_budget(self):
        owners = {CLIENT: "owner"}
        prev = dict(at=START, owners=owners, flows={})
        batch = {f"{self.key[:-5]}{20000+i}": ("close", IDENTITY, 1, 0, START + 20) for i in range(120)}
        labels = {(k, IDENTITY): ("dns_answer", f"a{i:03}.example", str(START + 20))
                  for i, k in enumerate(batch)}
        normal = ledger["interval"](prev, START+300, {}, owners, batch, 0, labels)
        batch[self.key] = ("close", IDENTITY, 0, 1000000, START + 20)
        proof = self.shared_binding("1:a.example,2:b.example")
        labels.update(ledger["names"]([], [proof], [], batch))
        row = ledger["interval"](prev, START+300, {}, owners, batch, 0, labels)
        self.assertEqual(row["clients"][0]["names"], normal["clients"][0]["names"])
        self.assertNotIn("shared", row["clients"][0])
        self.assertEqual(row["unnamed"]["shared"], 1000000)

    def test_shared_sets_shed_before_ledger_size_can_drop_an_interval(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            old, new, ids, leases, event = [path / f for f in ("old", "new", "ids", "leases", "event")]
            old.touch()
            new.touch()
            leases.write_text(f"0 {MAC} {CLIENT}\n")
            owner = ledger["owners"](leases.read_text().splitlines(), START)
            inode = old.stat().st_ino
            state = path / "state"
            state.write_text(json.dumps(dict(at=START, owners=owner, flows={}, inode=inode)))
            ids.write_text("snapshot|0|0\n" + self.shared_binding("1:a.example,2:b.example") + "\n")
            event.write_text(f"{inode}|{START + 1}|{START + 290}|2026-01-01\n"
                             f"{self.key}|close|{IDENTITY}|{START + 20}|5|9\n")
            target = path / "clients"
            args = state, old, new, ids, leases, event, START + 300
            ledger["stage"](*args)
            cap = target.stat().st_size - 1
            self.assertIn("shared", json.loads(target.read_text())["history"][0]["clients"][0])
            target.unlink()
            with patch.dict(ledger["stage"].__globals__, MAX_SIZE=cap):
                ledger["stage"](*args)
            row = json.loads(target.read_text())["history"][0]
            self.assertEqual(row["unnamed"], {"shared": 14})
            self.assertNotIn("shared", row["clients"][0])

    def test_partial_batch_keeps_only_witnessed_transfers_and_counts_gap(self):
        stream = io.StringIO()
        listener["write_batch"](stream, 77, START + 2, START + 30,
            {tuple(self.other.split("|")): ("close", "000000bb", START + 12, 9, 20)}, partial=True)
        timing = {}
        batch = ledger["events"](iter(stream.getvalue().splitlines()), 77, START, START + 300, timing)
        self.assertEqual(timing, dict(partial=True, seconds=28))
        leases = {CLIENT: "owner"}
        old = dict(at=START, owners=leases, flows={self.key: [IDENTITY, 10, 30]})
        fresh = {self.key: [IDENTITY, 20, 70]}
        labels = {(self.other, "000000bb"): ("flow_host", "cdn.example", str(START + 12))}
        row = ledger["interval"](old, START+300, fresh, leases, batch, 0, labels, timing)
        report = ledger["report"](dict(history=[row], owners=leases, at=START+300), START+305)
        self.assertEqual(report["measured_bytes"], 79)
        self.assertEqual(report["clients"][0]["names"], [["flow_host", "cdn.example", 29]])
        self.assertEqual(report["unnamed_bytes"], {"event_gap": 50})
        self.assertEqual(report["event_intervals"], 0)
        self.assertEqual(report["partial_event_intervals"], 1)
        self.assertEqual(report["known_event_seconds"], 28)
        for marker in ("", "|other"):
            lines = stream.getvalue().replace("|partial", marker).splitlines()
            self.assertIsNone(ledger["events"](iter(lines), 77, START, START + 300))
        self.assertIsNone(ledger["events"](iter(stream.getvalue().splitlines()), 78, START, START + 300))

    def test_unnamed_byte_categories_sum_without_application_guesses(self):
        leases = {CLIENT: "owner"}
        keys = [self.key, self.other.replace("tcp", "udp"), self.key.replace("443|tcp", "8080|udp")]
        old = dict(at=START, owners=leases, flows={k: [IDENTITY, 0, 0] for k in keys})
        current = {k: [IDENTITY, 1, n] for n, k in enumerate(keys)}
        row = ledger["interval"](old, START+300, current, leases, {}, 0)
        self.assertEqual(row["unnamed"], dict(tcp=1, udp_443=2, udp_other=3))

    def test_partial_prefix_distinguishes_complete_lifetimes_from_gaps(self):
        leases = {CLIENT: "owner"}
        udp = self.key.replace("443|tcp", "8080|udp")
        previous = dict(at=START, owners=leases, flows={self.key: [IDENTITY, 10, 20]})
        current = {self.other: [IDENTITY, 2, 5]}
        stream = io.StringIO()
        listener["write_batch"](stream, 77, START + 2, START + 30, {
            tuple(udp.split("|")): ("close", "000000bb", START + 12, 9, 20),
            tuple(self.other.split("|")): ("open", IDENTITY, START + 13),
            tuple(self.key.split("|")): ("end", IDENTITY, 13, 30),
        }, partial=True)
        timing = {}
        batch = ledger["events"](iter(stream.getvalue().splitlines()), 77, START, START + 300, timing)
        row = ledger["interval"](previous, START + 300, current, leases, batch, 0, timing=timing)
        self.assertEqual(row["unnamed"], {"udp_other": 29, "event_gap": 20})
        self.assertEqual(row["clients"], [dict(ip=CLIENT, owner="owner", up=14, down=35)])
        self.assertTrue(row["partial_events"])
        self.assertFalse(row["events"])
        self.assertEqual(row["event_seconds"], 28)

    def test_continuity_requires_a_day_and_ignores_classifier_failures(self):
        now = START + 86400
        rows = [json.dumps(dict(slot=START + 300*i, at=START + 300*i + 295, ledger=i >= 2,
                                status="partial", reason="load", measure_reason="memory")) for i in range(288)]
        check = ledger["continuity"]
        self.assertIsNone(check(rows[1:], now)["ledger_pct"])
        self.assertEqual(check(rows, now+331)["status"], "insufficient")
        self.assertEqual(check(rows + [rows[-1]], now)["status"], "pass")
        self.assertEqual(check(rows, now)["ledger_publications"], 286)
        self.assertEqual(check(rows[:2] + rows[3:], now)["status"], "fail")
        self.assertEqual(check(rows, now)["full_slots"], 0)

    def test_crossed_duplicate_leases_are_rejected_in_any_order(self):
        rows = [f"0 {MAC} {CLIENT}", f"0 {OTHER_MAC} {CLIENT}", f"0 {OTHER_MAC} 192.0.2.11"]
        for order in (rows, rows[::-1], [rows[0], rows[2], rows[1]]):
            self.assertEqual(ledger["owners"](order, START), {})

    def test_terminal_delta_retains_only_an_uncontested_matching_pin(self):
        owners = {CLIENT: "owner"}
        old = dict(at=START, owners=owners, flows={self.key: [IDENTITY, 100, 800]})
        batch = {self.key: ("end", IDENTITY, 120, 840, None)}
        pin = (f"{CLIENT}|198.51.100.20|443|tcp|100|800|1|direct|10001|id-{IDENTITY}|"
               f"{START - 10}|stream|media.example|dns_answer|{START - 15}|hash")
        for veto in ("", "conflict", "expired"):
            proof = [f"bind|{self.key}|{IDENTITY}|{START - 10}||{veto}||hash"] if veto else []
            labels = ledger["names"]([], proof, [pin], batch)
            row = ledger["interval"](old, START + 300, {}, owners, batch, 0, labels)["clients"][0]
            self.assertEqual(row["up"] + row["down"], 60)
            self.assertEqual(row.get("names", []), [] if veto else [["dns_answer", "media.example", 60]])
        self.assertFalse(ledger["names"]([], [], [pin], {}))
        self.assertFalse(ledger["names"]([], [], [pin.replace(IDENTITY, "11112222")], batch))

    def test_partial_handoff_can_keep_direct_host_only_on_verified_continuation(self):
        owners = {CLIENT: "owner"}
        old = dict(at=START, owners=owners, flows={self.key: [IDENTITY, 100, 800]})
        pin = (f"{CLIENT}|198.51.100.20|443|tcp|100|800|1|direct|10001|id-{IDENTITY}|"
               f"{START - 10}|{START}|media.example|flow_host|{START - 10}|hash")
        timing = dict(partial=True, seconds=100)
        current = {self.key: [IDENTITY, 110, 850]}
        for batch, previous, proof, expected in [
                ({}, pin, [], 60),
                ({}, pin.replace("flow_host", "dns_answer"), [], 0),
                ({}, pin.replace(IDENTITY, "11112222"), [], 0),
                ({}, pin, [f"bind|{self.key}|{IDENTITY}|{START - 10}||conflict||hash"], 0),
                ({}, pin, ["bindings_failed"], 0),
                (None, pin, [], 0)]:
            labels = ledger["names"]([], proof, [previous], batch, partial=True)
            row = ledger["interval"](old, START+300, current, owners, batch, 0, labels, timing)
            self.assertEqual(sum(r[2] for r in row["clients"][0].get("names", [])), expected)
            self.assertEqual(sum(row["unnamed"].values()), 60 - expected)
            self.assertFalse(row["events"])
        labels = ledger["names"]([], [], [pin], {}, partial=True)
        for fresh, leases, events in [
                ([IDENTITY, 99, 900], owners, {}), (["11112222", 110, 850], owners, {}),
                (current[self.key], {CLIENT: "other"}, {}), (current[self.key], owners, {self.key: None})]:
            row = ledger["interval"](old, START+300, {self.key: fresh}, leases, events, 0, labels, timing)
            self.assertFalse(row["clients"])

    def interval(self, rows, current=None):
        owners = {CLIENT: "owner"}
        prev = {"at": START, "owners": owners, "flows": {self.key: [IDENTITY, 100, 800]}}
        end = START + 300
        header = f"77|{START + 1}|{end - 3}|2026-01-01"
        batch = ledger["events"](iter([header, *rows]), 77, START, end)
        self.assertIsNotNone(batch)
        return ledger["interval"](prev, end, current or {}, owners, batch, 0)

    def test_terminal_delta_and_witnessed_short_connection(self):
        result = self.interval([f"{self.key}|end|{IDENTITY}|108|880",
                                f"{self.other}|close|000000bb|{START + 10}|3|11"])
        self.assertTrue(result["events"])
        self.assertEqual(result["clients"], [{"ip": CLIENT, "owner": "owner", "up": 11, "down": 91}])
        self.assertFalse(result["rejected"])

    def test_unreliable_terminal_observations_stay_out_of_totals(self):
        end = f"{self.key}|end|{IDENTITY}|108|880"
        for rows, current in [
                ([end], {self.key: [IDENTITY, 120, 890]}),
                ([end, end], {}),
                ([f"{self.key}|end|000000cc|108|880"], {}),
                ([f"{self.key}|end|{IDENTITY}|108|799"], {}),
                ([f"{self.key}|close|{IDENTITY}|{START + 30}|108|880"], {}),
                ([f"{self.other}|close|{IDENTITY}|{START - 10}|50|300"], {}),
                ([f"{self.key}|skip"], {self.key: [IDENTITY, 120, 890]})]:
            with self.subTest(rows=rows, current=current):
                result = self.interval(rows, current)
                self.assertEqual(result["clients"], [])
                self.assertTrue(result["rejected"])

    def test_names_require_same_connection_and_never_raise_totals(self):
        leases = {CLIENT: "owner"}
        previous = dict(at=START, owners=leases, flows={self.key: [IDENTITY, 100, 800]})
        live = {self.key: [IDENTITY, 110, 850]}
        key = f"bind|{self.key}|{IDENTITY}|{START - 10}"
        proof = f"{key}|media.example|dns_answer|{START - 12}|{('ab' * 8)}"
        for evidence, expected in [
                ([proof], [["dns_answer", "media.example", 60]]),
                ([proof.replace(IDENTITY, "11112222")], []),
                ([proof, f"{key}||conflict||{('ab' * 8)}"], []),
                ([proof.replace("dns_answer", "shared")], [])]:
            labels = ledger["names"]([], evidence)
            sample = ledger["interval"](previous, START + 300, live, leases, {}, 0, labels)
            report = ledger["report"](dict(history=[sample], at=START + 300, owners=leases), START + 301)
            self.assertEqual(report["measured_bytes"], 60)
            self.assertEqual(report["clients"][0]["names"], expected)

    def test_short_flow_label_needs_witnessed_start(self):
        owners = {CLIENT: "owner"}
        prev = dict(at=START, owners=owners, flows={})
        closed = {self.key: ("close", IDENTITY, 3, 10, START + 20)}
        for offset in (20, 30):
            labels = {(self.key, IDENTITY): ("flow_host", "cdn.example", str(START + offset))}
            slot = ledger["interval"](prev, START + 300, {}, owners, closed, 0, labels)
            self.assertEqual(slot["clients"][0].get("names", []),
                             [["flow_host", "cdn.example", 13]] if offset == 20 else [])

    def test_report_counts_only_intervals_fully_in_last_day(self):
        now = START + 86400

        def slot(start, owner, up, down):
            return dict(start=start, end=start + 300, events=True, missing_counters=1, rejected={},
                        clients=[dict(ip=CLIENT, owner=owner, up=up, down=down)])

        data = dict(at=now, owners={CLIENT: "new"}, history=[
            slot(START - 150, "old", 100, 1000),
            slot(START, "old", 5, 6),
            slot(now - 300, "new", 7, 9),
            slot(now, "new", 200, 2000),
        ])
        report = ledger["report"](data, now)
        self.assertEqual(report["window_seconds"], 86400)
        self.assertEqual(report["intervals"], 2)
        self.assertEqual(report["observed_seconds"], 600)
        self.assertEqual(report["missing_counters"], 2)
        self.assertEqual(report["measured_bytes"], 27)
        self.assertEqual(report["clients"], [
            dict(ip=CLIENT, current=True, up=7, down=9, total=16, names=[]),
            dict(ip=CLIENT, current=False, up=5, down=6, total=11, names=[]),
        ])
        self.assertIsNone(ledger["report"](data, now + 2 * 86400)["measured_bytes"])


if __name__ == "__main__":
    unittest.main()
