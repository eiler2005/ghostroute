import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { prepareProfileActivity, profileUsage, withProfileActivity } from '../lib/accounting/profile-activity.mjs';

const g = (domain, family, connections, latest, route = 'r1') => ({
  domain, family, connections, latest, route,
  channel: 'Channel anyT', traffic_class: 'client', confidence: 'observed',
});
const T = (d) => `2026-01-${String(d).padStart(2, '0')}T00:00:00Z`;
const header = (r) => ({
  connections: r.connections, namedConnections: r.namedConnections,
  appConnections: r.appConnections, appCount: r.appCount, domainCount: r.domainCount,
});

test('IP-only traffic is unknown and contributes no named or app totals', () => {
  const r = profileUsage([g('', '', 5, T(1)), g('', '', 3, T(3), 'r2')]);
  assert.equal(r.connections, 8);
  assert.equal(r.namedConnections, 0);
  assert.equal(r.appConnections, 0);
  assert.equal(r.appCount, 0);
  assert.equal(r.domainCount, 0);
  assert.deepEqual(r.rows, []);
});

test('same app name across routes merges with summed connections and max latest', () => {
  const groups = [
    g('a.example.invalid', 'Example App', 4, T(2), 'r1'),
    g('b.example.invalid', 'Example App', 6, T(5), 'r2'),
    g('a.example.invalid', 'Example App', 1, T(4), 'r3'),
  ];
  const r = profileUsage(groups, { view: 'apps' });
  assert.equal(r.appCount, 1);
  assert.equal(r.domainCount, 2);
  assert.equal(r.connections, 11);
  assert.equal(r.namedConnections, 11);
  assert.equal(r.appConnections, 11);
  assert.equal(r.rows.length, 1);
  assert.deepEqual(r.rows[0], { label: 'Example App', connections: 11, latest: T(5) });
});

test('same domain across routes merges in domains view', () => {
  const r = profileUsage([
    g('a.example.invalid', 'Example App', 2, T(1), 'r1'),
    g('a.example.invalid', 'Example App', 3, T(6), 'r2'),
  ], { view: 'domains' });
  assert.equal(r.domainCount, 1);
  assert.deepEqual(r.rows, [{ label: 'a.example.invalid', connections: 5, latest: T(6) }]);
});

test('multiple domain names per app count once as app, separately as domains', () => {
  const groups = [
    g('a.example.invalid', 'Example App', 2, T(1)),
    g('b.example.invalid', 'Example App', 3, T(2)),
    g('c.example.invalid', 'Other App', 4, T(3)),
  ];
  const apps = profileUsage(groups, { view: 'apps' });
  assert.equal(apps.appCount, 2);
  assert.equal(apps.domainCount, 3);
  assert.equal(apps.rows.length, 2);
  assert.deepEqual(apps.rows[0], { label: 'Example App', connections: 5, latest: T(2) });
  const domains = profileUsage(groups, { view: 'domains' });
  assert.equal(domains.rows.length, 3);
  assert.deepEqual(header(domains), header(apps));
});

test('falls back to domains view when there are no apps but named domains exist', () => {
  const r = profileUsage([
    g('a.example.invalid', '', 2, T(1)),
    g('b.example.invalid', '', 3, T(2)),
    g('', '', 4, T(3)),
  ]);
  assert.equal(r.showDomains, true);
  assert.equal(r.appCount, 0);
  assert.equal(r.domainCount, 2);
  assert.equal(r.connections, 9);
  assert.equal(r.namedConnections, 5);
  assert.ok(r.rows.some((row) => row.label === 'b.example.invalid'));
  const explicit = profileUsage([g('a.example.invalid', '', 2, T(1))], { view: 'apps' });
  assert.equal(explicit.showDomains, false);
});

test('pages rows by 8 without changing header totals', () => {
  const groups = Array.from({ length: 20 }, (_, i) =>
    g(`host${String(i + 1).padStart(2, '0')}.example.invalid`, '', 21 - i, T(1)));
  const p1 = profileUsage(groups, { view: 'domains' });
  assert.equal(p1.page, 1);
  assert.equal(p1.pages, 3);
  assert.equal(p1.total, 20);
  assert.equal(p1.rows.length, 8);
  assert.equal(p1.rows[0].label, 'host01.example.invalid');
  const p2 = profileUsage(groups, { view: 'domains', page: 2 });
  assert.equal(p2.rows.length, 8);
  assert.equal(p2.rows[0].label, 'host09.example.invalid');
  const p3 = profileUsage(groups, { view: 'domains', page: 3 });
  assert.equal(p3.rows.length, 4);
  assert.equal(p3.rows[3].label, 'host20.example.invalid');
  assert.deepEqual(header(p3), header(p1));
  assert.equal(p1.connections, 230);
});

test('recent sorts by latest timestamp desc, default sorts by connections desc', () => {
  const groups = [
    g('busy.example.invalid', '', 10, T(1)),
    g('fresh.example.invalid', '', 1, T(9)),
  ];
  const byCount = profileUsage(groups, { view: 'domains' });
  assert.equal(byCount.rows[0].label, 'busy.example.invalid');
  const byRecent = profileUsage(groups, { view: 'domains', recent: true });
  assert.equal(byRecent.rows[0].label, 'fresh.example.invalid');
  assert.equal(byRecent.rows[0].latest, T(9));
  assert.deepEqual(header(byRecent), header(byCount));
});

test('query filters case-insensitively by substring without changing totals', () => {
  const groups = [
    g('alpha.example.invalid', 'Example App', 2, T(1)),
    g('beta.example.invalid', 'Other App', 3, T(2)),
  ];
  const base = profileUsage(groups, { view: 'domains' });
  const hit = profileUsage(groups, { view: 'domains', query: 'ALPHA' });
  assert.equal(hit.total, 1);
  assert.deepEqual(hit.rows, [{ label: 'alpha.example.invalid', connections: 2, latest: T(1) }]);
  assert.deepEqual(header(hit), header(base));
  const appHit = profileUsage(groups, { view: 'apps', query: 'example a' });
  assert.equal(appHit.rows.length, 1);
  assert.equal(appHit.rows[0].label, 'Example App');
  assert.deepEqual(header(appHit), header(base));
});

test('family selects only its domains and keeps header totals stable', () => {
  const groups = [
    g('a1.example.invalid', 'Example App', 2, T(1)),
    g('a2.example.invalid', 'Example App', 3, T(2)),
    g('b1.example.invalid', 'Other App', 4, T(3)),
    g('', '', 5, T(4)),
  ];
  const base = profileUsage(groups);
  const scoped = profileUsage(groups, { family: 'Example App' });
  assert.deepEqual(scoped.rows.map((row) => row.label).sort(),
    ['a1.example.invalid', 'a2.example.invalid']);
  assert.equal(scoped.total, 2);
  assert.deepEqual(header(scoped), header(base));
  assert.equal(base.connections, 14);
  assert.equal(base.namedConnections, 9);
  assert.equal(base.appConnections, 9);
});

test('results and rows never expose byte fields', () => {
  const r = profileUsage([g('a.example.invalid', 'Example App', 2, T(1))], { view: 'apps' });
  assert.equal(/bytes/i.test(JSON.stringify(r)), false);
  assert.deepEqual(Object.keys(r.rows[0]).sort(), ['connections', 'label', 'latest']);
});

test('only observed profile events contribute, including across replay and expiry', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`create table traffic_facts (
    fact_id text primary key, channel text, client_key text, destination text, route text,
    event_ts_utc text, byte_confidence text, identity_confidence text, bytes integer,
    allocation_basis text, accounting_status text, evidence_level text, destination_kind text,
    connections integer, confidence text, traffic_class text)`);
  const insert = db.prepare(`insert or replace into traffic_facts values
    (?,?,?,?,?,?,'not_measured',?,?,'connection_event_only','ok','proxy_connection_event',
    'connection_event',1,'observed','client')`);
  const channels = ['A/Home Reality', 'Channel B', 'Channel C', 'Channel anyT', 'Channel Snell', 'Channel Amn'];
  for (const [i, channel] of channels.entries()) {
    for (let replay = 0; replay < 2; replay++) {
      insert.run('meeting' + i, channel, 'key' + i, 'meet.google.com', 'VPS', T(1), 'observed', 0);
    }
  }
  const add = (id, host, key = 'key0', proof = 'observed', channel = channels[0], bytes = 0) =>
    insert.run(id, channel, key, host, 'Direct', T(1), proof, bytes);
  add('ip', '192.0.2.1');
  add('unknown', 'plain.example.invalid');
  add('relay', 'proxy.example.invalid', 'key0', 'channel_only');
  add('unowned', 'proxy.example.invalid', 'unattributed:Channel B');
  add('address', 'proxy.example.invalid', 'remote:192.0.2.2');
  add('probe', 'meet.google.com', 'lab-probe');
  for (const channel of ['Channel D', 'Channel M']) {
    add('decoy-' + channel, 'meet.google.com', 'key0', 'observed', channel);
  }
  add('lan', 'example.invalid', 'key0', 'observed', 'Home Wi-Fi/LAN');
  add('volume', 'example.invalid', 'key0', 'observed', channels[0], 1024);
  add('invalid', 'example.invalid/path');
  insert.run('future', channels[0], 'key0', 'later.example.invalid', 'VPS', T(2), 'observed', 0);
  const data = prepareProfileActivity(db, T(1), T(2));
  assert.equal(data.length, channels.length);
  for (const [i, channel] of channels.entries()) {
    const client = data.find(row => row.client_key === 'key' + i);
    assert.deepEqual(client.channels, [channel]);
    const usage = profileUsage(client.groups);
    assert.equal(usage.connections, i ? 1 : 3);
    assert.equal(usage.namedConnections, i ? 1 : 2);
    assert.equal(usage.appConnections, 1);
    assert.equal(usage.rows[0].label, 'Google Meet');
    assert.equal(profileUsage(client.groups, { filters: { channel } }).appConnections, 1);
    assert.equal(profileUsage(client.groups, { filters: {
      channel: channels[(i + 1) % channels.length],
    } }).connections, 0);
    assert.equal(profileUsage(client.groups, {filters:{route:'Direct'}}).connections, i ? 0 : 2);
    for (const filters of [{channel:'Channel D'}, {confidence:'estimated'}, {trafficClass:'other'}]) {
      assert.equal(profileUsage(client.groups, {filters}).connections, 0);
    }
  }
  assert.equal(JSON.stringify(data).includes('192.0.2.'), false);
  // The same key can own several lanes. The upper bound is exclusive and
  // replaying an event moves neither its day nor its owning profile.
  insert.run('next-channel', channels[1], 'key0', 'www.youtube.com', 'Direct', T(2), 'observed', 0);
  const next = prepareProfileActivity(db, T(2), T(3));
  assert.equal(next.length, 1);
  assert.equal(next[0].client_key, 'key0');
  assert.equal(profileUsage(next[0].groups, { filters: { channel: channels[0] } }).appCount, 0);
  const combined = prepareProfileActivity(db, T(1), T(3)).find(row => row.client_key === 'key0');
  for (const [channel, label] of [[channels[0], 'Google Meet'], [channels[1], 'YouTube']]) {
    const lane = profileUsage(combined.groups, { filters: { channel } });
    assert.deepEqual(lane.rows.map(row => [row.label, row.connections]), [[label, 1]]);
  }
  assert.equal(profileUsage(combined.groups, { recent: true }).rows[0].label, 'YouTube');
  db.exec('delete from traffic_facts');
  assert.deepEqual(prepareProfileActivity(db, T(1), T(2)), []);
});
test('only an exact profile key decorates a counter and missing counters stay unmeasured', () => {
  const row = { client_key: 'one', label: 'two', aliases: ['two'], total_bytes: 4096 };
  const profiles = ['one', 'two', 'ONE'].map(client_key => ({
    client_key, groups: [g('shared.example.invalid', '', 3, T(1))],
  }));
  const inventory = withProfileActivity([row], profiles);
  assert.equal(inventory.length, 3);
  assert.equal(inventory[0].profile_connections, 3);
  assert.equal(inventory[0].total_bytes, 4096);
  assert.equal(inventory[1].total_bytes, null);
  assert.equal(inventory[2].total_bytes, null);
  assert.equal(inventory[2].channel, 'Channel anyT');
  assert.equal(row.profile_connections, undefined);
  assert.deepEqual(withProfileActivity([row], profiles, 'service'), [row]);
});
