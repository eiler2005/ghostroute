import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { ensureConsoleSchema, normalizeSnapshot } from "../scripts/lib/normalize.mjs";
import { publishSnapshot } from "../scripts/lib/publish-snapshot.mjs";

for (const auto of [true, false]) {
  test(`new snapshot IDs skip historical deletes only with AUTOINCREMENT=${auto}`, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "console-snapshot-id-"));
    const deletes = [];
    const db = new Database(":memory:", {
      verbose(sql) {
        const reset = sql.match(/^delete from (\w+) where snapshot_id = /i);
        if (reset) deletes.push(reset[1]);
      },
    });
    t.after(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    if (!auto) db.exec(`create table snapshots (
      id integer primary key, type text, collected_at text, source text, path text, payload_json text
    )`);
    ensureConsoleSchema(db);
    const entry = i => ({
      type: "traffic_summary", collectedAt: new Date(Date.UTC(2026, 4, 10, i)).toISOString(),
      command: "fixture", file: path.join(dir, `summary-${i}.json`),
      payload: { devices: [{ id: "fixture", label: "Fixture", total_bytes: i }] },
    });
    const first = publishSnapshot(db, entry(1));
    assert.equal(fs.readFileSync(entry(1).file, "utf8"), JSON.stringify(entry(1).payload));
    const historical = entry(2);
    deletes.length = 0;
    normalizeSnapshot(db, first, historical.type, historical.collectedAt, historical.payload);
    const resetTables = deletes.splice(0);
    assert.equal(new Set(resetTables).size, 14);
    const bytes = db.prepare("select total_bytes from normalized_devices where snapshot_id=?").pluck();
    assert.deepEqual(bytes.all(first), [2]);
    // Retention can delete the latest metadata before its normalized rows.
    db.prepare("delete from snapshots where id=?").run(first);
    const next = publishSnapshot(db, entry(3));
    assert.deepEqual(deletes, auto ? [] : resetTables);
    assert.deepEqual(bytes.all(next), [3]);
    if (auto) {
      assert.ok(next > first);
      assert.deepEqual(bytes.all(first), [2]);
    } else {
      assert.equal(next, first);
    }
    db.exec("create trigger ignore_snapshot before insert on snapshots begin select raise(ignore); end");
    assert.throws(() => publishSnapshot(db, entry(4)), /snapshot ID/);
    assert.deepEqual(bytes.all(next), [3]);
    assert.equal(fs.existsSync(entry(4).file), false);
  });
}

test("a failed snapshot restores previous facts and normalized rows atomically", () => {
  const db = new Database(":memory:");
  try {
    ensureConsoleSchema(db);
    const fact = {fact_id:"stable", client_key:"fixture", client_label:"Fixture", channel:"Home Wi-Fi/LAN", destination:"example.invalid", bytes:10, unknown_bytes:10};
    normalizeSnapshot(db,1,"traffic_facts","2026-11-19T10:00:00Z",{traffic_facts:[fact]});
    db.exec("create trigger reject_fixture before insert on normalized_flows when new.destination='reject.invalid' begin select raise(abort,'fixture failure'); end");
    assert.throws(() => normalizeSnapshot(db,1,"traffic_facts","2026-11-19T10:01:00Z",{traffic_facts:[{...fact,bytes:20,unknown_bytes:20},{...fact,fact_id:"bad",destination:"reject.invalid"}]}), /fixture failure/);
    assert.equal(db.prepare("select bytes from traffic_facts where fact_id='stable'").get().bytes,10);
    assert.equal(db.prepare("select bytes from normalized_flows where snapshot_id=1").get().bytes,10);
    assert.equal(db.prepare("select count(*) n from traffic_facts where fact_id='bad'").get().n,0);
    const plan=db.prepare("explain query plan delete from normalized_flows where snapshot_type='traffic_facts' and json_valid(raw_json) and json_extract(raw_json,'$.fact_id')=?").all("stable");
    assert.ok(plan.some(row=>/SEARCH .*idx_normalized_flows_fact_id/.test(row.detail)),JSON.stringify(plan));
  } finally {db.close();}
});

for (const [type, table, payloadFor] of [
  ["traffic_facts", "normalized_flows", i => ({ traffic_facts: [{ fact_id: "stable", destination: "example.invalid", bytes: i, unknown_bytes: i }] })],
  ["traffic_summary", "normalized_devices", i => ({ devices: [{ id: "fixture", label: "Fixture", total_bytes: i }] })],
  ["live", "events", i => ({ events: [{ event_id: String(i), destination: "example.invalid" }] })],
]) {
  test(`${type} publishes only normalized snapshot IDs and can retry a failed write`, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "console-snapshot-"));
    const db = new Database(":memory:");
    t.after(() => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    ensureConsoleSchema(db);
    const entry = i => ({
      type, collectedAt: new Date(Date.UTC(2026, 4, 10, i)).toISOString(), command: "fixture",
      file: path.join(dir, `${type}-${i}.json`), payload: payloadFor(i),
    });
    const latest = db.prepare(`select id from snapshots where type=? order by collected_at desc limit 1`).pluck();
    const hasRows = db.prepare(`select count(*) from ${table} where snapshot_id=?`).pluck();
    const first = publishSnapshot(db, entry(1));
    db.exec(`create trigger reject_new before insert on ${table} begin select raise(abort,'fixture failure'); end`);
    assert.throws(() => publishSnapshot(db, entry(2)), /fixture failure/);
    assert.equal(latest.get(type), first);
    assert.equal(hasRows.get(first), 1);
    assert.deepEqual(fs.readdirSync(dir), [path.basename(entry(1).file)]);
    db.exec("drop trigger reject_new");
    assert.throws(() => publishSnapshot(db, { ...entry(2), file: path.join(dir, "absent", "failed.json") }), /ENOENT/);
    assert.equal(latest.get(type), first);
    const second = publishSnapshot(db, entry(2));
    assert.ok(second > first);
    assert.equal(latest.get(type), second);
    assert.equal(hasRows.get(second), 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(entry(2).file, "utf8")), payloadFor(2));

    // Force rename to fail after commit. SQLite still serves the complete record.
    const blocked = path.join(dir, "directory");
    fs.mkdirSync(blocked);
    assert.throws(() => publishSnapshot(db, { ...entry(3), file: blocked }), /committed to SQLite/);
    assert.ok(latest.get(type) > second);
    assert.equal(hasRows.get(latest.get(type)), 1);
    assert.equal(fs.readdirSync(dir).filter(name => name.endsWith(".json")).length, 2);
    assert.ok(!fs.readdirSync(dir).some(name => name.endsWith(".tmp")));
  });
}

