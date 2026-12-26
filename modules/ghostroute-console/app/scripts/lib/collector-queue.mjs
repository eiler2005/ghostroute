// Never chase missed ticks. Slow successes get a recovery interval. Failed,
// skipped and over-budget passes, and both smaller collectors, keep their rest.
export function nextCollectorDelay(source, intervalMs, run) {
  const elapsed = run?.elapsedMs;
  if (source !== "full" || run?.ok !== true || !Number.isFinite(elapsed) ||
      elapsed < 0 || elapsed >= intervalMs) return intervalMs;
  const rest = Math.min(intervalMs, Math.max(60000, intervalMs / 5));
  return Math.ceil(Math.max(intervalMs - elapsed, rest));
}

// Synchronous, fixed labels supplied by the collector. No report or error text.
export function measureStage(name, fn, log = console.log) {
  const start = performance.now();
  let outcome = "failed";
  try {
    const result = fn();
    outcome = "ok";
    return result;
  } finally {
    log(`[collection-stage] ${name} ${outcome} ${Math.round(performance.now() - start)}ms`);
  }
}

// One pending request per source. Only an actual child consumes its timeout.
export function createCollectorQueue(run, log = console.log) {
  const jobs = new Map();
  let tail = Promise.resolve();
  let stopped = false;
  return {
    enqueue(source, reason) {
      if (stopped) return Promise.resolve();
      if (jobs.has(source)) {
        log(`[collector] ${source} ${reason} skipped: already running or queued`);
        return jobs.get(source);
      }
      if (jobs.size) log(`[collector] ${source} ${reason} queued`);
      const next = tail.then(async () => {
        if (!stopped) await run(source, reason);
      }).finally(() => jobs.delete(source));
      jobs.set(source, next);
      // The next source must run even after a failure in its predecessor.
      tail = next.catch(() => {});
      return next;
    },
    stop() {
      stopped = true;
    },
  };
}
