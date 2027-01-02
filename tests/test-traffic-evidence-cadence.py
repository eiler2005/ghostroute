#!/usr/bin/env python3
"""Evidence cadence and read-only sampler boundaries, independent of production."""
from pathlib import Path
import os,subprocess,tempfile,unittest
ROOT=Path(__file__).resolve().parents[1]
R=ROOT/'modules/traffic-observatory/router'

class CadenceTests(unittest.TestCase):
    def test_router_deployments_install_evidence_dependencies(self):
        import yaml
        def copies(tasks):
            installed = set()
            for task in tasks:
                copy = task.get('ansible.builtin.copy', {})
                if copy.get('src') != '{{ playbook_dir }}/../../modules/traffic-observatory/router/{{ item }}':
                    continue
                self.assertEqual(copy.get('dest'), '/jffs/scripts/{{ item }}')
                self.assertEqual(copy.get('mode'), '0755')
                installed.update(task['loop'])
            return installed

        role = copies(yaml.safe_load((ROOT/'ansible/roles/stealth_routing/tasks/main.yml').read_text()))
        plays = yaml.safe_load((ROOT/'ansible/playbooks/20-stealth-router.yml').read_text())
        full = copies(next(play['post_tasks'] for play in plays if 'stealth_routing' in play.get('roles', [])))
        deploy = (ROOT/'deploy.sh').read_text().replace('\\\n  ', '')
        accounting = {'lan-traffic-accounting-refresh', 'lan-device-counters-snapshot'}
        self.assertTrue(role.isdisjoint(accounting))
        for name in ('cron-traffic-evidence', 'traffic-evidence-lib', 'dns-query-snapshot',
                     'sing-box-route-evidence-snapshot', 'lan-flow-events.py', 'lan-flow-hosts.py', 'lan-quic-initial.py', 'lan-dns-answers.py', 'lan-flow-facts-snapshot',
                     'traffic-rollup-lib', 'traffic-rollup-snapshot', 'traffic-rollup-export',
                     *sorted(accounting)):
            with self.subTest(script=name):
                self.assertTrue((R/name).is_file())
                self.assertIn(name, full if name in accounting else role)
                source = f'"${{PROJECT_ROOT}}/modules/traffic-observatory/router/{name}"'
                self.assertTrue(f'require_local_file {source}' in deploy)
                self.assertTrue(f'upload_file {source} "${{REMOTE_STAGE}}/scripts/{name}"' in deploy)
                self.assertTrue(f'install_fully_managed_script "$REMOTE_STAGE/scripts/{name}" /jffs/scripts/{name}\n' in deploy)

    def test_install_guarded_cron_before_optional_readers(self):
        import yaml
        role = yaml.safe_load((ROOT/'ansible/roles/stealth_routing/tasks/main.yml').read_text())
        scripts = [item for task in role if task.get('ansible.builtin.copy', {}).get('src') ==
                   '{{ playbook_dir }}/../../modules/traffic-observatory/router/{{ item }}'
                   for item in task['loop']]
        deploy = (ROOT/'deploy.sh').read_text().replace('\\\n  ', '')
        def position(name):
            return deploy.index(f'install_fully_managed_script "$REMOTE_STAGE/scripts/{name}" ')
        for reader in ('lan-flow-hosts.py', 'lan-dns-answers.py'):
            self.assertLess(scripts.index('cron-traffic-evidence'), scripts.index(reader))
            self.assertLess(position('cron-traffic-evidence'), position(reader))

    def test_counter_readers_do_not_invoke_accounting_maintenance(self):
        for name in ['lan-device-counters-snapshot','mobile-reality-counters-snapshot']:
            with self.subTest(reader=name), tempfile.TemporaryDirectory() as d:
                folder=Path(d); calls=folder/'mutations'
                for owner in ['lan-traffic-accounting-refresh','mobile-reality-accounting-refresh']:
                    stub=folder/owner
                    stub.write_text('#!/bin/sh\necho mutation >> "'+str(calls)+'"\n')
                    stub.chmod(0o755)
                save=folder/'iptables-save'
                save.write_text('#!/bin/sh\necho "[1:9000000000] -A RC_MOBILE_REALITY_IN -s 192.0.2.10/32 -j RETURN"\n')
                save.chmod(0o755)
                reader=folder/name
                reader.write_text((R/name).read_text().replace('/jffs/scripts/',str(folder)+'/'))
                subprocess.run(['sh',str(reader)],check=True,capture_output=True,
                    env=dict(os.environ,PATH=str(folder)+':'+os.environ['PATH'],SINGBOX_LOG=str(folder/'absent.log')))
                self.assertFalse(calls.exists(),'reading counters must not install or refresh firewall rules')
    def test_repeated_route_log_does_not_consume_retention_with_duplicates(self):
        with tempfile.TemporaryDirectory() as d:
            folder=Path(d);log=folder/'sing-box.log'
            log.write_text('+0300 2026-11-17 09:00:00 INFO [123 0ms] outbound/vless[reality-out]: outbound connection to example.invalid:443\n')
            env={'PATH':'/usr/bin:/bin','GHOSTROUTE_TRAFFIC_STATE_DIR':d,'SINGBOX_LOG_PATH':str(log)}
            subprocess.run(['sh',str(R/'sing-box-route-evidence-snapshot')],check=True,env=env)
            before=(folder/'sing-box-route-evidence.tsv').stat().st_mtime_ns
            subprocess.run(['sh',str(R/'sing-box-route-evidence-snapshot')],check=True,env=env)
            self.assertEqual((folder/'sing-box-route-evidence.tsv').stat().st_mtime_ns,before,'quiet polls must not rewrite retained history')
            rows=(folder/'sing-box-route-evidence.tsv').read_text().splitlines()
            self.assertEqual(len(rows),1)
            self.assertTrue(rows[0].startswith('2026-11-17T09:00:00+0300|123|'))
    def test_maintenance_does_not_repeat_the_five_minute_sample(self):
        job = (R/'cron-traffic-snapshot').read_text()
        self.assertIn('traffic-rollup-snapshot', job)
        for name in ('lan-flow-facts-snapshot', 'lan-flow-events.py', 'dns-query-snapshot',
                     'sing-box-route-evidence-snapshot'):
            self.assertNotIn(name, job)
    def test_frequent_job_only_runs_evidence_readers(self):
        with tempfile.TemporaryDirectory() as d:
            folder=Path(d);job=folder/'cron-traffic-evidence';job.write_text((R/job.name).read_text())
            expected=['dns-query-snapshot','lan-flow-facts-snapshot','sing-box-route-evidence-snapshot']
            for name in expected+['lan-traffic-accounting-refresh','mobile-reality-accounting-refresh']:
                p=folder/name;p.write_text('#!/bin/sh\necho '+name+' >> "'+str(folder/'calls')+'"\n');p.chmod(0o755)
            subprocess.run(['sh',str(job)],check=True)
            self.assertEqual((folder/'calls').read_text().splitlines(),expected)
    def test_optional_observers_leave_headroom_after_a_successful_poll(self):
        with tempfile.TemporaryDirectory() as d:
            folder = Path(d)
            script = (R / 'cron-traffic-evidence').read_text()
            start = script.index('observer_capacity()')
            guard = script[start:script.index('\n}', start) + 2]
            self.assertIn('[ ! -e "$state/events.disabled" ] && observer_capacity &&', script)
            guard = guard.replace('/proc/', d + '/') + '\nobserver_capacity\n'
            for memory, load, ok in [
                ('131072', '6.00 6.00', True), ('131071', '0.20 0.30', False),
                ('200000', '0.10 6.01', False), ('200000', '6.01 0.10', False),
                ('unknown', '0.10 0.10', False), ('200000', '', False),
            ]:
                (folder / 'meminfo').write_text(f'MemAvailable: {memory} kB\n')
                (folder / 'loadavg').write_text(load + '\n')
                self.assertEqual(subprocess.run(['sh', '-c', guard]).returncode == 0, ok)

    def test_persistent_dns_opt_in_survives_reboot_and_never_starts_hosts(self):
        for case in ('enabled', 'absent', 'wrong', 'symlink', 'trial', 'dns.disabled',
                     'hosts.disabled', 'events.disabled', 'low_ram', 'old_reader',
                     'old_consumer', 'failed_poll', 'no_launch_after_window',
                     'before_admission', 'at_admission', 'recovered', 'removed'):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as d:
                folder = Path(d)
                calls = folder / 'calls'
                state = folder / 'state'
                mode = folder / 'mode'
                if case != 'absent':
                    mode.write_text("dns\nextra\n" if case == 'wrong' else "dns\n")
                    if case == 'symlink':
                        mode.rename(folder / 'other')
                        mode.symlink_to(folder / 'other')
                if case == 'trial':
                    (folder / 'trial').mkdir()
                (folder / 'loadavg').write_text('0.50 0.40\n')
                ram = {'low_ram': 170000, 'before_admission': 204799, 'at_admission': 204800,
                       'recovered': 190000, 'removed': 190000}.get(case, 240000)
                (folder / 'meminfo').write_text(f'MemAvailable: {ram} kB\n')
                py = folder / 'python'
                py.write_text('#!/bin/sh\nprintf "%s %s %s [%s]\\n" "${4##*/}" "$5" "$GHOSTROUTE_EVIDENCE_DEADLINE" "$GHOSTROUTE_DNS_PREFLIGHT" >> "' + str(calls) + '"\n')
                py.chmod(0o700)
                for script, tag in [('lan-flow-events.py', 'guarded-dns-consumer-v1'),
                                    ('lan-dns-answers.py', 'guarded-dns-v1'), ('lan-flow-hosts.py', '')]:
                    if (case, script) in [('old_reader', 'lan-dns-answers.py'), ('old_consumer', 'lan-flow-events.py')]:
                        tag = ''
                    (folder / script).write_text('# ' + tag + '\n')
                job = folder / 'cron-traffic-evidence'
                source = (R / job.name).read_text().replace('/proc/', d + '/')
                for path, target in [('/tmp/ghostroute-lan-flow', state), ('/opt/bin/python3', py),
                                     ('/jffs/configs/traffic-name-observer', mode),
                                     ('/tmp/ghostroute-name-trial', folder / 'trial')]:
                    source = source.replace(path, str(target))
                # Delayed polls may still start the ordinary event reader.
                recovery = f'echo "MemAvailable: 215040 kB" > "{folder / "meminfo"}"'
                if case == 'removed':
                    recovery += f'; rm "{mode}"'
                source = source.replace('sleep 3\n', (recovery if case in ('recovered', 'removed') else ':') + '\n')
                job.write_text(source.replace('date +%s', 'echo 1800000090' if case == 'no_launch_after_window'
                                               else 'echo 1800000062'))
                sampler = folder / 'lan-flow-facts-snapshot'
                sampler.write_text('#!/bin/sh\necho "|reason=sampled|" > "' + str(state / 'lan-flow-facts.status')
                                   + '"\nexit ' + ('1' if case == 'failed_poll' else '0') + '\n')
                sampler.chmod(0o700)
                for cycle in range(2 if case == 'enabled' else 1):
                    if cycle:
                        (state / 'lan-flow-facts.status').unlink()
                        state.rmdir()
                    state.mkdir()
                    if case.endswith('.disabled'):
                        (state / case).touch()
                    calls.write_text('')
                    subprocess.run(['sh', '-c', '. "$0"; wait', str(job)], check=True,
                                   timeout=5, capture_output=True)
                    expected = [] if case in ('events.disabled', 'failed_poll') else ['lan-flow-events.py  1800000355 []']
                    if case in ('enabled', 'at_admission', 'recovered'):
                        checked = 215040 if case == 'recovered' else ram
                        expected.append(f'lan-dns-answers.py --guarded 1800000353 [1800000062:{checked}]')
                    self.assertCountEqual(calls.read_text().splitlines(), expected)
        self.assertIn('# guarded-dns-v1\n', (R / 'lan-dns-answers.py').read_text())
        self.assertIn('# guarded-dns-consumer-v1\n', (R / 'lan-flow-events.py').read_text())

    def test_dns_backlog_advances_only_under_budget_without_replay(self):
        for load, expected in [('0.50 0.40', 8), ('0.50 6.10', 2)]:
            with self.subTest(load=load), tempfile.TemporaryDirectory() as d:
                folder = Path(d)
                (folder / 'meminfo').write_text('MemAvailable: 200000 kB\n')
                (folder / 'loadavg').write_text(load + '\n')
                job = folder / 'cron-traffic-evidence'
                job.write_text((R/job.name).read_text().replace('/proc/', d + '/'))
                for name in ('dns-query-snapshot', 'traffic-evidence-lib'):
                    (folder/name).write_text((R/name).read_text())
                    (folder/name).chmod(0o700)
                log = folder / 'log'
                log.write_text(''.join(f'Jan 10 09:14:00 dnsmasq[5]: query[A] a{i}.example.invalid from 192.0.2.1\n'
                                       for i in range(9)))
                env = dict(os.environ, GHOSTROUTE_TRAFFIC_STATE_DIR=d, GHOSTROUTE_DNSMASQ_LOG=str(log),
                           GHOSTROUTE_DNS_QUERY_MAX_LINES='2')
                names = lambda: [line.split('|')[2] for line in (folder/'dns-query-facts.tsv').read_text().splitlines()]
                subprocess.run(['sh', job], env=env, check=True)
                self.assertEqual(names(), [f'a{i}.example.invalid' for i in range(expected)])
                if expected == 8:
                    subprocess.run(['sh', job], env=env, check=True)
                    self.assertEqual(names(), [f'a{i}.example.invalid' for i in range(9)])
                    self.assertIn('reason=sampled', (folder/'dns-query-facts.status').read_text())

    def test_dns_catchup_stops_on_error_no_progress_or_expired_budget(self):
        for result, rows, elapsed in [(1, 1, 0), (0, 0, 0), (0, 1, 8)]:
            with self.subTest(result=result, rows=rows, elapsed=elapsed), tempfile.TemporaryDirectory() as d:
                folder = Path(d)
                (folder / 'meminfo').write_text('MemAvailable: 200000 kB\n')
                (folder / 'loadavg').write_text('0.50 0.40\n')
                job = folder / 'cron-traffic-evidence'
                job.write_text((R/job.name).read_text().replace('/proc/', d + '/')
                               .replace('slot + 8', f'slot + 8 - {elapsed}'))
                (folder/'dns-query-facts.status').write_text(f'|reason=backlog_pending|rows={rows}|\n')
                for name in ('dns-query-snapshot', 'lan-flow-facts-snapshot'):
                    reader = folder / name
                    reader.write_text(f'#!/bin/sh\necho {name} >> "{folder}/calls"\nexit {result}\n')
                    reader.chmod(0o700)
                subprocess.run(['sh', job], env=dict(os.environ, GHOSTROUTE_TRAFFIC_STATE_DIR=d), check=True)
                self.assertEqual((folder/'calls').read_text().splitlines(),
                                 ['dns-query-snapshot', 'lan-flow-facts-snapshot'])

    def test_only_a_load_skip_may_retry_once(self):
        for reason, expected in [('load_high_900', 2), ('sampled', 1), ('lock_busy', 1), ('memory_low', 1)]:
            with self.subTest(reason=reason), tempfile.TemporaryDirectory() as d:
                folder = Path(d)
                job = folder / 'cron-traffic-evidence'
                job.write_text((R/job.name).read_text().replace('/tmp/ghostroute-lan-flow', d)
                               .replace('sleep 15', ':'))
                sampler = folder / 'lan-flow-facts-snapshot'
                sampler.write_text(f"#!/bin/sh\necho poll >> {d}/calls\necho '|reason={reason}|' > {d}/lan-flow-facts.status\n")
                sampler.chmod(0o700)
                subprocess.run(['sh', str(job)], check=True)
                self.assertEqual((folder/'calls').read_text().splitlines(), ['poll'] * expected)

    def test_supervisor_registers_five_minute_evidence_separately_from_maintenance(self):
        source=(ROOT/'modules/routing-core/router/ghostroute-runtime-supervisor').read_text()
        self.assertIn('cron_set TrafficSnapshot "0 */6 * * *"',source)
        with tempfile.TemporaryDirectory() as d:
            folder = Path(d)
            for name in ('cron-traffic-evidence', 'mobile-reality-accounting-refresh',
                         'isolated-channel-snapshot.py', 'enabled'):
                (folder / name).touch(mode=0o700)
            cru = folder / 'cru'
            cru.write_text('#!/bin/sh\nprintf "%s\\n" "$*"\n')
            cru.chmod(0o700)
            supervisor = folder / 'supervisor'
            supervisor.write_text(source.replace('/jffs/scripts/', d + '/')
                                  .replace('/opt/etc/ghostroute-observability/', d + '/')
                                  .replace('LOCKDIR=/tmp/', 'LOCKDIR=' + d + '/'))
            result = subprocess.run(
                ['sh', str(supervisor), 'traffic-crons'], check=True, capture_output=True,
                text=True, env={'PATH': d + ':/usr/bin:/bin'},
            )
            changes = [line.split()[:3] for line in result.stdout.splitlines()]
            self.assertEqual(changes, [
                ['d', 'TrafficEvidence'], ['a', 'TrafficEvidence', '1-59/5'],
                ['d', 'MobileRealityCounters'], ['a', 'MobileRealityCounters', '3-59/5'],
                ['d', 'IsolatedChannelCounters'], ['a', 'IsolatedChannelCounters', '4-59/5'],
            ])
    def test_disabled_kernel_accounting_is_reported_without_enabling_it(self):
        with tempfile.TemporaryDirectory() as d:
            folder=Path(d);acct=folder/'acct';acct.write_text('0\n')
            source=(R/'lan-flow-facts-snapshot').read_text().replace('ACCT_SYSCTL="/proc/sys/net/netfilter/nf_conntrack_acct"','ACCT_SYSCTL="'+str(acct)+'"')
            p=folder/'sampler';p.write_text(source)
            subprocess.run(['sh',str(p)],check=True,env={'PATH':'/usr/bin:/bin','GHOSTROUTE_TRAFFIC_STATE_DIR':d,'GHOSTROUTE_LAN_FLOW_MAX_LOAD_X100':'999999'})
            self.assertEqual(acct.read_text(),'0\n')
            self.assertIn('accounting_disabled',(folder/'lan-flow-facts.status').read_text())
    def test_full_timeout_includes_fetch_and_rebuild(self):
        console = ROOT/'modules/ghostroute-console'
        settings = [
            ('vps/deploy-readonly.yml', 'GHOSTROUTE_COLLECT_TIMEOUT_SECONDS=2100'),
            ('vps/docker-compose.yml', 'GHOSTROUTE_COLLECT_TIMEOUT_SECONDS:-2100}'),
        ]
        for script in ('run-with-collector', 'collect-once', 'repair-aggregates', 'lib/collector-lock'):
            settings.append((f'app/scripts/{script}.mjs', 'GHOSTROUTE_COLLECT_TIMEOUT_SECONDS || 2100'))
        for path, setting in settings:
            with self.subTest(path=path):
                self.assertIn(setting, (console/path).read_text())

    def test_console_ingestion_does_not_leave_a_three_hour_night_gap(self):
        import re
        app=ROOT/'modules/ghostroute-console/app/scripts/run-with-collector.mjs'
        source=app.read_text()
        for setting in ['DAY','NIGHT']:
            line=next(line for line in source.splitlines() if 'GHOSTROUTE_COLLECT_'+setting+'_INTERVAL_SECONDS' in line)
            fallback=int(re.search(r'\|\| (\d+)\)',line).group(1))
            self.assertLessEqual(fallback,900,'detail polling must fit the router retention envelope')

if __name__=='__main__':unittest.main()
