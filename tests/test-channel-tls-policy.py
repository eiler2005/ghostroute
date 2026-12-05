#!/usr/bin/env python3
"""Strict inbound TLS policy changes only the selected C or anyT listener."""
import copy
import runpy
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
render = runpy.run_path(str(ROOT / 'tests/test-sensitive-sites.py'))['render']
STRICT = {'min_version': '1.3', 'curve_preferences': ['X25519MLKEM768']}


class CPolicyTest(unittest.TestCase):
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


if __name__ == '__main__':
    unittest.main()
