#!/usr/bin/env python3
import copy
from pathlib import Path
import runpy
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


if __name__ == '__main__':
    unittest.main()
