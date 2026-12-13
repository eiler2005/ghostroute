#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { enrich } from "../lib/client-day.mjs";

try {
  console.log(JSON.stringify(enrich(JSON.parse(readFileSync(0, "utf8")))));
} catch {
  console.error("Expected a valid private conntrack client report on stdin.");
  process.exitCode = 1;
}
