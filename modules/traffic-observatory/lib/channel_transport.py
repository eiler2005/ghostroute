"""Read-only IPv4 transport samples independent of client counters.

Require both an established socket owned by the configured service and one
matching conntrack tuple. Only differences of the same socket are observable.
This is a separate wire-byte diagnostic, never a proxy payload or a user.
"""
from collections import defaultdict
from datetime import datetime
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import stat
import struct
import tempfile

RAM = Path('/tmp/ghostroute-channel-observations')
LANES = ('B', 'C', 'M', 'A')
LIMIT = 8192


def endpoint(value):
    addr, port = value.split(':')
    raw = bytes.fromhex(addr)
    ip = ipaddress.ip_address(b''.join(struct.pack('!I', part[0]) for part in struct.iter_unpack('=I', raw)))
    if ip.version == 6:
        ip = ip.ipv4_mapped
    return (str(ip), int(port, 16)) if ip else None


def owners(proc):
    """Read only fixed service roles. Exclude all shared relay and SSH ports."""
    result = {}
    for pid in proc.glob('[0-9]*'):
        try:
            args = os.fsdecode((pid / 'cmdline').read_bytes()).split('\0')
            if len(args) < 4 or args[1] != 'run':
                continue
            name = Path(args[0]).name
            if name == 'xray' and args[2] == '-config':
                config = Path(args[3])
                if not config.resolve().is_relative_to(Path('/opt/etc').resolve()) or not listener_ports('B', json.loads(config.read_bytes())):
                    continue
                role = 'B'
            elif name == 'sing-box' and args.count('-c') == 1 and args[args.index('-c') + 1] == '/opt/etc/sing-box/config.json':
                config = Path('/opt/etc/sing-box/config.json')
                role = 'shared'
            else:
                continue
            if not (pid / 'exe').samefile(args[0]):
                continue
            if role in result:
                raise ValueError('ambiguous service owner')
            result[role] = pid, config
        except (FileNotFoundError, ProcessLookupError):
            continue
    return result


def listener_ports(role, config):
    names = {'reality-in': 'A', 'channel-b-home-in': 'B',
             'channel-c-naive-in': 'C', 'channel-c-shadowrocket-http-in': 'C'}
    ports = {}
    for inbound in config['inbounds']:
        tag = inbound.get('tag', '')
        lane = names.get(tag)
        if tag.startswith('channel-m-') and tag.endswith('-egress') and inbound.get('type') == 'http':
            lane = 'M'
        if not lane or (role == 'B') != (lane == 'B'):
            continue
        port = inbound['port' if role == 'B' else 'listen_port']
        if type(port) is not int or not 1 <= port <= 65535 or port in ports:
            raise ValueError('invalid listener')
        ports[port] = lane
    return ports


def sessions(proc, processes):
    """Use one server-side leg, including only the target end of a local forward."""
    ports, sockets, listening, active = {}, {}, set(), {}
    for role, (pid, config) in processes.items():
        current = listener_ports(role, json.loads(config.read_bytes()))
        if ports.keys() & current.keys():
            raise ValueError('overlapping ports')
        ports.update({port: (lane, role) for port, lane in current.items()})
        for i, fd in enumerate((pid / 'fd').iterdir()):
            if i >= LIMIT:
                raise ValueError('descriptor bound')
            try:
                match = re.fullmatch(r'socket:\[([0-9]+)\]', os.readlink(fd))
            except FileNotFoundError:
                continue
            if match:
                inode = match[1]
                if inode in sockets and sockets[inode] != role:
                    raise ValueError('shared socket')
                sockets[inode] = role
    for table in ('tcp', 'tcp6'):
        path = proc / 'net' / table
        if not path.is_file():
            continue
        with path.open() as stream:
            next(stream)
            for i, line in enumerate(stream):
                if i >= LIMIT:
                    raise ValueError('socket bound')
                fields = line.split()
                inode = fields[9]
                if inode not in sockets:
                    continue
                port = int(fields[1].split(':')[1], 16)
                if port not in ports:
                    continue
                lane, role = ports[port]
                if sockets[inode] != role:
                    continue
                if fields[3] == '0A':
                    listening.add(port)
                elif fields[3] == '01':
                    local, remote = endpoint(fields[1]), endpoint(fields[2])
                    if local and remote:
                        key = (*remote, *local)
                        if key in active:
                            raise ValueError('ambiguous socket')
                        active[key] = lane, inode
    ready = {lane for lane in LANES if any(v[0] == lane for v in ports.values())
             and all(port in listening for port, v in ports.items() if v[0] == lane)}
    return ready, active


def measured(lines, active):
    seen, pairs = set(), {}
    for i, line in enumerate(lines):
        if i >= LIMIT:
            raise ValueError('conntrack bound')
        cols = line.split()
        if len(cols) < 6 or cols[0] != 'ipv4' or cols[2] != 'tcp' or cols[5] != 'ESTABLISHED':
            continue
        fields = defaultdict(list)
        for value in cols[6:]:
            name, _, data = value.partition('=')
            fields[name].append(data)
        if any(len(fields[k]) != 2 for k in ('src', 'dst', 'sport', 'dport')):
            continue
        # The reply tuple names the actual accepted socket after translation.
        key = fields['dst'][1], int(fields['dport'][1]), fields['src'][1], int(fields['sport'][1])
        if key not in active:
            continue
        if key in seen or len(fields['bytes']) != 2:
            raise ValueError('ambiguous or missing byte counters')
        seen.add(key)
        lane, inode = active[key]
        up, down = map(int, fields['bytes'])
        if not (0 <= up < 2**64 and 0 <= down < 2**64):
            raise ValueError('invalid counters')
        pairs[key] = (lane, inode, up, down)
    return pairs


def snapshot(proc=Path('/proc')):
    processes = owners(proc)
    before, active = sessions(proc, processes)
    with (proc / 'net/nf_conntrack').open() as stream:
        pairs = measured(stream, active)
    after, current = sessions(proc, processes)
    result = {lane: {} for lane in before & after}
    for key, (lane, inode, up, down) in pairs.items():
        if lane in result and current.get(key) == (lane, inode):
            digest = hashlib.sha256(repr((key, inode)).encode()).hexdigest()
            result[lane][digest] = [up, down]
    return result


def observations(previous, now, samples):
    prior = previous.get('samples', {})
    then = previous.get('ts', now)
    seconds = (datetime.fromisoformat(now.replace('Z', '+00:00')) -
               datetime.fromisoformat(then.replace('Z', '+00:00'))).total_seconds()
    for lane in LANES:
        row = dict(kind='observation', channel=lane, ts=now, status='unavailable')
        if lane in samples:
            row['status'] = 'baseline'
            if lane in prior and 0 < seconds <= 420:
                row['status'] = 'listening'
                up = down = matched = 0
                for token, (a, b) in samples[lane].items():
                    if token in prior[lane]:
                        x, y = prior[lane][token]
                        if a >= x and b >= y:
                            up += a - x
                            down += b - y
                            matched += 1
                if matched:
                    row.update(status='sampled', start=then, bytes_up=up, bytes_down=down)
        yield row


def poll(now, statuses, root=RAM):
    root.mkdir(mode=0o700, exist_ok=True)
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('unsafe RAM directory')
    path = root / 'poll.json'
    previous = {}
    if path.exists():
        if not stat.S_ISREG(path.lstat().st_mode) or path.stat().st_size > 2**21:
            raise ValueError('invalid RAM state')
        previous = json.loads(path.read_bytes())
    try:
        samples = snapshot()
    except (OSError, ValueError, IndexError, KeyError, TypeError):
        samples = {}
    rows = list(observations(previous, now, samples))
    rows.extend(dict(kind='observation', channel=lane, ts=now, status=status)
                for lane, status in statuses.items())
    # One day at five-minute cadence. Socket digests stay in RAM.
    history = previous.get('history', [])[-287:] + [rows]
    with tempfile.NamedTemporaryFile(dir=root, mode='w', delete=False) as out:
        json.dump(dict(ts=now, samples=samples, history=history), out, separators=(',', ':'))
    os.replace(out.name, path)
    return history
