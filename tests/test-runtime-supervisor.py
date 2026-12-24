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
ensure_dnscrypt() { case "$scenario" in offline*) return 1;; esac; }
pidof() { [ "$1" = dnsmasq ] && [ "$scenario" = offline-running ]; }
dnsmasq() {
  [ "$1" = --test ] || return 1
  echo tested >> checks
  [ "$scenario" != offline-invalid ]
}
service() {
  echo "$1" >> calls
  [ "$scenario" != offline-refused ]
}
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
        body = body.replace('/etc/dnsmasq.conf', './dnsmasq.conf')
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

    def test_network_offline_recovery(self):
        config = self.work / 'dnsmasq.conf'
        calls = self.work / 'calls'
        checks = self.work / 'checks'
        for scenario, contents, expected, tested in (
                ('offline', 'no-resolv\n', ['start_dnsmasq'], True),
                ('offline-running', 'no-resolv\n', [], False),
                ('offline-invalid', 'no-resolv\n', [], True),
                ('offline-refused', 'no-resolv\n', ['start_dnsmasq'], True),
                ('offline', '# no-resolv\n', [], False),
                ('offline', None, [], False),
                ('healthy', 'no-resolv\n', ['restart_dnsmasq'], False)):
            with self.subTest(scenario=scenario, config=contents):
                for path in (config, calls, checks):
                    path.unlink(missing_ok=True)
                if contents is not None:
                    config.write_text(contents)
                output = self.exercise(scenario, int(scenario != 'healthy'), 1)
                self.assertEqual(calls.read_text().splitlines() if calls.exists() else [], expected)
                self.assertEqual(checks.exists(), tested)
                self.assertEqual(config.read_text() if config.exists() else None, contents)
                if scenario == 'offline-refused':
                    self.assertIn('dnsmasq start failed', output)

    def test_offline_boot_then_recovery_preserves_local_service(self):
        (self.work / 'dnsmasq.conf').write_text('no-resolv\n')
        output = self.exercise('offline', 1, 2, 'boot')
        self.assertIn('seeded', output)
        self.assertIn('boot recovery finished rc=1', output)
        self.exercise('offline-running', 1, 1)
        self.assertEqual((self.work / 'calls').read_text().splitlines(), ['start_dnsmasq'])
        self.assertEqual((self.work / 'checks').read_text().splitlines(), ['tested'])
        self.exercise('healthy', 0, 1)
        self.assertEqual((self.work / 'calls').read_text().splitlines(),
                         ['start_dnsmasq', 'restart_dnsmasq'])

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
