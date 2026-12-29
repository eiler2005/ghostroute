const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_SOURCE_LINES = 20000;

const SERVICES = [
  ['youtube', 'YouTube', ['youtube.com', 'youtu.be', 'youtube-nocookie.com', 'ytimg.com', 'googlevideo.com', 'youtubeeducation.com', 'youtubekids.com']],
  ['telegram', 'Telegram', ['telegram.org', 't.me', 'telegram.me', 'telegra.ph', 'telesco.pe', 'tdesktop.com', 'telegram-cdn.org', 'cdn-telegram.org', 'telegram.dog']],
  ['zoom', 'Zoom', ['zoom.us', 'zoom.com', 'zoom.com.cn']],
];

const SHARED_PLATFORMS = [
  'google.com', 'gstatic.com', 'ggpht.com', 'gvt1.com', 'googleapis.com',
  'googleusercontent.com', 'doubleclick.net', 'app-measurement.com',
  'cloudfront.net', 'akamai.net', 'akamaized.net', 'edgekey.net', 'fastly.net',
];

const isSuffixOf = (host, suffix) => host === suffix || host.endsWith('.' + suffix);

function isValidDomain(domain) {
  if (domain.length === 0 || domain.length > 253) return false;
  const labels = domain.split('.');
  if (labels.length < 2 || /^\d+$/.test(labels[labels.length - 1])) return false;
  return labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function parseLine(raw) {
  const line = raw.split('#')[0].trim();
  if (!line || line.includes('@') || line.includes('*')) return null;
  let type = 'suffix';
  let value = line;
  const colon = line.indexOf(':');
  if (colon !== -1) {
    const prefix = line.slice(0, colon);
    if (prefix !== 'full' && prefix !== 'domain') return null;
    type = prefix === 'full' ? 'full' : 'suffix';
    value = line.slice(colon + 1);
  }
  value = value.toLowerCase();
  return isValidDomain(value) ? { type, value } : null;
}

export function buildCatalog(lists, now) {
  if (lists === null || typeof lists !== 'object') throw new TypeError('lists object required');
  if (typeof lists.revision !== 'string' || !/^[0-9a-f]{40}$/.test(lists.revision)) {
    throw new TypeError('unsupported revision: expected 40 lowercase hex characters');
  }
  if (!Number.isFinite(now)) throw new TypeError('now must be epoch milliseconds');
  if (!Number.isInteger(lists.fetchedAt) || lists.fetchedAt < 0) {
    throw new TypeError('fetchedAt must be epoch milliseconds');
  }
  if (lists.fetchedAt > now) throw new RangeError('fetchedAt is in the future');
  if (now - lists.fetchedAt > MAX_AGE_MS) throw new RangeError('snapshot older than 7 days');
  const sources = lists.sources;
  if (
    sources === null || typeof sources !== 'object' ||
    Object.keys(sources).length !== SERVICES.length ||
    !SERVICES.every(([key]) => typeof sources[key] === 'string')
  ) {
    throw new TypeError('sources must be exactly { youtube, zoom, telegram } texts');
  }

  const parsed = new Map();
  for (const [key, name] of SERVICES) {
    const text = sources[key];
    if (Buffer.byteLength(text, 'utf8') > MAX_SOURCE_BYTES) {
      throw new RangeError(key + ' source too large');
    }
    const lines = text.split(/\r?\n/);
    if (lines.length > MAX_SOURCE_LINES) {
      throw new RangeError(key + ' source has too many lines');
    }
    const entries = [];
    const seen = new Set();
    for (const raw of lines) {
      const entry = parseLine(raw);
      if (!entry) continue;
      if (SHARED_PLATFORMS.some((p) => isSuffixOf(entry.value, p))) continue;
      const id = entry.type + ':' + entry.value;
      if (seen.has(id)) continue;
      seen.add(id);
      entries.push(entry);
    }
    parsed.set(name, entries);
  }

  // Check all suffix ancestors, including any from a different source
  // outside its reviewed roots. Do not compare all pairs of imported rules.
  const owners = new Map(), subtrees = new Map();
  for (const [service, rules] of parsed) {
    for (const { type, value } of rules) {
      if (owners.has(value) && owners.get(value) !== service) throw new Error('ambiguous catalog');
      owners.set(value, service);
      if (type === 'suffix') subtrees.set(value, service);
    }
  }
  for (const [value, service] of owners) {
    for (let host = value; host.includes('.'); host = host.slice(host.indexOf('.') + 1)) {
      if (subtrees.has(host) && subtrees.get(host) !== service) throw new Error('ambiguous catalog');
    }
  }

  const catalog = SERVICES.map(([, name, roots]) => {
    const entries = parsed.get(name).filter((e) => roots.some((r) => isSuffixOf(e.value, r)));
    return {
      name,
      full: new Set(entries.filter((e) => e.type === 'full').map((e) => e.value)),
      suffix: new Set(entries.filter((e) => e.type === 'suffix').map((e) => e.value)),
    };
  });

  return (host) => {
    if (typeof host !== 'string') return null;
    let h = host.trim().toLowerCase();
    if (h.endsWith('.')) h = h.slice(0, -1);
    if (!isValidDomain(h)) return null;
    for (const { name, full, suffix } of catalog) {
      if (full.has(h)) return name;
      for (let part = h; part.includes('.'); part = part.slice(part.indexOf('.') + 1)) {
        if (suffix.has(part)) return name;
      }
    }
    return null;
  };
}

export { MAX_AGE_MS, MAX_SOURCE_BYTES, MAX_SOURCE_LINES };
