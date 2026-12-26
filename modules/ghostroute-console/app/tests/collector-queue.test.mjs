import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createCollectorQueue, nextCollectorDelay, measureStage } from "../scripts/lib/collector-queue.mjs";
import { acquireCollectorLock } from "../scripts/lib/collector-lock.mjs";

test("full collection counts successful work toward the interval and leaves recovery time", () => {
  const delay = elapsedMs => nextCollectorDelay("full", 900000, { ok: true, elapsedMs });
  assert.equal(delay(0), 900000);
  assert.equal(delay(180000), 720000);
  assert.equal(delay(831520), 180000);
  assert.equal(delay(899999), 180000);
  for (const ms of [900000, 1200000, -1, NaN, Infinity]) assert.equal(delay(ms), 900000);
  assert.equal(nextCollectorDelay("full", 900000, { ok: false, elapsedMs: 810000 }), 900000);
  assert.equal(nextCollectorDelay("full", 900000), 900000);
  assert.equal(nextCollectorDelay("full", 60000, { ok: true, elapsedMs: 30000 }), 60000);
  for (const kind of ["live", "light"]) {
    assert.equal(nextCollectorDelay(kind, 300000, { ok: true, elapsedMs: 40000 }), 300000);
  }
});

test("the scheduler receives each queued run's own result, including a coalesced full pass", async () => {
  const light = { ok: true, elapsedMs: 1200 };
  const full = { ok: true, elapsedMs: 877639 };
  const skipped = { ok: false, elapsedMs: 30 };
  const queue = createCollectorQueue(async (source, reason) =>
    source === "light" ? light : reason === "startup" ? full : skipped, () => {});
  const first = queue.enqueue("light", "startup");
  const pending = queue.enqueue("full", "startup");
  const joined = queue.enqueue("full", "periodic");
  assert.equal(pending, joined);
  assert.equal(nextCollectorDelay("full", 900000, await pending), 180000);
  assert.equal(await first, light);
  assert.equal(await joined, full);
  const next = await queue.enqueue("full", "periodic");
  assert.equal(next, skipped);
  assert.equal(nextCollectorDelay("full", 900000, next), 900000);
});

test("collector stage timing preserves results and never logs exceptions or payloads", () => {
  const logs = [];
  const log = line => logs.push(line);
  const data = { value: "private" };
  assert.equal(measureStage("traffic_facts", () => data, log), data);
  const failure = new Error("private");
  assert.throws(() => measureStage("hourly", () => { throw failure; }, log), e => e === failure);
  assert.match(logs[0], /^\[collection-stage\] traffic_facts ok \d+ms$/);
  assert.match(logs[1], /^\[collection-stage\] hourly failed \d+ms$/);
});

test("a long or failed full pass cannot starve quick polls or trigger a catch-up burst", async () => {
  const started = [], logs = [];
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  let running = 0;
  const queue = createCollectorQueue(async name => {
    assert.equal(running++, 0);
    started.push(name);
    try {
      if (name === "full") {
        await slow;
        throw new Error("fixture full failure");
      }
    } finally { running--; }
  }, line => logs.push(line));
  const first = queue.enqueue("full", "startup");
  await Promise.resolve();
  for (let tick = 0; tick < 10; tick++) {
    assert.equal(queue.enqueue("full", "periodic"), first);
    queue.enqueue("light", "periodic");
    queue.enqueue("live", "poll");
  }
  assert.deepEqual(started, ["full"]);
  const last = queue.enqueue("live", "poll");
  release();
  await assert.rejects(first, /fixture full failure/);
  await last;
  assert.deepEqual(started, ["full", "light", "live"]);
  assert.ok(logs.some(line => line.includes("full periodic skipped")));
  await queue.enqueue("light", "periodic");
  assert.equal(started.length, 4);
});

test("shutdown suppresses pending and future launches", async () => {
  const started = [];
  const queue = createCollectorQueue(async name => started.push(name), () => {});
  const full = queue.enqueue("full", "startup");
  await Promise.resolve();
  const light = queue.enqueue("light", "startup");
  queue.stop();
  await Promise.all([full, light, queue.enqueue("live", "poll")]);
  assert.deepEqual(started, ["full"]);
});

test("a writer remains exclusive until termination and releases on SIGTERM", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collector-queue-"));
  const file = path.join(dir, "collector-writer.lock");
  const url = new URL("../scripts/lib/collector-lock.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { acquireSharedCollectorLock } from ${JSON.stringify(url)};
    acquireSharedCollectorLock(${JSON.stringify(dir)}, "collector");
    console.log("ready");
    setInterval(() => {}, 1000);
  `], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await once(child.stdout, "data");
  assert.equal(acquireCollectorLock(file, "second", 1), null);
  const exiting = once(child, "exit");
  child.kill("SIGTERM");
  await exiting;
  assert.equal(fs.existsSync(file), false);
  const release = acquireCollectorLock(file, "next", 60000);
  assert.equal(typeof release, "function");
  assert.equal(acquireCollectorLock(file, "duplicate", 60000), null);
  release();
});
