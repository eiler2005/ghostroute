#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkTrafficQuality } from "../lib/traffic-quality.mjs";
import { lateReleasePolls, trafficDetails } from "../lib/traffic-details.mjs";
import { assessRelease } from "../lib/release-quality/criteria.mjs";
import { releaseVersions } from "../lib/release-quality/versions.mjs";
import { readMediaCatalog, readNetworkCatalog } from "../lib/network-catalog.mjs";
import { udpServices } from "../lib/udp-services.mjs";

const PAIR_LIMIT = 384 * 1024 * 1024;
const OUTPUT_LIMIT = 1024 * 1024;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SNAPSHOT = /^traffic_(facts|evidence)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.json$/;
const RESULT_STATUSES = new Set(["pass", "below_minimum", "insufficient"]);
const decoder = new TextDecoder("utf-8", { fatal: true });

function utc(value) {
  if (typeof value !== "string" || !UTC.test(value)) return false;
  const date = Date.parse(value);
  return Number.isFinite(date) && new Date(date).toISOString() === value;
}

function directory(path) {
  const real = realpathSync(path);
  if (!statSync(real).isDirectory()) throw new Error();
  return real;
}

function newestPair(folder) {
  let stamp = "", pair = {};
  for (const name of readdirSync(folder)) {
    const match = SNAPSHOT.exec(name);
    if (!match || match[2] < stamp) continue;
    if (match[2] > stamp) {
      stamp = match[2];
      pair = {};
    }
    pair[match[1]] = join(folder, name);
  }
  if (!stamp) return { pair };
  const generatedAt = stamp.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, "T$1:$2:$3.$4Z");
  if (!utc(generatedAt)) throw new Error();
  return { generatedAt, pair };
}

function regular(fd) {
  const stat = fstatSync(fd, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error();
  return stat;
}

function unchanged(a, b) {
  return b?.isFile() && b.nlink === 1n && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function readJson(fd, stat) {
  const buffer = Buffer.allocUnsafe(Number(stat.size));
  for (let offset = 0; offset < buffer.length;) {
    const length = readSync(fd, buffer, offset, buffer.length - offset, offset);
    if (!length) throw new Error();
    offset += length;
  }
  if (!unchanged(stat, regular(fd))) throw new Error();
  return JSON.parse(decoder.decode(buffer));
}

function openInput(path) {
  return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
}

function readPair(pair, generatedAt, previous, limit = PAIR_LIMIT) {
  const factsFd = openInput(pair.facts);
  try {
    const evidenceFd = openInput(pair.evidence);
    try {
      const factsStat = regular(factsFd), evidenceStat = regular(evidenceFd);
      if (factsStat.size + evidenceStat.size > BigInt(limit)) throw new Error();
      // The publisher's stamp identifies the pair. Avoid loading large snapshots again on each poll.
      if (previous === generatedAt) return null;
      const facts = readJson(factsFd, factsStat), evidence = readJson(evidenceFd, evidenceStat);
      const window = facts?.window;
      if (facts?.schema_version !== 3 || facts.source?.source_report !== "traffic-evidence" ||
          facts.source.period !== "today" || evidence?.schema_version !== 1 ||
          facts.generated_at !== generatedAt || evidence.generated_at !== generatedAt ||
          window?.period !== "today" || typeof window.timezone !== "string" || !window.timezone ||
          !utc(window.start_ts_utc) || !utc(window.end_ts_utc) ||
          generatedAt < window.start_ts_utc || generatedAt >= window.end_ts_utc ||
          !isDeepStrictEqual(window, evidence.window) || Object.hasOwn(facts, "traffic_evidence") ||
          !Array.isArray(facts.traffic_facts) || !Array.isArray(facts.dns_links) ||
          !Array.isArray(evidence.flow_samples) || !Array.isArray(evidence.dns_queries)) throw new Error();
      return { facts: { ...facts, traffic_evidence: evidence }, factsStat, evidenceStat };
    } finally {
      closeSync(evidenceFd);
    }
  } finally {
    closeSync(factsFd);
  }
}

function readLatest(output) {
  let fd;
  try {
    fd = openInput(output);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = regular(fd);
    if (stat.size > BigInt(OUTPUT_LIMIT)) throw new Error();
    if ((stat.mode & 0o777n) !== 0o600n) return null;
    let last;
    try {
      last = readJson(fd, stat);
    } catch (error) {
      if (error instanceof SyntaxError || error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") return null;
      throw error;
    }
    if (last?.diagnosticOnly !== true || !utc(last.generatedAt) || !utc(last.processedAt) ||
        Date.parse(last.generatedAt) > Date.now() + 30_000 || Date.parse(last.processedAt) > Date.now() + 30_000 ||
        !RESULT_STATUSES.has(last.status) || !Number.isSafeInteger(last.coverage?.flowBytes) ||
        last.coverage.flowBytes < 0) return null;
    return last.generatedAt;
  } finally {
    closeSync(fd);
  }
}

export function publish(output, result) {
  const staged = `${output}.${randomUUID()}.tmp`;
  const fd = openSync(staged, "wx", 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, JSON.stringify(result) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(staged, output);
  } finally {
    rmSync(staged, { force: true });
  }
}

// A diagnostic reader must use the identical pair and file checks as the watch.
export function readDiagnosticPair(input) {
  const { pair, generatedAt } = newestPair(input);
  const { facts, factsStat, evidenceStat } = readPair(pair, generatedAt, null, 64 * 1024 * 1024);
  return { facts, stillCurrent: () => newestPair(input).generatedAt === generatedAt &&
    unchanged(factsStat, lstatSync(pair.facts, { bigint: true, throwIfNoEntry: false })) &&
    unchanged(evidenceStat, lstatSync(pair.evidence, { bigint: true, throwIfNoEntry: false })) };
}

function snapshot() {
  if (process.argv.length !== 4) throw new Error();
  const input = directory(process.argv[2]), output = join(directory(process.argv[3]), "latest.json");
  const { generatedAt, pair } = newestPair(input);
  if (!pair.facts || !pair.evidence) return 2;
  if (Date.parse(generatedAt) > Date.now() + 30_000) throw new Error();
  const previous = readLatest(output);
  if (previous && previous > generatedAt) return 2;
  const loaded = readPair(pair, generatedAt, previous);
  if (!loaded) return 0;
  const { facts, factsStat, evidenceStat } = loaded;
  const details = trafficDetails(readNetworkCatalog("/catalog/networks.json"));
  const now = Date.now();
  const result = checkTrafficQuality(facts, now, details);
  if (!RESULT_STATUSES.has(result.status)) throw new Error();
  for (const key of ["firstSampleUtc", "lastSampleUtc"]) {
    const value = result.coverage[key];
    if (value !== null) {
      const normalized = value?.replace(/(?<=:\d{2})Z$/, ".000Z");
      if (!utc(normalized)) throw new Error();
    }
  }
  // Use the same observed polls and the original evidence, without adding
  // service estimates to names, applications, typed bytes or the ledger.
  const media = udpServices(facts, readMediaCatalog("/catalog/media.json"), {
    now, since: Date.parse(result.coverage.firstSampleUtc), until: Date.parse(result.coverage.lastSampleUtc),
  });
  if (newestPair(input).generatedAt !== generatedAt) return 2;
  if (!unchanged(factsStat, lstatSync(pair.facts, { bigint: true, throwIfNoEntry: false })) ||
      !unchanged(evidenceStat, lstatSync(pair.evidence, { bigint: true, throwIfNoEntry: false }))) return 2;
  const latest = readLatest(output);
  if (latest === generatedAt) return 0;
  if (latest && latest > generatedAt) return 2;
  const { intelligence, clients, polls } = details.finish(result.coverage, facts.traffic_evidence.observer_intervals, generatedAt);
  intelligence.release = assessRelease(result, polls, facts.traffic_evidence.flow_poll_counts,
    releaseVersions(facts.traffic_evidence.collector_metrics?.revision), facts.traffic_evidence.flow_volume_receipt);
  if (facts.previous_day) intelligence.release.late = lateReleasePolls(facts);
  intelligence.udpServices = media;
  // Reader checks the stamp against latest.json. A partial pair cannot identify a client.
  const detail = { generatedAt, clients };
  if (Buffer.byteLength(JSON.stringify(detail)) > 512 * 1024) detail.clients = {};
  publish(join(directory(process.argv[3]), "clients.json"), detail);
  publish(output, { diagnosticOnly: true, generatedAt, processedAt: new Date().toISOString(), ...result, intelligence });
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = snapshot();
    if (process.exitCode === 2) console.log("Traffic snapshot waiting for a complete newer pair.");
  } catch {
    console.error("Traffic snapshot could not be processed.");
    process.exitCode = 1;
  }
}
