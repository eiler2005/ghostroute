#!/opt/bin/python3
"""Serialize egress changes with recovery owners; never retain locks in daemons."""
import fcntl
import os
from pathlib import Path
import subprocess
import sys

BASE = Path('/opt/etc/ghostroute-egress-emergency')
LOCK = Path('/tmp/ghostroute-egress-emergency.lock')

def inherited():
    try:
        fd = int(os.environ['GR_EGRESS_LOCK_FD'])
        return fd if os.fstat(fd).st_ino == LOCK.stat().st_ino else None
    except (KeyError, ValueError, OSError):
        return None

def shared(observe):
    handle = LOCK.open('a')
    try:
        fcntl.flock(handle, fcntl.LOCK_SH | (fcntl.LOCK_NB if observe else 0))
    except BlockingIOError:
        handle.close()
        raise SystemExit('Egress transition busy; retry observation later') from None
    return handle

def observation(command):
    # Installed wrappers pass INTERPRETER SCRIPT [ACTION ...]. Preserve those
    # interfaces so diagnostics on existing channels need no client update.
    if len(command) == 2 and Path(command[1]).name in ('ghostroute-runtime-supervisor', 'ghostroute-runtime-supervisor.sh'):
        return True
    action = command[2] if len(command) > 2 else command[-1]
    return action in ('status', 'channel-m-status', 'preflight', 'strict-preflight',
                      'check-config', '-h', '--help')

def main():
    command = sys.argv[1:]
    if command[:1] == ['--']: command = command[1:]
    bank = command[:1] == ['--bank-probe']
    if bank: command = command[1:]
    if not command:
        raise SystemExit('Missing guarded command')
    observe = bank or observation(command)
    borrowed = inherited()
    handle = None
    if borrowed is None:
        # Recover an interrupted transition before any ordinary recovery starts.
        if not observe and (BASE / 'transition.json').exists():
            subprocess.run(['/opt/bin/python3', str(BASE / 'controller.py'), 'recover'], check=True)
        handle = shared(observe)
        if (BASE / 'transition.json').exists():
            handle.close()
            raise SystemExit('Interrupted egress transition requires recovery')
    if bank and (BASE/'state.json').exists():
        import json
        if json.loads((BASE/'state.json').read_text()).get('selected')=='emergency':
            raise SystemExit('Inactive primary profile probes are blocked while emergency is selected')
    env = dict(os.environ, GR_EGRESS_GUARD_WRAPPED='1')
    # Parent owns the lease; background daemons must not inherit its fd.
    result = subprocess.run(command, env=env, close_fds=True)
    if handle: handle.close()
    raise SystemExit(result.returncode)

if __name__ == '__main__': main()
