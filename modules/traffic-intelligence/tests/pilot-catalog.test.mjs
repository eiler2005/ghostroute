import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCatalog,
  MAX_AGE_MS,
  MAX_SOURCE_BYTES,
  MAX_SOURCE_LINES,
} from '../lib/pilot-catalog.mjs';

const REV = 'ab'.repeat(20);
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

const lists = (sources = {}, fetchedAt = NOW - 60_000) => ({
  revision: REV,
  fetchedAt,
  sources: { youtube: '', zoom: '', telegram: '', ...sources },
});

test('classifies full, domain: and unprefixed suffix entries per service', () => {
  const classify = buildCatalog(lists({
    youtube: 'full:www.youtube.com\ndomain:cdn.youtube.com\nyoutu.be\nfull:123.youtube.com',
    telegram: 'domain:t.me\ntelegram.org',
    zoom: 'full:meet.zoom.us\nzoom.com',
  }), NOW);
  assert.equal(typeof classify, 'function');
  assert.equal(classify('www.youtube.com'), 'YouTube');
  assert.equal(classify('a.www.youtube.com'), null);
  assert.equal(classify('other.youtube.com'), null);
  assert.equal(classify('cdn.youtube.com'), 'YouTube');
  assert.equal(classify('a.b.cdn.youtube.com'), 'YouTube');
  assert.equal(classify('youtu.be'), 'YouTube');
  assert.equal(classify('x.youtu.be'), 'YouTube');
  assert.equal(classify('123.youtube.com'), 'YouTube');
  assert.equal(classify('t.me'), 'Telegram');
  assert.equal(classify('a.t.me'), 'Telegram');
  assert.equal(classify('telegram.org'), 'Telegram');
  assert.equal(classify('meet.zoom.us'), 'Zoom');
  assert.equal(classify('a.meet.zoom.us'), null);
  assert.equal(classify('zoom.com'), 'Zoom');
  assert.equal(classify('a.b.zoom.com'), 'Zoom');
});

test('suffix matching respects label boundaries', () => {
  const classify = buildCatalog(lists({ youtube: 'youtube.com\nyoutu.be' }), NOW);
  assert.equal(classify('youtube.com'), 'YouTube');
  assert.equal(classify('notyoutube.com'), null);
  assert.equal(classify('myyoutu.be'), null);
  assert.equal(classify('youtube.com.example.invalid'), null);
  assert.equal(classify('youtu.be.example.invalid'), null);
});

test('comments, blank lines, inline comments and CRLF are ignored; values case-folded', () => {
  const classify = buildCatalog(lists({
    youtube: '# header comment\r\n\r\n   \r\ndomain:YouTube.Com # trailing note\r\n',
  }), NOW);
  assert.equal(classify('youtube.com'), 'YouTube');
  assert.equal(classify('a.youtube.com'), 'YouTube');
});

test('unsupported and invalid lines are skipped', () => {
  const classify = buildCatalog(lists({
    youtube: [
      'include:google',
      'regexp:^yt',
      'regex:abc',
      'keyword:tube',
      'ads',
      'domain:youtube.com@ads',
      'full:youtu.be@cn',
      '*.youtube.com',
      'domain:*.youtu.be',
      '203.0.113.7',
      'full:198.51.100.9',
      'full:2001:db8::1',
      '::1',
      'localhost',
      'domain:bad_domain.com',
      'domain:-x.com',
      'domain:x-.com',
      'domain:',
      'full:',
      'domain:youtube.com.',
    ].join('\r\n'),
  }), NOW);
  assert.equal(classify('youtube.com'), null);
  assert.equal(classify('youtu.be'), null);
  assert.equal(classify('203.0.113.7'), null);
  assert.equal(classify('198.51.100.9'), null);
  assert.equal(classify('localhost'), null);
});

test('out-of-root entries and shared CDN/platform names are skipped', () => {
  const classify = buildCatalog(lists({
    youtube: 'domain:example.invalid\ndomain:google.com\ndomain:ggpht.com\nfull:www.google.com',
    zoom: 'domain:cloudfront.net\ndomain:zoom.us.other.invalid',
    telegram: 'domain:akamaized.net\nfull:cdn.gstatic.com',
  }), NOW);
  assert.equal(classify('a.example.invalid'), null);
  assert.equal(classify('google.com'), null);
  assert.equal(classify('www.google.com'), null);
  assert.equal(classify('a.ggpht.com'), null);
  assert.equal(classify('x.cloudfront.net'), null);
  assert.equal(classify('zoom.us.other.invalid'), null);
  assert.equal(classify('a.akamaized.net'), null);
  assert.equal(classify('cdn.gstatic.com'), null);
});

test('shared platform listed by two services is skipped, not ambiguous', () => {
  const classify = buildCatalog(lists({
    youtube: 'domain:cloudfront.net',
    telegram: 'domain:cloudfront.net',
  }), NOW);
  assert.equal(classify('a.cloudfront.net'), null);
});

test('cross-service duplicate entry fails closed', () => {
  assert.throws(
    () => buildCatalog(lists({ youtube: 'domain:t.me', telegram: 'domain:t.me' }), NOW),
    /ambiguous/,
  );
  assert.throws(
    () => buildCatalog(lists({ youtube: 'full:t.me', telegram: 'full:t.me' }), NOW),
    /ambiguous/,
  );
});

test('nested cross-service suffix fails closed in both directions', () => {
  assert.throws(
    () => buildCatalog(lists({ youtube: 'domain:sub.t.me', telegram: 'domain:t.me' }), NOW),
    /ambiguous/,
  );
  assert.throws(
    () => buildCatalog(lists({ youtube: 'domain:t.me', telegram: 'domain:sub.t.me' }), NOW),
    /ambiguous/,
  );
  assert.throws(
    () => buildCatalog(lists({ telegram: 'domain:telegram.org', zoom: 'domain:cdn.telegram.org' }), NOW),
    /ambiguous/,
  );
});

test('cross-service full-under-suffix overlap fails closed', () => {
  assert.throws(
    () => buildCatalog(lists({ youtube: 'full:www.t.me', telegram: 'domain:t.me' }), NOW),
    /ambiguous/,
  );
});

test('same-service duplicates and consistent overlaps are fine', () => {
  const classify = buildCatalog(lists({
    youtube: 'youtube.com\nfull:www.youtube.com\nfull:www.youtube.com\ndomain:youtube.com',
  }), NOW);
  assert.equal(classify('www.youtube.com'), 'YouTube');
  assert.equal(classify('a.youtube.com'), 'YouTube');
});

test('revision must be exactly 40 lowercase hex characters', () => {
  for (const revision of ['AB'.repeat(20), 'ab'.repeat(19) + 'a', 'ab'.repeat(20) + 'c', 42, undefined]) {
    assert.throws(() => buildCatalog({ ...lists(), revision }, NOW), TypeError);
  }
});

test('age is bounded to 7 days and fetchedAt cannot be in the future', () => {
  assert.equal(typeof buildCatalog(lists({}, NOW - MAX_AGE_MS), NOW), 'function');
  assert.throws(() => buildCatalog(lists({}, NOW - MAX_AGE_MS - 1), NOW), RangeError);
  assert.throws(() => buildCatalog(lists({}, NOW + 1), NOW), RangeError);
});

test('now and fetchedAt must be valid epoch milliseconds', () => {
  for (const now of [NaN, Infinity, '123', undefined]) {
    assert.throws(() => buildCatalog(lists(), now), TypeError);
  }
  for (const fetchedAt of [undefined, '1', 1.5, -5]) {
    assert.throws(() => buildCatalog({ ...lists(), fetchedAt }, NOW), TypeError);
  }
});

test('lists must be an object', () => {
  for (const bad of [null, undefined, 'x', 7]) {
    assert.throws(() => buildCatalog(bad, NOW), TypeError);
  }
});

test('sources must contain exactly youtube, zoom and telegram strings', () => {
  const base = lists();
  const missing = { revision: REV, fetchedAt: NOW - 1, sources: { youtube: '', zoom: '' } };
  const extra = { revision: REV, fetchedAt: NOW - 1, sources: { youtube: '', zoom: '', telegram: '', vimeo: '' } };
  const nonString = { revision: REV, fetchedAt: NOW - 1, sources: { youtube: '', zoom: '', telegram: 5 } };
  assert.throws(() => buildCatalog(missing, NOW), TypeError);
  assert.throws(() => buildCatalog(extra, NOW), TypeError);
  assert.throws(() => buildCatalog(nonString, NOW), TypeError);
  assert.throws(() => buildCatalog({ ...base, sources: null }, NOW), TypeError);
  assert.throws(() => buildCatalog({ ...base, sources: 'x' }, NOW), TypeError);
});

test('source byte size and line count are bounded', () => {
  assert.throws(
    () => buildCatalog(lists({ youtube: 'a'.repeat(MAX_SOURCE_BYTES + 1) }), NOW),
    RangeError,
  );
  assert.throws(
    () => buildCatalog(lists({ zoom: '\n'.repeat(MAX_SOURCE_LINES) }), NOW),
    RangeError,
  );
});

test('overlong labels and overlong domains are skipped', () => {
  const longLabel = 'a'.repeat(64) + '.com';
  const longDomain = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(63), 'com'].join('.');
  const classify = buildCatalog(lists({
    youtube: 'domain:' + longLabel + '\ndomain:' + longDomain,
  }), NOW);
  assert.equal(classify(longLabel), null);
  assert.equal(classify(longDomain), null);
});

test('lookup rejects non-strings, invalid hosts and IPs; normalizes case and root dot', () => {
  const classify = buildCatalog(lists({ youtube: 'youtube.com' }), NOW);
  for (const bad of [42, null, undefined, {}, '', 'bad_host.example.invalid', 'localhost', '203.0.113.7', '2001:db8::1', '.youtube.com', 'unknown.invalid']) {
    assert.equal(classify(bad), null);
  }
  assert.equal(classify('WWW.YOUTUBE.COM.'), 'YouTube');
  assert.equal(classify('  youtube.com  '), 'YouTube');
});

test('empty sources build an always-null classifier', () => {
  const classify = buildCatalog(lists(), NOW);
  assert.equal(classify('youtube.com'), null);
  assert.equal(classify('t.me'), null);
  assert.equal(classify('zoom.us'), null);
});
