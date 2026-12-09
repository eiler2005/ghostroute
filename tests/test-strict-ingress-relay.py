#!/usr/bin/env python3
import copy
import json
import os
from pathlib import Path
import runpy
import tempfile
import unittest

root = Path(__file__).resolve().parents[1]
module = runpy.run_path(str(root / 'modules/routing-core/router/channel-strict-ingress.py'))


class StrictIngressTests(unittest.TestCase):
    def setUp(self):
        self.b = {'inbounds': [{'protocol': 'vless', 'listen': '0.0.0.0', 'port': 12001,
                  'streamSettings': {'network': 'xhttp', 'security': 'tls', 'tlsSettings': {
                      'minVersion': '1.3', 'curvePreferences': ['X25519MLKEM768'],
                      'certificates': [{'certificateFile': '/test/cert', 'keyFile': '/test/key'}]}}}],
                  'outbounds': [{'protocol': 'socks', 'settings': {'servers': [{'address': '127.0.0.1', 'port': 12003}]}}]}
        self.s = {'inbounds': [{'type': 'anytls', 'listen': '0.0.0.0', 'listen_port': 12002,
                  'tls': {'enabled': True, 'min_version': '1.3', 'curve_preferences': ['X25519MLKEM768'],
                          'certificate_path': '/test/cert', 'key_path': '/test/key'}}],
                  'outbounds': [{'type': 'direct', 'tag': 'direct-out'},
                                {'type': 'vless', 'tag': 'reality-out'}, {'type': 'vless', 'tag': 'sensitive-out'}]}
        self.source = {'inbounds': [{'tag': 'channel-b-relay-socks', 'listen': '127.0.0.1', 'listen_port': 12003}]}

    def test_project_keeps_shared_egress_owner_and_hybrid_ingress(self):
        base = copy.deepcopy(self.s)
        converted = module['relay_only'](self.s, 12003)
        self.assertEqual(converted['inbounds'], base['inbounds'])
        self.assertEqual(converted['outbounds'][0], base['outbounds'][0])
        self.assertEqual(len(module['validate'](self.b, converted, self.source)), 2)
        converted['inbounds'][0]['tls']['curve_preferences'].append('X25519')
        with self.assertRaises(ValueError):
            module['validate'](self.b, converted, self.source)

    def test_own_real_backend_cannot_bypass_shared_selector(self):
        with self.assertRaises(ValueError):
            module['validate'](self.b, self.s, self.source)
        module['relay_only'](self.s, 12004)
        with self.assertRaises(ValueError):
            module['validate'](self.b, self.s, self.source)

    def test_deploy_gate_proves_strict_owner_and_relay(self):
        source = (root / 'modules/ghostroute-health-monitor/bin/live-check').read_text()
        start = source.index('def strict_b_port(config):')
        end = source.index('\nif (port := strict_b_port(config))', start)
        with tempfile.TemporaryDirectory() as temp:
            def path(value):
                return Path(temp) / value.lstrip('/')

            namespace = {'Path': path, 'json': json, 'os': os}
            exec(source[start:end], namespace)
            check = namespace['strict_b_port']
            base = path('/opt/etc/ghostroute-strict-ingress')
            state = path('/tmp/ghostroute-strict-ingress/b.json')
            proc = path('/proc/567/cmdline')
            for directory in (base, state.parent, proc.parent):
                directory.mkdir(parents=True)
            (base / 'b.json').write_text(json.dumps(self.b))
            state.write_text('{"pid":567}')
            proc.write_bytes(b'\0'.join([b'/opt/bin/xray', b'run', b'-config', os.fsencode(base / 'b.json'), b'']))

            self.assertIsNone(check(self.source))
            (base / 'enabled').touch()
            self.assertEqual(check(self.source), 12001)
            self.source['inbounds'][0]['listen_port'] += 1
            self.assertIsNone(check(self.source))
            self.source['inbounds'][0]['listen_port'] -= 1
            self.b['inbounds'][0]['streamSettings']['tlsSettings']['curvePreferences'].append('X25519')
            (base / 'b.json').write_text(json.dumps(self.b))
            self.assertIsNone(check(self.source))
            self.b['inbounds'][0]['streamSettings']['tlsSettings']['curvePreferences'].pop()
            (base / 'b.json').write_text(json.dumps(self.b))
            proc.write_bytes(b'/opt/bin/xray\0run\0-config\0/unrelated.json\0')
            self.assertIsNone(check(self.source))


if __name__ == '__main__':
    unittest.main()
