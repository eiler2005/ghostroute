#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatTrafficTypeSummary } from "../lib/traffic-type-summary.mjs";
import { qualityView, updateHistory } from "../lib/release-quality/history.mjs";

const WORKER = fileURLToPath(new URL("./traffic-snapshot.mjs", import.meta.url));
const READY = /^traffic_(?:facts|evidence)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.json$/;
const ARCHIVE = /^report-(\d{13})\.json$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const AGE_LIMIT = 45 * 60_000;
const RECENT_MEASUREMENT = 10 * 60_000;
const HISTORY_AGE = 7 * 24 * 60 * 60_000;
const HISTORY_LIMIT = 672;
const HISTORY_BYTES = 6 * 1024 * 1024;
const ARCHIVE_PERIOD = 15 * 60_000;
const FAILURE = {
  snapshot: ["Snapshot validation or processing failed", "Ошибка проверки или обработки снимка"],
  timeout: ["Snapshot processing timed out", "Превышено время обработки снимка"],
  worker: ["Snapshot worker stopped unexpectedly", "Процесс обработки снимка аварийно завершился"],
  io: ["Watch data is unavailable", "Данные наблюдения недоступны"],
};

function utc(value) {
  if (typeof value !== "string" || !ISO_UTC.test(value)) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value ? value : null;
}

function readJson(path, limit = 1024 * 1024) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error();
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

function latestReport(out) {
  const report = readJson(join(out, "latest.json"));
  if (report !== null && (report.diagnosticOnly !== true || !utc(report.generatedAt) || !utc(report.processedAt))) {
    throw new Error();
  }
  return report;
}

function writePrivate(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

// Only inspect metadata for the newest ready generation. Rotation of older
// inputs and writes to temporary files do not rearm a failed generation.
function inputVersion(snapshots) {
  const names = readdirSync(snapshots).filter(name => READY.test(name)).sort();
  let newest = "";
  for (const name of names) {
    const stamp = name.match(READY)[1];
    if (stamp > newest) newest = stamp;
  }
  const hash = createHash("sha256");
  for (const name of names) {
    if (name.match(READY)[1] !== newest) continue;
    const stat = lstatSync(join(snapshots, name), { bigint: true, throwIfNoEntry: false });
    if (stat) hash.update(`${name}\0${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}\n`);
  }
  return hash.digest("hex");
}

function retainHistory(out, reports, now) {
  const history = join(out, "history");
  mkdirSync(history, { mode: 0o700, recursive: true });
  // Keep the first published generation in each quarter hour. The separate
  // quality history retains all verified five-minute observations.
  const occupied = new Set(readdirSync(history, { withFileTypes: true })
    .filter(entry => entry.isFile() && ARCHIVE.test(entry.name))
    .map(entry => Math.floor(Number(entry.name.match(ARCHIVE)[1]) / ARCHIVE_PERIOD)));
  for (const report of reports) {
    if (!report) continue;
    const timestamp = Date.parse(report.generatedAt);
    const name = `report-${String(timestamp).padStart(13, "0")}.json`;
    const bucket = Math.floor(timestamp / ARCHIVE_PERIOD);
    if (!ARCHIVE.test(name) || timestamp <= now - HISTORY_AGE || occupied.has(bucket)) continue;
    const path = join(history, name);
    if (!lstatSync(path, { throwIfNoEntry: false })) writePrivate(path, report);
    occupied.add(bucket);
  }
  const entries = readdirSync(history, { withFileTypes: true })
    .filter(entry => entry.isFile() && ARCHIVE.test(entry.name)).map(entry => entry.name).sort().reverse();
  for (const [index, name] of entries.entries()) {
    if (index >= HISTORY_LIMIT || Number(name.match(ARCHIVE)[1]) <= now - HISTORY_AGE) {
      rmSync(join(history, name), { force: true });
    }
  }
}

// One writer owns both files. After an interrupted publication, replaying
// the same generation rebuilds the view without adding its bytes again.
let published;
function publishQuality(out, report, now, failure, active, processingMs) {
  if (report?.intelligence?.release?.qualitySchemaVersion !== 1) return;
  if (active && active.release !== report.intelligence.release.versions.release) return;
  const path = join(out, "release-history.json"), view = join(out, "release-quality.json");
  if (published?.path === path && published.stamp === report.generatedAt &&
      lstatSync(view, { throwIfNoEntry: false })?.isFile()) return;
  const previous = readJson(path, HISTORY_BYTES);
  const state = updateHistory(previous, report, now, active?.since, processingMs);
  if (state !== previous && failure && utc(failure.at) && Object.hasOwn(FAILURE, failure.failure)) {
    state.events.unshift({ time: Date.parse(failure.at), kind: failure.failure });
    state.events = state.events.sort((a, b) => a.time - b.time).slice(-672);
  }
  const model = qualityView(state, report, now);
  if (Buffer.byteLength(JSON.stringify(state)) >= HISTORY_BYTES ||
      Buffer.byteLength(JSON.stringify(model)) >= 512 * 1024) throw new Error();
  if (state !== previous) writePrivate(path, state);
  writePrivate(view, model);
  published = { path, stamp: report.generatedAt };
}

function runSnapshot(snapshots, out) {
  return spawnSync(process.execPath, ["--max-old-space-size=640", WORKER, snapshots, out], {
    stdio: "ignore", timeout: 45_000, killSignal: "SIGKILL",
  });
}

export function watchTrafficOnce(snapshots, out, { now = Date.now(), run = runSnapshot,
  revision = process.env.TRAFFIC_ANALYZER_REVISION } = {}) {
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const statePath = join(out, "watch-state.json");
  let state, version, failure;
  try {
    state = readJson(statePath);
    let active;
    if (revision) {
      if (!/^[0-9a-f]{7,40}$/.test(revision)) throw new Error();
      const path = join(out, "release-active.json");
      active = readJson(path);
      if (active?.release !== revision || !Number.isSafeInteger(active.since)) {
        active = { release: revision, since: now };
        writePrivate(path, active);
        published = undefined;
      }
    }
    version = inputVersion(snapshots);
    let previous;
    try { previous = latestReport(out); } catch { /* The worker can replace a damaged report. */ }
    if (state?.version === version && ["worker", "timeout", "snapshot"].includes(state.failure)) {
      retainHistory(out, [previous], now);
      return;
    }
    const started = performance.now();
    const result = run(snapshots, out);
    const duration = Math.round(performance.now() - started);
    if (result.status === 0 || result.status === 2) {
      const current = latestReport(out);
      retainHistory(out, [previous, current], now);
      if (result.status === 0) publishQuality(out, current, now, state, active,
        previous?.generatedAt === current?.generatedAt ? null : duration);
      if (result.status === 0 && state) rmSync(statePath, { force: true });
      return;
    }
    failure = result.error?.code === "ETIMEDOUT" ? "timeout" : result.status === 1 ? "snapshot" : "worker";
    retainHistory(out, [previous], now);
  } catch {
    failure ??= "io";
  }
  if (state?.failure !== failure || state.version !== version) {
    writePrivate(statePath, { failure, version, at: new Date(now).toISOString() });
  }
}

export function trafficStatus(out, language, now = Date.now()) {
  const label = (en, ru) => language === "ru" ? ru : en;
  const lines = [label("Traffic Intelligence", "Traffic Intelligence")];
  let state, latest, failed = false;
  try { state = readJson(join(out, "watch-state.json")); } catch { failed = true; }
  try { latest = latestReport(out); } catch { failed = true; }
  if (failed || state) {
    const reason = Object.hasOwn(FAILURE, state?.failure) ? FAILURE[state.failure] : FAILURE.io;
    const at = utc(state?.at);
    lines.push(`${label("Watch failure", "Сбой наблюдения")} — ${label(...reason)}${at ? ` (${at})` : ""}`);
  }
  if (!latest) {
    lines.push(label("No saved diagnostic result", "Сохранённого диагностического результата нет"));
    return { text: lines.join("\n"), code: 1 };
  }
  const age = now - Date.parse(latest.generatedAt);
  const observation = utc(latest.coverage?.lastSampleUtc);
  const observationAge = observation ? now - Date.parse(observation) : Infinity;
  const ageText = value => `${Math.max(0, Math.floor(value / 60_000))} ${label("min", "мин")}`;
  const unusable = value => value > AGE_LIMIT || value < -30_000;
  lines.push(`${label("Snapshot time (UTC)", "Время снимка (UTC)")} — ${latest.generatedAt}`,
    `${label("Snapshot age", "Возраст снимка")} — ${ageText(age)}`,
    `${label("Processed time (UTC)", "Время обработки (UTC)")} — ${latest.processedAt}`);
  if (unusable(age)) lines.push(label("Snapshot is stale or future-dated", "Снимок устарел или датирован будущим"));
  if (observation) {
    lines.push(`${label("Last observation (UTC)", "Последний замер (UTC)")} — ${observation}`,
      `${label("Observation age", "Возраст замера")} — ${ageText(observationAge)}`);
    if (observationAge > RECENT_MEASUREMENT) {
      lines.push(label("No observations in the last 10 minutes", "За последние 10 минут новых замеров нет"));
    }
    if (unusable(observationAge)) {
      lines.push(label("Last observation is stale or future-dated", "Последний замер устарел или датирован будущим"));
    }
  } else {
    lines.push(label("No saved observations", "Сохранённых замеров нет"));
  }
  lines.push("", formatTrafficTypeSummary(latest, language, { check: false }));
  return { text: lines.join("\n"), code: Number(unusable(age) || unusable(observationAge) || failed || Boolean(state)) };
}

function main([command, directory, option, ...extra]) {
  if (!extra.length && directory && command === "watch" && option) {
    let outputFailed = false;
    const tick = () => {
      try {
        watchTrafficOnce(directory, option);
        outputFailed = false;
      } catch {
        if (!outputFailed) process.stderr.write("Traffic watch output is unavailable.\n");
        outputFailed = true;
      }
    };
    setInterval(tick, 60_000);
    tick();
    return;
  }
  if (!extra.length && directory && command === "status" && ["ru", "en"].includes(option)) {
    const { text, code } = trafficStatus(directory, option);
    process.stdout.write(text + "\n");
    process.exitCode = code;
    return;
  }
  process.stderr.write("Usage: traffic-watch.mjs watch <snapshots-dir> <output-dir> | status <output-dir> ru|en\n");
  process.exitCode = 1;
}

function invokedDirectly(path) {
  try { return path && realpathSync(path) === fileURLToPath(import.meta.url); } catch { return false; }
}

if (invokedDirectly(process.argv[1])) {
  try { main(process.argv.slice(2)); } catch {
    process.stderr.write("Traffic watch status is unavailable.\n");
    process.exitCode = 1;
  }
}
