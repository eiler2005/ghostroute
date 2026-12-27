#!/usr/bin/env node
import { configureTrafficStorage, maintainTrafficStorage, trafficRetentionDays, trafficRetentionPolicy, pruneTrafficHistory } from "./lib/traffic-retention.mjs";
import { filterTrafficOrigin, readTrafficOrigin } from "./lib/traffic-origin.mjs";
import { pruneSnapshotFiles, pruneSnapshotMetadata } from "./lib/snapshot-retention.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { ensureConsoleSchema, pruneOperationalTables, rebuildHourlyAggregates, rebuildObservabilityReadModels } from "./lib/normalize.mjs";
import { publishSnapshot } from "./lib/publish-snapshot.mjs";
import { measureStage } from "./lib/collector-queue.mjs";
import { acquireCollectorLock, acquireSharedCollectorLock } from "./lib/collector-lock.mjs";
import { validateSnapshotPayload, withSnapshotContractDefaults } from "./lib/snapshot-contracts.mjs";
import { runSqliteBackupRetention } from "./lib/sqlite-backups.mjs";
import { publishMidnightProof } from "../../../traffic-intelligence/lib/accounting/midnight-proof.mjs";
import { toMskKey } from "../../../traffic-intelligence/lib/accounting/time/window.mjs";

const appDir = path.resolve(new URL("..", import.meta.url).pathname);
const moduleDir = path.resolve(appDir, "..");
const repoRoot = process.env.GHOSTROUTE_CONSOLE_REPO_ROOT || path.resolve(moduleDir, "../..");
const dataDir = process.env.GHOSTROUTE_CONSOLE_DATA_DIR || path.resolve(moduleDir, "data");
const trafficOrigin = readTrafficOrigin(dataDir);
const snapshotDir = path.join(dataDir, "snapshots");
const backupsDir = path.join(dataDir, "backups");
fs.mkdirSync(snapshotDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(backupsDir, { recursive: true });

const lockFile = path.join(dataDir, "collector.lock");
const lockRelease = acquireCollectorLock(
  lockFile,
  "collector",
  Math.max(30000, Number(process.env.GHOSTROUTE_COLLECT_TIMEOUT_SECONDS || 2100) * 1000 * 2)
);
if (!lockRelease) {
  console.log("collector skipped: another collect-once run is active");
  process.exit(75);
}

let db = null;

const combinedTraffic = process.env.GHOSTROUTE_COMBINED_TRAFFIC === "1";
const period = process.env.GHOSTROUTE_CONSOLE_PERIOD || "today";
const evidenceCommand = ["traffic_evidence", "modules/traffic-observatory/bin/traffic-evidence", ["--json", period], { allowFailure: true, retries: 1 }];
const factsCommand = ["traffic_facts", "modules/traffic-observatory/bin/traffic-facts", ["--json", period, ...(combinedTraffic ? ["--with-evidence"] : [])]];
const commands = [
  ["channel_health", "modules/ghostroute-health-monitor/bin/channel-health-report", ["--json"], { retries: 1 }],
  ["traffic_summary", "modules/traffic-observatory/bin/traffic-summary", ["--json", "today"]],
  ["router_rollups", "modules/traffic-observatory/bin/traffic-rollup-export", ["--json", period], { allowFailure: true, retries: 1 }],
  evidenceCommand,
  factsCommand,
  ["health", "modules/ghostroute-health-monitor/bin/router-health-report", ["--json", "--health-only"], { allowFailure: true, retries: 1 }],
  ["deploy_gate", "modules/ghostroute-health-monitor/bin/live-check", ["--json", "--active-probe", "--deploy-gate", "--no-log"], { allowFailure: true, retries: 1 }],
  ["leaks", "modules/ghostroute-health-monitor/bin/leak-check", ["--json"], { timeoutMs: 300000 }],
  ["domains", "modules/dns-catalog-intelligence/bin/domain-report", ["--json", "--all"]],
  ["dns", "modules/dns-catalog-intelligence/bin/dns-forensics-report", ["--json"]],
];

const allowedCommands = new Set(commands.map(([, command]) => command));

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function runReadOnlyCommandOnce(command, args, options = {}) {
  if (!allowedCommands.has(command)) {
    throw new Error(`collector command is not whitelisted: ${command}`);
  }
  // The combined response replaces two separately bounded reports.
  const combined = args.includes("--with-evidence");
  const collectMaxBuffer = Math.max(1024 * 1024, Number(process.env.GHOSTROUTE_COLLECT_MAX_BUFFER_BYTES || (combined ? 256 : 128) * 1024 * 1024));
  const commandTimeoutMs = Math.max(30000, Number(options.timeoutMs || process.env.GHOSTROUTE_COLLECT_COMMAND_TIMEOUT_MS || (combined ? 240000 : 120000)));

  if ((process.env.GHOSTROUTE_COLLECTOR_MODE || "local") === "ssh") {
    const host = process.env.GHOSTROUTE_READONLY_SSH_HOST;
    const user = process.env.GHOSTROUTE_READONLY_SSH_USER || "ghostroute_readonly";
    const key = process.env.GHOSTROUTE_READONLY_SSH_KEY_PATH || process.env.SSH_KEY_PATH || "/ssh/id_ed25519";
    const remoteRoot = process.env.GHOSTROUTE_READONLY_REMOTE_ROOT || "/opt/router_configuration";
    if (!host) throw new Error("GHOSTROUTE_READONLY_SSH_HOST is required in ssh collector mode");
    const remoteCommand = [path.posix.join(remoteRoot, command), ...args].join(" ");
    try {
      return execFileSync("ssh", [
        "-i",
        key,
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        `UserKnownHostsFile=${process.env.GHOSTROUTE_READONLY_SSH_KNOWN_HOSTS || "/ssh/known_hosts"}`,
        `${user}@${host}`,
        remoteCommand,
      ], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
        timeout: commandTimeoutMs,
        maxBuffer: collectMaxBuffer,
      });
    } catch (error) {
      if (options.allowFailure && error.stdout) return String(error.stdout);
      throw error;
    }
  }

  try {
    return execFileSync(path.join(repoRoot, command), args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
      timeout: commandTimeoutMs,
      maxBuffer: collectMaxBuffer,
    });
  } catch (error) {
    if (options.allowFailure && error.stdout) return String(error.stdout);
    throw error;
  }
}

function runReadOnlyCommand(command, args, options = {}) {
  const attempts = Math.max(1, 1 + Number(options.retries || 0));
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return runReadOnlyCommandOnce(command, args, options);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) sleepMs(Math.min(5000, 750 * attempt));
    }
  }
  throw lastError;
}

function normalizePayloadContract(type, command, args, payload) {
  return withSnapshotContractDefaults(type, payload, { command, mode: (args || []).join(" ") });
}

function days(name, fallback) {
  const parsed = Number(process.env[name] || fallback);
  return trafficRetentionDays(parsed, fallback, 0);
}

function cutoffIso(retentionDays) {
  return new Date(Date.now() - retentionDays * 86400000).toISOString();
}

function applyRetention() {
  const rawDays = days("GHOSTROUTE_RAW_RETENTION_DAYS", 7);
  const hourlyDays = days("GHOSTROUTE_HOURLY_RETENTION_DAYS", 30);
  const backupRetention = runSqliteBackupRetention({
    dataDir,
    backupsDir,
    dbFile: path.join(dataDir, "ghostroute.db"),
    env: process.env,
  });
  if (backupRetention.skippedReason && !["disabled", "missing-db", "already-backed-up-today"].includes(backupRetention.skippedReason)) {
    console.log(`sqlite backup skipped: ${backupRetention.skippedReason}`);
  }
  const rawDeleted = pruneSnapshotFiles(db, snapshotDir);
  const snapshotRows = pruneSnapshotMetadata(db, cutoffIso(rawDays));
  db.prepare("delete from hourly_traffic where hour_key < ?").run(cutoffIso(hourlyDays));
  db.prepare(
    `insert into retention_runs(ran_at, raw_deleted, snapshot_rows_deleted, backups_deleted, backup_path)
     values (?, ?, ?, ?, ?)`
  ).run(new Date().toISOString(), rawDeleted, snapshotRows, backupRetention.backupsDeleted, backupRetention.backupPath);
}

function prepareSnapshot([type, command, args], value) {
  const report = normalizePayloadContract(type, command, args, value);
  validateSnapshotPayload(type, report);
  const payload = filterTrafficOrigin(type, report, trafficOrigin);
  const collectedAt = payload.generated_at || new Date().toISOString();
  const file = path.join(snapshotDir, `${type}-${collectedAt.replace(/[:.]/g, "-")}.json`);
  return { type, command, args, payload, collectedAt, file };
}

const collected = [];
// Fetch the age-sensitive pair after the independent reports. Keep one
// evidence read and the original publication order for SQLite and disk.
const pollOrder = combinedTraffic
  ? [...commands.filter(job => job !== evidenceCommand && job !== factsCommand), factsCommand]
  : commands;
for (const job of pollOrder) {
  const [type, command, args, options = {}] = job;
  const combined = combinedTraffic && type === "traffic_facts";
  let received = false;
  try {
    const stdout = measureStage(`read_${type}`, () => runReadOnlyCommand(command, args, options));
    received = true;
    const report = JSON.parse(stdout);
    if (type === "health") {
      // Link only to a validated snapshot in this collection. The health
      // checks remain independent when the traffic reader fails.
      const summary = collected.find(entry => entry.type === "traffic_summary")?.payload;
      const age = Date.parse(report.generated_at) - Date.parse(summary?.generated_at);
      report.traffic_summary_ref = summary?.source?.command === "traffic-summary" &&
        summary.source.period === "today" && age >= 0 && age <= 600_000 &&
        toMskKey(summary.generated_at) === toMskKey(report.generated_at)
        ? { type: "traffic_summary", generated_at: summary.generated_at } : null;
    }
    if (combined) {
      const { traffic_evidence: evidence, ...facts } = report;
      if (facts.schema_version !== 3 || facts.source?.source_report !== "traffic-evidence") {
        throw new Error("Combined traffic requires evidence-backed traffic-facts v3");
      }
      // Validate both snapshots before queuing either. Never retry by re-polling evidence.
      collected.push(prepareSnapshot(evidenceCommand, evidence), prepareSnapshot(job, facts));
    } else {
      collected.push(prepareSnapshot(job, report));
    }
  } catch (error) {
    if (combined) {
      process.exitCode = 1;
      if (!received) {
        // execFileSync includes the SSH command and remote stderr in error.message.
        const reason = ["ETIMEDOUT", "ENOBUFS"].includes(error.code) ? ` (${error.code})` : "";
        error = new Error(`Combined traffic command failed${reason}`);
      } else if (error instanceof SyntaxError) {
        error = new Error("Invalid combined traffic JSON");
      }
    }
    const sample = combined ? "" : String(error.stdout || error.stderr || error.message || "").slice(0, 1000);
    for (const [type, command, args] of combined ? [evidenceCommand, job] : [job]) {
      collected.push({ type, command, args, error, sample });
      console.error(`skipped ${type}: ${error.message}`);
    }
  }
}

if (combinedTraffic) {
  const position = new Map(commands.map(([type], index) => [type, index]));
  collected.sort((a, b) => position.get(a.type) - position.get(b.type));
}

const writerRelease = acquireSharedCollectorLock(dataDir, "collector");
try {
  db = new Database(path.join(dataDir, "ghostroute.db"));
  configureTrafficStorage(db);
  measureStage("schema", () => ensureConsoleSchema(db));

  const insertError = db.prepare(
    "insert into collector_errors(run_id, type, collected_at, command, message, output_sample) values (?, ?, ?, ?, ?, ?)"
  );
  const run = db
    .prepare("insert into collector_runs(started_at, ok_count, error_count) values (?, 0, 0)")
    .run(new Date().toISOString());
  const runId = Number(run.lastInsertRowid);
  let ok = 0;
  let errors = 0;

  for (const entry of collected) {
    if (entry.error) {
      insertError.run(
        runId,
        entry.type,
        new Date().toISOString(),
        [entry.command, ...entry.args].join(" "),
        entry.error.message,
        entry.sample
      );
      errors += 1;
      continue;
    }

    measureStage(entry.type, () => publishSnapshot(db, entry));
    // Drop each parsed report as soon as both durable copies are published.
    // The full rebuild reads SQLite and must not pin the entire day's JSON.
    entry.payload = null;
    ok += 1;
    console.log(`stored ${entry.type}: ${entry.file}`);
  }

  measureStage("prune_operational", () => pruneOperationalTables(db));
  measureStage("read_models", () => rebuildObservabilityReadModels(db));
  measureStage("hourly", () => rebuildHourlyAggregates(db));
  measureStage("prune_traffic", () =>
    pruneTrafficHistory(db, new Date().toISOString(), { aggregatesOnly: trafficRetentionPolicy().compact }));
  measureStage("retention", applyRetention);
  const storage = measureStage("storage", () => maintainTrafficStorage(db));
  if (storage) console.log(`traffic storage maintenance: ${JSON.stringify(storage)}`);

  db.prepare("update collector_runs set finished_at = ?, ok_count = ?, error_count = ? where id = ?").run(
    new Date().toISOString(),
    ok,
    errors,
    runId
  );
  console.log(`collector complete: ${ok}/${commands.length} snapshots stored`);
} finally {
  try {
    db?.close();
  } catch {
    // Best-effort close.
  }
  writerRelease();
  lockRelease();
}

const midnight = publishMidnightProof(dataDir);
if (midnight) console.log(`[midnight] ${midnight.status} ${midnight.reason ?? "6+12"}`);
