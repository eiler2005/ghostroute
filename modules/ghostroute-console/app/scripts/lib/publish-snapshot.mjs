import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { normalizeSnapshot } from "./normalize.mjs";

export function publishSnapshot(db, { type, collectedAt, command, file, payload }) {
  // Disk fallback only sees .json. The SQLite write must succeed before a
  // replacement can become visible, even for retries of the same timestamp.
  const staged = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(staged, JSON.stringify(payload, null, 2), { flag: "wx", mode: 0o600 });
    const snapshotId = db.transaction(() => {
      const result = db.prepare("insert into snapshots(type, collected_at, source, path, payload_json) values (?, ?, ?, ?, ?)")
        .run(type, collectedAt, payload.source?.command || command, file, JSON.stringify(payload));
      const id = Number(result.lastInsertRowid);
      normalizeSnapshot(db, id, type, collectedAt, payload);
      return id;
    })();
    try {
      fs.renameSync(staged, file);
    } catch (error) {
      throw new Error(`${type} committed to SQLite but disk snapshot publication failed: ${error.code}`, { cause: error });
    }
    return snapshotId;
  } finally {
    fs.rmSync(staged, { force: true });
  }
}
