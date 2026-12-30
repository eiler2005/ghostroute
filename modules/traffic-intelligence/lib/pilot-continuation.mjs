import { ineligibleReason, lookupEvidence } from "./pilot-evidence.mjs";
import { validName } from "./traffic-name-evidence.mjs";
import { resolveApplication } from "./app-family.mjs";
import { ratios, sumBytes } from "./release-quality/criteria.mjs";

const peerKey = row => JSON.stringify([row.client_ip, row.destination_ip]);
const tuple = (row, sample) => JSON.stringify([row.channel ?? null, row.client_key, row.client_ip,
  row.destination_ip, String(row.destination_port), row.protocol, sample.stream_key, sample.connection_start_utc]);
const clean = host => host.toLowerCase().replace(/\.$/, "");
const maxStreams = 1024;
const zeroes = { directNames: 0, directApps: 0, continuedNames: 0, continuedApps: 0,
  mailCandidateBytes: 0, mailConfirmedBytes: 0, recurringPeerBytes: 0 };

function agrees(answers, name, born, until) {
  return answers.every(a => {
    const at = Date.parse(a.ts) / 1000;
    return Number.isFinite(at) && (at < born - 600 || at > until ||
      (validName(a.domain) && clean(a.domain) === name));
  });
}

// Rebuild from up to three co-present handoffs. Never restore stream keys,
// endpoints or names from disk. Dropping the previous map invalidates gaps.
export function replayPairs(batches, answers, evidence, confirmed, previous, fresh, observer = []) {
  let prior = new Map(), peers = new Set(), last;
  for (const [epoch, observations] of [...batches].sort(([a],[b]) => a - b)) {
    const item = evidence.get(epoch), poll = confirmed.get(epoch);
    const point = fresh.get(epoch), saved = previous.get(epoch);
    if (point) Object.assign(point, zeroes);
    const primary = Array.isArray(observer) ? observer.filter(r => r?.epoch === epoch) : [];
    const primaryComplete = primary.length === 1 && primary[0].reason === "complete";
    const usable = item && item.epoch === epoch && !item.capped && !item.dropped &&
      item.facts === poll.facts && (point || saved?.reason === item.reason) &&
      (item.status === "complete" || (item.mode === "dns" && primaryComplete && item.reason === "no_refusal"));
    const next = new Map(), destinations = new Set();
    if (epoch !== last + 300) {
      prior.clear();
      peers.clear();
    }
    for (const { row, sample, full, duplicate } of observations) {
      const tcp = row.protocol === "tcp", port = String(row.destination_port);
      const mail = tcp && port === "993";
      if (point && !duplicate && mail) point.mailCandidateBytes += row.bytes;
      if (!duplicate && tcp && !mail && port !== "443") {
        const key = JSON.stringify([row.client_key, row.client_ip, row.destination_ip, port]);
        if (point && peers.has(key)) point.recurringPeerBytes += row.bytes;
        if (destinations.size < maxStreams) destinations.add(key);
      }
      const birth = Date.parse(sample.connection_start_utc) / 1000;
      const origin = birth - (birth - 60) % 300;
      if (ineligibleReason(row, sample, origin, duplicate)) continue;
      const eligible = origin === epoch && ((item?.mode ?? point?.mode) === "dns" ||
        (tcp && (port === "443" || mail)));
      if (point && eligible) point.eligibleBytes += row.bytes;
      if (!usable) continue;
      const key = tuple(row, sample), peer = peerKey(row);
      const standard = answers.get(peer) ?? [];
      const earlier = tcp && item.stable === true && origin < epoch && prior.get(key);
      const name = eligible ? lookupEvidence(item, row, sample, full, standard, true) : earlier?.name;
      if (!name || epoch - origin > 600 || epoch - birth >= 600 ||
          !agrees(standard, name, birth, epoch + 300)) continue;
      // A newer conflicting answer in the fallback stream also breaks continuity.
      if (item.mode === "dns" && (item.records.get(row.client_ip + "|" + row.destination_ip) ?? [])
        .some(a => a.at >= birth && a.host !== name)) continue;
      if (tcp && item.stable === true && next.size < maxStreams) next.set(key, { name });
      if (!point) continue;
      point.additionalNames += row.bytes;
      point[earlier ? "continuedNames" : "directNames"] += row.bytes;
      if (mail) point.mailConfirmedBytes += row.bytes;
      if (resolveApplication({ ...row, dns_qname: name }, "dns").matched) {
        point.appsOnNewNames += row.bytes;
        point.combinedGain += row.bytes;
        point[earlier ? "continuedApps" : "directApps"] += row.bytes;
      }
    }
    prior = next;
    peers = destinations;
    last = epoch;
  }
}

export function pairedReport(rows) {
  const sums = Object.fromEntries(Object.keys(zeroes).map(k => [k, rows.reduce((a,r) => a + r[k], 0)]));
  const controls = list => {
    const base = sumBytes(list);
    function variant(mode) {
      let namedBytes = base.namedBytes, appBytes = base.appBytes;
      for (const r of list) {
        if (mode === "combined") {
          namedBytes += r.additionalNames;
          appBytes += r.combinedGain;
        } else if (mode === r.mode) {
          namedBytes += r.directNames;
          appBytes += r.directApps;
        }
      }
      const flowBytes = base.flowBytes;
      const { domains, applications, appTotal } = ratios({ ...base, namedBytes, appBytes });
      return { flowBytes, namedBytes, appBytes, domains, applications, appTotal };
    }
    return { baseline: variant(), dns: variant("dns"), tls: variant("tcp"), combined: variant("combined") };
  };
  const largest = rows.reduce((max, r) => !max || r.flowBytes > max.flowBytes ? r : max, null);
  return { ...sums, all: controls(rows), largestPoll: largest?.epoch ?? null,
    withoutLargest: controls(rows.filter(r => r !== largest)) };
}
