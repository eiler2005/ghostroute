#!/opt/bin/python3
"""Poll loopback-only isolated channel counters without changing routing."""
import argparse
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
from functools import lru_cache
from datetime import datetime, timedelta, timezone

sys.path.insert(0, str(Path(__file__).resolve().parent))
from isolated_channel_store import corruption_error, ingest_poll, mark_available, open_store, record_gap, recover_store
from amn_counters import extract as extract_amn, profile_keys as amn_profile_keys
from channel_d_spool import collect as collect_d

STATE = Path('/opt/var/log/router_configuration')
TIMING_STATE = Path('/tmp/ghostroute-isolated-timing')
RETENTION = timedelta(days=8)
CLIENT = '/opt/libexec/ghostroute-channel-stats'
CHANNELS = {
    'anyT': ('/opt/etc/ghostroute-anytls/sing-box-atls', '/opt/etc/ghostroute-anytls/policy.json',
             ['lab-client'] + ['lab-client-%02d' % n for n in range(2, 9)]),
    'Snell': ('/opt/etc/ghostroute-snell/sing-box-snell', '/opt/etc/ghostroute-snell/policy.json',
              ['snell-lab-%d' % n for n in range(1, 4)]),
}


class PollTiming:
    """Keep one private, opt-in sample of stage wall time and process CPU time."""

    def __init__(self):
        self.enabled = False
        self.stages = {}
        try:
            directory = TIMING_STATE.lstat()
            marker = (TIMING_STATE / 'enabled').lstat()
            age_ns = time.time_ns() - marker.st_mtime_ns
            self.enabled = (stat.S_ISDIR(directory.st_mode)
                            and directory.st_uid == os.getuid()
                            and stat.S_IMODE(directory.st_mode) == 0o700
                            and _private_regular(marker) and marker.st_size == 0
                            and 0 <= age_ns < 3600 * 10**9)
        except OSError:
            pass
        if self.enabled:
            self.wall = time.monotonic_ns()
            self.cpu = time.process_time_ns()

    def mark(self, stage):
        if self.enabled:
            wall, cpu = time.monotonic_ns(), time.process_time_ns()
            self.stages[stage] = {'wall_us': (wall - self.wall) // 1000,
                                  'cpu_us': (cpu - self.cpu) // 1000}
            self.wall, self.cpu = wall, cpu

    def publish(self, failed):
        if not self.enabled:
            return
        temporary = TIMING_STATE / '.last-poll.json'
        try:
            temporary.unlink(missing_ok=True)
            with temporary.open('x', encoding='ascii') as stream:
                completed_at = datetime.now(timezone.utc).isoformat(timespec='microseconds').replace('+00:00', 'Z')
                json.dump({'schema_version': 1, 'completed_at': completed_at,
                           'failed': failed, 'stages': self.stages},
                          stream, separators=(',', ':'))
                stream.write('\n')
            os.replace(temporary, TIMING_STATE / 'last-poll.json')
        except OSError:
            pass


@lru_cache(maxsize=2)
def binary_digest(path, inode, modified, changed):
    # One streaming read per executable version in this single-poll process.
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(65536), b''):
            digest.update(block)
    return digest.hexdigest()


def process_instance(binary, config_path, *, optional=False, proc=Path('/proc')):
    matches = []
    boot_id = (proc / 'sys/kernel/random/boot_id').read_text().strip()
    normal = Path(binary)
    strict = normal.parent / 'strict' / normal.name
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            args = (entry / 'cmdline').read_bytes().split(b'\0')
            if args[1:4] != [b'run', b'-c', config_path.encode()]:
                continue
            actual = Path(os.fsdecode(args[0]))
            if actual not in (normal, strict) or not (entry / 'exe').samefile(actual):
                raise RuntimeError('unrecognized running binary')
            if actual == strict:
                info = actual.stat()
                try:
                    pin = (normal.parent / 'strict-reality.sha256').read_text().strip()
                    digest = binary_digest(actual, info.st_ino, info.st_mtime_ns, info.st_ctime_ns)
                except OSError as error:
                    raise RuntimeError('strict binary verification failed') from error
                if digest != pin:
                    raise RuntimeError('unapproved strict binary')
            stat = (entry / 'stat').read_text()
            start_ticks = stat[stat.rindex(')') + 2:].split()[19]
            matches.append(boot_id + ':' + entry.name + ':' + start_ticks)
        except (OSError, ValueError, IndexError):
            continue
    if not matches and optional:
        return None
    if len(matches) != 1:
        raise RuntimeError('channel process not uniquely identified')
    return matches[0]


def collect(channel, binary, config_path, expected_users):
    raw = Path(config_path).read_bytes()
    config = json.loads(raw)
    api = config.get('experimental', {}).get('v2ray_api', {})
    stats = api.get('stats', {})
    if not stats.get('enabled') or not set(expected_users) <= set(stats.get('users', [])):
        raise RuntimeError('profile counters are not enabled')
    before = process_instance(binary, config_path)
    response = subprocess.run([CLIENT, api.get('listen', '')], capture_output=True, check=True, timeout=10)
    counters = json.loads(response.stdout)['stat']
    after = process_instance(binary, config_path)
    if before != after or raw != Path(config_path).read_bytes():
        raise RuntimeError('channel process changed during query')
    return {'channel': channel, 'instance_id': before,
            'ts': datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z'),
            'stats': counters}


def amn_instance():
    pid = int(Path('/tmp/ghostroute-amn/engine.pid').read_text().strip())
    proc = Path('/proc') / str(pid)
    if b'/opt/etc/ghostroute-amn/amneziawg-go' not in (proc / 'cmdline').read_bytes().split(b'\0'):
        raise RuntimeError('Amn engine identity mismatch')
    stat = (proc / 'stat').read_text()
    ticks = stat[stat.rindex(')') + 2:].split()[19]
    boot_id = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    return boot_id + ':' + str(pid) + ':' + ticks


def collect_amn():
    path = Path('/opt/etc/ghostroute-amn/settings.json')
    settings_raw = path.read_bytes()
    before = amn_instance()
    response = b''
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(5)
        sock.connect('/var/run/amneziawg/gr-amn.sock')
        sock.sendall(b'get=1\n\n')
        while not response.endswith(b'\n\n'):
            chunk = sock.recv(8192)
            if not chunk or len(response) + len(chunk) > 1024 * 1024:
                raise RuntimeError('incomplete Amn response')
            response += chunk
    settings = json.loads(settings_raw)
    counters = extract_amn(settings, response.decode('utf-8'))
    if before != amn_instance() or settings_raw != path.read_bytes():
        raise RuntimeError('Amn changed during query')
    peer_fingerprint = hashlib.sha256(json.dumps(amn_profile_keys(settings), sort_keys=True).encode()).hexdigest()
    return {'channel': 'Amn', 'instance_id': before + ':' + peer_fingerprint,
            'ts': datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z'),
            'stats': counters}


def _payload_lines(db, observations):
    for (payload,) in db.execute('select payload from intervals order by ts, sample_id'):
        yield payload + '\n'
    for batch in observations:
        for sample in batch:
            yield json.dumps(sample, separators=(',', ':')) + '\n'
    for channel, ts, reason in db.execute('select channel, ts, reason from gaps order by ts, channel'):
        yield json.dumps({'kind': 'gap', 'channel': channel, 'ts': ts, 'reason': reason},
                         separators=(',', ':')) + '\n'


def _private_regular(info):
    return (stat.S_ISREG(info.st_mode)
            and info.st_uid == os.getuid()
            and stat.S_IMODE(info.st_mode) == 0o600
            and info.st_nlink == 1)


def _matches_existing(target, lines):
    try:
        st = os.lstat(target)
    except FileNotFoundError:
        return False
    if not _private_regular(st):
        return False
    try:
        # O_NOFOLLOW refuses a symlink swapped in after lstat; O_NONBLOCK keeps
        # a swapped-in FIFO from blocking the open before fstat can reject it.
        fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return False
    except OSError as error:
        if error.errno in (errno.ELOOP, errno.ENOTDIR):
            return False
        raise
    with os.fdopen(fd, 'rb') as stream:
        fst = os.fstat(stream.fileno())
        if not _private_regular(fst) or (fst.st_dev, fst.st_ino) != (st.st_dev, st.st_ino):
            return False
        for line in lines:
            expected = line.encode('utf-8')
            if stream.read(len(expected)) != expected:
                return False
        return not stream.read(1)


def export_tail(db):
    # A late D event can have an older timestamp than the last exported row.
    return db.execute('select (select max(rowid) from intervals), (select max(rowid) from gaps)').fetchone()


def export(db, state_dir, observations=(), *, changed=False, timing=None):
    target = state_dir / 'isolated-channel-deltas.jsonl'
    # New events and fresh observations need only one SQL pass. A quiet
    # database alone cannot prove that the last publication succeeded.
    if not changed and not observations:
        identical = _matches_existing(target, _payload_lines(db, ()))
        if timing is not None:
            timing.mark('export_check')
        if identical:
            return
    fd, temporary = tempfile.mkstemp(prefix='.isolated-channel-', dir=state_dir)
    try:
        with os.fdopen(fd, 'wb') as stream:
            for line in _payload_lines(db, observations):
                stream.write(line.encode('utf-8'))
            if timing is not None:
                timing.mark('export_stream')
            stream.flush()
            os.fsync(stream.fileno())
        if timing is not None:
            timing.mark('export_sync')
        os.replace(temporary, target)
    except BaseException:
        # A read-only remount can make cleanup fail after the original I/O error.
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        except OSError as cleanup:
            try:
                print(f'Isolated export cleanup failed (errno {cleanup.errno})', file=sys.stderr)
            except OSError:
                pass  # stderr can be on the same volume.
        raise
    if timing is not None:
        timing.mark('export_replace')


def channel_d_logging_enabled():
    path = Path('/opt/etc/caddy/channel-d-naiveproxy/Caddyfile')
    try:
        config = path.read_text()
    except FileNotFoundError:
        return False
    return all(item in config for item in ('channel-d-access.log', 'log_append method',
                                            'log_append proto', 'request delete', 'resp_headers delete'))


def main(recover=False):
    os.umask(0o077)
    STATE.mkdir(parents=True, exist_ok=True)
    with (STATE / 'isolated-channel.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if recover:
                print('Isolated-channel sampler is running; retry recovery', file=sys.stderr)
                return os.EX_TEMPFAIL
            return 0
        path = STATE / 'isolated-channel.sqlite'
        if recover:
            backup = recover_store(path, STATE / 'isolated-channel-deltas.jsonl',
                                   datetime.now(timezone.utc) - RETENTION)
            print('Recovered isolated-channel SQLite store' if backup else
                  'No corrupt isolated-channel SQLite store found')
            return 0
        timing = PollTiming()
        result = None
        try:
            result = _poll(path, timing)
            return result
        finally:
            if result is None:
                timing.mark('interrupted')
            timing.publish(result != 0)


def _expire(db, table, column, cutoff):
    # Even an empty DELETE can start a write transaction on the USB store.
    if not db.execute(f'select 1 from {table} where {column} < ? limit 1', (cutoff,)).fetchone():
        return 0
    return db.execute(f'delete from {table} where {column} < ?', (cutoff,)).rowcount


def _poll(path, timing):
    try:
        db = open_store(path)
    except sqlite3.DatabaseError as error:
        if not corruption_error(error):
            raise
        timing.mark('store_open')
        print('Corrupt isolated-channel SQLite store; use --recover-store', file=sys.stderr)
        return 1
    timing.mark('store_open')
    prior_tail = export_tail(db)
    timing.mark('export_bookmark')
    errors = []
    samples = []
    gaps = []
    for channel, args in CHANNELS.items():
        try:
            if (channel == 'Snell' and not Path(args[1]).with_name('enabled').is_file()
                    and not process_instance(*args[:2], optional=True)):
                now = datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')
                gaps.append((channel, now, 'inactive'))
                continue
            samples.append(collect(channel, *args))
        except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError):
            errors.append(channel)
            now = datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')
            gaps.append((channel, now, 'sampling_failed'))
        finally:
            timing.mark(channel)
    now = datetime.now(timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')
    if not Path('/var/run/amneziawg/gr-amn.sock').exists():
        gaps.append(('Amn', now, 'inactive'))
    else:
        try:
            samples.append(collect_amn())
        except (OSError, ValueError, KeyError, IndexError, RuntimeError):
            errors.append('Amn')
            gaps.append(('Amn', now, 'sampling_failed'))
    timing.mark('Amn')
    d_profiles = Path('/opt/etc/ghostroute-observability/channel-d-profiles.json')
    try:
        d_enabled = d_profiles.exists() and channel_d_logging_enabled()
    except (OSError, ValueError):
        d_enabled = False
        errors.append('D')
        gaps.append(('D', now, 'sampling_failed'))
    else:
        if not d_enabled:
            gaps.append(('D', now, 'inactive'))
    # Only intervals are independent of gap deduplication and D log cursors.
    # ingest_poll commits the pending delete with the counters before any D I/O.
    cutoff = (datetime.now(timezone.utc) - RETENTION).isoformat(timespec='seconds').replace('+00:00', 'Z')
    with db:
        try:
            expired = _expire(db, 'intervals', 'ts', cutoff)
        except sqlite3.Error:
            # Preserve the counter checkpoint on a failed delete. The normal
            # post-D sweep retries it and propagates any persistent error.
            db.rollback()
            expired = 0
        timing.mark('interval_expiry')
        errors.extend(ingest_poll(db, samples, gaps=gaps, failure_ts=now))
    timing.mark('ingest')
    if d_enabled:
        try:
            if collect_d(db, STATE, d_profiles, now):
                # Recovery-only installs may still have the previous spool.
                # With a current spool the status check performs no write.
                with db:
                    mark_available(db, 'D')
            else:
                record_gap(db, 'D', now, 'sampling_failed')
                errors.append('D')
        except (OSError, ValueError, KeyError, RuntimeError):
            errors.append('D')
            record_gap(db, 'D', now, 'sampling_failed')
    timing.mark('D')
    cutoff = (datetime.now(timezone.utc) - RETENTION).isoformat(timespec='seconds').replace('+00:00', 'Z')
    # Recheck the exact export boundary, including partial or late D imports.
    with db:
        expired += _expire(db, 'intervals', 'ts', cutoff)
        expired += _expire(db, 'gaps', 'ts', cutoff)
        _expire(db, 'log_cursors', 'updated_ts', cutoff)
    timing.mark('retention')
    history = ()
    # A failed optional observer must not block profile counter publication.
    try:
        from channel_transport import poll
        statuses = {lane: ('available' if ok else 'unavailable' if lane in errors else 'inactive')
                    for lane, ok in db.execute('select channel, available from status')
                    if lane in ('anyT', 'Snell', 'Amn', 'D')}
        batches = poll(now, statuses)
        # Older v3 readers reject new record types. Keep the shadow series
        # in tmpfs until the consuming release explicitly opts in.
        if Path(__file__).with_name('publish-channel-observations').is_file():
            history = batches[-12:]  # One hour of overlap for periodic imports.
    except (ImportError, OSError, ValueError, IndexError, KeyError, TypeError):
        errors.append('observations')
    timing.mark('observations')
    export(db, STATE, history, changed=bool(expired) or export_tail(db) != prior_tail,
           timing=timing)
    timing.mark('export')
    db.close()
    timing.mark('store_close')
    if errors:
        print('Counter sample unavailable: ' + ', '.join(errors), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--recover-store', action='store_true',
                        help='archive and replace a corrupt isolated-channel database')
    raise SystemExit(main(parser.parse_args().recover_store))
