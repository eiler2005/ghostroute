#!/usr/bin/env node
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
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

function main([command, directory, input, history, ...rest]) {
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || (dir.mode & 0o077) || rest.length) throw new Error();
  const path = join(directory, "opportunities.json");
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
  const state = updateOpportunities(facts, read(ledger), previous);
  const report = opportunitiesReport(state);
  if (report.stale || Buffer.byteLength(JSON.stringify(state)) >= limit || !stillCurrent() ||
      read(ledger).generatedAt !== state.generatedAt) throw new Error();
  if (state.generatedAt !== previous?.generatedAt) publish(path, state);
  console.log("Diagnostic polls", report.polls, "missing", report.missing);
}

try {
  main(process.argv.slice(2));
} catch {
  console.error("Traffic opportunity analysis unavailable. Check receipts, versions and freshness.");
  process.exitCode = 1;
}
