#!/usr/bin/env python3
"""Regression: a valid SNI-only listener must not fail the maintenance gate."""
from pathlib import Path
import os
import subprocess
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[1] / 'modules/ghostroute-health-monitor/bin/live-check'


class SniProbeTest(unittest.TestCase):
    def probe(self, certificate_state, name='example.invalid', strict=None, report=False):
        source = SOURCE.read_text()
        function = source[source.index('tls_listener_state() {'):source.index('udp_drop_ok() {')]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'timeout').write_text('#!/bin/sh\n[ "$1" = 8 ] || exit 1\nshift\nexec "$@"\n')
            (root / 'sleep').write_text('#!/bin/sh\nexit 0\n')
            (root / 'openssl').write_text('''#!/bin/sh
case "$1" in
 s_client)
   for expected in "-verify_hostname $PROBE_NAME" "-verify_return_error" "-servername $PROBE_NAME"; do
     case " $* " in *" $expected "*) ;; *) exit 1 ;; esac
   done
   case " $* " in
     *" -tls1_3 -groups X25519MLKEM768 "*) [ "$STRICT" = 1 ] || exit 1 ;;
     *) [ "$STRICT" = 0 ] || exit 1 ;;
   esac
   echo probe >> "$ATTEMPTS"
   if [ "$(wc -l < "$ATTEMPTS")" -eq 1 ]; then
     case "$CERT_STATE" in
       transient|timeout-expiring|timeout-then-bad) echo partial; exit 124 ;;
     esac
   fi
   echo certificate
   case "$CERT_STATE" in
     timeout) exit 124 ;;
     verify-error|timeout-then-bad) exit 1 ;;
   esac ;;
 x509)
   read -r cert
   [ "$cert" = certificate ] && [ "$CERT_STATE" != invalid ] || exit 1
   case " $* " in
     *" -checkend 2592000 "*) case "$CERT_STATE" in expiring|timeout-expiring) exit 1 ;; esac ;;
   esac ;;
 *) exit 1 ;;
esac
''')
            for file in root.iterdir():
                file.chmod(0o700)
            log = root / 'calls'
            env = dict(os.environ, PATH=str(root)+':'+os.environ['PATH'], CERT_STATE=certificate_state,
                       GHOSTROUTE_TLS_OPENSSL=str(root / 'openssl'), PROBE_NAME=name,
                       STRICT=str(strict or 0), ATTEMPTS=str(log))
            command = 'tls_listener_state 20443 "$PROBE_NAME" "$STRICT"'
            if report:
                command = 'emit() { echo "$1 $2 $5"; }\nemit_tls_listener channel_c_tls C fixture 20443 "$PROBE_NAME" "$STRICT"'
            result = subprocess.check_output(['sh','-eu'], input=function+'\n'+command+'\n', text=True, env=env).strip()
            self.calls = len(log.read_text().splitlines()) if log.exists() else 0
            return result

    def test_only_one_timeout_retry_and_fresh_certificate_required(self):
        for state, status, calls in (('transient','OK',2), ('timeout','CRIT',2),
                                     ('timeout-expiring','WARN',2), ('timeout-then-bad','CRIT',2),
                                     ('verify-error','CRIT',1), ('invalid','CRIT',1)):
            with self.subTest(state=state):
                line = self.probe(state, strict=1, report=True)
                self.assertIn(f'channel_c_tls {status} ', line)
                self.assertEqual(self.calls, calls)
                self.assertEqual('first=timeout' in line, calls == 2)

    def test_c_requires_name_chain_and_transport(self):
        self.assertEqual(self.probe('valid', '', 0), 'invalid')
        self.assertEqual(self.calls, 0)
        self.assertEqual(self.probe('verify-error'), 'handshake-failed')
        self.assertEqual(self.probe('timeout'), 'timeout')
        self.assertEqual(self.probe('valid',strict=1), 'current')

    def test_enabled_listeners_use_their_own_strict_flags(self):
        source = SOURCE.read_text()
        for setting in ('GHOSTROUTE_CHANNEL_C_SHADOWROCKET_TLS_STRICT',
                        'GHOSTROUTE_CHANNEL_C_HOME_TLS_STRICT', 'GHOSTROUTE_CHANNEL_D_TLS_STRICT'):
            self.assertIn('env_value ' + setting, source)
        self.assertEqual(source.count('emit_tls_listener channel_c_tls '), 2)
        self.assertEqual(source.count('emit_tls_listener channel_d_tls '), 1)

    def test_strict_and_standard_d_check_the_configured_identity(self):
        for strict in (0, 1):
            with self.subTest(strict=strict):
                self.assertEqual(self.probe('valid', 'd.example.invalid', strict), 'current')

    def test_strict_d_never_accepts_partial_output(self):
        self.assertEqual(self.probe('timeout', 'd.example.invalid', 1), 'timeout')
        self.assertEqual(self.probe('verify-error', 'd.example.invalid', 1), 'handshake-failed')
        self.assertEqual(self.probe('valid', '', 1), 'invalid')

    def test_d_name_resolution_is_literal(self):
        source = SOURCE.read_text()
        function = source[source.index('channel_d_listener_name() {'):source.index('tls_listener_state() {')]
        for raw, expected in (('d.example.invalid', 'd.example.invalid'), ('', 'c.example.invalid'),
                              ('"${GHOSTROUTE_CHANNEL_C_ACME_DOMAIN}"', 'c.example.invalid'),
                              ('$GHOSTROUTE_CHANNEL_C_ACME_DOMAIN', 'c.example.invalid'),
                              ("'d.example.invalid'", 'd.example.invalid'), ('$(echo injected)', '')):
            with self.subTest(raw=raw):
                result = subprocess.check_output(['sh'], input=function+'\nchannel_d_listener_name "$RAW" c.example.invalid\n',
                                                 env=dict(os.environ, RAW=raw), text=True)
                self.assertEqual(result.strip(), expected)

    def test_valid_sni_only_listener(self):
        self.assertEqual(self.probe('valid'), 'current')

    def test_invalid_certificate_still_fails(self):
        self.assertEqual(self.probe('invalid'), 'invalid')

    def test_expiring_certificate_is_reported(self):
        self.assertEqual(self.probe('expiring'), 'expires-soon')


if __name__ == '__main__':
    unittest.main()
