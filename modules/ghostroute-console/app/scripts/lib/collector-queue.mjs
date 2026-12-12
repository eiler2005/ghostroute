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
