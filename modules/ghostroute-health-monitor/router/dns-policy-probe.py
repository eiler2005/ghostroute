#!/usr/bin/env python3
"""Read-only checks for the Channel A DNS policy and local resolver path."""

import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import struct
import subprocess
import sys
import time


IPSET = "STEALTH_DOMAINS"
CANARIES = ("youtube.com", "whatsapp.com")
DNS_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\Z")


def setting(name, default):
    return Path(os.environ.get(name, default)).resolve()


def read_options(path, *, catalog=False, directives=()):
    comment = r"#" if catalog else r"\s+#"
    with path.open(encoding="utf-8") as config:
        for line in config:
            if directives and not line.lstrip().startswith(directives):
                continue
            line = re.split(comment, line.strip(), maxsplit=1)[0].strip()
            if line and not line.startswith("#"):
                name, _, value = line.partition("=")
                yield name.strip(), value.strip()


def dnscrypt_settings():
    for path in (Path("/jffs/scripts/ghostroute-runtime.env"),
                 Path("/jffs/scripts/ghostroute-runtime-env")):
        if path.is_file():
            return {name: value.strip("'\"") for name, value in read_options(path)
                    if name in {"GHOSTROUTE_DNSCRYPT_PORT", "GHOSTROUTE_VPS_DNSMASQ_CONF",
                                "GHOSTROUTE_MANAGED_DNS_FORWARD_HOST", "GHOSTROUTE_MANAGED_DNS_FORWARD_PORT"}}
    return {}


def main_dnsmasq_process(proc, pids):
    processes = {}
    for pid in pids:
        try:
            stat = (proc / pid / "stat").read_text().rsplit(")", 1)[1].split()
        except FileNotFoundError:
            # A short-lived DNS worker can exit between pidof and /proc.
            continue
        processes[pid] = stat
    main = [pid for pid, stat in processes.items() if stat[1] not in pids]
    if len(main) != 1:
        raise ValueError("ambiguous dnsmasq process")
    return proc / main[0], int(processes[main[0]][19])


def dnsmasq_process():
    proc = Path("/proc")
    pids = subprocess.check_output(["pidof", "dnsmasq"], timeout=2, text=True).split()
    process, start_ticks = main_dnsmasq_process(proc, pids)
    args = os.fsdecode((process / "cmdline").read_bytes()).rstrip("\0").split("\0")[1:]
    root = Path("/etc/dnsmasq.conf")
    cwd = (process / "cwd").resolve()
    for i, arg in enumerate(args):
        if arg in ("-C", "--conf-file"):
            root = cwd / args[i + 1]
        elif arg.startswith("--conf-file="):
            root = cwd / arg.split("=", 1)[1]
        elif arg.startswith("-C") and len(arg) > 2:
            root = cwd / arg[2:]
    uptime = float((proc / "uptime").read_text().split()[0])
    started = time.time() - uptime + start_ticks / os.sysconf("SC_CLK_TCK")
    return root.resolve(), cwd, started


def included_options(root, cwd):
    pending = [root]
    configs = {}
    while pending:
        path = pending.pop().resolve()
        if path in configs:
            continue
        if not path.is_file() and path != root:
            continue
        rows = list(read_options(path, directives=("conf-file", "conf-dir", "ipset", "server")))
        configs[path] = rows
        for name, value in rows:
            if name == "conf-file" and value:
                pending.append(cwd / value)
            elif name == "conf-dir":
                # The Merlin policy uses explicit conf-file includes. An
                # uninspected directory could add exceptions or more rules.
                raise ValueError("unsupported dnsmasq config directory")
    return configs


def domain(value):
    return value.strip().lstrip(".").rstrip(".").lower()


def dnsmasq_domains(options, directive, target=None, *, strict_auto=False):
    domains = set()
    for name, value in options:
        if name != directive or not value.startswith("/"):
            continue
        parts = value.split("/")
        if len(parts) < 3 or (target is not None and parts[-1] != target):
            continue
        names = [domain(part) for part in parts[1:-1]]
        if strict_auto:
            # Keep raw auto validation aligned with the policy generator.
            if not all(valid_auto_name(part.lower().lstrip(".")) for part in parts[1:-1]):
                continue
        domains.update(name for name in names if name and "*" not in name)
    return domains


def suffix_match(name, suffixes):
    while name:
        if name in suffixes:
            return True
        _, _, name = name.partition(".")
    return False


def valid_auto_name(name):
    labels = name.split(".")
    return (len(name) <= 253 and len(labels) >= 2 and bool(re.match("[a-z]", labels[-1]))
            and all(DNS_LABEL.fullmatch(label) for label in labels))


def source_domains(source):
    rules = json.loads(source.read_text(encoding="utf-8"))["rules"]
    return {domain(entry) for rule in rules for entry in rule.get("domain_suffix", [])}


def singbox_references(source):
    path = setting("SINGBOX_CONFIG_PATH", "/opt/etc/sing-box/config.json")
    route = json.loads(path.read_text(encoding="utf-8"))["route"]
    definitions = route.get("rule_set", [])
    assigned = any(item.get("tag") == "stealth-domains"
                   and item.get("type") == "local" and item.get("format") == "source"
                   and Path(item["path"]).resolve() == source for item in definitions)
    for rule in route.get("rules", []):
        inbounds = rule.get("inbound", [])
        if (inbounds == "reality-in" or isinstance(inbounds, list) and "reality-in" in inbounds):
            if rule.get("outbound") == "reality-out" and "stealth-domains" in rule.get("rule_set", []):
                return assigned
    return False


def catalog_paths():
    manual = setting("HEALTH_MONITOR_DNSMASQ_FILE", "/jffs/configs/dnsmasq-stealth.conf.add")
    auto = setting("HEALTH_MONITOR_DNSMASQ_AUTO_FILE", "/jffs/configs/dnsmasq-autodiscovered.conf.add")
    direct = setting("HEALTH_MONITOR_NO_VPN_FILE", "/jffs/configs/domains-no-vpn.txt")
    boundaries = setting("HEALTH_MONITOR_AUTO_BOUNDARIES_FILE", direct.parent / "auto-domain-boundaries.txt")
    source = setting("HEALTH_MONITOR_RULESET_FILE", "/opt/etc/sing-box/rule-sets/stealth-domains.json")
    return manual, auto, direct, boundaries, source


def domain_lines(path):
    if not path.exists():
        return set()
    lines = (domain(line.split("#", 1)[0]) for line in path.read_text(encoding="utf-8").splitlines())
    return {name for name in lines if name}


def catalog_domains(manual, auto, direct, boundaries):
    manual_domains = dnsmasq_domains(read_options(manual, catalog=True), "ipset", IPSET)
    auto_domains = (dnsmasq_domains(read_options(auto, catalog=True), "ipset", IPSET, strict_auto=True)
                    if auto.exists() else set())
    direct_domains = {name for name in domain_lines(direct) if "*" not in name}
    # A positive parent suffix would also populate addresses for a direct child.
    direct_parents = {".".join(name.split(".")[i:]) for name in direct_domains
                      for i in range(1, name.count(".") + 1)}
    boundary_rules = domain_lines(boundaries)
    wildcard = {rule[2:] for rule in boundary_rules if rule.startswith("*.")}
    excluded = {name for name in auto_domains if (
        suffix_match(name, direct_domains) or name in direct_parents
        or name in boundary_rules or name in wildcard or name.partition(".")[2] in wildcard)}
    routed_manual = {name for name in manual_domains if not suffix_match(name, direct_domains)}
    return manual_domains, routed_manual, auto_domains - excluded, excluded


def policy_times(paths):
    times = {}
    for path in paths:
        try:
            times[path] = path.stat().st_mtime_ns
        except FileNotFoundError:
            pass
    return times


def inputs_changing(paths, previous, auto):
    current = policy_times(paths)
    auto_age = time.time_ns() - current[auto] if auto in current else None
    return current != previous or (auto_age is not None and 0 <= auto_age < 10_000_000_000)


def auto_boundaries_unavailable(auto, boundaries):
    return (auto.is_file() and auto.stat().st_size
            and (not boundaries.is_file() or not boundaries.stat().st_size))


def catalog_status():
    manual, auto, direct, boundaries, source = catalog_paths()
    if not manual.is_file():
        return "CRIT", "missing_catalog"
    if not source.is_file():
        return "CRIT", "missing_rule_set"
    if auto_boundaries_unavailable(auto, boundaries):
        return "UNKNOWN", "auto_boundaries_missing=1"
    inputs = (manual, auto, direct, boundaries, source)
    previous = policy_times(inputs)
    _, routed_manual, selected_auto, _ = catalog_domains(manual, auto, direct, boundaries)
    expected = routed_manual | selected_auto
    actual = source_domains(source)
    missing, extra = expected - actual, actual - expected
    if missing or extra:
        if inputs_changing(inputs, previous, auto):
            return "UNKNOWN", "policy_update_in_progress"
        return "CRIT", f"dnsmasq={len(expected)} ruleset={len(actual)} only_dns={len(missing)} only_rule={len(extra)}"
    return "OK", f"domains={len(expected)}"


def policy_status():
    manual, auto, direct, boundaries, source = catalog_paths()
    runtime = dnscrypt_settings()
    managed = setting("HEALTH_MONITOR_DNSMASQ_MANAGED_FILE",
                      runtime.get("GHOSTROUTE_VPS_DNSMASQ_CONF", "/jffs/configs/dnsmasq-vps-managed.conf.add"))
    inputs = (manual, auto, direct, boundaries, source, managed)
    previous = policy_times(inputs)
    root, cwd, started = dnsmasq_process()
    configs = included_options(root, cwd)
    if not manual.is_file() or not managed.is_file():
        return "WARN", "required_dnsmasq_file_missing"
    if auto_boundaries_unavailable(auto, boundaries):
        return "WARN", "auto_boundaries_missing=1"
    manual_domains, routed_manual, selected_auto, excluded = catalog_domains(manual, auto, direct, boundaries)
    expected = selected_auto - manual_domains
    regional = {name for name in selected_auto | routed_manual
                if name.rsplit(".", 1)[-1] in {"ru", "su", "рф", "xn--p1ai"}}
    expected_dns = (selected_auto | routed_manual) - regional
    publish = configs.get(managed, [])
    ipset = dnsmasq_domains(publish, "ipset", IPSET)
    host = runtime.get("GHOSTROUTE_MANAGED_DNS_FORWARD_HOST", "127.0.0.1")
    port = runtime.get("GHOSTROUTE_MANAGED_DNS_FORWARD_PORT", runtime.get("GHOSTROUTE_DNSCRYPT_PORT"))
    if port is None:
        return "UNKNOWN", "managed_forward_target_unavailable"
    target = f"{host}#{port}"
    forwarded = dnsmasq_domains(publish, "server", target)
    wrong_forwarder = set()
    active_forwarded = set()
    for rows in configs.values():
        active_forwarded.update(dnsmasq_domains(rows, "server", target))
        conflicting = [(name, value) for name, value in rows
                       if name == "server" and value.rsplit("/", 1)[-1] != target]
        wrong_forwarder.update(dnsmasq_domains(conflicting, "server") & expected_dns)
    singbox = source_domains(source)
    active_ips = set().union(*(dnsmasq_domains(rows, "ipset", IPSET) for rows in configs.values()))
    published_servers = dnsmasq_domains(publish, "server")
    active_servers = published_servers | active_forwarded
    findings = {
        "missing_include": len({manual, managed} - configs.keys()),
        "raw_auto_included": int(auto in configs),
        "config_newer_than_dnsmasq": sum(path.stat().st_mtime > started + 2 for path, rows in configs.items()
                                         if rows or path in (root, manual, managed)),
        "auto_missing_ipset": len(expected - ipset),
        "auto_unexpected_ipset": len(ipset - expected),
        "managed_missing_dns": len(expected_dns - forwarded),
        "managed_unexpected_dns": len(published_servers - expected_dns),
        "managed_wrong_forwarder": len(wrong_forwarder),
        "managed_regional_dns": len(regional & active_servers),
        "auto_missing_singbox": len(selected_auto - singbox),
        "auto_excluded_ipset": len((excluded - manual_domains) & active_ips),
        "auto_excluded_dns": len((excluded - routed_manual) & active_servers),
        "auto_excluded_singbox": len((excluded - routed_manual) & singbox),
        "singbox_source_unreferenced": int(not singbox_references(source)),
    }
    if any(findings.values()) and inputs_changing(inputs, previous, auto):
        return "UNKNOWN", "policy_update_in_progress"
    return ("WARN" if any(findings.values()) else "OK",
            " ".join(f"{key}={value}" for key, value in findings.items()))


def wire_name(packet, cursor):
    labels = []
    end = None
    seen = set()
    while cursor not in seen and len(seen) < 128:
        seen.add(cursor)
        length = packet[cursor]
        if length == 0:
            return b".".join(labels).lower(), end or cursor + 1
        if length & 0xC0 == 0xC0:
            end = end or cursor + 2
            cursor = ((length & 0x3F) << 8) | packet[cursor + 1]
        elif length <= 63 and cursor + 1 + length <= len(packet):
            labels.append(packet[cursor + 1:cursor + 1 + length])
            cursor += 1 + length
        else:
            break
    raise ValueError("invalid DNS name")


def dns_answer(packet, request_id, query):
    reply_id, flags, questions, answers, _, _ = struct.unpack_from("!6H", packet)
    if reply_id != request_id or flags & 0xFA00 != 0x8000 or questions != 1:
        raise ValueError("invalid DNS header")
    qname, cursor = wire_name(packet, 12)
    if qname != query or struct.unpack_from("!2H", packet, cursor) != (1, 1):
        raise ValueError("unexpected DNS question")
    rcode = flags & 15
    if rcode:
        return {2: "servfail", 3: "nxdomain"}.get(rcode, "dns_error"), set()
    cursor += 4
    aliases = {}
    addresses = {}
    for _ in range(answers):
        owner, cursor = wire_name(packet, cursor)
        kind, record_class, _, size = struct.unpack_from("!HHIH", packet, cursor)
        cursor += 10
        end = cursor + size
        if end > len(packet):
            raise ValueError("truncated DNS record")
        if kind == 5 and record_class == 1:
            alias, alias_end = wire_name(packet, cursor)
            if alias_end != end:
                raise ValueError("invalid DNS alias")
            aliases[owner] = alias
        elif kind == 1 and record_class == 1 and size == 4:
            addresses.setdefault(owner, set()).add(socket.inet_ntoa(packet[cursor:end]))
        cursor = end
    found = set()
    seen = set()
    while query not in seen:
        seen.add(query)
        found.update(addresses.get(query, ()))
        if query not in aliases:
            for value in found:
                address = ipaddress.IPv4Address(value)
                if not address.is_global or address.is_multicast:
                    return "non_public_a", set()
            return ("answer" if found else "no_a"), found
        query = aliases[query]
    raise ValueError("DNS alias loop")


def lookup(port, name):
    request_id = secrets.randbits(16)
    qname = b"".join(bytes([len(label)]) + label.encode("ascii") for label in name.split(".")) + b"\0"
    packet = struct.pack("!6H", request_id, 0x0100, 1, 0, 0, 0) + qname + struct.pack("!2H", 1, 1)
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.settimeout(2)
            sock.connect(("127.0.0.1", port))
            sock.send(packet)
            return dns_answer(sock.recv(4096), request_id, name.encode("ascii"))
    except socket.timeout:
        return "timeout", set()
    except (OSError, ValueError, IndexError, struct.error):
        return "error", set()


def ipset_coverage(addresses):
    if len(addresses) > 16:
        return "answer_limit"
    # Test the kernel set directly without listing its unrelated members.
    if subprocess.run(["ipset", "list", IPSET, "-t"], timeout=1,
                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode:
        return "ipset_unavailable"
    hits = 0
    env = dict(os.environ, LC_ALL="C")
    for address in sorted(addresses):
        test = subprocess.run(["ipset", "test", IPSET, address], timeout=1,
                              stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, env=env)
        if test.returncode and b"is NOT in set" not in test.stderr:
            return "ipset_unavailable"
        hits += test.returncode == 0
    if hits == len(addresses):
        return "ok"
    return "ipset_partial" if hits else "ipset_missing"


def canary_status():
    raw_port = dnscrypt_settings().get("GHOSTROUTE_DNSCRYPT_PORT", "")
    port = int(raw_port) if raw_port.isdecimal() else 0
    results = []
    unhealthy = False
    for slot, name in enumerate(CANARIES, 1):
        status, addresses = lookup(53, name)
        if status == "answer":
            try:
                status = ipset_coverage(addresses)
            except (OSError, subprocess.TimeoutExpired):
                status = "ipset_unavailable"
        fallback = "skipped"
        if status != "ok":
            unhealthy = True
            fallback = lookup(port, name)[0] if 1 <= port <= 65535 and port != 53 else "unavailable"
        results.append(f"canary_{slot}={status} dnscrypt_{slot}={fallback}")
    return ("WARN" if unhealthy else "OK", " ".join(results))


class ProbeDeadline(Exception):
    pass


def deadline(_number, _frame):
    raise ProbeDeadline


if __name__ == "__main__":
    signal.signal(signal.SIGALRM, deadline)
    signal.alarm(12)
    try:
        status, evidence = {"policy": policy_status, "canary": canary_status,
                            "catalog": catalog_status}[sys.argv[1]]()
    except ProbeDeadline:
        status, evidence = "UNKNOWN", "probe_deadline"
    except (OSError, subprocess.SubprocessError, ValueError, IndexError, KeyError, TypeError):
        status, evidence = "UNKNOWN", "runtime_evidence_unavailable"
    print(status, evidence)
