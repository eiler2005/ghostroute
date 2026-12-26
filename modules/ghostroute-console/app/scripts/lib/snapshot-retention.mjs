import fs from "node:fs";
import path from "node:path";
import { TRAFFIC_SNAPSHOT_TYPES, trafficRetentionPolicy } from "./traffic-retention.mjs";

export const SNAPSHOT_ARCHIVE_HOURS = 6;
const DUPLICATE_TRAFFIC_FILE_HOURS = 2;

function latestSnapshots(db, now, type = "") {
  const types = type ? [{ type }] : db.prepare("select distinct type from snapshots").all();
  const cutoff = now && trafficRetentionPolicy().compact ? Date.parse(now) - 86400000 : null;
  const latest = db.prepare("select id,path,type,collected_at from snapshots where type=? order by collected_at desc,id desc limit 1");
  return types.flatMap(({ type }) => latest.all(type))
    .filter(row => cutoff === null || !TRAFFIC_SNAPSHOT_TYPES.includes(row.type) || Date.parse(row.collected_at) >= cutoff);
}

export function pruneSnapshotPayloads(db, now = new Date().toISOString()) {
  const latest = latestSnapshots(db, now);
  const cutoff = new Date(Date.parse(now) - SNAPSHOT_ARCHIVE_HOURS * 3600000).toISOString();
  const summaryCutoff = trafficRetentionPolicy().compact ? new Date(Date.parse(now) - 86400000).toISOString() : "";
  // Read only the stored byte length. Advance past each stripped batch,
  // including when old snapshots arrived out of chronological order.
  const keep = latest.map(row => row.id);
  const update = db.prepare(`update snapshots set payload_json='' where id in (
    select id from snapshots where id > ? and collected_at < ?
      and (type!='traffic_summary' or collected_at < ?)
      and id not in (${keep.map(() => "?").join(",") || "-1"})
      and octet_length(payload_json) > 0 order by id limit 10) returning id`).pluck();
  let total = 0, after = 0, changed;
  do {
    changed = update.all(after, cutoff, summaryCutoff, ...keep);
    total += changed.length;
    if (changed.length) after = Math.max(...changed);
  } while (changed.length === 10);
  return total;
}

export function pruneSnapshotFiles(db, snapshotDir, now = new Date().toISOString(), type = "") {
  if (!fs.existsSync(snapshotDir)) return 0;
  const latest = latestSnapshots(db, now, type);
  const keep = new Set(latest.map(row => path.basename(row.path)));
  const cutoff = Date.parse(now) - SNAPSHOT_ARCHIVE_HOURS * 3600000;
  const duplicateCutoff = Date.parse(now) - DUPLICATE_TRAFFIC_FILE_HOURS * 3600000;
  const duplicates = new Set();
  // Only roll a known copy early when a newer file for that source is
  // available. Keep the six-hour payload in SQLite for replay and diagnosis.
  if (trafficRetentionPolicy().compact) {
    for (const row of latest) {
      if (!["traffic_facts", "traffic_evidence"].includes(row.type)) continue;
      if (path.dirname(row.path) !== snapshotDir) continue;
      const current = fs.lstatSync(row.path, { throwIfNoEntry: false });
      if (!current?.isFile() || !current.size) continue;
      for (const prior of db.prepare("select path from snapshots where type=? and collected_at < ?").iterate(row.type, row.collected_at)) {
        if (path.basename(prior.path).startsWith(`${row.type}-`)) duplicates.add(prior.path);
      }
    }
  }
  let deleted = 0;
  for (const name of fs.readdirSync(snapshotDir)) {
    if (type && !name.startsWith(`${type}-`)) continue;
    if (!name.endsWith(".json") || keep.has(name)) continue;
    const file = path.join(snapshotDir, name);
    const stat = fs.lstatSync(file);
    if (stat.isFile() && (stat.mtimeMs < cutoff || (stat.mtimeMs < duplicateCutoff && duplicates.has(file)))) {
      fs.unlinkSync(file);
      deleted++;
    }
  }
  return deleted;
}

export function pruneSnapshotMetadata(db, cutoff) {
  const latest = latestSnapshots(db);
  if (!latest.length) return 0;
  return db.prepare(`delete from snapshots where collected_at < ?
    and id not in (${latest.map(() => "?").join(",")})`)
    .run(cutoff, ...latest.map(row => row.id)).changes;
}
