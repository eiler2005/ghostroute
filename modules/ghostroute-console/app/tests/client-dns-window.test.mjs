import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("client DNS uses prepared evidence first and reads only DNS window metadata on fallback", async t => {
  const root = mkdtempSync(join(tmpdir(), "console-client-dns-"));
  process.env.GHOSTROUTE_CONSOLE_DATA_DIR = root;
  process.env.GHOSTROUTE_CONSOLE_REPO_ROOT = root;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return next(/^\.\/\w[\w-]*$/.test(specifier) && context.parentURL?.endsWith(".ts") ? specifier + ".ts" : specifier, context);
    },
  });
  const { getDb } = await import("../src/lib/server/store.ts");
  const { listClientDnsEvidence } = await import("../src/lib/server/selectors.ts");
  hooks.deregister();
  const db = getDb();
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const now = new Date().toISOString();
  const snapshot = db.prepare("insert into snapshots(type,collected_at,source,path,payload_json) values(?,?,'test','test',?)");
  const week = snapshot.run("dns", now, JSON.stringify({ source: { period: "week" }, period: "month" })).lastInsertRowid;
  const month = snapshot.run("live", now, JSON.stringify({ period: "month" })).lastInsertRowid;
  snapshot.run("traffic_facts", now, JSON.stringify({ data: "unused".repeat(10000) }));
  db.prepare("insert into dns_log_5min(bucket_start_utc,bucket_msk_key,client_key,domain,query_count) values(?,?,'prepared','ready.example.invalid',9)").run(now, now);
  const write = db.prepare("insert into dns_query_log(id,snapshot_id,collected_at,client,domain,count) values(?,?,?,?,?,3)");
  write.run("first", week, now, "fallback", "week.example.invalid");
  write.run("second", month, now, "fallback", "month.example.invalid");
  write.run("third", month, now, "prepared", "raw.example.invalid");
  write.run("fourth", null, now, "raw", "period.example.invalid");
  const queries = [];
  let aliasScans = 0;
  const prepare = db.prepare.bind(db);
  t.mock.method(db, "prepare", sql => {
    queries.push(sql);
    const statement = prepare(sql);
    if (/from dns_query_log/i.test(sql)) {
      const iterate = statement.iterate.bind(statement);
      statement.iterate = (...args) => { aliasScans++; return iterate(...args); };
    }
    return statement;
  });
  const domains = (client, period) => listClientDnsEvidence(client, period).map(row => row.domain);
  for (const window of ["week", "month"]) {
    assert.deepEqual(domains("prepared", window), ["ready.example.invalid"]);
  }
  assert.ok(!queries.some(sql => /from (dns_query_log|snapshots)\b/i.test(sql)), "prepared evidence should skip the raw log and snapshots");
  assert.deepEqual(domains("fallback", "week"), ["week.example.invalid"]);
  assert.deepEqual(domains("fallback", "month"), ["month.example.invalid"]);
  assert.deepEqual(domains("raw", "month"), ["period.example.invalid"]);
  assert.deepEqual(domains("absent", "month"), []);
  const many = db.transaction(() => {
    for (let i = 0; i < 500; i++) write.run("query-" + i, null, now, "elsewhere", "other" + i + ".invalid");
  });
  many();
  queries.length = 0;
  assert.deepEqual(domains("query-80", "today"), [], "an observation ID cannot identify a device");
  assert.ok(queries.filter(sql => /from device_inventory/i.test(sql)).length < 100,
    "inventory work must scale with sources rather than DNS log volume");
  const alias = db.prepare(`insert into dns_query_log(id,collected_at,client,client_ip,domain,count,evidence_json)
    values(?,?,'shared-source','192.0.2.14',?,1,?)`);
  aliasScans = 0;
  assert.deepEqual(listClientDnsEvidence("first-profile", "today", { limit: 2000 }), []);
  assert.deepEqual(listClientDnsEvidence("first-profile", "today", { limit: 300 }), []);
  assert.equal(aliasScans, 1, "an empty wide alias search also covers the smaller panel");
  alias.run("alice-event", now, "first.example.invalid", JSON.stringify({ profile: "first-profile" }));
  assert.equal(listClientDnsEvidence("first-profile", "today", { limit: 300 })[0]?.domain, "first.example.invalid");
  alias.run("bob-event", now, "second.example.invalid", JSON.stringify({ profile: "second-profile" }));
  assert.deepEqual(domains("first-profile", "today"), ["first.example.invalid"]);
  assert.deepEqual(domains("second-profile", "today"), ["second.example.invalid"]);
  assert.ok(!queries.some(sql => /select (s\.\*|[^()]*payload_json) from snapshots/i.test(sql)), "avoid loading full snapshot payloads");
});
