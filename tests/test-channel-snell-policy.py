#!/usr/bin/env python3
import copy
import importlib.util
import hashlib
import json
from pathlib import Path
import unittest
from unittest.mock import Mock, patch
from tempfile import TemporaryDirectory

spec = importlib.util.spec_from_file_location('snell', Path(__file__).resolve().parents[1] / 'modules/routing-core/router/channel-snell-policy.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
runtime_spec = importlib.util.spec_from_file_location('snell_runtime', Path(__file__).resolve().parents[1] / 'modules/routing-core/router/channel-snell.py')
runtime = importlib.util.module_from_spec(runtime_spec)
runtime_spec.loader.exec_module(runtime)


class RuntimeRecoveryTests(unittest.TestCase):
    def test_stats_and_connection_events_survive_policy_reload(self):
        # Run the real watcher against a fake filesystem and child process.
        # A malformed optional stats file must not remove client identities.
        with TemporaryDirectory() as directory:
            root = Path(directory)
            settings = {'slots': [{'port': 1}], 'cover': 'example.invalid'}
            (root / 'settings.json').write_text(json.dumps(settings))
            (root / 'config.json').write_text('{}')
            opts = root / 'observability.json'
            opts.write_text('{"stats_listen":"fixture","connection_events":true}')
            anyt, policy = Mock(), Mock()
            anyt.stats_api.return_value = {'fixture': True}
            anyt.connection_logging.side_effect = lambda cfg, value: value.get('connection_events')
            policy.project.side_effect = lambda *_: {'outbounds': [{'tag': 'fixture'}], 'slots': settings['slots']}
            snapshots = []
            def tick(_):
                snapshots.append(json.loads((root / 'policy.json').read_text()))
                self.assertTrue((root / 'healthy').exists())
                if len(snapshots) == 1:
                    opts.write_text('[]')
                else:
                    raise SystemExit
            with patch.object(runtime, 'BASE', root), patch.object(runtime, 'RUN', root), \
                    patch.object(runtime, 'EVENTS', root / 'lifecycle.jsonl'), \
                    patch.object(runtime, 'Path', side_effect=lambda p: root / Path(p).name), \
                    patch.object(runtime, 'signal'), patch.object(runtime, 'load', side_effect=[anyt, policy]), \
                    patch.object(runtime, 'subprocess') as commands, patch.object(runtime.time, 'sleep', tick):
                commands.Popen.return_value.poll.return_value = None
                with self.assertRaises(SystemExit):
                    runtime.watch()
            expected = ['snell-lab-' + str(i) for i in range(1, 4)]
            anyt.stats_api.assert_called_once_with('fixture', expected, expected, ['fixture'])
            anyt.compact_connection_log.assert_called_once_with(root / 'policy.log')
            self.assertEqual(snapshots[0].pop('experimental'), {'fixture': True})
            self.assertEqual(snapshots[0], snapshots[1])
            self.assertEqual(snapshots[1]['slots'], settings['slots'])
            self.assertEqual(commands.Popen.call_count, 2)
            self.assertEqual(commands.Popen.return_value.terminate.call_count, 2)
            self.assertFalse((root / 'healthy').exists())
            self.assertFalse((root / 'watch.pid').exists())

    def test_strict_egress_selects_only_a_pinned_engine(self):
        with TemporaryDirectory() as directory:
            base = Path(directory)
            with patch.object(runtime, 'BASE', base):
                self.assertEqual(runtime.select_engine()[0], runtime.BINARY)
                artifact = base / 'strict' / 'sing-box-snell'
                artifact.parent.mkdir()
                pin = base / 'strict-reality.sha256'
                pin.write_text(hashlib.sha256(b'candidate').hexdigest())
                with self.assertRaises(ValueError):
                    runtime.select_engine()
                artifact.write_bytes(b'candidate')
                artifact.chmod(0o700)
                chosen, env = runtime.select_engine()
                self.assertEqual(chosen, artifact)
                self.assertEqual(env['GHOSTROUTE_REQUIRE_REALITY_HYBRID'], '1')
                artifact.write_bytes(b'unreviewed')
                with self.assertRaises(ValueError):
                    runtime.select_engine()

    def test_reconcile_respects_operator_intent_and_journals_recovery(self):
        with TemporaryDirectory() as directory:
            base = Path(directory)
            events = base / 'lifecycle.jsonl'
            with patch.object(runtime, 'BASE', base), patch.object(runtime, 'RUN', base), \
                 patch.object(runtime, 'EVENTS', events), patch.object(runtime.sys, 'argv', ['snell', 'reconcile']), \
                 patch.dict(runtime.os.environ, {'GR_EGRESS_GUARD_WRAPPED': '1'}), \
                 patch.object(runtime, 'owned_pid', return_value=None), patch.object(runtime, 'start_watcher') as start:
                runtime.main()
                start.assert_not_called()
                self.assertFalse(events.exists())
                (base / 'enabled').touch()
                runtime.main()
                start.assert_called_once()
                self.assertIn('watch_recovery_requested', events.read_text())


class PolicyTests(unittest.TestCase):
    def setUp(self):
        self.source = {'inbounds': [{'type': 'anytls', 'tag': 'original'}],
                       'outbounds': [{'type': 'direct', 'tag': 'direct-out'}],
                       'dns': {'servers': []}, 'route': {'rules': [
                           {'inbound': 'original', 'port': 53, 'outbound': 'direct-out'},
                           {'ip_cidr': ['::/0'], 'action': 'reject'},
                           {'inbound': 'original', 'outbound': 'direct-out'}]}}
        self.slots = [{'port': 20001+i, 'psk': str(i)*40, 'shadowtls_password': str(i+3)*40} for i in range(3)]

    def test_only_wrapped_listeners_and_preserved_policy(self):
        before = copy.deepcopy(self.source)
        result = module.project(self.source, self.slots, 'example.invalid')
        self.assertEqual(self.source, before)
        self.assertEqual(result['outbounds'], before['outbounds'])
        self.assertEqual(result['dns'], before['dns'])
        for inbound in result['inbounds']:
            if inbound['type'] == 'shadowtls':
                self.assertTrue(inbound['strict_mode'])
                self.assertEqual(inbound['version'], 3)
            else:
                self.assertNotIn('listen', inbound)
                self.assertNotIn('listen_port', inbound)
        self.assertEqual(result['route']['rules'][1], before['route']['rules'][1])
        self.assertEqual(len(result['route']['rules'][0]['inbound']), 3)

    def test_reject_duplicate_keys_ports_and_foreign_scope(self):
        for field in ('port', 'psk', 'shadowtls_password'):
            slots = copy.deepcopy(self.slots)
            slots[1][field] = slots[0][field]
            with self.assertRaises(ValueError):
                module.project(self.source, slots, 'example.invalid')
        self.source['route']['rules'][0]['inbound'] = 'foreign'
        with self.assertRaises(ValueError):
            module.project(self.source, self.slots, 'example.invalid')

    def test_anyt_statistics_are_not_inherited(self):
        self.source['experimental'] = {'v2ray_api': {'listen': '127.0.0.1:12099'}}
        result = module.project(self.source, self.slots, 'example.invalid')
        self.assertNotIn('experimental', result)
        self.assertIn('experimental', self.source)

    def test_occupied_statistics_listener_does_not_stop_snell(self):
        address = '127.0.0.1:12099'
        anyt = Mock()
        anyt.stats_listener_available.return_value = False
        stats = {'v2ray_api': {}}
        chosen, suspended = runtime.select_stats(anyt, address, stats, None, None, None)
        self.assertIsNone(chosen)
        self.assertEqual(suspended, address)
        anyt.stats_listener_available.return_value = True
        # Availability returning later must not restart a running channel.
        chosen, suspended = runtime.select_stats(anyt, address, stats, Mock(poll=Mock(return_value=None)), None, suspended)
        self.assertIsNone(chosen)
        self.assertEqual(suspended, address)
        # A process that already owns the listener keeps it without rebinding.
        chosen, _ = runtime.select_stats(anyt, address, stats, Mock(poll=Mock(return_value=None)), address, None)
        self.assertIs(chosen, stats)


if __name__ == '__main__':
    unittest.main()
