"""Atomic state and interval spool for isolated-channel counter samples."""
import json
import os
import shutil
import sqlite3
import tempfile
from contextlib import closing
from datetime import datetime
from pathlib import Path

from isolated_channel_collector import profile_counters, profile_intervals


def initialize(db):
    db.execute('create table if not exists state (channel text primary key, sample text not null)')
    db.execute('create table if not exists intervals (sample_id text primary key, ts text not null, payload text not null)')
    db.execute('create table if not exists gaps (channel text not null, ts text not null, reason text not null)')
    db.execute('create table if not exists status (channel text primary key, available integer not null)')
    db.execute('create table if not exists log_cursors (file_id text primary key, offset integer not null, updated_ts text not null)')
    db.commit()


def ingest(db, sample):
    """Commit new baseline and its deltas together, including explicit gaps."""
    with db:
        return _ingest(db, sample)


def ingest_poll(db, samples, *, gaps=(), failure_ts=None):
    """Commit one completed poll. Reject malformed counters per channel."""
    failed = []
    if not samples and not gaps:
        return failed
    with db:
        for gap in gaps:
            _record_gap(db, *gap)
        if not samples:
            return failed
        # An outer transaction keeps RELEASE from committing each sample.
        if not db.in_transaction:
            db.execute('begin')
        for sample in samples:
            db.execute('savepoint channel_sample')
            try:
                _ingest(db, sample)
            except (ValueError, KeyError, IndexError, RuntimeError):
                db.execute('rollback to channel_sample')
                failed.append(sample['channel'])
            db.execute('release channel_sample')
        if failure_ts is not None:
            for channel in failed:
                _record_gap(db, channel, failure_ts, 'sampling_failed')
    return failed


def mark_available(db, channel):
    if db.execute('select available from status where channel = ?', (channel,)).fetchone() != (1,):
        db.execute('insert or replace into status values (?, 1)', (channel,))


def _ingest(db, sample):
    channel = sample['channel']
    stamp = datetime.fromisoformat(sample['ts'].replace('Z', '+00:00'))
    if stamp.tzinfo is None or not sample.get('instance_id'):
        raise ValueError('sample requires timezone and process identity')
    profile_counters(channel, sample['stats'])
    entry = db.execute('select sample from state where channel = ?', (channel,)).fetchone()
    rows, gaps = profile_intervals(json.loads(entry[0]), sample) if entry else ([], ['initial_baseline'])
    for row in rows:
        db.execute('insert or ignore into intervals values (?, ?, ?)', (row['sample_id'], row['ts'], json.dumps(row, separators=(',', ':'))))
    for reason in gaps:
        db.execute('insert into gaps values (?, ?, ?)', (channel, sample['ts'], reason))
    # Keep the existing row and its primary-key index entry. Even a quiet
    # sample advances the durable left edge used for the next interval ID.
    db.execute('insert into state values (?, ?) on conflict(channel) do update set sample = excluded.sample',
               (channel, json.dumps(sample, separators=(',', ':'))))
    mark_available(db, channel)
    return len(rows), gaps


def open_store(path):
    db = sqlite3.connect(path, timeout=10)
    try:
        initialize(db)
    except sqlite3.Error:
        db.close()
        raise
    return db


def corruption_error(error):
    return (getattr(error, 'sqlite_errorcode', 0) & 0xFF) in (
        sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB,
    )


def recover_store(path, evidence_path, cutoff):
    """Replace a proven corrupt store while the caller holds the sampler lock."""
    if not path.exists():
        return None
    try:
        with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)) as db:
            if db.execute('pragma quick_check(1)').fetchone() == ('ok',):
                return None
    except sqlite3.DatabaseError as error:
        if not corruption_error(error):
            raise

    backup = Path(tempfile.mkdtemp(prefix='isolated-channel-recovery-', dir=path.parent))
    sidecars = [path.with_name(path.name + suffix) for suffix in ('-wal', '-shm', '-journal')]
    for source in (path, evidence_path, *sidecars):
        if source.exists():
            with source.open('rb') as original, (backup / source.name).open('xb') as archived:
                shutil.copyfileobj(original, archived)
                archived.flush()
                os.fsync(archived.fileno())

    replacement = backup / 'replacement.sqlite'
    archived_evidence = backup / evidence_path.name
    with closing(open_store(replacement)) as db:
        if archived_evidence.exists():
            with archived_evidence.open(encoding='utf-8') as stream, db:
                for line in stream:
                    row = json.loads(line)
                    stamp = datetime.fromisoformat(row['ts'].replace('Z', '+00:00'))
                    # The archived export also contains optional RAM snapshots.
                    # They have no interval ID or recoverable counter baseline.
                    if stamp < cutoff or row.get('kind') == 'observation':
                        continue
                    if row.get('kind') == 'gap':
                        db.execute('insert into gaps values (?, ?, ?)',
                                   (row['channel'], row['ts'], row['reason']))
                    else:
                        db.execute('insert or ignore into intervals values (?, ?, ?)',
                                   (row['sample_id'], row['ts'], line.strip()))
        if db.execute('pragma quick_check(1)').fetchone() != ('ok',):
            raise RuntimeError('replacement isolated-channel store failed integrity check')

    # Keep the original in place until all copies and the replacement are ready.
    for sidecar in sidecars:
        sidecar.unlink(missing_ok=True)
    os.replace(replacement, path)
    return backup


def record_gap(db, channel, timestamp, reason):
    with db:
        _record_gap(db, channel, timestamp, reason)


def _record_gap(db, channel, timestamp, reason):
    if channel not in ('anyT', 'Snell', 'Amn', 'D') or reason not in ('sampling_failed', 'inactive'):
        raise ValueError('invalid gap')
    status = db.execute('select available from status where channel = ?', (channel,)).fetchone()
    if status == (0,):
        last_gap = db.execute('select reason from gaps where channel = ? order by rowid desc limit 1',
                              (channel,)).fetchone()
        if last_gap == (reason,):
            return
    db.execute('insert into gaps values (?, ?, ?)', (channel, timestamp, reason))
    db.execute('insert or replace into status values (?, 0)', (channel,))
    if reason == 'inactive':
        db.execute('delete from state where channel = ?', (channel,))
