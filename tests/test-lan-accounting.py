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
SETS = ('VPN_STATIC_NETS', 'STEALTH_DOMAINS')
OUT = 'RC_LAN_REALITY_OUT'
IN = 'RC_LAN_REALITY_IN'
INPUT = f'-i br0 -p tcp --dport 49261 -m conntrack --ctstate DNAT --ctdir ORIGINAL -j {OUT}'
OLD = '-i br0 -p tcp -m set --match-set {} dst -m connmark ! --mark 0x5200/0x5200 -j '
MARK = 'CONNMARK --set-xmark 0x5200/0x5200'
FOREIGN = '-i br1 -p tcp -j ' + OUT


# Run the real shell script, including its rollback position lookup. Only
# implement the operations that the owner is allowed to perform.
STUB = """
import json, os, sys
table = json.load(open('table'))
args = sys.argv[1:]
assert args[:2] == ['-t', 'mangle']
if sys.argv[0].endswith('iptables-save'):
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
    if fail == 'busy-' + chain:
        sys.exit(4)
    sys.exit(0 if idx is not None else 1)
if op == '-D':
    if idx is None or (fail and fail in rule):
        sys.exit(1)
    rows.pop(idx)
elif op == '-I':
    if chain == 'INPUT' and fail == 'insert':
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

    def refresh(self, fail='', rollback=False):
        state = self.root / 'table'
        state.write_text(json.dumps(self.table))
        args = ['--legacy-out'] if rollback else []
        subprocess.run(['sh', str(self.owner), *args], cwd=self.root, check=True, timeout=20,
                       env=dict(PATH=str(self.root) + os.pathsep + '/usr/bin:/bin',
                                GHOSTROUTE_RUNTIME_ENV='missing', SINGBOX_REDIRECT_PORT='49261', FAIL=fail))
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


if __name__ == '__main__':
    unittest.main()
