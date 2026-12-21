import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { FLOW_SEEN_JD, VISIBLE_FLOW_FILTERS, VISIBLE_FLOW_INDEX } from "../lib/accounting/flow-session-sql.mjs";

const day = ["2026-01-10T21:00:00.000Z", "2026-01-11T20:59:59.999Z"];
const where = VISIBLE_FLOW_FILTERS.map(item => `(${item})`).join(" and ");
const query = `select id from flow_sessions where snapshot_id = 1 and
  ${FLOW_SEEN_JD} between julianday(?) and julianday(?) and ${where}
  order by bytes desc, coalesce(nullif(last_seen, ''), collected_at) desc, id desc`;

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`create table flow_sessions (
    id text primary key, snapshot_id integer, bytes integer, connections integer,
    client text, destination text, destination_ip text, sni text, dns_qname text,
    collected_at text, last_seen text, display_ts_utc text, event_ts_utc text, evidence_json text);
    create index idx_flow_sessions_snapshot_bytes on flow_sessions(snapshot_id, bytes desc, last_seen desc, collected_at desc, id);`);
  const write = db.prepare(`insert into flow_sessions
    (id,snapshot_id,bytes,connections,client,destination,collected_at,last_seen,display_ts_utc,event_ts_utc,evidence_json)
    values(?,?,?,?,?,?,?,?,?,?,?)`);
  function add(id, { snapshot = 1, bytes = 5, connections = 0, client = "Test",
    destination = "fixture.invalid", last = "", display = "", event = "", json = "{}" } = {}) {
    write.run(id, snapshot, bytes, connections, client, destination, day[0], last, display, event, json);
  }
  return { db, add, ids: () => db.prepare(query).all(...day).map(row => row.id) };
}

test("daily flow range uses the same timestamp and order before and after the writer upgrades SQLite", t => {
  const { db, add, ids } = fixture(t);
  add("tie-a");
  add("tie-b");
  add("offset", { event: "2026-01-11T00:00:00+0300", bytes: 8 });
  add("end", { last: day[1] });
  add("prior", { display: "2026-01-10T23:59:59+03:00", last: day[0] });
  add("future", { event: "2026-01-11T21:00:00Z", display: day[0] });
  add("unprepared", { snapshot: 2 });
  add("relative", { event: "NoW" });
  const expected = ["offset", "end", "tie-b", "tie-a"];
  assert.deepEqual(ids(), expected);
  db.exec(VISIBLE_FLOW_INDEX);
  db.exec(VISIBLE_FLOW_INDEX);
  assert.deepEqual(ids(), expected);
  const plan = db.prepare("explain query plan " + query).all(...day);
  assert.ok(plan.some(row => row.detail.includes("idx_flow_sessions_visible_day")));
  db.exec("drop index idx_flow_sessions_visible_day");
  assert.deepEqual(ids(), expected);
});

test("indexed and unindexed flow lists agree on diagnostics, invalid JSON, connections and counters", t => {
  const { db, add, ids } = fixture(t);
  db.exec(VISIBLE_FLOW_INDEX);
  add("proxy", { bytes: 0, connections: 1, json: '{"evidence_level":"proxy_connection_event"}' });
  add("repeat", { bytes: 0, connections: 2 });
  add("no-event", { bytes: 0, connections: 1, json: "invalid" });
  add("measured", { bytes: 42, json: "invalid" });
  add("bucket", { json: '{"accounting_bucket":true}' });
  add("counter", { json: '{"device_counter":true}' });
  add("system", { destination: "localhost" });
  add("no-client", { client: "unknown" });
  assert.deepEqual(ids(), ["measured", "repeat", "proxy"]);
  db.exec("update flow_sessions set bytes=0 where id='measured'");
  assert.deepEqual(ids(), ["repeat", "proxy"]);
  assert.equal(db.prepare("select count(*) as n from flow_sessions").get().n, 8);
  db.exec("drop index idx_flow_sessions_visible_day");
  assert.deepEqual(ids(), ["repeat", "proxy"]);
});
