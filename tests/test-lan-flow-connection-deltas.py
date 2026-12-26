#!/usr/bin/env python3
"""Exercise the router's actual awk stages with connection turnover fixtures."""
import re,shutil,subprocess,tempfile,unittest
from pathlib import Path

SOURCE=(Path(__file__).resolve().parents[1]/'modules/traffic-observatory/router/lan-flow-facts-snapshot').read_text()
PARSE=re.search(r"awk -v max_rows=.*?'\n(.*?)\n' \"\$TMP_LAN\" \"\$TMP_CONNTRACK\"",SOURCE,re.S).group(1)
DELTA=re.search(r"awk -F'\|' -v ids=.*?'\n(.*?)\n' \"\$previous_input\" \"\$TMP_CURRENT\"",SOURCE,re.S).group(1)

class ConnectionDeltas(unittest.TestCase):
    def snapshot(self,connections,maximum=1200):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);lan=root/'lan';track=root/'conntrack'
            lan.write_text('192.0.2.10\n')
            track.write_text(''.join(f'tcp 6 100 ESTABLISHED src=192.0.2.10 dst=198.51.100.20 sport={port} dport=443 packets=1 bytes={up} src=198.51.100.20 dst=192.0.2.10 sport=443 dport={port} packets=1 bytes={down}\n' for port,up,down in connections))
            return subprocess.check_output(['awk','-v',f'max_facts={maximum}',PARSE,str(lan),str(track)],text=True)

    def deltas(self,previous,current):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);a=root/'previous';b=root/'current';a.write_text(previous);b.write_text(current)
            result=subprocess.check_output(['awk',"-F|",'-v','max_facts=1200',DELTA,str(a),str(b)],text=True)
            return [line.split('|') for line in result.splitlines()]

    def test_closed_connection_does_not_replay_survivor_lifetime_bytes(self):
        previous=self.snapshot([(10001,1000,10000),(10002,500,5000)])
        current=self.snapshot([(10001,1100,10500)])
        rows=self.deltas(previous,current)
        self.assertEqual(len(rows),1)
        self.assertEqual(rows[0][4:7],['100','500','600'])

    def test_new_tuple_is_a_baseline_then_only_its_increment_is_counted(self):
        previous=self.snapshot([(10001,100,1000)])
        current=self.snapshot([(10001,110,1100),(10002,500,5000)])
        self.assertEqual(self.deltas(previous,current)[0][6],'110')
        following=self.snapshot([(10001,120,1200),(10002,520,5500)])
        self.assertEqual(self.deltas(current,following)[0][6],'630')

    def test_reset_and_reappearance_never_replay_lifetime_bytes(self):
        initial=self.snapshot([(10001,1000,10000)])
        reset=self.snapshot([(10001,10,100)])
        self.assertEqual(self.deltas(initial,reset),[])
        self.assertEqual(self.deltas(reset,self.snapshot([(10001,20,200)]))[0][6],'110')
        absent=self.snapshot([(10002,10,100)])
        self.assertEqual(self.deltas(absent,initial),[])

    def test_legacy_aggregate_baseline_initializes_without_replay(self):
        legacy='192.0.2.10|198.51.100.20|443|tcp|1000|10000|2|ESTABLISHED\n'
        self.assertEqual(self.deltas(legacy,self.snapshot([(10001,1000,10000)])),[])

    def test_large_counters_and_fact_limit_do_not_truncate_connection_baselines(self):
        previous=self.snapshot([(10001,5*1024**3,10*1024**3)])
        current=self.snapshot([(10001,5*1024**3+123,10*1024**3+456)])
        self.assertEqual(self.deltas(previous,current)[0][6],'579')
        baseline=self.snapshot([(10000+i,10,100) for i in range(5)],maximum=1)
        self.assertEqual(len(baseline.splitlines()),5)

class SamplerWindow(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.ram = self.root / 'ram'
        self.facts = self.ram / 'lan-flow-facts.tsv'
        self.baseline = self.ram / 'lan-flow-facts.prev'
        self.status = self.ram / 'lan-flow-facts.status'
        self.memory = self.root / 'meminfo'
        self.memory.write_text('MemAvailable: 262144 kB\n')
        (self.root / 'acct').write_text('1\n')
        (self.root / 'leases').write_text('0 ignored 192.0.2.10\n')
        self.script = self.root / 'sampler'
        self.script.write_text(SOURCE.replace('/tmp/ghostroute-lan-flow', str(self.ram))
                               .replace('/proc/sys/kernel/random/boot_id', str(self.root / 'boot'))
                               .replace('/proc/uptime', str(self.root / 'uptime'))
                               .replace('owner=0', f'owner={self.root.stat().st_uid}')
                               .replace('/var/lib/misc/dnsmasq.leases', str(self.root / 'leases'))
                               .replace('/proc/sys/net/netfilter/nf_conntrack_acct', str(self.root / 'acct'))
                               .replace('/proc/meminfo', str(self.memory)))
        self.env = {'PATH': f'{self.root}:/usr/bin:/bin', 'GHOSTROUTE_LAN_FLOW_MAX_LOAD_X100': '999999'}
        self.stub('conntrack', 'cat "$FIXTURE"\nexit "${READ_EXIT:-0}"')
        self.stub('ipset', 'exit 1')
        self.stub('mktemp', 'exit 127')
        self.stub('id', 'exit 127')
        self.stub('mv', '''
            case "$2" in
              */lan-flow-facts.pending/"$FAIL_MOVE") exit 1 ;;
            esac
            PATH=/usr/bin:/bin exec mv "$@"''')

    def stub(self, name, body):
        script = self.root / name
        script.write_text('#!/bin/sh\n' + body + '\n')
        script.chmod(0o700)

    def sample(self, size, error=False, **settings):
        fixture = self.root / 'fixture'
        fixture.write_text(f'tcp 6 100 ESTABLISHED src=192.0.2.10 dst=198.51.100.20 '
                           f'sport=10001 dport=443 bytes={size} src=198.51.100.20 '
                           'dst=192.0.2.10 sport=443 dport=10001 bytes=900\n')
        result = subprocess.run(['sh', str(self.script)], text=True, capture_output=True,
                                env=dict(self.env, FIXTURE=str(fixture), **settings))
        self.assertEqual(result.returncode, int(error), result.stderr)

    def totals(self):
        rows = [line.split('|') for line in self.facts.read_text().splitlines()]
        self.assertTrue(all(len(row) == 21 and row[20].startswith('i1:') for row in rows))
        return [int(row[8]) for row in rows]

    def test_busy_intervals_preserve_parallel_groups_up_to_the_bounded_limit(self):
        fixture = self.root / 'busy'
        def poll(count, size):
            with fixture.open('w') as stream:
                for port in range(10000, 10000 + count):
                    stream.write(f'tcp 6 90 ESTABLISHED src=192.0.2.10 dst=198.51.100.20 '
                                 f'sport=10001 dport={port} bytes={size} src=198.51.100.20 '
                                 f'dst=192.0.2.10 sport={port} dport=10001 bytes=900\n')
            subprocess.run(['sh', self.script], env=dict(self.env, FIXTURE=str(fixture)),
                           check=True, timeout=15)

        poll(1500, 1000)
        poll(1500, 1030)
        self.assertEqual(self.totals(), [30] * 1500)
        self.assertIn('dropped_groups=0|dropped_bytes=0', self.status.read_text())
        poll(2401, 1030)
        poll(2401, 1040)
        self.assertEqual(self.totals()[1500:], [10] * 2400)
        self.assertIn('dropped_groups=1|dropped_bytes=10', self.status.read_text())
        poll(2401, 1040)
        self.assertIn('no_new_deltas', self.status.read_text())

    def test_busy_polls_bound_policy_lookups_without_discarding_traffic(self):
        self.script.write_text(self.script.read_text().replace('MAX_ROUTE_IPS=1200', 'MAX_ROUTE_IPS=2'))
        self.stub('ipset', f'[ "$1" != save ] || {{ echo "create GR_A_FULL_VPS hash:ip family inet"; exit 0; }}\necho "$3" >> "{self.root}/lookups"\nexit 1')
        fixture = self.root / 'peers'
        for step in (0, 1):
            with fixture.open('w') as stream:
                for i in range(1, 4):
                    peer = f'198.51.100.{i}'
                    stream.write(f'tcp 6 90 ESTABLISHED src=192.0.2.10 dst={peer} '
                                 f'sport=10001 dport=443 bytes={500 + i * step} src={peer} '
                                 f'dst=192.0.2.10 sport=443 dport=10001 bytes=900\n')
            subprocess.run(['sh', self.script], env=dict(self.env, FIXTURE=str(fixture)),
                           check=True, timeout=15)
        self.assertEqual(self.totals(), [3, 2, 1])
        self.assertEqual((self.root / 'lookups').read_text().splitlines(),
                         ['198.51.100.3'] * 2 + ['198.51.100.2'] * 2)
        last = self.facts.read_text().splitlines()[-1].split('|')
        self.assertEqual((last[5], last[14:17]), ('Unknown', ['none', 'lookup_limit', '']))

    def test_cold_boot_and_quiet_window(self):
        self.sample(1000)
        self.assertEqual(self.ram.stat().st_mode & 0o777, 0o700)
        self.assertTrue(self.baseline.exists())
        self.assertIn('baseline_initialized', self.status.read_text())
        self.assertFalse(self.facts.exists())
        self.sample(1010)
        self.assertEqual(self.totals(), [10])
        self.assertEqual(self.facts.stat().st_mode & 0o777, 0o600)
        previous = self.facts.stat().st_mtime_ns
        self.sample(1010)
        self.assertEqual(self.facts.stat().st_mtime_ns, previous)
        self.assertIn('no_new_deltas', self.status.read_text())
        shutil.rmtree(self.ram)
        self.sample(300000)
        self.assertFalse(self.facts.exists())
        self.sample(300001)
        self.assertEqual(self.totals(), [1])

    def test_parallel_groups_share_ipset_results_for_one_tick_only(self):
        self.stub('conntrack', '''
            cat "$FIXTURE"
            sed 's/dport=443/dport=80/' "$FIXTURE"''')
        self.stub('ipset', '''
            [ "$1" != save ] || { echo "create GR_A_FULL_VPS hash:ip family inet"; exit 0; }
            echo "$2" >> "$FIXTURE.lookups"
            [ "$2" = "$MATCH" ]''')
        self.sample(1000)
        self.sample(1010, MATCH="STEALTH_DOMAINS")
        self.sample(1020, MATCH="VPN_STATIC_NETS")
        self.assertEqual(self.totals(), [10] * 4)
        self.assertEqual((self.root / "fixture.lookups").read_text().splitlines(),
                         ["STEALTH_DOMAINS", "STEALTH_DOMAINS", "VPN_STATIC_NETS"])
        rows = [line.split("|") for line in self.facts.read_text().splitlines()]
        self.assertEqual([row[16] for row in rows], ["STEALTH_DOMAINS"]*2 + ["VPN_STATIC_NETS"]*2)

    def test_source_policy_and_protocol_are_independent_of_cached_peer(self):
        (self.root/'leases').write_text('0 ignored 192.0.2.10\n0 ignored 192.0.2.11\n')
        self.stub('ipset', '''
            if [ "$1" = save ] && [ "$2" = GR_A_FULL_VPS ]; then
              echo "create GR_A_FULL_VPS hash:ip family inet"
              echo "add GR_A_FULL_VPS 192.0.2.11"
              exit "${FAIL_SET:-0}"
            fi
            echo "$3" >> "$FIXTURE.lookups"
            [ "$2" = STEALTH_DOMAINS ] && [ "$3" = 198.51.100.20 ]''')
        source = self.root/'peers'
        for step in (0, 1, 2):
            rows = []
            for client in ('192.0.2.10', '192.0.2.11'):
                for proto, port, remote in [('tcp', 443, 20), ('udp', 443, 20), ('udp', 5000, 20),
                                            ('tcp', 80, 21), ('udp', 5000, 22), ('udp', 53, 23)]:
                    rows.append(f'{proto} 17 90 src={client} dst=198.51.100.{remote} sport=20000 '
                                f'dport={port} bytes={500+step} src=198.51.100.{remote} dst={client} '
                                f'sport={port} dport=20000 bytes={800+2*step}\n')
            source.write_text(''.join(rows))
            subprocess.run(['sh', self.script], env=dict(self.env, FIXTURE=str(source),
                           FAIL_SET='1' if step == 2 else '0'), check=True)
        self.assertEqual(self.totals(), [3] * 24)
        rows = [line.split('|') for line in self.facts.read_text().splitlines()]
        for row in rows[:12]:
            if row[1] == '192.0.2.11':
                self.assertEqual([row[5], *row[14:17]], ['VPS', 'ipset', 'selected_full_vps', 'GR_A_FULL_VPS'])
            elif row[4] == 'tcp':
                self.assertEqual(row[5], 'VPS' if row[3] == '443' else 'Direct')
            elif row[3] == '443':
                self.assertEqual([row[5], *row[14:16]], ['Unknown', 'none', 'managed_udp_drop'])
            else:
                self.assertEqual(row[5], 'Unknown' if row[3] == '53' else 'Direct')
        self.assertTrue(all(row[5] == 'Unknown' for row in rows[12:]))
        self.assertNotIn('198.51.100.22', (self.root/'peers.lookups').read_text())

    def test_incoming_packets_do_not_inherit_the_selected_device_egress(self):
        self.stub('ipset', '''
            echo "create GR_A_FULL_VPS hash:ip family inet"
            echo "add GR_A_FULL_VPS 192.0.2.10"''')
        self.stub('conntrack', '''
            sed 's/192.0.2.10/peer/g;s/198.51.100.20/192.0.2.10/g;s/peer/198.51.100.20/g' "$FIXTURE"''')
        self.sample(1000)
        self.sample(1010)
        row = self.facts.read_text().strip().split('|')
        self.assertEqual(row[5:9], ['Unknown', '0', '10', '10'])
        self.assertEqual(row[14:16], ['none', 'inbound'])
        self.assertEqual(row[19], 'ESTABLISHED')

    def test_partial_reads_and_low_memory_preserve_history_and_baseline(self):
        self.sample(1000)
        self.sample(1010)
        baseline = self.baseline.read_bytes()
        self.sample(1020, error=True, READ_EXIT='1')
        self.assertIn('partial|reason=conntrack_failed', self.status.read_text())
        self.memory.write_text('MemAvailable: 1024 kB\n')
        self.sample(1030)
        self.assertIn('partial|reason=memory_low', self.status.read_text())
        self.assertEqual(self.totals(), [10])
        self.assertEqual(self.baseline.read_bytes(), baseline)
        self.memory.write_text('MemFree: 131072 kB\n')
        self.sample(1040)
        self.assertEqual(self.totals(), [10, 30])

    def test_dns_anchor_requires_uninterrupted_kernel_identity(self):
        import time

        # The real shell and awk paths run here. Only the kernel dump is a stub.
        helper = self.root / 'lan-flow-events.py'
        helper.touch()
        self.stub('identity-reader', '''
            [ "$5" = "--identities" ] || exit 1
            printf '192.0.2.10|198.51.100.20|443|tcp|10001|%s\\n' "$IDENTITY"
            exit "${DUMP_EXIT:-0}"''')
        self.script.write_text(self.script.read_text().replace('/opt/bin/python3', str(self.root / 'identity-reader')))
        self.sample(100)
        event = self.ram / 'lan-flow-facts.events'
        born = int(time.time())
        self.baseline.write_text(self.baseline.read_text().replace('10001', '10002'))
        initial = self.baseline.read_text()
        # A parallel socket that stays idle is still part of the baseline.
        (self.root / 'fixture.idle').write_text((self.root / 'fixture').read_text().replace('10001', '10002'))
        self.stub('conntrack', 'cat "$FIXTURE" "$FIXTURE.idle"')

        def handoff(new=False):
            now = int(time.time())
            value = f"{self.baseline.stat().st_ino}|{born}|{now}|{time.strftime('%Y-%m-%d')}\n"
            if new:
                value += f'192.0.2.10|198.51.100.20|443|tcp|10001|open|000000aa|{born}\n'
                value += '192.0.2.10|198.51.100.20|443|tcp|10003|0|0\n'
            event.write_text(value)

        def latest():
            return self.facts.read_text().splitlines()[-1].split('|')

        handoff(True)
        self.sample(200, IDENTITY='000000aa')
        self.assertEqual(latest()[20:-1], [str(born)])
        self.assertEqual(latest()[8:10], ['1100', '1'])
        self.assertNotIn('000000aa', self.facts.read_text())
        baseline = self.baseline.read_text()
        handoff()
        self.sample(230, IDENTITY='000000aa')
        self.assertEqual(latest()[20:-1], [str(born)])
        self.assertEqual(latest()[8:10], ['30', '1'])
        self.assertEqual(len(self.baseline.read_text().splitlines()), 2)

        # A positive conflict with either a witnessed NEW or a prior anchor
        # disqualifies this interval even when both counters have grown.
        for new, previous in [(True, initial), (False, baseline)]:
            self.baseline.write_text(previous)
            handoff(new)
            before = self.facts.read_bytes()
            self.sample(240, IDENTITY='000000ab')
            self.assertEqual(self.facts.read_bytes(), before)
            self.assertNotIn(f'|{born}|', self.baseline.read_text())
            handoff()
            self.sample(247, IDENTITY='000000ab')
            self.assertEqual(latest()[20:-1], [])
            self.assertEqual(latest()[8], '7')

        # An incomplete dump or a missed poll only loses the optional anchor.
        for identity, code, present in [('000000ab', '1', True), ('000000aa', '0', False)]:
            self.baseline.write_text(baseline)
            if present:
                handoff()
            self.sample(240, IDENTITY=identity, DUMP_EXIT=code)
            self.assertEqual(latest()[20:-1], [])
            self.assertEqual(latest()[8], '40')
            self.assertNotIn(f'|{born}|', self.baseline.read_text())
        self.baseline.write_text(baseline)
        handoff()
        self.sample(10, IDENTITY='000000aa')
        self.assertNotIn(f'|{born}|', self.baseline.read_text())

    def test_pending_pair_completes_without_duplicate_increments(self):
        self.sample(1000)
        self.sample(1010)
        self.sample(1030, error=True, FAIL_MOVE='window')
        self.assertIn('partial|reason=publish_failed', self.status.read_text())
        self.assertEqual(self.totals(), [10])
        self.sample(1040)
        self.assertEqual(self.totals(), [10, 20, 10])
        self.sample(1060, error=True, FAIL_MOVE='current')
        self.assertIn('partial|reason=publish_failed', self.status.read_text())
        self.sample(1070)
        self.assertEqual(self.totals(), [10, 20, 10, 20, 10])
        self.assertFalse((self.ram / 'lan-flow-facts.pending').exists())

    def test_row_and_byte_limits_evict_only_complete_old_rows(self):
        self.script.write_text(self.script.read_text().replace('MAX_HISTORY=50000', 'MAX_HISTORY=2'))
        self.stub('date', '''case "$1" in
            +%s) echo 1800000000 ;;
            *) echo "2026-01-01T00:0${STEP:-4}:00+0000|1800000000" ;;
        esac''')
        for step, size in enumerate((1000, 1001, 1003, 1006)):
            self.sample(size, STEP=str(step))
        self.assertEqual(self.totals(), [2, 3])
        cap = len(self.facts.read_bytes()) - 1
        self.script.write_text(self.script.read_text().replace('MAX_BYTES=12582912', f'MAX_BYTES={cap}'))
        self.sample(1010)
        self.assertEqual(self.totals(), [4])
        self.assertLessEqual(self.facts.stat().st_size, cap)
        self.script.write_text(self.script.read_text().replace(f'MAX_BYTES={cap}', 'MAX_BYTES=1'))
        self.sample(1015, error=True)
        self.assertIn('partial|reason=history_limit', self.status.read_text())
        self.assertEqual(self.totals(), [4])

    def test_reject_insecure_directory_and_symlink(self):
        self.ram.mkdir()
        self.ram.chmod(0o755)
        self.sample(1000, error=True)
        self.assertFalse(self.baseline.exists())
        self.ram.chmod(0o700)
        old = self.root / 'old'
        old.write_text('untouched\n')
        self.facts.symlink_to(old)
        self.sample(1001, error=True)
        self.assertEqual(old.read_text(), 'untouched\n')
        self.assertFalse(self.baseline.exists())

    def test_explicit_file_override_is_self_contained(self):
        fixture = self.root / 'other' / 'custom.tsv'
        self.env['GHOSTROUTE_LAN_FLOW_FACTS_FILE'] = str(fixture)
        self.sample(1000)
        self.sample(1020)
        self.assertEqual(fixture.read_text().split('|')[8], '20')
        self.assertFalse(self.ram.exists())

if __name__=='__main__':unittest.main()
