import errno
import importlib.util
import io
import json
import os
from pathlib import Path
import sqlite3
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / 'lib'))
spec = importlib.util.spec_from_file_location('snapshot', root / 'router/isolated-channel-snapshot.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class SnapshotTests(unittest.TestCase):
    def test_timing_opt_in_is_private_and_replaces_last_poll(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            enabled = state / 'enabled'
            target = state / 'last-poll.json'
            with patch.object(module, 'TIMING_STATE', state):
                module.PollTiming().publish(False)
                self.assertFalse(target.exists())
                enabled.touch(mode=0o644)
                enabled.chmod(0o644)  # Restrictive test process umasks mask the requested mode.
                module.PollTiming().publish(False)
                self.assertFalse(target.exists())
                enabled.chmod(0o600)
                with patch.object(module.time, 'monotonic_ns', side_effect=[1000, 9000]), \
                        patch.object(module.time, 'process_time_ns', side_effect=[1000, 3000]):
                    timing = module.PollTiming()
                    timing.mark('export')
                    old_umask = os.umask(0o077)
                    try:
                        timing.publish(False)
                    finally:
                        os.umask(old_umask)
                sample = json.loads(target.read_text())
                self.assertRegex(sample.pop('completed_at'), r'^\d{4}-\d{2}-\d{2}T.*Z$')
                self.assertEqual(sample, {
                    'schema_version': 1, 'failed': False, 'stages': {'export': {'wall_us': 8, 'cpu_us': 2}},
                })
                self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)
                self.assertLess(target.stat().st_size, 1024)
                module.PollTiming().publish(True)
                sample = json.loads(target.read_text())
                self.assertRegex(sample.pop('completed_at'), r'^\d{4}-\d{2}-\d{2}T.*Z$')
                self.assertEqual(sample, {
                    'schema_version': 1, 'failed': True, 'stages': {},
                })
                self.assertEqual({path.name for path in state.iterdir()}, {'enabled', 'last-poll.json'})

    def test_timing_marker_requires_empty_file_with_age_under_an_hour(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp)
            marker = state / 'enabled'
            marker.touch(mode=0o600)
            modified = marker.stat().st_mtime_ns
            with patch.object(module, 'TIMING_STATE', state):
                for elapsed, expected in ((-1, False), (0, True), (3600 * 10**9 - 1, True), (3600 * 10**9, False)):
                    with self.subTest(elapsed=elapsed), patch.object(module.time, 'time_ns', return_value=modified + elapsed):
                        self.assertEqual(module.PollTiming().enabled, expected)
                marker.write_text('nonempty')
                self.assertFalse(module.PollTiming().enabled)

    def test_failed_poll_replaces_success_without_swallowing_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            timing = root / 'timing'
            timing.mkdir(mode=0o700)
            (timing / 'enabled').touch(mode=0o600)
            target = timing / 'last-poll.json'
            with (patch.object(module, 'STATE', root / 'state'),
                  patch.object(module, 'TIMING_STATE', timing),
                  patch.object(module.os, 'umask')):
                with patch.object(module, '_poll', return_value=0):
                    self.assertEqual(module.main(), 0)
                self.assertFalse(json.loads(target.read_text())['failed'])
                with patch.object(module, 'open_store', side_effect=sqlite3.OperationalError('private')):
                    with self.assertRaises(sqlite3.OperationalError):
                        module.main()
                failure = json.loads(target.read_text())
                self.assertTrue(failure['failed'])
                self.assertRegex(failure['completed_at'], r'^\d{4}-\d{2}-\d{2}T.*Z$')
                self.assertIn('interrupted', failure['stages'])
                self.assertNotIn('private', target.read_text())

    def test_collect_requires_enabled_profiles_and_same_process(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'policy.json'
            path.write_text(json.dumps({'experimental': {'v2ray_api': {'listen': '127.0.0.1:12099', 'stats': {'enabled': True, 'users': ['fixture']}}}}))
            response = type('Response', (), {'stdout': b'{"stat":{}}'})()
            with patch.object(module, 'process_instance', side_effect=['same', 'same']), patch.object(module.subprocess, 'run', return_value=response):
                self.assertEqual(module.collect('anyT', '/fixture', str(path), ['fixture'])['instance_id'], 'same')
            with patch.object(module, 'process_instance', side_effect=['one', 'two']), patch.object(module.subprocess, 'run', return_value=response):
                with self.assertRaises(RuntimeError):
                    module.collect('anyT', '/fixture', str(path), ['fixture'])
            with self.assertRaises(RuntimeError):
                module.collect('anyT', '/fixture', str(path), ['missing'])

    def test_export_writes_only_events(self):
        with tempfile.TemporaryDirectory() as temporary:
            db = sqlite3.connect(':memory:')
            self.addCleanup(db.close)
            db.execute('create table intervals (sample_id text, ts text, payload text)')
            db.execute('create table gaps (channel text, ts text, reason text)')
            db.execute('insert into intervals values (?, ?, ?)', ('id', 'time', '{"sample_id":"id"}'))
            module.export(db, Path(temporary))
            self.assertEqual((Path(temporary) / 'isolated-channel-deltas.jsonl').read_text(), '{"sample_id":"id"}\n')

    def _store(self):
        db = sqlite3.connect(':memory:')
        self.addCleanup(db.close)
        db.execute('create table intervals (sample_id text, ts text, payload text)')
        db.execute('create table gaps (channel text, ts text, reason text)')
        return db

    def test_timing_separates_export_compare_stream_sync_and_replace(self):
        with tempfile.TemporaryDirectory() as temporary:
            state = Path(temporary)
            db = self._store()
            db.execute('insert into intervals values (?, ?, ?)', ('a', 't1', '{"sample_id":"a"}'))
            marks = []
            with patch.object(module.PollTiming, 'mark', lambda _, stage: marks.append(stage)):
                timing = module.PollTiming()
                module.export(db, state, changed=True, timing=timing)
                self.assertEqual(marks, ['export_stream', 'export_sync', 'export_replace'])
                marks.clear()
                with patch.object(module.os, 'fsync', side_effect=AssertionError):
                    module.export(db, state, timing=timing)
                self.assertEqual(marks, ['export_check'])
                marks.clear()
                with patch.object(module.os, 'fsync', side_effect=OSError), self.assertRaises(OSError):
                    module.export(db, state, changed=True, timing=timing)
                self.assertEqual(marks, ['export_stream'])
                self.assertEqual([p.name for p in state.iterdir()], ['isolated-channel-deltas.jsonl'])

    def test_export_unchanged_skips_writes(self):
        with tempfile.TemporaryDirectory() as temporary:
            state = Path(temporary)
            target = state / 'isolated-channel-deltas.jsonl'
            db = self._store()
            db.execute('insert into intervals values (?, ?, ?)', ('a', 't1', '{"sample_id":"a","note":"причина"}'))
            db.execute('insert into intervals values (?, ?, ?)', ('b', 't1', '{"sample_id":"a","note":"причина"}'))
            db.execute('insert into gaps values (?, ?, ?)', ('D', 't2', 'inactive'))
            module.export(db, state)
            self.assertEqual(target.read_bytes().decode('utf-8').splitlines(),
                             ['{"sample_id":"a","note":"причина"}', '{"sample_id":"a","note":"причина"}',
                              '{"kind":"gap","channel":"D","ts":"t2","reason":"inactive"}'])
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)
            before = target.stat()
            with patch.object(module.tempfile, 'mkstemp', side_effect=AssertionError('unexpected write')) as mkstemp:
                module.export(db, state)
            mkstemp.assert_not_called()
            after = target.stat()
            self.assertEqual((after.st_ino, after.st_mtime_ns), (before.st_ino, before.st_mtime_ns))
            self.assertEqual(sorted(entry.name for entry in state.iterdir()), [target.name])

    def test_export_rewrites_changed_truncated_and_expired_rows(self):
        with tempfile.TemporaryDirectory() as temporary:
            state = Path(temporary)
            target = state / 'isolated-channel-deltas.jsonl'
            db = self._store()
            db.execute('insert into intervals values (?, ?, ?)', ('a', 't1', '{"sample_id":"a"}'))
            db.execute('insert into intervals values (?, ?, ?)', ('b', 't2', '{"sample_id":"b"}'))
            module.export(db, state)
            db.execute('update intervals set payload = ? where sample_id = ?', ('{"sample_id":"a","v":2}', 'a'))
            module.export(db, state)
            self.assertEqual(target.read_text(), '{"sample_id":"a","v":2}\n{"sample_id":"b"}\n')
            target.write_bytes(target.read_bytes()[:5])
            module.export(db, state)
            self.assertEqual(target.read_text(), '{"sample_id":"a","v":2}\n{"sample_id":"b"}\n')
            target.write_bytes(target.read_bytes() + b'junk\n')
            module.export(db, state)
            self.assertEqual(target.read_text(), '{"sample_id":"a","v":2}\n{"sample_id":"b"}\n')
            db.execute('delete from intervals where sample_id = ?', ('b',))
            module.export(db, state)
            self.assertEqual(target.read_text(), '{"sample_id":"a","v":2}\n')
            self.assertEqual(sorted(entry.name for entry in state.iterdir()), [target.name])

    def test_export_late_d_gap_and_observations_keep_order(self):
        with tempfile.TemporaryDirectory() as temporary:
            state = Path(temporary)
            target = state / 'isolated-channel-deltas.jsonl'
            db = self._store()
            db.execute('insert into intervals values (?, ?, ?)', ('a', 't1', '{"sample_id":"a"}'))
            module.export(db, state)
            self.assertEqual(target.read_text(), '{"sample_id":"a"}\n')
            db.execute('insert into gaps values (?, ?, ?)', ('D', 't3', 'inactive'))
            db.execute('insert into gaps values (?, ?, ?)', ('Amn', 't3', 'sampling_failed'))
            module.export(db, state)
            rows = target.read_text().splitlines()
            self.assertEqual(rows[0], '{"sample_id":"a"}')
            self.assertEqual([json.loads(row)['channel'] for row in rows[1:]], ['Amn', 'D'])
            module.export(db, state, [[{'kind': 'observation', 'channel': 'D', 'ts': 't4'}]])
            rows = target.read_text().splitlines()
            self.assertEqual(json.loads(rows[1]), {'kind': 'observation', 'channel': 'D', 'ts': 't4'})
            self.assertEqual([json.loads(row)['channel'] for row in rows[2:]], ['Amn', 'D'])

    def test_five_minute_polls_only_publish_changed_events(self):
        with tempfile.TemporaryDirectory() as temporary:
            state = Path(temporary)
            db = self._store()
            selects = []
            db.set_trace_callback(selects.append)
            db.execute('insert into intervals values (?, ?, ?)', ('a', 't2', '{"sample_id":"a"}'))
            with patch.object(module.os, 'replace', wraps=module.os.replace) as replace, \
                    patch.object(module.os, 'fsync', wraps=module.os.fsync) as sync:
                for minute in range(0, 1440, 5):
                    previous = module.export_tail(db)
                    if minute == 720:
                        db.execute('insert into intervals values (?, ?, ?)',
                                   ('d', 't1', '{"sample_id":"d","channel":"D"}'))
                    selects.clear()
                    module.export(db, state, changed=module.export_tail(db) != previous)
                    self.assertEqual(sum(stmt.startswith('select payload') for stmt in selects), 1)
                    expected = b'{"sample_id":"a"}\n'
                    if minute >= 720:
                        expected = b'{"sample_id":"d","channel":"D"}\n' + expected
                    self.assertEqual((state / 'isolated-channel-deltas.jsonl').read_bytes(), expected)
                self.assertEqual((replace.call_count, sync.call_count), (2, 2))

    def test_export_observations_publish_without_comparison(self):
        class CountingConnection(sqlite3.Connection):
            def execute(self, sql, *args):
                self.selects.append(sql)
                return super().execute(sql, *args)

        with tempfile.TemporaryDirectory() as temporary:
            state = Path(temporary)
            db = sqlite3.connect(':memory:', factory=CountingConnection)
            self.addCleanup(db.close)
            db.selects = []
            db.execute('create table intervals (sample_id text, ts text, payload text)')
            db.execute('create table gaps (channel text, ts text, reason text)')
            db.execute('insert into intervals values (?, ?, ?)', ('a', 't1', '{"sample_id":"a"}'))
            observations = [[{'kind': 'observation', 'channel': 'D'}]]
            module.export(db, state, observations)
            db.selects.clear()
            with patch.object(module.os, 'replace', wraps=module.os.replace) as replace:
                module.export(db, state, observations)
            replace.assert_called_once()
            self.assertEqual(len(db.selects), 2)

    def test_failed_sync_then_read_only_cleanup_keeps_first_error_and_replays_database(self):
        with tempfile.TemporaryDirectory() as temporary:
            state = Path(temporary)
            target = state / 'isolated-channel-deltas.jsonl'
            db = self._store()
            db.execute('insert into intervals values (?, ?, ?)', ('a', 't1', '{"sample_id":"a"}'))
            db.commit()
            module.export(db, state)
            db.execute('insert into intervals values (?, ?, ?)', ('b', 't2', '{"sample_id":"b"}'))
            db.commit()
            error = OSError(errno.EIO, 'failed sync')
            cleanup = OSError(errno.EROFS, 'sensitive cleanup path')
            with patch.object(module.os, 'fsync', side_effect=error), \
                    patch.object(module.os, 'unlink', side_effect=cleanup), \
                    patch.object(module.sys, 'stderr', new_callable=io.StringIO) as warning, \
                    self.assertRaises(OSError) as exc:
                module.export(db, state, changed=True)
            self.assertIs(exc.exception, error)
            self.assertIn(str(errno.EROFS), warning.getvalue())
            self.assertNotIn('sensitive', warning.getvalue())
            self.assertEqual(target.read_bytes(), b'{"sample_id":"a"}\n')
            orphan, = state.glob('.isolated-channel-*')
            # A leftover is not a trusted input, even if it looks complete.
            orphan.write_bytes(b'{"sample_id":"untrusted"}\n')
            module.export(db, state)
            self.assertEqual(target.read_bytes(), b'{"sample_id":"a"}\n{"sample_id":"b"}\n')
            self.assertTrue(orphan.exists())
            with patch.object(module.os, 'fsync', side_effect=AssertionError):
                module.export(db, state)

    def test_export_failure_before_replace_keeps_old_file_and_retries(self):
        with tempfile.TemporaryDirectory() as temporary:
            state = Path(temporary)
            target = state / 'isolated-channel-deltas.jsonl'
            db = self._store()
            db.execute('insert into intervals values (?, ?, ?)', ('a', 't1', '{"sample_id":"a"}'))
            module.export(db, state)
            db.execute('insert into intervals values (?, ?, ?)', ('b', 't2', '{"sample_id":"b"}'))
            with patch.object(module.os, 'replace', side_effect=OSError('disk full')):
                with self.assertRaises(OSError):
                    module.export(db, state)
            self.assertEqual(target.read_text(), '{"sample_id":"a"}\n')
            self.assertEqual(sorted(entry.name for entry in state.iterdir()), [target.name])
            module.export(db, state)
            self.assertEqual(target.read_text(), '{"sample_id":"a"}\n{"sample_id":"b"}\n')

    def test_export_replaces_unsafe_old_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            state = Path(temporary)
            target = state / 'isolated-channel-deltas.jsonl'
            db = self._store()
            db.execute('insert into intervals values (?, ?, ?)', ('a', 't1', '{"sample_id":"a"}'))
            outside = state / 'outside'
            outside.write_text('{"sample_id":"a"}\n')
            outside.chmod(0o600)
            target.symlink_to(outside)
            module.export(db, state)
            self.assertFalse(target.is_symlink())
            self.assertEqual(outside.read_text(), '{"sample_id":"a"}\n')
            link = state / 'hardlink'
            os.link(target, link)
            module.export(db, state)
            self.assertEqual(target.stat().st_nlink, 1)
            self.assertEqual(link.read_text(), '{"sample_id":"a"}\n')
            target.chmod(0o644)
            module.export(db, state)
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)
            target.unlink()
            os.mkfifo(target, 0o600)
            module.export(db, state)
            self.assertTrue(stat.S_ISREG(target.stat().st_mode))
            self.assertEqual(target.read_text(), '{"sample_id":"a"}\n')


    def test_strict_process_requires_a_matching_executable_and_pin(self):
        import hashlib
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            strict = root / 'strict' / 'listener'
            strict.parent.mkdir()
            strict.write_bytes(b'fixture')
            config = str(root / 'policy.json')
            boot = root / 'sys/kernel/random/boot_id'
            boot.parent.mkdir(parents=True)
            boot.write_text('boot')
            entry = root / '9'
            entry.mkdir()
            (entry / 'stat').write_text('9 (test) ' + '0 ' * 19 + '20')
            (entry / 'cmdline').write_bytes(f'{strict}\0run\0-c\0{config}\0'.encode())
            (entry / 'exe').symlink_to(strict)
            check = lambda: module.process_instance(str(root / 'listener'), config, optional=True, proc=root)
            pin = root / 'strict-reality.sha256'
            pin.write_text('invalid')
            with self.assertRaises(RuntimeError):
                check()
            pin.write_text(hashlib.sha256(strict.read_bytes()).hexdigest())
            self.assertEqual(check(), 'boot:9:20')
            (entry / 'exe').unlink()
            (entry / 'exe').symlink_to(pin)
            with self.assertRaises(RuntimeError):
                check()

    def test_snell_probes_only_when_enabled_or_running(self):
        for enabled in (False, True):
            with self.subTest(enabled=enabled), tempfile.TemporaryDirectory() as temporary:
                state = Path(temporary)
                config = state / 'policy.json'
                if enabled:
                    config.with_name('enabled').touch()
                channels = {'Snell': ('/fixture', str(config), ['fixture'])}
                trace = []
                open_store = module.open_store

                def traced_store(path):
                    db = open_store(path)
                    db.set_trace_callback(trace.append)
                    return db

                def fixture_path(path):
                    if path == '/var/run/amneziawg/gr-amn.sock':
                        return state / 'absent-amn'
                    if path == '/opt/etc/ghostroute-observability/channel-d-profiles.json':
                        return state / 'absent-d'
                    return Path(path)

                with (
                    patch.object(module, 'open_store', side_effect=traced_store),
                    patch('channel_transport.poll', return_value=[]),
                    patch.object(module, 'STATE', state),
                    patch.object(module, 'CHANNELS', channels),
                    patch.object(module, 'process_instance', return_value=None),
                    patch.object(module, 'Path', side_effect=fixture_path),
                    patch.object(module.os, 'umask'),
                    patch.object(module.sys, 'stderr'),
                    patch.object(module, 'collect', side_effect=RuntimeError('test failure')) as collect,
                ):
                    self.assertEqual(module.main(), int(enabled))
                    self.assertEqual(trace.count('COMMIT'), 1)
                    trace.clear()
                    self.assertEqual(module.main(), int(enabled))
                    self.assertNotIn('COMMIT', trace)
                    self.assertEqual(collect.call_count, 2 * int(enabled))
                rows = (state / 'isolated-channel-deltas.jsonl').read_text().splitlines()
                gaps = [json.loads(row) for row in rows]
                self.assertEqual([gap['reason'] for gap in gaps if gap['channel'] == 'Snell'],
                                 ['sampling_failed' if enabled else 'inactive'])


    def test_poll_expires_events_with_counters_and_keeps_cursors_until_d(self):
        fixed = module.datetime(2026, 3, 16, 8, tzinfo=module.timezone.utc)
        old, edge, now = '2026-03-08T07:59:59Z', '2026-03-08T08:00:00Z', '2026-03-16T08:00:00Z'
        for late in (False, True):
            with self.subTest(late=late), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                config = root / 'profiles'
                config.touch()
                path = root / 'store.db'
                db = module.open_store(path)
                with db:
                    db.execute("insert into status values ('D', 1)")
                    for ts in (old, edge):
                        db.execute('insert into intervals values (?, ?, ?)', (ts, ts, json.dumps({'ts': ts})))
                    if late:
                        db.execute("insert into gaps values ('Amn', ?, 'inactive')", (old,))
                        db.execute("insert into status values ('Amn', 0)")
                        db.execute("insert into log_cursors values ('live', 77, ?)", (old,))
                        db.execute("insert into log_cursors values ('gone', 88, ?)", (old,))
                trace = []
                db.set_trace_callback(trace.append)

                def import_d(store, *_):
                    self.assertFalse(store.in_transaction)
                    self.assertEqual(trace.count('COMMIT'), 1)
                    self.assertEqual(store.execute('select ts from intervals').fetchall(), [(edge,)])
                    if late:
                        self.assertEqual(store.execute("select offset from log_cursors where file_id='live'").fetchone(), (77,))
                        with store:
                            store.execute("update log_cursors set updated_ts=? where file_id='live'", (now,))
                            store.execute("insert into intervals values ('late', ?, '{}')", (old,))
                            store.execute("insert into gaps values ('D', ?, 'late')", (old,))
                    return True

                def fixture_path(name):
                    if name == '/opt/etc/ghostroute-observability/channel-d-profiles.json':
                        return config
                    return root / 'absent' if name == '/var/run/amneziawg/gr-amn.sock' else Path(name)

                sample = dict(channel='anyT', instance_id='fixture', ts=now,
                              stats={'user>>>lab-client>>>traffic>>>uplink': 123})
                with (
                    patch.object(module, 'datetime', wraps=module.datetime) as clock,
                    patch.object(module, 'STATE', root),
                    patch.object(module, 'CHANNELS', {'anyT': ()}),
                    patch.object(module, 'Path', side_effect=fixture_path),
                    patch.object(module, 'open_store', return_value=db),
                    patch.object(module, 'channel_d_logging_enabled', return_value=True),
                    patch.object(module, 'collect_d', side_effect=import_d),
                    patch.object(module, 'collect', return_value=sample),
                    patch('channel_transport.poll', return_value=[]),
                ):
                    clock.now.return_value = fixed
                    self.assertEqual(module._poll(path, module.PollTiming()), 0)
                self.assertEqual(trace.count('COMMIT'), 3 if late else 1)
                reopened = sqlite3.connect(path)
                try:
                    self.assertEqual(reopened.execute('select ts from intervals').fetchall(), [(edge,)])
                    self.assertEqual(reopened.execute('select count(*) from gaps where ts < ?', (edge,)).fetchone(), (0,))
                    self.assertEqual(reopened.execute("select count(*) from gaps where channel='Amn'").fetchone(),
                                     (0 if late else 1,))
                    self.assertEqual(reopened.execute('select file_id, offset from log_cursors').fetchall(),
                                     [('live', 77)] if late else [])
                    self.assertEqual(json.loads(reopened.execute('select sample from state').fetchone()[0]), sample)
                finally:
                    reopened.close()
                output = (root / 'isolated-channel-deltas.jsonl').read_text()
                self.assertIn(edge, output)
                self.assertNotIn(old, output)

    def test_expiry_failure_preserves_counters_and_counter_failure_rolls_back_expiry(self):
        for table, action, saved in [('intervals', 'delete', 1), ('state', 'insert', 0)]:
            with self.subTest(table=table), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                path = root / 'store.db'
                db = module.open_store(path)
                with db:
                    db.execute("insert into intervals values ('old', '2000-01-01T00:00:00Z', '{}')")
                    db.execute(f"create trigger fail before {action} on {table} begin select raise(abort, 'fixture'); end")
                sample = dict(channel='anyT', instance_id='fixture', ts='2026-03-16T08:00:00Z',
                              stats={'user>>>lab-client>>>traffic>>>uplink': 123})
                try:
                    with (
                        patch.object(module, 'open_store', return_value=db),
                        patch.object(module, 'CHANNELS', {'anyT': ()}),
                        patch.object(module, 'Path', return_value=root / 'absent'),
                        patch.object(module, 'collect', return_value=sample),
                        self.assertRaisesRegex(sqlite3.IntegrityError, 'fixture'),
                    ):
                        module._poll(path, module.PollTiming())
                    self.assertFalse(db.in_transaction)
                    self.assertEqual(db.execute('select count(*) from state').fetchone(), (saved,))
                    self.assertEqual(db.execute('select sample_id from intervals').fetchall(), [('old',)])
                finally:
                    db.close()

    def test_d_discovery_error_and_legacy_spool_preserve_other_channels(self):
        for error in (OSError('unreadable'), ValueError('bad config'), None):
            with self.subTest(error=error), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                config = root / 'profiles'
                config.touch()
                def fixture_path(name):
                    if name == '/opt/etc/ghostroute-observability/channel-d-profiles.json':
                        return config
                    if name == '/var/run/amneziawg/gr-amn.sock':
                        return root / 'absent'
                    return Path(name)
                sample = dict(channel='anyT', instance_id='fixture',
                              ts=module.datetime.now(module.timezone.utc).isoformat(),
                              stats={'user>>>lab-client>>>traffic>>>uplink': 123})
                path = root / 'store.db'
                with (
                    patch.object(module, 'STATE', root),
                    patch.object(module, 'CHANNELS', {'anyT': ()}),
                    patch.object(module, 'Path', side_effect=fixture_path),
                    patch.object(module, 'channel_d_logging_enabled', side_effect=error, return_value=True),
                    patch.object(module, 'collect_d', return_value=True) as spool,
                    patch.object(module, 'collect', return_value=sample),
                    patch('channel_transport.poll', return_value=[]),
                    patch.object(module.sys, 'stderr'),
                ):
                    self.assertEqual(module._poll(path, module.PollTiming()), int(error is not None))
                self.assertEqual(spool.call_count, int(error is None))
                db = sqlite3.connect(path)
                try:
                    status = dict(db.execute('select channel, available from status'))
                    self.assertEqual(status['anyT'], 1)
                    self.assertEqual(status['D'], int(error is None))
                    if error:
                        self.assertEqual(db.execute("select reason from gaps where channel='D'").fetchall(),
                                         [('sampling_failed',)])
                finally:
                    db.close()
                self.assertIn('initial_baseline', (root / 'isolated-channel-deltas.jsonl').read_text())

    def test_busy_lock_skips_sampling_and_defers_recovery(self):
        with (
            tempfile.TemporaryDirectory() as temporary,
            patch.object(module, 'STATE', Path(temporary)),
            patch.object(module.os, 'umask'),
            patch.object(module.sys, 'stderr'),
            patch.object(module.fcntl, 'flock', side_effect=BlockingIOError),
        ):
            self.assertEqual(module.main(), 0)
            self.assertEqual(module.main(recover=True), module.os.EX_TEMPFAIL)
            self.assertFalse((Path(temporary) / 'isolated-channel.sqlite').exists())


if __name__ == '__main__':
    unittest.main()
