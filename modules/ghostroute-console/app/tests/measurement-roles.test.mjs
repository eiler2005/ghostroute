import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {ensureConsoleSchema,normalizeSnapshot,rebuildPreparedWindows} from '../scripts/lib/normalize.mjs';
import {trafficRankingMetrics,appByteQuality} from '../src/lib/traffic-ranking.mjs';
import {classifyAppFamily} from '../src/lib/app-family.mjs';
import {assertTrafficVolumeContract} from '../scripts/lib/traffic-volume-contract.mjs';
import {observedClientLabel} from '../src/lib/device-attribution.mjs';
import {channelClientsFromSegments,channelTrafficHistory} from '../src/lib/channel-traffic.mjs';

test('unregistered LAN sources with the same DHCP placeholder retain independent gigabyte totals',()=>{
 const db=new Database(':memory:');
 try {
  ensureConsoleSchema(db);
  const sources=['192.0.2.80','192.0.2.81'];
  const amounts=[3*1024**3,2*1024**3];
  const facts=sources.map((ip,i)=>({fact_id:`unregistered-${i}`,client_key:ip,client_ip:ip,client_label:'?',
   channel:'Home Wi-Fi/LAN',route:'VPS',traffic_class:'client',confidence:'observed',
   bytes:amounts[i],via_vps_bytes:amounts[i],direct_bytes:0,unknown_bytes:0,
   event_ts_utc:'2026-11-16T09:05:00.000Z',interval_start_utc:'2026-11-16T09:00:00.000Z',interval_end_utc:'2026-11-16T09:05:00.000Z',
   destination:'',destination_kind:'unattributed_counter',measurement_role:'volume',measurement_scope:'lan_route_counter',evidence_level:'fixture_counter'}));
  normalizeSnapshot(db,1,'traffic_facts','2026-11-16T09:06:00.000Z',{traffic_facts:facts});
  rebuildPreparedWindows(db,'2026-11-16T09:07:00.000Z');
  const rows=db.prepare('select client_key,client_label,sum(bytes) bytes from client_traffic_5min group by client_key order by client_key').all();
  assert.deepEqual(rows.map(r=>[r.client_key,r.bytes]),sources.map((ip,i)=>[ip,amounts[i]]));
  assert.deepEqual(rows.map(r=>r.client_label),sources);
  assertTrafficVolumeContract(db);
  // Old retained labels must also render correctly without rewriting history.
  db.prepare("update client_traffic_5min set client_label='?'").run();
  db.prepare("update client_traffic_daily set client_label='?'").run();
  const segment={granularity:'5min',start:'2026-11-16T00:00:00.000Z',end:'2026-11-17T00:00:00.000Z'};
  const clients=channelClientsFromSegments(db,[segment]);
  assert.deepEqual(clients.map(r=>[r.client,r.label,r.bytes]),sources.map((ip,i)=>[ip,ip,amounts[i]]));
  assert.deepEqual(channelTrafficHistory(db,'2026-11-15T21:00:00.000Z',segment.end).clients.map(r=>r.label),sources);
  assert.equal(observedClientLabel({client_label:'Verified fixture',client_key:sources[0]}),'Verified fixture');
  assert.equal(observedClientLabel({label:'?'}),'Unattributed client');
  assert.equal(observedClientLabel({label:'?',key:'fixture-source'}),'fixture-source');
 } finally {db.close()}
});

test('measured volume and application detail are independent partitions, not additive traffic',()=>{
 const db=new Database(':memory:');
 try {
  ensureConsoleSchema(db);
  const common={client_key:'fixture',client_label:'Fixture',channel:'Home Wi-Fi/LAN',route:'Direct',traffic_class:'client',confidence:'observed',event_ts_utc:'2026-11-16T09:05:00.000Z',allocation_basis:'observed_delta',evidence_level:'flow_sample',accounting_status:'ok',sources:['traffic-evidence']};
  const volume=20*1024**3, detail=8*1024**2;
  normalizeSnapshot(db,1,'traffic_facts','2026-11-16T09:06:00.000Z',{traffic_facts:[
   {...common,fact_id:'counter',bytes:volume,direct_bytes:volume,via_vps_bytes:0,unknown_bytes:0,destination:'',destination_kind:'unattributed_counter',measurement_role:'volume',measurement_scope:'fixture_counter',interval_start_utc:'2026-11-16T09:00:00.000Z',interval_end_utc:'2026-11-16T09:05:00.000Z'},
   {...common,fact_id:'detail',bytes:detail,direct_bytes:detail,via_vps_bytes:0,unknown_bytes:0,destination:'example.invalid'},
  ]});
  rebuildPreparedWindows(db,'2026-11-16T09:07:00.000Z');
  assert.equal(db.prepare('select sum(bytes) n from client_traffic_5min').get().n,volume);
  assert.equal(db.prepare('select sum(bytes) n from client_destination_traffic_5min').get().n,detail);
  assert.equal(db.prepare("select sum(bytes) n from client_traffic_by_lane where bucket_granularity='5min' and traffic_lane='all'").get().n,volume);
  const counter=(id,start,end,bytes)=>({...common,fact_id:id,event_ts_utc:end,bytes,direct_bytes:bytes,via_vps_bytes:0,unknown_bytes:0,destination:'',destination_kind:'unattributed_counter',measurement_role:'volume',measurement_scope:'fixture_counter',interval_start_utc:start,interval_end_utc:end});
  normalizeSnapshot(db,2,'traffic_facts','2026-11-16T09:11:00.000Z',{traffic_facts:[
   counter('extended','2026-11-16T09:00:00.000Z','2026-11-16T09:10:00.000Z',2*volume),
  ]});
  rebuildPreparedWindows(db,'2026-11-16T09:12:00.000Z');
  assert.equal(db.prepare('select sum(bytes) n from client_traffic_5min').get().n,2*volume,'live endpoint supersedes earlier partial volume');
  normalizeSnapshot(db,3,'traffic_facts','2026-11-16T16:16:00.000Z',{traffic_facts:[
   counter('retained','2026-11-16T09:00:00.000Z','2026-11-16T09:12:00.000Z',3*volume),
   counter('next','2026-11-16T09:12:00.000Z','2026-11-16T16:15:00.000Z',volume),
  ]});
  rebuildPreparedWindows(db,'2026-11-16T16:17:00.000Z');
  assert.equal(db.prepare('select sum(bytes) n from client_traffic_5min').get().n,4*volume,'retained interval replaces live partials and adjacent interval remains additive');
  assert.equal(db.prepare("select sum(bytes) n from client_traffic_by_lane where bucket_granularity='5min' and traffic_lane='all'").get().n,4*volume);
  assert.equal(db.prepare('select sum(bytes) n from client_destination_traffic_5min').get().n,detail);
  normalizeSnapshot(db,4,'traffic_facts','2026-11-16T16:20:00.000Z',{traffic_facts:[
   {...counter('second-interface','2026-11-16T09:00:00.000Z','2026-11-16T16:15:00.000Z',volume),client_ip:'192.0.2.30'},
  ]});
  rebuildPreparedWindows(db,'2026-11-16T16:21:00.000Z');
  assert.equal(db.prepare('select sum(bytes) n from client_traffic_5min').get().n,5*volume,'independent counter sources mapped to one device are not superseded');
  assertTrafficVolumeContract(db);
  db.prepare("update client_traffic_by_lane set bytes=bytes+1 where bucket_granularity='5min' and traffic_lane='all'").run();
  assert.throws(()=>assertTrafficVolumeContract(db),/volume differs/,'the production verifier rejects a broken consumer partition');
 } finally {db.close()}
});
test('event and snapshot samples of equal size share a destination without adding volume on replay', () => {
  const db = new Database(':memory:');
  try {
    ensureConsoleSchema(db);
    const end = '2026-03-16T08:05:00.000Z';
    const common = {
      client_key: 'fixture', client_ip: '192.0.2.10', channel: 'Home Wi-Fi/LAN',
      traffic_class: 'client', route: 'Direct', confidence: 'observed', event_ts_utc: end,
      via_vps_bytes: 0, unknown_bytes: 0,
    };
    const samples = ['conntrack_connection_delta', 'conntrack_event_delta'].map(source => ({
      ...common, fact_id: source, sample_id: source, destination: 'example.invalid',
      destination_kind: 'domain', measurement_role: 'detail', evidence_level: 'flow_sample',
      sources: ['traffic-evidence', source], allocation_basis: 'observed_delta',
      bytes: 700, direct_bytes: 700,
    }));
    const counter = {
      ...common, fact_id: 'volume', destination_kind: 'unattributed_counter',
      measurement_role: 'volume', measurement_scope: 'lan_route_counter',
      interval_start_utc: '2026-03-16T08:00:00.000Z', interval_end_utc: end,
      bytes: 3000, direct_bytes: 3000,
    };
    for (const id of [1, 2]) {
      const now = '2026-03-16T08:07:0' + id + '.000Z';
      normalizeSnapshot(db, id, 'traffic_facts', now, { traffic_facts: [counter, ...samples] });
      rebuildPreparedWindows(db, now);
      assert.equal(db.prepare('select sum(bytes) from client_traffic_5min').pluck().get(), 3000);
      assert.equal(db.prepare('select sum(bytes) from client_destination_traffic_5min').pluck().get(), 1400);
      assertTrafficVolumeContract(db);
    }
  } finally { db.close(); }
});

test('completed streams count independently across overlapping intervals and snapshot replays', () => {
  const db = new Database(':memory:');
  try {
    ensureConsoleSchema(db);
    const stream = (id, start, end, bytes) => ({
      fact_id: id, sample_id: id, client_key: 'fixture', channel: 'Channel D',
      traffic_class: 'client', route: 'Unknown', confidence: 'observed',
      event_ts_utc: end, interval_start_utc: start, interval_end_utc: end,
      destination_kind: 'unattributed_counter', measurement_role: 'volume',
      measurement_kind: 'completed_stream', measurement_scope: 'completed_stream',
      evidence_level: 'caddy_connect_stream', allocation_basis: 'completed_proxy_stream',
      bytes, unknown_bytes: bytes, via_vps_bytes: 0, direct_bytes: 0,
    });
    const start = '2026-03-16T08:00:00.000Z';
    const end = '2026-03-16T08:12:00.000Z';
    const streams = [
      stream('first', start, end, 1000),
      stream('parallel', start, end, 300),
      stream('nested', '2026-03-16T08:03:00.000Z', '2026-03-16T08:06:00.000Z', 700),
    ];
    // Retained records can predate the explicit measurement kind.
    const legacy = streams.map(({ measurement_kind, measurement_scope, ...row }) => row);
    for (const [id, collectedAt, facts] of [
      [1, '2026-03-16T08:13:00.000Z', legacy],
      [2, '2026-03-16T08:14:00.000Z', streams],
    ]) {
      normalizeSnapshot(db, id, 'traffic_facts', collectedAt, { traffic_facts: facts });
      rebuildPreparedWindows(db, '2026-03-16T08:15:00.000Z');
      assert.equal(db.prepare('select sum(bytes) from normalized_flows').pluck().get(), 2000);
      assert.deepEqual(db.prepare('select bytes from client_traffic_5min order by bucket_start_utc').pluck().all(), [700, 1300]);
      assert.equal(db.prepare('select sum(bytes) from client_traffic_daily').pluck().get(), 2000);
      assert.equal(db.prepare('select count(*) from client_destination_traffic_5min').pluck().get(), 0);
      assertTrafficVolumeContract(db);
    }
  } finally { db.close(); }
});

test('rank share uses sum and bar geometry uses maximum',()=>{
 const m=trafficRankingMetrics([{bytes:100},{bytes:60},{bytes:40}]);
 assert.deepEqual(m.map(r=>r.sharePct),[50,30,20]);
 assert.deepEqual(m.map(r=>r.relativePct),[100,60,40]);
});
test('residual cannot inherit an application or factual attribution from provider hints',()=>{
 const row={attribution_source:'aggregate_residual',provider:'Google',destination:'youtube.com',factual_bytes:10,residual_bytes:100};
 assert.equal(classifyAppFamily(row).app_source,'aggregate_residual');
 assert.equal(classifyAppFamily(row).app_family,'Other / uncategorized');
 assert.equal(appByteQuality(row),'residual');
});
