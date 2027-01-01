#!/usr/bin/env python3
"""Exercise deployment filters with stale public routes and private reports."""
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
PLAYBOOK = (ROOT / 'modules/ghostroute-console/vps/deploy-readonly.yml').read_text()
SYNC = PLAYBOOK.split('- name: Sync repo sources without secrets or generated artifacts', 1)[1].split('delegate_to:', 1)[0]
CHECK = textwrap.dedent(PLAYBOOK.split('console_report_traversal_check: |\n', 1)[1].split('\n    console_router_', 1)[0])
PROTECTED = {
    'modules/ghostroute-health-monitor/bin/live-check': 'console_current_live_check',
    'modules/ghostroute-health-monitor/bin/channel-health-report': 'console_current_channel_health_report',
}
REPORT_DIRS = (
    '.', 'configs', 'modules', 'modules/shared', 'modules/shared/lib',
    'modules/traffic-observatory', 'modules/traffic-observatory/bin', 'modules/traffic-observatory/lib',
    'modules/ghostroute-health-monitor', 'modules/ghostroute-health-monitor/bin',
    'modules/dns-catalog-intelligence', 'modules/dns-catalog-intelligence/bin',
    'modules/ghostroute-console', 'modules/ghostroute-console/bin',
)


def traversal(root):
    return subprocess.run([sys.executable, '-I', '-B', '-c', CHECK, str(root)], capture_output=True, text=True)


def sync(source, dest):
    options = SYNC
    for path, variable in PROTECTED.items():
        options = options.replace("{{ 'exclude' if " + variable + ".stat.exists else 'include' }}",
                                  'exclude' if (dest / path).exists() else 'include')
    flags = re.findall(r'^\s+- "?(--(?:include|exclude|filter)=[^"\n]+|--delete)"?$', options, re.M)
    subprocess.run(['rsync', '-az', *flags, str(source) + '/', str(dest) + '/'], check=True, capture_output=True)


class ConsoleSourceSync(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.source = pathlib.Path(work.name) / 'source'
        self.dest = pathlib.Path(work.name) / 'dest'
        self.dest.mkdir()
        for relative in REPORT_DIRS:
            path = self.source / relative
            path.mkdir()
            path.chmod(0o755)
        shutil.copyfile(ROOT / '.gitignore', self.source / '.gitignore')

    @unittest.skipUnless(shutil.which('ansible-playbook'), 'requires ansible-playbook')
    def test_ui_release_requires_only_the_ui_tag(self):
        # Exercise only the actual guard, without inventory or deployment tasks.
        start = PLAYBOOK.index('    - name: Require an explicit release export')
        guard = PLAYBOOK[start:].split('\n    - name:', 1)[0]
        self.assertIn('ansible.builtin.assert:', guard)
        self.assertNotIn('ansible.builtin.command:', guard)
        play = self.source / 'guard.yml'
        play.write_text('- hosts: localhost\n  gather_facts: false\n  tasks:\n' + guard)
        args = ['ansible-playbook', '-i', 'localhost,', '-c', 'local', str(play),
                '-e', f'ghostroute_console_release_root={self.dest}',
                '-e', '{"console_reset_db":false,"console_seed_local_data":false}', '--tags']
        for tags, allowed in [('console_ui', True), ('console_ui,other', False)]:
            with self.subTest(tags=tags):
                result = subprocess.run([*args, tags], cwd=self.source, capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, allowed, result.stdout + result.stderr)

    def test_ui_export_pins_shared_classification_code_to_head(self):
        guard = PLAYBOOK.split('- name: Require the complete app', 1)[1].split('delegate_to:', 1)[0]
        code = textwrap.dedent(guard.split('- |\n', 1)[1].split('          - "{{ ghostroute_console_release_root }}"', 1)[0])
        app = self.source / 'modules/ghostroute-console/app'
        shared = self.source / 'modules/traffic-intelligence/lib'
        app.mkdir()
        shared.mkdir(parents=True)
        (app / 'package.json').write_text('{}')
        sync_task = PLAYBOOK.split('- name: Sync the shared classification sources', 1)[1].split('    - name:', 1)[0]
        self.assertIn('tags: [never, console_ui]', sync_task)
        libraries = re.findall(r'^        - ([a-z-]+\.mjs)$', sync_task, re.M)
        self.assertCountEqual(libraries, ['app-family.mjs', 'classification.mjs', 'traffic-coverage.mjs', 'traffic-transfers.mjs',
                                          'traffic-name-evidence.mjs', 'network-catalog.mjs'])
        for name in libraries:
            (shared / name).write_text('export {}')
        accounting = shared / 'accounting'
        accounting.mkdir()
        (accounting / 'ledger.mjs').write_text('export {}')
        sync = PLAYBOOK.split('- name: Sync the verified Traffic Intelligence accounting', 1)[1].split('    - name:', 1)[0]
        self.assertIn('tags: [never, console_ui]', sync)
        self.assertEqual(sync.count('/modules/traffic-intelligence/lib/accounting/'), 2)
        for args in (['init', '-q'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
                                                   'commit', '-qm', 'Fixture']):
            subprocess.run(['git', *args], cwd=self.source, check=True, capture_output=True)
        shutil.copytree(self.source / 'modules', self.dest / 'modules')
        library = self.dest / 'modules/traffic-intelligence/lib/app-family.mjs'

        def check():
            return subprocess.run([sys.executable, '-I', '-B', '-c', code, str(self.dest)],
                                  cwd=self.source, capture_output=True, text=True)

        self.assertEqual(check().returncode, 0)
        ledger = library.parent / 'accounting/ledger.mjs'
        ledger.write_text('stale ledger')
        self.assertNotEqual(check().returncode, 0)
        ledger.write_text('export {}')
        injected = ledger.with_name('unreviewed.mjs')
        injected.write_text('export {}')
        self.assertNotEqual(check().returncode, 0)
        injected.unlink()
        self.assertEqual(check().returncode, 0)
        library.write_text('old release')
        self.assertNotEqual(check().returncode, 0)
        library.unlink()
        library.symlink_to(shared / library.name)
        self.assertNotEqual(check().returncode, 0)

    def test_startup_health_check_retries_before_rollback(self):
        startup = PLAYBOOK.split('- name: Start prepared Console image and verify smoke routes', 1)[1]
        checks, rescue = startup.split('      rescue:', 1)
        health = checks.split('- name: Check local Console health endpoint', 1)[1].split('- name:', 1)[0]
        lines = {line.strip() for line in health.splitlines()}
        self.assertIn('status_code: 200', lines)
        self.assertIn('register: console_health', lines)
        self.assertIn('retries: 6', lines)
        self.assertIn('delay: 5', lines)
        self.assertIn('until: console_health.status | default(-1) == 200', lines)
        self.assertNotIn('ignore_errors', health)
        self.assertIn('- name: Roll back Console image after failed start or smoke', rescue)

    def test_check_runs_before_sync_and_as_service_user_after_sync(self):
        self.assertIn("console_source_root: \"{{ ghostroute_console_release_root | default(playbook_dir ~ '/../../..') }}\"", PLAYBOOK)
        before, after = PLAYBOOK.split('- name: Sync repo sources without secrets or generated artifacts', 1)
        self.assertIn('"{{ console_report_traversal_check }}", "{{ console_source_root }}"', before)
        self.assertIn('"{{ console_source_root }}/"', SYNC)
        for path, variable in PROTECTED.items():
            self.assertIn('path: "{{ console_root }}/repo/' + path + '"', before)
            self.assertIn('register: ' + variable, before)
        self.assertIn('--delete', SYNC)
        self.assertIn('sudo, -n, -u, "{{ console_readonly_user }}"', after)
        self.assertIn('"{{ console_report_traversal_check }}", "{{ console_root }}/repo", --installed', after)
        self.assertEqual(traversal(self.source).returncode, 0)
        for relative in REPORT_DIRS:
            with self.subTest(relative=relative):
                path = self.source / relative
                path.chmod(0o700)
                result = traversal(self.source)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('not traversable: ' + relative, result.stderr)
                self.assertEqual(path.stat().st_mode & 0o777, 0o700)
                path.chmod(0o755)
        self.assertEqual(list(self.dest.iterdir()), [])

    def test_real_rsync_reproduces_private_parent_mode_and_checks_installed_tree(self):
        parent = self.source / 'modules/shared'
        parent.chmod(0o700)
        sync(self.source, self.dest)
        self.assertEqual((self.dest / 'modules/shared').stat().st_mode & 0o777, 0o700)
        self.assertNotEqual(traversal(self.dest).returncode, 0)
        parent.chmod(0o755)
        sync(self.source, self.dest)
        result = traversal(self.dest)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_bootstrap_installs_missing_commands_and_preserves_each_existing_version(self):
        first, second = PROTECTED
        for index, existing in enumerate(((), (first,), (second,), (first, second))):
            with self.subTest(existing=existing):
                dest = self.dest / f'case-{index}'
                dest.mkdir()
                for path in PROTECTED:
                    local = self.source / path
                    local.write_text('bootstrap command')
                    local.chmod(0o755)
                    if path in existing:
                        installed = dest / path
                        installed.parent.mkdir(parents=True, exist_ok=True)
                        installed.write_text('already reviewed')
                        installed.chmod(0o751)
                sync(self.source, dest)
                for path in PROTECTED:
                    (self.source / path).write_text('candidate pending policy refresh')
                    (self.source / path).chmod(0o700)
                sync(self.source, dest)
                for path in PROTECTED:
                    (self.source / path).unlink()
                sync(self.source, dest)
                for path in PROTECTED:
                    deployed = dest / path
                    self.assertEqual(deployed.read_text(), 'already reviewed' if path in existing else 'bootstrap command')
                    self.assertEqual(deployed.stat().st_mode & 0o777, 0o751 if path in existing else 0o755)

    def test_public_report_routes_are_updated_without_copying_operator_reports(self):
        routes = [
            'modules/ghostroute-console/app/src/app/reports/page.tsx',
            'modules/ghostroute-console/app/src/app/api/reports/llm-safe/route.ts',
        ]
        private = [
            'reports/operator.txt',
            'modules/traffic-observatory/reports/operator.txt',
            'ansible/secrets/operator.yml',
            'ansible/out/client.txt',
            'modules/ghostroute-console/data/operator.json',
        ]
        for relative in routes + private:
            file = self.source / relative
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text('reviewed source fixture' if relative in routes else 'private fixture')
        for relative in routes:
            file = self.dest / relative
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text('stale source fixture')
        sync(self.source, self.dest)
        for relative in routes:
            self.assertEqual((self.dest / relative).read_text(), 'reviewed source fixture', relative)
        for relative in private:
            self.assertFalse((self.dest / relative).exists(), relative)


if __name__ == '__main__':
    unittest.main()
