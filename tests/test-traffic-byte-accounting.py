#!/usr/bin/env python3
"""Reconcile synthetic conntrack counters through the real sampler and both Ruby commands."""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import runpy
import shutil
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
        (f.root / 'boot').write_text('0' * 36 + '\n')
        f.stub('date', 'case "$1" in +%s) echo "$EPOCH" ;; *) echo "$STAMP|$EPOCH" ;; esac')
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

    def poll(self, step, parallel, direct, other, *, elapsed=None, fail_move=''):
        f = self.fixture
        rows = [(VPS, port, up, down) for port, up, down in parallel]
        rows.extend([(DIRECT, 11001, *direct), (OTHER, 12001, *other)])
        fixture = f.root / 'conntrack.txt'
        with fixture.open('w') as stream:
            for peer, port, up, down in rows:
                proto = 'udp 17 90' if peer == DIRECT else 'tcp 6 90 ESTABLISHED'
                stream.write(f'ipv4 2 {proto} src={CLIENT} dst={peer} sport={port} dport=443 bytes={up} '
                             f'src={peer} dst={CLIENT} sport=443 dport={port} bytes={down}\n')
        age = step * 300 if elapsed is None else elapsed
        (f.root / 'uptime').write_text(f'{age}.25 0.00\n')
        env = dict(f.env, FIXTURE=str(fixture), FAIL_MOVE=fail_move, EPOCH=str(int(START.timestamp()) + step * 300),
                   STAMP=stamp(step).replace('.000Z', '+0000'))
        subprocess.run(['sh', f.script], env=env, cwd=f.root, check=True, timeout=10)

    def read(self, cutoff=None, *, now=None, combined=True):
        f = self.fixture
        # Keep the Ruby wrappers off the live router and out of operator data.
        env = dict(PATH=os.environ['PATH'], HOME=str(f.root), GHOSTROUTE_TRAFFIC_STATE_DIR=str(f.ram),
                   GHOSTROUTE_TRAFFIC_WINDOW_NOW=now or stamp(9), GHOSTROUTE_TRAFFIC_WINDOW_TZ='Europe/Moscow' if now else 'UTC',
                   GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_LAN='0',
                   GHOSTROUTE_TRAFFIC_EVIDENCE_APPEND_CURRENT_MOBILE='0',
                   GHOSTROUTE_TRAFFIC_EVIDENCE_REFRESH_REMOTE='0')
        if cutoff:
            origin = f.root / 'origin'
            origin.mkdir(exist_ok=True, mode=0o700)
            (origin / 'cutoff.txt').write_text(cutoff + '\n')
            (origin / 'interface-counters.tsv').write_text(cutoff + '|wan0|0|0\n')
            for name in ('mobile-reality-counters.tsv', 'lan-device-counters.tsv'):
                (origin / name).write_text('')
            env['GHOSTROUTE_TRAFFIC_ORIGIN_DIR'] = str(origin)
        return json.loads(subprocess.check_output([FACTS, '--json', 'today'] + (['--with-evidence'] if combined else []),
                                                  env=env, cwd=f.root, timeout=30))

    def test_midnight_handoff_is_private_and_requires_the_matching_poll(self):
        f = self.fixture
        end = '2026-05-31T20:56:00'
        first = '2026-05-31T21:01:00'
        day = '2026-05-31T21:00:00.000Z'
        now = '2026-06-01T00:20:00+03:00'
        template = f.facts.read_text().splitlines()[4].split('|')
        def line(clock, start):
            return '|'.join([clock + '+0000', *template[1:20], f'i1:{start}:1']) + '\n'
        start = int(START.fromisoformat(end + '+00:00').timestamp()) - 300
        f.facts.write_text(line(end, start) + line(first, start + 300))
        status = f.ram / 'lan-flow-facts.status'
        status.write_text(f'{first}+0000|ok|reason=sampled|rows=1|facts=1|duration_ms=1|acct=1|input_capped=0|'
                          f'dropped_groups=0|dropped_bytes=0|source=conntrack|complete_polls={end}+0000/1\n')
        plain = self.read(now=now, combined=False)
        self.assertNotIn('previous_day', plain)
        result = self.read(now=now, combined=True)
        self.assertEqual(result['window']['start_ts_utc'], day)
        self.assertNotIn('previous_day', result['traffic_evidence'])
        for key in ('clients', 'coverage', 'traffic_facts', 'dns_links'):
            self.assertEqual(result[key], plain[key])
        self.assertEqual([row['ts'] for row in result['traffic_evidence']['flow_samples']], [first + '.000Z'])
        previous = result['previous_day']
        self.assertEqual(self.read(now='2026-05-31T21:20:00Z', combined=True)['previous_day'], previous)
        self.assertEqual(previous['flow_poll_counts'], [{'ts': end + '.000Z', 'facts': 1}])
        self.assertEqual([row['event_ts_utc'] for row in previous['traffic_facts']], [end + '.000Z'])
        self.assertNotIn('previous_day', self.read(now='2026-05-31T22:00:00Z', combined=True))
        self.assertNotIn('previous_day', self.read('2026-05-31T20:52:00Z', now=now, combined=True))
        status.write_text(status.read_text().replace('/1\n', '/2\n'))
        self.assertNotIn('previous_day', self.read(now=now, combined=True))

    def test_origin_first_complete_batch_replay_and_eviction(self):
        # A quiet poll at step 4, then no poll at step 5. The next interval
        # starts at step 4, independently of connection birth or cadence.
        self.poll(6, [(10001, 120, BASE + LARGE + 1031)], (4, 1607), (505, 710))
        old = '2026-05-04T00:00:00Z'
        expected = EXPECTED + [(6, VPS, POLL, 9, 11, 1)]

        def verify(cutoff, steps):
            report = self.read(cutoff)
            self.assertEqual(report['schema_version'], 3)
            raw = report['traffic_evidence']['flow_samples']
            rows = [r for r in report['traffic_facts'] if r['measurement_kind'] == 'flow_sample']
            wanted = [(stamp(i), peer, up, down) for i, peer, _, up, down, _ in expected if i in steps]
            self.assertCountEqual([(r['ts'], r['remote_ip'], r['out_bytes'], r['in_bytes']) for r in raw], wanted)
            self.assertCountEqual([(r['event_ts'], r['destination_ip'], r['bytes_up'], r['bytes_down']) for r in rows], wanted)
            starts = {stamp(i): stamp(4 if i == 6 else i-1) for i in steps}
            for row in raw:
                self.assertEqual(row['interval_start_utc'], starts[row['ts']])
            ids = {(r['sample_id'], r['fact_id']) for r in rows}
            self.assertEqual(len(ids), len(wanted))
            return ids

        steps = (1, 2, 3, 6)
        control = verify(None, steps)
        for cutoff in (old, old, '2026-05-11T09:00:00Z'):
            self.assertEqual(verify(cutoff, steps), control)
        keep = verify('2026-05-11T09:01:00Z', steps[1:])
        self.assertLess(keep, control)
        verify('2026-05-11T09:21:00Z', ())
        path = self.fixture.facts
        lines = path.read_text().splitlines(keepends=True)
        for removed in (1, 4):
            path.write_text(''.join(lines[removed:]))
            self.assertEqual(verify(old, steps[1:]), keep)

    def test_clock_generation_and_interrupted_publication(self):
        f = self.fixture
        def advance(step, **args):
            self.poll(step, [(10001, 111 + step, BASE + LARGE + 1020)], (4, 1607), (505, 710), **args)

        with self.assertRaises(subprocess.CalledProcessError):
            advance(5, fail_move='clock')
        advance(6)
        (f.root / 'boot').write_text('1' * 36 + '\n')
        advance(7)
        advance(8, elapsed=2200)
        (f.ram / 'lan-flow-facts.clock').unlink()
        advance(9)
        data = self.read('2026-05-11T09:20:00Z')['traffic_evidence']
        self.assertIn('lan_flow_unverified_interval', [w['code'] for w in data['warnings']])
        rows = data['flow_samples']
        self.assertEqual([(r['interval_start_utc'], r['ts'], r['out_bytes']) for r in rows],
                         [(stamp(4), stamp(5), 5), (stamp(5), stamp(6), 1)])
        self.assertFalse(any(r['ts'] in (stamp(7), stamp(8))
                             for r in self.read()['traffic_evidence']['flow_samples']))

    def test_interval_receipt_is_separate_from_birth_and_stream_identity(self):
        f = self.fixture
        fields = f.facts.read_text().splitlines()[4].split('|')
        receipt = fields.pop()
        born = str(int(START.timestamp()) + 20)
        key = 'abcd' * 4
        old = '2026-05-04T00:00:00Z'
        for extra in ([], [born], [born, 'service.invalid', 'flow_host', born, key]):
            row = '|'.join(fields + extra)
            f.facts.write_text(row + '\n')
            legacy, = [r for r in self.read()['traffic_facts'] if r['measurement_kind'] == 'flow_sample']
            f.facts.write_text(row + '|' + receipt + '\n')
            result = self.read(old)
            sample, = result['traffic_evidence']['flow_samples']
            self.assertEqual(sample['interval_start_utc'], stamp(1))
            self.assertEqual(sample.get('stream_key'), key if len(extra) == 5 else None)
            self.assertEqual(sample.get('connection_start_utc'), '2026-05-11T09:00:20.000Z' if extra else None)
            current, = [r for r in result['traffic_facts'] if r['measurement_kind'] == 'flow_sample']
            self.assertEqual(current['fact_id'], legacy['fact_id'])
        # A connection start can never certify a missing or invalid sampling interval.
        for invalid in ('i1:-:1', 'i1:bad:1', f'i1:{int(START.timestamp()) + 600}:1'):
            f.facts.write_text(row + '|' + invalid + '\n')
            self.assertEqual(self.read(old)['traffic_evidence']['flow_samples'], [])
        # A damaged receipt on the extended format must not turn a streamed
        # row into an unverified legacy row, even without an origin cutoff.
        for invalid in ('', 'i1', 'i2:bad:1'):
            f.facts.write_text(row + '|' + invalid + '\n')
            self.assertEqual(self.read()['traffic_evidence']['flow_samples'], [])

    def test_replaced_baseline_and_cold_boot_require_a_fresh_pair(self):
        f = self.fixture
        next_file = f.root / 'replacement'
        next_file.write_bytes(f.baseline.read_bytes())
        next_file.replace(f.baseline)
        history = f.facts.read_bytes()
        self.poll(5, [(10001, 130, BASE + LARGE + 1050)], (4, 1607), (505, 710))
        self.assertEqual(f.facts.read_bytes(), history)
        shutil.rmtree(f.ram)
        self.poll(6, [(10001, 200, BASE + LARGE + 2000)], (4, 1607), (505, 710))
        self.assertFalse(f.facts.exists())
        self.poll(7, [(10001, 205, BASE + LARGE + 2007)], (4, 1607), (505, 710))
        row, = self.read('2026-05-04T00:00:00Z')['traffic_evidence']['flow_samples']
        self.assertEqual((row['interval_start_utc'], row['ts'], row['out_bytes'], row['in_bytes']),
                         (stamp(6), stamp(7), 5, 7))

    def test_row_and_byte_retention_cut_between_batches(self):
        f = self.fixture
        history = f.facts.read_bytes()
        original = f.script.read_text()
        for limit, value in [('MAX_HISTORY=50000', 8), ('MAX_BYTES=12582912', len(history))]:
            # One more row forces out all four rows of the oldest poll.
            f.script.write_text(original.replace(limit, limit.split('=')[0] + '=' + str(value)))
            f.facts.write_bytes(history)
            step = 5 if limit.startswith('MAX_HISTORY') else 6
            self.poll(step, [(10001, 111 + step, BASE + LARGE + 1020)], (4, 1607), (505, 710))
            self.assertEqual(f.facts.read_bytes().splitlines()[:-1], history.splitlines()[4:])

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
