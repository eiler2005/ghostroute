import { isIPv4 } from "node:net";

const EXACT = new Set(["swcdn.apple.com", "swdownload.apple.com", "updates.cdn-apple.com",
  "updates-http.cdn-apple.com", "appldnld.apple.com", "officecdn-microsoft-com.akamaized.net"]);
const UPDATE_SUFFIXES = ["delivery.mp.microsoft.com", "windowsupdate.com"];
export const dedicatedUpdateHost = host => EXACT.has(host);
export function isUpdateHost(host) {
  return dedicatedUpdateHost(host) || UPDATE_SUFFIXES.some(suffix => host === suffix || host.endsWith("." + suffix));
}

// A port, a busy client or a large download is never sufficient peer evidence.
const MiB = 1024 * 1024;
const adjacent = (a, b) => b - a >= 270_000 && b - a <= 330_000;
const exchange = row => row.bytes_up > 0 && row.bytes_down > 0;
const excludedPorts = new Set([1194, 3478, 3479, 3480, 3481, 5349, 8080, 8443, 51820]);
function publicPeer(address) {
  if (!isIPv4(address)) return false;
  const [a, b, c] = address.split(".").map(Number);
  return a !== 0 && a !== 10 && a !== 127 && a < 224 && !(a === 100 && b >= 64 && b < 128) &&
    !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && (b === 168 || (b === 0 && c === 0))) &&
    !(a === 198 && (b === 18 || b === 19));
}

function activePeers(entries) {
  const tcp = new Set(), udp = new Set(), ports = new Set(), common = new Set(), dual = new Set();
  const replies = new Set();
  for (const { row, port, endpoint } of entries) {
    if (row.bytes > 65536 || port < 1024 || port === 4500 || !row.bytes_up || row.connections !== 1) continue;
    if (exchange(row)) replies.add(row.destination_ip);
    if (row.protocol === "tcp") tcp.add(row.destination_ip);
    else {
      udp.add(row.destination_ip);
      ports.add(port);
    }
    if (port >= 6881 && port <= 6889) common.add(row.destination_ip);
    if (endpoint.size === 2) dual.add(row.destination_ip);
  }
  return replies.size >= 8 && tcp.size >= 8 && udp.size >= 32 && ports.size >= 16 && common.size >= 4 && dual.size >= 3;
}

function classifyRun(run, emit) {
  if (run.length < 3) return;
  // A quiet poll must not erase the other observations or earn their label.
  const dense = run.filter(e => e.poll.swarm);
  const repeated = dense.length >= 3 && dense.length * 2 > run.length;
  const dual = repeated && dense.some(e => e.endpoint.has(e.row.protocol === "tcp" ? "udp" : "tcp"));
  for (const { row, client, poll, port } of run) {
    if (dual && poll.swarm) emit("p2p_transfer", "medium", row.bytes, client);
    else if (repeated && poll.swarm && port >= 49152 && row.bytes >= 16 * MiB) {
      // Client-level activity alone never earns medium confidence.
      emit("peer_candidate", "low", row.bytes, client);
    } else if (row.protocol === "tcp" && row.bytes >= 16 * MiB && row.bytes_down >= 0.95 * row.bytes) {
      emit("bulk_download", "low", row.bytes, client);
    }
  }
}

function classifyClient(polls, emit) {
  const streams = new Map();
  let previous;
  for (const poll of polls.values()) {
    poll.swarm = activePeers(poll.entries);
    for (const e of poll.entries) {
      const { row, sample, client, port } = e;
      if (!exchange(row) || row.connections !== 1) continue;
      if (port === 4500) {
        // IKE followed by sustained NAT traversal is a hypothesis, never a VPN identity.
        if (row.protocol === "udp" && row.bytes >= MiB && previous && adjacent(previous.time, poll.time) &&
            previous.ike.has(row.destination_ip)) emit("vpn_possible", "low", row.bytes, client);
        continue;
      }
      if (row.bytes < MiB || typeof sample.stream_key !== "string" || !/^[a-f0-9]{16}$/.test(sample.stream_key) ||
          typeof sample.connection_start_utc !== "string" || !sample.connection_start_utc.endsWith("Z") ||
          !(Date.parse(sample.connection_start_utc) <= poll.time)) continue;
      const key = JSON.stringify([row.destination_ip, port, row.protocol, sample.stream_key, sample.connection_start_utc]);
      if (!streams.has(key)) streams.set(key, []);
      streams.get(key).push(e);
    }
    previous = poll;
  }
  for (const entries of streams.values()) {
    if (entries.some((e, i) => i && e.poll === entries[i - 1].poll)) continue;
    let run = [];
    for (const entry of entries) {
      if (run.length && !adjacent(run.at(-1).poll.time, entry.poll.time)) {
        classifyRun(run, emit);
        run = [];
      }
      run.push(entry);
    }
    classifyRun(run, emit);
  }
}

// Only exact, complete receipts from the current bounded window participate.
// All keys are ephemeral. The caller receives only aggregate type contributions.
export function transferObservations(rows, receipts) {
  if (!Array.isArray(receipts) || !receipts.length || receipts.length > 9 || rows.length > 9 * 2400) return null;
  const counts = new Map();
  for (const row of rows) counts.set(row.event_ts_utc, (counts.get(row.event_ts_utc) || 0) + 1);
  const valid = new Set(), seen = new Set();
  for (const receipt of receipts) {
    const { ts, facts } = receipt || {};
    const time = typeof ts === "string" && ts.endsWith("Z") ? Date.parse(ts) : NaN;
    if (!Number.isFinite(time) || seen.has(time)) return null;
    seen.add(time);
    if (facts > 0 && facts !== 1200 && facts < 2400 && counts.get(ts) === facts) valid.add(ts);
  }
  const clients = new Map();
  return {
    add(row, sample, client) {
      if (!valid.has(row.event_ts_utc) || !isIPv4(row.client_ip) || row.client_ip === "0.0.0.0" ||
          row.client_ip === row.destination_ip || row.via_vps_bytes || !publicPeer(row.destination_ip) ||
          typeof row.client_key !== "string" || !row.client_key || row.client_key.length > 256 ||
          typeof row.channel !== "string" || !row.channel || row.traffic_class !== "client" || sample.route !== "Direct" ||
          sample.route_basis !== row.route_basis || sample.route_source !== row.route_source ||
          row.matched_ipset || sample.matched_ipset ||
          !(row.protocol === "tcp" && row.route_basis === "default_direct" && row.route_source === "ipset" ||
            row.protocol === "udp" && row.route_basis === "udp_direct" && row.route_source === "policy")) return;
      const port = Number(row.destination_port);
      if (port > 65535 || (port < 1024 && port !== 500) ||
          excludedPorts.has(port) || (port >= 8801 && port <= 8810)) return;
      const id = JSON.stringify([row.channel, row.client_key, row.client_ip]);
      if (!clients.has(id)) clients.set(id, new Map());
      const polls = clients.get(id), time = Date.parse(row.event_ts_utc);
      if (!polls.has(time)) polls.set(time, { time, entries: [], ike: new Set(), endpoints: new Map() });
      const poll = polls.get(time);
      if (port === 500) {
        if (row.protocol === "udp" && exchange(row) && row.bytes <= 65536) poll.ike.add(row.destination_ip);
        return;
      }
      const key = row.destination_ip + ":" + port;
      if (!poll.endpoints.has(key)) poll.endpoints.set(key, new Set());
      const endpoint = poll.endpoints.get(key);
      if (row.bytes <= 65536 && row.connections === 1 && row.bytes_up) endpoint.add(row.protocol);
      poll.entries.push({ row, sample, client, poll, endpoint, port });
    },
    finish(emit) {
      for (const polls of clients.values()) classifyClient(polls, emit);
    },
  };
}
