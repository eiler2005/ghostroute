#!/usr/bin/env node
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { analyzeTrafficWebrtc } from "../lib/traffic-webrtc.mjs";

const MiB = 1024 * 1024;
const MAX_DUMP = 128 * MiB;
const decoder = new TextDecoder("utf-8", { fatal: true });

function boundedRead(fd, limit) {
  const chunks = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - total));
    const length = readSync(fd, chunk, 0, chunk.length, null);
    if (!length) return Buffer.concat(chunks, total);
    total += length;
    if (total > limit) throw new Error("Input exceeds limit");
    chunks.push(chunk.subarray(0, length));
  }
}

function readPrivateFile(path, limit) {
  const absolute = resolve(path);
  if (realpathSync(absolute) !== absolute) throw new Error("Expected a file without links");
  const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error("Invalid input file");
    return boundedRead(fd, limit);
  } finally {
    closeSync(fd);
  }
}

try {
  if (process.argv.length !== 4) throw new Error("Expected two arguments");
  const scope = JSON.parse(decoder.decode(readPrivateFile(process.argv[3], 4096)));
  const file = readPrivateFile(process.argv[2], MAX_DUMP);
  const zipped = file[0] === 0x1f && file[1] === 0x8b;
  if (zipped && file.length > 32 * MiB) throw new Error("Compressed input exceeds limit");
  const dump = decoder.decode(zipped ? gunzipSync(file, { maxOutputLength: MAX_DUMP }) : file);
  const report = JSON.parse(decoder.decode(boundedRead(0, 128 * MiB)));
  console.log(JSON.stringify(analyzeTrafficWebrtc(report, dump, scope), null, 2));
} catch {
  console.error("Expected a private RTCStatsDump file, a private scope JSON file and traffic-facts v3 with evidence on stdin.");
  process.exitCode = 1;
}
