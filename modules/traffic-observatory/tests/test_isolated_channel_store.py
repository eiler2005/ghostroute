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
            evidence.write_text('\n'.join(map(json.dumps, (interval, gap, expired))) + '\n')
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
