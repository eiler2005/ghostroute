import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { destinationEvidence } from "../src/lib/traffic-window.mjs";

const root = mkdtempSync(join(tmpdir(), "console-flow-dns-"));
process.env.GHOSTROUTE_CONSOLE_DATA_DIR = root;
process.env.GHOSTROUTE_CONSOLE_REPO_ROOT = root;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return next(/^\.{1,2}\/\w[\w-]*$/.test(specifier) && context.parentURL?.endsWith(".ts") ? specifier + ".ts" : specifier, context);
  },
});
const { getDb } = await import("../src/lib/server/store.ts");
const { getTrafficRowById } = await import("../src/lib/server/selectors.ts");
hooks.deregister();
const db = getDb();
test.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
test.beforeEach(() => db.exec("delete from flow_sessions; delete from traffic_dns_links; delete from dns_query_log;"));

const at = "2026-03-01T10:10:00.000Z";
const collected = "2026-03-01T10:15:00.000Z";
const client = "192.0.2.1";
const ip = "198.51.100.10";
const domain = "video.example.invalid";
function flow(overrides = {}) {
  db.prepare(`insert or replace into flow_sessions
    (id,snapshot_id,collected_at,event_ts_utc,display_ts_utc,time_precision,client,client_ip,destination,destination_ip,
     destination_port,protocol,dns_link_id,dns_status,dns_answer_ip,bytes)
    values ('fixture',1,@collected,@ts,@ts,'second','Fixture',@client,@ip,@ip,'443','tcp',@id,@status,@answer,1000)`)
    .run({ client, ip, collected, ts: at, id: "", status: "no_match", answer: "", ...overrides });
  return getTrafficRowById("fixture");
}
function link(overrides = {}) {
  db.prepare(`insert into traffic_dns_links
    (snapshot_id,collected_at,id,client_ip,destination_ip,destination_port,protocol,domain,link_type,confidence,
     dns_answer_ip,dns_event_ts_utc,dns_ts_source,flow_event_ts_utc)
    values (1,@collected,@id,@client,@ip,@port,'tcp',@domain,'exact_client_ip',@confidence,@answer,@ts,@source,@flowAt)`)
    .run({ collected, id: "link", client, ip, port: "443", domain, confidence: "high", answer: ip,
      ts: "2026-03-01T10:00:00.000Z", source: "source_seconds", flowAt: at, ...overrides });
}

test("flow detail admits one exact client answer through 600 seconds with precise time and identity", () => {
  link();
  assert.equal(flow({ id: "link" }).dns_qname, domain);
  assert.equal(flow().dns_qname, domain);
  assert.equal(flow({ ts: "2026-03-01T10:10:00.001Z" }).dns_qname, "");
  assert.equal(flow({ id: "different-link" }).dns_qname, "");
  assert.equal(flow({ status: "shared" }).dns_qname, "");
  assert.equal(flow({ answer: "198.51.100.11" }).dns_qname, "");
  assert.equal(flow({ client: "" }).dns_qname, "");
});

test("unrelated, stale, future and conflicting answers never label a flow", () => {
  db.prepare(`insert into dns_query_log(id,collected_at,event_ts,client,client_ip,domain,answer_ip,count)
    values ('noise',?,?,'Fixture',?,'unrelated.example.invalid','198.51.100.11',10)`).run(collected, at, client);
  assert.equal(flow().dns_qname, "");
  for (const change of [
    { client: "192.0.2.2" }, { answer: "198.51.100.11" }, { ip: "198.51.100.11" },
    { ts: "2026-03-01T09:59:59.999Z" }, { ts: "2026-03-01T10:10:00.001Z" },
    { confidence: "medium" }, { source: "snapshot_approx" }, { port: "8443" }, { flowAt: collected },
  ]) {
    db.exec("delete from traffic_dns_links");
    link(change);
    assert.equal(flow({ id: "link" }).dns_qname, "", JSON.stringify(change));
  }
  db.exec("delete from traffic_dns_links");
  link();
  assert.equal(flow().dns_qname, domain);
  link({ domain: "other.example.invalid", id: "other" });
  assert.equal(getTrafficRowById("fixture").dns_qname, "");
  assert.equal(flow({ id: "link" }).dns_qname, "");
});

test("a truncated answer history is never treated as proof that a name is unique", () => {
  db.transaction(() => {
    link({ domain: "other.example.invalid", collected: "2026-03-01T10:14:00.000Z" });
    for (let i = 0; i < 100; i++) link();
  })();
  assert.equal(flow().dns_qname, "");
});

test("flow detail respects a rejected connection-start lookup and labels an independent host separately", () => {
  link();
  flow();
  const raw = { evidence_level:"flow_sample", evidence_json:JSON.stringify({sample:{connection_start_utc:"2026-03-01T09:55:00.000Z"}}) };
  db.prepare("update flow_sessions set evidence_json=? where id='fixture'").run(JSON.stringify(raw));
  assert.equal(getTrafficRowById("fixture").dns_qname, "");
  db.prepare("update flow_sessions set evidence_json=?,destination=? where id='fixture'").run(
    JSON.stringify({...raw,connection_host:domain}), domain);
  const result = getTrafficRowById("fixture");
  assert.equal(result.dns_qname, "");
  assert.deepEqual(destinationEvidence(result), {label:domain, kind:"Connection host", exact:false});
});
