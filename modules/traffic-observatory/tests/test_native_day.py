"""Production canary fixtures. No live network, USB or privilege required."""
import subprocess
import time
import io
import json
import os
from pathlib import Path
import runpy
import stat
import tempfile
import unittest
from unittest.mock import patch

ROUTER = Path(__file__).resolve().parents[1] / "router"
native = runpy.run_path(str(ROUTER / "lan-native-day.py"))
events = runpy.run_path(str(ROUTER / "lan-flow-events.py"))
shadow = runpy.run_path(str(ROUTER / "lan-tcp-shadow.py"))


class Batch(unittest.TestCase):
    load = staticmethod(native["load_batch"])

    def test_diagnostic_receipt(self):
        epoch = 1800000060
        raw = b"1800000060 observer_error 0 160000 420 1 diag 6 checkpoint 105\n"
        info = {}
        result, cut = native["native_result"](raw, epoch, info)
        self.assertEqual(result[0], "observer_error")
        self.assertIsNone(cut)
        self.assertEqual(info, {"dns_code": 6, "dns_stage": "checkpoint", "dns_end_s": 105})
        for bad in (b"7 checkpoint 105", b"6 checkpoint 300", b"6 unknown 105", b"6 checkpoint 105 extra"):
            with self.assertRaises(ValueError):
                native["native_result"](raw.split(b"diag ")[0] + b"diag " + bad + b"\n", epoch, {})

    def test_cut_boundaries_are_exact_and_only_pressure_can_offer_one(self):
        for end in range(30, 271, 30):
            data = f"360 iowait 0 165000 2133 20 cut 9 {end} 1 77 41 {360+end}000000000\n".encode()
            self.assertEqual(native["native_result"](data, 360)[1][:3], (9, end, 1))
        for bad in [data.replace(b"270", b"269"), data.replace(b"iowait", b"kernel_drops"),
                    data.replace(b" 1 77", b" 1025 77"), data.replace(b"2133", b"5121"),
                    data.replace(b" 9 ", b" 28 "), data + b"\n", data[:-1], data.replace(b"630", b"633")]:
            with self.subTest(line=bad), self.assertRaises(ValueError):
                native["native_result"](bad, 360)

    def test_valid_single_row(self):
        data = b"361|192.0.2.1|8.8.8.8|app.example.invalid|60\n"
        got = self.load(io.BytesIO(data), 1, 360, {"192.0.2.1": b"abcdef"}, lambda: None)
        self.assertEqual(got, {(361, "192.0.2.1", "8.8.8.8", "app.example.invalid", 60)})

    def test_valid_window_and_ttl_edges(self):
        data = (b"360|192.0.2.1|8.8.8.8|app.example.invalid|0\n"
                b"650|192.0.2.1|8.8.8.8|app.example.invalid|600\n")
        got = self.load(io.BytesIO(data), 2, 360, {"192.0.2.1": b"abcdef"}, lambda: None)
        self.assertEqual(got, {
            (360, "192.0.2.1", "8.8.8.8", "app.example.invalid", 0),
            (650, "192.0.2.1", "8.8.8.8", "app.example.invalid", 600),
        })

    def test_extra_row_rejected(self):
        data = (b"361|192.0.2.1|8.8.8.8|app.example.invalid|60\n"
                b"362|192.0.2.1|8.8.8.8|app.example.invalid|60\n")
        with self.assertRaises(ValueError):
            self.load(io.BytesIO(data), 1, 360, {"192.0.2.1": b"abcdef"}, lambda: None)

    def test_missing_lf_rejected(self):
        data = b"361|192.0.2.1|8.8.8.8|app.example.invalid|60"
        with self.assertRaises(ValueError):
            self.load(io.BytesIO(data), 1, 360, {"192.0.2.1": b"abcdef"}, lambda: None)

    def test_count_mismatch_rejected(self):
        data = b"361|192.0.2.1|8.8.8.8|app.example.invalid|60\n"
        for count in (0, 2):
            with self.subTest(count=count), self.assertRaises(ValueError):
                self.load(io.BytesIO(data), count, 360, {"192.0.2.1": b"abcdef"}, lambda: None)

    def test_duplicate_rejected(self):
        data = b"361|192.0.2.1|8.8.8.8|app.example.invalid|60\n" * 2
        with self.assertRaises(ValueError):
            self.load(io.BytesIO(data), 2, 360, {"192.0.2.1": b"abcdef"}, lambda: None)

    def test_reverse_order_rejected(self):
        data = (b"362|192.0.2.1|8.8.8.8|app.example.invalid|60\n"
                b"361|192.0.2.1|8.8.8.8|app.example.invalid|60\n")
        with self.assertRaises(ValueError):
            self.load(io.BytesIO(data), 2, 360, {"192.0.2.1": b"abcdef"}, lambda: None)

    def test_nonlocal_client_rejected(self):
        data = b"361|192.0.2.2|8.8.8.8|app.example.invalid|60\n"
        with self.assertRaises(ValueError):
            self.load(io.BytesIO(data), 1, 360, {"192.0.2.1": b"abcdef"}, lambda: None)

    def test_invalid_name_rejected(self):
        line = b"361|192.0.2.1|8.8.8.8|app.example.invalid|60\n"
        for name in (b"", b"bad..example.invalid", b"-app.example.invalid", b"app example.invalid"):
            data = line.replace(b"app.example.invalid", name)
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.load(io.BytesIO(data), 1, 360, {"192.0.2.1": b"abcdef"}, lambda: None)

    def test_non_global_remote_rejected(self):
        line = b"361|192.0.2.1|8.8.8.8|app.example.invalid|60\n"
        for remote in (b"127.0.0.1", b"10.0.0.1", b"192.168.1.1", b"169.254.1.1",
                       b"224.0.0.1", b"0.0.0.0", b"::1"):
            data = line.replace(b"8.8.8.8", remote)
            with self.subTest(remote=remote), self.assertRaises(ValueError):
                self.load(io.BytesIO(data), 1, 360, {"192.0.2.1": b"abcdef"}, lambda: None)

    def test_overlong_line_rejected(self):
        line = b"361|192.0.2.1|8.8.8.8|app.example.invalid|60\n"
        data = line.replace(b"app", b"a" * 70000)
        with self.assertRaises(ValueError):
            self.load(io.BytesIO(data), 1, 360, {"192.0.2.1": b"abcdef"}, lambda: None)

    def test_ttl_out_of_range_rejected(self):
        line = b"361|192.0.2.1|8.8.8.8|app.example.invalid|60\n"
        for ttl in (b"-1", b"601", b"99999"):
            data = line.replace(b"|60\n", b"|" + ttl + b"\n")
            with self.subTest(ttl=ttl), self.assertRaises(ValueError):
                self.load(io.BytesIO(data), 1, 360, {"192.0.2.1": b"abcdef"}, lambda: None)

    def test_timestamp_out_of_window_rejected(self):
        line = b"361|192.0.2.1|8.8.8.8|app.example.invalid|60\n"
        for ts in (b"0", b"359", b"651", b"999999"):
            data = line.replace(b"361|", ts + b"|")
            with self.subTest(ts=ts), self.assertRaises(ValueError):
                self.load(io.BytesIO(data), 1, 360, {"192.0.2.1": b"abcdef"}, lambda: None)

    def test_bool_count_rejected(self):
        for count, data in ((True, b"361|192.0.2.1|8.8.8.8|app.example.invalid|60\n"), (False, b"")):
            with self.subTest(count=count), self.assertRaises(ValueError):
                self.load(io.BytesIO(data), count, 360, {"192.0.2.1": b"abcdef"}, lambda: None)


class Contract(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.epoch = 1800000060
        self.client = "192.0.2.1"
        self.owner = bytes.fromhex("020000000001")
        self.mac = "02:00:00:00:00:01"
        self.leases = self.root / "leases"
        self.leases.write_text(f"0 {self.mac} {self.client} * *\n")
        self.plan = self.root / "plan"
        self.plan.write_text(f"native {self.epoch} 288 0 300\n")
        self.plan.chmod(0o600)
        self.batch = self.root / "events"
        self.baseline = self.root / "prev"
        self.baseline.touch()
        self.key = (self.client, "8.8.8.8", 443, "tcp", 1234)
        self.flow = ("open", "01234567", self.epoch + 10)
        self.host = "video.example.invalid"
        self.tuple = tuple(map(str, self.key))
        self.now = self.epoch + 303
        when = self.epoch + 294
        day = time.strftime("%Y-%m-%d", time.localtime(when))
        self.batch.write_text(f"{self.baseline.stat().st_ino}|{self.epoch+3}|{when}|{day}\n"
                              + "|".join(map(str, (*self.key, *self.flow))) + "\n")
        self.history = self.root / f"{self.epoch}.json"
        owners = {self.client: self.owner}
        records, bad = shadow["matched"]({self.key: self.flow},
            [(self.epoch + 11, *self.key, self.host, "tls")], owners, owners, self.epoch, when, owners=True)
        self.assertEqual((bad, len(records)), (0, 1))
        self.doc = dict(version=1, epoch=self.epoch, status="complete", reason="ok",
                        api_reads=0, records=records)
        self.opt = (0, 0)
        self.ev = events["native_host_rows"].__globals__

        def private(info):
            if info.st_uid != os.getuid() or info.st_mode != (stat.S_IFREG | 0o600) or info.st_nlink != 1:
                raise ValueError
            return events["file_version"](info)

        self.enter(patch.dict(self.ev, NATIVE_SHADOW=str(self.root), DHCP_LEASES=str(self.leases),
                              private_file_version=private, trusted_reader=lambda *_: True,
                              dns_opt_in=lambda: self.opt, observers_disabled=lambda *_: False,
                              PRODUCTION_EVIDENCE=str(self.root), NAME_V2=str(self.root / "no-v2")))
        self.enter(patch.object(time, "CLOCK_BOOTTIME", 7, create=True))
        self.enter(patch.object(time, "clock_gettime", return_value=603))
        # Simulate root on a developer Mac for the tmpfs parent only.
        original = os.lstat
        def statdir(path, *args, **kw):
            st = original(path, *args, **kw)
            if str(path) == str(self.root):
                return os.stat_result((*st[:4], 0, *st[5:]))
            return st
        self.enter(patch.object(os, "lstat", side_effect=statdir))
        self.save()

    def enter(self, context):
        context.start()
        self.addCleanup(context.stop)

    def save(self):
        self.history.write_text(json.dumps(self.doc))
        self.history.chmod(0o600)
        os.utime(self.history, (self.now - 9, self.now - 9))

    def host_rows(self):
        return events["native_host_rows"](self.now, {self.tuple: self.flow[2]},
            {self.tuple: self.flow[1:]}, self.opt, str(self.batch), str(self.baseline))

    def test_tls_reaches_real_binding_and_conflict_is_a_veto(self):
        self.assertEqual(self.host_rows(), [[str(self.epoch+11), *self.tuple, self.host]])
        dns, hosts = self.root / "log", self.root / "hosts"
        def result():
            return list(events["bindings"](str(self.batch), str(dns), str(hosts),
                                           self.now, str(self.baseline)))[0]
        self.assertEqual(result()[-4:-2], (self.host, "flow_host"))
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(self.epoch+5))
        dns.write_text(f"{stamp}|{self.client}|other.example.invalid|A|8.8.8.8|answer||ok|source_seconds\n")
        self.assertEqual(result()[-4:-2], ("", "conflict"))

    def cli_binding(self):
        # The snapshot invokes --identities via argv. Even the clock is text.
        context = [str(x) for x in (self.batch, self.root / "log", self.root / "hosts",
                                    self.now, self.baseline)]
        return list(events["optional_bindings"](context))[0][-4:-2]

    def test_snapshot_argv_clock_preserves_tls_and_rejects_wrong_boot(self):
        self.assertEqual(self.cli_binding(), (self.host, "flow_host"))
        self.plan.write_text(f"native {self.epoch} 288 0 310\\n")
        self.assertNotEqual(self.cli_binding(), (self.host, "flow_host"))

    def test_tls_rejects_reuse_conflicts_and_unrelated_owners(self):
        rec = self.doc["records"][0]
        for k, v in (("at", self.epoch+15), ("born", self.epoch+11), ("lease", "0"*64),
                     ("proof", "0"*64), ("key", "0"*16), ("source", "clash"), ("host", "192.0.2.2")):
            with self.subTest(field=k), patch.dict(rec, {k: v}):
                self.save()
                self.assertEqual(self.host_rows(), [])
        with patch.dict(self.doc, records=[rec, rec]):
            self.save()
            self.assertEqual(self.host_rows(), [])
        self.save()
        self.leases.write_text(f"0 02:00:00:00:00:02 {self.client} * *\n")
        self.assertEqual(self.host_rows(), [])

    def test_tls_wrong_time_permissions_and_interrupted_day(self):
        self.history.chmod(0o644)
        self.assertEqual(self.host_rows(), [])
        self.save()
        os.utime(self.history, (self.now-310, self.now-310))
        self.assertEqual(self.host_rows(), [])
        self.save()
        for field, value in [("epoch", self.epoch-300), ("status", "skipped"), ("reason", "memory")]:
            with patch.dict(self.doc, {field: value}):
                self.save()
                self.assertEqual(self.host_rows(), [])
        self.save()
        self.plan.write_text(f"native {self.epoch} 288 0 500\n")
        self.assertEqual(self.host_rows(), [])
        self.plan.write_text(f"native {self.epoch} 288 0 300\n")
        (self.root / "stop").touch()
        self.assertEqual(self.host_rows(), [])

    def dns_worker(self):
        impl = runpy.run_path(str(ROUTER / "lan-dns-answers.py"))
        dns = impl["GuardedDNS"].run.__globals__
        binary = self.root / "dns-shadow"
        path = self.root / "lan-dns-answers.tsv"
        slot = self.root / str(self.epoch)
        mode = self.root / "mode"
        mode.write_bytes(b"dns\n")
        mode.chmod(0o600)
        facts = self.root / "lan-flow-facts.status"
        facts.write_bytes(b"time|host|reason=sampled|facts=2|input_capped=0|dropped_groups=0\n")
        facts.chmod(0o600)
        os.utime(facts, (self.epoch+3, self.epoch+3))
        self.enter(patch.dict(dns, STATE=str(self.root), FACTS=str(self.root),
                              OWNER=os.getuid(), MODE=str(mode), TRIAL=str(self.root/"no-trial"),
                              read_leases=lambda when, dur: dns["lease_map"](self.leases.read_text().splitlines(), when, dur),
                              directory_fd=lambda p: os.open(p, os.O_RDONLY),
                              guard_resources=lambda: (200000, 0, 10000, 1, 200, 1)))
        factory = native["NativeDNS"]
        self.enter(patch.dict(factory.start.__globals__, ROOT=str(self.root), SHADOW=str(self.root),
                              LEASES=str(self.leases), BINARY=str(binary)))
        self.enter(patch.object(time, "time", return_value=self.epoch+4))
        self.enter(patch.object(time, "monotonic", return_value=4))
        worker = factory(self.epoch, dns, self.plan.stat())
        self.addCleanup(worker.close)
        return worker, path

    def test_native_batch_uses_production_tsv_history_and_lease_marker(self):
        worker, path = self.dns_worker()
        # Simulate the single native child only. Keep the actual locks, status
        # protocol, publication and consumer, including short reads and expiry.
        worker.slot = str(self.root / str(self.epoch))
        Path(worker.slot).mkdir(mode=0o700)
        worker.created = True
        owner = open(self.leases)
        worker.src = owner
        worker.generation = native["version"](os.fstat(owner.fileno()))
        worker.leases = {self.client: self.owner}
        line = f"{self.epoch+9}|{self.client}|8.8.8.8|fixture.example.invalid|45\n"
        tsv = Path(worker.tsv)
        tsv.write_text(line)
        tsv.chmod(0o600)
        os.utime(tsv, (self.epoch+291, self.epoch+291))
        worker.pipe, write = os.pipe()
        os.write(write, f"{self.epoch} complete 1 198000 1132 3\n".encode())
        os.close(write)
        worker.pid = 42
        time.time.return_value = self.epoch+295
        time.monotonic.return_value = 295
        with patch.object(os, "waitpid", return_value=(42, 0)):
            worker.finish()
        self.assertEqual(path.read_text(), line)
        row = json.loads((self.root / "lan-dns-guard.status.json").read_text())
        self.assertEqual((row["outcome"], row["rows"], row["native_rss_kib"]), ("complete", 1, 1132))
        marker = Path(str(path)+".lock")
        for f in (marker, path):
            f.chmod(0o600)
        self.assertEqual(marker.stat().st_size, 32)
        with open(path) as src:
            self.assertEqual(marker.read_bytes(), worker.dns["lease_tokens"](src, worker.leases)[self.client])
        self.assertEqual(json.loads((self.root / "lan-dns-guard.history.jsonl").read_text())["outcome"], "complete")
        worker.close()
        self.assertFalse(tsv.exists())

    def run_cut(self, *, changed=False, disabled=False, shift=9, swapped=False, update=None):
        worker, path = self.dns_worker()
        Path(worker.slot).mkdir(mode=0o700)
        worker.created = True
        worker.src = native["lease_snapshot"](worker.slot)
        worker.generation = native["version"](os.fstat(worker.src.fileno()))
        worker.leases = {self.client: self.owner}
        line = f"{self.epoch+shift}|{self.client}|8.8.8.8|fixture.example.invalid|45\n"
        saved = Path(worker.slot) / "cut"
        saved.write_text(line)
        saved.chmod(0o600)
        os.utime(saved, (self.epoch+60, self.epoch+60))
        st = saved.stat()
        if changed:
            os.utime(saved, (self.epoch+61, self.epoch+61))
        if disabled:
            (self.root / "dns.partial.disabled").touch()
        if update is not None:
            self.leases.write_text(update)
        if swapped:
            replacement = self.root / "replacement"
            replacement.write_text(f"0 02:00:00:00:00:02 {self.client} * *\n")
            os.replace(replacement, self.leases)
        worker.pipe, write = os.pipe()
        os.write(write, (f"{self.epoch} memory 0 165000 1132 3 cut 5 60 1 "
                         f"{st.st_ino} {st.st_size} {st.st_mtime_ns}\n").encode())
        os.close(write)
        worker.pid = 42
        time.time.return_value = self.epoch+295
        time.monotonic.return_value = 295
        with patch.object(os, "waitpid", return_value=(42, 0)):
            worker.finish()
        worker.close()
        self.assertFalse(saved.exists() or path.exists())
        return worker, self.root / "lan-dns-prefix.tsv", self.root / "lan-dns-guard.status.json"

    def test_cut_binds_only_to_a_verified_start_and_current_lease(self):
        worker, saved, status = self.run_cut()
        row = json.loads(status.read_text())
        self.assertEqual((row["dns_origin"], row["dns_stage"]), ("memory", "prefix"))
        self.assertEqual((row["outcome"], row["partial"], row["cut_s"], row["rows"]),
                         ("skipped", True, 60, None))
        self.assertEqual(saved.read_text(), f"{self.epoch+9}|{self.client}|8.8.8.8|fixture.example.invalid|45\n")
        # Move the private generation to the fixture clock and re-bind the marker.
        marker = Path(str(saved)+".lock")
        for f in (saved, marker):
            os.utime(f, (self.epoch+295, self.epoch+295))
        with open(saved) as src:
            marker.write_bytes(worker.dns["lease_tokens"](src, worker.leases)[self.client])
        os.utime(marker, (self.epoch+295, self.epoch+295))
        row["prefix_pair"] = [worker.dns["evidence_signature"](str(f)) for f in (saved, marker)]
        status.write_text(json.dumps(row))
        os.utime(status, (self.epoch+295, self.epoch+295))
        check = events["prefix_handoff"](self.now)
        self.assertEqual(check[:2], (self.epoch+5, self.epoch+60))
        def wire():
            return events["production_wire"](str(saved), self.now, {self.key[:2]}, self.opt, checkpoint=check)
        self.assertEqual(wire()[0][self.key[:2]][0][1], "fixture.example.invalid")
        self.history.unlink()
        self.assertEqual(self.cli_binding(), ("fixture.example.invalid", "dns_answer"))
        os.utime(marker, (self.epoch+296, self.epoch+296))
        self.assertEqual(wire(), ({}, {}))
        (self.root / "stop").touch()
        self.assertIsNone(events["prefix_handoff"](self.now))

    def test_equivalent_rewrite_keeps_verified_cut(self):
        same_owner = f"3600 {self.mac} {self.client} * *\n"
        _, prefix, status = self.run_cut(update=same_owner + "0 02:00:00:00:00:02 192.0.2.2 * *\n")
        self.assertTrue(prefix.exists())
        self.assertEqual(json.loads(status.read_text())["reason"], "memory")

    def test_duplicate_lease_invalidates_cut(self):
        self.assertFalse(self.run_cut(update=self.leases.read_text() * 2)[1].exists())

    def test_expired_lease_invalidates_cut(self):
        self.assertFalse(self.run_cut(update=f"{self.epoch+294} {self.mac} {self.client} * *\n")[1].exists())

    def test_missing_lease_invalidates_cut(self):
        self.assertFalse(self.run_cut(update="")[1].exists())

    def test_new_owner_invalidates_cut(self):
        self.assertFalse(self.run_cut(update=f"0 02:00:00:00:00:02 {self.client} * *\n")[1].exists())

    def test_snapshot_is_bounded_and_rejects_links(self):
        worker, _ = self.dns_worker()
        Path(worker.slot).mkdir(mode=0o700)
        self.leases.write_bytes(b"x" * (256 * 1024 + 1))
        with self.assertRaises(ValueError):
            native["lease_snapshot"](worker.slot)
        self.leases.unlink()
        self.leases.symlink_to(self.plan)
        with self.assertRaises((OSError, ValueError)):
            native["lease_snapshot"](worker.slot)
        self.assertFalse(list(Path(worker.slot).iterdir()))

    def test_reject_changed_cut(self):
        self.assertFalse(self.run_cut(changed=True)[1].exists())

    def test_reject_changed_cut_owner(self):
        self.assertFalse(self.run_cut(swapped=True)[1].exists())

    def test_reject_cut_before_socket(self):
        self.assertFalse(self.run_cut(shift=4)[1].exists())

    def test_reject_cut_tail(self):
        self.assertFalse(self.run_cut(shift=60)[1].exists())

    def test_reject_disabled_cut(self):
        self.assertFalse(self.run_cut(disabled=True)[1].exists())

    def test_partial_tls_keeps_a_safe_margin_and_rejects_bad_evidence(self):
        worker, _ = self.dns_worker()
        trial = shadow["Trial"](self.epoch, self.epoch+86400, 0, worker.dns, self.plan.stat())
        trial.native, trial.primary, trial.admitted = worker, True, True
        trial.start_s, trial.cut_s = 5, 60
        trial.leases = {self.client: self.owner}
        trial.records = {(self.epoch+when, *self.key, self.host, "tls") for when in (11, 60)}
        trial.stop("memory")
        self.assertEqual(len(trial.records), 1)
        time.time.return_value = self.epoch+294
        time.monotonic.return_value = 294
        with patch.dict(trial.finish_names.__globals__, ROOT=str(self.root), storage_errors=lambda: 0):
            trial.finish_names({self.key: self.flow}, time.time())
        self.doc = json.loads(self.history.read_text())
        self.assertEqual(self.doc["status"], "partial")
        self.save()
        self.assertEqual(self.host_rows()[0][-1], self.host)
        for k, v in (("start_s", 8), ("cut_s", 31), ("reason", "kernel_drops"), ("status", "complete")):
            with patch.dict(self.doc, {k: v}):
                self.save()
                self.assertEqual(self.host_rows(), [])

    def test_retired_primary_leaves_the_current_dns_publisher_alone(self):
        worker, path = self.dns_worker()
        status = self.root / "lan-dns-guard.status.json"
        status.write_text('{"outcome":"complete","batch":null}\n')
        status.chmod(0o600)
        previous = status.read_bytes()
        time.time.return_value = self.epoch + 294
        time.monotonic.return_value = 294
        for reason in ("stopped", "removed", "replaced"):
            with self.subTest(reason=reason):
                if reason == "stopped":
                    (self.root / "stop").touch()
                elif reason == "removed":
                    (self.root / "stop").unlink()
                    self.plan.unlink()
                else:
                    self.plan.write_text("native 360 12 0 300\n")
                worker.finish()
                self.assertEqual(status.read_bytes(), previous)
                self.assertFalse((self.root / "lan-dns-guard.history.jsonl").exists())
                self.assertFalse(Path(str(path) + ".lock").exists())

    def test_stopped_tls_reader_does_not_leave_a_late_receipt(self):
        worker, _ = self.dns_worker()
        trial = shadow["Trial"](self.epoch, self.epoch+3600, 0, worker.dns, self.plan.stat())
        trial.native, trial.primary = worker, True
        trial.stop("memory")
        (self.root / "stop").touch()
        time.time.return_value = self.epoch+294
        previous = self.history.read_bytes()
        with patch.dict(trial.finish_names.__globals__, ROOT=str(self.root)):
            trial.finish({}, self.epoch+294)
            self.assertEqual(self.history.read_bytes(), previous)
            self.history.unlink()
            trial.finish({}, self.epoch+294)
        self.assertFalse(self.history.exists())

    def test_unresponsive_worker_cannot_block_event_handoff(self):
        worker, _ = self.dns_worker()
        worker.pid = 48
        with patch.object(os, "waitpid", return_value=(0, 0)) as wait, patch.object(os, "kill") as kill:
            worker.close()
        kill.assert_called_once()
        self.assertEqual(wait.call_count, 2)
        for call in wait.call_args_list:
            self.assertEqual(call.args, (48, os.WNOHANG))

    def test_listener_defers_publication_imports(self):
        code = """
import runpy, sys
before = set(sys.modules)
for name in ('lan-flow-events.py', 'lan-tcp-shadow.py', 'lan-native-day.py', 'lan-dns-answers.py', 'lan-flow-hosts.py'):
    runpy.run_path(name)
assert not ({'hashlib', 'json', 'datetime'} & (set(sys.modules) - before))
"""
        import sys
        subprocess.run([sys.executable, "-ISB", "-c", code], cwd=ROUTER, check=True)

    def test_unavailable_missing_late_or_killed_native_child(self):
        worker, path = self.dns_worker()
        time.time.return_value = self.epoch+295
        time.monotonic.return_value = 295
        worker.finish()
        self.assertFalse(path.exists())
        for status in [(0, 0), (42, 9)]:
            worker.pid = 42
            with patch.object(os, "waitpid", return_value=status):
                worker.finish()
            worker.pid = None
            self.assertFalse(path.exists())
            row = json.loads((self.root / "lan-dns-guard.status.json").read_text())
            self.assertEqual(row["outcome"], "skipped")

    def test_spawn_is_bounded_and_uses_inherited_descriptor(self):
        worker, path = self.dns_worker()
        original = os.lstat
        stub = self.root / "dns-shadow"
        stub.write_bytes(b"fixture")
        stub.chmod(0o700)
        def binary_stat(p):
            info = original(p)
            if str(p) == str(stub):
                return os.stat_result((*info[:4], 0, *info[5:]))
            return info
        with patch.object(os, "lstat", side_effect=binary_stat), patch.object(os, "posix_spawn", return_value=48) as spawn:
            worker.start()
        self.assertIn((os.POSIX_SPAWN_DUP2, worker.src.fileno(), 3), spawn.call_args.kwargs["file_actions"])
        self.assertEqual(spawn.call_args.args[1], [str(stub), "--primary"])
        self.assertFalse(worker.src.writable())
        self.assertEqual(0, os.fstat(worker.src.fileno()).st_nlink)
        expected = self.leases.read_text()
        self.leases.write_text("\n")
        worker.src.seek(0)
        self.assertEqual(worker.src.read(), expected)
        self.assertEqual(worker.leases, {self.client: self.owner})
        with patch.object(os, "waitpid", side_effect=[(0, 0), (48, 9)]), patch.object(os, "kill") as kill:
            worker.close()
        kill.assert_called_once()
        self.assertFalse(path.exists())

    def test_reject_torn_live_read(self):
        worker, _ = self.dns_worker()
        before = os.lstat
        changed = self.root / "changed"
        changed.write_text(self.leases.read_text() + "\n")
        # A concurrent replacement invalidates the read, even for the same owner.
        with patch.object(os, "lstat", return_value=before(changed)):
            with self.assertRaises(ValueError):
                native["live_owners"](worker.dns, self.epoch + 291)

    def test_bad_failure_counters(self):
        for counters in ("160000 100 101", "160000 999999 3", "0 120 3"):
            with self.assertRaises(ValueError):
                native["receipt"](f"{self.epoch} memory 0 {counters}\n".encode(), self.epoch)

    def test_terminal_receipt(self):
        line = f"{self.epoch} complete 4 196608 1200 6\n".encode()
        self.assertEqual(native["receipt"](line, self.epoch), ("complete", 4, 196608, 1200, 6))
        for bad in (b"", line[:-1], line*2, line[1:], line.replace(b"1200", b"6000"),
                    line.replace(b"196608", b"1000"), line.replace(b"complete", b"memory")):
            with self.assertRaises(ValueError):
                native["receipt"](bad, self.epoch)

    def test_bounded_schedule(self):
        for offset in (0, 300, 287*300):
            self.assertEqual(shadow["schedule"](self.plan.read_bytes(), self.epoch+offset, 300+offset)[-1], "tcp")
        for offset in (-300, 86400):
            with self.assertRaises(ValueError):
                shadow["schedule"](self.plan.read_bytes(), self.epoch+offset, 300+offset)

    def test_native_hour_schedule_last_slot_and_final_handoff(self):
        first = self.epoch
        data = f"native {first} 12 0 300\n".encode()
        for slot in range(12):
            offset = slot * 300
            with self.subTest(slot=slot):
                self.assertEqual(shadow["schedule"](data, first + offset, 300 + offset),
                                 (first, first + 3600, 0, "tcp"))
        for offset in (-300, 11 * 300 + 40, 12 * 300, 13 * 300):
            with self.subTest(offset=offset), self.assertRaises(ValueError):
                shadow["schedule"](data, first + offset, 300 + offset)
        for mode in ("paired", "cycle"):
            with self.assertRaises(ValueError):
                shadow["schedule"](data.replace(b"native", mode.encode()), first, 300)

        # The consumer validates the preceding slot, even after the clock
        # has moved past the hour. It may never consume a thirteenth slot.
        self.plan.write_bytes(data)
        time.clock_gettime.return_value = 300 + 3640
        check = events["native_plan"]
        self.assertTrue(check(first + 3640, first + 3300, self.opt))
        self.assertIsNone(check(first + 3640, first + 3600, self.opt))
        time.clock_gettime.return_value += 6
        self.assertIsNone(check(first + 3640, first + 3300, self.opt))

    def test_native_bogus_lengths_and_errors_rejected(self):
        first = self.epoch
        for count in ("13", "012", "60", "0", "48", "289", "0288", "2880"):
            data = f"native {first} {count} 0 300\n".encode()
            with self.subTest(count=count), self.assertRaises(ValueError):
                shadow["schedule"](data, first, 300)
        for errors in ("1", "00", "-0"):
            data = f"native {first} 12 {errors} 300\n".encode()
            with self.subTest(errors=errors), self.assertRaises(ValueError):
                shadow["schedule"](data, first, 300)

    def _run_health(self, tail):
        body = (ROUTER / "native-day").read_text().split("run() {")[0]
        for src, name in (("/proc/uptime", "uptime"), ("/proc/meminfo", "meminfo"),
                          ("/sys/fs/ext4/sda1/errors_count", "errors"),
                          ("/jffs/configs/traffic-name-observer", "observer")):
            body = body.replace(src, str(self.root / name))
        (self.root / "errors").write_text("0\n")
        (self.root / "observer").write_text("dns\n")
        (self.root / "shadow").mkdir()
        harness = """
root=$(pwd -P)
shadow=$root/shadow
first=1000 boot=100 slots=12 low=0 down= epoch=1100
date() { printf '%s\\n' "$epoch"; }
pidof() { [ "$1" != "$down" ] || return 1; printf '7\\n'; }
setup() {
    printf '%s.00 1.00\\n' "$1" >"$root/uptime"
    printf 'MemAvailable: %s kB\\nSwapTotal: %s kB\\n' "$2" "$3" >"$root/meminfo"
    epoch=$((first + $1 - boot))
}
fail() {
    if check_health; then exit 1; fi
    [ "$cause" = "$1" ] || { echo "unexpected cause $cause vs $1" >&2; exit 1; }
}
ok() { check_health && [ -z "$cause" ]; }
setup 200 200000 0
ok baseline
"""
        probe = subprocess.run(["sh", "-ec", body + harness + tail], cwd=self.root, capture_output=True)
        self.assertEqual(probe.returncode, 0, probe.stderr[-200:])

    def test_health_memory_sustained_swap_boundaries(self):
        self._run_health("""
setup 200 102399 0
fail memory
[ "$ram" = 102399 ]
setup 200 102400 0
ok memory
[ "$low" = 200 ]
setup 209 131071 0
ok sustained
setup 210 131071 0
fail sustained
[ "$low" = 200 ]
setup 210 131072 0
ok sustained
[ "$low" = 0 ]
setup 210 131071 0
ok sustained
setup 219 131071 0
ok sustained
setup 220 131071 0
fail sustained
setup 220 200000 0
ok sustained
setup 220 200000 1
fail swap
setup 220 200000 0
ok swap
""")

    def test_health_meminfo_unreadable_or_invalid(self):
        self._run_health("""
printf 'SwapTotal: 0 kB\\n' >"$root/meminfo"
fail meminfo
printf 'MemAvailable: 200000 kB\\n' >"$root/meminfo"
fail meminfo
: >"$root/meminfo"
fail meminfo
printf 'MemAvailable: bad kB\\nSwapTotal: 0 kB\\n' >"$root/meminfo"
fail meminfo
rm "$root/meminfo"
fail meminfo
setup 200 200000 0
ok meminfo
""")

    def test_health_clock_storage_policy_service2_stop(self):
        self._run_health("""
epoch=$((first + 200 - boot - 5))
ok clock
epoch=$((first + 200 - boot - 6))
fail clock
epoch=$((first + 200 - boot + 5))
ok clock
epoch=$((first + 200 - boot + 6))
fail clock
setup 3789 200000 0
ok clock
setup 3790 200000 0
fail deadline
setup 200 200000 0
printf '1\\n' >"$root/errors"
fail storage
printf '0\\n' >"$root/errors"
ok storage
printf 'dot\\n' >"$root/observer"
fail policy
printf 'dns\\n' >"$root/observer"
ok policy
down=dnscrypt-proxy
fail service2
down=
ok service2
: >"$root/stop"
fail stop
rm "$root/stop"
ok stop
ln -s missing "$root/stop"
fail stop
rm "$root/stop"
ok stop
""")

    def test_beat_publishes_alive_and_heartbeat_failure(self):
        self._run_health("""
setup 205 200000 0
beat
[ "$(cat "$shadow/alive")" = 205 ]
[ ! -e "$shadow/new" ]
down=xray
if beat; then printf 'beat passed while unhealthy\\n' >&2; exit 1; fi
down=
[ "$(cat "$shadow/alive")" = 205 ]
shadow=$root/missing
[ "$cause" = service5 ]
if beat; then printf 'expected fail: %s\\n' "$cause" >&2; exit 1; fi
[ "$cause" = heartbeat ]
check_health
shadow=$root/shadow
beat
[ "$(cat "$shadow/alive")" = 205 ]
""")

    def test_rollback_thresholds(self):
        code = (ROUTER / "native-day").read_text().split("run() {")[0]
        script = code + """
faults=0 pressure=0
grade missing
if grade missing; then exit 1; fi
grade complete
for i in 1 2 3 4 5; do grade memory; done
grade start_memory
[ "$pressure" = 6 ]
grade missing
[ "$pressure" = 0 ] && [ "$faults" = 1 ]
grade complete
[ "$pressure" = 0 ] && [ "$faults" = 0 ]
"""
        subprocess.run(["sh", "-ec", script], check=True)

    def test_pause_limits_and_invalid_marker(self):
        for offset in (-300, 0, 300, 600, 900):
            self.assertEqual(shadow["paused"](b"360 1260\n", 360+offset), 0 <= offset < 900)
        for payload in (b"", b"360 1261", b"361 1261", b"360 1260 1", b"360 360"):
            with self.assertRaises(ValueError):
                shadow["paused"](payload, 360)

    def test_native_activation_uses_native_budget_and_preserves_python_guard(self):
        load = self.root / "load"
        load.write_text("6.0 6.0 3.0\n")
        body = (ROUTER / "native-day").read_text().split("run() {")[0]
        body = body.replace("/proc/loadavg", str(load))
        subprocess.run(["sh", "-ec", body + """
ram=184319
if admit; then exit 1; fi
ram=184320
admit
"""], check=True)
        load.write_text("6.1 1.0 1.0\n")
        subprocess.run(["sh", "-ec", body + "ram=210000; ! admit"], check=True)
        cron = (ROUTER / "cron-traffic-evidence").read_text()
        self.assertIn("elif ! observer_capacity 204800; then", cron)

    def test_supervisor_restores_every_file_at_expiry_or_fault(self):
        # Exercise the actual shell loop and its EXIT trap with stand-ins
        # for mounts, time and the four kernel/service checks.
        actual = (ROUTER / "native-day").read_text()
        fixtures = r"""
mount() { mv "$4" "$4.bak"; ln "$3" "$4"; }
umount() {
    # A second shutdown signal must not interrupt rollback.
    if [ "$model" = "health" ]; then kill -TERM "$$"; fi
    rm "$1"; mv "$1.bak" "$1"
}
sleep() { :; }
date() {
    if [ "$model" = "late" ]; then echo "$((now+3))"; else echo "$now"; fi
}
check_health() { now=$((first-90)); up=$((boot-90)); ram=220000; }
wait_to() {
    now=$1
    [ "$now" -ge "$((first+298))" ] || return 0
    if [ "$model" = "health" ]; then
        cause=sustained ram=120000 low=100 up=110
        return 1
    fi
    if [ "$model" = "paused_loss" ] && [ -f "$shadow/pause" ] && [ "$now" -gt "$((first+1840))" ]; then
        return 0
    fi
    if [ "$model" != "accounting" ]; then
        printf '%s|ok|reason=sampled|input_capped=0|dropped_groups=0\n' "$now" >"$state/lan-flow-facts.status"
    fi
    if [ "$model" = hour ]; then
        [ "$(cut -d' ' -f3 "$shadow/plan")" = 12 ] || exit 1
        printf '{"reason":"ok"}\n' >"$shadow/$epoch.json"
        printf '{"epoch":%s,"outcome":"complete","reason":"","native_rss_kib":1112,"peak_rss_kib":22444,"min_ram_kib":201000,"rows":4,"dns_stage":"handoff","native_min_kib":205000}\n' "$epoch" >"$evidence/lan-dns-guard.status.json"
        return
    fi
    printf '{"epoch":%s,"outcome":"complete","reason":"","native_rss_kib":1112,"peak_rss_kib":22444,"min_ram_kib":201000,"rows":4}\n' "$epoch" >"$evidence/lan-dns-guard.status.json"
    printf '{"reason":"ok"}\n' >"$shadow/$epoch.json"
    if [ "$model" = "late" ] && [ "$idx" = 6 ]; then
        [ "$(cat "$shadow/pause")" = "$((first+2100)) $((first+3000))" ] || exit 3
        return 1
    fi
    if [ "$model" = "pressure" ] || [ "$model" = "paused_loss" ] || [ "$model" = "late" ]; then
        if [ "$idx" -lt 6 ]; then
            printf '{"epoch":%s,"outcome":"skipped","reason":"memory","native_rss_kib":400,"rows":null}\n' "$epoch" >"$evidence/lan-dns-guard.status.json"
        elif [ "$idx" -lt 9 ]; then
            [ "$(cat "$shadow/pause")" = "$((first+1800)) $((first+2700))" ] || exit 3
            rm -f "$shadow/$epoch.json" "$evidence/lan-dns-guard.status.json"
        fi
    fi
    [ "$model" != "missing" ] || rm -f "$evidence/lan-dns-guard.status.json"
    [ "$model" != "tls_lost" ] || rm -f "$shadow/$epoch.json"
}
"""
        import shutil
        if not shutil.which("sha256sum", path="/sbin:/bin:/usr/sbin:/usr/bin"):
            fixtures += '\nsha256sum() { shasum -a 256 "$@"; }\n'
        fixtures += '\nprivate() { [ -d "$1" ] && [ ! -L "$1" ]; }\n'
        for model, result, slots in (("hour", "finished", 12), ("normal", "finished", 288), ("pressure", "finished", 288), ("health", "health", 0),
                                     ("late", "health", 6), ("paused_loss", "accounting", 6), ("accounting", "accounting", 0),
                                     ("tls_lost", "reader", 2), ("missing", "reader", 2)):
            with self.subTest(model=model):
                d = self.root.resolve() / model
                root = d / "ghostroute-native-day"
                scripts = d / "scripts"
                for dir_ in (root, scripts, d / "ghostroute-lan-flow", d / "ghostroute-traffic-evidence"):
                    dir_.mkdir(mode=0o700, parents=True)
                (d / "boot").write_text("test\n")
                (d / "load").write_text("1.0 0.1\n")
                (d / "ghostroute-lan-flow/lan-flow-facts.status").write_text("0|ok|reason=sampled|input_capped=0|dropped_groups=0\n")
                script = (actual.replace("/tmp/", str(d)+"/").replace("/jffs/scripts", str(scripts))
                          .replace("/proc/sys/kernel/random/boot_id", str(d/"boot"))
                          .replace("/proc/loadavg", str(d/"load"))
                          .replace("run() {", f'model={model}\n'+fixtures+"\nrun() {")
                          .replace('    : >ready', '    stamp=prior\n    : >ready'))
                files = ("lan-flow-hosts.py", "lan-tcp-shadow.py", "lan-flow-events.py", "cron-traffic-evidence")
                for name in files:
                    (scripts/name).write_text("old")
                    (root/name).write_text("new")
                for name in ("lan-native-day.py", "dns-shadow"):
                    (root/name).write_text("payload")
                (root/"start").write_text(f"{self.epoch} 300 test\n")
                (root/"native-day").write_text(script)
                import hashlib
                for folder, target in ((scripts, "original.sha"), (root, "payload.sha")):
                    (root/target).write_text("".join(f"{hashlib.sha256((folder/n).read_bytes()).hexdigest()}  {folder/n}\n" for n in files))
                run = subprocess.run(["sh", str(root/"native-day"), "--hour" if model == "hour" else "--day"], capture_output=True)
                self.assertEqual(run.returncode, int(result != "finished"), run.stderr[-300:])
                log = (d/f"ghostroute-native-day-{self.epoch}.log").read_text().splitlines()
                self.assertTrue(log[-1].endswith(f" {result} restored=1"), log[-1])
                if model == "health":
                    self.assertEqual(log.pop(-2), "cause sustained ram_kib=120000 low_s=10")
                self.assertEqual(len(log), slots+2)
                if model == "hour":
                    self.assertEqual(log[0], f"start {self.epoch} {self.epoch + 3600}")
                    self.assertTrue(log[1].endswith("handoff - - 205000 -"), log[1])
                if model == "pressure":
                    self.assertEqual([x.split()[1] for x in log[1:11]], ["memory"]*6 + ["paused"]*3 + ["complete"])
                    self.assertEqual(sum(" paused " in x for x in log), 3)
                if model == "normal":
                    self.assertTrue(log[1].endswith(" complete 1112 22444 201000 4 ok -"), log[1])
                self.assertFalse(root.exists())
                for name in files:
                    self.assertEqual((scripts/name).read_text(), "old")

    def test_heartbeat_expiry_restores_default(self):
        text = (ROUTER / "cron-traffic-evidence").read_text()
        code = text[text.index("native_day() {"):text.index("# Full deployments")]
        code = code.replace("/tmp/ghostroute-tcp-shadow", str(self.root))
        code = code.replace("/tmp/ghostroute-native-dns/dns-shadow", "/bin/sh").replace("/proc/uptime", '"$root/up"')
        code = "private_directory(){ return 0; }\nfacts_ready=1\nepoch=1800000060\n" + code + "\nnative_day"
        (self.root / "up").write_text("306.71 124.00\n")
        for beat, valid in ((300, True), (200, False), (309, False)):
            (self.root / "alive").write_text(f"{beat}\n")
            self.assertEqual(subprocess.run(["sh", "-ec", code]).returncode == 0, valid)
        for duration, delta, valid in (("12", 3300, True), ("12", 3600, False),
                                       ("012", 0, False), ("13", 0, False), ("288", 3600, True)):
            self.plan.write_text(f"native {self.epoch} {duration} 0 300\n")
            (self.root / "up").write_text(f"{300 + delta}.71 124.00\n")
            (self.root / "alive").write_text(f"{300 + delta}\n")
            trial = code.replace(f"epoch={self.epoch}", f"epoch={self.epoch + delta}")
            with self.subTest(duration=duration, delta=delta):
                self.assertEqual(subprocess.run(["sh", "-ec", trial]).returncode == 0, valid)


if __name__ == "__main__":
    unittest.main()
