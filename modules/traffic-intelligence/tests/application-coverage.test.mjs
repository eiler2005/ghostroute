import { trafficCoverage, meetingRanges } from '../lib/traffic-coverage.mjs';
import { classifyDestination } from '../lib/classification.mjs';
import { enrich } from '../lib/client-day.mjs';
import { clientUsage } from '../lib/accounting/client-usage.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appFamilyRules, classifyAppFamily, isClientFacingAppFamily } from '../lib/accounting/app-family.mjs';
import { preparedEvidenceRankings } from '../lib/accounting/dashboard-analytics.mjs';

test('meeting services match their own DNS boundaries before broad suites', () => {
  for (const [host, family] of [
    ['Zoom.US.', 'Zoom'], ['media.zoom.com', 'Zoom'],
    ['teams.microsoft.com', 'Microsoft Teams'], ['a.teams.cloud.microsoft', 'Microsoft Teams'],
    ['meet.google.com', 'Google Meet'], ['events.webex.com', 'Webex'],
    ['accounts.google.com', 'Google'], ['support.microsoft.com', 'Microsoft'],
  ]) {
    const app = classifyAppFamily({dns_qname: host});
    assert.equal(app.app_family, family);
    assert.equal(app.app_source, 'app_family_catalog');
  }
  for (const host of ['notzoom.us', 'zoom.us.example.invalid', 'mywebex.com', 'example.invalid']) {
    assert.equal(isClientFacingAppFamily(classifyAppFamily(host)), false);
  }
  assert.equal(classifyAppFamily({dns_qname: '192.0.2.1', sni: 'meet.google.com'}).app_family, 'Google Meet');
  assert.equal(classifyAppFamily({destination: '[2001:db8::1]:443'}).app_source, 'ip_only');
  assert.equal(classifyAppFamily({dns_qname: 'zoom.us', sni: 'meet.google.com'}).app_confidence, 'unknown');
});

test('media delivery shares its catalog family without claiming shared networks', () => {
  for (const host of ['media.okcdn.ru', 'apiok.ru', 'static.odkl.ru', 'odnoklassniki.ru']) {
    const result = classifyAppFamily({dns_qname: host});
    assert.equal(result.app_family, 'VK / Mail.ru');
    assert.equal(result.app_confidence, 'medium');
  }
  for (const host of ['notokcdn.ru', 'okcdn.ru.example.invalid', 'media.example.invalid']) {
    assert.equal(isClientFacingAppFamily(classifyAppFamily(host)), false);
  }
  const shared = {dns_status: 'shared', client_ip: '192.0.2.1', destination_kind: 'ip',
    destination_ip: '198.51.100.1', dns_candidate_domains: ['ok.ru', 'media.okcdn.ru']};
  assert.equal(classifyAppFamily(shared).app_source, 'dns_consensus');
  assert.equal(isClientFacingAppFamily(classifyAppFamily({...shared,
    dns_candidate_domains: ['youtube.com', 'media.okcdn.ru']})), false);
});

test('editorial and community names exclude unrelated CDN tenants and background activity', () => {
  for (const [host, family] of [
    ['dzen.ru', 'Dzen'], ['STATIC.DZENINFRA.RU.', 'Dzen'], ['avatars.dzeninfra.ru', 'Dzen'],
    ['www.sports.ru', 'Sports.ru'], ['smart-lab.ru', 'Smart-Lab'], ['habr.com', 'Habr'],
  ]) {
    const app = classifyAppFamily(host);
    assert.equal(app.app_family, family);
    assert.equal(app.app_confidence, 'medium');
    assert.equal(isClientFacingAppFamily(app), true);
  }
  for (const host of ['foo.static.dzeninfra.ru', 'assets.dzeninfra.ru', 'dzen.azurefd.net',
    'stats.dzen.ru', 'pixel.smart-lab.ru', 'ads.sports.ru', 'analytics.habr.com',
    'dzen.ru.example.invalid', 'nothabr.com', 'notdzen.ru']) {
    assert.equal(isClientFacingAppFamily(classifyAppFamily(host)), false, host);
  }
});

test('every catalog suffix has a unique owner and wins over broader products', () => {
  const seen = new Set();
  for (const { family, patterns, exactHosts } of appFamilyRules()) {
    for (const host of exactHosts) {
      assert.equal(seen.has(host), false, host);
      seen.add(host);
      assert.equal(classifyAppFamily(host).app_family, family, host);
      assert.notEqual(classifyAppFamily('fixture.' + host).app_family, family, host);
    }
    for (const suffix of patterns) {
      assert.equal(seen.has(suffix), false, suffix);
      seen.add(suffix);
      for (const host of [suffix, 'fixture.' + suffix.toUpperCase() + '.']) {
        const app = classifyAppFamily(host);
        assert.equal(app.app_family, family, host);
        assert.equal(app.matched_pattern, suffix, host);
      }
    }
  }
  for (const [domain, family] of [
    ['maps.apple.com', 'Travel / maps'], ['maps.googleapis.com', 'Travel / maps'],
    ['music.apple.com', 'Media / streaming'], ['kinopoisk.ru', 'Media / streaming'],
    ['copilot.microsoft.com', 'Other AI tools'], ['market.yandex.ru', 'Shopping / marketplaces'],
    ['eda.yandex.ru', 'Shopping / marketplaces'], ['lavka.yandex.ru', 'Shopping / marketplaces'],
    ['notmaps.apple.com', 'Apple / iCloud'], ['maps.apple.com.example.invalid', 'Other / uncategorized'],
  ]) assert.equal(classifyAppFamily(domain).app_family, family, domain);
  const shared = { dns_status:'shared', client_ip:'192.0.2.1', destination_kind:'ip',
    destination_ip:'198.51.100.10', dns_candidate_domains:['maps.apple.com', 'music.apple.com'] };
  assert.equal(isClientFacingAppFamily(classifyAppFamily(shared)), false);
});

test('Meet media and API names require an exact match and consistent evidence', () => {
  for (const host of ['meet.turns.goog', 'workspace.turns.goog', 'meetings.googleapis.com']) {
    for (const variant of [host, host.toUpperCase() + '.']) {
      for (const input of [{dns_qname: variant}, {sni: variant}]) {
        const app = classifyAppFamily(input);
        assert.equal(app.app_family, 'Google Meet', variant);
        assert.equal(app.app_confidence, 'high', variant);
        assert.equal(app.app_source, 'app_family_catalog', variant);
      }
    }
    for (const name of ['front.' + host, host + '.example.invalid', 'not' + host]) {
      assert.notEqual(classifyAppFamily(name).app_family, 'Google Meet', name);
    }
    assert.equal(classifyDestination({dns_qname:host, sni:host.toUpperCase() + '.'}).category, 'client.meeting.google');
    for (const conflict of [
      {dns_qname:'zoom.us', sni:host}, {dns_qname:host, sni:'zoom.us'},
      {dns_qname:host, connection_host:'zoom.us'}, {dns_qname:host, dns_status:'shared'},
      {dns_qname:host + '..'},
    ]) {
      assert.equal(classifyAppFamily(conflict).app_confidence, 'unknown', host);
      assert.notEqual(classifyDestination(conflict).category, 'client.meeting.google', host);
    }
  }
  for (const name of ['turns.goog', 'stun.l.google.com', 'hangouts.googleapis.com', 'accounts.google.com']) {
    assert.notEqual(classifyAppFamily(name).app_family, 'Google Meet', name);
  }
});

test('a generic hostname prefix is only a hint, including on shared addresses and connection names', () => {
  const host = 'owa.unrelated.invalid';
  const hint = classifyAppFamily(host);
  assert.equal(hint.app_family, 'Corporate mail / OWA');
  assert.equal(hint.app_confidence, 'low');
  assert.equal(hint.app_source, 'category_hint');
  assert.equal(isClientFacingAppFamily(hint), false);
  assert.equal(isClientFacingAppFamily('otel.example.invalid'), false);
  assert.equal(classifyAppFamily('owa.zoom.us').app_family, 'Zoom');
  const connection = { destination_kind:'domain', destination:host, destination_confidence:'connection_host',
    connection_host:host, dns_status:'no_match' };
  const shared = { dns_status:'shared', client_ip:'192.0.2.1', destination_kind:'ip',
    destination_ip:'198.51.100.10', dns_candidate_domains:[host, 'owa.example.invalid'] };
  for (const row of [connection, shared]) assert.equal(isClientFacingAppFamily(classifyAppFamily(row)), false);
  const result = trafficCoverage(report({ ...named, dns_qname:host }, { ...media, ...connection },
    { ...media, ...shared, fact_id:'c' }));
  assert.equal(result.destinations.identifiedBytes, 800);
  assert.equal(result.applications.attributedBytes, 0);
});

test('app coverage excludes generic infrastructure, system hints and residual bytes', () => {
  for (const category of ['analytics', 'system', 'cloud_hosting', 'cdn']) {
    assert.equal(isClientFacingAppFamily(classifyAppFamily({category})), false);
  }
  const rows = [
    {destination:'a.zoom.us', bytes:125},
    {destination:'media.zoom.com', bytes:175},
    {destination:'203.0.113.1', bytes:500},
    {destination:'example.invalid', bytes:200},
  ];
  const result = preparedEvidenceRankings(rows, 1000);
  assert.deepEqual(result.detailCoverage, {detailBytes:1000, destinationBytes:500, appBytes:300});
  assert.equal(result.topAppFamilies[0].app_family, 'Zoom');
  assert.equal(result.topAppFamilies[0].bytes, 300);
  assert.equal(classifyAppFamily({destination:'zoom.us', attribution_source:'aggregate_residual'}).app_source, 'aggregate_residual');
});

test('estimated rows with plausible domain labels remain outside both rankings', () => {
  const hints = [
    { attribution_source: 'dns_inferred' },
    { byte_confidence: 'estimated' },
    { raw: { attribution_source: 'provider_hint' } },
  ].map(hint => ({ destination: 'media.zoom.us', bytes: 100, ...hint }));
  const result = preparedEvidenceRankings(hints, 300);
  assert.deepEqual(result.detailCoverage, { detailBytes: 300, destinationBytes: 0, appBytes: 0 });
});

const timestamp = '2026-03-16T08:00:00Z';
const named = { fact_id:'a', evidence_level:'flow_sample', event_ts_utc:timestamp, bytes:300,
  client_key:'fixture', channel:'lan', client_ip:'192.0.2.1', destination_kind:'domain',
  dns_qname:'media.zoom.us', dns_status:'exact', dns_link_confidence:'high' };
const media = { ...named, fact_id:'b', bytes:500, destination_kind:'ip', destination_ip:'198.51.100.10',
  dns_qname:'', dns_status:'no_match', dns_link_confidence:'', protocol:'udp', destination_port:'8801' };
const report = (...rows) => ({schema_version:3, traffic_facts:rows});
const ranges = meetingRanges('198.51.100.0/24\n');

test('named app bytes agree in client-day, flow coverage, client usage and dashboard', () => {
  for (const [domain, family] of [
    ['my.konami.net.edgekey.net', 'Games'], ['MY1.KONAMI.NET.EDGEKEY.NET', 'Games'],
    ['maps.googleapis.com', 'Travel / maps'], ['front.my.konami.net.edgekey.net', ''],
    ['meet.turns.goog', 'Google Meet'], ['WORKSPACE.TURNS.GOOG', 'Google Meet'],
    ['meetings.googleapis.com', 'Google Meet'], ['front.meet.turns.goog', ''],
    ['other.workspace.turns.goog', ''], ['front.meetings.googleapis.com', ''],
    ['youtube.meetings.googleapis.com', ''], ['ads.meetings.googleapis.com', ''],
    ['meetings.googleapis.com.example.invalid', ''], ['meet.turns.goog.example.invalid', ''],
    ['edgekey.net', ''], ['my2.konami.net.edgekey.net', ''], ['front.maps.googleapis.com', ''],
    ['youtube.my1.konami.net.edgekey.net', ''], ['youtube.maps.googleapis.com', ''],
    ['youtube.storage.googleapis.com', ''], ['YOUTUBE.content-storage-upload.googleapis.com', ''],
    ['school.mos.ru', 'Education / learning'], ['foxford.ru', 'Education / learning'],
    ['web.max.ru', 'MAX'], ['api.oneme.ru', ''],
    ['imap.mail.me.com', 'iCloud Mail'], ['SMTP.MAIL.ME.COM', 'iCloud Mail'],
    ['mail.me.com', ''], ['me.com', ''], ['imap.mail.me.com.example.invalid', ''],
    ['m.smtp.mail.me.com', ''], ['notimap.mail.me.com', ''],
    ['other.mos.ru', ''], ['other.oneme.ru', ''], ['other.max.ru', ''],
    ['ad.web.max.ru', ''], ['foxford.ru.example.invalid', ''], ['other.school.mos.ru', ''],
    ['other.googleapis.com', ''], ['maps.googleapis.com.example.invalid', ''],
    ['ads.youtube.com', ''], ['push.apple.com', ''], ['tenant.cloudfront.net', ''],
  ]) {
    const dns = { ...named, dns_qname:domain };
    const host = { ...media, destination_kind:'domain', destination_confidence:'connection_host',
      connection_host:domain, destination:domain };
    const day = enrich({ source:'conntrack', measured_bytes:800, clients:[
      { ip:named.client_ip, current:true, up:0, down:800, total:800,
        names:[['dns_answer', domain, 300], ['flow_host', domain, 500]] },
    ] });
    const flow = trafficCoverage(report(dns, host));
    const dashboard = preparedEvidenceRankings([dns, host], 800);
    const client = clientUsage([
      { ...classifyAppFamily(dns), domain, factual_bytes:300, app_source:'dns_exact' },
      { ...classifyAppFamily(host), domain, factual_bytes:500 },
    ]);
    const credited = family ? 800 : 0;
    assert.deepEqual(day.apps, family ? { [family]:credited } : {}, domain);
    assert.deepEqual([day.coverage.domain_bytes, flow.destinations.identifiedBytes,
      dashboard.detailCoverage.destinationBytes, client.domainBytes], [800, 800, 800, 800], domain);
    assert.deepEqual([flow.applications.attributedBytes, dashboard.detailCoverage.appBytes,
      client.appBytes], [credited, credited, credited], domain);
  }
});

test('mail endpoints require the exact verified service name', () => {
  for (const host of ['IMAP.MAIL.ME.COM.', 'smtp.mail.me.com']) {
    assert.equal(classifyDestination(host).category, 'client.mail.icloud');
    assert.equal(classifyAppFamily(host).app_family, 'iCloud Mail');
  }
  for (const host of ['imap.mail.me.com.example.invalid', 'x.smtp.mail.me.com', 'notimap.mail.me.com']) {
    assert.notEqual(classifyDestination(host).category, 'client.mail.icloud');
  }
});

test('shared delivery requires all candidates to be eligible and service evidence always wins', () => {
  for (const dns_qname of ['school.mos.ru', 'foxford.ru', 'web.max.ru', 'imap.mail.me.com', 'smtp.mail.me.com']) {
    const veto = { ...named, dns_qname, traffic_class:'service_background' };
    const conflict = { ...named, dns_qname, sni:'other.example.invalid' };
    for (const row of [veto, conflict]) {
      const coverage = trafficCoverage(report(row));
      assert.equal(coverage.destinations.identifiedBytes, 300);
      assert.equal(coverage.applications.identifiedCatalogBytes, 0);
    }
  }
  const tenants = ['youtube.storage.googleapis.com', 'youtube.content-storage-upload.googleapis.com'];
  assert.equal(trafficCoverage(report({ ...media, dns_status:'shared', dns_candidate_domains:tenants }))
    .applications.consensusBytes, 0);
  const first = 'my.konami.net.edgekey.net', second = 'my1.konami.net.edgekey.net';
  const shared = { ...media, dns_status:'shared', dns_candidate_domains:[first, second.toUpperCase() + '.'] };
  assert.equal(trafficCoverage(report(shared)).applications.consensusBytes, 500);
  assert.equal(trafficCoverage(report({ ...shared, dns_candidate_domains:[first, 'cdn.' + second] }))
    .applications.consensusBytes, 0);
  for (const traffic_class of ['service_background', 'service_system']) {
    const rows = [{ ...named, dns_qname:first, traffic_class }, { ...shared, traffic_class }];
    assert.equal(trafficCoverage(report(...rows)).applications.attributedBytes, 0);
    assert.deepEqual(preparedEvidenceRankings(rows, 800).detailCoverage,
      { detailBytes:800, destinationBytes:300, appBytes:0 });
  }
});

test('dedicated delivery names improve app attribution without changing measured traffic', () => {
  for (const [family, suffixes] of [
    ['YouTube', ['youtubeembeddedplayer.googleapis.com', 'youtube-ui.l.google.com']],
    ['VK / Mail.ru', ['vkuseraudio.com', 'vkuseraudio.ru', 'vkuserphoto.ru',
      'vkuservideo.com', 'vkuservideo.net', 'vkuservideo.ru']],
    ['Media / streaming', ['nflximg.com', 'nflximg.net', 'jtvnw.net', 'twitchcdn.net',
      'spotifycdn.net', 'vimeo.com', 'vimeocdn.com']],
    ['Games', ['steamcontent.com', 'steamstatic.com', 'steamusercontent.com']],
  ]) {
    for (const suffix of suffixes) {
      assert.equal(classifyAppFamily('media.' + suffix).app_family, family, suffix);
      assert.notEqual(classifyAppFamily('not' + suffix).app_family, family, suffix);
      assert.equal(isClientFacingAppFamily(suffix + '.example.invalid'), false);
    }
  }
  const shared = { ...media, dns_status:'shared', dns_candidate_domains:['vkvideo.ru', 'edge.vkuservideo.net'] };
  assert.equal(classifyAppFamily(shared).app_source, 'dns_consensus');
  for (const other of ['player.vimeo.com', 'edge.cloudfront.net', 'edge.akamaized.net']) {
    assert.equal(isClientFacingAppFamily(classifyAppFamily({ ...shared,
      dns_candidate_domains:['edge.vkuservideo.net', other] })), false, other);
  }
  const foreground = { ...named, dns_qname:'edge.steamcontent.com' };
  const background = { ...foreground, fact_id:'system', traffic_class:'service_background' };
  const result = trafficCoverage(report(foreground, background, shared));
  assert.equal(result.flowBytes, 1100);
  assert.equal(result.destinations.identifiedBytes, 600);
  assert.equal(result.applications.catalogBytes, 300);
  assert.equal(result.applications.consensusBytes, 500);
});

test('DNS and application coverage have independent denominators and exclude duplicate facts', () => {
  const unknown = {...named, fact_id:'c', dns_qname:'other.invalid', bytes:200, dns_status:'approximate_ts'};
  const counter = {...named, fact_id:'d', evidence_level:'lan_route_counter', bytes:10000};
  const data = report(media, named, named, unknown, counter);
  data.traffic_evidence = {dns_queries:[]};
  const result = trafficCoverage(data, {ranges});
  assert.equal(result.flowBytes, 1000);
  assert.deepEqual(result.dns, {namedBytes:500,namedPct:50,exactClientBytes:300,exactClientPct:30,connectionStartBytes:0,connectionStartPct:0,sharedBytes:0,noAnswerInReportBytes:500});
  assert.deepEqual(result.applications, {catalogBytes:300,ofNamedPct:60,ofAllPct:30,
    connectionHostBytes:0, consensusBytes:0, identifiedCatalogBytes:300, ofIdentifiedPct:60,
    attributedBytes:300, attributedPct:30});
  assert.equal(result.possibleMeetingBytesWithoutName, 500);
  assert.equal(trafficCoverage(data).possibleMeetingBytesWithoutName, null);
  assert.equal(trafficCoverage(report(media)).applications.ofNamedPct, null);
  assert.equal(trafficCoverage(data, {since:Date.parse(timestamp)+1}).dns.namedPct, null);
  assert.throws(() => trafficCoverage({schema_version:2}));
});

test('all distinct same-client names must independently identify one client app', () => {
  const shared = {...media, dns_status:'shared', dns_candidate_domains:['a.googlevideo.com', 'VIDEO.YOUTUBE.COM.']};
  const app = classifyAppFamily(shared);
  assert.equal(app.app_family, 'YouTube');
  assert.equal(app.app_source, 'dns_consensus');
  assert.equal(app.app_confidence, 'medium');
  assert.equal(app.matched_pattern, '');
  for (const change of [
    {client_ip:''}, {dns_status:'no_match'}, {dns_qname:'video.youtube.com'}, {sni:'video.youtube.com'},
    ...[[], ['youtube.com'], ['youtube.com','YOUTUBE.COM.'], ['youtube.com','other.invalid'],
      ['youtube.com','accounts.google.com'], ['zoom.us','%bad.zoom.us'], ['youtube.com','192.0.2.1'],
      ['a.cloudflare.com', 'b.cloudflare.com']].map(dns_candidate_domains => ({dns_candidate_domains})),
  ]) {
    const result = trafficCoverage(report({...shared, ...change, provider:'YouTube'}));
    assert.equal(result.applications.attributedBytes, 0, JSON.stringify(change));
    assert.equal(result.destinations.identifiedBytes, 0);
  }
});

test('host, DNS and app-only consensus have disjoint numerators and one flow denominator', () => {
  const host = {...media, fact_id:'h', bytes:200, destination_kind:'domain', destination_confidence:'connection_host',
    connection_host:'a.googlevideo.com', destination:'a.googlevideo.com'};
  const otherHost = {...host, fact_id:'o', bytes:100, destination:'other.invalid', connection_host:'other.invalid'};
  const shared = {...media, bytes:400, dns_status:'shared', dns_candidate_domains:['a.zoom.us','b.zoom.us']};
  const result = trafficCoverage(report(named, host, shared, shared, otherHost, host));
  assert.equal(result.dns.namedBytes, 300);
  assert.equal(result.dns.sharedBytes, 400);
  assert.deepEqual(result.destinations, {identifiedBytes:600, identifiedPct:60, connectionHostBytes:300});
  assert.deepEqual(result.applications, {catalogBytes:300,ofNamedPct:100,ofAllPct:30,
    connectionHostBytes:200, consensusBytes:400, identifiedCatalogBytes:500, ofIdentifiedPct:83.3,
    attributedBytes:900, attributedPct:90});
  for (const change of [{destination:'other.invalid'}, {sni:'other.invalid'}, {destination_confidence:'ip_only'}]) {
    assert.equal(trafficCoverage(report({...host,...change})).destinations.identifiedBytes, 0);
  }
});

test('a verified continuation is named separately from fresh high confidence matches', () => {
  const continued = {...named, fact_id:'c', dns_status:'approximate_ts', dns_link_confidence:'medium',
    evidence_json: JSON.stringify({dns_link_type:'connection_start'})};
  const shared = {...media, dns_status:'shared', bytes:400};
  const result = trafficCoverage(report(continued, named, shared), {ranges});
  assert.equal(result.dns.namedPct, 60);
  assert.equal(result.dns.connectionStartBytes, 300);
  assert.equal(result.dns.connectionStartPct, 30);
  assert.equal(result.dns.exactClientPct, 30);
  assert.equal(result.dns.sharedBytes, 400);
  assert.equal(result.applications.ofNamedPct, 100);
  assert.equal(result.applications.ofAllPct, 60);
  assert.equal(result.possibleMeetingBytesWithoutName, 0);
});

test('a media estimate requires a service range, transport and recent same-client evidence', () => {
  const attempt = (change={}, anchor={}) => trafficCoverage(report({...named,...anchor}, {...media,...change}), {ranges}).possibleMeetingBytesWithoutName;
  assert.equal(attempt({event_ts_utc:'2026-03-16T08:10:00Z'}), 500);
  for (const change of [{client_ip:'192.0.2.11'}, {client_key:'other'}, {channel:'elsewhere'},
    {event_ts_utc:'2026-03-16T08:10:01Z'}, {event_ts_utc:'2026-03-16T07:59:59Z'},
    {destination_port:443}, {destination_ip:'203.0.113.1'}, {protocol:'icmp'}, {sni:'example.invalid'},
    {dns_status:'shared'}]) assert.equal(attempt(change), 0);
  assert.equal(attempt({}, {dns_link_confidence:'medium'}), 0);
  assert.equal(attempt({}, {dns_qname:'webex.com'}), 0);
  assert.throws(() => meetingRanges('0.0.0.0/0'));
  assert.throws(() => meetingRanges('not-a-prefix'));
});
