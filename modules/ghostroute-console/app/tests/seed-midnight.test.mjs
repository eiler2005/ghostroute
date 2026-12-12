import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

test("the GUI fixture has daily and historical samples in the first seconds of a Moscow day", t => {
  const dir = mkdtempSync(join(tmpdir(), "console-midnight-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const start = "2026-03-01T21:00:00.000Z";
  const now = "2026-03-01T21:00:15.000Z";
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { mock } from "node:test";
    mock.timers.enable({ apis: ["Date"], now: Date.parse("${now}") });
    await import(process.argv[1]);
  `, new URL("../scripts/seed-gui-test-db.mjs", import.meta.url).href], {
    cwd: join(import.meta.dirname, ".."),
    env: { ...process.env, GHOSTROUTE_CONSOLE_DATA_DIR: dir, GHOSTROUTE_CONSOLE_REPO_ROOT: dir },
  });
  const db = new Database(join(dir, "ghostroute.db"), { readonly: true });
  t.after(() => db.close());
  const count = db.prepare("select count(*) from flow_sessions where collected_at between ? and ?").pluck();
  assert.ok(count.get(start, now) >= 144);
  assert.ok(count.get("", "2026-03-01T20:59:59.999Z") > 0);
  assert.equal(db.prepare("select count(*) from flow_sessions where collected_at > ?").pluck().get(now), 0);
  const payload = JSON.parse(db.prepare("select payload_json from traffic_window_snapshots where kind='dashboard' and window='today' and traffic_class='all'").pluck().get());
  assert.ok(payload.dashboardAnalytics.topAppFamilies.length > 1);
  assert.equal(payload.dashboardAnalytics.topDestinations.length, 5);
  assert.ok(payload.devices.length > 1);
});
