#!/usr/bin/env python3
"""Experimental Snell/ShadowTLS watcher; owns only its process and INPUT rules."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time

BASE = Path('/opt/etc/ghostroute-snell')
RUN = Path('/tmp/ghostroute-snell')
BINARY = BASE / 'sing-box-snell'
EVENTS = BASE / 'lifecycle.jsonl'


def select_engine():
    pin_file = BASE / 'strict-reality.sha256'
    try:
        pin = pin_file.read_text().strip()
    except FileNotFoundError:
        return BINARY, os.environ.copy()
    strict = BASE / 'strict' / 'sing-box-snell'
    if not re.fullmatch(r'[a-f0-9]{64}', pin) or not os.access(strict, os.X_OK):
        raise ValueError('Snell strict REALITY artifact is missing or pin is invalid')
    with strict.open('rb') as binary:
        if hashlib.file_digest(binary, 'sha256').hexdigest() != pin:
            raise ValueError('Snell strict REALITY artifact digest mismatch')
    return strict, dict(os.environ, GHOSTROUTE_REQUIRE_REALITY_HYBRID='1')


def record_event(event, reason=None):
    try:
        if EVENTS.exists() and EVENTS.stat().st_size >= 16384:
            EVENTS.replace(EVENTS.with_suffix('.previous.jsonl'))
        record = {'timestamp': int(time.time()), 'event': event}
        if reason:
            record['reason'] = reason
        with EVENTS.open('a') as stream:
            stream.write(json.dumps(record) + '\n')
    except OSError:
        # Telemetry must not interrupt the data plane.
        pass


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def owned_pid():
    try:
        pid = int((RUN / 'watch.pid').read_text())
        argv = Path('/proc/' + str(pid) + '/cmdline').read_bytes().split(b'\0')
        return pid if argv[:3] == [b'/opt/bin/python3', str(BASE / 'channel-snell.py').encode(), b'watch'] else None
    except (OSError, ValueError):
        return None


def select_stats(anyt, listen, stats, child, child_listen, suspended):
    if listen != suspended:
        suspended = None
    same_owner = child and child.poll() is None and child_listen == listen
    if stats and not same_owner and (suspended == listen or not anyt.stats_listener_available(listen)):
        return None, listen
    return stats, suspended


def watch():
    import fcntl
    with (RUN / 'lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        (RUN / 'watch.pid').write_text(str(os.getpid()))
        record_event('watch_started')
        anyt = load('anyt', '/opt/etc/ghostroute-anytls/channel-anytls-policy.py')
        snell = load('snell', BASE / 'channel-snell-policy.py')
        child = None
        previous = None
        child_stats_listen = None
        suspended_stats_listen = None
        last_failure = None
        def halt(*_):
            raise SystemExit()
        signal.signal(signal.SIGTERM, halt)
        try:
            while True:
                lease = Path('/tmp/ghostroute-egress-emergency.lock').open('a')
                try:
                    if Path('/opt/etc/ghostroute-egress-emergency/guard.py').exists():
                        fcntl.flock(lease, fcntl.LOCK_SH)
                    source = json.loads(Path('/opt/etc/sing-box/config.json').read_text())
                    settings = json.loads((BASE / 'settings.json').read_text())
                    reference = anyt.project(source, json.loads(Path('/opt/etc/ghostroute-anytls/settings.json').read_text()))
                    config = snell.project(reference, settings['slots'], settings['cover'])
                    observability = BASE / 'observability.json'
                    try:
                        options = json.loads(observability.read_text()) if observability.exists() else {}
                        if not isinstance(options, dict):
                            raise ValueError('Invalid observability options')
                        listen = options.get('stats_listen')
                        stats = anyt.stats_api(listen,
                                                ['snell-lab-' + str(i) for i in range(1, 4)],
                                                ['snell-lab-' + str(i) for i in range(1, 4)],
                                                [o['tag'] for o in config['outbounds']])
                    except (OSError, ValueError, KeyError, TypeError):
                        listen, stats, options = None, None, {}
                    events = anyt.connection_logging(config, options)
                    stats, suspended_stats_listen = select_stats(anyt, listen, stats, child, child_stats_listen, suspended_stats_listen)
                    if stats is not None:
                        config['experimental'] = stats
                    raw = json.dumps(config, sort_keys=True).encode()
                    fingerprint = hashlib.sha256(raw).hexdigest()
                    # Stop stale policy before accepting a changed configuration.
                    if child and (fingerprint != previous or child.poll() is not None):
                        if child.poll() is not None:
                            record_event('engine_exited', str(child.returncode))
                        child.terminate(); child.wait(timeout=10); child = None; child_stats_listen = None
                    if child is None:
                        engine, engine_env = select_engine()
                        path = BASE / 'policy.json'
                        path.write_bytes(raw)
                        subprocess.run([str(engine), 'check', '-c', str(path)], env=engine_env, check=True, capture_output=True, timeout=20)
                        with (RUN / 'engine.log').open('ab') as log:
                            child = subprocess.Popen([str(engine), 'run', '-c', str(path)], env=engine_env, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
                        child_stats_listen = listen if stats else None
                        previous = fingerprint
                    if events:
                        anyt.compact_connection_log(RUN / 'policy.log')
                    for slot in settings['slots']:
                        subprocess.run(['iptables', '-N', 'GR_SNELL_IN'], capture_output=True)
                        accept = ['GR_SNELL_IN', '-p', 'tcp', '--dport', str(slot['port']), '-j', 'ACCEPT']
                        if subprocess.run(['iptables', '-C'] + accept, capture_output=True).returncode:
                            subprocess.run(['iptables', '-A'] + accept, check=True, capture_output=True)
                        rule = ['INPUT', '-p', 'tcp', '--dport', str(slot['port']), '-j', 'GR_SNELL_IN']
                        if subprocess.run(['iptables', '-C'] + rule, capture_output=True).returncode:
                            subprocess.run(['iptables', '-I'] + rule, check=True, capture_output=True)
                    (RUN / 'healthy').write_text(str(time.time()))
                    if last_failure:
                        record_event('policy_recovered')
                        last_failure = None
                except Exception as exc:
                    failure = type(exc).__name__
                    if last_failure != failure:
                        record_event('policy_failed', failure)
                    last_failure = failure
                    import traceback
                    (RUN / 'last-error.private.log').write_text(traceback.format_exc())
                    if child:
                        child.terminate(); child.wait(timeout=10); child = None
                    (RUN / 'healthy').unlink(missing_ok=True)
                finally:
                    lease.close()
                time.sleep(2)
        finally:
            if child:
                child.terminate(); child.wait(timeout=10)
            (RUN / 'watch.pid').unlink(missing_ok=True)
            (RUN / 'healthy').unlink(missing_ok=True)
            record_event('watch_stopped')


def start_watcher():
    if owned_pid():
        return
    with (RUN / 'watch.log').open('ab') as log:
        subprocess.Popen(['/opt/bin/python3', str(BASE / 'channel-snell.py'), 'watch'], stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)


def main():
    guard = Path('/opt/etc/ghostroute-egress-emergency/guard.py')
    if guard.exists() and os.environ.get('GR_EGRESS_GUARD_WRAPPED') != '1' and sys.argv[1:2] != ['watch']:
        os.execv('/opt/bin/python3', ['/opt/bin/python3', str(guard), '--', '/opt/bin/python3', __file__, *sys.argv[1:]])
    os.umask(0o077)
    RUN.mkdir(mode=0o700, exist_ok=True)
    action = sys.argv[1]
    pid = owned_pid()
    if action == 'watch':
        watch()
    elif action in ('start', 'enable', 'reconcile'):
        if action == 'enable':
            (BASE / 'enabled').touch()
            record_event('enabled')
            subprocess.run(['cru', 'a', 'ChannelSnell', '* * * * * /opt/bin/python3 /opt/etc/ghostroute-snell/channel-snell.py reconcile'], check=True)
        if action == 'reconcile' and not (BASE / 'enabled').is_file():
            return
        if action == 'reconcile' and not pid:
            record_event('watch_recovery_requested')
        start_watcher()
    elif action in ('stop', 'disable'):
        if action == 'disable':
            (BASE / 'enabled').unlink(missing_ok=True)
            record_event('disabled')
            subprocess.run(['cru', 'd', 'ChannelSnell'], capture_output=True)
        if pid:
            os.kill(pid, signal.SIGTERM)
            for _ in range(100):
                if not owned_pid(): break
                time.sleep(.1)
            else: raise RuntimeError('Watcher did not stop')
        for slot in json.loads((BASE / 'settings.json').read_text())['slots']:
            rule = ['INPUT', '-p', 'tcp', '--dport', str(slot['port']), '-j', 'GR_SNELL_IN']
            while subprocess.run(['iptables', '-C'] + rule, capture_output=True).returncode == 0:
                subprocess.run(['iptables', '-D'] + rule, check=True, capture_output=True)
            subprocess.run(['iptables', '-D', 'GR_SNELL_IN', '-p', 'tcp', '--dport', str(slot['port']), '-j', 'ACCEPT'], capture_output=True)
        subprocess.run(['iptables', '-X', 'GR_SNELL_IN'], capture_output=True)
    elif action == 'status':
        healthy = RUN / 'healthy'
        print(json.dumps({'watch_running': bool(pid), 'enabled': (BASE / 'enabled').is_file(), 'recent_policy_check': bool(healthy.exists() and time.time()-float(healthy.read_text()) < 10)}))
    else:
        raise ValueError('Expected start/stop/enable/disable/reconcile/watch/status')


if __name__ == '__main__':
    main()
