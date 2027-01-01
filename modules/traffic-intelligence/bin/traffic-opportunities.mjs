#!/usr/bin/env node
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { readNetworkCatalog } from "../lib/network-catalog.mjs";
import { opportunitiesReport, updateOpportunities } from "../lib/opportunities.mjs";
import { publish, readDiagnosticPair } from "./traffic-snapshot.mjs";

const limit = 8 * 1024 * 1024;
function read(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || (s.mode & 0o777) !== 0o600 || s.size > limit) throw new Error();
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

async function main([command, directory, input, history, ...rest]) {
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || (dir.mode & 0o077) || rest.length) throw new Error();
  const path = join(directory, "opportunities.json");
  if (command === "names" && /^[1-9]\d{9}$/.test(input) && !history) {
    const report = read(join(directory, "names-" + input + ".json"));
    if (!report.diagnosticOnly || report.version !== 1 || report.first !== Number(input)) throw new Error();
    console.log(JSON.stringify(report));
    if (!report.final && Date.now() - report.processedAt > 600000) process.exitCode = 2;
    return;
  }
  if (command === "report" && (!input || input === "--private") && !history) {
    const report = opportunitiesReport(read(path), input === "--private");
    console.log(JSON.stringify(report));
    if (report.stale) process.exitCode = 2;
    return;
  }
  if (command !== "collect" || !input || !history ||
      new Set([directory, input, history].map(p => realpathSync(p))).size !== 3) throw new Error();
  const ledger = join(history, "release-history.json");
  const previous = lstatSync(path, { throwIfNoEntry: false }) ? read(path) : null;
  const { facts, stillCurrent } = readDiagnosticPair(input);
  const now = Date.now();
  const first = Number(process.env.NAMES_PILOT_FIRST || 0);
  if (first && (!Number.isSafeInteger(first) || first % 300 !== 60)) throw new Error();
  // The earlier service-hint pilot has closed. A new cycle never reopens it.
  const paired = process.env.NAMES_PILOT_PATTERN === "paired";
  const interleaved = paired || process.env.NAMES_PILOT_PATTERN === "cycle";
  const slots = Number(process.env.NAMES_PILOT_SLOTS || 60);
  if ((paired && slots !== 288) || (slots !== 60 && !(slots === 288 && interleaved))) throw new Error();
  const quality = read(ledger);
  const cutoff = interleaved ? 0 : first ? first * 1000 : Infinity;
  // Run only alongside the retired router experiment. This never requests a batch.
  const window = process.env.TRAFFIC_SERVICE_HOUR;
  let hour;
  if (window !== undefined) {
    const start = Number(window);
    if (!/^[1-9]\d{9}$/.test(window) || start % 300 !== 60 || first ||
        process.env.NAMES_PILOT_PATTERN !== "cycle") throw new Error();
    if (now >= start * 1000 && now < (start + 4500) * 1000)
      hour = { first: start * 1000, catalog: readNetworkCatalog("/networks.json", now) };
  }
  const state = updateOpportunities(facts, quality, previous, now, cutoff, hour);
  if (state === null) {
    if (!stillCurrent() || read(ledger).generatedAt !== quality.generatedAt) throw new Error();
    console.log("Diagnostic deferred. Latest poll has limited detail.");
    return;
  }
  const report = opportunitiesReport(state);
  if (report.stale || Buffer.byteLength(JSON.stringify(state)) >= limit || !stillCurrent() ||
      read(ledger).generatedAt !== state.generatedAt) throw new Error();
  if (state.generatedAt !== previous?.generatedAt) publish(path, state);
  console.log("Diagnostic polls", report.polls, "missing", report.missing);
  if (!first || now < first * 1000 || now >= (first + slots * 300 + 1800) * 1000) return;
  try {
    await pilot({ directory, first, now, facts, state, stillCurrent, ledger, interleaved, slots, paired, quality });
  } catch {
    // A diagnostic failure must not mark the ordinary opportunities timer failed.
    console.error("Names comparison unavailable. Check diagnostic report freshness.");
  }
}

async function pilot({ directory, first, now, facts, state, stillCurrent, ledger, interleaved, slots, paired, quality }) {
  const output = join(directory, "names-" + first + ".json");
  const prior = lstatSync(output, { throwIfNoEntry: false }) ? read(output) : null;
  if (prior?.final) return;
  const { parseEnvelope } = await import("../lib/pilot-evidence.mjs");
  const { comparePilot } = await import("../lib/names-pilot.mjs");
  const input = (path, max) => {
    const s = lstatSync(path);
    if (!s.isFile() || s.size > max) throw new Error();
    return readFileSync(path, "utf8");
  };
  const load = name => JSON.parse(input("/pilot/" + name + ".json", 4 * 1024 * 1024));
  const text = input("/batch", 1048576);
  let evidence = new Map(), io;
  if (text) {
    try {
      const [line, ...body] = text.split("\n");
      if (!/^io( [0-9]{1,16}){3}$/.test(line)) throw new Error();
      const [readSectors, writeSectors, writes] = line.split(" ").slice(1).map(Number);
      if (![readSectors, writeSectors, writes].every(Number.isSafeInteger)) throw new Error();
      evidence = parseEnvelope(body.join("\n"), first, interleaved, slots, paired);
      io = { readSectors, writeSectors, writes };
    } catch { console.warn("Pilot receipt invalid, preserving independent control"); }
  }
  const trial = comparePilot(facts, state, prior, { first, now, io, evidence, interleaved, slots, paired, quality,
    lists: load("pilot-catalog"), media: load("media"), networks: load("networks") });
  if (!stillCurrent() || read(ledger).generatedAt !== state.generatedAt) throw new Error();
  publish(output, trial);
  console.log("Diagnostic comparison", trial.status, trial.verifiedMain, "missing", trial.missingShadow);
}

try {
  await main(process.argv.slice(2));
} catch {
  console.error("Traffic opportunity analysis unavailable. Check receipts, versions and freshness.");
  process.exitCode = 1;
}
