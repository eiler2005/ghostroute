#!/usr/bin/env python3
"""Exercise real probe functions with failed networking and retained log entries."""
import json
from pathlib import Path
from shlex import quote
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[3]
MONITOR = ROOT / "modules/ghostroute-health-monitor/router"


class ProbeAvailabilityTests(unittest.TestCase):
    def run_probe(self, name, log_text, port=8443, tcp_status=1, *,
                  server="192.0.2.10", body="", http_code="000", curl_status=28):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            config = work / "config.json"
            config.write_text(json.dumps({"outbounds": [{"tag": "reality-out", "server": server, "server_port": port}]}, indent=2))
            log = work / "singbox.log"
            log.write_text(log_text)
            source = (MONITOR / "run-probes").read_text()
            functions = source[source.index("should_run()"):source.rindex("\nhm_init_dirs\n")]
            shell = f"""
. "{MONITOR / 'lib.sh'}"
PROBE_FILTER="{name}"
SINGBOX_CONFIG_PATH="{config}"
SINGBOX_LOG_PATH="{log}"
HEALTH_MONITOR_SOCKS_PORT=1
hm_singbox_log() {{ printf 'log-read\\n' >&2; printf '%s\\n' "$SINGBOX_LOG_PATH"; }}
hm_curl() {{
    printf '%s' {quote(body)}
    for arg in "$@"; do
        if [ "$arg" = "-w" ]; then
            printf '\\n%s' {quote(http_code)}
        fi
    done
    return {curl_status}
}}
hm_tcp_open() {{ printf '%s\\n' "$2" >&2; return {tcp_status}; }}
hm_emit() {{
    printf '%s %s\\n' "$1" "$2"
    if [ "$1" = channel_a_reality ]; then
        printf '%s\\n' "$5" >&2
    fi
}}
{functions}
probe_{name}
"""
            return subprocess.run(["sh"], input=shell, text=True, capture_output=True, check=True)

    def test_stale_attempt_never_proves_availability(self):
        for name in ("channel_a_reality", "vps_path"):
            result = self.run_probe(name, "2000-01-01 outbound/vless[reality-out]: connection attempt\n")
            self.assertEqual(result.stdout.strip(), name + " UNKNOWN")

    def test_failed_network_without_log_is_critical(self):
        for name in ("channel_a_reality", "vps_path"):
            self.assertEqual(self.run_probe(name, "").stdout.strip(), name + " CRIT")

    def test_non_ip_body_cannot_prove_availability(self):
        for body in ("<html>upstream error</html>", "192.0.2.256", "192.0.2.10\n192.0.2.11"):
            with self.subTest(body=body):
                result = self.run_probe("channel_a_reality", "", server="edge.example.invalid",
                                        body=body, http_code="200", curl_status=0)
                self.assertEqual(result.stdout.strip(), "channel_a_reality CRIT")

    def test_matching_ip_requires_completed_successful_transfer(self):
        for http_code, curl_status in (("200", 28), ("302", 0), ("503", 0)):
            with self.subTest(http_code=http_code, curl_status=curl_status):
                result = self.run_probe("channel_a_reality", "", body="192.0.2.10",
                                        http_code=http_code, curl_status=curl_status)
                self.assertEqual(result.stdout.strip(), "channel_a_reality CRIT")

    def test_successful_probes_skip_log_lookup(self):
        for name in ("channel_a_reality", "vps_path"):
            result = self.run_probe(name, "", body="192.0.2.10", http_code="200", curl_status=0, tcp_status=0)
            self.assertEqual(result.stdout.strip(), name + " OK")
            self.assertNotIn("log-read", result.stderr)

    def test_completed_transfer_reports_exit_identity_separately(self):
        for server, status, identity in (("192.0.2.10", "OK", "match"),
                                         ("192.0.2.11", "WARN", "mismatch"),
                                         ("edge.example.invalid", "OK", "unverified")):
            with self.subTest(server=server):
                result = self.run_probe("channel_a_reality", "", server=server,
                                        body="192.0.2.10\r\n", http_code="200", curl_status=0)
                self.assertEqual(result.stdout.strip(), "channel_a_reality " + status)
                self.assertIn("exit_identity=" + identity, result.stderr)
                self.assertNotIn("log-read", result.stderr)

    def test_tcp_uses_configured_port(self):
        result = self.run_probe("vps_path", "", tcp_status=0)
        self.assertEqual(result.stdout.strip(), "vps_path OK")
        self.assertEqual(result.stderr.strip(), "8443")

    def test_missing_port_is_unknown(self):
        result = self.run_probe("vps_path", "", port=None)
        self.assertEqual(result.stdout.strip(), "vps_path UNKNOWN")


if __name__ == "__main__":
    unittest.main()

