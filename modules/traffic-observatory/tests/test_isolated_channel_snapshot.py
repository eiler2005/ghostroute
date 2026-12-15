import importlib.util
import json
from pathlib import Path
import sqlite3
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
