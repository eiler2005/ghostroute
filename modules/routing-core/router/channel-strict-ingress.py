#!/opt/bin/python3
"""Own only the strict XHTTP and AnyTLS migration listeners."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import time

BASE = Path('/opt/etc/ghostroute-strict-ingress')
RUN = Path('/tmp/ghostroute-strict-ingress')
SOURCE = Path('/opt/etc/sing-box/config.json')
GROUP = 'X25519MLKEM768'


def relay_only(config, relay):
    """Keep local safety and DNS policy, but let the main runtime choose egress."""
    for index, outbound in enumerate(config['outbounds']):
        if outbound.get('type') == 'vless':
            if outbound['tag'] not in ('reality-out', 'sensitive-out'):
                raise ValueError('Unexpected independent migration egress')
            config['outbounds'][index] = {'type': 'socks', 'tag': outbound['tag'], 'server': '127.0.0.1',
                                          'server_port': relay, 'version': '5'}
    return config


def validate(b, s, source):
    [[bi], [si]] = [config['inbounds'] for config in (b, s)]
    bt = bi['streamSettings']['tlsSettings']
    st = si['tls']
    if (bi['protocol'] != 'vless' or bi['streamSettings']['network'] != 'xhttp'
            or bi['streamSettings']['security'] != 'tls' or bt['minVersion'] != '1.3'
            or bt['curvePreferences'] != [GROUP]):
        raise ValueError('XHTTP migration ingress must require hybrid TLS')
    if (si['type'] != 'anytls' or not st.get('enabled') or st['min_version'] != '1.3'
            or st['curve_preferences'] != [GROUP]):
        raise ValueError('AnyTLS migration ingress must require hybrid TLS')
    [main_relay] = [i for i in source['inbounds'] if i['tag'] == 'channel-b-relay-socks']
    relay = main_relay['listen_port']
    assert main_relay['listen'] == '127.0.0.1'
    assert bi['port'] != si['listen_port']
    assert bi['listen'] == si['listen'] == '0.0.0.0'
    for outbound in s['outbounds']:
        if outbound['tag'] in ('reality-out', 'sensitive-out'):
            if (outbound.get('type'), outbound.get('server'), outbound.get('server_port')) != ('socks', '127.0.0.1', relay):
                raise ValueError('AnyTLS migration ingress must use the active shared relay')
        elif outbound['type'] != 'direct' or outbound['tag'] != 'direct-out':
            raise ValueError('Unexpected migration route')
    [b_relay] = [o['settings']['servers'][0] for o in b['outbounds'] if o['protocol'] == 'socks']
    assert (b_relay['address'], b_relay['port']) == ('127.0.0.1', relay)
    return [(bi['port'], bt['certificates'][0]['certificateFile'], bt['certificates'][0]['keyFile']),
            (si['listen_port'], st['certificate_path'], st['key_path'])]


def call(*args, check=True):
    return subprocess.run(args, check=check, stdin=subprocess.DEVNULL, capture_output=True, timeout=15)


def digest(*paths):
    h = hashlib.sha256()
    for path in paths:
        h.update(Path(path).read_bytes())
    return h.hexdigest()


def owns(pid, argv):
    try:
        cmdline = Path(f'/proc/{pid}/cmdline').read_bytes().split(b'\0')
        return cmdline[:len(argv)] == [os.fsencode(arg) for arg in argv]
    except (OSError, ValueError):
        return False


def stop(pid, argv):
    if owns(pid, argv):
        os.kill(pid, signal.SIGTERM)
    for _ in range(25):
        if not owns(pid, argv):
            return
        time.sleep(.2)
    if owns(pid, argv):
        os.kill(pid, signal.SIGKILL)


def reconcile(action):
    configs = [BASE / name for name in ('b.json', 's.json')]
    b, s = [json.loads(p.read_text()) for p in configs]
    if action == 'stop':
        interfaces = [(b['inbounds'][0]['port'], None, None), (s['inbounds'][0]['listen_port'], None, None)]
    else:
        interfaces = validate(b, s, json.loads(SOURCE.read_text()))
    wan = call('nvram', 'get', 'wan0_ifname').stdout.decode().strip()
    assert wan and wan.isascii() and all(c.isalnum() or c in '-_.' for c in wan)
    for name, cfg, (port, cert, key), binary, flag in zip(
        ('b', 's'), configs, interfaces, ('/opt/bin/xray', str(BASE / 'sing-box')),
        ('-config', '-c')
    ):
        assert 1024 < port <= 65535
        rule = ('INPUT', '-i', wan, '-p', 'tcp', '--dport', str(port), '-j', 'ACCEPT')
        path = RUN / (name + '.json')
        argv = [binary, 'run', flag, str(cfg)]
        state = json.loads(path.read_text()) if path.exists() else {}
        pid = state.get('pid', 0)
        if action == 'stop':
            call('iptables', '-D', *rule, check=False)
            stop(pid, argv)
            path.unlink(missing_ok=True)
            continue
        fingerprint = digest(cfg, cert, key)
        if state.get('input') != fingerprint or not owns(pid, argv):
            call('iptables', '-D', *rule, check=False)
            stop(pid, argv)
            check = [binary, 'run', '-test', flag, str(cfg)] if name == 'b' else [binary, 'check', flag, str(cfg)]
            call(*check)
            with (RUN / (name + '.log')).open('wb') as log:
                process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                            env=dict(os.environ, GOMAXPROCS='2', GOMEMLIMIT='48MiB'),
                                            start_new_session=True)
            for _ in range(30):
                if process.poll() is not None:
                    break
                try:
                    with socket.create_connection(('127.0.0.1', port), timeout=.2):
                        break
                except OSError:
                    time.sleep(.2)
            else:
                stop(process.pid, argv)
                raise RuntimeError('migration listener did not become ready')
            if not owns(process.pid, argv):
                raise RuntimeError('migration process exited')
            path.write_text(json.dumps({'pid': process.pid, 'input': fingerprint}))
        if call('iptables', '-C', *rule, check=False).returncode:
            call('iptables', '-I', *rule)
        print(name + ' migration listener ready')


if __name__ == '__main__':
    os.umask(0o077)
    action = sys.argv[1]
    if action not in ('reconcile', 'stop'):
        raise SystemExit('expected reconcile or stop')
    if action == 'reconcile' and not (BASE / 'enabled').is_file():
        raise SystemExit
    RUN.mkdir(mode=0o700, exist_ok=True)
    with (RUN / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            reconcile(action)
        except Exception:
            raise SystemExit('strict ingress operation did not complete') from None
