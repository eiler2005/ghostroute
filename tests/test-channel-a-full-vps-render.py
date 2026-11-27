#!/usr/bin/env python3
"""Check the rendered TPROXY rules without touching the host routing table."""

import shlex
import subprocess
from pathlib import Path

from jinja2 import Environment, StrictUndefined


root = Path(__file__).resolve().parents[1]
source = root / "ansible/roles/stealth_routing/templates/stealth-route-init.sh.j2"
env = Environment(undefined=StrictUndefined, keep_trailing_newline=True, trim_blocks=True)
env.filters["bool"] = bool
env.filters["ternary"] = lambda value, yes, no: yes if value else no
template = env.from_string(source.read_text())

base = {
    "stealth_ipset_name": "STEALTH_DOMAINS",
    "stealth_fwmark": "0x10",
    "stealth_route_table": 100,
    "singbox_tun_name": "tun-fixture",
    "singbox_redirect_port": 1337,
    "home_reality_ingress_port": 1338,
    "vps_ssh_host": "198.51.100.10",
    "wan_if": "wan-fixture",
    "wan_gw": "192.0.2.1",
    "singbox_init_path": "/path/to/fixture/sing-box-init",
}

cases = [
    ("disabled", False, ["br0"], [{"ip": "192.0.2.2"}], "0", ["br0"]),
    ("no selected LAN device", True, ["br0"], [], "0", ["br0"]),
    ("single interface", True, ["br0"], [{"ip": "192.0.2.2"}], "1", ["br0"]),
    (
        "mixed interfaces",
        True,
        ["br0", "br1"],
        [{"ip": "192.0.2.2", "interface": "br2"}, {"ip": "192.0.2.3", "interface": "br1"}],
        "1",
        ["br0", "br1", "br2"],
    ),
]

for name, enabled, interfaces, clients, flag, expected in cases:
    rendered = template.render(
        **base,
        channel_a_selected_full_vps_enabled=enabled,
        channel_a_selected_full_vps_interfaces=interfaces,
        channel_a_selected_full_vps_lan_clients=clients,
    )
    subprocess.run(["sh", "-n"], input=rendered, text=True, check=True)
    assert f"CHANNEL_A_SELECTED_FULL_VPS_LAN_ENABLED={flag}\n" in rendered, name

    _, full_vps = rendered.split("# Channel A selected full-VPS LAN/Wi-Fi mode", 1)
    full_vps, _ = full_vps.split("# 3. nat:", 1)
    cleanup, install = full_vps.split('if [ "$CHANNEL_A_SELECTED_FULL_VPS_LAN_ENABLED" = "1" ]; then', 1)
    assert 'while ip rule del fwmark "$FULL_VPS_MARK" table "$FULL_VPS_TABLE"' in cleanup, name

    commands = [shlex.split(line) for line in install.splitlines() if line.lstrip().startswith("ip rule add ")]
    assert commands == [
        ["ip", "rule", "add", "iif", iface, "fwmark", "$FULL_VPS_MARK", "table", "$FULL_VPS_TABLE"]
        for iface in expected
    ], name

    tproxy = [shlex.split(line) for line in install.splitlines() if "-j TPROXY " in line]
    assert {rule[rule.index("-i") + 1] for rule in tproxy} == set(expected), name

print("channel-a full-VPS render tests passed")
