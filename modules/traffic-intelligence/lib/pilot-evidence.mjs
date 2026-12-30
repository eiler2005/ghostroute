// RAM-only evidence is untrusted. Never turn an address or provider label into a name.
import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import { validName } from "./traffic-name-evidence.mjs";

function check(ok) {
  if (!ok) throw new Error("invalid pilot evidence");
}
const uint = s => {
  check(/^(0|[1-9]\d{0,10})$/.test(s));
  return Number(s);
};
const canonical = s => s.toLowerCase().replace(/\.$/, "");
const cycle = ["udp", "tcp", "dns", "udp", "tcp"];
export const phase = (first, epoch, interleaved = false, paired = false) =>
  paired ? ((epoch - first) / 300 % 2 ? "tcp" : "dns") : interleaved ?
  cycle[(epoch - first) / 300 % cycle.length] : epoch < first + 3600 ? "dns" : epoch < first + 10800 ? "udp" : "tcp";

function dnsReceipt(text, lines, epoch, paired) {
  const values = text.split(" ");
  check(values.length === (paired ? 9 : 7) && values[0] === "D" && uint(values[1]) === epoch);
  const reason = values[2];
  const [count, min_ram_kib, peak_rss_kib, max_iowait_pct, entry_ram_kib, exit_ram_kib] = values.slice(3).map(uint);
  check(reason !== "ok" && count <= 8192 && /^[a-z_]{1,40}$/.test(reason) && (reason === "complete" || !count));
  const records = new Map();
  for (let i = 0; i < count; i++) {
    const parts = lines.pop().split("|");
    const [ts, client, dest, host, ttl] = parts;
    check(parts.length === 5 && uint(ts) >= epoch && uint(ts) < epoch + 300 && isIPv4(client) &&
      isIPv4(dest) && validName(host) && uint(ttl) <= 600);
    const peer = client + "|" + dest;
    if (!records.has(peer)) records.set(peer, []);
    records.get(peer).push({ at: uint(ts), ttl: uint(ttl), host: canonical(host) });
  }
  return { status: reason === "complete" ? "complete" : "skipped", reason, records, count,
    min_ram_kib, peak_rss_kib, max_iowait_pct, ...(paired ? { entry_ram_kib, exit_ram_kib } : {}) };
}

function hostReceipt(text, epoch, protocol) {
  const row = JSON.parse(text);
  check(row.version === 1 && row.epoch === epoch && ["complete", "skipped", "stopped"].includes(row.status) &&
    typeof row.reason === "string" && /^[a-z_]{1,40}$/.test(row.reason) && Number.isSafeInteger(row.starts) &&
    row.starts >= 0 && Array.isArray(row.records) && row.records.length <= Math.min(row.starts, 512) &&
    (row.status === "complete" ? row.reason === "ok" : !["ok", "complete"].includes(row.reason) && row.records.length === 0));
  const records = new Map();
  for (const rec of row.records) {
    check(typeof rec.key === "string" && /^[0-9a-f]{16}$/.test(rec.key) && typeof rec.proof === "string" &&
      /^[0-9a-f]{64}$/.test(rec.proof) && !records.has(rec.key) && validName(rec.host) &&
      !rec.conflict && !rec.ech && Number.isSafeInteger(rec.born) && Number.isSafeInteger(rec.at) &&
      [rec.at, rec.born].every(t => t >= epoch && t < epoch + 300) && Math.abs(rec.at - rec.born) <= 3 &&
      (protocol === "udp" ? rec.source === "quic" : ["tls", "both"].includes(rec.source)));
    records.set(rec.key, rec);
  }
  return { ...row, count: records.size, records };
}

export function parseEnvelope(text, first, interleaved = false, slots = 60, paired = false) {
  check(!paired || (interleaved && slots === 288));
  check(slots === 60 || (slots === 288 && interleaved));
  check(Number.isSafeInteger(first) && first % 300 === 60 && Buffer.byteLength(text) <= 1048576 && text.endsWith("\n"));
  const lines = text.slice(0, -1).split("\n").reverse(), result = new Map();
  check(lines.pop() === (paired ? "names-v4 " : slots === 288 ? "names-v3 " : interleaved ? "names-v2 " : "names-v1 ") + first);
  while (lines.length) {
    const fields = lines.pop().split(" ");
    check(result.size < 3 && fields.length === (paired ? 6 : 5) && fields[0] === "@");
    const [epoch, facts, capped, dropped, stable] = fields.slice(1).map(uint);
    check(!paired || stable === 0 || stable === 1);
    check(epoch >= first && epoch < first + slots * 300 && epoch % 300 === 60 && !result.has(epoch));
    const mode = phase(first, epoch, interleaved, paired);
    const line = lines.pop();
    const item = mode === "dns" ? dnsReceipt(line, lines, epoch, paired) : hostReceipt(line, epoch, mode);
    check([item.min_ram_kib, item.peak_rss_kib, item.max_iowait_pct, item.entry_ram_kib, item.exit_ram_kib].every(n =>
      n === undefined || (Number.isSafeInteger(n) && n >= 0 && n <= 2 ** 31)));
    result.set(epoch, { ...item, epoch, mode, facts, capped, dropped, ...(paired ? { stable: stable === 1 } : {}) });
  }
  return result;
}

// Keep the comparison denominator and actual admission criteria identical.
export function ineligibleReason(row, sample, epoch, duplicate = false) {
  const born = Date.parse(sample?.connection_start_utc) / 1000;
  if (!Number.isSafeInteger(born)) return "no_valid_birth_bytes";
  if (born < epoch) return "prior_interval_birth_bytes";
  if (born >= epoch + 300) return "no_valid_birth_bytes";
  if (duplicate || !row.client_key || !isIPv4(row.client_ip) || !isIPv4(row.destination_ip) ||
    sample.connections !== 1 || !/^[a-f0-9]{16}$/.test(sample.stream_key) ||
    !["conntrack_event_delta", "conntrack_connection_delta"].includes(sample.source))
    return "no_single_stream_bytes";
  if (sample.name_source || sample.connection_name || row.dns_status !== "no_match" ||
    row.destination_kind !== "ip" || row.dns_link_id || row.sni || row.connection_host ||
    row.dns_qname || row.dns_candidate_domains?.length) return "rejected_name_evidence_bytes";
  return null;
}

export function lookupEvidence(item, row, sample, full, answers = [], paired = false) {
  if (!item || item.status !== "complete" || item.capped || item.dropped ||
      ineligibleReason(row, sample, item.epoch)) return null;
  const born = Date.parse(sample.connection_start_utc) / 1000;
  let name;
  if (item.mode === "dns") {
    const rows = item.records.get(row.client_ip + "|" + row.destination_ip) ?? [];
    const recent = rows.filter(r => r.at <= born && born - r.at <= 600);
    if (!recent.some(r => born < r.at + r.ttl) || new Set(recent.map(r => r.host)).size !== 1) return null;
    name = recent[0].host;
  } else {
    const mail = paired && item.mode === "tcp" && String(row.destination_port) === "993";
    if (row.protocol !== item.mode || (item.mode === "udp" && !full) ||
        (!mail && String(row.destination_port) !== "443")) return null;
    const record = item.records.get(sample.stream_key);
    if (!record || record.born !== born || (mail && record.source !== "tls")) return null;
    const proof = createHash("sha256").update([row.client_ip, row.destination_ip, row.destination_port,
      row.protocol, sample.stream_key, born].join("|")).digest("hex");
    if (record.proof !== proof) return null;
    name = canonical(record.host);
  }
  for (const answer of answers) {
    const age = born - Date.parse(answer.ts) / 1000;
    if (age >= 0 && age <= 600 && (!validName(answer.domain) || canonical(answer.domain) !== name)) return null;
  }
  return name;
}
