#!/usr/bin/env python3
"""Use the actual shell deploy snapshot function and restore helper in a private tree."""
import fcntl
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
RESTORE = ROOT / "modules/recovery-verification/router/restore-last-good-runtime.sh"
DEPLOY = (ROOT / "deploy.sh").read_text()


class LastGood(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.stage = self.root / "stage"
        self.backups = self.root / "backups"
        self.lock = self.root / "lease"
        self.base = self.root / "controller"
        self.base.mkdir()
        self.log = self.root / "actions"
        self.log.touch()
        self.bundle = self.backups / "router-runtime-latest.tgz"
        self.helper = self.stage / "scripts/restore-last-good-runtime.sh"
        self.env = dict(os.environ, REMOTE_STAGE=str(self.stage), GHOSTROUTE_LAST_GOOD_DIR=str(self.backups),
                        PATH=f"{self.root}:{os.environ['PATH']}", ACTIONS=str(self.log))
        scripts = re.findall(r'upload_file .*?"\$\{REMOTE_STAGE\}/(scripts/[^"]+)"', DEPLOY)
        self.targets = set()
        for script in scripts:
            path = self.stage / script
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("staged")
            target = "jffs/" + script
            if path.name in ("domain-auto-add.sh", "update-blocked-list.sh"):
                target = "jffs/addons/x3mRouting/" + path.name
            self.targets.add(target)
        self.targets.update({
            "jffs/configs/dnsmasq-autodiscovered.conf.add", "jffs/configs/dnsmasq.conf.add",
            "jffs/configs/dnsmasq-stealth.conf.add", "jffs/configs/dnsmasq-vpn-upstream.conf.add",
            "jffs/configs/dnsmasq-vps-managed.conf.add", "jffs/configs/domains-no-vpn.txt",
            "jffs/configs/auto-domain-boundaries.txt",
            "jffs/configs/router_configuration.static_nets", "jffs/configs/router_configuration.no_vpn_ip_ports",
            "jffs/scripts/ghostroute-runtime.env", "jffs/scripts/health-monitor/env",
            "jffs/scripts/stealth-route-init.sh", "opt/etc/sing-box/config.json",
            "opt/etc/sing-box/rule-sets/stealth-domains.json", "opt/etc/sing-box/rule-sets/stealth-static.json",
            "opt/etc/dnscrypt-proxy.toml",
        })
        for target in self.targets:
            path = self.root / target
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("original " + target)
        for script in ["opt/etc/init.d/S99sing-box", "jffs/scripts/nat-start", "jffs/scripts/firewall-start", "service"]:
            path = self.root / script
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('#!/bin/sh\nname=${0##*/}\necho "$name" >> "$ACTIONS"\n[ "$name" != "${FAIL:-}" ]\n')
            path.chmod(0o700)
        for private in ["opt/var/traffic/history", "jffs/scripts/health-monitor/history",
                        "opt/etc/sing-box/rule-sets/private", "opt/etc/ghostroute-anytls/client"]:
            path = self.root / private
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("outside bundle")
        source = RESTORE.read_text().replace("/opt/bin/python3", sys.executable)
        source = source.replace('ROOT = Path("/")', f'ROOT = Path({str(self.root)!r})')
        source = source.replace("/tmp/ghostroute-egress-emergency.lock", str(self.lock))
        source = source.replace("/opt/etc/ghostroute-egress-emergency", str(self.base))
        self.assertIn(f'ROOT = Path({str(self.root)!r})', source)
        self.helper.write_text(source)

    def capture(self):
        function = re.search(r"^create_last_good_bundle\(\) \{.*?^\}", DEPLOY, re.M | re.S)[0]
        self.assertIn("--capture", function)
        script = "set -eu\ntimestamp=20261212120000\n" + function + "\ncreate_last_good_bundle"
        result = subprocess.run(["/bin/sh", "-c", script], env=self.env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def restore(self, *args, **env):
        return subprocess.run(["/bin/sh", self.helper, *args], env=dict(self.env, **env),
                              timeout=6, capture_output=True, text=True)

    def hashes(self):
        return {name: hashlib.sha256((self.root / name).read_bytes()).digest() for name in self.targets}

    def test_roundtrip_only_owned_files(self):
        before = self.hashes()
        self.capture()
        self.assertEqual(self.bundle.stat().st_mode & 0o777, 0o600)
        with tarfile.open(self.bundle) as tar:
            self.assertEqual(set(tar.getnames()), self.targets | {".ghostroute-last-good.json"})
        for name in self.targets:
            (self.root / name).write_text("new")
        result = self.restore()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(before, self.hashes())
        self.assertIn("channel-anyt-check", result.stdout)
        self.assertIn("live-check", result.stdout)

    def test_new_target_is_preserved_and_reported(self):
        path = self.root / "jffs/scripts/health-monitor/aggregate"
        path.unlink()
        self.capture()
        path.write_text("operator file")
        result = self.restore()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("aggregate", result.stderr)
        self.assertEqual(path.read_text(), "operator file")

    def test_legacy_bundle_reports_partial_coverage(self):
        self.backups.mkdir()
        old = self.backups / "router-runtime-20260101120000.tgz"
        name = "jffs/configs/domains-no-vpn.txt"
        with tarfile.open(old, "w:gz") as tar:
            tar.add(self.root / name, arcname=name)
        (self.root / name).write_text("new")
        result = self.restore(old)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("legacy", result.stderr)
        self.assertEqual((self.root / name).read_text(), "original " + name)

    def test_step_failures_are_reported_without_skipping_other_steps(self):
        self.capture()
        expected = ["S99sing-box", "nat-start", "firewall-start", "service"]
        for step in expected:
            self.log.write_text("")
            result = self.restore(FAIL=step)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(self.log.read_text().splitlines(), expected)

    def test_refuse_before_restore_if_controller_or_lease_active(self):
        self.capture()
        config = self.root / "opt/etc/sing-box/config.json"
        config.write_text("new")
        for name, value in [("enabled", ""), ("transition.json", "{}"),
                            ("state.json", '{"selected":"emergency","latched":true}')]:
            marker = self.base / name
            marker.write_text(value)
            self.assertNotEqual(self.restore().returncode, 0)
            marker.unlink()
        with self.lock.open("a") as held:
            fcntl.flock(held, fcntl.LOCK_SH)
            self.assertNotEqual(self.restore().returncode, 0)
        self.assertEqual(config.read_text(), "new")
        self.assertFalse(self.log.read_text())

    def test_existing_guard_borrows_lease_during_restart(self):
        guard = self.base / "guard.py"
        source = (ROOT / "modules/routing-core/router/egress-emergency-guard.py").read_text()
        guard.write_text(source.replace("/tmp/ghostroute-egress-emergency.lock", str(self.lock))
                         .replace("/opt/etc/ghostroute-egress-emergency", str(self.base)))
        init = self.root / "opt/etc/init.d/S99sing-box"
        init.write_text(f"""#!/bin/sh
if [ "${{GR_EGRESS_GUARD_WRAPPED:-0}}" != 1 ]; then
    exec "{sys.executable}" "{guard}" -- /bin/sh "$0" "$@"
fi
echo "guarded $1" >> "$ACTIONS"
""")
        self.capture()
        result = self.restore()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("guarded restart", self.log.read_text())

    def test_bad_manifest_rejected_before_first_write(self):
        self.backups.mkdir()
        path = self.root / "jffs/configs/domains-no-vpn.txt"
        manifest = self.root / "manifest"
        manifest.write_text("{}")
        with tarfile.open(self.bundle, "w:gz") as tar:
            tar.add(path, arcname=str(path.relative_to(self.root)))
            tar.add(manifest, arcname=".ghostroute-last-good.json")
        path.write_text("new")
        result = self.restore()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(path.read_text(), "new")
        self.assertFalse(self.log.read_text())


if __name__ == "__main__":
    unittest.main()
