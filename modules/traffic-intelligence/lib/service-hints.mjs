import { isIPv4 } from "node:net";

// Service estimates are anonymous subsets of *unnamed* verified samples.
// They cannot provide an application, a DNS link or a release numerator.
const empty = () => ({ uploadBytes: 0, downloadBytes: 0 });
const buckets = () => ({ mailRepeated: empty(), mailSingle: empty(), sharedUdp: empty() });
const volume = x => x.uploadBytes + x.downloadBytes;
const utc = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;

function add(to, from) {
  to.uploadBytes += from.uploadBytes;
  to.downloadBytes += from.downloadBytes;
}

function nonLocal(ip) {
  if (!isIPv4(ip)) return false;
  const [a,b] = ip.split(".").map(Number);
  return a !== 0 && a !== 10 && a !== 127 && a < 224 &&
    !(a === 100 && b >= 64 && b < 128) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b < 32) && !(a === 192 && b === 168) &&
    !(a === 198 && (b === 18 || b === 19));
}

function candidate(row) {
  if (row.evidence_level !== "flow_sample" || row.traffic_class !== "client" ||
      row.destination_kind !== "ip" || row.destination !== row.destination_ip ||
      row.dns_status !== "no_match" || row.dns_link_id || row.dns_answer_ip ||
      row.dns_qname || row.sni || row.connection_host || row.dns_candidate_domains?.length ||
      !row.client_key || !isIPv4(row.client_ip) || row.client_ip === row.destination_ip ||
      !nonLocal(row.destination_ip)) return false;
  const port = String(row.destination_port);
  return row.protocol === "tcp" ? port === "993" :
    row.protocol === "udp" && /^\d{5}$/.test(port) && Number(port) >= 49152 && Number(port) <= 65535;
}

// The input index already limits replies to successful A records with source
// timestamps. No resolver queries, address catalog or cross-poll client cache.
function mailIndex(addresses, byPeer) {
  const result = new Map();
  if (!addresses.size) return result;
  for (const list of byPeer.values()) {
    for (const answer of list) {
      const ip = answer.answer_ip;
      if (!addresses.has(ip) || !isIPv4(answer.client_ip) || !utc.test(answer.ts)) continue;
      const stamp = Date.parse(answer.ts);
      if (!Number.isSafeInteger(stamp)) continue;
      if (!result.has(ip)) result.set(ip, { exact: new Set(), other: new Set() });
      const name = typeof answer.domain === "string" && answer.domain.toLowerCase().replace(/\.$/, "");
      result.get(ip)[name === "imap.mail.ru" ? "exact" : "other"].add(stamp);
    }
  }
  for (const history of result.values()) {
    for (const k of ["exact", "other"]) history[k] = [...history[k]].sort((a,b) => a-b);
  }
  return result;
}

// Binary search keeps duplicate resolver answers from multiplying replay cost.
function before(times, cutoff) {
  let lo = 0, hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] < cutoff) lo = mid + 1;
    else hi = mid;
  }
  return times[lo - 1];
}

const startOfSecond = stamp => Math.floor(stamp / 1000) * 1000;

export function serviceObserver(rows, byPeer) {
  // Check original facts too. Coverage normalizes weak evidence to IP-only.
  const allowed = new Set(), addresses = new Set(), polls = new Map();
  for (const row of rows) {
    if (!candidate(row)) continue;
    allowed.add(row.sample_id);
    if (row.protocol === "tcp") addresses.add(row.destination_ip);
  }
  const history = mailIndex(addresses, byPeer);
  return {
    // Called only for a paired, single, unnamed stream with a witnessed birth.
    observe(row, sample, time) {
      if (!allowed.has(row.sample_id) || !utc.test(sample.connection_start_utc) ||
          sample.name_source || sample.connection_name ||
          sample.name_observed_utc || sample.candidate_digest || sample.candidate_descriptor ||
          sample.sni || sample.connection_host) return;
      if (!polls.has(time)) polls.set(time, { sums: buckets(), peers: new Map() });
      const { sums, peers } = polls.get(time);
      const delta = { uploadBytes: row.bytes_up, downloadBytes: row.bytes_down };
      if (row.protocol === "tcp") {
        const ref = history.get(row.destination_ip);
        const birth = Date.parse(sample.connection_start_utc), earliest = birth - 600_000;
        // A conflicting answer through birth vetoes the estimate. Positive
        // evidence must predate the entire birth second, even for subsecond clocks.
        if (!ref || before(ref.other, birth + 1) >= earliest) return;
        const latest = before(ref.exact, startOfSecond(birth));
        if (!(latest >= earliest)) return;
        const repeated = before(ref.exact, startOfSecond(latest)) >= earliest;
        add(repeated ? sums.mailRepeated : sums.mailSingle, delta);
        return;
      }
      const key = row.destination_ip + ":" + row.destination_port;
      if (!peers.has(key)) peers.set(key, { clients: new Map(), ips: new Map(), totals: empty() });
      const peer = peers.get(key);
      // Do not turn client aliases or address changes into multiple devices.
      if ((peer.clients.has(row.client_key) && peer.clients.get(row.client_key) !== row.client_ip) ||
          (peer.ips.has(row.client_ip) && peer.ips.get(row.client_ip) !== row.client_key)) peer.ambiguous = true;
      peer.clients.set(row.client_key, row.client_ip);
      peer.ips.set(row.client_ip, row.client_key);
      add(peer.totals, delta);
    },
    finish(time) {
      const poll = polls.get(time);
      if (!poll) return buckets();
      for (const peer of poll.peers.values()) {
        if (!peer.ambiguous && peer.clients.size > 1) add(poll.sums.sharedUdp, peer.totals);
      }
      polls.delete(time);
      return poll.sums;
    },
  };
}

export function checkServiceHints(poll) {
  const hints = poll.serviceHints;
  if (hints === undefined) return;
  if (Object.keys(hints).length !== 3 || !poll.byTransport) throw new Error();
  const total = empty();
  for (const key of Object.keys(buckets())) {
    const v = hints[key];
    if (Object.keys(v).length !== 2 ||
        ![v.uploadBytes, v.downloadBytes].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error();
    add(total, v);
  }
  if (total.uploadBytes > poll.uploadBytes || total.downloadBytes > poll.downloadBytes ||
      volume(hints.mailRepeated) + volume(hints.mailSingle) > poll.byTransport.tcp.noNameAtStart ||
      volume(hints.sharedUdp) > poll.byTransport.udp.noNameAtStart) throw new Error();
}

export function serviceReport(polls, showNames) {
  const sums = buckets();
  const measured = polls.filter(poll => poll.serviceHints);
  if (!measured.length) return null;
  for (const poll of measured) {
    for (const key of Object.keys(sums)) add(sums[key], poll.serviceHints[key]);
  }
  for (const v of Object.values(sums)) v.bytes = volume(v);
  return { polls: measured.length, first: measured[0].time, last: measured.at(-1).time,
    ...(showNames && (sums.mailRepeated.bytes || sums.mailSingle.bytes) ? { mailService: "Mail.ru IMAP" } : {}),
    ...sums };
}
