import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const app = path.resolve(import.meta.dirname, "..");

test("pages use server models, and data modules do not import the renderer", () => {
  const src = path.join(app, "src");
  const violations = [];
  for (const name of fs.readdirSync(src, { recursive: true })) {
    if (!/\.(?:[cm]?js|tsx?)$/.test(name) || name.startsWith("app/api/")) continue;
    const isPage = /^(app|components)\//.test(name);
    const isData = name.startsWith("lib/");
    const source = fs.readFileSync(path.join(src, name), "utf8");
    for (const [, ref] of source.matchAll(/(?:\bfrom\s*|\b(?:import|require)\s*\(?\s*)["']([^"']+)["']/g)) {
      const target = ref.startsWith(".") ? path.normalize(path.join(path.dirname(name), ref)) : ref.replace(/^@\//, "");
      if (isPage && /^(?:lib\/server\/(?:store|paths|alarm-state|selectors$)|better-sqlite3|(?:node:)?(?:fs|child_process|sqlite)\b|(?:\.\.\/)+scripts\/)/.test(target)) {
        violations.push([name, ref]);
      }
      if (isData && /^(?:app\/|components\/|react(?:-dom)?(?:$|\/)|next\/(?:link|navigation|image)$)/.test(target)) {
        violations.push([name, ref]);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test("Console traffic adapters only expose the Traffic Intelligence data layer", () => {
  const accounting = path.resolve(app, "../../traffic-intelligence/lib/accounting");
  for (const adapter of [
    "src/lib/flow-session-sql.mjs", "src/lib/app-evidence.mjs", "src/lib/site-evidence.mjs",
    "src/lib/dashboard-analytics.mjs", "src/lib/client-usage.mjs", "src/lib/network-boundary.mjs",
    "src/lib/server/traffic-types.mjs", "src/lib/traffic-window.mjs", "scripts/lib/client-traffic-lanes.mjs",
    "scripts/lib/traffic-volume-contract.mjs", "scripts/lib/router-rollups.mjs", "src/lib/live-events.mjs",
  ]) {
    const file = path.join(app, adapter);
    const target = path.relative(path.dirname(file), path.join(accounting, path.basename(file)));
    assert.equal(fs.readFileSync(file, "utf8").trim(), `export * from "${target}";`, adapter);
  }
});

test("seeding refuses a populated custom directory without removing its files", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "console-seed-guard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, "keep");
  fs.writeFileSync(marker, "untouched");
  const result = spawnSync(process.execPath, ["scripts/seed-gui-test-db.mjs"], {
    cwd: app, encoding: "utf8", env: { ...process.env, GHOSTROUTE_CONSOLE_DATA_DIR: dir },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /empty fixture directory/);
  assert.equal(fs.readFileSync(marker, "utf8"), "untouched");
});
