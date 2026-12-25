import { classifyAppFamily } from "../app-family.mjs";
import { hasConnectionHost } from "../traffic-name-evidence.mjs";

export const APP_EVIDENCE_TABLES = [
  "client_destination_traffic_5min", "client_destination_traffic_hourly", "client_destination_traffic_daily",
  "client_destination_traffic_weekly", "client_destination_traffic_monthly", "client_destination_by_lane",
];

const metrics = ["bytes", "via_vps_bytes", "direct_bytes", "unknown_bytes", "flows"];

// A single IP bucket can contain several applications AND unlabelled traffic.
// Store only the parts that would lose their source in a destination rollup.
// Ordinary domain and IP rows, including old databases, need no extra data.
export function addAppEvidence(target, row) {
  function add(app, counts, latest) {
    const key = JSON.stringify([app.app_source, app.app_family]);
    const parts = target.app_parts ??= {};
    const part = parts[key] ??= { app, latest };
    for (const field of metrics) part[field] = (part[field] || 0) + (counts[field] ?? (field === "flows" ? 1 : 0));
    if (latest > part.latest) part.latest = latest;
  }
  const raw = row.raw;
  if (raw?.evidence_level === "flow_sample") {
    if (raw.dns_status === "approximate_ts" && raw.dns_link_confidence === "medium" && raw.dns_qname) {
      const app = classifyAppFamily({dns_qname: raw.dns_qname, sni: raw.sni});
      add({ ...app, app_source: "dns_linked" }, row, row.last_seen);
    } else if (raw.connection_host || raw.dns_candidate_domains?.length) {
      const app = classifyAppFamily(raw);
      if (app.app_source === "dns_consensus" || hasConnectionHost(raw)) {
        add({ ...app, app_source: raw.connection_host ? "connection_host" : "dns_consensus" }, row, row.last_seen);
      }
    }
  }
  if (row.app_evidence_json) {
    for (const part of Object.values(JSON.parse(row.app_evidence_json))) add(part.app, part, part.latest);
  }
  if (row.app_groups && row.app_groups !== "[]") {
    for (const parts of JSON.parse(row.app_groups)) {
      for (const part of Object.values(parts)) add(part.app, part, part.latest);
    }
  }
  if (row.app_parts) {
    for (const part of Object.values(row.app_parts)) add(part.app, part, part.latest);
  }
}

// Split only for display. The source total and route sums stay unchanged.
export function splitAppEvidence(row) {
  if (row.app_groups && row.app_groups !== "[]") {
    const { app_groups, ...counts } = row;
    addAppEvidence(counts, { app_groups });
    row = counts;
  }
  if (!row.app_parts) return [row];
  const { app_parts, ...remainder } = row;
  const result = [];
  for (const { app, latest, ...counts } of Object.values(app_parts)) {
    const part = { ...remainder, ...app, ...counts, total_bytes: counts.bytes, last_seen_utc: latest,
      attribution_source: app.app_source, dns_qname: "", sni: "", app_evidence: app };
    const name = row.destination_key || row.destination;
    if (app.app_source === "connection_host") {
      part.connection_host = name;
      part.dns_status = "no_match";
    } else if (app.app_source === "dns_linked") {
      part.dns_qname = name;
      part.dns_status = "approximate_ts";
      part.dns_link_confidence = "medium";
    } else {
      part.dns_status = "shared";
    }
    result.push(part);
    for (const field of metrics) {
      remainder[field] -= counts[field];
      if (remainder[field] < 0) return [row];
    }
  }
  if (remainder.bytes > 0) result.push({ ...remainder, total_bytes: remainder.bytes });
  return result;
}
