from datetime import datetime, timezone
import importlib.machinery
import importlib.util
from pathlib import Path
import runpy
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock, patch

path = Path(__file__).resolve().parents[1] / 'bin/reset-traffic-history'
loader = importlib.machinery.SourceFileLoader('reset_traffic', str(path))
spec = importlib.util.spec_from_loader(loader.name, loader)
module = importlib.util.module_from_spec(spec)
loader.exec_module(module)


origin = runpy.run_path(str(path.with_name('capture-traffic-origin')))


class CaptureTest(unittest.TestCase):
    def test_reads_only_current_approved_commands_and_never_overwrites(self):
        capture = origin['capture']
        now = datetime.now(timezone.utc).replace(microsecond=0)
        clock = now.strftime('%Y-%m-%dT%H:%M:%S%z')
        fixture = [clock, 'wan0|11|22\n', 'client|label|1|2|3|4|5|6|?|label\n', 'remote|sample|1|2\n']
        reader = Mock(side_effect=fixture)
        with tempfile.TemporaryDirectory() as d, patch.dict(capture.__globals__, request=reader):
            target = Path(d) / 'new'
            self.assertFalse(target.exists())
            capture(target)
            self.assertEqual((target / 'cutoff.txt').read_text(), now.strftime('%Y-%m-%dT%H:%M:%SZ\n'))
            self.assertEqual((target / 'mobile-reality-counters.tsv').read_text(), clock + '|' + fixture[3])
            self.assertEqual((target / 'interface-counters.tsv').read_text(), clock + '|' + fixture[1])
            self.assertEqual((target / 'lan-device-counters.tsv').read_text(), clock + '|' + fixture[2])
            with self.assertRaises(FileExistsError):
                capture(target)
            calls = reader.call_args_list
            self.assertEqual([x.args[0] for x in calls], [origin['CLOCK'], 'sh -s', origin['LAN'], 'sh -s'])
            self.assertIn('/sys/class/net/', calls[1].args[1])
            self.assertIn('TMP_CLIENT_MAP=', calls[3].args[1])

    def test_no_partial_baseline_after_failed_read(self):
        capture = origin['capture']
        now = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S%z')
        with tempfile.TemporaryDirectory() as d:
            target = Path(d) / 'new'
            for fixture in (['2000-01-01T00:00:00Z'], [now, '', '', ''], [now, 'wan0|10|20', '', '']):
                with patch.dict(capture.__globals__, request=Mock(side_effect=fixture)):
                    with self.assertRaises(RuntimeError):
                        capture(target)
                self.assertFalse(target.exists())


class ResetTest(unittest.TestCase):
    def test_removes_history_preserving_settings_schema_and_health(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'ghostroute.db'
            db = sqlite3.connect(path)
            db.executescript('''
                pragma journal_mode=WAL;
                create table snapshots(id integer primary key, type text, payload_json text);
                create table traffic_facts(id integer primary key, bytes integer, raw_json text);
                create index traffic_bytes on traffic_facts(bytes);
                create table client_traffic_hourly(id integer primary key, bytes integer);
                create table network_boundary_daily(day_start_utc text, total_bytes integer);
                insert into network_boundary_daily values('2026-06-01', 900);
                create table client_counter_daily(
                    day_start_utc text, day_msk_key text not null, client_key text, channel text, bytes integer,
                    primary key (day_start_utc, client_key, channel)) without rowid;
                insert into client_counter_daily(day_start_utc,day_msk_key,client_key,channel,bytes)
                    values('2026-05-31T21:00:00.000Z','2026-06-01','fixture','LAN',100);
                create table console_settings(key text primary key, value text);
                create table audit_log(id integer primary key, action text);
                create table custom_operator_state(id integer primary key, payload blob);
                insert into snapshots values(1,'health','{}'),(2,'traffic_facts','old-history'),(3,'channel_health','{}');
                insert into console_settings values('preference','keep');
                insert into audit_log values(1,'review');
                insert into custom_operator_state values(1,X'0102');
                insert into client_traffic_hourly values(1,100);
            ''')
            db.executemany('insert into traffic_facts values(?,?,?)', [(i, 100, 'x' * 4096) for i in range(1, 101)])
            db.commit()
            db.close()
            result = module.reset(path)
            self.assertLess(result['bytes_after'], result['bytes_before'])
            self.assertIn('client_counter_daily', result['cleared_tables'])
            db = sqlite3.connect(path)
            self.assertEqual(db.execute('select count(*) from traffic_facts').fetchone()[0], 0)
            self.assertEqual(db.execute('select count(*) from client_traffic_hourly').fetchone()[0], 0)
            self.assertEqual(db.execute('select count(*) from network_boundary_daily').fetchone()[0], 0)
            self.assertEqual(db.execute('select count(*) from client_counter_daily').fetchone()[0], 0)
            self.assertEqual(db.execute('select type from snapshots order by id').fetchall(), [('health',), ('channel_health',)])
            self.assertEqual(db.execute('select value from console_settings').fetchone()[0], 'keep')
            self.assertEqual(db.execute('select action from audit_log').fetchone()[0], 'review')
            self.assertEqual(db.execute('select payload from custom_operator_state').fetchone()[0], b'\x01\x02')
            self.assertEqual(db.execute('pragma integrity_check').fetchone()[0], 'ok')
            self.assertIsNotNone(db.execute("select name from sqlite_master where name='traffic_bytes'").fetchone())
            db.close()

    def test_preserves_decisions_alert_identities_and_autoincrement_sequences(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'ghostroute.db'
            db = sqlite3.connect(path)
            db.executescript('''
                create table snapshots(id integer primary key autoincrement, type text);
                insert into snapshots values(1,'health'),(2,'traffic_summary'),(3,'leaks'),(9,'dns');
                create table normalized_alerts(snapshot_id integer, snapshot_type text, title text);
                insert into normalized_alerts(rowid,snapshot_id,snapshot_type,title) values
                    (7,1,'health','keep'),(8,2,'traffic_summary','discard'),
                    (12,3,'leaks','keep'),(15,4,'traffic','expired source');
                create table alarm_events(id text primary key, snapshot_id integer, source text);
                insert into alarm_events(rowid,id,snapshot_id,source) values
                    (21,'alarm:7',1,'health'),(22,'alarm:8',2,'traffic_summary'),
                    (24,'alarm:12',3,'leaks'),(30,'alarm:15',4,'traffic');
                create table decision_candidates(candidate_id text primary key, status text, applied integer);
                insert into decision_candidates values('a','approved',0),('b','rejected',0),
                    ('c','pending',1),('d','pending',0),('e',null,0);
                create table events(id integer primary key autoincrement, name text);
                insert into events values(25,'old');
                create table audit_log(id integer primary key autoincrement, action text);
                insert into audit_log values(1,'review'),(50,'removed');
                delete from audit_log where id=50;
            ''')
            db.close()
            result = module.reset(path)
            self.assertEqual(result['preserved_rows']['decision_candidates'], 4)
            db = sqlite3.connect(path)
            self.assertEqual(db.execute('select candidate_id from decision_candidates order by candidate_id').fetchall(),
                             [('a',), ('b',), ('c',), ('e',)])
            self.assertEqual(db.execute('select rowid,snapshot_type from normalized_alerts order by rowid').fetchall(),
                             [(7, 'health'), (12, 'leaks')])
            self.assertEqual(db.execute('select rowid,id from alarm_events order by rowid').fetchall(),
                             [(21, 'alarm:7'), (24, 'alarm:12')])
            self.assertEqual(db.execute('select count(*) from events').fetchone()[0], 0)
            self.assertEqual(db.execute("insert into snapshots(type) values('traffic_facts')").lastrowid, 10)
            self.assertEqual(db.execute("insert into events(name) values('new')").lastrowid, 26)
            self.assertEqual(db.execute("insert into audit_log(action) values('new')").lastrowid, 51)
            db.close()

    def test_legacy_partial_tables_keep_unidentified_operator_records(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'ghostroute.db'
            db = sqlite3.connect(path)
            db.executescript('''
                create table snapshots(id integer primary key, type text);
                insert into snapshots values(1,'health'),(2,'live');
                create table normalized_alerts(snapshot_id integer);
                insert into normalized_alerts(rowid,snapshot_id) values(6,1),(8,2),(11,null);
                create table alarm_events(id text primary key, source text) without rowid;
                insert into alarm_events values('old','live'),('keep','health');
                create table decision_candidates(id text primary key, status text);
                insert into decision_candidates values('old','pending'),('keep','reviewed');
            ''')
            db.close()
            module.reset(path)
            db = sqlite3.connect(path)
            self.assertEqual(db.execute('select rowid from normalized_alerts order by rowid').fetchall(), [(6,), (11,)])
            self.assertEqual(db.execute('select id from alarm_events').fetchall(), [('keep',)])
            self.assertEqual(db.execute('select id from decision_candidates').fetchall(), [('keep',)])
            db.close()

    def test_busy_database_is_not_replaced(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'ghostroute.db'
            db = sqlite3.connect(path)
            db.executescript('pragma journal_mode=WAL; create table traffic_facts(id integer primary key); insert into traffic_facts values(1);')
            db.execute('begin immediate')
            with self.assertRaises((RuntimeError, sqlite3.OperationalError)):
                module.reset(path)
            db.rollback()
            self.assertEqual(db.execute('select count(*) from traffic_facts').fetchone()[0], 1)
            self.assertFalse(path.with_name(path.name + '.traffic-reset.tmp').exists())
            db.close()


if __name__ == '__main__':
    unittest.main()
