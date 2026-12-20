import importlib.util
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

                def fixture_path(path):
                    if path == '/var/run/amneziawg/gr-amn.sock':
                        return state / 'absent-amn'
                    return Path(path)

                with (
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
                    self.assertEqual(collect.call_count, int(enabled))
                rows = (state / 'isolated-channel-deltas.jsonl').read_text().splitlines()
                gaps = [json.loads(row) for row in rows]
                self.assertEqual([gap['reason'] for gap in gaps if gap['channel'] == 'Snell'],
                                 ['sampling_failed' if enabled else 'inactive'])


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
