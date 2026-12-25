import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from datetime import datetime, timezone

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'lib'))
import isolated_channel_store as store


class StoreTests(unittest.TestCase):
    def poll(self, minute):
        return [
            {'channel': channel, 'instance_id': 'a', 'ts': '2026-01-01T00:%02d:00Z' % minute,
             'stats': {'user>>>%s>>>traffic>>>uplink' % user: 100 + minute}}
            for channel, user in [('anyT', 'lab-client'), ('Snell', 'snell-lab-1'), ('Amn', 'Amn-01')]
        ]

    def database(self):
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        store.initialize(db)
        return db

    def test_one_commit_per_poll_with_identical_evidence(self):
        single, batch = self.database(), self.database()
        for minute in (0, 5):
            samples = self.poll(minute)
            old_sql, new_sql = [], []
            single.set_trace_callback(old_sql.append)
            batch.set_trace_callback(new_sql.append)
            for sample in samples:
                store.ingest(single, sample)
            self.assertEqual(store.ingest_poll(batch, samples), [])
            self.assertEqual((old_sql.count('COMMIT'), new_sql.count('COMMIT')), (3, 1))
            for table in ('state', 'intervals', 'status', 'gaps'):
                query = 'select * from ' + table + ' order by 1, 2'
                self.assertEqual(single.execute(query).fetchall(), batch.execute(query).fetchall())
        self.assertEqual(batch.execute('select count(*) from intervals').fetchone(), (3,))

    def test_idle_poll_preserves_state_rows_and_advances_durable_start(self):
        with tempfile.TemporaryDirectory() as parent:
            path = Path(parent) / 'channels.sqlite'
            def rows(db):
                return dict(db.execute('select channel, rowid from state'))

            with closing(store.open_store(path)) as db:
                store.ingest_poll(db, self.poll(0))
                initial = rows(db)
                idle = self.poll(0)
                for sample in idle:
                    sample['ts'] = '2026-01-01T00:05:00Z'
                self.assertEqual(store.ingest_poll(db, idle), [])
                self.assertEqual(rows(db), initial)
                self.assertEqual(db.execute('select count(*) from intervals').fetchone(), (0,))

            # A cold reader must use the last quiet poll as the left edge.
            with closing(store.open_store(path)) as db:
                self.assertEqual(store.ingest_poll(db, self.poll(10)), [])
                self.assertEqual(rows(db), initial)
                events = [json.loads(payload) for payload, in db.execute('select payload from intervals')]
                self.assertEqual(len(events), 3)
                self.assertEqual({row['start'] for row in events}, {'2026-01-01T00:05:00Z'})
                self.assertEqual(sum(row['bytes_up'] for row in events), 30)
                self.assertEqual(db.execute('pragma integrity_check').fetchone(), ('ok',))

    def test_mixed_poll_commits_gaps_and_valid_counters_once(self):
        db = self.database()
        samples = self.poll(5)
        samples[1]['stats'] = {next(iter(samples[1]['stats'])): -1}
        now = samples[0]['ts']
        gaps = [('Amn', now, 'inactive'), ('D', now, 'inactive')]
        trace = []
        db.set_trace_callback(trace.append)
        self.assertEqual(store.ingest_poll(db, samples[:2], gaps=gaps, failure_ts=now), ['Snell'])
        self.assertEqual(trace.count('COMMIT'), 1)
        self.assertEqual(db.execute('select channel, available from status order by channel').fetchall(),
                         [('Amn', 0), ('D', 0), ('Snell', 0), ('anyT', 1)])
        self.assertEqual(db.execute('select count(*) from gaps').fetchone(), (4,))
        trace.clear()
        store.ingest_poll(db, [], gaps=gaps)
        self.assertNotIn('COMMIT', trace)

    def test_invalid_sample_isolated_and_storage_error_rolls_back_whole_poll(self):
        db = self.database()
        store.ingest_poll(db, self.poll(0))
        bad = self.poll(5)
        bad[1]['stats'] = {next(iter(bad[1]['stats'])): -1}
        self.assertEqual(store.ingest_poll(db, bad), ['Snell'])
        self.assertEqual(db.execute('select count(*) from intervals').fetchone(), (2,))
        db.execute("""create trigger storage_fault before insert on state when new.channel='Amn'
                       begin select raise(abort, 'write failed'); end""")
        with self.assertRaises(sqlite3.IntegrityError):
            store.ingest_poll(db, self.poll(10), gaps=[('D', '2026-01-01T00:10:00Z', 'inactive')])
        self.assertIsNone(db.execute("select available from status where channel='D'").fetchone())
        self.assertEqual(db.execute('select count(*) from intervals').fetchone(), (2,))
        self.assertFalse(db.in_transaction)
        db.execute('drop trigger storage_fault')
        self.assertEqual(store.ingest_poll(db, self.poll(10)), [])
        totals = {}
        for payload, in db.execute('select payload from intervals'):
            row = json.loads(payload)
            totals[row['channel']] = totals.get(row['channel'], 0) + row['bytes_up']
        self.assertEqual(totals, {'anyT': 10, 'Snell': 10, 'Amn': 10})

    def test_status_changes_only_on_transition(self):
        db = self.database()
        with db:
            store.mark_available(db, 'D')
        before = db.total_changes
        with db:
            store.mark_available(db, 'D')
        self.assertEqual(db.total_changes, before)
        store.record_gap(db, 'D', '2026-01-01T00:00:00Z', 'sampling_failed')
        with db:
            store.mark_available(db, 'D')
        self.assertEqual(db.execute('select available from status').fetchone(), (1,))

    def test_atomic_baseline_intervals_and_restart_gap(self):
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        store.initialize(db)
        before = {'channel': 'anyT', 'instance_id': 'a', 'ts': '2026-01-01T00:00:00Z', 'stats': {}}
        key = 'user>>>lab-client>>>traffic>>>uplink'
        after = dict(before, ts='2026-01-01T00:01:00Z', stats={key: 100})
        self.assertEqual(store.ingest(db, before), (0, ['initial_baseline']))
        self.assertEqual(store.ingest(db, after), (1, []))
        self.assertEqual(store.ingest(db, dict(after, instance_id='b', ts='2026-01-01T00:02:00Z')), (0, ['process_changed']))
        self.assertEqual(db.execute('select count(*) from intervals').fetchone()[0], 1)
        self.assertEqual(db.execute('select count(*) from gaps').fetchone()[0], 2)
        with self.assertRaises(ValueError):
            store.ingest(db, dict(after, ts='2026-01-01T00:03:00Z', stats={key: -1}))
        self.assertEqual(db.execute('select count(*) from intervals').fetchone()[0], 1)

    def test_recover_archives_originals_and_imports_only_retained_evidence(self):
        cutoff = datetime(2026, 12, 1, tzinfo=timezone.utc)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'isolated-channel.sqlite'
            evidence = path.with_name('isolated-channel-deltas.jsonl')
            corrupt = b'not SQLite' * 100
            path.write_bytes(corrupt)
            interval = {
                'sample_id': 'a' * 64, 'channel': 'anyT', 'client_key': 'anyT-01',
                'start': '2026-12-01T00:00:00Z', 'ts': '2026-12-01T00:05:00Z',
                'bytes_up': 35, 'bytes_down': 80,
            }
            gap = {'kind': 'gap', 'channel': 'Snell', 'ts': interval['start'],
                   'reason': 'process_changed'}
            expired = dict(gap, ts='2026-11-30T23:59:59Z')
            observation = {'kind': 'observation', 'channel': 'anyT', 'status': 'available',
                           'ts': interval['ts']}
            evidence.write_text('\n'.join(map(json.dumps, (interval, interval, observation, gap, expired))) + '\n')
            before = evidence.read_bytes()

            backup = store.recover_store(path, evidence, cutoff)
            self.assertEqual((backup / path.name).read_bytes(), corrupt)
            self.assertEqual((backup / evidence.name).read_bytes(), before)
            self.assertEqual(evidence.read_bytes(), before)
            with closing(store.open_store(path)) as db:
                self.assertEqual(db.execute('pragma quick_check').fetchone(), ('ok',))
                rows = db.execute('select payload from intervals').fetchall()
                self.assertEqual([json.loads(payload) for payload, in rows], [interval])
                self.assertEqual(db.execute('select channel, ts, reason from gaps').fetchall(),
                                 [('Snell', gap['ts'], gap['reason'])])
                self.assertEqual(db.execute('select count(*) from state').fetchone(), (0,))
                self.assertEqual(db.execute('select count(*) from log_cursors').fetchone(), (0,))

            repaired = path.read_bytes()
            self.assertIsNone(store.recover_store(path, evidence, cutoff))
            self.assertEqual(path.read_bytes(), repaired)
            self.assertEqual(list(path.parent.glob('isolated-channel-recovery-*')), [backup])

    def test_invalid_export_keeps_original_store_in_place(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'isolated-channel.sqlite'
            evidence = path.with_name('isolated-channel-deltas.jsonl')
            corrupt = b'not SQLite' * 100
            path.write_bytes(corrupt)
            evidence.write_text('broken JSON\n')
            with self.assertRaises(json.JSONDecodeError):
                store.recover_store(path, evidence, datetime.now(timezone.utc))
            self.assertEqual(path.read_bytes(), corrupt)
            self.assertEqual(evidence.read_text(), 'broken JSON\n')


    def test_gap_reason_changes_and_inactivity_discards_the_baseline(self):
        with closing(sqlite3.connect(':memory:')) as db:
            store.initialize(db)
            sample = {'channel': 'Snell', 'instance_id': 'same-process',
                      'ts': '2026-12-01T00:00:00Z', 'stats': {}}
            store.ingest(db, sample)
            store.record_gap(db, 'Snell', '2026-12-01T00:05:00Z', 'sampling_failed')
            self.assertEqual(db.execute('select count(*) from state').fetchone(), (1,))
            store.record_gap(db, 'Snell', '2026-12-01T00:10:00Z', 'inactive')
            store.record_gap(db, 'Snell', '2026-12-01T00:15:00Z', 'inactive')
            self.assertEqual(db.execute('select count(*) from state').fetchone(), (0,))
            self.assertEqual(db.execute('select reason from gaps order by ts').fetchall(),
                             [('initial_baseline',), ('sampling_failed',), ('inactive',)])
            self.assertEqual(store.ingest(db, dict(sample, ts='2026-12-01T00:20:00Z')),
                             (0, ['initial_baseline']))


if __name__ == '__main__':
    unittest.main()
