const lanes = ["Home Wi-Fi/LAN", "A/Home Reality", "Channel B", "Channel C", "Channel D",
  "Channel anyT", "Channel Snell", "Channel Amn", "Channel M"];
const transport = new Set(["A", "B", "C", "M"]);

export function recordChannelObservations(db, payload, collectedAt) {
  const put = db.prepare(`insert or ignore into channel_observations
    (channel, observed_at, status, interval_start, bytes_up, bytes_down) values (?, ?, ?, ?, ?, ?)`);
  for (const row of payload.coverage?.channel_observations || []) {
    const name = row.channel === "A" ? "A/Home Reality" : "Channel " + row.channel;
    const sampled = transport.has(row.channel);
    const allowed = sampled ? ["sampled", "listening", "baseline", "unavailable"] : ["available", "inactive", "unavailable"];
    const at = Date.parse(row.ts);
    if (!lanes.includes(name) || !allowed.includes(row.status) || !Number.isFinite(at) ||
        at > Date.parse(collectedAt) + 60000) continue;
    const start = Date.parse(row.start);
    const measured = sampled && row.status === "sampled" && start < at && at - start <= 420000 &&
      [row.bytes_up, row.bytes_down].every(value => Number.isSafeInteger(value) && value >= 0);
    put.run(name, new Date(at).toISOString(), row.status, measured ? new Date(start).toISOString() : null,
      measured ? row.bytes_up : null, measured ? row.bytes_down : null);
  }
  db.prepare("delete from channel_observations where observed_at < ?")
    .run(new Date(Date.parse(collectedAt) - 35 * 86400000).toISOString());
}

export function channelCoverage(db, bounds, traffic) {
  // The numerator in the client chart is always the exact prepared period.
  // Wire samples never create synthetic clients or enter that denominator.
  const measured = new Map(traffic.map(r => [r.channel, r.bytes]));
  const polls = db.prepare(`select channel, observed_at, status, interval_start, bytes_up, bytes_down
    from channel_observations where observed_at >= ? and observed_at <= ? order by observed_at`)
    .all(bounds.startUtc, bounds.endUtc);
  const info = new Map();
  for (const row of polls) {
    const state = info.get(row.channel) || { transportBytes: null, gaps: 0 };
    if (row.status === "unavailable" || (state.last && Date.parse(row.observed_at) - Date.parse(state.last) > 420000)) {
      state.gaps++;
    }
    state.last = row.observed_at;
    state.status = row.status;
    if (row.interval_start && row.interval_start >= bounds.startUtc) {
      state.transportBytes = (state.transportBytes ?? 0) + row.bytes_up + row.bytes_down;
    }
    info.set(row.channel, state);
  }
  return lanes.map(channel => {
    const poll = info.get(channel);
    const bytes = measured.get(channel) ?? null;
    const stale = poll && Date.parse(bounds.endUtc) - Date.parse(poll.last) > 1200000;
    const status = stale ? "stale" : poll?.status ?? (bytes > 0 ? "observed" : "missing");
    return { channel, bytes, status, last: poll?.last ?? null, gaps: poll?.gaps ?? 0,
      transportBytes: poll?.transportBytes ?? null };
  });
}
