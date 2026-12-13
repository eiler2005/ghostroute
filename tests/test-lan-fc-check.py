#!/usr/bin/env python3
from pathlib import Path
import runpy
import subprocess
import unittest

CHECK = runpy.run_path(str(Path(__file__).resolve().parents[1] /
                           "modules/traffic-observatory/router/lan-fc-check.py"))


class TestQueryOwnership(unittest.TestCase):
    def setUp(self):
        self.live = set()
        self.calls = []
        self.n = 0

    def command(self, *args):
        self.calls.append(args)
        if args == ("p",):
            return "busy" if self.live else CHECK["EMPTY"]
        if args[0] == "n":
            self.assertIn(args[1:], [("proto", 6), ("proto", 17)])
            self.live.add(args[2])
            return f"New query created.  ID={args[2]}"
        self.assertIn(args[1], self.live)
        if args[0] == "d":
            self.live.remove(args[1])
            return ""
        self.assertEqual(args[0], "g")
        self.n += 1
        return f"Query results: rxpkts={self.n}, rxbytes={2**36+100*self.n}, rxrtppacketsdropped=0"

    def probe(self, fn=None, pause=lambda seconds: None):
        return CHECK["probe"](fn or self.command, pause, iter([0, 25]).__next__)

    def test_no_interference(self):
        self.live.add(1)
        self.assertEqual(self.probe(), {"status": "busy"})
        self.assertEqual(self.calls, [("p",)])

    def test_both_intervals_and_cleanup(self):
        measured = self.probe()
        self.assertFalse(self.live)
        self.assertEqual(measured["tcp"], {"bytes": 200, "packets": 2})
        self.assertEqual(measured["udp"], measured["tcp"])

    def test_firmware_echo_and_zero_handle(self):
        def echo(*args):
            if args[0] == "n":
                ident = len(self.live)
                self.live.add(ident)
                return f"New query created.  ID={ident}\n  proto={args[2]}"
            return self.command(*args)
        self.assertEqual(self.probe(echo)["status"], "ok")
        self.assertFalse(self.live)
        self.assertIn(("d", 0), self.calls)

    def test_interruption_and_partial_registration(self):
        for fail in (("n", "proto", 17), ("g", 6), ("g", 17)):
            def broken(*args):
                if args == fail:
                    raise subprocess.TimeoutExpired("test", 4)
                return self.command(*args)
            self.assertEqual(self.probe(broken)["status"], "unavailable")
            self.assertFalse(self.live)

    def test_unexpected_report_and_deletion_failure(self):
        def changed(*args):
            if args == ("g", 17):
                return "bad report"
            if args == ("d", 17):
                raise OSError
            return self.command(*args)
        self.assertEqual(self.probe(changed), {"status": "check_queries", "pending": [17]})
        self.assertEqual(self.live, {17})


if __name__ == "__main__":
    unittest.main()
