import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'lib'))
import channel_transport as transport

NOW = '2026-01-03T08:05:00Z'
PREV = '2026-01-03T08:00:00Z'
KEY = ('192.0.2.1', 51001, '198.51.100.1', 4567)
FLOW = ('ipv4 2 tcp 6 300 ESTABLISHED src=192.0.2.1 dst=198.51.100.1 sport=51001 dport=4567 '
        'packets=1 bytes=50 src=198.51.100.1 dst=192.0.2.1 sport=4567 dport=51001 packets=2 bytes=900 [ASSURED]')


class TransportTests(unittest.TestCase):
    def test_scoped_listener_roles_never_include_secondary_hops(self):
        config = {'inbounds': [
            {'tag': 'reality-in', 'listen_port': 7},
            {'tag': 'lan-redirect-in', 'listen_port': 8},
            {'tag': 'channel-b-home-in', 'port': 1},
            {'tag': 'channel-b-relay-socks', 'listen_port': 2},
            {'tag': 'channel-c-naive-in', 'listen_port': 3},
            {'tag': 'channel-c-shadowrocket-http-in', 'listen_port': 4},
            {'tag': 'channel-d-relay-socks', 'listen_port': 5},
            {'tag': 'channel-m-fixture-egress', 'type': 'http', 'listen_port': 6}]}
        self.assertEqual(transport.listener_ports('shared', config), {7: 'A', 3: 'C', 4: 'C', 6: 'M'})
        self.assertEqual(transport.listener_ports('B', config), {1: 'B'})
        config['inbounds'][-1]['listen_port'] = 3
        with self.assertRaises(ValueError):
            transport.listener_ports('shared', config)

    def test_established_bytes_need_owner_and_both_directions(self):
        self.assertEqual(transport.measured([FLOW], {}), {})
        for lane in transport.LANES:
            active = {KEY: (lane, '101')}
            self.assertEqual(transport.measured([FLOW], active)[KEY], (lane, '101', 50, 900))
            for lines in ([FLOW, FLOW], [FLOW.replace('bytes=900', '')]):
                with self.assertRaises(ValueError):
                    transport.measured(lines, active)
            self.assertFalse(transport.measured([FLOW.replace('ESTABLISHED', 'SYN_SENT')], active))

    def test_no_reset_reuse_missing_or_stale_increments(self):
        for lane in transport.LANES:
            prior = {'ts': PREV, 'samples': {lane: {'1': [1, 100], '2': [9, 80]}}}
            now = {lane: {'1': [8, 201], '2': [8, 800], '3': [50, 800]}}
            rows = {r['channel']: r for r in transport.observations(prior, NOW, now)}
            self.assertEqual((rows[lane]['bytes_up'], rows[lane]['bytes_down']), (7, 101))
            for stamp in (PREV, '2026-01-03T08:20:00Z'):
                self.assertFalse(any('bytes_up' in r for r in transport.observations(prior, stamp, now)))
            self.assertFalse(any('bytes_up' in r for r in transport.observations(prior, NOW, {})))
            idle = next(r for r in transport.observations(prior, NOW, {lane: {}}) if r['channel'] == lane)
            self.assertEqual(idle['status'], 'listening')
            self.assertNotIn('bytes_up', idle)

    def test_ram_journal_keeps_only_matching_sockets_and_survives_failure(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            with patch.object(transport, 'snapshot', side_effect=[{'M': {'a': [1, 2]}},
                                                                 {'M': {'a': [2, 4]}}, OSError()]):
                transport.poll(PREV, {}, root)
                rows = transport.poll(NOW, {'anyT': 'available'}, root)[-1]
                self.assertEqual(rows[2]['bytes_down'], 2)
                self.assertEqual(rows[-1]['status'], 'available')
                self.assertTrue(all('samples' not in row for row in rows))
                self.assertEqual(transport.poll('2026-01-03T08:10:00Z', {}, root)[-1][2]['status'], 'unavailable')
                self.assertFalse(json.loads((root / 'poll.json').read_text())['samples'])


if __name__ == '__main__':
    unittest.main()
