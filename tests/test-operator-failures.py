#!/usr/bin/env python3
"""Offline failure-path tests. No deploy entrypoint, downloads or router calls."""
import datetime
import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class OperatorFailures(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.env = {"PATH": f"{self.work}:/usr/bin:/bin", "TZ": "UTC", "LC_ALL": "C"}

    def stub(self, name, body):
        path = self.work / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("#!/bin/sh\n" + body + "\n")
        path.chmod(0o700)

    def shell(self, body, **env):
        return subprocess.run(["/bin/bash", "-c", body], env={**self.env, **env},
                              cwd=self.work, capture_output=True, text=True)

    def test_gate_in_both_shell_contexts(self):
        src = (ROOT / "deploy.sh").read_text()
        gate = re.search(r"(?ms)^run_deploy_gate\(\) \{.*?^\}", src).group()
        folder = "modules/ghostroute-health-monitor/bin/"
        self.stub(folder + "live-check", 'echo main; exit "$MAIN"')
        self.stub(folder + "channel-anyt-check", 'echo protected; exit "$ANYT"')
        for main in ("0", "1"):
            for anyt in ("0", "1"):
                for call in ('run_deploy_gate pre-deploy', 'run_deploy_gate post-deploy || exit 1'):
                    with self.subTest(call=call, main=main, anyt=anyt):
                        result = self.shell("set -euo pipefail\n" + gate + "\n" + call + "\necho completed",
                                            PROJECT_ROOT=str(self.work), GHOSTROUTE_SKIP_DEPLOY_GATE="0",
                                            MAIN=main, ANYT=anyt)
                        success = main == anyt == "0"
                        self.assertEqual(result.returncode == 0, success)
                        self.assertEqual("completed" in result.stdout, success)
                        self.assertIn("protected", result.stdout)

    def test_health_never_reports_success_on_incomplete_input(self):
        raw = self.work / "raw"
        raw.mkdir()
        date = datetime.datetime.now(datetime.timezone.utc).date()
        script = ROOT / "modules/ghostroute-health-monitor/router/aggregate"
        ok = '{"probe":"sample","status":"OK"}\n'
        crit = '{"probe":"sample","status":"CRIT"}\n'
        for data, expected in [(ok, "OK"), ("", "WARN"), ('{"ts":', "WARN"),
                               ('{"probe":"sample"}', "WARN"), (ok[:-2], "WARN"),
                               (ok + '{"probe":"other","status":"BAD"}', "WARN"),
                               (crit + '{"probe":"sample"}', "CRIT"), (crit, "CRIT")]:
            with self.subTest(data=data):
                (raw / f"{date}.jsonl").write_text(data)
                subprocess.run(["/bin/sh", str(script)], cwd=self.work, check=True, env={
                    **self.env, "HEALTH_MONITOR_LOG_DIR": str(self.work),
                    "HEALTH_MONITOR_ENV": str(self.work / "no-env")})
                status = json.loads((self.work / "status.json").read_text())
                self.assertEqual(status["overall"], expected)
                self.assertEqual((self.work / "STATUS_OK").exists(), expected == "OK")
                if expected == "WARN":
                    self.assertIn("UNKNOWN", [item["status"] for item in status["checks"].values()])

    def test_cache_survives_partial_or_invalid_download(self):
        script = ROOT / "modules/dns-catalog-intelligence/router/update-blocked-list.sh"
        cache = self.work / "list"
        src = script.read_text().replace("/opt/tmp/blocked-domains.lst", str(cache))
        self.assertIn(str(cache), src)
        self.stub("logger", "exit 0")
        self.stub("wget", "exit 1")
        self.stub("curl", """
while [ "$1" != -o ]; do shift; done
case "$MODE" in
  partial) echo partial.invalid > "$2"; exit 1 ;;
  failed) exit 1 ;;
  invalid) echo '<html>error</html>' > "$2" ;;
  retry) if [ ! -f retried ]; then touch retried; exit 1; fi
         printf 'one.invalid\\ntwo.invalid\\n' > "$2" ;;
esac""")
        for mode in ("partial", "failed", "invalid", "retry"):
            with self.subTest(mode=mode):
                cache.write_text("before.invalid\n")
                (self.work / "list.tmp").write_text("stale.invalid\n")
                result = self.shell(src, MODE=mode, BLOCKED_LIST_SOCKS_PROXY="fixture",
                                    GHOSTROUTE_RUNTIME_ENV=str(self.work / "no-env"))
                self.assertEqual(result.returncode == 0, mode == "retry", result.stderr)
                expected = "one.invalid\ntwo.invalid\n" if mode == "retry" else "before.invalid\n"
                self.assertEqual(cache.read_text(), expected)
                self.assertFalse(list(self.work.glob("list.tmp.*")))


if __name__ == "__main__":
    unittest.main()
