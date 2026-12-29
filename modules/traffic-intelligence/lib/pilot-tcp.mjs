import { ineligibleReason } from "./pilot-evidence.mjs";

// Diagnostic only: explains unnamed TCP bytes in one five-minute poll.
// Only integer counts leave this module; no identifiers, names or traffic are retained.
function check(ok) {
  if (!ok) throw new Error("tcp breakdown rejected");
}
const exclusive = ["non_443_bytes", "no_valid_birth_bytes", "prior_interval_birth_bytes",
  "no_single_stream_bytes", "rejected_name_evidence_bytes", "eligible_tcp_bytes"];
const routes = ["via_vps_bytes", "direct_bytes", "unknown_bytes"];

// First matching bucket wins. No name or application credit is assigned here.
function classify(row, sample, epoch, duplicate) {
  if (String(row.destination_port) !== "443") return "non_443_bytes";
  return ineligibleReason(row, sample, epoch, duplicate) ?? "eligible_tcp_bytes";
}

export function createTcpBreakdown() {
  const out = Object.fromEntries([...exclusive, ...routes, "max_row_bytes", "download_bytes"]
    .map(k => [k, 0]));
  let start = null;
  return {
    observe(row, sample, epoch, duplicate = false) {
      check(Number.isSafeInteger(epoch) && epoch > 0 && epoch % 300 === 60 &&
        Number.isSafeInteger(row.bytes) && row.bytes >= 0 &&
        typeof duplicate === "boolean" && (start === null || start === epoch));
      start = epoch;
      out.max_row_bytes = Math.max(out.max_row_bytes, row.bytes);
      check(Number.isSafeInteger(row.bytes_down) && row.bytes_down >= 0 && row.bytes_down <= row.bytes);
      out.download_bytes += row.bytes_down;
      check(routes.every(k => Number.isSafeInteger(row[k]) && row[k] >= 0) &&
        routes.reduce((s, k) => s + row[k], 0) === row.bytes);
      for (const k of routes) out[k] += row[k];
      out[classify(row, sample, epoch, duplicate)] += row.bytes;
    },
    finish() {
      return { ...out };
    },
  };
}

export function summarizeTcp(polls) {
  const sums = createTcpBreakdown().finish();
  for (const poll of polls) {
    for (const key of Object.keys(sums)) {
      const n = poll[key];
      check(Number.isSafeInteger(n) && n >= 0);
      if (key === "max_row_bytes") sums[key] = Math.max(sums[key], n);
      else sums[key] += n;
    }
  }
  check(exclusive.reduce((n, k) => n + sums[k], 0) === routes.reduce((n, k) => n + sums[k], 0));
  return sums;
}
