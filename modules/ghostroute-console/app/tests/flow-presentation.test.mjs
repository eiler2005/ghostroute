import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trafficPresentationBytes } from "../src/lib/traffic-window.mjs";

test("Flow Explorer paginates by presentation weight and reads evidence only for visible rows", async t => {
  const root = mkdtempSync(join(tmpdir(), "console-flow-page-"));
  process.env.GHOSTROUTE_CONSOLE_DATA_DIR = root;
  process.env.GHOSTROUTE_CONSOLE_REPO_ROOT = root;
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return next(/^\.\/\w[\w-]*$/.test(specifier) && context.parentURL?.endsWith(".ts") ? specifier + ".ts" : specifier, context);
    },
  });
  const { getDb } = await import("../src/lib/server/store.ts");
  const { listFlowSessions } = await import("../src/lib/server/selectors.ts");
  hooks.deregister();
  const db = getDb();
  t.after(() => db.close());
  const now = new Date().toISOString();
  const snapshot = db.prepare("insert into snapshots(type,collected_at,source,path,payload_json) values('traffic_facts',?,'test','test','{}')").run(now);
  // Hundreds of heavier noisy sessions precede the first ordinary session.
  // A fixed oversampling limit would lose the true top rows.
  db.prepare(`with recursive seq(n) as (values(1) union all select n+1 from seq where n < 520)
    insert into flow_sessions(id,snapshot_id,collected_at,last_seen,client,destination,sni,dns_qname,bytes,traffic_class)
    select 'f-' || n, ?, ?, ?, 'fixture',
      case when n=520 then 'localhost' when n <= 510 and n%3=0 then 'miro.com' else 'app.example.invalid' end,
      case when n <= 510 and n%3=1 then 'SUB.MIRO.COM.' else '' end,
      case when n <= 510 and n%3=2 then 'miro.com' else '' end,
      case when n <= 510 then 2500 else 100 end, 'client' from seq`).run(snapshot.lastInsertRowid, now, now);
  db.exec("update flow_sessions set bytes=101 where id in ('f-511','f-512')");
  const byBytes = db.prepare("select id, bytes, sni, dns_qname, destination from flow_sessions where destination != 'localhost' order by bytes desc, id desc").all();
  const expected = byBytes.slice().sort((a, b) => trafficPresentationBytes(b) - trafficPresentationBytes(a));
  const prepare = db.prepare.bind(db);
  let wideReads = 0;
  t.mock.method(db, "prepare", sql => {
    const statement = prepare(sql);
    if (/select\s+id, snapshot_id, collected_at, first_seen/i.test(sql)) {
      const all = statement.all.bind(statement);
      statement.all = (...args) => {
        const rows = all(...args);
        wideReads += rows.length;
        return rows;
      };
    }
    return statement;
  });
  const filters = { period: "today", trafficClass: "all" };
  const page = (page, maxRows) => listFlowSessions({ filters, fastList: true, presentationWeight: true, page, pageSize: 5, maxRows });
  const ids = rows => rows.map(row => row.id);
  for (const n of [1, 2, 104, 105]) {
    const result = page(n);
    assert.deepEqual(ids(result.rows), ids(expected.slice((n - 1) * 5, n * 5)));
    assert.equal(result.total, 519);
    assert.equal(result.totalPages, 104);
    assert.equal(result.hiddenCount, 1);
  }
  assert.equal(wideReads, 14, "only fetch full session records for visible pages");
  assert.deepEqual(ids(page(1, 510).rows), ids(byBytes.slice(0, 5)), "maxRows applies before weighting");
  assert.equal(page(1, 510).hiddenCount, 10);
  assert.deepEqual(ids(listFlowSessions({ filters, fastList: true, pageSize: 5 }).rows), ids(byBytes.slice(0, 5)));
});
