#!/usr/bin/env python3
"""Synthetic procfs only. No connection or access to the machine's own /proc."""
from contextlib import redirect_stdout
import hashlib
import hmac
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch

path = Path(__file__).resolve().parents[1] / "modules/traffic-observatory/router/lan-local-processes.py"
spec = importlib.util.spec_from_file_location("local", path)
local = importlib.util.module_from_spec(spec)
spec.loader.exec_module(local)

KEY = bytes(range(32))
HEADER = "  sl  local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n"
CLIENT, PEER = "c000020a", "c633640a"


def row(inode=109, uid=1000, state="01", client=CLIENT, peer=PEER, port="01BB"):
    def address(raw):
        return f"{int.from_bytes(bytes.fromhex(raw), sys.byteorder):08X}"
    return (f" 0: {address(client)}:A8CA {address(peer)}:{port} {state} "
            f"00000000:00000000 00:00000000 00000000 {uid} 0 {inode} 1 0\n")


class Observation(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "net").mkdir()
        (self.root / "self/ns").mkdir(parents=True)
        (self.root / "self/ns/net").symlink_to("net:[42]")
        (self.root / "self/ns/mnt").symlink_to("mnt:[16]")
        self.exe = self.root / "private-example-app"
        self.exe.touch()
        self.tables(row(), row(211))
        self.process()

    def tables(self, tcp="", udp=""):
        (self.root / "net/tcp").write_text(HEADER + tcp)
        (self.root / "net/udp").write_text(HEADER + udp)

    def process(self, pid="300", start=101, uid=1000, ns=42, inodes=(109, 211)):
        base = self.root / pid
        (base / "fd").mkdir(parents=True)
        (base / "ns").mkdir()
        (base / "ns/net").symlink_to(f"net:[{ns}]")
        (base / "ns/mnt").symlink_to("mnt:[16]")
        (base / "exe").symlink_to(self.exe)
        (base / "stat").write_text(f"{pid} (private ) process) S " + "0 " * 18 + f"{start} 0\n")
        (base / "status").write_text(f"Name:\tprivate\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\n")
        for i, inode in enumerate(inodes):
            (base / "fd" / str(i)).symlink_to(f"socket:[{inode}]")
        (base / "fd/90").symlink_to("/private/example/path")

    def collect(self, key=KEY):
        return local.observe(self.root, key, {str(self.exe): "media_player"})

    def test_wire_tokens_and_redaction(self):
        result = self.collect()
        # Match the independent router-side wire representation, not procfs byte order.
        tcp = hmac.new(KEY, b"ghostroute-flow-v1\0" + bytes.fromhex("06c000020aa8cac633640a01bb"),
                       hashlib.sha256).hexdigest()
        udp = hmac.new(KEY, b"ghostroute-flow-v1\0" + bytes.fromhex("11c000020aa8cac633640a01bb"),
                       hashlib.sha256).hexdigest()
        process = hmac.new(KEY, b"ghostroute-process-v1\0" + os.fsencode(self.exe), hashlib.sha256).hexdigest()
        self.assertEqual(result["flows"], {tcp: process, udp: process})
        self.assertEqual(result["roles"], {process: "media_player"})
        self.assertEqual((result["status"], result["unknown"], result["excluded"]), ("ok", 0, 0))
        self.assertLessEqual(result["started_at"], result["ended_at"])
        for text in ("private", str(self.exe), KEY.hex(), "192.0.2.10", "198.51.100.10", PEER, CLIENT):
            self.assertNotIn(text, json.dumps(result))
        self.assertEqual(local.observe(self.root, KEY, {})["roles"], {})
        other = self.collect(KEY[::-1])
        self.assertTrue(result["flows"].keys().isdisjoint(other["flows"]))
        self.assertTrue(result["roles"].keys().isdisjoint(other["roles"]))

    def test_no_guessing_from_unconnected_wildcard_or_listener(self):
        self.tables(row(state="0A"), row(211, state="07") + row(212, client="00000000")
                    + row(213, peer="00000000") + row(214, port="0000"))
        result = self.collect()
        self.assertEqual(result["flows"], {})
        self.assertEqual(result["excluded"], 5)

    def test_duplicate_flow_or_inode(self):
        self.tables(row() + row(112), row(211) + row(211, port="0100"))
        result = self.collect()
        self.assertEqual(result["unknown"], 3)
        self.assertEqual(result["flows"], {})

    def test_connected_udp_is_ambiguous_with_shared_wildcard_or_sendto_port(self):
        for overlap in (row(301, client="00000000"), row(302, state="07")):
            self.tables(udp=row(211) + overlap)
            result = self.collect()
            self.assertEqual((result["flows"], result["unknown"], result["excluded"]), ({}, 1, 1))

    def test_shared_descriptors_same_process_ok_different_process_unknown(self):
        (self.root / "300/fd/42").symlink_to("socket:[109]")
        self.assertEqual(len(self.collect()["flows"]), 2)
        self.process(pid="301", inodes=(109,))
        self.assertEqual(self.collect()["unknown"], 1)

    def test_socket_and_all_process_uids_must_match(self):
        self.tables(row(uid=1001))
        self.assertFalse(self.collect()["flows"])
        self.tables(row())
        (self.root / "300/status").write_text("Uid:\t1000\t1000\t1000\t1001\n")
        self.assertFalse(self.collect()["flows"])

    def test_network_or_mount_namespace_mismatch(self):
        for name in ("net", "mnt"):
            ns = self.root / "300/ns" / name
            previous = os.readlink(ns)
            ns.unlink()
            ns.symlink_to(name + ":[43]")
            self.assertFalse(self.collect()["flows"])
            ns.unlink()
            ns.symlink_to(previous)

    def test_inode_or_ownership_change_between_passes(self):
        original = local.owners

        def mutate(*args):
            result = original(*args)
            self.tables(row(110), row(211, uid=2000))
            return result

        with patch.object(local, "owners", side_effect=mutate):
            self.assertEqual(self.collect()["unknown"], 2)

    def test_start_time_pid_or_executable_changes(self):
        original = local.owners

        def split(change):
            captures = []

            def mutate(*args):
                captures.append(original(*args))
                if len(captures) == 1:
                    change()
                return captures[-1]

            with patch.object(local, "owners", side_effect=mutate):
                self.assertEqual(self.collect()["unknown"], 2)

        task = self.root / "300"
        split(lambda: (task / "stat").write_text("300 (replacement) S " + "0 " * 18 + "22345\n"))
        split(lambda: self.exe.rename(self.root / "removed"))
        self.exe.touch()
        split(lambda: task.rename(self.root / "301"))

    def test_limits_fail_closed(self):
        for name in ("MAX_ROWS", "MAX_PIDS", "MAX_FDS"):
            with self.subTest(limit=name), patch.object(local, name, 0), self.assertRaises(ValueError):
                self.collect()
        with patch.object(local.time, "time", side_effect=[1000, 1006]), self.assertRaises(TimeoutError):
            self.collect()
        self.tables("invalid\n")
        with self.assertRaises((ValueError, IndexError)):
            self.collect()

    def test_private_request_bounds(self):
        valid = {"key": KEY.hex(), "roles": {str(self.exe): "media_player"}}
        self.assertEqual(local.request((json.dumps(valid) + "\n").encode()), (KEY, valid["roles"]))
        for data in ({}, {"key": "0" * 64}, {"key": KEY.hex(), "extra": 1},
                     dict(valid, roles={"relative": "role"}), dict(valid, roles={"/a/../b": "role"}),
                     dict(valid, roles={"/program": "raw/path"}), dict(valid, roles={"/program": "x" * 33}),
                     dict(valid, roles={f"/p{i}": "role" for i in range(65)})):
            with self.assertRaises((ValueError, KeyError)):
                local.request((json.dumps(data) + "\n").encode())
        for line in (b'{"key":"x","key":"y"}\n', b"x" * 32768 + b"\n", json.dumps(valid).encode()):
            with self.assertRaises(ValueError):
                local.request(line)

    def test_guards_fail_on_swap_without_memory_lock_hidden_pids_or_redirect(self):
        (self.root / "self/mountinfo").write_text("1 0 / /proc - proc proc rw\n")
        swaps = self.root / "swaps"
        swaps.write_text("Filename Type Size Used Priority\n")
        def metadata(fd):
            return os.stat_result((stat.S_IFIFO,) + (0,) * 9)

        with patch.object(local.sys, "platform", "linux"), patch.object(local.sys, "argv", ["test"]), \
                patch.object(local.os, "fstat", side_effect=metadata) as fstat, \
                patch.object(local.resource, "getrlimit", return_value=(local.resource.RLIM_INFINITY,) * 2), \
                patch.object(local.resource, "setrlimit") as limits, patch("ctypes.CDLL") as libc:
            local.guard(self.root)
            limits.assert_any_call(local.resource.RLIMIT_CORE, (0, 0))
            limits.assert_any_call(local.resource.RLIMIT_AS, (80 << 20, 80 << 20))
            libc.assert_not_called()
            swaps.write_text("Filename Type Size Used Priority\nexample\n")
            libc.return_value.mlockall.return_value = -1
            with self.assertRaises(OSError):
                local.guard(self.root)
            libc.return_value.mlockall.return_value = 0
            local.guard(self.root)
            (self.root / "self/mountinfo").write_text("1 0 / /proc - proc proc rw,hidepid=2\n")
            with self.assertRaises(ValueError):
                local.guard(self.root)
            fstat.side_effect = lambda _: os.stat_result((stat.S_IFREG,) + (0,) * 9)
            with self.assertRaises(ValueError):
                local.guard(self.root)

    def test_unavailable_never_leaks_an_error_or_partial_tokens(self):
        incoming = io.TextIOWrapper(io.BytesIO((json.dumps({"key": KEY.hex()}) + "\n").encode()))
        out = io.StringIO()
        with patch.object(local, "guard"), patch.object(local, "observe", side_effect=PermissionError(str(self.exe))), \
                patch.object(local.sys, "stdin", incoming), patch.object(local.signal, "alarm"), \
                patch.object(local.signal, "signal"), redirect_stdout(out):
            self.assertEqual(local.main(), 1)
        result = json.loads(out.getvalue())
        self.assertNotIn("private", out.getvalue())
        self.assertEqual((result["status"], result["flows"], result["roles"]), ("unavailable", {}, {}))

    def test_private_stream_accepts_only_unnamed_local_socket_pairs(self):
        with patch.object(local.os, "fstat") as meta, patch.object(local.os, "dup"), \
                patch.object(local.socket, "socket") as wrapper:
            meta.return_value.st_mode = stat.S_IFSOCK
            stream = wrapper.return_value.__enter__.return_value
            stream.family = local.socket.AF_UNIX
            stream.getsockname.return_value = stream.getpeername.return_value = ""
            self.assertTrue(local.private_stream(0))
            stream.getsockname.return_value = "/private/socket"
            self.assertFalse(local.private_stream(0))
            stream.getsockname.return_value = ""
            stream.family = local.socket.AF_INET
            self.assertFalse(local.private_stream(0))


if __name__ == "__main__":
    unittest.main()
