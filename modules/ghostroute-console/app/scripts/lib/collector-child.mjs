export function superviseCollector(child, source, timeoutMs, graceMs = 5000) {
  let escalation;
  const running = () => child.exitCode === null && child.signalCode === null;
  const deadline = setTimeout(() => {
    if (!running()) return;
    console.warn(`[collector] ${source} timed out after ${timeoutMs}ms`);
    stop("SIGTERM");
  }, timeoutMs);

  function stop(signal) {
    if (escalation || !running()) return;
    clearTimeout(deadline);
    child.kill(signal);
    escalation = setTimeout(() => {
      // child.killed only confirms signal delivery, not process termination.
      if (!running()) return;
      console.warn(`[collector] ${source} still running after ${graceMs}ms grace, sending SIGKILL`);
      child.kill("SIGKILL");
    }, graceMs);
  }

  child.on("error", error => console.error(`[collector] ${source} failed: ${error.message}`));
  const closed = new Promise(resolve => {
    child.once("close", (code, signal) => {
      clearTimeout(deadline);
      clearTimeout(escalation);
      // Leave stale PID locks to the next acquirer, which checks ownership.
      resolve({ code, signal });
    });
  });
  return { stop, closed };
}
