#!/usr/bin/env node
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { compareTcpShadow, MAX_INPUT_BYTES } from "../lib/tcp-shadow.mjs";

function readJournal(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600 ||
        stat.size > MAX_INPUT_BYTES) throw new Error("Invalid journal");
    const bytes = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(fd, bytes, size, bytes.length - size, null);
      if (!read) break;
      size += read;
    }
    if (size !== stat.size) throw new Error("Journal changed");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
  } finally {
    closeSync(fd);
  }
}

const [dbPath, inputPath] = process.argv.slice(2);
try {
  if (process.argv.length !== 4) throw new Error("Expected database and journal paths");
  const input = readJournal(inputPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("pragma query_only=ON; pragma busy_timeout=1000; pragma cache_size=-4096; pragma mmap_size=0");
    process.stdout.write(JSON.stringify(compareTcpShadow(db, input)) + "\n");
  } finally {
    db.close();
  }
} catch {
  process.stderr.write("TCP shadow comparison failed\n");
  process.exitCode = 1;
}
