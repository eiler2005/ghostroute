"""Read-only process observations reject PID reuse and never disclose settings."""
from pathlib import Path
import tempfile
import unittest


class ObserverTest(unittest.TestCase):
    def setUp(self):
        source = (Path(__file__).resolve().parents[1] / 'bin/channel-health-report').read_text()
        body = source.split("/opt/bin/python3 -I - <<'PY'\n", 1)[1].split('\nPY\n', 1)[0]
        self.namespace = {}
        exec(body.replace('print(json.dumps(observe()))', ''), self.namespace)

    def test_owned_processes_and_missing_state(self):
        namespace = self.namespace
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'proc').mkdir()
            namespace['Path'] = lambda value: root / str(value).lstrip('/')
            observed = namespace['observe']()
            self.assertEqual([row['channel'] for row in observed['channels']], ['D', 'anyT', 'Snell', 'Amn'])
            self.assertFalse(observed['channels'][-1]['enabled'])
            self.assertTrue(all(row['application_probe'] == 'not observed' for row in observed['channels']))
            run = root / 'tmp/ghostroute-anytls'
            run.mkdir(parents=True)
            (run / 'policy.pid').write_text('42')
            proc = root / 'proc/42'
            proc.mkdir()
            (proc / 'cmdline').write_bytes(b'unrelated-process\0')
            args = ['/opt/etc/ghostroute-anytls/sing-box-atls', 'run', '-c', '/opt/etc/ghostroute-anytls/policy.json']
            self.assertFalse(namespace['owned'](run, 'policy', args))
            (proc / 'cmdline').write_bytes(b'\0'.join(arg.encode() for arg in args) + b'\0')
            self.assertTrue(namespace['owned'](run, 'policy', args))
            # Observation reads no authentication settings and creates no runtime files.
            self.assertFalse((root / 'opt').exists())

    def test_channel_d_accepts_only_the_configured_main_runtime(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.namespace['Path'] = lambda value: root / str(value).lstrip('/')
            config = '/opt/etc/sing-box/config.json'
            path = root / config.lstrip('/')
            path.parent.mkdir(parents=True)
            path.write_text('{"inbounds":[{"tag":"channel-d-naiveproxy-socks-in"}]}')
            init = root / 'opt/etc/init.d/S99sing-box'
            init.parent.mkdir(parents=True)
            proc = root / 'proc/42'
            proc.mkdir(parents=True)

            def set_args(binary):
                (proc / 'cmdline').write_bytes('\0'.join([binary, 'run', '-c', config, '']).encode())

            def running():
                return self.namespace['observe']()['channels'][0]['policy_running']

            set_args('/opt/bin/sing-box')
            self.assertTrue(running())
            strict = '/opt/libexec/ghostroute/reality-strict/sing-box'
            executable = root / strict.lstrip('/')
            executable.parent.mkdir(parents=True)
            executable.touch()
            init.write_text(f'STRICT_DAEMON="{strict}"\nSTRICT_SHA256="{"a" * 64}"\n')
            self.assertFalse(running())
            set_args(strict)
            self.assertFalse(running())
            (proc / 'environ').write_bytes(b'GHOSTROUTE_REQUIRE_REALITY_HYBRID=1\0')
            (proc / 'exe').symlink_to(root / 'wrong-binary')
            self.assertFalse(running())
            (proc / 'exe').unlink()
            (proc / 'exe').symlink_to(executable.resolve())
            self.assertTrue(running())


if __name__ == '__main__':
    unittest.main()
