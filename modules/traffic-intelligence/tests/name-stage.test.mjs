import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { trafficCoverage } from '../lib/traffic-coverage.mjs';
import { observedDestination } from '../lib/traffic-name-evidence.mjs';

const timestamp = '2026-01-15T12:00:00Z';
const DOMAIN = 'maps.googleapis.com';

const named = {
  fact_id: 'a', evidence_level: 'flow_sample', event_ts_utc: timestamp, bytes: 300,
  client_key: 'fixture', channel: 'lan', client_ip: '192.0.2.1', destination_kind: 'domain',
  dns_qname: DOMAIN, dns_status: 'exact', dns_link_confidence: 'high',
};

const hostUdp = {
  ...named, fact_id: 'b', bytes: 300, destination_kind: 'domain',
  destination_confidence: 'connection_host', connection_host: DOMAIN, destination: DOMAIN,
  dns_qname: '', dns_status: 'no_match', dns_link_confidence: '',
  protocol: 'udp', destination_port: '8801',
};

const hostTcp = { ...hostUdp, fact_id: 'c', bytes: 200, protocol: 'tcp', destination_port: '443' };

const ipOnly = {
  ...named, fact_id: 'd', bytes: 500, destination_kind: 'ip', destination_ip: '198.51.100.10',
  dns_qname: '', dns_status: 'no_match', dns_link_confidence: '',
  protocol: 'udp', destination_port: '8801',
};

const forgedAppMetadata = {
  app_source: 'dns_exact', app_family: 'Games', app_category: 'games',
  traffic_role: 'primary', app_confidence: 'high', matched: true,
  app: { app_family: 'Games' }, application: { app_family: 'Games' },
};

const report = (...rows) => ({ schema_version: 3, traffic_facts: rows });

test('observedDestination selects the domain source without consulting app metadata', () => {
  const cases = [
    ['exact high-confidence DNS name', named, 'dns'],
    ['pinned DNS observation', { ...named, dns_status: 'approximate_ts' }, 'dns'],
    ['DNS names need not be eligible app hostnames', { ...named, dns_qname: '_service.example.invalid' }, 'dns'],
    ['IP in the domain field', { ...named, dns_qname: '192.0.2.1' }, null],
    ['shared DNS', { ...named, dns_status: 'shared' }, null],
    ['uppercase DNS name', { ...named, dns_qname: 'MAPS.GOOGLEAPIS.COM' }, 'dns'],
    ['DNS name with forged app metadata', { ...named, ...forgedAppMetadata }, 'dns'],
    ['connection host', hostUdp, 'host'],
    ['connection host with forged app metadata', { ...hostUdp, ...forgedAppMetadata }, 'host'],
    ['case-insensitive connection host', { ...hostUdp, connection_host: 'MAPS.GOOGLEAPIS.COM' }, 'host'],
    ['connection host with matching sni', { ...hostUdp, sni: DOMAIN }, 'host'],
    ['connection host with mismatched sni', { ...hostUdp, sni: 'other.example.invalid' }, null],
    ['connection host with mismatched destination', { ...hostUdp, destination: 'other.example.invalid' }, null],
    ['consensus is not observed evidence', { ...hostUdp, destination_confidence: 'consensus' }, null],
    ['consensus with forged app metadata', { ...hostUdp, destination_confidence: 'consensus', ...forgedAppMetadata }, null],
    ['IP-only destination', ipOnly, null],
    ['IP-only destination with forged app metadata', { ...ipOnly, ...forgedAppMetadata }, null],
    ['no_match DNS without a connection host', { ...named, dns_status: 'no_match', dns_link_confidence: '' }, null],
    ['non-exact DNS status', { ...named, dns_status: 'candidate' }, null],
    ['empty row', {}, null],
    ['missing row', null, null],
  ];
  for (const [label, row, expected] of cases) {
    assert.equal(observedDestination(row), expected, label);
  }
});

test('disabling the app catalog preserves every observed name, denominator and transport count', async () => {
  const unknown = {
    app_source: 'none', app_family: 'Unknown', app_category: 'unknown',
    traffic_role: 'unknown', app_confidence: 'unknown',
  };
  const withoutApps = new URL('../lib/traffic-coverage.mjs?no-apps', import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== './app-family.mjs' || context.parentURL !== withoutApps.href) {
        return next(specifier, context);
      }
      const code = `export const classifyAppFamily = () => (${JSON.stringify(unknown)});
        export const resolveApplication = () => ({ app: classifyAppFamily(), matched: false });`;
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(code) };
    },
  });
  let baseline;
  try {
    baseline = (await import(withoutApps.href)).trafficCoverage;
  } finally {
    hooks.deregister();
  }
  const shared = { ...ipOnly, fact_id: 'e', dns_status: 'shared', dns_candidate_domains: ['youtube.com', 'googlevideo.com'] };
  const facts = report(named, hostUdp, hostTcp, ipOnly, shared, { ...hostTcp });
  const project = calculate => {
    const names = [];
    const details = {
      observe() {}, unnamed() {}, consensus() {}, type() {},
      identified(row) { names.push([row.fact_id, row.dns_qname || row.connection_host, row.bytes]); },
    };
    const { applications, byTransport, trafficTypes, ...domains } = calculate(facts, { details });
    const observed = Object.entries(byTransport).map(([protocol, row]) =>
      [protocol, row.flowBytes, row.identifiedBytes, row.identifiedPct]);
    return { applications, measurement: { domains, observed, names } };
  };
  const on = project(trafficCoverage);
  const off = project(baseline);
  assert.deepEqual(on.measurement, off.measurement);
  assert.equal(on.measurement.domains.flowBytes, 1800);
  assert.equal(on.measurement.domains.destinations.identifiedBytes, 800);
  assert.equal(on.measurement.domains.dns.namedBytes, 300);
  assert.equal(on.measurement.names.length, 3);
  assert.equal(on.applications.identifiedCatalogBytes, 800);
  assert.equal(on.applications.consensusBytes, 500);
  assert.equal(off.applications.attributedBytes, 0);
});
