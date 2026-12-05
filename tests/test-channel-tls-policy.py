#!/usr/bin/env python3
"""Strict inbound TLS changes only the selected shared-runtime listener."""
import copy
import runpy
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
render = runpy.run_path(str(ROOT / 'tests/test-sensitive-sites.py'))['render']
STRICT = {'min_version': '1.3', 'curve_preferences': ['X25519MLKEM768']}


class CPolicyTest(unittest.TestCase):
    def test_strict_home_reality_changes_a_ingress_only(self):
        baseline = render()
        expected = copy.deepcopy(baseline)
        [home] = [i for i in expected['inbounds'] if i['tag'] == 'reality-in']
        self.assertTrue(STRICT.keys().isdisjoint(home['tls']))
        home['tls'].update(STRICT)
        self.assertEqual(render(home_reality_tls_strict_hybrid=True), expected)

    def test_strict_tls_is_scoped_per_c_listener(self):
        baseline = render()
        flags = {'channel_c_home_tls_strict_hybrid': 'channel-c-naive-in',
                 'channel_c_shadowrocket_tls_strict_hybrid': 'channel-c-shadowrocket-http-in'}
        for enabled in ((), *[(x,) for x in flags], tuple(flags)):
            with self.subTest(enabled=enabled):
                expected = copy.deepcopy(baseline)
                for inbound in expected['inbounds']:
                    if inbound['tag'] in [flags[x] for x in enabled]:
                        self.assertTrue(STRICT.keys().isdisjoint(inbound['tls']))
                        inbound['tls'].update(STRICT)
                self.assertEqual(render(**dict.fromkeys(enabled, True)), expected)

    def test_strict_tls_changes_m_public_https_only(self):
        baseline = render()
        expected = copy.deepcopy(baseline)
        [public] = [i for i in expected['inbounds'] if i['tag'] == 'channel-m-maxtg-max-egress']
        self.assertTrue(STRICT.keys().isdisjoint(public['tls']))
        public['tls'].update(STRICT)
        self.assertEqual(render(channel_m_maxtg_tls_strict_hybrid=True), expected)
        disabled = render(channel_m_maxtg_enabled=False)
        self.assertEqual(render(channel_m_maxtg_enabled=False, channel_m_maxtg_tls_strict_hybrid=True), disabled)


if __name__ == '__main__':
    unittest.main()
