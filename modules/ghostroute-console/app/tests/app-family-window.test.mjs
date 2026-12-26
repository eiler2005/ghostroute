import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensureConsoleSchema } from "../scripts/lib/normalize.mjs";
import { toMskKey } from "../src/lib/time/window.mjs";

test("all-device Apps ranks every destination before paging or applying a display limit", async t => {
  const root = mkdtempSync(join(tmpdir(), "console-app-window-"));
  process.env.GHOSTROUTE_CONSOLE_DATA_DIR = root;
  process.env.GHOSTROUTE_CONSOLE_REPO_ROOT = root;
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const now = "2026-03-16T10:01:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return next(/^\.\/\w[\w-]*$/.test(specifier) && context.parentURL?.endsWith(".ts") ? specifier + ".ts" : specifier, context);
    },
  });
  const { getDb } = await import("../src/lib/server/store.ts");
  const { listAppFamilyRows, listSiteEvidenceRows } = await import("../src/lib/server/selectors.ts");
  hooks.deregister();
  const db = getDb();
  t.after(() => db.close());
  ensureConsoleSchema(db);
  const at = "2026-03-16T10:00:00.000Z";
  const insert = db.prepare(`insert into client_destination_by_lane
    (bucket_granularity,bucket_key,bucket_start_utc,client_key,route,confidence,traffic_class,destination_key,bytes,direct_bytes)
    values ('5min',?,?,?,'Direct','observed','client',?,?,?)`);
  const key = toMskKey(at, "5min");
  // Cross the old 120-site, 250-device and 5,000-row limits independently.
  const rows = db.transaction(() => Array.from({ length: 251 }, (_, i) => {
    const client = "fixture-" + String(i).padStart(3, "0");
    const sites = i === 0 ? 121 : i < 42 ? 120 : 1;
    const size = i === 250 ? 1 : 2;
    for (let n = 0; n < sites; n++) {
      insert.run(key, at, client, i === 250 ? "zoom.us" : n + ".googlevideo.com", size, size);
    }
    return { client_key: client, client_label: client, bytes: sites * size, direct_bytes: sites * size };
  }))();
  db.prepare("insert into traffic_window_snapshots values('clients','today','all',?,?,?,?,?)")
    .run(at, now, "fixture", now, JSON.stringify({ rows }));
  const filters = { period: "today" };
  const expected = rows.reduce((sum, row) => sum + row.bytes, 0);
  const first = listAppFamilyRows({ filters, pageSize: 1 });
  assert.equal(first.totalBytes, expected);
  assert.equal(first.namedBytes, expected);
  assert.equal(first.total, 2);
  assert.equal(first.rows[0].app_family, "YouTube");
  assert.equal(first.rows[0].bytes, expected - 1);
  assert.equal(first.rows[0].client_count, 250);
  assert.equal(first.rows[0].sample_domains.length, 6);
  const last = listAppFamilyRows({ filters, pageSize: 1, page: 2 });
  assert.equal(last.rows[0].app_family, "Zoom");
  assert.equal(last.rows[0].direct_bytes, 1);
  assert.equal(last.totalBytes, expected);
  const single = listAppFamilyRows({ filters: { ...filters, search: "fixture-000" } });
  assert.equal(single.namedBytes, 242);
  assert.equal(single.total, 1);
  const sites = listSiteEvidenceRows({ ...filters, search: "zoom.us" }, { limit: 1 });
  assert.deepEqual(sites.map(row => row.domain), ["zoom.us"]);
});
