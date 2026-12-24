import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { isIPv4 } from "node:net";

export const NETWORKS = new Map([
  ["google", "Google services"], ["google_cloud", "Google Cloud"],
  ["apple", "Apple"], ["meta", "Meta"], ["cloudflare", "Cloudflare"],
  ["microsoft", "Microsoft"], ["amazon", "Amazon"],
]);

const LIMIT = 4 * 1024 * 1024;
const DAY = 86400_000;
const ipv4 = value => Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff;

function validate(rows, names) {
  let end = -1;
  if (!Array.isArray(rows) || !rows.length || rows.length > 64_000) throw new Error();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== (names ? 3 : 2) ||
        !ipv4(row[0]) || !ipv4(row[1]) || row[0] <= end || row[1] < row[0] ||
        (names && (!NETWORKS.has(row[2]) || row[2] === "google_cloud"))) throw new Error();
    end = row[1];
  }
}

function lookup(rows, value) {
  let left = 0, right = rows.length;
  while (left < right) {
    const mid = (left + right) >>> 1, record = rows[mid];
    if (value < record[0]) right = mid;
    else if (value > record[1]) left = mid + 1;
    else return record;
  }
}

// Origin ownership and public service ranges are separate indications.
// This index cannot supply a DNS name, an app label or a route.
export function networkLookup(data, now = Date.now()) {
  const age = now - Date.parse(data?.generatedAt);
  const prefix = data?.prefixTime;
  if (data?.version !== 1 || typeof data.generatedAt !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(data.generatedAt) ||
      !Number.isFinite(age) || age < -30_000 || age > 7 * DAY ||
      typeof data.originChecksum !== "string" || !/^[a-f0-9]{64}$/i.test(data.originChecksum) ||
      typeof prefix !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/.test(prefix)) throw new Error();
  const prefixAge = now - Date.parse(/(?:Z|[+-]\d\d:\d\d)$/.test(prefix) ? prefix : prefix + "Z");
  if (!Number.isFinite(prefixAge) || prefixAge <= -DAY || prefixAge >= 7 * DAY) throw new Error();
  const { origins, google, cloud } = data;
  validate(origins, true);
  validate(google, false);
  validate(cloud, false);
  return ip => {
    if (!isIPv4(ip)) return null;
    const value = ip.split(".").reduce((total, octet) => total * 256 + Number(octet), 0);
    const owner = lookup(origins, value)?.[2];
    if (!owner || Boolean(lookup(google, value)) !== (owner === "google")) return null;
    if (lookup(cloud, value)) return owner === "google" ? "google_cloud" : null;
    return owner;
  };
}

function readIndex(path, limit) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > limit || info.size === 0) return null;
    return JSON.parse(readFileSync(fd, "utf8"));
  } catch {
    // Degraded enrichment must leave the independent byte and name checks running.
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readMediaCatalog(path) {
  return readIndex(path, 32 * 1024);
}

export function readNetworkCatalog(path, now = Date.now()) {
  try {
    const data = readIndex(path, LIMIT);
    if (!data) return null;
    return { generatedAt: data.generatedAt, lookup: networkLookup(data, now) };
  } catch {
    return null;
  }
}
