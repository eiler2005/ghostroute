#!/usr/bin/env python3
"""Use only synthetic log files and private, redirected router paths."""
from pathlib import Path
import os
import subprocess
import tempfile
import unittest


ROUTER = Path(__file__).resolve().parents[1] / 'modules/traffic-observatory/router'
DNS = 'dns-query-snapshot'
ROUTE = 'sing-box-route-evidence-snapshot'
QUERY = 'May 11 09:00:00 dnsmasq[1]: query[A] {}.invalid from 192.0.2.1\n'
INBOUND = '+0000 2026-05-11 09:00:00 INFO [31 1ms] inbound/vless[reality-in]: [client] inbound connection to a.invalid:443\n'
OUTBOUND = '+0000 2026-05-11 09:00:00 INFO [31 2ms] outbound/direct[direct-out]: outbound connection to a.invalid:443\n'


class EvidenceRamTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.state = self.root / 'ram'
        self.dns = self.root / 'dns.log'
        self.route = self.root / 'main.log'
        self.alt = self.root / 'alt.log'
        self.memory = self.root / 'meminfo'
        self.memory.write_text('MemAvailable: 262144 kB\n')
        self.load = self.root / 'loadavg'
        self.load.write_text('0.01 0.02 0.03\n')
        self.dns.write_text(QUERY.format('old'))
        self.route.write_text(OUTBOUND)
        self.alt.write_text('')
        self.env = {
            'PATH': str(self.root) + ':/usr/bin:/bin',
            'GHOSTROUTE_DNSMASQ_LOG': str(self.dns), 'SINGBOX_LOG_PATH': str(self.route),
            'GHOSTROUTE_ANYT_LOG_PATH': str(self.alt),
            'GHOSTROUTE_SNELL_LOG_PATH': str(self.root / 'absent1'),
            'GHOSTROUTE_AMN_LOG_PATH': str(self.root / 'absent2'),
        }
        for tool in ('id', 'mktemp', 'od', 'stat', 'cksum'):
            stub = self.root / tool
            stub.write_text('#!/bin/sh\nexit 127\n')
            stub.chmod(0o700)
        for name in (DNS, ROUTE, 'traffic-evidence-lib'):
            source = (ROUTER / name).read_text()
            self.assertNotIn('/opt/var/log/router_configuration', source)
            source = source.replace('/tmp/ghostroute-traffic-evidence', str(self.state))
            source = source.replace('owner=0', f'owner={os.geteuid()}')
            source = source.replace('/proc/meminfo', str(self.memory)).replace('/proc/loadavg', str(self.load))
            (self.root / name).write_text(source)
        self.facts = self.state / 'dns-query-facts.tsv'
        self.routes = self.state / 'sing-box-route-evidence.tsv'

    def sample(self, name, fail=False):
        result = subprocess.run(['sh', self.root / name], env=self.env, cwd=self.root,
                                capture_output=True, timeout=10)
        self.assertEqual(result.returncode == 0, not fail, result.stderr)

    def append(self, path, data):
        with path.open('a') as f:
            f.write(data)

    def test_baseline_split_events_and_quiet_polls(self):
        self.sample(DNS)
        self.sample(ROUTE)
        self.assertFalse(self.facts.exists())
        self.assertFalse(self.routes.exists())
        self.assertEqual(self.state.stat().st_mode & 0o777, 0o700)
        self.append(self.dns, QUERY.format('new'))
        self.append(self.route, INBOUND + OUTBOUND[:-1])
        self.sample(DNS)
        self.sample(ROUTE)
        self.assertFalse(self.routes.exists())
        self.append(self.route, '\n')
        self.append(self.alt, OUTBOUND)
        self.sample(ROUTE)
        rows = [line.split('|') for line in self.routes.read_text().splitlines()]
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0][10], 'client')
        self.assertEqual(rows[1][10], '')
        self.assertNotIn('old.invalid', self.facts.read_text())
        self.assertIn('new.invalid', self.facts.read_text())
        for name, path in [(DNS, self.facts), (ROUTE, self.routes)]:
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            before = path.stat().st_mtime_ns
            self.sample(name)
            self.assertEqual(before, path.stat().st_mtime_ns)

    def test_resource_guards_and_recovery(self):
        self.sample(DNS)
        self.append(self.dns, QUERY.format('kept'))
        self.memory.write_text('MemAvailable: 1100 kB\n')
        self.sample(DNS)
        self.assertIn('memory_low', self.facts.with_suffix('.status').read_text())
        self.memory.write_text('MemFree: 131072 kB\n')
        self.load.write_text('9.00 1.0 0.0\n')
        self.sample(DNS)
        self.assertIn('load_high', self.facts.with_suffix('.status').read_text())
        self.assertFalse(self.facts.exists())
        self.load.write_text('0.01 0.0 0.0\n')
        self.sample(DNS)
        self.assertIn('kept.invalid', self.facts.read_text())

    def test_private_paths_and_regular_files(self):
        self.state.symlink_to(self.root, target_is_directory=True)
        self.sample(DNS, fail=True)
        self.state.unlink()
        self.state.mkdir()
        self.state.chmod(0o755)
        self.sample(ROUTE, fail=True)
        self.state.chmod(0o700)
        self.facts.symlink_to(self.dns)
        self.sample(DNS, fail=True)
        self.assertEqual(self.dns.read_text(), QUERY.format('old'))

    def test_boot_does_not_read_old_payload_or_complete_a_partial_line(self):
        self.dns.write_text('x' * 8_000_000 + '\n' + QUERY.format('old')[:-1])
        dd = self.root / 'dd'
        dd.write_text('#!/bin/sh\necho "$*" >> calls\nexec /bin/dd "$@"\n')
        dd.chmod(0o700)
        self.sample(DNS)
        self.append(self.dns, '\n' + QUERY.format('fresh'))
        self.sample(DNS)
        self.assertEqual(len(self.facts.read_text().splitlines()), 1)
        self.assertIn('fresh.invalid', self.facts.read_text())
        for call in (self.root / 'calls').read_text().splitlines():
            opts = dict(x.split('=', 1) for x in call.split())
            self.assertGreater(int(opts['skip']) * int(opts['bs']), 7_900_000)
            self.assertLess(int(opts['count']) * int(opts['bs']), 100_000)

    def test_dns_replay_is_scoped_to_complete_lines_from_one_log(self):
        answer = 'May 11 09:00:01 dnsmasq[1]: reply {}.invalid is 198.51.100.10\n'
        self.sample(DNS)
        self.append(self.dns, answer.format('old') + QUERY.format('rotated'))
        self.sample(DNS)
        self.dns.rename(self.root / 'old.log')
        self.dns.write_text(answer.format('rotated') + QUERY.format('truncated'))
        self.sample(DNS)
        # Truncate and regrow past the previous cursor on the same inode.
        self.dns.write_text('x' * 400 + '\n' + answer.format('truncated') + QUERY.format('new'))
        self.sample(DNS)
        self.append(self.dns, answer.format('new')[:-1])
        self.sample(DNS)
        self.assertNotIn('|answer|', self.facts.read_text())
        self.append(self.dns, '\n')
        self.sample(DNS)
        self.assertEqual(self.facts.read_text().count('|answer|'), 1)
        self.assertIn('|new.invalid|A|198.51.100.10|answer|', self.facts.read_text())
        self.assertNotIn('.invalid', self.facts.with_suffix('.cursor').read_text())

    def test_dns_backlog_replays_only_unambiguous_context(self):
        self.sample(DNS)
        query = QUERY.format('burst')
        answer = 'May 11 09:00:01 dnsmasq[1]: cached burst.invalid is 198.51.100.10\n'
        # The first requester falls outside the bounded context.
        self.append(self.dns, query.replace('192.0.2.1', '192.0.2.2') + query * 256 + answer)
        self.env['GHOSTROUTE_DNS_QUERY_MAX_LINES'] = '257'
        self.sample(DNS)
        self.sample(DNS)
        self.assertNotIn('|answer|', self.facts.read_text())
        self.env['GHOSTROUTE_DNS_QUERY_MAX_LINES'] = '1'
        self.append(self.dns, query.replace('09:00', '09:01') + answer.replace('09:00', '09:01'))
        self.sample(DNS)
        self.sample(DNS)
        self.assertEqual(self.facts.read_text().count('|answer|'), 1)
        self.assertEqual(self.facts.read_text().count('|query|'), 258)

    def test_retention_clips_whole_rows_by_bytes_and_count(self):
        self.sample(DNS)
        row = '2026-05-01T10:00:00Z|192.0.2.1|' + 'a' * 210 + '.invalid|A||query|log|ok|source_seconds\n'
        self.facts.write_text(row * 15000)
        self.append(self.dns, QUERY.format('latest'))
        self.sample(DNS)
        self.assertLessEqual(self.facts.stat().st_size, 4 * 1024 * 1024)
        self.assertTrue(self.facts.read_text().startswith(row))
        self.assertIn('latest.invalid', self.facts.read_text().splitlines()[-1])
        self.facts.write_text('row|1\n' * 20000)
        self.append(self.dns, QUERY.format('last'))
        self.sample(DNS)
        self.assertEqual(len(self.facts.read_text().splitlines()), 20000)
        self.assertIn('last.invalid', self.facts.read_text().splitlines()[-1])

    def test_publish_failure_does_not_replay_or_advance(self):
        self.sample(DNS)
        self.append(self.dns, QUERY.format('first'))
        self.sample(DNS)
        cursor = self.facts.with_suffix('.cursor')
        initial = cursor.read_bytes()
        self.append(self.dns, QUERY.format('second'))
        mv = self.root / 'mv'
        mv.write_text('#!/bin/sh\ncase "$*" in *pending/window*) exit 1 ;; esac\nexec /bin/mv "$@"\n')
        mv.chmod(0o700)
        self.sample(DNS, fail=True)
        self.assertEqual(initial, cursor.read_bytes())
        self.assertNotIn('second.invalid', self.facts.read_text())
        self.assertIn('publish_failed', self.facts.with_suffix('.status').read_text())
        mv.unlink()
        self.append(self.dns, QUERY.format('third'))
        self.sample(DNS)
        for key in ('first', 'second', 'third'):
            self.assertEqual(self.facts.read_text().count(key + '.invalid'), 1)

    def test_cursor_survives_backlog_rotation_and_same_size_truncation(self):
        self.env['GHOSTROUTE_SINGBOX_ROUTE_EVIDENCE_MAX_LINES'] = '1'
        self.env['GHOSTROUTE_SINGBOX_ROUTE_EVIDENCE_MAX_HISTORY'] = '2'
        self.sample(ROUTE)
        self.append(self.route, INBOUND + OUTBOUND)
        self.sample(ROUTE)
        self.assertIn('backlog_pending', self.routes.with_suffix('.status').read_text())
        self.sample(ROUTE)
        self.assertIn('client', self.routes.read_text())
        self.route.rename(self.root / 'rotated.log')
        self.route.write_text(OUTBOUND.replace('a.invalid', 'b.invalid'))
        self.sample(ROUTE)
        self.route.write_text(OUTBOUND.replace('a.invalid', 'c.invalid'))
        self.sample(ROUTE)
        rows = [line.split('|') for line in self.routes.read_text().splitlines()]
        self.assertEqual([r[5] for r in rows], ['b.invalid', 'c.invalid'])
        self.assertFalse(any(r[10] for r in rows))


if __name__ == '__main__':
    unittest.main()
