#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
import { superviseCollector } from "./lib/collector-child.mjs";
import { createCollectorQueue, nextCollectorDelay } from "./lib/collector-queue.mjs";

const appDir = path.resolve(new URL("..", import.meta.url).pathname);
const dayIntervalSeconds = Math.max(60, Number(process.env.GHOSTROUTE_COLLECT_DAY_INTERVAL_SECONDS || process.env.GHOSTROUTE_COLLECT_INTERVAL_SECONDS || 900));
const nightIntervalSeconds = Math.max(60, Number(process.env.GHOSTROUTE_COLLECT_NIGHT_INTERVAL_SECONDS || 900));
const collectTimeoutMs = Math.max(30000, Number(process.env.GHOSTROUTE_COLLECT_TIMEOUT_SECONDS || 2100) * 1000);
const lightDayIntervalSeconds = Math.max(60, Number(process.env.GHOSTROUTE_LIGHT_COLLECT_DAY_INTERVAL_SECONDS || process.env.GHOSTROUTE_LIGHT_COLLECT_INTERVAL_SECONDS || 300));
const lightNightIntervalSeconds = Math.max(60, Number(process.env.GHOSTROUTE_LIGHT_COLLECT_NIGHT_INTERVAL_SECONDS || 1800));
const lightTimeoutMs = Math.max(30000, Number(process.env.GHOSTROUTE_LIGHT_COLLECT_TIMEOUT_SECONDS || 45) * 1000);
const liveTimeoutMs = Math.max(10000, Number(process.env.GHOSTROUTE_LIVE_TIMEOUT_SECONDS || 30) * 1000);
const collectorMode = process.env.GHOSTROUTE_COLLECTOR_MODE || "disabled";
const lightCollectorMode = process.env.GHOSTROUTE_LIGHT_COLLECTOR_MODE || collectorMode;
const liveMode = process.env.GHOSTROUTE_LIVE_MODE || "disabled";
const liveCollectorMode = process.env.GHOSTROUTE_LIVE_COLLECTOR_MODE || collectorMode;
const liveDayIntervalSeconds = Math.max(60, Number(process.env.GHOSTROUTE_LIVE_DAY_POLL_SECONDS || process.env.GHOSTROUTE_LIVE_POLL_SECONDS || 600));
const liveNightIntervalSeconds = Math.max(60, Number(process.env.GHOSTROUTE_LIVE_NIGHT_POLL_SECONDS || 1800));

let shuttingDown = false;
let activeChild = null;
const timers = new Set();
const queue = createCollectorQueue(runCollector);
const jobs = {
  full: { script: "collect-once.mjs", timeout: collectTimeoutMs, interval: collectIntervalSeconds },
  light: { script: "collect-light-once.mjs", timeout: lightTimeoutMs, interval: lightIntervalSeconds },
  live: { script: "collect-live-once.mjs", timeout: liveTimeoutMs, interval: liveIntervalSeconds },
};

function moscowHour() {
  const hour = Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Moscow",
    hour: "2-digit",
    hour12: false,
  }).format(new Date()));
  return hour === 24 ? 0 : hour;
}

function isMoscowNight() {
  const hour = moscowHour();
  return hour >= 23 || hour < 6;
}

function collectIntervalSeconds() {
  return isMoscowNight() ? nightIntervalSeconds : dayIntervalSeconds;
}

function lightIntervalSeconds() {
  return isMoscowNight() ? lightNightIntervalSeconds : lightDayIntervalSeconds;
}

function liveIntervalSeconds() {
  return isMoscowNight() ? liveNightIntervalSeconds : liveDayIntervalSeconds;
}

const server = spawn("node", ["server.js"], {
  cwd: appDir,
  env: process.env,
  stdio: "inherit",
});

async function runCollector(source, reason) {
  const { script, timeout } = jobs[source];
  const started = Date.now();
  const timer = performance.now();
  console.log(`[collector] ${source} ${reason} started at ${new Date(started).toISOString()}`);
  const child = spawn("node", [path.join(appDir, "scripts", script)], {
    cwd: appDir, env: process.env, stdio: "inherit",
  });
  activeChild = superviseCollector(child, source, timeout);
  const { code, signal } = await activeChild.closed;
  activeChild = null;
  const outcome = code === 75 ? "skipped: collector busy" : `finished with ${signal || "code " + code}`;
  const elapsedMs = Math.round(performance.now() - timer);
  console.log(`[collector] ${source} ${reason} ${outcome} after ${elapsedMs}ms`);
  return { ok: code === 0 && !signal, elapsedMs };
}

function schedule(source, delay, reason = "startup") {
  if (shuttingDown) return;
  console.log(`[collector] next ${source} collect in ${delay / 1000}s`);
  const timer = setTimeout(async () => {
    timers.delete(timer);
    let run;
    try {
      run = await queue.enqueue(source, reason);
    } catch (error) {
      console.error(`[collector] ${source} failed: ${error.message}`);
    }
    const next = nextCollectorDelay(source, jobs[source].interval() * 1000, run);
    schedule(source, next, source === "live" ? "poll" : "periodic");
  }, delay);
  timers.add(timer);
}

if (collectorMode !== "disabled") schedule("full", 1500);
else console.log("[collector] disabled; serving synced factual snapshots only");
if (lightCollectorMode !== "disabled") schedule("light", 15000);
else console.log("[light-collector] disabled; Dashboard uses stored summary/full snapshots");
if (liveMode !== "disabled" && liveCollectorMode !== "disabled") schedule("live", 30000);
else console.log("[live-collector] disabled; SSE uses stored snapshot/events");

function stop(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  queue.stop();
  for (const timer of timers) clearTimeout(timer);
  timers.clear();
  activeChild?.stop(signal);
  if (server.exitCode === null && server.signalCode === null) server.kill(signal);
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => stop(signal));
}

server.on("exit", (code) => {
  stop("SIGTERM");
  process.exitCode = code || 0;
});
