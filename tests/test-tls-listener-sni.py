#!/usr/bin/env python3
"""Regression: a valid SNI-only listener must not fail the maintenance gate."""
from pathlib import Path
import os
import subprocess
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[1] / 'modules/ghostroute-health-monitor/bin/live-check'


class SniProbeTest(unittest.TestCase):
    def probe(self, certificate_state, name='example.invalid', strict=None):
        source = SOURCE.read_text()
        function = source[source.index('tls_listener_state() {'):source.index('udp_drop_ok() {')]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'timeout').write_text('#!/bin/sh\nshift\nexec "$@"\n')
            (root / 'openssl').write_text('''#!/bin/sh
case "$1" in
 s_client)
   if [ -n "$EXPECT_D" ]; then
     for expected in "-verify_hostname d.example.invalid" "-verify_return_error" "-servername d.example.invalid"; do
       case " $* " in *" $expected "*) ;; *) exit 1 ;; esac
     done
     case " $* " in
       *" -tls1_3 -groups X25519MLKEM768 "*) [ "$EXPECT_D" = 1 ] || exit 1 ;;
       *) [ "$EXPECT_D" = 0 ] || exit 1 ;;
     esac
     echo certificate
     case "$CERT_STATE" in timeout) exit 124 ;; verify-error) exit 1 ;; esac
     exit 0
   fi
   case " $* " in
     *" -servername example.invalid "*) echo certificate ;;
     *) exit 1 ;;
   esac ;;
 x509)
   [ "$CERT_STATE" != invalid ] || exit 1
   case " $* " in
     *" -checkend 2592000 "*) [ "$CERT_STATE" != expiring ] ;;
     *) exit 0 ;;
   esac ;;
esac
''')
            for file in root.iterdir():
                file.chmod(0o700)
            env = dict(os.environ, PATH=str(root)+':'+os.environ['PATH'], CERT_STATE=certificate_state)
            env['EXPECT_D'] = '' if strict is None else str(strict)
            env['GHOSTROUTE_TLS_OPENSSL'] = str(root / 'openssl')
            command = 'tls_listener_state 20443 "$PROBE_NAME" "$EXPECT_D"'
            env['PROBE_NAME'] = name
            return subprocess.check_output(['sh'], input=function+'\n'+command+'\n', text=True, env=env).strip()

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
