#!/usr/bin/env python3
"""Exercise the RAM-only operator boundary with a synthetic kernel clock."""
import errno
from io import StringIO
import json
from pathlib import Path
import runpy
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1] / "modules/traffic-observatory"
P = runpy.run_path(str(ROOT / "router/lan-ram-pilot.py"))
C = runpy.run_path(str(ROOT / "bin/traffic-udp-pilot"))
G = P["run"].__globals__
K = ("192.0.2.1", "198.51.100.1", "5000", "udp", "5010")
FLOW = ("abcd", 50, 20)
S = dict(flows={K: FLOW}, labels={}, leases={K[0]: b"lease1"})
CAT = SimpleNamespace(family=lambda name: "Zoom" if name == "video.example" else "")


class RamPilot(unittest.TestCase):
    def test_shed_early_resume_only_after_one_quiet_minute(self):
        state = P["Load"]()
        for sec, one, five, paused in [(0, 1, 1, False), (2, 4, 2, True),
                                       (4, 2, 3, True), (65, 2, 3.1, True),
                                       (66, 2, 2, True), (125, 1, 1, True),
                                       (126, 2, 2, False), (128, 1, 5, True)]:
            state.observe((one, five, 1), sec, 100 + sec, "ndpi")
            self.assertEqual(state.paused, paused)
        self.assertEqual(state.data["peak"]["five"], 5)
        self.assertEqual(state.data["peak"]["phase"], "ndpi")
        self.assertEqual(state.data["pauses"], 2)
        self.assertLessEqual(len(state.data["recent"]), 6)

    def test_short_high_load_requires_independent_headroom(self):
        state = P["Load"]()
        def reading(now, one=6.1, five=3.0, idle=80, free=150000):
            stat = (100 * now, idle * now, 2, 1)
            state.observe((one, five, 2), now, 100 + now, "events", stat)
            return state.transient(free, now)
        self.assertFalse(reading(0))  # No independent CPU interval yet.
        self.assertFalse(reading(2, 4))
        self.assertTrue(reading(4))
        self.assertEqual(state.data["recent"][-1]["nonidle_pct"], 20)
        self.assertTrue(reading(32))
        self.assertFalse(reading(34))  # Bounded even when CPU remains idle.
        for kwargs in (dict(one=8), dict(five=4), dict(idle=50), dict(free=131071)):
            state = P["Load"]()
            reading(1, one=4)
            self.assertFalse(reading(3, **kwargs))
        state.observe((6.3, 3, 2), 5, 105, "events", None)
        self.assertFalse(state.transient(140000, 5))

    def test_hard_load_limit_keeps_the_trigger_sample(self):
        guard = P["guard"]
        rows = StringIO("MemAvailable: 155000 kB\nSwapTotal: 0 kB\n")
        watch = Mock()
        with patch("builtins.open", return_value=rows), \
                patch.object(Path, "read_text", return_value="1.25 6.01 3.50 1/100 10"):
            with self.assertRaisesRegex(guard.Halt, "load"):
                guard.pressure(98304, watch)
        watch.assert_called_once_with((1.25, 6.01, 3.5))

    def test_pressure_skips_children_without_losing_required_bytes(self):
        last = self.simulate("busy")[-1]
        self.assertEqual(last["status"], "finished")
        self.assertEqual(last["gaps"], 0)
        self.assertEqual(last["bytes"]["measured"], 2520)
        self.assertEqual(last["sensors"]["stun_pressure"], 4)
        self.assertEqual(last["load"]["pauses"], 1)

    def test_denominators(self):
        rows = [(K, "abcd", 7, 23, "video.example", "dns"),
                ((*K[:3], "tcp", "5011"), "ef", 25, 5, "test.example", "tls"),
                ((*K[:3], "udp", "5012"), "ab", 20, 20, "", "")]
        signals = {"wan": dict(status="ok", paths=["wan_both"]),
                   "ndpi": dict(status="ok", labels={"0": "STUN.Zoom"}),
                   "stun": dict(status="ok", pairs=[3])}
        counts, apps, keys = P["account"](rows, S, S, [K], signals, CAT)
        self.assertEqual(keys, [K])
        self.assertEqual(apps, {"Zoom": 30})
        self.assertEqual(counts["measured"], counts["up"] + counts["down"])
        self.assertEqual(counts["tcp"] + counts["udp"], 100)
        self.assertEqual(counts["stun_pair"], 30)
        self.assertEqual(counts["wan_both"], 30)
        output = P["summary"](counts, apps)
        self.assertEqual(output["unnamed_udp_pct"], 40)
        self.assertEqual(output["udp_named_pct"], 42.86)
        self.assertEqual(counts["named"] + counts["unnamed_tcp"] + counts["unnamed_udp"], 100)
        self.assertEqual([output[k] for k in ("dns_pct", "named_pct", "app_of_named_pct",
                                               "app_of_all_pct", "selected_of_eligible_pct")],
                         [30, 60, 50, 30, 42.86])
        self.assertNotIn("video.example", json.dumps(output))
        self.assertNotIn(K[0], json.dumps(output))

    def test_missing_and_conflicting_evidence(self):
        signal = {"ndpi": dict(status="ok", labels={"0": "STUN.Discord"})}
        for name, old, expected in [("", S, {"Discord": 10}),
                                    ("video.example", S, {}),
                                    ("", dict(S, flows={K: ("other", 0, 0)}), {})]:
            c, apps, _ = P["account"]([(K, "abcd", 2, 8, name, "dns" if name else "")],
                                      old, S, [K], signal, CAT)
            self.assertEqual(apps, expected)
            if not name:
                self.assertIsNone(P["summary"](c, apps)["app_of_named_pct"])

    def test_udp_port_split_never_grants_a_name_or_application(self):
        https = (*K[:2], "443", *K[3:])
        rows = [(K, "abcd", 3, 5, "", ""), (https, "ef", 7, 85, "", "")]
        counts, apps, _ = P["account"](rows, S, S, [], {}, CAT)
        self.assertEqual(counts["unnamed_udp_443"], 92)
        self.assertEqual(counts["unnamed_udp_other"], 8)
        self.assertEqual(counts["unnamed_udp"], counts["measured"])
        self.assertEqual(counts["named"], 0)
        self.assertFalse(apps)

    def test_low_memory_skips_optional_child(self):
        with patch.dict(G, available=lambda: 120000):
            self.assertEqual(P["child"]("wan", [K], None)["status"], "memory")

    def test_mid_probe_shed_kills_and_reaps_only_the_optional_child(self):
        with patch.dict(G, available=lambda: 150000), patch.object(P["os"], "fork", return_value=42), \
                patch.object(P["os"], "kill") as kill, patch.object(P["os"], "waitpid", return_value=(0, 0)) as wait:
            with self.assertRaises(P["ShedProbe"]):
                P["child"]("wan", [K], Mock(side_effect=P["ShedProbe"]))
            kill.assert_called_once_with(42, P["signal"].SIGKILL)
            wait.assert_called_with(42, 0)

    def test_idle_pause_requires_full_headroom_and_no_child(self):
        guard = SimpleNamespace(pressure=Mock(), Halt=P["guard"].Halt)
        report = {"min_available_kib": 144000}
        with patch.dict(G, guard=guard, available=Mock(side_effect=[91000, 104000, 133000])), \
                patch.object(P["time"], "sleep") as sleep:
            P["memory_check"](report, True)
            self.assertEqual(sleep.call_count, 2)
            guard.pressure.assert_called_once_with(131072)
        self.assertEqual(report["min_available_kib"], 91000)
        self.assertEqual(report["active_min_kib"], 133000)
        self.assertEqual(report["memory_pauses"], 1)
        for idle in (False, True):
            with patch.dict(G, guard=guard, available=lambda: 91000), \
                    patch.object(P["time"], "sleep") as sleep:
                with self.assertRaisesRegex(guard.Halt, "memory"):
                    P["memory_check"](report, idle)
                self.assertEqual(sleep.call_count, 8 if idle else 0)

    def test_gate_requires_good_observation(self):
        report = dict(windows=20, gaps=0, missing=0, dns_answers=2, openings=1,
                      wan_windows=20, bytes=dict(measured=120), cpu_pct=1, min_available_kib=120000,
                      host_active=True, quic_enabled=True)
        self.assertTrue(P["qualify"](report))
        for key, value in dict(windows=19, gaps=1, missing=1, dns_answers=0, openings=0, wan_windows=0,
                               bytes={}, cpu_pct=12, min_available_kib=93000,
                               host_active=False, quic_enabled=False).items():
            self.assertFalse(P["qualify"](dict(report, **{key: value})), key)

    def simulate(self, failure="", day=21):
        t = [0]
        results = []
        clock = SimpleNamespace(time=lambda: t[0]+100, monotonic=lambda: t[0],
                                sleep=lambda secs: t.__setitem__(0, t[0]+secs))

        class Observer:
            sock = object()
            queue_bytes = 1048576
            def open(self):
                self.sock = None if failure == "persistent" else object()
                self.reason = "filter" if self.sock is None else None

        class Reader:
            def __init__(self):
                self.observers = dict(tcp=Observer(), udp=Observer())
            def __enter__(self):
                return self
            def __exit__(self, *_):
                pass
            def drain(self, leases, paired, event, until, host, eligible):
                if failure == "sparse" and any(t[0] < s <= until for s in (1260, 1440, 1620)):
                    t[0] = until
                    try:
                        raise OSError(errno.ENOBUFS, "do not record operator data")
                    except OSError as err:
                        raise ValueError("incomplete observation") from err
                if failure == "loss" or (failure == "pause_loss" and t[0] > 4):
                    raise ValueError
                if failure in ("recover", "persistent", "defer") and t[0] < 10 <= until:
                    self.observers["udp"].sock = None
                    self.observers["udp"].reason = "drops"
                if t[0] == 0:
                    if failure == "early":
                        t[0] += 0.02
                    else:
                        paired(100, *K[:2], "video.example", 50)
                    event("open", K, "abcd", None, None)
                    if failure == "early":
                        assert eligible(100.01, K)
                        host(100.01, K, "video.example")
                        paired(100.04, *K[:2], "late.example", 10)
                t[0] = until

        def snap(reader, paused=False):
            units = int(t[0])
            reader.scope = P["boundary"].Scope(None)
            reader.scope.paths[K, "abcd"] = "wan_nat"
            return dict(S, flows={K: ("abcd", units, units)} if units else {},
                        wan=("wan", (units, units)), at=clock.time(),
                        missing=int(failure == "baseline" and not units))

        guard = SimpleNamespace(pressure=Mock(), dns=Mock(), environment=Mock(return_value=()),
                                SENSORS=P["guard"].SENSORS, eligible=P["guard"].eligible,
                                accel=P["guard"].accel, Halt=P["guard"].Halt,
                                DNSFailure=P["guard"].DNSFailure)
        if failure == "busy":
            guard.pressure.side_effect = lambda minimum, watch: watch((4.25, 1.5, 1.0))
        if failure.startswith("load_"):
            def at_load(minimum, watch):
                onset = 80 if failure == "load_trial" else 1270
                hot = t[0] >= onset and (failure == "load_stuck" or t[0] < onset + 15)
                watch((8.5 if hot else 1, 2, 1))
                if hot:
                    raise guard.Halt("load")
                if failure == "load_swap" and t[0] > onset:
                    raise guard.Halt("swap")
            guard.pressure.side_effect = at_load
        def mem():
            if failure == "defer" and 59 <= t[0] < 61:
                return 120000
            return 92000 if failure.startswith("pause") and 4 <= t[0] < 5 else 148000

        with tempfile.TemporaryDirectory() as tmp, patch.dict(
                G, time=clock, ROOT=Path(tmp), DAY=day, snapshot=snap,
                stream=SimpleNamespace(Reader=lambda *a: Reader()), guard=guard,
                cpu=lambda: 0.01*t[0], available=mem,
                module=lambda name: SimpleNamespace(InitialReader=object),
                child=lambda *args: dict(status="memory"), Catalog=lambda path: CAT,
                resource=SimpleNamespace(RUSAGE_SELF=0, getrusage=lambda who: SimpleNamespace(ru_maxrss=18000)),
                publish=lambda r: results.append(json.loads(json.dumps(r)))), \
                patch.object(P["ledger"], "time", clock):
            if failure == "stop":
                (Path(tmp) / "stop").touch()
            if failure == "storage":
                guard.environment.side_effect = [(), ("new",)]
            if failure == "gate":
                guard.dns.side_effect = [None] * 4 + [OSError(), None, None]
            if failure == "dns_retry":
                guard.dns.side_effect = [None] * 4 + [guard.DNSFailure("timeout"), None, None]
            P["run"]()
        return results

    def test_real_ledger_survives_without_optional_children(self):
        results = self.simulate()
        self.assertIsNone(results[0]["cpu_pct"])
        self.assertIsNone(results[0]["unnamed_udp_pct"])
        self.assertIsNone(results[0]["udp_named_pct"])
        self.assertTrue(any(r["status"] == "day" for r in results))
        last = results[-1]
        self.assertEqual(last["status"], "finished")
        self.assertEqual(last["windows"], 21)
        self.assertEqual(last["bytes"]["app"], 2520)
        self.assertEqual(last["wan_rx"], 1260)
        self.assertEqual(last["sensors"]["stun_memory"], 4)
        self.assertEqual(last["app_of_named_pct"], 100)

    def test_observer_recovery_preserves_byte_dns_and_wan_counters(self):
        healthy = self.simulate()[-1]
        for scenario, delay in (("recover", 50), ("defer", 110)):
            history = self.simulate(scenario)
            last = history[-1]
            for key in ("bytes", "wan_tx", "wan_rx", "dns_answers", "openings", "windows", "gaps"):
                self.assertEqual(last[key], healthy[key])
            self.assertTrue(last["host_active"] and last["quic_enabled"])
            self.assertEqual(last["host_errors"], {"quic_drops": 1})
            self.assertEqual(last["host_losses"], 1)
            self.assertEqual(last["host_recoveries"], 1)
            self.assertEqual(last["host_unavailable_s"], delay)
            self.assertEqual(last["host_partial_windows"], 2 if scenario == "recover" else 3)
            self.assertEqual(sum(h["host_partial_windows"] for h in last["hours"].values()),
                             last["host_partial_windows"])
            self.assertEqual(last["host_last_recovery_at"] - last["host_last_loss_at"], delay)

    def test_filter_failure_caps_retries_and_blocks_day_transition(self):
        history = self.simulate("persistent")
        retries = {row["windows"]: row["host_retries"] for row in history}
        self.assertEqual([retries[i] for i in range(6)], [0, 1, 2, 2, 3, 3])
        last = history[-1]
        self.assertEqual(last["reason"], "trial_incomplete")
        self.assertFalse(last["host_active"] or last["quic_enabled"])
        self.assertTrue(last["quic_available"])
        self.assertTrue(last["tls_active"])
        self.assertEqual(last["host_errors"], {"quic_drops": 1, "quic_filter": 3})
        self.assertEqual(last["host_unavailable_s"], 1190)
        self.assertEqual(last["host_partial_windows"], 20)
        self.assertEqual(last["bytes"]["dns"], 2400)
        self.assertEqual(last["gaps"], 0)

    def test_first_udp_message_in_one_batch_keeps_only_the_confirmed_name(self):
        last = self.simulate("early")[-1]
        self.assertEqual(last["early_quic_matches"], 1)
        self.assertEqual(last["bytes"]["quic"], last["bytes"]["measured"])
        self.assertEqual(last["bytes"]["app"], last["bytes"]["measured"])
        self.assertNotIn("dns", last["bytes"])

    def test_synthetic_day_balances_hourly_buckets_and_fits_the_reader(self):
        last = self.simulate(day=1440)[-1]
        self.assertEqual(last["status"], "finished")
        self.assertEqual(last["sample_end"] - last["sample_start"], 86400)
        self.assertEqual(last["dns_control_checks"], 289)
        buckets = list(last["hours"].values())
        self.assertEqual(len(buckets), 25)
        self.assertEqual(sum(h["windows"] for h in buckets), 1440)
        for field in ("measured", "dns", "named", "app_named", "app", "udp", "unnamed_udp",
                      "unnamed_udp_no_open"):
            self.assertEqual(sum(h[field] for h in buckets), last["bytes"].get(field, 0))
            for h in buckets:
                h[field] = 10**13
        self.assertLess(len(json.dumps(last, separators=(",", ":"))), P["MAX_REPORT"])
        self.assertNotIn("video.example", json.dumps(last["hours"]))

    def test_fail_closed_and_retry_cap(self):
        for failure, reason in [("loss", "reader"), ("storage", "storage"), ("stop", "stop")]:
            result = self.simulate(failure)[-1]
            self.assertEqual(result["reason"], reason)
            self.assertEqual(result["windows"], 0)

    def test_isolated_failed_minutes_restart_but_never_turn_into_clean_windows(self):
        r = self.simulate("sparse", day=32)[-1]
        self.assertEqual(r["status"], "finished")
        self.assertEqual((r["windows"], r["wan_windows"], r["gaps"]), (32, 32, 3))
        self.assertEqual(r["observed_s"], 32 * 60)
        self.assertEqual(r["bytes"]["measured"], 2 * r["observed_s"])
        self.assertEqual(r["reader_recoveries"], 3)
        self.assertEqual([x["cause"] for x in r["reader_errors"]], ["queue_full"] * 3)
        self.assertTrue(all(x["stage"] == "drain" for x in r["reader_errors"]))
        self.assertNotIn("operator data", json.dumps(r))
        self.assertFalse(P["qualify"](r))

    def test_day_overload_closes_reader_and_rebases_after_quiet(self):
        history = self.simulate("load_brief", day=24)
        paused = [s for s in history if s["load"].get("waiting")]
        self.assertTrue(paused)
        self.assertTrue(all(not s["host_active"] and s["windows"] == 21 for s in paused))
        r = history[-1]
        self.assertEqual((r["status"], r["windows"], r["wan_windows"]), ("finished", 24, 24))
        self.assertEqual(r["gaps"], 1)
        self.assertTrue(r["diagnostic_only"])
        self.assertEqual(r["reader_errors"][0]["cause"], "load")
        self.assertGreaterEqual(r["load"]["wait_s"], 75)
        self.assertEqual(r["observed_s"], 24 * 60)
        self.assertEqual(r["bytes"]["measured"], 2 * r["observed_s"])
        self.assertEqual(r["wan_tx"], r["observed_s"])

    def test_overload_does_not_weaken_trial_or_other_guards(self):
        for case, reason in (("load_trial", "load"), ("load_stuck", "load"), ("load_swap", "swap")):
            r = self.simulate(case, day=24)[-1]
            self.assertEqual((r["status"], r["reason"]), ("stopped", reason))
            self.assertLessEqual(r["elapsed_s"], 1272 + 300)
            self.assertFalse(r["load"].get("waiting"))

    def test_persistent_reader_failure_stops_and_keeps_cause(self):
        r = self.simulate("loss")[-1]
        self.assertEqual(r["reason"], "reader")
        self.assertEqual(len(r["reader_errors"]), 3)
        self.assertEqual([x["window"] for x in r["reader_errors"]], [0, 0, 0])
        self.assertEqual(r["reader_recoveries"], 0)
        self.assertEqual(r["reader_errors"][-1]["cause"], "invalid")

    def test_trial_cannot_continue_past_a_failed_boundary(self):
        for failure in ("gate", "baseline"):
            history = self.simulate(failure)
            self.assertFalse(any(row["status"] == "day" for row in history))
            self.assertEqual(history[-1]["windows"], 20, failure)
            self.assertEqual(history[-1]["reason"], "trial_incomplete")
            self.assertEqual(history[-1]["missing"], int(failure == "baseline"))

    def test_brief_pressure_preserves_only_complete_observations(self):
        final = self.simulate("pause")[-1]
        self.assertEqual(final["memory_pauses"], 1)
        self.assertEqual(final["min_available_kib"], 92000)
        self.assertEqual(final["status"], "finished")
        self.assertEqual(final["bytes"]["measured"], 2520)
        lost = self.simulate("pause_loss")[-1]
        self.assertEqual(lost["reason"], "reader")
        self.assertEqual(lost["windows"], 0)

    def test_control_query_keeps_queues_moving_and_reaps_on_timeout(self):
        guard = P["guard"]
        now = [0]
        def pump(until):
            now[0] = until
        with patch.object(guard.subprocess, "Popen") as start, \
                patch.object(guard.time, "monotonic", side_effect=lambda: now[0]):
            proc = start.return_value
            proc.poll.side_effect = [None, None, 0]
            guard.dns(pump)
            self.assertGreater(now[0], 0)
            proc.kill.assert_not_called()
            proc.poll.side_effect = None
            proc.poll.return_value = None
            proc.returncode = None
            with self.assertRaisesRegex(guard.Halt, "dns"):
                guard.dns(pump)
            proc.kill.assert_called_once()
            proc.wait.assert_called()

    def test_trial_dns_retry_does_not_change_byte_boundaries(self):
        healthy = self.simulate()[-1]
        result = self.simulate("dns_retry")[-1]
        self.assertEqual(result["dns_control_recoveries"], 1)
        self.assertEqual(result["dns_control_errors"], {"timeout": 1})
        for field in ("status", "gaps", "windows", "observed_s", "bytes", "wan_rx", "wan_tx"):
            self.assertEqual(result[field], healthy[field])

    def test_only_a_transient_dns_probe_can_retry_while_draining(self):
        guard = P["guard"]
        report = {}
        t = [0]
        def pump(until):
            t[0] = until
        proc = Mock()
        proc.poll.return_value = None
        proc.returncode = None
        with patch.object(guard.subprocess, "Popen", side_effect=[proc, Mock(poll=lambda: 0)]), \
                patch.object(guard.time, "monotonic", side_effect=lambda: t[0]):
            P["dns_check"](report, pump)
        proc.kill.assert_called_once()
        proc.wait.assert_called_once()
        self.assertAlmostEqual(t[0], 6)
        self.assertEqual(report["dns_control_errors"], {"timeout": 1})
        self.assertEqual(report["dns_control_recoveries"], 1)

    def test_dns_repeat_failure_stops_and_does_not_swallow_guard_failures(self):
        guard = P["guard"]
        with patch.object(guard.subprocess, "Popen", return_value=Mock(poll=lambda: 1)) as query:
            report = {}
            with self.assertRaisesRegex(guard.Halt, "dns"):
                P["dns_check"](report, lambda _: None)
            self.assertEqual(query.call_count, 2)
            self.assertEqual(report["dns_control_errors"], {"exit": 2})
            self.assertEqual(report["dns_control_recoveries"], 0)
        for reason in ("dns", "stop", "storage", "memory"):
            with patch.object(guard.subprocess, "Popen", return_value=Mock(poll=lambda: None)) as query:
                with self.assertRaisesRegex(guard.Halt, reason):
                    P["dns_check"]({}, Mock(side_effect=guard.Halt(reason)))
                query.assert_called_once()

    def test_lookup_passes_only_six_bytes_on_stdin_and_checks_the_tag(self):
        main = C["main"]
        mac = "02:00:00:00:00:AB"
        tag = P["boundary"].client_tag(bytes(range(32)), bytes.fromhex("0200000000ab"))
        request = Mock(return_value=(tag + "\n").encode())
        with patch.dict(main.__globals__, remote=request), patch("builtins.print") as emit:
            with patch("sys.stdin", StringIO(mac + "\n")):
                main(["ram-client"])
            shell, payload = request.call_args.args
            self.assertNotIn(mac.lower(), shell.lower())
            self.assertEqual(payload, bytes.fromhex("0200000000ab"))
            emit.assert_called_once_with(tag)
            emit.reset_mock()
            request.reset_mock()
            with patch("sys.stdin", StringIO(mac + " extra\n")), self.assertRaises(ValueError):
                main(["ram-client"])
            request.assert_not_called()
            request.return_value = (tag + "\nextra\n").encode()
            with patch("sys.stdin", StringIO(mac)), self.assertRaises(ValueError):
                main(["ram-client"])
            emit.assert_not_called()

    def test_controller_isolation(self):
        cmd = Mock(return_value=b"ready\nstarted\n")
        install = C["install"]
        with patch.dict(install.__globals__, remote=cmd, archive=lambda d, r: (b"payload", {"a": "ab"})), \
                patch("builtins.print"):
            install("ram-start", None)
        shell, body = cmd.call_args.args
        self.assertEqual(body, b"payload")
        self.assertIn("root=/tmp/ghostroute-ram-pilot", shell)
        self.assertIn("/tmp/ghostroute-udp-pilot/worker", shell)
        self.assertIn("lan-ram-pilot.py check", shell)
        self.assertIn("lan-ram-pilot.py start", shell)
        subprocess.run(["sh", "-n"], input=shell, text=True, check=True)


if __name__ == "__main__":
    unittest.main()
