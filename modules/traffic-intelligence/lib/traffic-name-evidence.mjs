import { createHash } from "node:crypto";
import { isIP } from "node:net";

export function validName(value) {
  return typeof value === "string" && value.length <= 254 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]\.?$/i.test(value);
}

const canonical = value => typeof value === "string" ? value.trim().toLowerCase().replace(/\.$/, "") : "";

export function hasConnectionHost(row) {
  return row?.destination_confidence === "connection_host" && row.destination_kind === "domain" &&
    row.dns_status === "no_match" && !row.dns_qname && validName(row.connection_host) &&
    canonical(row.destination) === canonical(row.connection_host) &&
    (!row.sni || canonical(row.sni) === canonical(row.connection_host));
}

// Select the source on an admitted fact. Evidence checks for release still
// require the original sample and link. An app hint can never supply a name.
export function observedDestination(row) {
  if (row?.destination_kind !== "domain") return null;
  // Keep the DNS evidence contract. The app catalog has stricter hostname syntax.
  if (row.dns_qname && !isIP(row.dns_qname) && ["exact", "approximate_ts"].includes(row.dns_status)) return "dns";
  return hasConnectionHost(row) ? "host" : null;
}

export function indexTrafficNames(links, answers) {
  const byLinkId = new Map(links.map(link => [link.id, link]));
  const byAnswerId = new Map(answers.map(answer => [answer.id, answer]));
  if (byLinkId.size !== links.length || byAnswerId.size !== answers.length) return null;
  const byPeer = new Map();
  for (const answer of byAnswerId.values()) {
    if (answer.qtype !== "A" || answer.event_type !== "answer" || answer.status !== "ok" ||
        !["source_seconds", "source_timestamp"].includes(answer.ts_source)) continue;
    const key = JSON.stringify([answer.client_ip, answer.answer_ip]);
    if (!byPeer.has(key)) byPeer.set(key, []);
    byPeer.get(key).push(answer);
  }
  return { byLinkId, byAnswerId, byPeer };
}

function timestamp(value) {
  return typeof value === "string" && value.endsWith("Z") ? Date.parse(value) : NaN;
}

export function streamProof(sample, source, name) {
  const birth = timestamp(sample.connection_start_utc);
  const observed = timestamp(sample.name_observed_utc);
  const end = timestamp(sample.ts);
  return sample.connections === 1 && sample.client_ip && /^[a-f0-9]{16}$/.test(sample.stream_key) &&
    ["conntrack_event_delta", "conntrack_connection_delta"].includes(sample.source) &&
    sample.name_source === source && name && sample.connection_name === name && !isIP(name) &&
    birth <= end && observed <= end && (source === "flow_host" ? Math.abs(birth - observed) <= 3000 :
      birth >= observed && birth - observed <= 600_000);
}

function matchesLink(row, sample, link) {
  return sample.connections === 1 && sample.name_source !== "invalid" &&
    (!sample.stream_key || (sample.connection_start_utc && /^[a-f0-9]{16}$/.test(sample.stream_key))) &&
    link && row.client_ip && link.client_ip === row.client_ip && link.client_key === row.client_key &&
    link.dns_answer_ip === row.destination_ip && link.destination_ip === row.destination_ip &&
    link.protocol === row.protocol && String(link.destination_port) === String(row.destination_port) &&
    link.flow_event_ts_utc === row.event_ts_utc && link.confidence === row.dns_link_confidence;
}

export function qualifiedName(row, sample, link, answers) {
  if (!matchesLink(row, sample, link) || sample.name_source === "shared" ||
      !row.dns_qname || row.destination_kind !== "domain" || isIP(row.dns_qname) ||
      (sample.connection_name && sample.connection_name !== row.dns_qname) ||
      link.domain !== row.dns_qname) return false;
  const proof = JSON.parse(link.evidence_json);
  let answer = answers.get(proof.dns_query?.id);
  if (answer && answer.qtype !== "A") return false;
  if (!answer && proof.dns_query?.source === "connection_registry" && link.link_type === "connection_start" &&
      streamProof(sample, "dns_answer", row.dns_qname) && proof.dns_query.ts === sample.name_observed_utc) {
    // The pinned descriptor remains with this single delta after DNS retention.
    answer = proof.dns_query;
  }
  if (proof.sample_id !== row.sample_id || !answer || answer.status !== "ok" || answer.event_type !== "answer" ||
      !["source_seconds", "source_timestamp"].includes(answer.ts_source) ||
      answer.domain !== row.dns_qname || answer.client_ip !== row.client_ip ||
      answer.answer_ip !== row.destination_ip || answer.ts !== link.dns_event_ts_utc) return false;
  const flow = timestamp(sample.ts);
  const dns = timestamp(answer.ts);
  if (sample.connection_start_utc && !(dns <= timestamp(sample.connection_start_utc) &&
      timestamp(sample.connection_start_utc) <= flow)) return false;
  if (link.link_type === "exact_client_ip") {
    return row.dns_status === "exact" && link.confidence === "high" && dns <= flow && flow - dns <= 600_000;
  }
  const start = timestamp(sample.connection_start_utc);
  return link.link_type === "connection_start" && row.dns_status === "approximate_ts" &&
    link.confidence === "medium" && sample.connections === 1 && proof.connection_start_utc === sample.connection_start_utc &&
    dns <= start && start - dns <= 600_000 && start <= flow &&
    (flow - start <= 3_600_000 || streamProof(sample, "dns_answer", row.dns_qname) ||
     streamProof(sample, "flow_host", row.dns_qname));
}

function retainedConsensus(sample, domains, proof, link, start, names) {
  const value = sample.candidate_descriptor;
  if (typeof value !== "string" || value.length > 384 || start % 1000 !== 0 ||
      proof.connection_start_utc !== sample.connection_start_utc || link.domain ||
      [...names].some(name => !domains.includes(name))) return false;
  const payload = ["shared-v1", sample.client_ip, sample.remote_ip, sample.remote_port,
    sample.proto, sample.stream_key, start / 1000, value].join("|");
  if (createHash("sha256").update(payload).digest("hex") !== sample.candidate_digest) return false;
  const entries = value.split(",");
  if (entries.length !== domains.length) return false;
  let latest = -Infinity;
  for (const [i, entry] of entries.entries()) {
    const [age, name] = entry.split(":", 2);
    if (!/^(0|[1-9]\d{0,2})$/.test(age) || Number(age) > 600 || !name || name !== domains[i] ||
        entry !== `${age}:${name}` || (i && name <= domains[i-1])) return false;
    latest = Math.max(latest, start - Number(age) * 1000);
  }
  const answer = proof.dns_query;
  return answer?.source === "connection_registry" && answer.client_ip === sample.client_ip &&
    answer.answer_ip === sample.remote_ip && timestamp(answer.ts) === latest && answer.ts === link.dns_event_ts_utc &&
    entries.includes(`${(start - latest) / 1000}:${answer.domain}`);
}

// A shared address can identify an app only through the complete set of
// answers available to this client at connection start (or a legacy poll).
export function qualifiedConsensus(row, sample, link, byPeer) {
  const domains = row.dns_candidate_domains;
  if (!Array.isArray(domains) || domains.length < 2 || domains.length > 32 ||
      !matchesLink(row, sample, link) || link.link_type !== "shared_answer" || link.confidence !== "low" ||
      row.dns_qname || row.destination_kind !== "ip" || row.destination !== row.destination_ip) return false;
  const proof = JSON.parse(link.evidence_json);
  if (proof.sample_id !== row.sample_id || JSON.stringify(proof.candidate_domains) !== JSON.stringify(domains)) return false;
  const flow = timestamp(sample.ts);
  const start = sample.connection_start_utc ? timestamp(sample.connection_start_utc) : flow;
  if (!(start <= flow)) return false;
  const names = new Set();
  let linked = false;
  for (const answer of byPeer.get(JSON.stringify([row.client_ip, row.destination_ip])) ?? []) {
    const age = start - timestamp(answer.ts);
    if (!(age >= 0 && age <= 600_000)) continue;
    if (answer.id === proof.dns_query?.id && answer.ts === link.dns_event_ts_utc) linked = true;
    names.add(answer.domain);
  }
  if (sample.name_source === "shared") {
    if (!sample.stream_key) return false;
    if (Object.hasOwn(sample, "candidate_descriptor")) {
      return retainedConsensus(sample, domains, proof, link, start, names);
    }
    if (createHash("sha256").update(domains.join("\n")).digest("hex") !== sample.candidate_digest) return false;
  } else if (sample.name_source || flow - start > 3_600_000) return false;
  return linked && JSON.stringify([...names].sort()) === JSON.stringify(domains);
}
