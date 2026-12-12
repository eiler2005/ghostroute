import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { superviseCollector } from "../scripts/lib/collector-child.mjs";
import { acquireCollectorLock } from "../scripts/lib/collector-lock.mjs";
import { createCollectorQueue } from "../scripts/lib/collector-queue.mjs";

test("timeout holds the queue through SIGTERM grace and close, then recovers dead writer locks", { timeout: 10000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collector-timeout-"));
  const files = ["collector.lock", "collector-writer.lock"].map(name => path.join(dir, name));
  const url = new URL("../scripts/lib/collector-lock.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { acquireCollectorLock } from ${JSON.stringify(url)};
    for (const file of ${JSON.stringify(files)}) acquireCollectorLock(file, "collector", 60000);
    process.removeAllListeners("SIGTERM");
    process.on("SIGTERM", () => console.log("ignoring TERM"));
    console.log("ready");
    setInterval(() => {}, 1000);
  `], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await once(child.stdout, "data");
  let closed = false;
  child.once("close", () => { closed = true; });
  const queue = createCollectorQueue(async source => {
    if (source === "full") return superviseCollector(child, source, 20, 500).closed;
    assert.ok(closed);
    for (const file of files) {
      assert.match(fs.readFileSync(file, "utf8"), new RegExp(`^collector ${child.pid} `));
      const release = acquireCollectorLock(file, "next", 60000);
      assert.equal(typeof release, "function");
      release();
    }
  }, () => {});
  const full = queue.enqueue("full", "startup");
  const next = queue.enqueue("live", "poll");
  const [message] = await once(child.stdout, "data");
  assert.match(message.toString(), /ignoring TERM/);
  assert.equal(closed, false);
  for (const file of files) assert.equal(acquireCollectorLock(file, "peer", 1), null);
  await Promise.all([full, next]);
  assert.equal(child.signalCode, "SIGKILL");
});

test("shutdown signals once and waits for close even after a clean exit", async () => {
  const signals = [];
  const child = Object.assign(new EventEmitter(), {
    exitCode: null, signalCode: null, kill: signal => signals.push(signal),
  });
  const active = superviseCollector(child, "light", 60000, 10);
  let closed = false;
  active.closed.then(() => { closed = true; });
  active.stop("SIGINT");
  active.stop("SIGTERM");
  child.exitCode = 130;
  child.emit("exit", 130, null);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(signals, ["SIGINT"]);
  assert.equal(closed, false);
  child.emit("close", 130, null);
  assert.deepEqual(await active.closed, { code: 130, signal: null });
});
