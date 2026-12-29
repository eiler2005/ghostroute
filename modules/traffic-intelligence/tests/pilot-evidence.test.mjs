import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseEnvelope, lookupEvidence } from '../lib/pilot-evidence.mjs';

const FIRST = 1770000060;
const ep = s => FIRST + s * 300;
const iso = s => new Date(s * 1000).toISOString();
const sha = s => createHash('sha256').update(s).digest('hex');
const row = (protocol = 'tcp') => ({ client_ip: '192.0.2.2', destination_ip: '203.0.113.7', destination_port: 443, protocol, client_key: 'test', dns_status: 'no_match', destination_kind: 'ip' });
const sample = s => ({ connection_start_utc: iso(s), stream_key: 'a'.repeat(16), connections: 1, source: 'conntrack_event_delta' });
const dnsLine = (ts, host, ttl = 300, client = '192.0.2.2') => `${ts}|${client}|203.0.113.7|${host}|${ttl}`;
const dnsBlock = (slot, lines) => { const e = ep(slot); return `@ ${e} ${lines.length} 0 0\nD ${e} complete ${lines.length} 1 2 3\n${lines.join('\n')}${lines.length ? '\n' : ''}`; };
const rec = (r, s, born, host) => ({ key: s.stream_key, proof: sha([r.client_ip, r.destination_ip, r.destination_port, r.protocol, s.stream_key, born].join('|')), host, source: r.protocol === 'udp' ? 'quic' : 'tls', at: born + 1, born });
const hostBlock = (slot, records) => { const e = ep(slot); return `@ ${e} 1 0 0\n${JSON.stringify({ version: 1, epoch: e, status: 'complete', reason: 'ok', starts: 1, records })}\n`; };
const env = (...blocks) => `names-v1 ${FIRST}\n${blocks.join('')}`;
const oneDns = (lines = [dnsLine(ep(0) + 5, 'a.example.invalid')]) => parseEnvelope(env(dnsBlock(0, lines)), FIRST).get(ep(0));

test('parses envelope and resolves a DNS name', () => {
  const m = parseEnvelope(env(dnsBlock(0, [dnsLine(ep(0) + 5, 'a.example.invalid')])), FIRST);
  assert.deepEqual([...m.keys()], [ep(0)]);
  assert.equal(lookupEvidence(m.get(ep(0)), row(), sample(ep(0) + 10), true), 'a.example.invalid');
});

test('rejects malformed input without fallback', () => {
  assert.throws(() => parseEnvelope(`names-v2 ${FIRST}\n`, FIRST));
  assert.throws(() => parseEnvelope(env(' @ x 1 0 0\n'), FIRST));
  assert.throws(() => parseEnvelope(env(dnsBlock(0, ['bad|row'])), FIRST));
});

test('rejects duplicate slots and more than 3 slots', () => {
  const b = dnsBlock(0, [dnsLine(ep(0) + 1, 'a.example.invalid')]);
  assert.throws(() => parseEnvelope(env(b, b), FIRST));
  assert.throws(() => parseEnvelope(env(dnsBlock(0, []), dnsBlock(1, []), dnsBlock(2, []), dnsBlock(3, [])), FIRST));
});

test('rejects nonaligned, out-of-window and stale epochs', () => {
  assert.throws(() => parseEnvelope(env(dnsBlock(0.5, [])), FIRST));
  assert.throws(() => parseEnvelope(env(hostBlock(60, [])), FIRST));
  assert.throws(() => parseEnvelope(env(dnsBlock(-1, [])), FIRST));
});

test('host JSON requires a trailing newline', () => {
  assert.throws(() => parseEnvelope(env(hostBlock(36, [])).slice(0, -1), FIRST));
});

test('no cross-device DNS reuse', () => {
  const sh = oneDns([dnsLine(ep(0) + 5, 'a.example.invalid', 300, '192.0.2.9')]);
  assert.equal(lookupEvidence(sh, row(), sample(ep(0) + 10), true), null);
});

test('ambiguous DNS returns null', () => {
  const sh = oneDns([dnsLine(ep(0) + 1, 'a.example.invalid'), dnsLine(ep(0) + 2, 'b.example.invalid')]);
  assert.equal(lookupEvidence(sh, row(), sample(ep(0) + 10), true), null);
});

test('expired TTL returns null', () => {
  const sh = oneDns([dnsLine(ep(0) + 5, 'a.example.invalid', 10)]);
  assert.equal(lookupEvidence(sh, row(), sample(ep(0) + 20), true), null);
});

test('rejects unsupported samples and rows', () => {
  const sh = oneDns(), r = row(), s = sample(ep(0) + 10);
  assert.equal(lookupEvidence(sh, r, { ...s, source: 'other' }, true), null);
  assert.equal(lookupEvidence(sh, r, { ...s, connections: 2 }, true), null);
  assert.equal(lookupEvidence(sh, r, { ...s, stream_key: 'a'.repeat(15) }, true), null);
  assert.equal(lookupEvidence(sh, { ...r, dns_status: 'matched' }, s, true), null);
  assert.equal(lookupEvidence(sh, { ...r, destination_kind: 'name' }, s, true), null);
});

test('conflicting answers return null, agreeing answers pass', () => {
  const sh = oneDns(), r = row(), s = sample(ep(0) + 10);
  assert.equal(lookupEvidence(sh, r, s, true, [{ ts: iso(ep(0) + 8), domain: 'b.example.invalid' }]), null);
  assert.equal(lookupEvidence(sh, r, s, true, [{ ts: iso(ep(0) + 8), domain: 'a.example.invalid' }]), 'a.example.invalid');
});

test('host proofs: TCP ok, bad proof rejected, UDP gated on fullVPS', () => {
  const rt = row('tcp'), ru = row('udp'), st = sample(ep(36) + 10), su = sample(ep(12) + 10);
  const m = parseEnvelope(env(
    hostBlock(12, [rec(ru, su, ep(12) + 10, 'u.example.invalid')]),
    hostBlock(36, [rec(rt, st, ep(36) + 10, 't.example.invalid')]),
  ), FIRST);
  assert.equal(lookupEvidence(m.get(ep(36)), rt, st, true), 't.example.invalid');
  assert.equal(lookupEvidence(m.get(ep(12)), ru, su, false), null);
  assert.equal(lookupEvidence(m.get(ep(12)), ru, su, true), 'u.example.invalid');
  assert.equal(lookupEvidence(m.get(ep(36)), rt, sample(ep(36) + 9), true), null);
  const bad = parseEnvelope(env(hostBlock(36, [{ ...rec(rt, st, ep(36) + 10, 't.example.invalid'), proof: '0'.repeat(64) }])), FIRST);
  assert.equal(lookupEvidence(bad.get(ep(36)), rt, st, true), null);
});
