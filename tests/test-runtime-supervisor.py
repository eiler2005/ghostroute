#!/usr/bin/env python3
"""Exercise the ash supervisor's real dispatch, retry and lock code off-router."""
from pathlib import Path
import os
import subprocess
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
SOURCE = (ROOT / 'modules/routing-core/router/ghostroute-runtime-supervisor').read_text()

# Replace the external effects, leaving apply_routing and recovery dispatch intact.
STUBS = """
LOCKDIR=./lock
FIREWALL_START=firewall
STEALTH_ROUTE_INIT=route_init
log() { echo "$*"; }
sleep() { :; }
prepare_runtime() {
  if [ "$scenario" = hold ]; then echo held; read -r release; fi
}
register_crons() {
  if [ "$scenario" = cron ]; then cron_set fixture schedule command; fi
}
cru() { return 1; }
seed_samples() { echo seeded; }
ensure_channel_c_tls() { :; }
ensure_singbox() { [ "$scenario" != engine ]; }
ensure_dnscrypt() { :; }
service() { :; }
firewall() { [ "$scenario" != apply ]; }
route_init() { :; }
routing_rules_present() {
  echo "checked $attempt"
  case "$scenario:$attempt" in missing:*|retry:1) return 1 ;; esac
}
isolated_channels() {
  echo independent
  "$1" fixture false controller enabled
}
"""


class SupervisorTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.work = Path(temp.name)
        body = SOURCE[SOURCE.index('owner_token() {'):]
        # Skip startup hooks, environment files and the actual router resources.
        functions, dispatch = body.split('recovery_rc=0\ncase ', 1)
        script = functions + STUBS + '\nrecovery_rc=0\ncase ' + dispatch
        (self.work / 'fixture.sh').write_text(script)

    def command(self, scenario='', action='recover'):
        return dict(args=['/bin/sh', './fixture.sh', action], cwd=self.work, text=True,
                    env={'PATH': os.defpath, 'scenario': scenario}, stdout=subprocess.PIPE)

    def exercise(self, scenario, expected, attempts, action='recover'):
        result = subprocess.run(**self.command(scenario, action), timeout=5)
        self.assertEqual(result.returncode, expected, result.stdout)
        self.assertEqual(result.stdout.count('checked '), attempts)
        self.assertIn('independent', result.stdout)
        self.assertFalse((self.work/'lock').exists())
        return result.stdout

    def test_retries_and_independent_work(self):
        self.exercise('missing', 1, 3)
        self.exercise('apply', 1, 3)
        self.exercise('retry', 0, 2)
        self.exercise('engine', 1, 1)
        self.exercise('cron', 1, 1)
        self.assertIn('seeded', self.exercise('missing', 1, 6, 'boot'))

    def test_disabled_channel_and_enabled_failure(self):
        self.exercise('', 0, 1)
        (self.work/'enabled').touch()
        self.exercise('', 1, 1)

    def test_concurrent_recovery_and_interrupted_owner(self):
        for hard in (False, True):
            with subprocess.Popen(**self.command('hold'), stdin=subprocess.PIPE) as owner:
                try:
                    self.assertIn('started', owner.stdout.readline())
                    self.assertEqual(owner.stdout.readline().strip(), 'held')
                    other = subprocess.run(**self.command(), timeout=5)
                    self.assertNotEqual(other.returncode, 0)
                    self.assertIn('lock busy', other.stdout)
                    self.assertIsNone(owner.poll())
                    owner.kill() if hard else owner.terminate()
                    owner.wait(timeout=5)
                finally:
                    if owner.poll() is None:
                        owner.kill()
            self.assertEqual((self.work/'lock').exists(), hard)
            self.exercise('', 0, 1)


if __name__ == '__main__':
    unittest.main()
