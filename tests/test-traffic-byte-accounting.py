#!/usr/bin/env python3
"""Reconcile synthetic conntrack counters through the real sampler and both Ruby commands."""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import runpy
import subprocess
import unittest


TESTS = Path(__file__).resolve().parent
FIXTURES = runpy.run_path(str(TESTS / 'test-lan-flow-connection-deltas.py'))
FACTS = TESTS.parent / 'modules/traffic-observatory/bin/traffic-facts'
START = datetime(2026, 5, 11, 9, tzinfo=timezone.utc)
CLIENT = '192.0.2.10'
VPS, DIRECT, OTHER = ('198.51.100.20', '198.51.100.21', '198.51.100.22')
POLL, EVENT = 'conntrack_connection_delta', 'conntrack_event_delta'
BASE, LARGE = 2**34, 2**33


def stamp(step):
    return (START + timedelta(minutes=5 * step)).strftime('%Y-%m-%dT%H:%M:%S.000Z')


# Hand-counted contributions, independent of the sampler's subtraction and
# aggregation. The first three rows have equal totals but distinct identities.
# Each row is (interval, peer, source, bytes sent, bytes received, contributors).
EXPECTED = [
    (1, VPS, POLL, 10, 1200, 2), (1, VPS, EVENT, 10, 1200, 2),
    (1, DIRECT, POLL, 10, 1200, 1), (1, OTHER, POLL, 2, 10, 1),
    (2, VPS, POLL, 7, LARGE, 1),
    (3, VPS, POLL, 3, 30, 2), (3, DIRECT, POLL, 4, 6, 1), (3, OTHER, POLL, 3, 0, 1),
]


class ByteAccounting(unittest.TestCase):
    def setUp(self):
        f = self.fixture = FIXTURES['SamplerWindow']()
        f.setUp()
        self.addCleanup(f.doCleanups)
        loadavg = f.root / 'loadavg'
        loadavg.write_text('0.01 0.02 0.03\n')
        f.script.write_text(f.script.read_text().replace('/proc/loadavg', str(loadavg)))
        f.stub('date', 'case "$1" in +%s) echo "$EPOCH" ;; *) echo "$STAMP" ;; esac')
        f.stub('ipset', f'[ "$1" != save ] || {{ echo "create GR_A_FULL_VPS hash:ip family inet"; exit 0; }}\n[ "$2" = STEALTH_DOMAINS ] && [ "$3" = {VPS} ]')
        self.poll(0, [(10001, 100, BASE), (10002, 300, 500)], (900, 400), (500, 700))
        self.assertFalse(f.facts.exists())
        # Two short connections opened and closed between the snapshots.
        end = int(START.timestamp()) + 300
        (f.ram / 'lan-flow-facts.events').write_text(
            f'{f.baseline.stat().st_ino}|{end - 295}|{end - 15}|{START.date()}\n'
            f'{CLIENT}|{VPS}|443|tcp|10004|3|400\n'
            f'{CLIENT}|{VPS}|443|tcp|10005|7|800\n')
        self.poll(1, [(10002, 307, 700), (10001, 103, BASE + 1000)], (910, 1600), (502, 710))
        # One socket vanishes, a new one has no witnessed start, and the UDP
        # upload counter resets while its download counter still increases.
        self.poll(2, [(10001, 110, BASE + LARGE + 1000), (10003, 999, 2500)], (0, 1601), (502, 710))
        last = [(10003, 1001, 2510), (10001, 111, BASE + LARGE + 1020)]
        self.poll(3, last, (4, 1607), (505, 710))
        history = f.facts.read_bytes()
        self.poll(4, last, (4, 1607), (505, 710))
        self.assertEqual(f.facts.read_bytes(), history)
        # Only these two exits are verified. The third peer has intent alone.
        (f.ram / 'sing-box-route-evidence.tsv').write_text(
            f'{stamp(2)}|1|VPS|reality-out|{VPS}:443|{VPS}|443|fixture|ok|||{CLIENT}|Home Wi-Fi/LAN|tcp\n'
            f'{stamp(2)}|2|Direct|direct-out|{DIRECT}:443|{DIRECT}|443|fixture|ok|||{CLIENT}|Home Wi-Fi/LAN|udp\n')

    def poll(self, step, parallel, direct, other):
        f = self.fixture
        rows = [(VPS, port, up, down) for port, up, down in parallel]
        rows.extend([(DIRECT, 11001, *direct), (OTHER, 12001, *other)])
        fixture = f.root / 'conntrack.txt'
        with fixture.open('w') as stream:
            for peer, port, up, down in rows:
                proto = 'udp 17 90' if peer == DIRECT else 'tcp 6 90 ESTABLISHED'
                stream.write(f'ipv4 2 {proto} src={CLIENT} dst={peer} sport={port} dport=443 bytes={up} '
                             f'src={peer} dst={CLIENT} sport=443 dport={port} bytes={down}\n')
        env = dict(f.env, FIXTURE=str(fixture), EPOCH=str(int(START.timestamp()) + step * 300),
                   STAMP=stamp(step).replace('.000Z', '+0000'))
        subprocess.run(['sh', f.script], env=env, cwd=f.root, check=True, timeout=10)

    def read(self):
        f = self.fixture
        # Keep the Ruby wrappers off the live router and out of operator data.
        env = dict(PATH=os.environ['PATH'], HOME=str(f.root), GHOSTROUTE_TRAFFIC_STATE_DIR=str(f.ram),
                   GHOSTROUTE_TRAFFIC_WINDOW_NOW=stamp(4), GHOSTROUTE_TRAFFIC_WINDOW_TZ='UTC',
                   GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_LAN='0',
                   GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE='0',
                   GHOSTROUTE_TRAFFIC_EVIDENCE_REFRESH_REMOTE='0')
        return json.loads(subprocess.check_output([FACTS, '--json', 'today', '--with-evidence'],
                                                  env=env, cwd=f.root, timeout=30))

    def assert_volume(self, report, vps, direct, unknown):
        total = vps + direct + unknown
        self.assertEqual(report['coverage']['traffic_fact_bytes'], total)
        client, = report['clients']
        self.assertEqual(client['client_ip'], CLIENT)
        self.assertEqual((client['total_bytes'], client['via_vps_bytes'], client['direct_bytes'],
                          client['unknown_bytes']), (total, vps, direct, unknown))
        for row in report['traffic_facts']:
            self.assertEqual(row['bytes'], row['via_vps_bytes'] + row['direct_bytes'] + row['unknown_bytes'])

    def test_udp_never_inherits_a_nearby_tcp_or_unscoped_exit(self):
        f = self.fixture
        log = f.ram / 'sing-box-route-evidence.tsv'
        for protocol, port in [('', '443'), ('tcp', '443'), ('udp', '')]:
            log.write_text(f'{stamp(2)}|1|Direct|direct-out|{DIRECT}:443|{DIRECT}|{port}|fixture|ok|||{CLIENT}|Home Wi-Fi/LAN|{protocol}\n')
            rows = [r for r in self.read()['traffic_facts'] if r['destination_ip'] == DIRECT and r['measurement_kind'] == 'flow_sample']
            self.assertEqual(len(rows), 2)
            self.assertTrue(all(r['unknown_bytes'] == r['bytes'] for r in rows))
        log.write_text(f'{stamp(2)}|2|VPS|reality-out|{DIRECT}:443|{DIRECT}|443|fixture|ok|||{CLIENT}|Home Wi-Fi/LAN|udp\n')
        data = f.facts.read_text().splitlines()
        for i, line in enumerate(data):
            fields = line.split('|')
            if fields[2] == DIRECT:
                fields[5] = 'Unknown'
                fields[14:17] = ['none', 'managed_udp_drop', 'STEALTH_DOMAINS']
                data[i] = '|'.join(fields)
        f.facts.write_text('\n'.join(data) + '\n')
        rows = [r for r in self.read()['traffic_facts'] if r['destination_ip'] == DIRECT and r['measurement_kind'] == 'flow_sample']
        self.assertEqual(len(rows), 2)
        self.assertTrue(all(r['route_verification'] == 'unknown' and r['unknown_bytes'] == r['bytes'] for r in rows))

    def test_exact_direction_route_and_identity_across_replays(self):
        report = self.read()
        self.assertEqual(report['schema_version'], 3)
        evidence = report['traffic_evidence']
        self.assertEqual(evidence['schema_version'], 1)
        raw = evidence['flow_samples']
        self.assertCountEqual(
            [(r['ts'], r['remote_ip'], r['source'], r['out_bytes'], r['in_bytes'], r['total_bytes'], r['connections'])
             for r in raw],
            [(stamp(step), peer, src, up, down, up + down, n) for step, peer, src, up, down, n in EXPECTED])
        samples = {r['sample_id']: r for r in raw}
        self.assertEqual(len(samples), len(EXPECTED))
        rows = [r for r in report['traffic_facts'] if r['measurement_kind'] == 'flow_sample']
        self.assertCountEqual([r['sample_id'] for r in rows], list(samples))
        for row in rows:
            sample = samples[row['sample_id']]
            amount = sample['total_bytes']
            self.assertEqual((row['bytes_up'], row['bytes_down'], row['bytes'], row['connection_count']),
                             (sample['out_bytes'], sample['in_bytes'], amount, sample['connections']))
            self.assertEqual((row['event_ts_utc'], row['destination_ip']), (sample['ts'], sample['remote_ip']))
            split = {VPS: ('VPS', amount, 0, 0), DIRECT: ('Direct', 0, amount, 0), OTHER: ('Unknown', 0, 0, amount)}
            self.assertEqual((row['route'], row['via_vps_bytes'], row['direct_bytes'], row['unknown_bytes']),
                             split[row['destination_ip']])
        self.assert_volume(report, 2 * 1210 + LARGE + 7 + 33, 1210 + 10, 12 + 3)
        ids = [(r['sample_id'], r['fact_id']) for r in report['traffic_facts']]
        self.assertEqual(len({fact for _, fact in ids}), len(ids))
        # Replay an existing row at a different file offset.
        with self.fixture.facts.open('ab') as stream:
            stream.write(self.fixture.facts.read_bytes().splitlines(keepends=True)[0])
        replay = self.read()
        self.assertCountEqual([(r['sample_id'], r['fact_id']) for r in replay['traffic_facts']], ids)
        self.assertEqual(report['coverage']['traffic_fact_bytes'], replay['coverage']['traffic_fact_bytes'])

    def test_selected_policy_warns_once_and_leaves_device_interval_totals_independent(self):
        f = self.fixture
        (f.ram / 'lan-device-counters.tsv').write_text(
            f'{stamp(0)}|{CLIENT}|fixture|100|500|50|300|10|20\n'
            f'{stamp(1)}|{CLIENT}|fixture|100|500|51|301|10|20\n')
        before = self.read()
        data = f.facts.read_text().splitlines()
        for i, line in enumerate(data):
            fields = line.split('|')
            fields[5] = 'VPS'
            fields[14:17] = ['ipset', 'selected_full_vps', 'GR_A_FULL_VPS']
            data[i] = '|'.join(fields)
        f.facts.write_text('\n'.join(data) + '\n')
        report = self.read()
        self.assertEqual(report['coverage']['traffic_fact_bytes'], before['coverage']['traffic_fact_bytes'])
        for source, expected in ((before, 0), (report, 1)):
            warnings = [w for w in source['collector_metrics']['warnings']
                        if w.get('code') == 'selected_client_counter_scope']
            self.assertEqual(len(warnings), expected)
            self.assertNotIn(CLIENT, json.dumps(warnings))

    def test_device_counters_own_only_covered_intervals(self):
        (self.fixture.ram / 'lan-device-counters.tsv').write_text(
            f'{stamp(0)}|{CLIENT}|fixture|100|500|50|300|10|20\n'
            f'{stamp(1)}|{CLIENT}|fixture|150|3500|60|1700|13|31\n'
            f'{stamp(2)}|{CLIENT}|fixture|155|{3500 + LARGE}|4|1737|13|38\n')
        report = self.read()
        counters = report['traffic_evidence']['lan_device_route_deltas']
        self.assertEqual([(r['vpn_bytes'], r['direct_bytes'], r['other_bytes']) for r in counters],
                         [(3050, 1410, 14), (LARGE + 5, 37, 7)])
        self.assertIn('wan_up_counter', [w.get('component') for w in report['traffic_evidence']['warnings']
                                         if w['code'] == 'counter_reset_gap'])
        flows = [r for r in report['traffic_facts'] if r['measurement_kind'] == 'flow_sample']
        self.assertCountEqual([(r['event_ts_utc'], r['measurement_role']) for r in flows],
                              [(stamp(i), 'detail' if i <= 2 else 'volume') for i, *_ in EXPECTED])
        self.assert_volume(report, 3050 + LARGE + 5 + 33, 1410 + 37 + 10, 14 + 7 + 3)


if __name__ == '__main__':
    unittest.main()
