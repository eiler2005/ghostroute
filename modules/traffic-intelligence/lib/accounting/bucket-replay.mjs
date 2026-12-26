import { createHash } from "node:crypto";
import { bucketStartUtc } from "./time/window.mjs";

// Called after eligibility, identity, app evidence and counter ownership have
// been resolved. Keep the order within a bucket (e.g. the first client label).
// Every projected field participates unless it only identifies a publication.
export function planBucketReplay(facts, previous = {}) {
  const groups = new Map();
  for (const fact of facts) {
    const { rowid, snapshot_id, raw, ...contribution } = fact;
    const start = bucketStartUtc(fact.collected_at, "5min");
    if (!groups.has(start)) groups.set(start, createHash("sha256"));
    groups.get(start).update(JSON.stringify(contribution)).update("\n");
  }
  const inputs = {};
  const reused = new Set();
  for (const [start, hash] of groups) {
    inputs[start] = hash.digest("base64");
    if (previous?.[start] === inputs[start]) reused.add(start);
  }
  return { inputs, reused };
}

// A retained fingerprint alone does not prove that the bucket survived a
// purge, manual repair or rollback. Compare the actual two stored projections.
export function bucketOutputs(db, from, until, verified = {}) {
  const groups = new Map();
  // During a rebuild, verified buckets were read in this same transaction
  // and excluded from both five-minute writers. Hash only rewritten rows.
  const preserved = JSON.stringify(Object.keys(verified));
  for (const table of ["client_traffic_5min", "client_destination_traffic_5min"]) {
    const rows = db.prepare(`select * from ${table}
      where bucket_start_utc >= ? and bucket_start_utc < ?
        and bucket_start_utc not in (select value from json_each(?))
      order by bucket_start_utc, rowid`).raw().iterate(from, until, preserved);
    for (const row of rows) {
      const start = row[0];
      if (!groups.has(start)) groups.set(start, createHash("sha256"));
      groups.get(start).update(table).update(JSON.stringify(row)).update("\n");
    }
  }
  const outputs = { ...verified };
  for (const [key, hash] of groups) outputs[key] = hash.digest("base64");
  return outputs;
}
