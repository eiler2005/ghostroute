#!/usr/bin/env python3
"""Offline tests for the router deploy boundary. No playbooks or real init scripts."""
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
ANSIBLE = ROOT / "ansible"
PLAYBOOKS = ANSIBLE / "playbooks"


class RouterVerify(unittest.TestCase):
    def test_missing_redirect_stays_missing_across_checks(self):
        source = (PLAYBOOKS / "99-verify.yml").read_text()
        self.assertNotIn("stealth_route_init_script", source)
        self.assertNotIn("stealth-route-init", source)
        self.assertNotIn("nslookup", source)
        task = source.split("LAN TCP redirect routes STEALTH_DOMAINS to Channel A", 1)[1]
        command = json.loads(task.split("ansible.builtin.shell:", 1)[1].splitlines()[0])
        command = command.replace("{{ stealth_ipset_name }}", "DEMO").replace(
            "{{ singbox_redirect_port }}", "1234")
        # Exercise the actual assertion against a synthetic rule list.
        with tempfile.TemporaryDirectory() as tmp:
            rules = Path(tmp) / "rules"
            rules.write_text("")
            command = 'iptables() { cat "$RULES"; }\n' + command
            def check():
                return subprocess.run(["/bin/sh", "-c", command],
                                      env=dict(os.environ, RULES=str(rules))).returncode
            self.assertEqual([check(), check()], [1, 1])
            self.assertEqual(rules.read_text(), "")
            rules.write_text("-A PREROUTING -i br0 -p tcp -m set --match-set DEMO dst -j REDIRECT --to-ports 1234\n")
            self.assertEqual(check(), 0)

    def test_all_writers_check_before_the_first_gate(self):
        writers = [path for path in PLAYBOOKS.glob("*.yml")
                   if re.search(r"^    - singbox_client$", path.read_text(), re.M)]
        self.assertTrue({"20", "21", "22", "24"} <= {path.name[:2] for path in writers})
        for path in writers:
            first = path.read_text().split("  tasks:", 1)[1].split("    - name:", 2)[1]
            self.assertIn("../tasks/router-config-preflight.yml", first, path.name)
        preflight = (ANSIBLE / "tasks/router-config-preflight.yml").read_text()
        self.assertIn("router-config-release.py", preflight)
        role = (ANSIBLE / "roles/singbox_client/tasks/main.yml").read_text()
        self.assertNotIn('dest: "{{ singbox_config_path }}"', role)
        self.assertIn('path: "{{ singbox_config_path | dirname }}"', role)
        self.assertIn('dest: "{{ singbox_candidate.path }}"', role)
        self.assertIn("router-config-release.py", role)
        self.assertRegex(role, r'(?s)always:.*path: "{{ singbox_candidate.path }}".*state: absent')


class Release(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.lock = self.root / "lease"
        self.base = self.root / "controller"
        self.base.mkdir()
        self.live = self.root / "config.json"
        self.live.write_bytes(b"old")
        self.live.chmod(0o600)
        self.candidate = self.root / "candidate config.json"
        self.candidate.write_bytes(b"valid")
        self.candidate.chmod(0o600)
        self.script = self.root / "release.py"
        # Import the real entrypoint. Override its resources before calling main
        # so a change in a path literal cannot silently escape this fixture.
        self.script.write_text(f"""import importlib.util
from pathlib import Path
spec = importlib.util.spec_from_file_location('release', {str(ANSIBLE / 'scripts/router-config-release.py')!r})
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
release.LOCK = Path({str(self.lock)!r})
release.BASE = Path({str(self.base)!r})
release.main()
""")
        self.log = self.root / "actions"
        self.log.touch()
        self.init = self.root / "init"
        self.init.write_text(f"""#!{sys.executable}
import fcntl, os, sys
from pathlib import Path
root = Path(__file__).parent
assert os.fstat(int(os.environ["GR_EGRESS_LOCK_FD"])).st_ino == (root/"lease").stat().st_ino
with (root/"lease").open("a") as other:
    try:
        fcntl.flock(other, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        pass
    else:
        raise AssertionError("validation must hold the exclusive controller lease")
assert sys.argv[1] == "check-config"
assert (root/"config.json").read_bytes() == b"old"
with (root/"actions").open("a") as log:
    log.write("check\\n")
sys.exit(0 if Path(sys.argv[2]).read_bytes() == b"valid" else 9)
""")
        self.init.chmod(0o700)
        self.caddy = self.root / "caddy"
        self.caddy.write_text("""#!/bin/sh
case "$1" in
    status) echo running ;;
    *) echo "$1" >> "$(dirname "$0")/actions" ;;
esac
""")
        self.caddy.chmod(0o700)

    def execute(self, action="publish"):
        args = [sys.executable, self.script, action]
        if action == "publish":
            args.extend([self.live, self.candidate, self.init, self.caddy])
        return subprocess.run(args, capture_output=True, text=True, timeout=5)

    def test_invalid_candidate_rejected_twice_without_replacement(self):
        self.candidate.write_bytes(b"invalid")
        inode = self.live.stat().st_ino
        for _ in range(2):
            self.assertNotEqual(self.execute().returncode, 0)
            self.assertEqual(self.live.read_bytes(), b"old")
            self.assertEqual(self.live.stat().st_ino, inode)
        self.assertEqual(self.log.read_text().splitlines(), ["stop", "check", "start"] * 2)

    def test_atomic_publish_and_unchanged_retry(self):
        self.assertEqual(self.execute("preflight").returncode, 0)
        inode = self.candidate.stat().st_ino
        result = self.execute()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "published")
        self.assertFalse(self.candidate.exists())
        self.assertEqual(self.live.stat().st_ino, inode)
        self.assertEqual(self.live.stat().st_mode & 0o777, 0o600)
        self.candidate.write_bytes(b"valid")
        self.candidate.chmod(0o600)
        repeat = self.execute()
        self.assertEqual(repeat.returncode, 0, repeat.stderr)
        self.assertEqual(repeat.stdout.strip(), "unchanged")
        self.assertEqual(self.live.stat().st_ino, inode)
        self.assertEqual(self.log.read_text().splitlines(), ["stop", "check", "start"])

    def assert_blocked(self):
        for action in ("preflight", "publish"):
            self.assertNotEqual(self.execute(action).returncode, 0)
        self.assertEqual(self.log.read_text(), "")
        self.assertEqual(self.live.read_bytes(), b"old")

    def test_recheck_under_lease_rejects_controller_state_changes(self):
        for name, value in [("enabled", ""), ("transition.json", "{}"),
                            ("state.json", '{"selected":"emergency","latched":true}'),
                            ("state.json", '{"selected":"normal","latched":true}')]:
            with self.subTest(name=name, value=value):
                self.assertEqual(self.execute("preflight").returncode, 0)
                marker = self.base / name
                marker.write_text(value)
                self.assert_blocked()
                self.assertEqual(marker.read_text(), value)
                marker.unlink()

    def test_busy_recovery_lease(self):
        with self.lock.open("a") as held:
            for mode in (fcntl.LOCK_SH, fcntl.LOCK_EX):
                fcntl.flock(held, mode)
                self.assert_blocked()


if __name__ == "__main__":
    unittest.main()
