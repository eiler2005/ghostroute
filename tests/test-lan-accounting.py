#!/usr/bin/env python3
"""Exercise the router accounting owner against an isolated mangle table."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


OWNER = Path(__file__).resolve().parents[1] / 'modules/traffic-observatory/router/lan-traffic-accounting-refresh'
READER = OWNER.with_name('lan-device-counters-snapshot')
SETS = ('VPN_STATIC_NETS', 'STEALTH_DOMAINS')
OUT = 'RC_LAN_REALITY_OUT'
IN = 'RC_LAN_REALITY_IN'
INPUT = f'-i br0 -p tcp --dport 49261 -m conntrack --ctstate DNAT --ctdir ORIGINAL -j {OUT}'
OLD = '-i br0 -p tcp -m set --match-set {} dst -m connmark ! --mark 0x5200/0x5200 -j '
MARK = 'CONNMARK --set-xmark 0x5200/0x5200'
FOREIGN = '-i br1 -p tcp -j ' + OUT
LAN_OUT = 'RC_LAN_BYTES_OUT'
LAN_IN = 'RC_LAN_BYTES_IN'
LOCAL = '-s 192.0.2.1 -o br0 -j RETURN'
GUARD = '-i br0 -j RETURN'


# Run the real shell script, including its rollback position lookup. Only
# implement the operations that the owner is allowed to perform.
STUB = """
import json, os, sys
table = json.load(open('table'))
args = sys.argv[1:]
assert args[:2] == ['-t', 'mangle']
if sys.argv[0].endswith('iptables-save'):
    if os.getenv('FAIL') == 'save':
        sys.exit(4)
    for chain, rows in table.items():
        for rule, counter in rows:
            print('-A', chain, rule)
    sys.exit(0)
op, chain = args[2:4]
if op == '-N':
    sys.exit(1 if chain in table else 2)
rows = table[chain]
rule = ' '.join(args[5:] if op == '-I' else args[4:])
idx = next((i for i, row in enumerate(rows) if row[0] == rule), None)
fail = os.getenv('FAIL')
if fail == 'unsupported' and '--ctdir' in rule:
    sys.exit(2)
if op == '-C':
    if fail == 'busy-' + chain or fail == 'busy-' + rule:
        sys.exit(4)
    sys.exit(0 if idx is not None else 1)
if op == '-D':
    if idx is None or (fail and fail in rule):
        sys.exit(1)
    rows.pop(idx)
elif op == '-I':
    if (chain == 'INPUT' and fail == 'insert') or fail == 'insert-' + rule:
        sys.exit(1)
    rows.insert(int(args[4])-1, [rule, 0])
elif op == '-A':
    rows.append([rule, 0])
else:
    raise AssertionError(args)
json.dump(table, open('table', 'w'))
"""


class LanAccountingTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        for name in ('iptables', 'iptables-save', 'logger'):
            stub = self.root / name
            stub.write_text('#!/bin/sh\nexit 0\n' if name == 'logger' else f'#!{sys.executable} -S\n' + STUB)
            stub.chmod(0o700)
        # Never read the host's runtime config or change its conntrack sysctl.
        self.owner = self.root / OWNER.name
        self.owner.write_text(OWNER.read_text()
                              .replace('/proc/sys/net/netfilter/nf_conntrack_acct', 'missing')
                              .replace('/var/lib/misc/dnsmasq.leases', 'leases'))
        (self.root / 'leases').write_text('0 00:00:00:00:00:00 192.0.2.1 test *\n')
        self.table = {
            'PREROUTING': [[FOREIGN, 22]], 'INPUT': [], 'OUTPUT': [], 'FORWARD': [],
            OUT: [['-s 192.0.2.1 -j RETURN', 1207]],
            IN: [['-d 192.0.2.1 -j RETURN', 1609]],
            'RC_LAN_BYTES_OUT': [], 'RC_LAN_BYTES_IN': [],
        }

    def refresh(self, fail='', rollback=False, remove_local=False, expected=0):
        state = self.root / 'table'
        state.write_text(json.dumps(self.table))
        args = ['--legacy-out'] if rollback else []
        if remove_local:
            args = ['--rollback-lan-forward']
        run = subprocess.run(['sh', str(self.owner), *args], cwd=self.root, timeout=20,
                             env=dict(PATH=str(self.root) + os.pathsep + '/usr/bin:/bin',
                                      GHOSTROUTE_RUNTIME_ENV='missing',
                                      SINGBOX_REDIRECT_PORT='' if remove_local else '49261', FAIL=fail))
        self.assertEqual(run.returncode, expected)
        self.table = json.loads(state.read_text())
        self.assertEqual(self.table[OUT], [['-s 192.0.2.1 -j RETURN', 1207]])
        self.assertEqual(self.table[IN], [['-d 192.0.2.1 -j RETURN', 1609]])
        self.assertEqual(self.table['OUTPUT'], [[f'-o br0 -p tcp --sport 49261 -j {IN}', 0]])

    def seed_legacy(self):
        for name in SETS:
            self.table['PREROUTING'].extend([[OLD.format(name) + OUT, 0], [OLD.format(name) + MARK, 17]])

    def test_new_install_counts_each_redirected_packet_once(self):
        self.refresh()
        self.assertEqual(self.table['INPUT'], [[INPUT, 0]])
        self.assertEqual(self.table['PREROUTING'],
                         [[OLD.format(name) + MARK, 0] for name in SETS] + [[FOREIGN, 22]])
        first = self.table
        self.refresh()
        self.assertEqual(self.table, first)

    def test_existing_rules_keep_mark_order_and_counters(self):
        self.seed_legacy()
        self.refresh()
        self.assertEqual(self.table['INPUT'], [[INPUT, 0]])
        self.assertEqual(self.table['PREROUTING'],
                         [[FOREIGN, 22]] + [[OLD.format(name) + MARK, 17] for name in SETS])

    def test_legacy_recovery_after_partial_delete_or_failed_input(self):
        self.seed_legacy()
        initial = self.table['PREROUTING']
        for fail in (*SETS, 'unsupported', 'insert'):
            with self.subTest(fail=fail):
                self.refresh(fail)
                self.assertEqual(self.table['INPUT'], [])
                self.assertEqual(self.table['PREROUTING'], initial)
        self.refresh()
        self.assertEqual(self.table['INPUT'], [[INPUT, 0]])

    def test_mixed_install_removes_input_if_legacy_cannot_be_detached(self):
        self.seed_legacy()
        initial = self.table['PREROUTING']
        self.table['INPUT'] = [[INPUT, 0]]
        self.refresh(SETS[0])
        self.assertEqual(self.table['INPUT'], [])
        self.assertEqual(self.table['PREROUTING'], initial)

    def test_failed_checks_are_not_permission_to_insert_duplicates(self):
        self.seed_legacy()
        initial = self.table['PREROUTING']
        self.refresh('busy-PREROUTING')
        self.assertEqual(self.table['INPUT'], [])
        self.assertEqual(self.table['PREROUTING'], initial)
        self.refresh()
        current = self.table
        self.refresh('busy-INPUT')
        self.assertEqual(self.table, current)

    def test_busy_hooks_and_device_checks_never_duplicate_existing_rules(self):
        self.refresh()
        current = self.table
        for chain in ('FORWARD', 'OUTPUT', OUT, IN, 'RC_LAN_BYTES_OUT', 'RC_LAN_BYTES_IN'):
            with self.subTest(chain=chain):
                self.refresh('busy-' + chain)
                self.assertEqual(self.table, current)

    def test_busy_upload_check_preserves_independent_download_setup(self):
        self.refresh('busy-RC_LAN_BYTES_OUT')
        self.assertEqual(self.table['RC_LAN_BYTES_OUT'], [])
        self.assertEqual(self.table['RC_LAN_BYTES_IN'],
                         [['-d 192.0.2.1 -i wan0 -j RETURN', 0], ['-d 192.0.2.1 -j RETURN', 0]])
        self.refresh()
        self.assertEqual(self.table['RC_LAN_BYTES_OUT'],
                         [[LOCAL, 0], ['-s 192.0.2.1 -o wan0 -j RETURN', 0], ['-s 192.0.2.1 -j RETURN', 0]])

    def test_local_forward_first_preserves_existing_counters_and_rolls_back_only_owned_rules(self):
        self.refresh(rollback=True)
        self.table[LAN_OUT][1][1] = 123
        self.table[LAN_IN][1][1] = 456
        self.table[LAN_OUT].append(['-s 192.0.2.1 -o br1 -j RETURN', 7])
        self.table[LAN_IN].append(['-i br1 -j RETURN', 8])
        before = self.table
        self.assertNotIn([LOCAL, 0], before[LAN_OUT])
        self.refresh()
        self.assertEqual(self.table[LAN_OUT], [[LOCAL, 0]] + before[LAN_OUT])
        self.assertEqual(self.table[LAN_IN], [[GUARD, 0]] + before[LAN_IN])
        self.table[LAN_OUT][0][1] = 900
        self.table[LAN_IN][0][1] = 900
        installed = self.table
        self.refresh()
        self.assertEqual(self.table, installed)
        self.refresh(rollback=True)
        self.assertEqual(self.table[LAN_OUT], installed[LAN_OUT])
        self.assertEqual(self.table[LAN_IN], installed[LAN_IN])
        (self.root / 'leases').unlink()
        self.refresh(remove_local=True, fail='save', expected=1)
        self.assertEqual(self.table[LAN_OUT], installed[LAN_OUT])
        self.refresh(remove_local=True)
        self.assertEqual(self.table, before)
        self.refresh(remove_local=True)
        self.assertEqual(self.table, before)

    def test_local_forward_partial_install_never_discards_existing_counters(self):
        self.refresh(rollback=True)
        before = self.table
        for fail in ('busy-FORWARD', 'busy-' + LOCAL, 'insert-' + LOCAL, 'busy-' + GUARD, 'insert-' + GUARD):
            with self.subTest(fail=fail):
                self.refresh(fail)
                self.assertEqual(self.table[LAN_OUT], before[LAN_OUT])
                self.assertEqual(self.table[LAN_IN], before[LAN_IN])
        self.table[LAN_OUT].insert(0, [LOCAL, 123])
        self.refresh()
        self.assertEqual(self.table[LAN_OUT], [[LOCAL, 123]] + before[LAN_OUT])
        self.assertEqual(self.table[LAN_IN], [[GUARD, 0]] + before[LAN_IN])

    def test_local_forward_rejects_duplicate_hooks_and_shadowed_guard(self):
        self.refresh(rollback=True)
        before = self.table[LAN_OUT]
        self.table['FORWARD'].append(['-i br0 -j ' + LAN_OUT, 33])
        self.refresh()
        self.assertEqual(self.table[LAN_OUT], before)
        self.table['FORWARD'].pop()
        self.table[LAN_IN].append([GUARD, 44])
        self.refresh()
        self.assertEqual(self.table[LAN_OUT], before)
        self.assertEqual(self.table[LAN_IN][-1], [GUARD, 44])

    def test_local_packet_hits_both_chains_but_only_the_sender_gets_bytes(self):
        # A retained sender rule remains active even after its lease expires.
        self.table[LAN_OUT] = [['-s 192.0.2.2 -j RETURN', 77]]
        self.refresh()
        self.assertCountEqual(self.table['FORWARD'], [['-o br0 -j ' + LAN_IN, 0], ['-i br0 -j ' + LAN_OUT, 0]])
        self.assertEqual(self.table[LAN_IN].count([GUARD, 0]), 1)
        # Walk the first matching RETURN for one packet in each direction.
        for src, dst, size in (('192.0.2.1', '192.0.2.2', 700), ('192.0.2.2', '192.0.2.1', 300)):
            packet = {'-s': src, '-d': dst, '-i': 'br0', '-o': 'br0'}
            for chain in (LAN_IN, LAN_OUT):
                for row in self.table[chain]:
                    args = row[0].split()
                    self.assertEqual(args[-2:], ['-j', 'RETURN'])
                    if all(packet[args[i]] == args[i+1] for i in range(0, len(args)-2, 2)):
                        row[1] += size
                        break
                else:
                    self.fail(f'No matching RETURN in {chain}')
        self.assertEqual(self.table[LAN_IN][0], [GUARD, 1000])
        dump = ''.join(f'[1:{size}] -A {chain} {rule}\n' for chain, rows in self.table.items()
                       for rule, size in rows)
        self.assertEqual(LanCounterReaderTests.snapshot(None, dump),
                         ['192.0.2.1|?|1207|1609|0|0|0|0|?|?|700', '192.0.2.2|?|0|0|0|0|77|0|?|?|300'])

    def test_explicit_rollback_restores_each_jump_before_its_mark(self):
        self.seed_legacy()
        before = self.table
        self.refresh()
        self.refresh(rollback=True)
        for chain in ('PREROUTING', 'INPUT', OUT, IN):
            self.assertEqual(self.table[chain], before[chain])
        self.refresh()
        self.assertEqual(self.table['INPUT'], [[INPUT, 0]])

    def test_old_firmware_boot_keeps_jump_before_each_mark(self):
        self.refresh('unsupported')
        self.assertEqual(self.table['INPUT'], [])
        self.assertEqual(self.table['PREROUTING'],
                         [[OLD.format(name) + target, 0] for name in SETS for target in (OUT, MARK)]
                         + [[FOREIGN, 22]])


class LanCounterReaderTests(unittest.TestCase):
    HOOKS = ('[1:800] -A FORWARD -i br0 -j RC_LAN_BYTES_OUT\n'
             '[1:800] -A FORWARD -o br0 -j RC_LAN_BYTES_IN\n')
    SOURCE = '[1:9000000000] -A RC_LAN_BYTES_OUT -o br0 -s 192.0.2.1/32 -j RETURN\n'
    GUARD = '[1:9999999999] -A RC_LAN_BYTES_IN -i br0 -j RETURN\n'
    OTHER = ('[1:70] -A RC_LAN_BYTES_OUT -s 192.0.2.1/32 -j RETURN\n'
             '[1:80] -A RC_LAN_BYTES_IN -d 192.0.2.1/32 -j RETURN\n')
    LEGACY = '192.0.2.1|?|0|0|0|0|70|80|?|?'

    @staticmethod
    def snapshot(leases, rules):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            script = (READER.read_text().replace('/var/lib/misc/dnsmasq.leases', 'leases')
                      .replace('/tmp/lan-device-counters.', 'lan-device-counters.'))
            if leases is not None:
                (root / 'leases').write_text(leases)
            (root / 'rules').write_text(rules)
            save = root / 'iptables-save'
            save.write_text('#!/bin/sh\ncat rules\n')
            save.chmod(0o700)
            return subprocess.run(['sh', '-c', script], cwd=root, check=True, timeout=5,
                                  env=dict(PATH=d + os.pathsep + '/usr/bin:/bin'),
                                  text=True, capture_output=True).stdout.splitlines()

    def test_missing_lease_metadata_retains_counter_ips_only(self):
        rules = ('[1:3000000] -A RC_LAN_BYTES_OUT -s 192.0.2.1/32 -o wan0 -j RETURN\n'
                 '[1:42000000] -A RC_LAN_BYTES_IN -d 192.0.2.1/32 -i wan0 -j RETURN\n')
        for leases in ('', None):
            with self.subTest(leases=leases):
                self.assertEqual(self.snapshot(leases, rules),
                                 ['192.0.2.1|?|0|0|3000000|42000000|0|0|?|?'])

    def test_local_forward_records_each_source_once_and_keeps_real_zero(self):
        second = '[0:0] -A RC_LAN_BYTES_OUT -s 192.0.2.2/32 -o br0 -j RETURN\n'
        rules = self.HOOKS + self.SOURCE + second + self.GUARD + self.OTHER
        self.assertEqual(self.snapshot(None, rules),
                         [self.LEGACY + '|9000000000', '192.0.2.2|?|0|0|0|0|0|0|?|?|0'])

    def test_unproven_local_split_never_publishes_zero_or_duplicate_measurements(self):
        for hooks, rules in (
            ('', self.SOURCE + self.GUARD),
            (self.HOOKS.splitlines(keepends=True)[0], self.SOURCE + self.GUARD),
            (self.HOOKS * 2, self.SOURCE + self.GUARD),
            (self.HOOKS.replace('br0', 'br1'), self.SOURCE + self.GUARD),
            (self.HOOKS + '[1:1] -A INPUT -j RC_LAN_BYTES_OUT\n', self.SOURCE + self.GUARD),
            ('[1:1] -A FORWARD -j RETURN\n' + self.HOOKS, self.SOURCE + self.GUARD),
            (self.HOOKS, self.SOURCE),
            (self.HOOKS, self.GUARD),
            (self.HOOKS, self.SOURCE * 2 + self.GUARD),
            (self.HOOKS, self.SOURCE + self.GUARD * 2),
            (self.HOOKS, self.OTHER + self.SOURCE + self.GUARD),
            (self.HOOKS, self.SOURCE + self.OTHER + self.GUARD),
            (self.HOOKS, '[1:1] -A RC_LAN_BYTES_OUT -j RETURN\n' + self.SOURCE + self.GUARD),
        ):
            with self.subTest(hooks=hooks, rules=rules):
                self.assertEqual(self.snapshot(None, hooks + rules + self.OTHER), [self.LEGACY])

    def test_only_first_matching_return_counts_per_direction_and_channel(self):
        leases = '0 02:00:00:00:00:01 192.0.2.1 test *\n'
        rules = ('[1:11] -A RC_LAN_REALITY_OUT -s 192.0.2.1/32 -j RETURN\n'
                 '[1:12] -A RC_LAN_REALITY_IN -d 192.0.2.1/32 -j RETURN\n'
                 '[1:9000000000] -A RC_LAN_BYTES_OUT -o wan0 -s 192.0.2.1/32 -j RETURN\n'
                 '[0:0] -A RC_LAN_BYTES_OUT -s 192.0.2.1/32 -o wan0 -j RETURN\n'
                 '[1:42] -A RC_LAN_BYTES_IN -d 192.0.2.1/32 -i wan0 -j RETURN\n'
                 '[1:77] -A RC_LAN_BYTES_IN -d 192.0.2.1/32 -i wan0 -j RETURN\n'
                 '[1:51] -A RC_LAN_BYTES_OUT -s 192.0.2.1/32 -j RETURN\n'
                 '[1:52] -A RC_LAN_BYTES_IN -d 192.0.2.1/32 -j RETURN\n'
                 '[1:99] -A RC_LAN_BYTES_IN -d 192.0.2.1/32 -i br1 -j RETURN\n'
                 '[1:99] -A RC_LAN_BYTES_IN -s 192.0.2.2/32 -i wan0 -j RETURN\n')
        self.assertEqual(self.snapshot(leases, rules),
                         ['192.0.2.1|test|11|12|9000000000|42|51|52|02:00:00:00:00:01|test'])

    def test_ambiguous_leases_do_not_assign_counters_to_an_owner(self):
        leases = ('0 02:00:00:00:00:01 192.0.2.1 one *\n'
                  '0 02:00:00:00:00:02 192.0.2.1 two *\n'
                  '0 02:00:00:00:00:02 192.0.2.2 two *\n')
        rules = ('[1:55] -A RC_LAN_REALITY_IN -d 192.0.2.1/32 -j RETURN\n'
                 '[1:66] -A RC_LAN_REALITY_IN -d 192.0.2.2/32 -j RETURN\n')
        self.assertEqual(self.snapshot(leases, rules),
                         ['192.0.2.1|?|0|55|0|0|0|0|?|?', '192.0.2.2|?|0|66|0|0|0|0|?|?'])


if __name__ == '__main__':
    unittest.main()
