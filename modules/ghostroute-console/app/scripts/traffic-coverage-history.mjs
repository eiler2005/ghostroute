#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { readCoverageHistory } from "../../../traffic-intelligence/lib/accounting/coverage-history.mjs";

export function trafficCoverageHistory(filename, now = Date.now()) {
  const db = new Database(filename, { readonly: true, fileMustExist: true });
  try {
    return readCoverageHistory(db, now);
  } finally {
    db.close();
  }
}

if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  const data = process.env.GHOSTROUTE_CONSOLE_DATA_DIR || path.resolve(import.meta.dirname, "../../data");
  try {
    console.log(JSON.stringify(trafficCoverageHistory(path.join(data, "ghostroute.db")), null, 2));
  } catch {
    console.error("Could not read the Console traffic history. Check the data directory and schema.");
    process.exitCode = 1;
  }
}
