import { toMskKey } from "./time/window.mjs";

function routeFromCounters(row) {
  const vps = row.via_vps_bytes;
  const direct = row.direct_bytes;
  if (vps > 0 && direct > 0) return "Mixed";
  if (vps > 0) return "VPS";
  if (direct > 0) return "Direct";
  return row.route || "Unknown";
}

// The first reading is a snapshot. All following readings advance the baseline,
// including a reset that contributes no positive delta of its own.
export function clientActivityByHour(rows) {
  const byCollected = new Map();
  for (const sample of rows) {
    const saved = byCollected.get(sample.collected_at);
    if (!saved || Number(sample.total_bytes || 0) > Number(saved.total_bytes || 0)) byCollected.set(sample.collected_at, sample);
  }
  const ordered = [...byCollected.values()].sort((a, b) => Date.parse(a.collected_at) - Date.parse(b.collected_at));
  const byHour = new Map();
  let previous = null;
  for (const sample of ordered) {
    const first = !previous;
    const dTotal = first ? sample.total_bytes : Math.max(0, Number(sample.total_bytes || 0) - Number(previous.total_bytes || 0));
    const dVps = first ? sample.via_vps_bytes : Math.max(0, Number(sample.via_vps_bytes || 0) - Number(previous.via_vps_bytes || 0));
    const dDirect = first ? sample.direct_bytes : Math.max(0, Number(sample.direct_bytes || 0) - Number(previous.direct_bytes || 0));
    previous = sample;
    if (dTotal <= 0 && dVps <= 0 && dDirect <= 0) continue;
    const key = Number.isFinite(Date.parse(sample.collected_at)) ?
      `${toMskKey(sample.collected_at, "hour")}:00:00+03:00` : sample.collected_at.slice(0, 13);
    const current = byHour.get(key) || {
      hour_key: key, bytes: 0, via_vps_bytes: 0, direct_bytes: 0, samples: 0,
      mode: first ? "snapshot" : "delta", channel: sample.channel, route: sample.route,
      confidence: sample.confidence, latest_collected_at: sample.collected_at,
    };
    current.bytes += dTotal;
    current.via_vps_bytes += dVps;
    current.direct_bytes += dDirect;
    current.samples += 1;
    current.latest_collected_at = sample.collected_at;
    if (!first) current.mode = "delta";
    current.route = routeFromCounters(current);
    byHour.set(key, current);
  }
  return [...byHour.values()].sort((a, b) => String(a.hour_key).localeCompare(String(b.hour_key)));
}
