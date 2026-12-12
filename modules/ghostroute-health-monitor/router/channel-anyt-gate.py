#!/usr/bin/env python3
"""Read-only production admission evidence; temporary loopback probe only."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time


class GateError(ValueError):
    """Only fixed, public reason codes may reach the operator."""


def report_slow(stage, started, threshold):
    elapsed = time.monotonic() - started
    if elapsed >= threshold:
        print(f'anyT gate: slow={stage} elapsed_ms={int(elapsed * 1000)}', file=sys.stderr)


def read_status(base):
    busy = {'Channel anyT operation is already running',
            'Egress transition busy; retry observation later'}
    started = time.monotonic()
    deadline = started + 20
    for attempt in range(1, 5):
        try:
            data = subprocess.check_output(['/opt/bin/python3', str(base / 'channel-anytls.py'), 'status'],
                                           stderr=subprocess.PIPE, text=True,
                                           timeout=max(.1, deadline - time.monotonic()))
            status = json.loads(data)
            report_slow('status', started, 8)
            return status
        except subprocess.CalledProcessError as error:
            reason = (error.stderr or '').strip()
            if reason == 'Interrupted egress transition requires recovery':
                raise GateError('recovery-required') from None
            if error.returncode != 1 or reason not in busy:
                raise GateError('status-failed') from None
            delay = .5 * attempt
            if attempt == 4 or time.monotonic() + delay >= deadline:
                raise GateError('status-busy') from None
            print(f'anyT gate: retry=status-busy attempt={attempt + 1}', file=sys.stderr)
            time.sleep(delay)
        except subprocess.TimeoutExpired:
            raise GateError('status-timeout') from None
        except (OSError, ValueError):
            raise GateError('status-failed') from None


def owns_listener(pid, port):
    # The free port can be taken between the reservation and engine startup.
    address = f'0100007F:{port:04X}'
    with Path('/proc/net/tcp').open() as sockets:
        for line in sockets:
            fields = line.split()
            if len(fields) > 9 and fields[1] == address and fields[3] == '0A':
                for fd in Path(f'/proc/{pid}/fd').iterdir():
                    try:
                        if os.readlink(fd) == f'socket:[{fields[9]}]':
                            return True
                    except FileNotFoundError:
                        continue
    return False


def wait_for_probe(process, port):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise GateError('probe-exited')
        try:
            with socket.create_connection(('127.0.0.1', port), timeout=.1):
                break
        except OSError:
            time.sleep(.1)
    else:
        raise GateError('probe-start-timeout')
    if not owns_listener(process.pid, port) or process.poll() is not None:
        raise GateError('probe-listener-mismatch')


def run():
    os.umask(0o077)
    base = Path('/opt/etc/ghostroute-anytls')
    if not (base / 'settings.json').exists():
        print(json.dumps({'installed': False}))
        return
    status = read_status(base)
    settings = json.loads((base / 'settings.json').read_text())
    required = ('boot_persistent', 'policy_running', 'watch_running', 'source_current')
    if not all(status.get(k) is True for k in required) or status.get('contained') is not False:
        raise GateError('service-not-ready')
    cron = subprocess.check_output(['cru', 'l'], text=True, stderr=subprocess.PIPE)
    if 'ChannelAnyT' not in cron:
        raise GateError('cron-missing')
    for name in ('services-start', 'firewall-start'):
        if 'channel-anytls.py' not in Path('/jffs/scripts/' + ('ghostroute-runtime-supervisor.sh' if name == 'services-start' else name)).read_text():
            raise GateError('hook-missing')
    try:
        subprocess.run(['iptables', '-C', 'INPUT', '-p', 'tcp', '--dport', str(settings['port']), '-j', 'GR_ATLS_IN'], check=True, capture_output=True)
        rules = subprocess.check_output(['iptables', '-S', 'GR_ATLS_IN'], text=True, stderr=subprocess.PIPE)
    except subprocess.CalledProcessError:
        raise GateError('firewall-check-failed') from None
    if [r for r in rules.splitlines() if r.startswith('-A ')] != [
        '-A GR_ATLS_IN -j ACCEPT', '-A GR_ATLS_IN -i lo -j ACCEPT', '-A GR_ATLS_IN -j DROP']:
        raise GateError('firewall-mismatch')
    with tempfile.TemporaryDirectory(prefix='anyt-gate-', dir='/tmp') as tmp:
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        config = {'log': {'level': 'error'},
                  'inbounds': [{'type': 'socks', 'listen': '127.0.0.1', 'listen_port': port}],
                  'outbounds': [{'type': 'anytls', 'server': '127.0.0.1', 'server_port': settings['port'],
                      'password': next(u['password'] for u in settings['users'] if u['name'] == 'lab-probe'),
                      'tls': {'enabled': True, 'server_name': settings['server_name']}}]}
        path = Path(tmp) / 'config.json'
        path.write_text(json.dumps(config))
        binary = str(base / 'sing-box-atls')
        started = time.monotonic()
        try:
            subprocess.run([binary, 'check', '-c', str(path)], check=True, capture_output=True, timeout=20)
            report_slow('probe-config', started, 10)
        except subprocess.TimeoutExpired:
            raise GateError('probe-config-timeout') from None
        except (OSError, subprocess.SubprocessError):
            raise GateError('probe-config-failed') from None
        with (Path(tmp) / 'log').open('wb') as log:
            process = subprocess.Popen([binary, 'run', '-c', str(path)], stdin=subprocess.DEVNULL,
                                       stdout=log, stderr=log)
            try:
                wait_for_probe(process, port)
                subprocess.run(['/opt/bin/curl', '-q', '-4', '-fsS', '--noproxy', '',
                                '--connect-timeout', '5', '--max-time', '15',
                                '--max-filesize', '1048576', '--proxy', 'socks5h://127.0.0.1:' + str(port),
                                'https://example.com/'], check=True, capture_output=True, timeout=18)
                if process.poll() is not None:
                    raise GateError('probe-exited')
            except subprocess.TimeoutExpired:
                raise GateError('https-timeout') from None
            except subprocess.CalledProcessError as error:
                raise GateError('https-timeout' if error.returncode == 28 else 'https-failed') from None
            finally:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
    # Private output consumed locally, never printed by the public command.
    print(json.dumps({'installed': True, 'settings': settings}))


if __name__ == '__main__':
    try:
        run()
    except GateError as error:
        raise SystemExit(f'anyT gate failed: reason={error}') from None
    except Exception:
        raise SystemExit('anyT gate failed: reason=runtime-error') from None
