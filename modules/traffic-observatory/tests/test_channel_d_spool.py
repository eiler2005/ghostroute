import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'lib'))
import channel_d_spool as spool
import isolated_channel_store as store


class SpoolTests(unittest.TestCase):
    def test_idle_cursors_refresh_daily_without_replaying_rotated_logs(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            profiles = root / 'profiles.json'
            profiles.write_text(json.dumps({'fixture': {'client_key': 'D-01', 'client_label': 'Client'}}))
            line = json.dumps({'method': 'CONNECT', 'status': 200, 'proto': 'HTTP/2.0',
                               'user_id': 'fixture', 'ts': 1767225660, 'duration': 1,
                               'bytes_read': 10, 'size': 20}) + '\n'
            current = root / 'channel-d-access.log'
            rotated = root / 'channel-d-access-rotation.log'
            current.write_text(line + line[:-1])
            rotated.write_text(line * 2)
            db = sqlite3.connect(':memory:')
            self.addCleanup(db.close)
            store.initialize(db)
            start = '2026-01-01T00:02:00Z'
            trace = []
            db.set_trace_callback(trace.append)
            self.assertTrue(spool.collect(db, root, profiles, start))
            self.assertEqual(trace.count('COMMIT'), 2)
            self.assertEqual(db.execute("select available from status where channel='D'").fetchone(), (1,))
            self.assertEqual(db.execute('select count(*) from intervals').fetchone()[0], 3)
            changes = db.total_changes
            trace.clear()
            for now in ('2026-01-01T00:03:00Z', '2026-01-02T00:01:59Z'):
                self.assertTrue(spool.collect(db, root, profiles, now))
            self.assertEqual(db.total_changes, changes)
            self.assertNotIn('COMMIT', trace)
            refresh = '2026-01-02T00:02:00Z'
            spool.collect(db, root, profiles, refresh)
            self.assertEqual(db.total_changes, changes + 2)
            self.assertEqual(db.execute('select offset, updated_ts from log_cursors order by offset').fetchall(),
                             [(len(line), refresh), (2 * len(line), refresh)])
            with current.open('a') as stream:
                stream.write('\n')
            spool.collect(db, root, profiles, '2026-01-02T00:03:00Z')
            self.assertEqual(db.execute('select count(*) from intervals').fetchone()[0], 4)
            changes = db.total_changes
            spool.collect(db, root, profiles, '2026-01-02T00:04:00Z')
            self.assertEqual(db.total_changes, changes)
            rotated.write_text(line)
            with self.assertRaisesRegex(ValueError, 'log truncated'):
                spool.collect(db, root, profiles, '2026-01-02T00:05:00Z')
            self.assertEqual(db.total_changes, changes)

    def test_repeat_rotation_partial_line_and_private_data(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            profiles = root / 'profiles.json'
            profiles.write_text(json.dumps({'private-user': {'client_key': 'D-01', 'client_label': 'Client'}}))
            record = {'method': 'CONNECT', 'status': 200, 'proto': 'HTTP/2.0', 'user_id': 'private-user', 'ts': 1767225660.0, 'duration': 2, 'bytes_read': 100, 'size': 200}
            line = json.dumps(record) + '\n'
            current = root / 'channel-d-access.log'
            current.write_text(line + '{"partial":')
            db = sqlite3.connect(':memory:'); store.initialize(db)
            spool.collect(db, root, profiles, '2026-01-01T00:02:00Z')
            spool.collect(db, root, profiles, '2026-01-01T00:03:00Z')
            self.assertEqual(db.execute('select count(*) from intervals').fetchone()[0], 1)
            self.assertNotIn('private-user', db.execute('select payload from intervals').fetchone()[0])
            with current.open('a') as stream: stream.write('true}\n')
            current.rename(root / 'channel-d-access-rotation.log')
            current.write_text(line)
            spool.collect(db, root, profiles, '2026-01-01T00:04:00Z')
            self.assertEqual(db.execute('select count(*) from intervals').fetchone()[0], 2)
            self.assertNotIn('private-user', str(db.execute('select * from gaps').fetchall()))


if __name__ == '__main__':
    unittest.main()
