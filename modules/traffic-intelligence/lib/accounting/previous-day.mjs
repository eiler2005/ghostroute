import { matchesObservedFlowSample } from "../traffic-coverage.mjs";
import { hasConnectionHost, qualifiedName, streamProof } from "../traffic-name-evidence.mjs";
import { mskWindowBounds } from "./time/window.mjs";

const HOUR = 3600000;

function canonical(ts) {
  return typeof ts === "string" && Number.isFinite(Date.parse(ts)) && new Date(ts).toISOString() === ts;
}

function priorProof(row, links, start, group) {
  try {
    const sample = JSON.parse(row.evidence_json)?.sample;
    if (sample?.sample_id !== row.sample_id || !matchesObservedFlowSample(row, sample) ||
        !canonical(sample.interval_start_utc) || sample.interval_start_utc < start ||
        sample.interval_start_utc >= sample.ts) return false;
    group.intervalStart ??= sample.interval_start_utc;
    if (group.intervalStart !== sample.interval_start_utc) return false;
    const link = links.get(row.dns_link_id);
    if (row.destination_kind === "ip") {
      return row.destination === sample.remote_ip && !row.dns_qname && !row.connection_host && !row.sni &&
        (!row.dns_link_id || (sample.name_source === "shared" && link?.domain === "" &&
          link.client_ip === row.client_ip && link.destination_ip === row.destination_ip &&
          link.flow_event_ts_utc === row.event_ts_utc));
    }
    if (hasConnectionHost(row)) return !row.dns_link_id && streamProof(sample, "flow_host", row.connection_host);
    return row.destination === row.dns_qname && !row.sni && qualifiedName(row, sample, link, new Map());
  } catch {
    return false;
  }
}

// Only missing, complete polls can cross midnight. Never rebuild a partial
// group from two observations with potentially different connection keys.
export function previousDayFlows(db, collectedAt, payload) {
  if (!payload.previous_day) return [];
  const exists = db.prepare("select 1 from traffic_facts where fact_id = ?");
  return verifiedPreviousDayFlows(collectedAt, payload, (start, day) =>
    new Set(db.prepare(`select distinct event_ts_utc from traffic_facts
      where coalesce(nullif(event_ts_utc, ''), collected_at) >= ?
        and coalesce(nullif(event_ts_utc, ''), collected_at) < ? and evidence_level='flow_sample'`)
      .all(start, day).map(row => row.event_ts_utc)), id => exists.get(id));
}

// The isolated worker has no SQLite connection. Its own slot ledger checks
// occupancy after this same proof and before adding any prior-day bytes.
export function verifiedPreviousDayFlows(collectedAt, payload, occupiedTimes, hasFact) {
  const prior = payload.previous_day;
  if (!prior || payload.schema_version !== 3 || payload.source?.period !== "today" ||
      payload.source.source_report !== "traffic-evidence" || !canonical(collectedAt) ||
      !Array.isArray(prior.traffic_facts) || !Array.isArray(prior.flow_poll_counts) ||
      prior.flow_poll_counts.length > 9 || prior.traffic_facts.length > 9 * 2400) return [];
  const day = mskWindowBounds("today", collectedAt).startUtc;
  const start = prior.start_ts_utc;
  if (payload.window?.start_ts_utc !== day || Date.parse(collectedAt) - Date.parse(day) >= HOUR ||
      !canonical(start) || start >= day || Date.parse(day) - Date.parse(start) > HOUR) return [];

  if (!Array.isArray(prior.dns_links) || prior.dns_links.length > prior.traffic_facts.length) return [];
  const links = new Map(prior.dns_links.map(link => [link?.id, link]));
  if (links.size !== prior.dns_links.length || links.has(undefined) || links.has("")) return [];
  const occupied = occupiedTimes?.(start, day);
  const groups = new Map();
  for (const receipt of prior.flow_poll_counts) {
    const ts = receipt?.ts;
    if (!canonical(ts) || ts < start || ts >= day || groups.has(ts) ||
        !Number.isInteger(receipt.facts) || receipt.facts < 1 || receipt.facts > 2400) return [];
    groups.set(ts, { count: receipt.facts, supplied: 0, rows: [] });
  }
  const ids = new Set((payload.traffic_facts || []).map(row => row.fact_id));
  const samples = new Set((payload.traffic_facts || []).map(row => row.sample_id));
  for (const row of prior.traffic_facts) {
    const group = groups.get(row?.event_ts_utc);
    if (!group || typeof row.fact_id !== "string" || !row.fact_id || typeof row.sample_id !== "string" ||
        !row.sample_id || ids.has(row.fact_id) || samples.has(row.sample_id)) return [];
    group.supplied++;
    ids.add(row.fact_id);
    samples.add(row.sample_id);
    if (occupied?.has(row.event_ts_utc)) continue;
    if (row.evidence_level !== "flow_sample" ||
        row.channel !== "Home Wi-Fi/LAN" || row.measurement_kind !== "flow_sample" ||
        row.measurement_scope || row.accounting_bucket || row.measurement_role !== "volume" ||
        !["ip", "domain"].includes(row.destination_kind) ||
        (row.event_ts && row.event_ts !== row.event_ts_utc) ||
        !priorProof(row, links, start, group) || hasFact?.(row.fact_id)) continue;
    group.rows.push(row);
  }
  return [...groups.values()].flatMap(({ count, supplied, rows }) => supplied === count && rows.length === count ? rows : []);
}
