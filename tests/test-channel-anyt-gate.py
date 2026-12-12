#!/usr/bin/env python3
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

from jinja2 import Environment, StrictUndefined
import yaml

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('gate', ROOT/'modules/ghostroute-health-monitor/router/channel-anyt-gate.py')
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)


class GateTests(unittest.TestCase):
    def test_operator_result_rejects_bad_json_and_hides_failed_approval(self):
        wrapper = (ROOT/'modules/ghostroute-health-monitor/bin/channel-anyt-check').read_text()
        body = wrapper.split("<<'PY'\n", 1)[1].split('\nPY\n', 1)[0]
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            verifier = root/'modules/routing-core/bin/channel-anytls-profile'
            verifier.parent.mkdir(parents=True)
            verifier.write_text("raise SystemExit('fixture-secret')\n")
            for result, reason in [('fixture-secret', 'invalid-response'),
                                   ('{"installed": 0}', 'invalid-response'),
                                   ('{"installed": true}', 'invalid-response'),
                                   ('{"installed": true, "settings": {}}', 'approval-failed')]:
                with self.subTest(reason=reason):
                    (root/'result.json').write_text(result)
                    proc = subprocess.run([sys.executable, '-', temporary, temporary],
                                          input=body, capture_output=True, text=True)
                    self.assertNotEqual(proc.returncode, 0)
                    self.assertEqual(proc.stdout, '')
                    self.assertEqual(proc.stderr.strip(), 'anyT gate failed: reason=' + reason)

    def test_playbook_update_and_disabled_recovery_guards(self):
        source = (ROOT/'ansible/playbooks/31-channel-anytls-lab.yml').read_text()
        block = next(task for task in yaml.safe_load(source)[0]['tasks'] if 'block' in task)
        tasks = block['block']
        gate_before, gate_after = [t for t in tasks if 'bin/channel-anyt-check' in str(t)]
        approved = next(t for t in tasks if '--settings' in str(t))
        existing = next(t for t in tasks if 'channel_anytls_existing.stat.isreg' in str(t))
        disabled = next(t for t in tasks if t.get('register') == 'channel_anytls_disabled')
        mutation = next(t for t in tasks if 'ansible.builtin.set_fact' in t)
        start = next(t for t in tasks if 'channel-anytls.py {{' in str(t))
        rescue = block['rescue'][0]
        self.assertIn('--verify-approved', approved['ansible.builtin.command']['argv'])
        self.assertIn('previous.private.json', approved['ansible.builtin.command']['argv'][-1])
        self.assertNotIn('ignore_errors', approved)
        self.assertNotIn('failed_when', approved)
        for task in (approved, existing, disabled, gate_before):
            self.assertLess(tasks.index(task), tasks.index(mutation))
        self.assertGreater(tasks.index(gate_after), tasks.index(start))
        self.assertIn('channel-anytls.py disable', rescue['ansible.builtin.raw'])
        env = Environment(undefined=StrictUndefined)
        env.filters.update(from_json=json.loads, bool=bool)
        for action in ('enable', 'recover-disabled'):
            context = dict(channel_anytls_action=action, channel_anytls_existing={
                'stat': {'exists': True, 'isreg': True}})

            def evaluate(expr, **values):
                return env.compile_expression(expr, undefined_to_none=False)(**context, **values)

            recovering = action == 'recover-disabled'
            self.assertTrue(evaluate(block['when']))
            self.assertTrue(evaluate(approved['when']))
            self.assertTrue(evaluate(gate_after['when']))
            self.assertEqual(evaluate(gate_before['when']), not recovering)
            self.assertEqual(evaluate(disabled['when']), recovering)
            self.assertTrue(env.from_string(start['ansible.builtin.raw']).render(context).endswith(' enable'))
            for started in (True, False):
                self.assertEqual(evaluate(rescue['when'], channel_anytls_mutation_started=started), started)
            if recovering:
                status = dict(boot_persistent=False, policy_running=False, watch_running=False)
                for active in (None, *status):
                    state = {**status, active: True} if active else status
                    result = dict(rc=0, stdout=json.dumps(state))
                    self.assertEqual(evaluate(disabled['failed_when'], channel_anytls_disabled=result),
                                     bool(active))
                self.assertTrue(evaluate(disabled['failed_when'], channel_anytls_disabled={'rc': 1}))
                context['channel_anytls_existing']['stat']['exists'] = False
                self.assertTrue(evaluate(existing['when']))
                self.assertFalse(evaluate(existing['ansible.builtin.assert']['that']))

    def test_deployment_entrypoints_include_protected_gate(self):
        self.assertIn('bin/channel-anyt-check', (ROOT/'deploy.sh').read_text())
        self.assertIn('bin/channel-anyt-check', (ROOT/'ansible/tasks/deploy-gate.yml').read_text())
        playbook=(ROOT/'ansible/playbooks/31-channel-anytls-lab.yml').read_text()
        self.assertLess(playbook.index('--verify-approved'), playbook.index('channel_anytls_mutation_started: true'))
        self.assertEqual(playbook.count('bin/channel-anyt-check'), 2)

    def test_only_confirmed_busy_status_is_retried(self):
        for reason in ('Channel anyT operation is already running',
                       'Egress transition busy; retry observation later'):
            busy = subprocess.CalledProcessError(1, ['fixture'], stderr=reason + '\n')
            with self.subTest(reason=reason), patch.object(gate.time, 'sleep') as sleep, patch.object(
                    gate.subprocess, 'check_output', side_effect=[busy, '{}']) as status, patch.object(
                    gate.sys, 'stderr', new_callable=io.StringIO) as diagnostic:
                self.assertEqual(gate.read_status(ROOT), {})
                self.assertEqual(status.call_count, 2)
                self.assertIn('retry=status-busy attempt=2', diagnostic.getvalue())
                sleep.assert_called_once_with(.5)
        with patch.object(gate.time, 'sleep'), patch.object(gate.subprocess, 'check_output',
                side_effect=busy) as status, patch.object(gate.sys, 'stderr', io.StringIO()):
            with self.assertRaisesRegex(gate.GateError, '^status-busy$'):
                gate.read_status(ROOT)
            self.assertEqual(status.call_count, 4)

    def test_slow_status_still_requires_a_valid_result_and_reports_elapsed_time(self):
        with patch.object(gate.time, 'monotonic', side_effect=[0, 0, 11.5]), patch.object(
                gate.subprocess, 'check_output', return_value='{}') as status, patch.object(
                gate.sys, 'stderr', new_callable=io.StringIO) as diagnostic:
            self.assertEqual(gate.read_status(ROOT), {})
            self.assertEqual(status.call_args.kwargs['timeout'], 20)
            self.assertEqual(diagnostic.getvalue(), 'anyT gate: slow=status elapsed_ms=11500\n')

    def test_status_errors_are_sanitized_without_retry(self):
        for error, code in (
            (subprocess.CalledProcessError(1, ['fixture'], stderr='fixture-secret'), 'status-failed'),
            (subprocess.CalledProcessError(1, ['fixture'], stderr='Interrupted egress transition requires recovery'),
             'recovery-required'),
            (subprocess.TimeoutExpired(['fixture'], 8), 'status-timeout'),
            (ValueError('fixture-secret'), 'status-failed'),
        ):
            with self.subTest(code=code), patch.object(gate.subprocess, 'check_output',
                    side_effect=error) as status, patch.object(gate.sys, 'stderr', new_callable=io.StringIO) as diagnostic:
                with self.assertRaisesRegex(gate.GateError, '^' + code + '$'):
                    gate.read_status(ROOT)
                status.assert_called_once()
                self.assertEqual(diagnostic.getvalue(), '')

    def test_probe_listener_belongs_to_child(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root/'net').mkdir()
            (root/'net/tcp').write_text('0: 0100007F:ABCD 00000000:0000 0A 0 0 0 0 0 77\n')
            for pid, inode in ((11, 77), (12, 88)):
                folder = root/str(pid)/'fd'
                folder.mkdir(parents=True)
                (folder/'3').symlink_to(f'socket:[{inode}]')
            with patch.object(gate, 'Path', side_effect=lambda p: root / Path(p).relative_to('/proc')):
                self.assertTrue(gate.owns_listener(11, 0xabcd))
                self.assertFalse(gate.owns_listener(11, 0xabce))
                self.assertFalse(gate.owns_listener(12, 0xabcd))

    def exercise(self, failure=None):
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp)
            (base/'settings.json').write_text(json.dumps({'port':12031,'server_name':'home.example.invalid',
                'users':[{'name':'lab-probe','password':'fixture-secret'}]}))
            status=dict.fromkeys(('boot_persistent','policy_running','watch_running','source_current'), True)
            status['contained']=False
            def output(argv, **kwargs):
                if 'status' in argv:
                    return json.dumps({**status, 'watch_running':failure!='watch'})
                if argv[0]=='cru': return '' if failure=='cron' else '#ChannelAnyT#'
                return '-A GR_ATLS_IN -j ACCEPT\n-A GR_ATLS_IN -i lo -j ACCEPT\n-A GR_ATLS_IN -j DROP\n'
            def path(value):
                if str(value)=='/opt/etc/ghostroute-anytls': return base
                if str(value).startswith('/jffs/scripts/'):
                    hook=base/'hook';hook.write_text('channel-anytls.py');return hook
                return Path(value)
            https_calls=[]
            def run(argv, **kwargs):
                if argv[1]=='check':
                    self.assertEqual(kwargs['timeout'], 20)
                    if failure=='probe-config-timeout':
                        raise subprocess.TimeoutExpired(argv, 20)
                    if failure=='probe-config-failed':
                        raise subprocess.CalledProcessError(1, argv, stderr='fixture-secret')
                if argv[0]=='/opt/bin/curl':
                    https_calls.append(argv)
                    self.assertEqual(argv[argv.index('--noproxy')+1], '')
                    self.assertTrue(argv[argv.index('--proxy')+1].startswith('socks5h://127.0.0.1:'))
                    if failure=='https-timeout':
                        raise subprocess.CalledProcessError(28, argv)
                if (failure=='firewall' and argv[0]=='iptables') or (failure=='https' and argv[0]=='/opt/bin/curl'):
                    raise subprocess.CalledProcessError(1, argv)
                return MagicMock(returncode=0)
            proc=MagicMock();proc.poll.return_value=1 if failure=='probe-exited' else None
            connect = MagicMock(side_effect=OSError() if failure=='probe-start-timeout' else None)
            with patch.object(gate,'Path',side_effect=path), patch.object(gate.subprocess,'check_output',side_effect=output), \
                 patch.object(gate.subprocess,'run',side_effect=run), patch.object(gate.subprocess,'Popen',return_value=proc), \
                 patch.object(gate.socket,'create_connection',connect), patch('builtins.print'), \
                 patch.object(gate, 'owns_listener', return_value=failure!='probe-listener-mismatch'), \
                 patch.object(gate.time,'monotonic',side_effect=range(100)), patch.object(gate.time,'sleep'):
                if failure:
                    code = {'watch':'service-not-ready', 'cron':'cron-missing', 'firewall':'firewall-check-failed',
                            'https':'https-failed'}.get(failure, failure)
                    with self.assertRaisesRegex(gate.GateError, '^' + code + '$'): gate.run()
                else: gate.run()
            self.assertEqual(len(https_calls), 1 if failure in (None, 'https', 'https-timeout') else 0)
            if failure not in ('watch','cron','firewall','probe-config-timeout','probe-config-failed'):
                proc.terminate.assert_called_once()
                proc.wait.assert_called_once()
    def test_authenticated_success_and_cleanup(self): self.exercise()
    def test_failures_block_and_probe_is_cleaned(self):
        for failure in ('watch','cron','firewall','https','https-timeout','probe-start-timeout',
                        'probe-config-failed','probe-config-timeout','probe-exited','probe-listener-mismatch'):
            with self.subTest(failure=failure): self.exercise(failure)


if __name__=='__main__': unittest.main()
