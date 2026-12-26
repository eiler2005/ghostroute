const DAY = 86_400_000;

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function reference(sample, history, field) {
  const days = new Map();
  for (const row of history) {
    if (!row.eligible || !Number.isFinite(row[field]) || row.policy !== sample.policy ||
        row.collector !== sample.collector) continue;
    const age = sample.end - row.end;
    const day = Math.round(age / DAY), distance = Math.abs(age - day * DAY);
    if (day < 1 || day > 7 || distance > 15 * 60_000) continue;
    if (!days.has(day) || distance < days.get(day).distance) days.set(day, { row, distance });
  }
  return [...days.values()].map(item => item.row);
}

export function processingSlow(sample, history) {
  if (!sample.eligible || !Number.isFinite(sample.processingMs)) return false;
  const peers = reference(sample, history, "processingMs");
  return peers.length >= 3 && sample.processingMs > median(peers.map(p => p.processingMs)) + 1000;
}

export function advanceDrop(previous, sample, history, field) {
  // A sliding window may contain eight of the same nine polls. Only an
  // independent window may confirm a decline or clear an existing alert.
  if (previous?.severity && sample.start < previous.lastEnd) return previous;
  const held = ["confirmed", "recovering"].includes(previous?.state);
  const peers = sample.eligible && Number.isFinite(sample[field]) ? reference(sample, history, field) : [];
  if (peers.length < 3) {
    if (previous?.severity) return previous;
    return { state: "insufficient", severity: null, baseline: null, drop: null, shifted: false, lastEnd: null,
      direction: "unknown", firstSeen: null, lastSeen: null };
  }
  const baseline = median(peers.map(p => p[field]));
  const drop = baseline - sample[field];
  const shifted = ["udpShare", "infrastructureShare"].some(key =>
    Math.abs(sample[key] - median(peers.map(row => row[key]))) >= 20);
  const direction = Math.abs(drop) < 1 ? "stable" : drop < 0 ? "improving" : "declining";
  const info = { baseline, drop, shifted, lastEnd: sample.end, direction };
  if (drop >= 10) {
    const confirmed = held || previous?.state === "provisional";
    const severity = drop >= 20 || (held && previous.severity === "critical") ? "critical" : "warning";
    return { ...info, state: confirmed ? "confirmed" : "provisional", severity,
      direction: confirmed ? "regression" : direction,
      firstSeen: confirmed ? previous.firstSeen ?? previous.lastEnd : sample.end, lastSeen: sample.end };
  }
  const recovering = held && previous.state !== "recovering";
  return { ...info, state: recovering ? "recovering" : held ? "recovered" : "normal",
    severity: recovering ? previous.severity : null,
    firstSeen: held ? previous.firstSeen ?? null : null, lastSeen: held ? previous.lastSeen ?? null : null };
}
