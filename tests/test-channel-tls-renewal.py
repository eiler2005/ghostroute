import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


SYNC = Path(__file__).resolve().parents[1] / 'modules/routing-core/router/channel-c-tls-sync.sh'


class RenewalTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.openssl = shutil.which('openssl')
        self.script = self.root / 'sync'
        self.script.write_text(SYNC.read_text().replace(
            '/tmp/ghostroute-channel-c-tls-sync.lock', str(self.root / 'lock')))
        for prefix, domain in (('old', 'fixture.test'), ('new', 'fixture.test'), ('wrong', 'wrong.test')):
            subprocess.run([self.openssl, 'req', '-new', '-x509', '-nodes', '-newkey', 'rsa:2048',
                            '-days', '2', '-subj', '/CN=' + domain,
                            '-keyout', self.root / (prefix + '.key'),
                            '-out', self.root / (prefix + '.cert')], check=True, capture_output=True)
        self.trust = self.root / 'trust'
        self.trust.write_bytes((self.root / 'new.cert').read_bytes() + (self.root / 'wrong.cert').read_bytes())
        self.live_cert = self.root / 'live.cert'
        self.live_key = self.root / 'live.key'
        shutil.copyfile(self.root / 'old.cert', self.live_cert)
        shutil.copyfile(self.root / 'old.key', self.live_key)
        self.restarts = self.root / 'restarts'
        self.fixture('init', 'echo restart >> "$RESTARTS"')
        self.fixture('logger', 'exit 0')
        self.fixture('sleep', 'exit 0')
        self.fixture('timeout', 'shift\nexec "$@"')
        self.fixture('tls', '''
if [ "$1" != s_client ]; then exec "$REAL_OPENSSL" "$@"; fi
case " $* " in
  *" -groups X25519MLKEM768 "*) echo 'Negotiated TLS1.3 group: X25519MLKEM768' ;;
  *" -groups X25519 "*)
    if [ "$ACCEPT_CLASSICAL" = 1 ]; then exit 0; fi
    if [ "$ACCEPT_CLASSICAL" = timeout ]; then exit 124; fi
    echo 'alert handshake failure' >&2
    exit 1 ;;
  *) exit 2 ;;
esac
''')

    def fixture(self, name, body):
        path = self.root / name
        path.write_text('#!/bin/sh\n' + body + '\n')
        path.chmod(0o700)

    def sync(self, certificate='new', key='new', classical='0'):
        env = dict(os.environ, PATH=f"{self.root}:{os.environ['PATH']}",
                   SSL_CERT_FILE=str(self.trust), REAL_OPENSSL=self.openssl,
                   RESTARTS=str(self.restarts), ACCEPT_CLASSICAL=classical,
                   GHOSTROUTE_TLS_OPENSSL=str(self.root / 'tls'),
                   GHOSTROUTE_RUNTIME_ENV=str(self.root / 'absent'),
                   GHOSTROUTE_CHANNEL_C_TLS_SYNC_LOG=str(self.root / 'log'),
                   GHOSTROUTE_SINGBOX_INIT=str(self.root / 'init'),
                   GHOSTROUTE_CHANNEL_C_HOME_ENABLED='1',
                   GHOSTROUTE_CHANNEL_C_HOME_PORT='32117',
                   GHOSTROUTE_CHANNEL_C_HOME_TLS_STRICT='1',
                   GHOSTROUTE_CHANNEL_C_TLS_SOURCE='asus_acme',
                   GHOSTROUTE_CHANNEL_C_ACME_DOMAIN='fixture.test',
                   GHOSTROUTE_CHANNEL_C_ACME_CERT_PATH=str(self.root / (certificate + '.cert')),
                   GHOSTROUTE_CHANNEL_C_ACME_KEY_PATH=str(self.root / (key + '.key')),
                   GHOSTROUTE_CHANNEL_C_TLS_CERT_PATH=str(self.live_cert),
                   GHOSTROUTE_CHANNEL_C_TLS_KEY_PATH=str(self.live_key))
        return subprocess.run(['sh', self.script, 'sync'], env=env, capture_output=True, timeout=15).returncode

    def assert_pair(self, prefix):
        self.assertEqual(self.live_cert.read_bytes(), (self.root / (prefix + '.cert')).read_bytes())
        self.assertEqual(self.live_key.read_bytes(), (self.root / (prefix + '.key')).read_bytes())

    def test_bad_candidates_do_not_restart(self):
        self.assertNotEqual(self.sync('wrong', 'wrong'), 0)
        self.assertNotEqual(self.sync('new', 'wrong'), 0)
        self.trust.write_bytes((self.root / 'wrong.cert').read_bytes())
        self.assertNotEqual(self.sync(), 0)
        self.assertFalse(self.restarts.exists())
        self.assert_pair('old')

    def test_successful_renewal_is_idempotent(self):
        self.assertEqual(self.sync(), 0)
        self.assertEqual(self.sync(), 0)
        self.assertEqual(self.restarts.read_text().splitlines(), ['restart'])
        self.assert_pair('new')

    def test_classical_acceptance_rolls_back(self):
        self.assertNotEqual(self.sync(classical='1'), 0)
        self.assertEqual(self.restarts.read_text().splitlines(), ['restart', 'restart'])
        self.assert_pair('old')

    def test_inconclusive_classical_probe_also_rolls_back(self):
        self.assertNotEqual(self.sync(classical='timeout'), 0)
        self.assertEqual(self.restarts.read_text().splitlines(), ['restart', 'restart'])
        self.assert_pair('old')


if __name__ == '__main__':
    unittest.main()
