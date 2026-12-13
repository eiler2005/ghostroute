#!/usr/bin/env python3
"""Offline tests. Every child process, timer and resource guard is replaced."""
from contextlib import redirect_stderr, redirect_stdout
from importlib.machinery import SourceFileLoader
import importlib.util
import io
import json
from pathlib import Path
import runpy
import shlex
import tempfile
import unittest
from unittest.mock import MagicMock, patch

path = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/bin/traffic-lab-processes"
spec = importlib.util.spec_from_loader("report", SourceFileLoader("report", str(path)))
report = importlib.util.module_from_spec(spec)
spec.loader.exec_module(report)

KEY = bytes(range(32))
FLOW = report.LOCAL["flow_token"](KEY, (6, bytes.fromhex("c000020a"), 43210, bytes.fromhex("c633640a"), 443))
PROC, OTHER, ID = "a" * 64, "b" * 64, "c" * 64


def counter(identity=ID, up=12, down=25):
    return dict(identity=identity, up=up, down=down)


class Compare(unittest.TestCase):
    def setUp(self):
        self.before = dict(at=1000, flows={FLOW: counter()})
        self.nas = dict(schema_version=1, status="ok", started_at=1001, ended_at=1002, unknown=0,
                        excluded=0, flows={FLOW: PROC}, roles={})
        self.after = dict(at=1005, flows={FLOW: counter(up=13, down=34)})
        self.popen = self.replace(report.subprocess, "Popen")
        self.sleep = self.replace(report.time, "sleep")
        self.replace(report.resource, "setrlimit")
        self.replace(report.signal, "alarm")
        self.replace(report.signal, "signal")
        self.replace(report.secrets, "token_hex").return_value = KEY.hex()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.roles = Path(tmp.name) / "private"
        self.roles.write_text(json.dumps({"/example/private-app": "media"}))
        self.roles.chmod(0o600)

    def replace(self, module, name):
        target = patch.object(module, name)
        self.addCleanup(target.stop)
        return target.start()

    def child(self, response, code=0):
        child = MagicMock()
        child.__enter__.return_value = child
        child.stdout = io.BytesIO(response if isinstance(response, bytes) else json.dumps(response).encode())
        child.wait.return_value = code
        return child

    def compare(self):
        return report.compare(self.before, self.nas, self.after, {"media"})

    def test_real_router_snapshot_with_synthetic_tcp_and_udp(self):
        snapshot = runpy.run_path(str(report.SOURCE.with_name("lan-traffic-lab.py")))["process_snapshot"]
        client, peer = "192.0.2.10", "198.51.100.10"
        def sample(tick, key="abcdabcd"):
            flows = {(client, peer, "443", proto, "43210"): ((key, ()), (tick, tick * 2), ())
                     for proto in ("tcp", "udp")}
            return snapshot(KEY, {"devices": {client: ("02:00:00:00:00:01", ())}, "flows": flows}, 1000 + tick)
        udp = report.LOCAL["flow_token"](KEY, (17, bytes.fromhex("c000020a"), 43210,
                                               bytes.fromhex("c633640a"), 443))
        self.nas["flows"][udp] = PROC
        self.before, self.after = sample(0), sample(5)
        self.assertEqual(self.compare()["anonymous"], {PROC: dict(up=10, down=20, bytes=30)})
        self.after = sample(5, "dcbaabcd")
        self.assertEqual(self.compare()["bytes"], 0)

    def test_strict_ssh_order_disposable_key_and_private_output(self):
        self.nas["roles"] = {PROC: "media"}
        children = [self.child(row) for row in (self.before, self.nas, self.after)]
        self.popen.side_effect = children
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(report.main(["--nas", "example-alias", "--roles", str(self.roles)]), 0)
        result = json.loads(out.getvalue())
        self.assertEqual(result["roles"], {"media": dict(up=1, down=9, bytes=10)})
        self.assertEqual(result["bytes"], 10)
        self.assertTrue(result["diagnostic_only"])
        for private in (FLOW, KEY.hex(), PROC, ID, "example-alias", "private-app", str(self.roles)):
            self.assertNotIn(private, out.getvalue())
        self.sleep.assert_called_once_with(3)
        first, nas, last = self.popen.call_args_list
        self.assertEqual(first.args[0], report.SNAPSHOT)
        self.assertEqual(first, last)
        self.assertEqual(first.kwargs["stderr"], report.subprocess.DEVNULL)
        command = nas.args[0]
        self.assertEqual(command[0], "ssh")
        self.assertEqual(command[-2], "example-alias")
        for flag in ("-T", "-a", "-x", "StrictHostKeyChecking=yes", "BatchMode=yes",
                     "ClearAllForwardings=yes", "UpdateHostKeys=no", "ControlPath=none"):
            self.assertIn(flag, command)
        self.assertNotIn(KEY.hex(), repr(command))
        self.assertNotIn("/example/private-app", repr(command))
        self.assertEqual(shlex.split(command[-1]), ["exec", "python3", "-I", "-S", "-B", "-c",
                                                   report.SOURCE.read_text()])
        inputs = [json.loads(child.stdin.write.call_args.args[0]) for child in children]
        self.assertEqual(inputs, [{"key": KEY.hex()}, {"key": KEY.hex(), "roles": {"/example/private-app": "media"}},
                                  {"key": KEY.hex()}])

    def test_group_only_matched_nonzero_deltas_once(self):
        for index, process in enumerate((PROC, OTHER, OTHER, "d" * 64), 1):
            flow_digest = str(index) * 64
            self.before["flows"][flow_digest] = counter(flow_digest, 0, 0)
            self.after["flows"][flow_digest] = counter(flow_digest, 1, index)
            self.nas["flows"][flow_digest] = process
        self.nas["roles"] = {PROC: "media", "d" * 64: "media"}
        result = self.compare()
        self.assertEqual(result["roles"], {"media": dict(up=3, down=14, bytes=17)})
        self.assertEqual(result["anonymous"], {OTHER: dict(up=2, down=5, bytes=7)})
        self.assertEqual((result["up"], result["down"], result["bytes"]), (5, 19, 24))

    def test_skip_missing_changed_reset_and_identical(self):
        for flows in ({}, {FLOW: counter(up=11, down=500)}, {FLOW: counter(up=100, down=24)},
                      {FLOW: counter()}, {FLOW: counter("d" * 64, up=99, down=100)}):
            self.after["flows"] = flows
            result = self.compare()
            self.assertEqual(result["bytes"], 0)
            self.assertEqual(result["anonymous"], {})
        self.after["flows"] = {FLOW: counter(up=600)}
        self.nas["flows"] = {}
        self.assertEqual(self.compare()["bytes"], 0)

    def test_containment_and_clock_bounds(self):
        for t0, a, b, t1 in ((1000, 999, 1002, 1005), (1000, 1001, 1006, 1005),
                             (1000, 1002, 1001, 1005), (1000, 1000, 1000, 1000),
                             (1000, 1001, 1001, 1061), (1000, 1000, 1006, 1050),
                             (1000, 1000, 1002, 1002.0)):
            self.before["at"], self.nas["started_at"], self.nas["ended_at"], self.after["at"] = t0, a, b, t1
            with self.assertRaises(ValueError):
                self.compare()
        self.before["at"], self.after["at"] = 1000, 1060
        self.assertEqual(self.compare()["bytes"], 10)

    def test_reject_invalid_or_unapproved_fields(self):
        for update in ({"roles": {PROC: "unapproved"}}, {"roles": {OTHER: "media"}},
                       {"status": "unavailable"}, {"schema_version": True},
                       {"flows": {FLOW: "invalid"}}, {"flows": {FLOW.upper(): PROC}}):
            with self.assertRaises(ValueError):
                report.compare(self.before, dict(self.nas, **update), self.after, {"media"})
        for flows in ({"bad": counter()}, {FLOW: counter("injected")}, {FLOW: counter(up=-1)},
                      {FLOW: counter(down=True)}, {FLOW: counter(down=2 ** 64)},
                      {FLOW: counter(), "e" * 64: counter()}):
            with self.assertRaises(ValueError):
                report.compare(dict(self.before, flows=flows), self.nas, self.after, set())

    def test_missing_or_untrusted_alias_never_starts_ssh(self):
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            report.main([])
        for alias in ("", "-oOption", "user@example", "example.invalid", "host;echo", "198.51.100.10"):
            with self.assertRaises(ValueError):
                report.measure(alias, None)
        self.popen.assert_not_called()

    def test_unsafe_roles_file_rejected_before_collection(self):
        link = self.roles.parent / "link"
        link.symlink_to(self.roles)
        with self.assertRaises(OSError):
            report.measure("example", link)
        self.roles.chmod(0o644)
        with self.assertRaises(ValueError):
            report.measure("example", self.roles)
        self.roles.chmod(0o600)
        for text in ('{"bad":"role"}', '{"/a":"one","/a":"two"}', '{"/a":"private.example"}', " " * 33000):
            self.roles.write_text(text)
            with self.assertRaises(ValueError):
                report.measure("example", self.roles)
        self.popen.assert_not_called()

    def test_command_error_duplicate_keys_and_large_response_fail_closed(self):
        for bad in (self.child(b'{"at":1,"at":2,"flows":{}}'), self.child(b" " * (report.MAX_REPLY + 1)),
                    self.child(b"private host", code=1), self.child(b"invalid private response")):
            self.popen.side_effect = [bad]
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(report.main(["--nas", "example"]), 1)
            self.assertEqual(json.loads(out.getvalue()), dict(schema_version=1, diagnostic_only=True,
                                                             status="unavailable"))


if __name__ == "__main__":
    unittest.main()
