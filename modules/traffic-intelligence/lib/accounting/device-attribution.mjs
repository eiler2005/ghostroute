import fs from "node:fs";
import path from "node:path";

const ATTRIBUTION_FILENAMES = ["device-attribution.json", "device-aliases.json", "device-attribution.local.json"];

let cachedDir = "";
let cachedMtime = "";
let cachedRegistry = { clients: {}, devices: {}, aliases: {}, networkAliases: {}, sourcePath: "" };

const PSEUDO_KEY_RE = /\b(mobile-client-\d+|mobile-source-\d+|lan-host-\d+|iphone-b-\d+|iphone-\d+|c1[_-]?iphone[_-]?\d+|\d+-sr)\b/i;
const REPORT_ALIAS_RE = /^mobile-client-\d+$/i;
const IP_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const MAC_RE = /^[0-9a-f]{2}([:-][0-9a-f]{2}){5}$/i;

function consoleDataDir() {
  if (process.env.GHOSTROUTE_CONSOLE_DATA_DIR) return path.resolve(process.env.GHOSTROUTE_CONSOLE_DATA_DIR);
  if (process.env.NODE_ENV === "production") return "/data";
  return path.resolve(process.cwd(), "..", "data");
}

function clean(value) {
  return String(value || "").trim();
}

// Display hints are not identities. In particular, repeated DHCP '?' names
// must never replace the distinct source keys used for byte accounting.
export function observedClientLabel(value) {
  const row = typeof value === "string" ? { label: value } : value || {};
  const candidates = [row.client_label, row.label, row.client, row.profile,
    row.client_ip, row.ip, row.source_ip, row.client_key, row.device_key, row.id, row.key];
  return candidates.map(clean).find(text => text && !/^(\?|\*|-|unknown(?: client| device)?|undefined|null)$/i.test(text))
    || "Unattributed client";
}

function literalKey(value) {
  return clean(value).toLowerCase();
}

function isReportAlias(value) {
  return REPORT_ALIAS_RE.test(literalKey(value));
}

function normalizedMac(value) {
  const text = literalKey(value).replace(/-/g, ":");
  return MAC_RE.test(text) ? text : "";
}

export function canonicalDeviceKey(value) {
  if (value && typeof value === "object") {
    for (const field of [value.client_key, value.device_key, value.device_id, value.id, value.profile]) {
      const literal = literalKey(field);
      if (!literal || literal === "unknown" || literal === "unknown-device") continue;
      const pseudo = literal.match(PSEUDO_KEY_RE);
      if (pseudo) return pseudo[1].replace(/-/g, "-").toLowerCase();
      if (!literal.includes(" ") && !literal.includes("(") && !literal.includes(")") && !IP_RE.test(literal)) return literal;
    }
  }
  const text = typeof value === "string"
    ? value
    : [value?.label, value?.client, value?.raw_client, value?.ip, value?.client_ip].filter(Boolean).join(" ");
  const match = literalKey(text).match(PSEUDO_KEY_RE);
  return match ? match[1].toLowerCase() : "";
}

function suffixFor(value) {
  const match = clean(value).match(/\s*\/\s*([BC]\d?)\b/i);
  return match ? ` / ${match[1].toUpperCase()}` : "";
}

function fallbackLabelFor(key, text = "") {
  if (IP_RE.test(clean(text))) return "Unknown LAN device";
  if (!key) return text || "Unknown device";
  if (IP_RE.test(key) || IP_RE.test(clean(text))) return "Unknown LAN device";
  if (/\([^)]{2,}\)/.test(text) && !/unknown/i.test(text)) return text;
  if (key.startsWith("lan-host-")) return `${key} (Unknown device)`;
  if (key.startsWith("mobile-client-")) return `${key} (Unknown Home Reality profile)${suffixFor(text)}`;
  if (key.startsWith("mobile-source-")) return `${key} (Unattributed source)`;
  if (key.startsWith("iphone-b-")) return `${key} (Channel B profile)`;
  if (key.startsWith("iphone-")) return `${key} (Home Reality profile)`;
  if (key.includes("c1") || key.endsWith("-sr")) return `${key} (Channel C profile)`;
  return text || `${key} (Unknown device)`;
}

function normalizeAliasList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(clean).filter(Boolean);
  if (typeof value === "object") {
    return Object.values(value).flatMap((entry) => normalizeAliasList(entry));
  }
  return [clean(value)].filter(Boolean);
}

function normalizeEntry(key, value) {
  if (!value) return null;
  if (typeof value === "string") return { client_key: key, label: `${key} (${value})` };
  if (typeof value !== "object") return null;
  const clientKey = clean(value.client_key || key).toLowerCase();
  const deviceKey = clean(value.device_key || value.physical_device_key || value.inventory_key || clientKey).toLowerCase();
  const owner = clean(value.owner || value.name || value.display_name);
  const kind = clean(value.kind || value.profile_type || value.device_type);
  const label = clean(value.label || value.display_name) || (owner ? `${key} (${owner})` : kind ? `${key} (${kind})` : fallbackLabelFor(key));
  const deviceLabel = clean(value.device_label || value.physical_device_label || value.inventory_label) || label;
  const aliases = normalizeAliasList(value.aliases);
  const observedIds = normalizeAliasList(value.observed_ids || value.observedIds);
  const macAliases = normalizeAliasList(value.mac_aliases || value.macs || value.mac || value.mac_address);
  const ipAliases = normalizeAliasList(value.ip_aliases || value.ips || value.ip || value.client_ip);
  return {
    client_key: clientKey,
    device_key: deviceKey,
    device_label: deviceLabel,
    label,
    display_name: clean(value.display_name || value.name || label),
    role: clean(value.role || kind || ""),
    owner,
    device_type: clean(value.device_type || kind || ""),
    profile_type: kind,
    primary_channel: clean(value.primary_channel || value.channel || ""),
    channel: clean(value.channel || value.primary_channel || ""),
    confidence: clean(value.confidence || ""),
    aliases: Array.from(new Set([...aliases, ...observedIds])),
    mac_aliases: macAliases,
    ip_aliases: ipAliases,
  };
}

function addAlias(registry, alias, key, network = false) {
  const text = literalKey(alias);
  if (!text || !key) return;
  registry.aliases[text] = key;
  const canonical = canonicalDeviceKey(text);
  if (canonical) registry.aliases[canonical] = key;
  const mac = normalizedMac(text);
  if (network || IP_RE.test(text) || mac) {
    registry.networkAliases[mac || text] = key;
  }
}

function addClient(registry, rawKey, rawValue) {
  const key = canonicalDeviceKey(rawKey) || literalKey(rawKey);
  const entry = normalizeEntry(key, rawValue);
  if (!key || !entry) return;
  const clientKey = entry.client_key || key;
  const existing = registry.clients[clientKey] || {};
  const explicitIdentity = rawValue && typeof rawValue === "object" && [
    "label",
    "display_name",
    "name",
    "owner",
    "device_label",
    "physical_device_label",
    "kind",
    "profile_type",
    "device_type",
    "role",
    "channel",
    "primary_channel",
  ].some((field) => clean(rawValue[field]));
  const merged = {
    ...existing,
    ...Object.fromEntries(Object.entries(entry).filter(([field, value]) => {
      if (Object.keys(existing).length > 0 && !explicitIdentity && [
        "label",
        "display_name",
        "device_label",
        "role",
        "owner",
        "device_type",
        "profile_type",
        "primary_channel",
        "channel",
      ].includes(field)) return false;
      if (Array.isArray(value)) return value.length > 0;
      return value !== "";
    })),
    aliases: Array.from(new Set([...(existing.aliases || []), ...(entry.aliases || [])])),
    mac_aliases: Array.from(new Set([...(existing.mac_aliases || []), ...(entry.mac_aliases || [])])),
    ip_aliases: Array.from(new Set([...(existing.ip_aliases || []), ...(entry.ip_aliases || [])])),
  };
  registry.clients[clientKey] = merged;
  registry.devices[clientKey] = merged;
  for (const alias of [
    rawKey,
    key,
    clientKey,
    merged.label,
    merged.display_name,
    merged.owner,
    ...(merged.aliases || []),
  ]) {
    addAlias(registry, alias, clientKey, false);
  }
  for (const alias of [...(merged.mac_aliases || []), ...(merged.ip_aliases || [])]) {
    addAlias(registry, alias, clientKey, true);
  }
}

export function loadDeviceAttributions(dataDir = consoleDataDir()) {
  const files = ATTRIBUTION_FILENAMES.map((name) => path.join(dataDir, name));
  const existingFiles = files.filter((file) => fs.existsSync(file));
  const mtime = existingFiles.length ? existingFiles.map((file) => `${path.basename(file)}:${fs.statSync(file).mtimeMs}`).join("|") : "missing";
  if (cachedDir === dataDir && cachedMtime === mtime) return cachedRegistry;
  cachedDir = dataDir;
  cachedMtime = mtime;
  const registry = { clients: {}, devices: {}, aliases: {}, networkAliases: {}, sourcePath: existingFiles.join(":") };
  if (existingFiles.length === 0) {
    cachedRegistry = registry;
    return cachedRegistry;
  }
  try {
    for (const file of existingFiles) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed.clients && typeof parsed.clients === "object") {
        for (const [rawKey, rawValue] of Object.entries(parsed.clients)) addClient(registry, rawKey, rawValue);
      }
      const rawDevices = parsed.devices && typeof parsed.devices === "object"
        ? parsed.devices
        : parsed.clients ? {} : parsed;
      for (const [rawKey, rawValue] of Object.entries(rawDevices || {})) {
        if (rawKey === "schema_version" || rawKey === "updated_at" || rawKey === "notes" || rawKey === "clients") continue;
        addClient(registry, rawKey, rawValue);
      }
    }
    cachedRegistry = registry;
  } catch {
    cachedRegistry = { clients: {}, devices: {}, aliases: {}, networkAliases: {}, sourcePath: existingFiles.join(":") };
  }
  return cachedRegistry;
}

function candidateValues(value) {
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object") return [];
  const raw = value.raw || {};
  const stableCandidates = [
    value.profile,
    raw.profile,
    raw.client_key,
    raw.device_key,
    raw.device_id,
    value.client_key,
    value.device_key,
    value.device_id,
    value.id,
  ].filter(Boolean).map(String).filter((candidate) => !isReportAlias(candidate));
  const observedCandidates = [
    raw.id,
    raw.client,
    raw.label,
    value.client,
    value.raw_client,
    value.label,
    value.name,
    ...(value.aliases || []),
    ...(value.observed_aliases || []),
  ].filter(Boolean).map(String);
  const ordered = [...stableCandidates, ...observedCandidates.filter((candidate) => !isReportAlias(candidate)), ...observedCandidates.filter(isReportAlias)];
  return Array.from(new Set(ordered));
}

function networkCandidateValues(value) {
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object") return [];
  const raw = value.raw || {};
  return [
    value.client_key,
    value.device_key,
    value.device_id,
    value.id,
    value.mac,
    value.mac_address,
    value.ip,
    value.client_ip,
    value.source_ip,
    raw.client_key,
    raw.device_key,
    raw.device_id,
    raw.id,
    raw.mac,
    raw.mac_address,
    raw.ip,
    raw.client_ip,
    raw.source_ip,
  ].filter(Boolean).map(String);
}

function fallbackResolution(value) {
  const key = canonicalDeviceKey(value);
  const text = observedClientLabel(value);
  const label = fallbackLabelFor(key, text);
  const role = key.startsWith("mobile-source-") ? "Unattributed mobile ingress source" : "";
  return {
    client_key: key,
    client_label: label,
    device_key: key,
    device_label: label,
    client_role: role,
    client_owner: "",
    device_type: "",
    client_channel: "",
    matched_by: key ? "observed_alias" : "unmatched",
    attribution_confidence: key.startsWith("mobile-source-") ? "unattributed" : "inferred",
    observed_aliases: Array.from(new Set([text, key].filter(Boolean))),
  };
}

// Redacted LAN names are positions in a sorted report, not device IDs.
// Keep explicit profile imports without an address compatible.
// A projected owner is not a second source of identity. Old inventory rows
// can contain a label and profile inferred from a now-retired LAN alias.
export function addressKeyedClient(raw) {
  const ip = clean(raw?.client_ip);
  return IP_RE.test(ip) && raw.client_key === ip && !raw.profile
    && (!raw.device_key || raw.device_key === ip) && (!raw.device_id || raw.device_id === ip)
    && (!raw.id || raw.id === ip);
}

// An authenticated session identifies the profile on that connection. Its
// source address may be shared or reassigned. It cannot identify LAN flows.
export function ingressObservation(row, raw = row?.raw) {
  return raw?.identity_confidence === "profile" || raw?.identity_confidence === "source_ip"
    || [raw?.channel, row?.channel].some(channel =>
      channel === "A/Home Reality" || /^Channel (?:B|C|D|anyT|Amn|Snell)$/.test(channel));
}

export function observedDeviceRow(row, raw) {
  if (!addressKeyedClient(raw)) return row;
  return { ...row, device_id: raw.client_ip, label: raw.client_ip, mac: raw.mac || raw.mac_address || row.mac };
}

export function lanReportAddress(value) {
  if (!value || typeof value !== "object") return "";
  const raw = value.raw || {};
  const ip = clean(raw.ip || raw.client_ip || value.ip || value.client_ip);
  if (!IP_RE.test(ip)) return "";
  // Legacy inventory profiles have their own key and can carry a verified
  // address. A sorted LAN report uses the address itself as the source key.
  const source = clean(raw.id || raw.device_id || value.device_id || value.device_key || value.id);
  const lanCounter = Array.isArray(raw.evidence) && raw.evidence.includes("lan-device-counters.tsv");
  if (source && source !== ip && !lanCounter) return "";
  const names = [value.label, value.client, value.client_label, value.device_key, value.profile,
    raw.label, raw.client, raw.client_label, raw.profile, ...(Array.isArray(value.aliases) ? value.aliases : [])];
  return names.some(name => /^lan-host-\d+\b/i.test(clean(name))) ? ip : "";
}

export function resolveClient(value, registry = loadDeviceAttributions()) {
  const address = addressKeyedClient(value?.raw) ? value.raw.client_ip : lanReportAddress(value);
  if (address) {
    value = { ip: address, label: address, mac: value.mac || value.raw?.mac || value.raw?.mac_address };
  }
  for (const candidate of candidateValues(value)) {
    const literal = literalKey(candidate);
    const canonical = canonicalDeviceKey(candidate);
    const key = registry.aliases[literal] || registry.aliases[canonical] || "";
    if (!key || !registry.clients[key]) continue;
    const entry = registry.clients[key];
    return {
      client_key: key,
      client_label: entry.label,
      device_key: entry.device_key || key,
      device_label: entry.device_label || entry.label,
      client_role: entry.role,
      client_owner: entry.owner,
      device_type: entry.device_type || entry.profile_type,
      client_channel: entry.primary_channel || entry.channel,
      matched_by: canonical && registry.aliases[canonical] === key ? "exact_observed_id" : "exact_alias",
      attribution_confidence: entry.confidence || "operator-local",
      observed_aliases: Array.from(new Set([candidate, canonical].filter(Boolean).map(String))).slice(0, 16),
    };
  }
  for (const candidate of networkCandidateValues(value)) {
    const literal = normalizedMac(candidate) || literalKey(candidate);
    const key = registry.networkAliases[literal] || "";
    if (!key || !registry.clients[key]) continue;
    const entry = registry.clients[key];
    return {
      client_key: key,
      client_label: entry.label,
      device_key: entry.device_key || key,
      device_label: entry.device_label || entry.label,
      client_role: entry.role,
      client_owner: entry.owner,
      device_type: entry.device_type || entry.profile_type,
      client_channel: entry.primary_channel || entry.channel,
      matched_by: IP_RE.test(literal) ? "explicit_ip_alias" : "explicit_mac_alias",
      attribution_confidence: entry.confidence || "operator-local",
      observed_aliases: Array.from(new Set([candidate].filter(Boolean).map(String))).slice(0, 16),
    };
  }
  const fallback = fallbackResolution(value);
  return address ? { ...fallback, client_key: address, device_key: address } : fallback;
}

export function deviceAttributionFor(value, registry = loadDeviceAttributions()) {
  const resolved = resolveClient(value, registry);
  if (!resolved.client_key || !registry.clients[resolved.client_key]) return null;
  const entry = registry.clients[resolved.client_key];
  return { key: resolved.client_key, ...entry };
}

export function displayDeviceLabel(value, registry = loadDeviceAttributions()) {
  const resolved = resolveClient(value, registry);
  const text = clean(typeof value === "string" ? value : value?.label || value?.client || value?.profile || value?.id || value?.device_id || "Unknown");
  if (resolved.client_label) {
    const suffix = suffixFor(text);
    return suffix && !resolved.client_label.toLowerCase().includes(suffix.trim().toLowerCase())
      ? `${resolved.client_label}${suffix}`
      : resolved.client_label;
  }
  return fallbackLabelFor(resolved.client_key, text);
}

// DNS fallback is newest first. An event ID, answer or hostname being queried
// cannot identify a device. Resolve only the source and never cache a DNS row.
export function selectDnsAliasRows(rows, lookup, limit, aliases, decorate) {
  const decisions = new Map(), matches = [];
  for (const row of rows) {
    let evidence;
    try { evidence = JSON.parse(row.evidence_json || "{}"); } catch { evidence = {}; }
    const raw = {};
    for (const key of ["client", "client_key", "client_label", "client_ip", "device_key",
      "device_id", "device_label", "label", "profile", "ip", "source_ip", "mac", "mac_address"]) {
      if (typeof evidence?.[key] === "string" && evidence[key]) raw[key] = evidence[key];
    }
    const source = { client: row.client, client_ip: row.client_ip, device_key: row.device_key, raw };
    const key = JSON.stringify(source);
    let accepted = decisions.get(key);
    if (accepted === undefined) {
      accepted = aliases(source).some(value => lookup.has(value.toLowerCase()));
      if (decisions.size < 512 && key.length <= 2048) decisions.set(key, accepted);
    }
    if (!accepted) continue;
    const match = decorate(row);
    if (match) matches.push(match);
    if (matches.length >= limit) break;
  }
  return matches;
}

export function applyDeviceAttribution(row, registry = loadDeviceAttributions()) {
  const resolved = resolveClient(row, registry);
  const key = resolved.client_key || canonicalDeviceKey(row);
  const deviceKey = resolved.device_key || key;
  const originalLabel = clean(row?.label || row?.client || row?.profile || row?.id || row?.device_id || "");
  const raw = row?.raw || {};
  const aliases = new Set([...(row?.aliases || []), originalLabel, row?.id, row?.device_id, row?.profile, raw.profile, row?.client, raw.client, key, ...(resolved.observed_aliases || [])].filter(Boolean).map(String));
  return {
    ...row,
    id: deviceKey || row?.id || key || row?.device_id || row?.label,
    device_key: deviceKey || row?.device_key || "",
    physical_device_key: deviceKey || row?.physical_device_key || "",
    device_label: resolved.device_label || row?.device_label || resolved.client_label,
    client_key: resolved.client_key || key || "",
    client_label: resolved.client_label,
    label: resolved.device_label || resolved.client_label || displayDeviceLabel(row, registry),
    role: resolved.client_role || row?.role,
    client_role: resolved.client_role || row?.role,
    owner: resolved.client_owner || row?.owner || "",
    device_type: resolved.device_type || row?.device_type || "",
    channel: resolved.client_channel || row?.channel,
    client_channel: resolved.client_channel || row?.channel,
    matched_by: resolved.matched_by,
    attribution_confidence: resolved.attribution_confidence || row?.attribution_confidence || "inferred",
    aliases: Array.from(aliases).slice(0, 16),
    observed_aliases: Array.from(new Set([...(row?.observed_aliases || []), originalLabel, row?.client, raw.client, row?.profile, raw.profile, row?.label, row?.device_id].filter(Boolean).map(String))).slice(0, 16),
  };
}

export function clientRegistrySummary(registry = loadDeviceAttributions()) {
  const unmatchedReason = "no profile id, no explicit registry alias, or source-only counter";
  return {
    clients: Object.keys(registry.clients || {}).length,
    aliases: Object.keys(registry.aliases || {}).length,
    networkAliases: Object.keys(registry.networkAliases || {}).length,
    sourcePath: registry.sourcePath || "",
    unmatchedReason,
  };
}
