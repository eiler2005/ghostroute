import { NETWORK_BOUNDARY_TABLE } from "../../src/lib/network-boundary.mjs";
import { VISIBLE_FLOW_INDEX } from "../../src/lib/flow-session-sql.mjs";
import { LIVE_CLASS_INDEXES } from "../../src/lib/live-events.mjs";
import { DNS_RANGE_TIME, trafficRetentionDays, trafficRetentionPolicy, pruneTrafficHistory } from "./traffic-retention.mjs";
import { pruneSnapshotPayloads } from "./snapshot-retention.mjs";
import { APP_EVIDENCE_TABLES } from "../../src/lib/app-evidence.mjs";
import { loadDeviceAttributions, observedDeviceRow } from "../../src/lib/device-attribution.mjs";
import { mskWindowBounds } from "../../src/lib/time/window.mjs";
import { normalizeRouterRollups } from "./router-rollups.mjs";
import { DAILY_COUNTER_VOLUME_TABLE } from "../../../../traffic-intelligence/lib/accounting/daily-counter-volume.mjs";
import {
  FLOW_TIME, SESSION_TIME, json, confidence, text, number, parseJson, lower, inferChannel,
  routeFromTraffic, destinationIp, resolvedDnsQname, resolvedTrafficDestination, eventTimestamp,
  timestampContract, aggregateTotalBytes, signedByteSplit, flowTrafficClass, intendedRoute,
  routeStatus, dnsStatus, dnsTsSource, buildInventoryNetworkHints, resolveOperatorClient,
  rebuildPreparedWindows, readModelSourceVersion, compactSourceVersion, matchDomainSuffix,
  buildCatalogMatcher, identityKey, catalogMatchFor, catalogStatus, routeForDns, routeFromSplit,
  normalizeTrafficFacts, normalizeTraffic, insertAlert, insertEvent, insertRouteDecision,
} from "../../../../traffic-intelligence/lib/accounting/ledger.mjs";
export {
  resolvedDnsQname, resolvedTrafficDestination, rebuildHourlyAggregates,
  deviceCounterRowsForWindow, clearTrafficReadModels, rebuildPreparedWindows,
  repairAggregateRange, rebuildAllTrafficReadModels,
} from "../../../../traffic-intelligence/lib/accounting/ledger.mjs";


const MIGRATION_VERSION = 16;
const CATALOG_DOMAIN = "lower(rtrim(case when substr(domain,1,2)='*.' then substr(domain,3) else domain end,'.'))";
const RECENT_LIVE_DNS = "select id from events where event_type in ('dns.query','dns.answer') and occurred_at >= ? order by occurred_at desc, id desc limit ?";

function addColumnIfMissing(db, table, column, definition) {
  const columns = db.prepare(`pragma table_info(${table})`).all();
  if (!columns.some((row) => row.name === column)) {
    db.exec(`alter table ${table} add column ${column} ${definition}`);
  }
}

function dropLegacyAggregateTablesForV12(db) {
  const version = db.prepare("select coalesce(max(version), 0) as version from schema_migrations").get()?.version || 0;
  if (version >= 12) return;
  db.exec(`
    drop table if exists client_traffic_5min;
    drop table if exists client_traffic_hourly;
    drop table if exists client_traffic_daily;
    drop table if exists client_traffic_weekly;
    drop table if exists client_traffic_monthly;
    drop table if exists client_destination_traffic_5min;
    drop table if exists client_destination_traffic_hourly;
    drop table if exists client_destination_traffic_daily;
    drop table if exists client_destination_traffic_weekly;
    drop table if exists client_destination_traffic_monthly;
    drop table if exists dns_log_5min;
    drop table if exists dns_log_hourly;
    drop table if exists dns_log_daily;
    drop table if exists dns_log_weekly;
    drop table if exists dns_log_monthly;
  `);
}

export function ensureConsoleSchema(db) {
  db.exec(`
    create table if not exists schema_migrations (
      version integer primary key,
      applied_at text not null
    );
  `);
  dropLegacyAggregateTablesForV12(db);
  db.exec(`
    create table if not exists schema_migrations (
      version integer primary key,
      applied_at text not null
    );

    create table if not exists snapshots (
      id integer primary key autoincrement,
      type text not null,
      collected_at text not null,
      source text not null,
      path text not null,
      payload_json text not null
    );
    create index if not exists idx_snapshots_type_collected on snapshots(type, collected_at desc);
    create index if not exists idx_snapshots_expiry on snapshots(collected_at, type);

    create table if not exists collector_runs (
      id integer primary key autoincrement,
      started_at text not null,
      finished_at text,
      ok_count integer not null default 0,
      error_count integer not null default 0
    );

    create table if not exists collector_errors (
      id integer primary key autoincrement,
      run_id integer,
      type text not null,
      collected_at text not null,
      command text not null,
      message text not null,
      output_sample text not null default ''
    );
    create index if not exists idx_collector_errors_collected on collector_errors(collected_at desc);

      create table if not exists normalized_devices (
      snapshot_id integer not null,
      snapshot_type text not null,
      collected_at text not null,
        device_id text not null,
        label text not null,
        ip text not null default '',
        hostname text not null default '',
        mac text not null default '',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
      confidence text not null default 'unknown',
      total_bytes integer not null default 0,
      via_vps_bytes integer not null default 0,
      direct_bytes integer not null default 0,
      raw_json text not null
    );
    create index if not exists idx_normalized_devices_snapshot on normalized_devices(snapshot_id);

      create table if not exists normalized_flows (
      snapshot_id integer not null,
      snapshot_type text not null,
        collected_at text not null,
        client text not null default '',
        channel text not null default 'Unknown',
        destination text not null default '',
      route text not null default 'Unknown',
      confidence text not null default 'unknown',
      bytes integer not null default 0,
      connections integer not null default 0,
      protocol text not null default '',
      client_ip text not null default '',
      destination_ip text not null default '',
      destination_port text not null default '',
      dns_qname text not null default '',
      dns_answer_ip text not null default '',
      sni text not null default '',
      outbound text not null default '',
      matched_rule text not null default '',
      rule_set text not null default '',
      egress_ip text not null default '',
      egress_asn text not null default '',
      egress_country text not null default '',
      event_ts text not null default '',
      event_ts_utc text not null default '',
      observed_at_utc text not null default '',
      display_ts_utc text not null default '',
      time_precision text not null default 'collector_ms',
      ts_confidence text not null default '',
      source_log text not null default '',
      raw_json text not null
    );
    create index if not exists idx_normalized_flows_snapshot on normalized_flows(snapshot_id);

    create table if not exists traffic_facts (
      fact_id text primary key,
      snapshot_id integer not null,
      collected_at text not null,
      event_ts_utc text not null default '',
      observed_at_utc text not null default '',
      display_ts_utc text not null default '',
      time_precision text not null default 'collector_ms',
      client_key text not null default '',
      client_label text not null default '',
      client_ip text not null default '',
      device_key text not null default '',
      channel text not null default 'Unknown',
      route text not null default 'Unknown',
      traffic_class text not null default 'client',
      destination text not null default '',
      destination_kind text not null default '',
      destination_ip text not null default '',
      destination_port text not null default '',
      dns_qname text not null default '',
      dns_answer_ip text not null default '',
      sni text not null default '',
      policy text not null default '',
      matched_rule text not null default '',
      outbound text not null default '',
      bytes integer not null default 0,
      via_vps_bytes integer not null default 0,
      direct_bytes integer not null default 0,
      unknown_bytes integer not null default 0,
      connections integer not null default 0,
      identity_confidence text not null default 'unknown',
      byte_confidence text not null default 'unknown',
      destination_confidence text not null default 'unknown',
      allocation_basis text not null default '',
      evidence_level text not null default '',
      confidence text not null default 'unknown',
      evidence_json text not null default '{}'
    );
    create index if not exists idx_traffic_facts_collected on traffic_facts(collected_at desc);
    create index if not exists idx_traffic_facts_client on traffic_facts(client_key, collected_at desc);
    create index if not exists idx_traffic_facts_destination on traffic_facts(destination, dns_qname, destination_ip);

    create table if not exists router_traffic_rollups (
      snapshot_id integer not null,
      collected_at text not null,
      kind text not null default 'total',
      layer text not null default '',
      window_start_utc text not null default '',
      window_msk_key text not null default '',
      client_key text not null default '',
      client_label text not null default '',
      client_ip text not null default '',
      channel text not null default 'Home Wi-Fi/LAN',
      route text not null default 'Unknown',
      traffic_class text not null default 'client',
      destination_ip text not null default '',
      bytes integer not null default 0,
      via_vps_bytes integer not null default 0,
      direct_bytes integer not null default 0,
      unknown_bytes integer not null default 0,
      flows integer not null default 0,
      source text not null default 'router_edge_rollup',
      evidence_json text not null default '{}',
      primary key (snapshot_id, kind, layer, window_start_utc, client_ip, channel, route, traffic_class, destination_ip)
    );
    create index if not exists idx_router_rollups_layer_window on router_traffic_rollups(kind, layer, window_start_utc);
    create index if not exists idx_router_rollups_client on router_traffic_rollups(client_key, window_start_utc);

    create table if not exists traffic_clients (
      snapshot_id integer not null,
      collected_at text not null,
      client_key text not null default '',
      client_label text not null default '',
      client_ip text not null default '',
      hostname text not null default '',
      mac_hash text not null default '',
      channel text not null default 'Unknown',
      route text not null default 'Unknown',
      traffic_class text not null default 'client',
      total_bytes integer not null default 0,
      via_vps_bytes integer not null default 0,
      direct_bytes integer not null default 0,
      unknown_bytes integer not null default 0,
      identity_confidence text not null default 'unknown',
      evidence_json text not null default '{}',
      primary key (snapshot_id, client_key, channel)
    );
    create index if not exists idx_traffic_clients_collected on traffic_clients(collected_at desc);

    create table if not exists traffic_dns_links (
      snapshot_id integer not null,
      collected_at text not null,
      client_key text not null default '',
      client_ip text not null default '',
      domain text not null default '',
      destination text not null default '',
      link_type text not null default '',
      confidence text not null default 'unknown',
      evidence_json text not null default '{}'
    );
    create index if not exists idx_traffic_dns_links_domain on traffic_dns_links(domain, collected_at desc);

    create table if not exists traffic_attribution_gaps (
      gap_id text primary key,
      snapshot_id integer not null,
      collected_at text not null,
      scope text not null default '',
      client_key text not null default '',
      client_label text not null default '',
      client_ip text not null default '',
      channel text not null default 'Unknown',
      route text not null default 'Unknown',
      destination text not null default '',
      bytes integer not null default 0,
      via_vps_bytes integer not null default 0,
      direct_bytes integer not null default 0,
      unknown_bytes integer not null default 0,
      reason text not null default '',
      allocation_basis text not null default '',
      evidence_level text not null default 'gap',
      evidence_json text not null default '{}'
    );
    create index if not exists idx_traffic_gaps_collected on traffic_attribution_gaps(collected_at desc);

    create table if not exists normalized_dns (
      snapshot_id integer not null,
      collected_at text not null,
      client text not null default '',
      client_ip text not null default '',
      domain text not null default '',
      qtype text not null default '',
      count integer not null default 0,
      answer_ip text not null default '',
      event_ts text not null default '',
      event_ts_utc text not null default '',
      observed_at_utc text not null default '',
      display_ts_utc text not null default '',
      time_precision text not null default 'collector_ms',
      ts_confidence text not null default '',
      confidence text not null default 'dns-interest',
      raw_json text not null
    );
    create index if not exists idx_normalized_dns_snapshot on normalized_dns(snapshot_id);

    create table if not exists normalized_health (
      snapshot_id integer not null,
      collected_at text not null,
      check_name text not null,
      status text not null default 'UNKNOWN',
      confidence text not null default 'unknown',
      detail text not null default '',
      raw_json text not null
    );
    create index if not exists idx_normalized_health_snapshot on normalized_health(snapshot_id);

    create table if not exists normalized_catalog (
      snapshot_id integer not null,
      collected_at text not null,
      domain text not null,
      entry_type text not null,
      source text not null default '',
      confidence text not null default 'unknown',
      raw_json text not null
    );
    create index if not exists idx_normalized_catalog_snapshot on normalized_catalog(snapshot_id);

    create table if not exists normalized_alerts (
      snapshot_id integer,
      snapshot_type text not null,
      collected_at text not null,
      severity text not null default 'warning',
      title text not null,
      status text not null default '',
      confidence text not null default 'unknown',
      evidence text not null default '',
      raw_json text not null
    );
    create index if not exists idx_normalized_alerts_collected on normalized_alerts(collected_at desc);

    create table if not exists hourly_traffic (
      hour_key text not null,
      route text not null default 'Unknown',
      bytes integer not null default 0,
      flows integer not null default 0,
      clients integer not null default 0,
      updated_at text not null,
      primary key (hour_key, route)
    );

      create table if not exists retention_runs (
      id integer primary key autoincrement,
      ran_at text not null,
      raw_deleted integer not null default 0,
      snapshot_rows_deleted integer not null default 0,
      backups_deleted integer not null default 0,
        backup_path text not null default ''
      );
      create table if not exists events (
        id integer primary key autoincrement,
         snapshot_id integer,
         event_type text not null,
         occurred_at text not null,
         event_ts_utc text not null default '',
         observed_at_utc text not null default '',
         display_ts_utc text not null default '',
         time_precision text not null default 'collector_ms',
         client text not null default '',
        channel text not null default 'Unknown',
        destination text not null default '',
        route text not null default 'Unknown',
        confidence text not null default 'unknown',
        summary text not null default '',
        event_id text not null default '',
        client_ip text not null default '',
        destination_ip text not null default '',
        destination_port text not null default '',
        dns_qname text not null default '',
        dns_answer_ip text not null default '',
        sni text not null default '',
        outbound text not null default '',
        matched_rule text not null default '',
        rule_set text not null default '',
        egress_ip text not null default '',
        egress_asn text not null default '',
        egress_country text not null default '',
        source_log text not null default '',
        evidence_json text not null default '{}'
      );
      create index if not exists idx_events_occurred on events(occurred_at desc);
      create table if not exists route_decisions (
         id integer primary key autoincrement,
         snapshot_id integer,
         occurred_at text not null,
         event_ts_utc text not null default '',
         observed_at_utc text not null default '',
         display_ts_utc text not null default '',
         time_precision text not null default 'collector_ms',
         client text not null default '',
        channel text not null default 'Unknown',
        destination text not null default '',
        route text not null default 'Unknown',
        outbound text not null default '',
        matched_rule text not null default '',
        visible_ip text not null default '',
        event_id text not null default '',
        client_ip text not null default '',
        destination_ip text not null default '',
        destination_port text not null default '',
        dns_qname text not null default '',
        dns_answer_ip text not null default '',
        sni text not null default '',
        rule_set text not null default '',
        egress_asn text not null default '',
        egress_country text not null default '',
        source_log text not null default '',
        confidence text not null default 'unknown',
        evidence_json text not null default '{}'
      );
      create index if not exists idx_route_decisions_occurred on route_decisions(occurred_at desc);
      create table if not exists live_cursors (
        source text primary key,
        cursor text not null default '',
        updated_at text not null
      );
      create table if not exists audit_log (
        id integer primary key autoincrement,
        actor text not null default 'local-console',
        action text not null,
        target text not null default '',
        status text not null default 'recorded',
        summary text not null default '',
        rollback_ref text not null default '',
        created_at text not null,
        evidence_json text not null default '{}'
      );
      create table if not exists notifications (
        id integer primary key autoincrement,
        type text not null,
        severity text not null default 'info',
        title text not null,
        status text not null default 'open',
        channel text not null default '',
        target text not null default '',
        created_at text not null,
        updated_at text not null,
        snoozed_until text not null default '',
        evidence_json text not null default '{}'
      );
      create table if not exists notification_settings (
        key text primary key,
        value_json text not null,
        updated_at text not null
      );
      create table if not exists catalog_reviews (
        id integer primary key autoincrement,
        domain text not null,
        decision text not null,
        reason text not null default '',
        status text not null default 'reviewed',
        created_at text not null,
        updated_at text not null
      );
      create table if not exists ops_runs (
        id integer primary key autoincrement,
        action text not null,
        status text not null,
        started_at text not null,
        finished_at text not null default '',
        summary text not null default '',
        evidence_json text not null default '{}'
      );

      create table if not exists read_model_state (
        model text primary key,
        source_version text not null default '',
        rebuilt_at text not null,
        row_count integer not null default 0,
        duration_ms integer not null default 0,
        status text not null default 'ok',
        detail text not null default ''
      );
      create table if not exists flow_sessions (
        id text primary key,
        snapshot_id integer,
         collected_at text not null,
         first_seen text not null default '',
         last_seen text not null default '',
         event_ts_utc text not null default '',
         observed_at_utc text not null default '',
         display_ts_utc text not null default '',
         time_precision text not null default 'collector_ms',
         client text not null default '',
        client_ip text not null default '',
        device_key text not null default '',
        channel text not null default 'Unknown',
        destination text not null default '',
        destination_ip text not null default '',
        destination_port text not null default '',
        protocol text not null default '',
        route text not null default 'Unknown',
        policy text not null default '',
        matched_rule text not null default '',
        outbound text not null default '',
        dns_qname text not null default '',
        dns_answer_ip text not null default '',
        sni text not null default '',
        egress_ip text not null default '',
        egress_asn text not null default '',
        egress_country text not null default '',
        ts_confidence text not null default '',
        bytes integer not null default 0,
        connections integer not null default 0,
        duration_seconds integer not null default 0,
        duration_confidence text not null default 'unknown',
        risk text not null default 'low',
        risk_reason text not null default '',
        confidence text not null default 'unknown',
        source_kind text not null default 'traffic',
        evidence_json text not null default '{}'
      );
      create table if not exists dns_query_log (
        id text primary key,
         snapshot_id integer,
         collected_at text not null,
         event_ts text not null default '',
         event_ts_utc text not null default '',
         observed_at_utc text not null default '',
         display_ts_utc text not null default '',
         time_precision text not null default 'collector_ms',
         client text not null default '',
        client_ip text not null default '',
        device_key text not null default '',
        domain text not null default '',
        qtype text not null default '',
        answer_ip text not null default '',
        route text not null default 'Unknown',
        catalog_status text not null default 'unknown',
        status text not null default 'OK',
        count integer not null default 0,
        risk text not null default 'low',
        confidence text not null default 'dns-interest',
        evidence_json text not null default '{}'
      );
      create table if not exists device_inventory (
        device_key text primary key,
        label text not null default '',
        ip text not null default '',
        hostname text not null default '',
        mac text not null default '',
        aliases_json text not null default '[]',
        profile text not null default '',
        trust_state text not null default 'unknown',
        device_type text not null default 'unknown',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
        confidence text not null default 'unknown',
        last_seen text not null default '',
        total_bytes integer not null default 0,
        via_vps_bytes integer not null default 0,
        direct_bytes integer not null default 0,
        unknown_bytes integer not null default 0,
        top_domains_json text not null default '[]',
        health_status text not null default 'unknown',
        risk text not null default 'low',
        evidence_json text not null default '{}'
      );
      create table if not exists alarm_events (
        id text primary key,
        snapshot_id integer,
        collected_at text not null,
        severity text not null default 'warning',
        source text not null default '',
        title text not null default '',
        status text not null default 'open',
        evidence text not null default '',
        suggested_action text not null default '',
        snoozed_until text not null default '',
        confidence text not null default 'unknown',
        risk text not null default 'medium',
        evidence_json text not null default '{}'
      );
      create table if not exists console_settings (
        key text primary key,
        value_json text not null,
        updated_at text not null
      );
      ${NETWORK_BOUNDARY_TABLE}
      ${DAILY_COUNTER_VOLUME_TABLE}
      create table if not exists console_page_summaries (
        page text primary key,
        source_version text not null default '',
        rebuilt_at text not null,
        payload_json text not null
      );
      create table if not exists client_traffic_5min (
        bucket_start_utc text not null,
        bucket_msk_key text not null,
        client_key text not null default '',
        client_label text not null default '',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
        confidence text not null default 'unknown',
        traffic_class text not null default 'client',
        bytes integer not null default 0,
        via_vps_bytes integer not null default 0,
        direct_bytes integer not null default 0,
        unknown_bytes integer not null default 0,
        flows integer not null default 0,
        connections integer not null default 0,
        observed_bytes integer not null default 0,
        attributed_bytes integer not null default 0,
        updated_at_utc text not null default '',
        primary key (bucket_start_utc, client_key, channel, route, confidence, traffic_class)
      );
      create table if not exists client_traffic_hourly (
        hour_msk_key text not null,
        hour_start_utc text not null,
        client_key text not null default '',
        client_label text not null default '',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
        confidence text not null default 'unknown',
        traffic_class text not null default 'client',
        bytes integer not null default 0,
        via_vps_bytes integer not null default 0,
        direct_bytes integer not null default 0,
        unknown_bytes integer not null default 0,
        observed_bytes integer not null default 0,
        attributed_bytes integer not null default 0,
        flows integer not null default 0,
        clients integer not null default 0,
        updated_at_utc text not null,
        primary key (hour_msk_key, client_key, channel, route, confidence, traffic_class)
      );
      create table if not exists client_traffic_daily (
        day_msk_key text not null,
        day_start_utc text not null,
        client_key text not null default '',
        client_label text not null default '',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
        confidence text not null default 'unknown',
        traffic_class text not null default 'client',
        bytes integer not null default 0,
        via_vps_bytes integer not null default 0,
        direct_bytes integer not null default 0,
        unknown_bytes integer not null default 0,
        observed_bytes integer not null default 0,
        attributed_bytes integer not null default 0,
        flows integer not null default 0,
        clients integer not null default 0,
        updated_at_utc text not null,
        primary key (day_msk_key, client_key, channel, route, confidence, traffic_class)
      );
      create table if not exists client_traffic_weekly (
        week_msk_key text not null,
        week_start_utc text not null,
        client_key text not null default '',
        client_label text not null default '',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
        confidence text not null default 'unknown',
        traffic_class text not null default 'client',
        bytes integer not null default 0,
        via_vps_bytes integer not null default 0,
        direct_bytes integer not null default 0,
        unknown_bytes integer not null default 0,
        observed_bytes integer not null default 0,
        attributed_bytes integer not null default 0,
        flows integer not null default 0,
        clients integer not null default 0,
        updated_at_utc text not null,
        primary key (week_msk_key, client_key, channel, route, confidence, traffic_class)
      );
      create table if not exists client_traffic_monthly (
        month_msk_key text not null,
        month_start_utc text not null,
        client_key text not null default '',
        client_label text not null default '',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
        confidence text not null default 'unknown',
        traffic_class text not null default 'client',
        bytes integer not null default 0,
        via_vps_bytes integer not null default 0,
        direct_bytes integer not null default 0,
        unknown_bytes integer not null default 0,
        observed_bytes integer not null default 0,
        attributed_bytes integer not null default 0,
        flows integer not null default 0,
        clients integer not null default 0,
        updated_at_utc text not null,
        primary key (month_msk_key, client_key, channel, route, confidence, traffic_class)
      );
      create table if not exists client_destination_traffic_5min (
        bucket_start_utc text not null,
        bucket_msk_key text not null,
        client_key text not null default '',
        client_label text not null default '',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
        confidence text not null default 'unknown',
        traffic_class text not null default 'client',
        destination_key text not null default '',
        bytes integer not null default 0,
        via_vps_bytes integer not null default 0,
        direct_bytes integer not null default 0,
        unknown_bytes integer not null default 0,
        flows integer not null default 0,
        connections integer not null default 0,
        observed_bytes integer not null default 0,
        attributed_bytes integer not null default 0,
        updated_at_utc text not null default '',
        primary key (bucket_start_utc, client_key, channel, route, confidence, traffic_class, destination_key)
      );
      create table if not exists client_destination_traffic_hourly (
        hour_msk_key text not null,
        hour_start_utc text not null,
        client_key text not null default '',
        client_label text not null default '',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
        confidence text not null default 'unknown',
        traffic_class text not null default 'client',
        destination_key text not null default '',
        bytes integer not null default 0,
        via_vps_bytes integer not null default 0,
        direct_bytes integer not null default 0,
        unknown_bytes integer not null default 0,
        observed_bytes integer not null default 0,
        attributed_bytes integer not null default 0,
        flows integer not null default 0,
        clients integer not null default 0,
        updated_at_utc text not null,
        primary key (hour_msk_key, client_key, channel, route, confidence, traffic_class, destination_key)
      );
      create table if not exists client_destination_traffic_daily (
        day_msk_key text not null,
        day_start_utc text not null,
        client_key text not null default '',
        client_label text not null default '',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
        confidence text not null default 'unknown',
        traffic_class text not null default 'client',
        destination_key text not null default '',
        bytes integer not null default 0,
        via_vps_bytes integer not null default 0,
        direct_bytes integer not null default 0,
        unknown_bytes integer not null default 0,
        observed_bytes integer not null default 0,
        attributed_bytes integer not null default 0,
        flows integer not null default 0,
        clients integer not null default 0,
        updated_at_utc text not null,
        primary key (day_msk_key, client_key, channel, route, confidence, traffic_class, destination_key)
      );
      create table if not exists client_destination_traffic_weekly (
        week_msk_key text not null,
        week_start_utc text not null,
        client_key text not null default '',
        client_label text not null default '',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
        confidence text not null default 'unknown',
        traffic_class text not null default 'client',
        destination_key text not null default '',
        bytes integer not null default 0,
        via_vps_bytes integer not null default 0,
        direct_bytes integer not null default 0,
        unknown_bytes integer not null default 0,
        observed_bytes integer not null default 0,
        attributed_bytes integer not null default 0,
        flows integer not null default 0,
        clients integer not null default 0,
        updated_at_utc text not null,
        primary key (week_msk_key, client_key, channel, route, confidence, traffic_class, destination_key)
      );
      create table if not exists client_destination_traffic_monthly (
        month_msk_key text not null,
        month_start_utc text not null,
        client_key text not null default '',
        client_label text not null default '',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
        confidence text not null default 'unknown',
        traffic_class text not null default 'client',
        destination_key text not null default '',
        bytes integer not null default 0,
        via_vps_bytes integer not null default 0,
        direct_bytes integer not null default 0,
        unknown_bytes integer not null default 0,
        observed_bytes integer not null default 0,
        attributed_bytes integer not null default 0,
        flows integer not null default 0,
        clients integer not null default 0,
        updated_at_utc text not null,
        primary key (month_msk_key, client_key, channel, route, confidence, traffic_class, destination_key)
      );
      create table if not exists dns_log_5min (
        bucket_start_utc text not null,
        bucket_msk_key text not null,
        client_key text not null default '',
        client_ip text not null default '',
        domain text not null default '',
        qtype text not null default '',
        catalog_status text not null default 'unknown',
        route text not null default 'Unknown',
        confidence text not null default 'dns-interest',
        query_count integer not null default 0,
        updated_at_utc text not null default '',
        primary key (bucket_start_utc, client_key, client_ip, domain, qtype, catalog_status, route)
      );
      create table if not exists dns_log_hourly (
        hour_msk_key text not null,
        hour_start_utc text not null,
        client_key text not null default '',
        client_ip text not null default '',
        domain text not null default '',
        qtype text not null default '',
        catalog_status text not null default 'unknown',
        route text not null default 'Unknown',
        confidence text not null default 'dns-interest',
        query_count integer not null default 0,
        updated_at_utc text not null default '',
        primary key (hour_msk_key, client_key, client_ip, domain, qtype, catalog_status, route)
      );
      create table if not exists dns_log_daily (
        day_msk_key text not null,
        day_start_utc text not null,
        client_key text not null default '',
        client_ip text not null default '',
        domain text not null default '',
        qtype text not null default '',
        catalog_status text not null default 'unknown',
        route text not null default 'Unknown',
        confidence text not null default 'dns-interest',
        query_count integer not null default 0,
        updated_at_utc text not null default '',
        primary key (day_msk_key, client_key, client_ip, domain, qtype, catalog_status, route)
      );
      create table if not exists dns_log_weekly (
        week_msk_key text not null,
        week_start_utc text not null,
        client_key text not null default '',
        client_ip text not null default '',
        domain text not null default '',
        qtype text not null default '',
        catalog_status text not null default 'unknown',
        route text not null default 'Unknown',
        confidence text not null default 'dns-interest',
        query_count integer not null default 0,
        updated_at_utc text not null default '',
        primary key (week_msk_key, client_key, client_ip, domain, qtype, catalog_status, route)
      );
      create table if not exists dns_log_monthly (
        month_msk_key text not null,
        month_start_utc text not null,
        client_key text not null default '',
        client_ip text not null default '',
        domain text not null default '',
        qtype text not null default '',
        catalog_status text not null default 'unknown',
        route text not null default 'Unknown',
        confidence text not null default 'dns-interest',
        query_count integer not null default 0,
        updated_at_utc text not null default '',
        primary key (month_msk_key, client_key, client_ip, domain, qtype, catalog_status, route)
      );
      create table if not exists top_clients_window (
        window text not null,
        traffic_class text not null default 'client',
        rank integer not null,
        client_key text not null default '',
        label text not null default '',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
        bytes integer not null default 0,
        via_vps_bytes integer not null default 0,
        direct_bytes integer not null default 0,
        unknown_bytes integer not null default 0,
        flows integer not null default 0,
        computed_at_utc text not null,
        primary key (window, traffic_class, rank)
      );
      create table if not exists top_destinations_window (
        window text not null,
        traffic_class text not null default 'client',
        rank integer not null,
        destination text not null default '',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
        bytes integer not null default 0,
        flows integer not null default 0,
        observed_bytes integer not null default 0,
        attributed_bytes integer not null default 0,
        computed_at_utc text not null,
        primary key (window, traffic_class, rank)
      );
      create table if not exists traffic_window_snapshots (
        kind text not null,
        window text not null,
        traffic_class text not null default 'client',
        window_start_utc text not null,
        window_end_utc text not null,
        source_version text not null default '',
        computed_at_utc text not null,
        payload_json text not null,
        primary key (kind, window, traffic_class)
      );
      create table if not exists client_traffic_by_lane (
        bucket_granularity text not null,
        bucket_key text not null,
        bucket_start_utc text not null,
        client_key text not null default '',
        client_label text not null default '',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
        confidence text not null default 'unknown',
        traffic_class text not null default 'unclassified',
        traffic_lane text not null default 'unknown_review',
        dns_category text not null default 'unknown_domain',
        decision_hint text not null default 'monitor',
        enrichment_status text not null default 'missing',
        bytes integer not null default 0,
        via_vps_bytes integer not null default 0,
        direct_bytes integer not null default 0,
        unknown_bytes integer not null default 0,
        flows integer not null default 0,
        destinations_count integer not null default 0,
        top_destinations_json text not null default '[]',
        first_seen_utc text not null default '',
        last_seen_utc text not null default '',
        updated_at_utc text not null default '',
        primary key (bucket_granularity, bucket_key, client_key, channel, route, confidence, traffic_class, traffic_lane, dns_category, decision_hint)
      );
      create table if not exists client_destination_by_lane (
        bucket_granularity text not null,
        bucket_key text not null,
        bucket_start_utc text not null,
        client_key text not null default '',
        client_label text not null default '',
        channel text not null default 'Unknown',
        route text not null default 'Unknown',
        confidence text not null default 'unknown',
        traffic_class text not null default 'unclassified',
        traffic_lane text not null default 'unknown_review',
        dns_category text not null default 'unknown_domain',
        decision_hint text not null default 'monitor',
        destination_key text not null default '',
        destination_label text not null default '',
        category text not null default 'unknown',
        provider text not null default '',
        traffic_role text not null default 'unknown',
        traffic_purpose text not null default 'unknown',
        source text not null default '',
        enrichment_status text not null default 'missing',
        bytes integer not null default 0,
        via_vps_bytes integer not null default 0,
        direct_bytes integer not null default 0,
        unknown_bytes integer not null default 0,
        flows integer not null default 0,
        first_seen_utc text not null default '',
        last_seen_utc text not null default '',
        updated_at_utc text not null default '',
        primary key (bucket_granularity, bucket_key, client_key, channel, route, confidence, traffic_class, traffic_lane, dns_category, decision_hint, destination_key)
      );
      create table if not exists client_route_evidence_defects (
        bucket_granularity text not null,
        bucket_key text not null,
        bucket_start_utc text not null,
        client_key text not null default '',
        client_label text not null default '',
        channel text not null default 'Unknown',
        destination_key text not null default '',
        destination_label text not null default '',
        traffic_lane text not null default 'unknown_review',
        dns_category text not null default 'unknown_domain',
        category text not null default 'unknown',
        provider text not null default '',
        route_evidence text not null default 'unknown_route',
        route text not null default 'Unknown',
        intended_route text not null default 'Unknown',
        route_verification text not null default 'unknown',
        route_status text not null default 'unknown',
        matched_ipset text not null default '',
        bytes integer not null default 0,
        via_vps_bytes integer not null default 0,
        direct_bytes integer not null default 0,
        unknown_bytes integer not null default 0,
        flows integer not null default 0,
        first_seen_utc text not null default '',
        last_seen_utc text not null default '',
        updated_at_utc text not null default '',
        primary key (bucket_granularity, bucket_key, client_key, channel, destination_key, traffic_lane, dns_category, route_evidence, route, intended_route, route_verification, route_status, matched_ipset)
      );
      create table if not exists aggregate_state (
        model text not null,
        window_key text not null,
        source_snapshot_id text not null default '',
        built_until_utc text not null default '',
        status text not null default 'ok',
        detail_json text not null default '{}',
        updated_at_utc text not null,
        primary key (model, window_key)
      );
      create table if not exists destination_enrichment (
        destination_key text primary key,
        kind text not null,
        value text not null,
        normalized_value text not null,
        category text not null default 'unknown',
        provider text not null default '',
        action_hint text not null default 'monitor',
        traffic_class text not null default 'unclassified',
        traffic_lane text not null default 'unknown_review',
        dns_category text not null default 'unknown_domain',
        traffic_role text not null default 'unknown',
        traffic_purpose text not null default 'unknown',
        decision_hint text not null default 'monitor',
        human_explanation text not null default '',
        source text not null default 'local_rules',
        confidence text not null default 'unknown',
        reason_code text not null default '',
        sources_json text not null default '[]',
        evidence_sources_json text not null default '[]',
        evidence_json text not null default '{}',
        first_seen text not null,
        last_seen text not null,
        expires_at text not null default ''
      );
      create table if not exists ip_prefix_catalog (
        prefix_cidr text primary key,
        range_start text not null default '',
        range_end text not null default '',
        range_start_u32 integer not null default 0,
        range_end_u32 integer not null default 0,
        asn text not null default '',
        asn_org text not null default '',
        provider text not null default '',
        country text not null default '',
        registry text not null default '',
        source text not null default 'local',
        updated_at_utc text not null default ''
      );
      create table if not exists ip_enrichment_cache (
        ip text primary key,
        prefix_cidr text not null default '',
        asn text not null default '',
        asn_org text not null default '',
        provider text not null default '',
        category_hint text not null default '',
        traffic_lane_hint text not null default '',
        dns_category_hint text not null default '',
        decision_hint text not null default '',
        country text not null default '',
        registry text not null default '',
        source text not null default '',
        confidence text not null default 'unknown',
        lookup_status text not null default 'pending',
        raw_json text not null default '{}',
        first_seen_utc text not null default '',
        last_seen_utc text not null default '',
        updated_at_utc text not null default '',
        expires_at_utc text not null default ''
      );
      create table if not exists decision_candidates (
        candidate_id text primary key,
        snapshot_id integer,
        destination_key text not null default '',
        client_key text not null default '',
        client_ip text not null default '',
        proposed_action text not null,
        confidence text not null default 'unknown',
        reason_code text not null default '',
        explanation text not null default '',
        status text not null default 'pending',
        applied integer not null default 0,
        created_at_utc text not null,
        updated_at_utc text not null,
        evidence_json text not null default '{}'
      );
      create table if not exists filter_rules (
        rule_id text primary key,
        scope text not null,
        match_kind text not null,
        match_value text not null,
        action text not null,
        priority integer not null default 100,
        enabled integer not null default 0,
        dry_run integer not null default 1,
        reason text not null default '',
        created_by text not null default 'operator',
        created_at_utc text not null,
        updated_at_utc text not null,
        evidence_json text not null default '{}'
      );
      create table if not exists filter_decisions (
        decision_id text primary key,
        snapshot_id text not null,
        observed_at_utc text not null,
        rule_id text not null,
        client_key text not null default '',
        client_ip text not null default '',
        destination text not null default '',
        destination_ip text not null default '',
        matched_field text not null default '',
        matched_value text not null default '',
        would_have_action text not null,
        applied integer not null default 0,
        evidence_json text not null default '{}'
      );
    `);
  addColumnIfMissing(db, "normalized_devices", "hostname", "text not null default ''");
    addColumnIfMissing(db, "normalized_devices", "mac", "text not null default ''");
    addColumnIfMissing(db, "normalized_devices", "channel", "text not null default 'Unknown'");
  addColumnIfMissing(db, "normalized_flows", "channel", "text not null default 'Unknown'");
  for (const table of APP_EVIDENCE_TABLES) addColumnIfMissing(db, table, "app_evidence_json", "text not null default ''");
  for (const [table, columns] of Object.entries({
      normalized_flows: {
      client_ip: "text not null default ''",
      destination_ip: "text not null default ''",
      destination_port: "text not null default ''",
      dns_qname: "text not null default ''",
      dns_answer_ip: "text not null default ''",
      sni: "text not null default ''",
      outbound: "text not null default ''",
      matched_rule: "text not null default ''",
      rule_set: "text not null default ''",
      egress_ip: "text not null default ''",
      egress_asn: "text not null default ''",
      egress_country: "text not null default ''",
      event_ts: "text not null default ''",
      event_ts_utc: "text not null default ''",
      observed_at_utc: "text not null default ''",
      display_ts_utc: "text not null default ''",
      time_precision: "text not null default 'collector_ms'",
      ts_confidence: "text not null default ''",
      source_log: "text not null default ''",
      traffic_class: "text not null default 'client'",
      via_vps_bytes: "integer not null default 0",
      direct_bytes: "integer not null default 0",
      unknown_bytes: "integer not null default 0",
      bytes_up: "integer not null default 0",
      bytes_down: "integer not null default 0",
        route_source: "text not null default ''",
        route_basis: "text not null default ''",
        matched_ipset: "text not null default ''",
        intended_route: "text not null default 'Unknown'",
        route_verification: "text not null default ''",
        route_status: "text not null default 'unknown'",
        dns_link_id: "text not null default ''",
        dns_link_confidence: "text not null default ''",
        dns_status: "text not null default 'no_match'",
        dns_ts_source: "text not null default ''",
        accounting_status: "text not null default 'ok'",
      },
    normalized_dns: {
      client_ip: "text not null default ''",
      answer_ip: "text not null default ''",
      event_ts: "text not null default ''",
      event_ts_utc: "text not null default ''",
      observed_at_utc: "text not null default ''",
      display_ts_utc: "text not null default ''",
      time_precision: "text not null default 'collector_ms'",
      ts_confidence: "text not null default ''",
    },
    flow_sessions: {
      dns_qname: "text not null default ''",
      dns_answer_ip: "text not null default ''",
      sni: "text not null default ''",
      egress_ip: "text not null default ''",
      egress_asn: "text not null default ''",
      egress_country: "text not null default ''",
      event_ts_utc: "text not null default ''",
      observed_at_utc: "text not null default ''",
      display_ts_utc: "text not null default ''",
      time_precision: "text not null default 'collector_ms'",
      ts_confidence: "text not null default ''",
      traffic_class: "text not null default 'client'",
      via_vps_bytes: "integer not null default 0",
      direct_bytes: "integer not null default 0",
      unknown_bytes: "integer not null default 0",
      bytes_up: "integer not null default 0",
      bytes_down: "integer not null default 0",
        route_source: "text not null default ''",
        route_basis: "text not null default ''",
        matched_ipset: "text not null default ''",
        intended_route: "text not null default 'Unknown'",
        route_verification: "text not null default ''",
        route_status: "text not null default 'unknown'",
        dns_link_id: "text not null default ''",
        dns_link_confidence: "text not null default ''",
        dns_status: "text not null default 'no_match'",
        dns_ts_source: "text not null default ''",
        accounting_status: "text not null default 'ok'",
      },
    events: {
      event_id: "text not null default ''",
      client_ip: "text not null default ''",
      destination_ip: "text not null default ''",
      destination_port: "text not null default ''",
      dns_qname: "text not null default ''",
      dns_answer_ip: "text not null default ''",
      sni: "text not null default ''",
      outbound: "text not null default ''",
      matched_rule: "text not null default ''",
      rule_set: "text not null default ''",
      egress_ip: "text not null default ''",
      egress_asn: "text not null default ''",
      egress_country: "text not null default ''",
      source_log: "text not null default ''",
      event_ts_utc: "text not null default ''",
      observed_at_utc: "text not null default ''",
      display_ts_utc: "text not null default ''",
      time_precision: "text not null default 'collector_ms'",
    },
    route_decisions: {
      event_id: "text not null default ''",
      client_ip: "text not null default ''",
      destination_ip: "text not null default ''",
      destination_port: "text not null default ''",
      dns_qname: "text not null default ''",
      dns_answer_ip: "text not null default ''",
      sni: "text not null default ''",
      rule_set: "text not null default ''",
      egress_asn: "text not null default ''",
      egress_country: "text not null default ''",
      source_log: "text not null default ''",
      event_ts_utc: "text not null default ''",
      observed_at_utc: "text not null default ''",
      display_ts_utc: "text not null default ''",
      time_precision: "text not null default 'collector_ms'",
    },
    dns_query_log: {
      event_ts_utc: "text not null default ''",
      observed_at_utc: "text not null default ''",
      display_ts_utc: "text not null default ''",
      time_precision: "text not null default 'collector_ms'",
    },
    dns_log_5min: {
      client_ip: "text not null default ''",
    },
  })) {
      for (const [column, definition] of Object.entries(columns)) addColumnIfMissing(db, table, column, definition);
  }
  for (const [table, columns] of Object.entries({
      traffic_facts: {
        protocol: "text not null default ''",
        bytes_up: "integer not null default 0",
        bytes_down: "integer not null default 0",
        route_source: "text not null default ''",
        route_basis: "text not null default ''",
        matched_ipset: "text not null default ''",
        egress_iface: "text not null default ''",
        fwmark: "text not null default ''",
        intended_route: "text not null default 'Unknown'",
        route_verification: "text not null default ''",
        route_status: "text not null default 'unknown'",
        dns_link_id: "text not null default ''",
        dns_link_confidence: "text not null default ''",
        dns_status: "text not null default 'no_match'",
        dns_ts_source: "text not null default ''",
        accounting_status: "text not null default 'ok'",
      },
      traffic_dns_links: {
      id: "text not null default ''",
      destination_ip: "text not null default ''",
      destination_port: "text not null default ''",
      protocol: "text not null default ''",
        dns_answer_ip: "text not null default ''",
        dns_event_ts_utc: "text not null default ''",
        dns_ts_source: "text not null default ''",
        flow_event_ts_utc: "text not null default ''",
      },
      destination_enrichment: {
        traffic_class: "text not null default 'unclassified'",
        traffic_lane: "text not null default 'unknown_review'",
        dns_category: "text not null default 'unknown_domain'",
        traffic_role: "text not null default 'unknown'",
        traffic_purpose: "text not null default 'unknown'",
        decision_hint: "text not null default 'monitor'",
        human_explanation: "text not null default ''",
        source: "text not null default 'local_rules'",
        evidence_sources_json: "text not null default '[]'",
      },
      decision_candidates: {
        snapshot_id: "integer",
        client_ip: "text not null default ''",
        applied: "integer not null default 0",
      },
      ip_prefix_catalog: {
        range_start: "text not null default ''",
        range_end: "text not null default ''",
        range_start_u32: "integer not null default 0",
        range_end_u32: "integer not null default 0",
      },
      client_route_evidence_defects: {
        destination_key: "text not null default ''",
        destination_label: "text not null default ''",
        traffic_lane: "text not null default 'unknown_review'",
        dns_category: "text not null default 'unknown_domain'",
        category: "text not null default 'unknown'",
        provider: "text not null default ''",
      },
  })) {
    for (const [column, definition] of Object.entries(columns)) addColumnIfMissing(db, table, column, definition);
  }
  db.exec(`
    create unique index if not exists idx_events_event_id on events(event_id) where event_id != '';
    create index if not exists idx_events_live_dns on events(occurred_at desc, id desc) where event_type in ('dns.query','dns.answer');
    ${LIVE_CLASS_INDEXES}
    ${VISIBLE_FLOW_INDEX}
    create index if not exists idx_catalog_domain_time on normalized_catalog(${CATALOG_DOMAIN}, collected_at);
    create unique index if not exists idx_route_decisions_event_id on route_decisions(event_id) where event_id != '';
    create index if not exists idx_flow_sessions_time on flow_sessions(last_seen desc, first_seen desc);
    create index if not exists idx_normalized_flows_fact_id on normalized_flows(json_extract(raw_json, '$.fact_id'))
      where snapshot_type = 'traffic_facts' and json_valid(raw_json);
    -- Older writers created this identical partial index under both names.
    drop index if exists idx_normalized_flows_fact_identity;
    create index if not exists idx_traffic_facts_snapshot on traffic_facts(snapshot_id);
    create index if not exists idx_traffic_facts_expiry
      on traffic_facts(coalesce(nullif(event_ts_utc, ''), collected_at), traffic_class);
    create index if not exists idx_normalized_flows_expiry
      on normalized_flows(coalesce(nullif(event_ts_utc, ''), collected_at), traffic_class);
    create index if not exists idx_traffic_dns_links_snapshot on traffic_dns_links(snapshot_id);
    create index if not exists idx_traffic_dns_links_expiry on traffic_dns_links(collected_at);
    create index if not exists idx_normalized_alerts_snapshot on normalized_alerts(snapshot_id);
    create index if not exists idx_flow_sessions_mobile_time on flow_sessions(
      coalesce(nullif(display_ts_utc, ''), nullif(last_seen, ''), collected_at) desc, id desc);
    create index if not exists idx_flow_sessions_snapshot_bytes on flow_sessions(snapshot_id, bytes desc, last_seen desc, collected_at desc, id);
    create index if not exists idx_flow_sessions_filters on flow_sessions(route, channel, confidence, risk, client, destination);
    create index if not exists idx_flow_sessions_destination on flow_sessions(destination, destination_ip, destination_port);
    create index if not exists idx_dns_query_log_time on dns_query_log(event_ts desc, collected_at desc);
    create index if not exists idx_dns_query_log_mobile_time on dns_query_log(
      coalesce(nullif(display_ts_utc, ''), nullif(event_ts_utc, ''), nullif(event_ts, ''), collected_at));
    create index if not exists idx_dns_query_log_filters on dns_query_log(route, catalog_status, status, client, domain);
    create index if not exists idx_device_inventory_activity on device_inventory(last_seen desc, total_bytes desc, route);
    create index if not exists idx_alarm_events_status on alarm_events(status, severity, collected_at desc);
    create index if not exists idx_normalized_flows_fast on normalized_flows(snapshot_id, collected_at desc, event_ts desc, client, route, channel, confidence);
    create index if not exists idx_normalized_flows_destination on normalized_flows(snapshot_id, destination, destination_ip, dns_qname);
    create index if not exists idx_normalized_devices_fast on normalized_devices(collected_at desc, label, device_id, channel, route);
    create index if not exists idx_normalized_flows_recent on normalized_flows(collected_at);
    create index if not exists idx_normalized_flows_aggregate_time on normalized_flows(${FLOW_TIME});
    create index if not exists idx_flow_sessions_aggregate_time on flow_sessions(${SESSION_TIME});
    create index if not exists idx_normalized_dns_recent on normalized_dns(collected_at);
    create index if not exists idx_normalized_dns_utc on normalized_dns(${DNS_RANGE_TIME});
    create index if not exists idx_normalized_catalog_recent on normalized_catalog(collected_at);
    create index if not exists idx_normalized_devices_recent on normalized_devices(collected_at);
    -- Five-minute primary keys already lead with UTC. Larger layers use Moscow
    -- labels in their keys, while retention and partial rebuilds use UTC ranges.
    create index if not exists idx_cdth_utc on client_destination_traffic_hourly(hour_start_utc);
    create index if not exists idx_cdtd_utc on client_destination_traffic_daily(day_start_utc);
    create index if not exists idx_dlh_utc on dns_log_hourly(hour_start_utc);
    create index if not exists idx_dld_utc on dns_log_daily(day_start_utc);
    create index if not exists idx_ctl_utc on client_traffic_by_lane(bucket_start_utc, bucket_granularity);
    create index if not exists idx_cdl_utc on client_destination_by_lane(bucket_start_utc, bucket_granularity);
    create index if not exists idx_cred_utc on client_route_evidence_defects(bucket_start_utc, bucket_granularity);
    create index if not exists idx_ct5_msk on client_traffic_5min(bucket_msk_key desc);
    create index if not exists idx_ct5_class_msk on client_traffic_5min(traffic_class, bucket_msk_key desc);
    create index if not exists idx_ct5_client_msk on client_traffic_5min(client_key, bucket_msk_key desc);
    create index if not exists idx_cth_msk on client_traffic_hourly(hour_msk_key desc);
    create index if not exists idx_cth_class_msk on client_traffic_hourly(traffic_class, hour_msk_key desc);
    create index if not exists idx_ctd_msk on client_traffic_daily(day_msk_key desc);
    create index if not exists idx_ctw_msk on client_traffic_weekly(week_msk_key desc);
    create index if not exists idx_ctm_msk on client_traffic_monthly(month_msk_key desc);
    create index if not exists idx_cdt5_msk on client_destination_traffic_5min(bucket_msk_key desc);
    create index if not exists idx_cdth_msk on client_destination_traffic_hourly(hour_msk_key desc);
    create index if not exists idx_cdtd_msk on client_destination_traffic_daily(day_msk_key desc);
    create index if not exists idx_cdtw_msk on client_destination_traffic_weekly(week_msk_key desc);
    create index if not exists idx_cdtm_msk on client_destination_traffic_monthly(month_msk_key desc);
    create index if not exists idx_ctl_client_lane on client_traffic_by_lane(client_key, bucket_granularity, traffic_lane, bucket_start_utc desc);
    create index if not exists idx_ctl_lane_time on client_traffic_by_lane(bucket_granularity, traffic_lane, bucket_start_utc desc);
    create index if not exists idx_cdl_client_lane on client_destination_by_lane(client_key, bucket_granularity, traffic_lane, bucket_start_utc desc);
    create index if not exists idx_cdl_destination on client_destination_by_lane(destination_key, bucket_start_utc desc);
    create index if not exists idx_cred_route_evidence on client_route_evidence_defects(bucket_granularity, route_evidence, bucket_start_utc desc);
    create index if not exists idx_cred_client on client_route_evidence_defects(client_key, bucket_granularity, bucket_start_utc desc);
    create index if not exists idx_cred_destination on client_route_evidence_defects(destination_key, bucket_start_utc desc);
    create index if not exists idx_dl5_msk on dns_log_5min(bucket_msk_key desc);
    create index if not exists idx_dl5_domain on dns_log_5min(domain, bucket_msk_key desc);
    create index if not exists idx_dlh_msk on dns_log_hourly(hour_msk_key desc);
    create index if not exists idx_dld_msk on dns_log_daily(day_msk_key desc);
    create index if not exists idx_dlw_msk on dns_log_weekly(week_msk_key desc);
    create index if not exists idx_dlm_msk on dns_log_monthly(month_msk_key desc);
    create index if not exists idx_tws_window on traffic_window_snapshots(kind, window, traffic_class, computed_at_utc desc);
    create index if not exists idx_traffic_dns_links_client_dest on traffic_dns_links(client_ip, destination_ip, collected_at desc);
    create index if not exists idx_traffic_dns_links_client_dest_id on traffic_dns_links(client_ip, destination_ip, id, collected_at);
    create index if not exists idx_traffic_dns_links_domain_answer on traffic_dns_links(domain, dns_answer_ip, collected_at desc);
    create index if not exists idx_traffic_facts_client_dest on traffic_facts(client_ip, destination_ip, event_ts_utc desc);
    create index if not exists idx_destination_enrichment_class on destination_enrichment(traffic_class, category, last_seen desc);
    create index if not exists idx_ip_enrichment_cache_status on ip_enrichment_cache(lookup_status, updated_at_utc desc);
    create index if not exists idx_ip_enrichment_cache_prefix on ip_enrichment_cache(prefix_cidr);
    create index if not exists idx_ip_prefix_catalog_v4_range on ip_prefix_catalog(range_start_u32, range_end_u32);
    create index if not exists idx_decision_candidates_status on decision_candidates(status, updated_at_utc desc);
      create index if not exists idx_decision_candidates_updated on decision_candidates(updated_at_utc desc);
      create index if not exists idx_destination_enrichment_last_seen on destination_enrichment(last_seen desc);
    create index if not exists idx_decision_candidates_destination on decision_candidates(destination_key, client_key, updated_at_utc desc);
    create index if not exists idx_filter_rules_match on filter_rules(scope, match_kind, match_value);
    create index if not exists idx_filter_rules_enabled on filter_rules(enabled, priority);
    create index if not exists idx_filter_decisions_obs on filter_decisions(observed_at_utc desc);
    create index if not exists idx_filter_decisions_rule on filter_decisions(rule_id, observed_at_utc desc);
    create index if not exists idx_filter_decisions_client on filter_decisions(client_key, observed_at_utc desc);
  `);

  for (const version of [6, 7, 8, 9, 10, 12, 13, 14, 15, MIGRATION_VERSION]) {
    db.prepare("insert or ignore into schema_migrations(version, applied_at) values (?, ?)").run(
      version,
      new Date().toISOString()
    );
  }
}

export function pruneOperationalTables(db, now = new Date().toISOString()) {
  const { compact, rawDays, fineDays: fineAggregateDays } = trafficRetentionPolicy();
  const aggregateDays = trafficRetentionDays(process.env.GHOSTROUTE_AGGREGATE_RETENTION_DAYS, 35, 31);
  const dailyAggregateDays = trafficRetentionDays(process.env.GHOSTROUTE_DAILY_AGGREGATE_RETENTION_DAYS, 90, 35);
  const dnsFineDays = trafficRetentionDays(process.env.GHOSTROUTE_DNS_FINE_RETENTION_DAYS, 1);
  const dnsDailyDays = trafficRetentionDays(process.env.GHOSTROUTE_DNS_DAILY_RETENTION_DAYS, 90, 35);
  const serviceHours = Math.min(compact ? 24 : 90 * 24, Math.max(1, number(process.env.GHOSTROUTE_SERVICE_RAW_RETENTION_HOURS || 24)));
  const unclassifiedHours = Math.min(compact ? 24 : 90 * 24, Math.max(1, number(process.env.GHOSTROUTE_UNCLASSIFIED_RAW_RETENTION_HOURS || 24)));
  const filterDays = trafficRetentionDays(process.env.GHOSTROUTE_FILTER_DECISION_RETENTION_DAYS, 30);
  const errorDays = Math.max(1, number(process.env.GHOSTROUTE_COLLECTOR_ERROR_RETENTION_DAYS || 14));
  const cutoff = (days) => new Date(Date.parse(now) - days * 86400000).toISOString();
  const cutoffHours = (hours) => new Date(Date.parse(now) - hours * 3600000).toISOString();
  const rawCutoff = cutoff(rawDays);
  const serviceCutoff = cutoffHours(serviceHours);
  const result = {
    normalized_flows: 0,
    flow_sessions: 0,
    normalized_dns: 0,
    events: 0,
    route_decisions: 0,
    collector_errors: 0,
    traffic_facts: 0,
    traffic_clients: 0,
    traffic_dns_links: 0,
    traffic_attribution_gaps: 0,
    client_traffic_5min: 0,
    client_traffic_hourly: 0,
    client_traffic_daily: 0,
    dns_log_5min: 0,
    dns_log_hourly: 0,
    dns_log_daily: 0,
    filter_decisions: 0,
    payloads_stripped: 0,
    superseded_traffic_fact_snapshots: 0,
  };
  const latestTrafficFactsSnapshot = db
    .prepare("select id from snapshots where type = 'traffic_facts' order by collected_at desc, id desc limit 1")
    .pluck()
    .get();
  if (latestTrafficFactsSnapshot !== undefined) {
    db.exec("drop table if exists temp.old_traffic_fact_snapshots");
    db.exec("create temp table old_traffic_fact_snapshots(id integer primary key)");
    const latestId = number(latestTrafficFactsSnapshot);
    const oldSnapshotInsert = db.prepare("insert or ignore into old_traffic_fact_snapshots(id) values (?)");
    for (const row of db.prepare("select id from snapshots where type = 'traffic_facts' and id != ? and collected_at < ?").all(latestId, rawCutoff)) {
      oldSnapshotInsert.run(number(row.id));
    }
    for (const row of db.prepare("select distinct snapshot_id as id from normalized_flows where snapshot_type = 'traffic_facts' and snapshot_id != ? and collected_at < ?").all(latestId, rawCutoff)) {
      oldSnapshotInsert.run(number(row.id));
    }
    for (const row of db.prepare("select distinct snapshot_id as id from traffic_facts where snapshot_id != ? and collected_at < ?").all(latestId, rawCutoff)) {
      oldSnapshotInsert.run(number(row.id));
    }
    for (const row of db.prepare("select distinct snapshot_id as id from traffic_clients where snapshot_id != ? and collected_at < ?").all(latestId, rawCutoff)) {
      oldSnapshotInsert.run(number(row.id));
    }
    for (const row of db.prepare("select distinct snapshot_id as id from traffic_dns_links where snapshot_id != ? and collected_at < ?").all(latestId, rawCutoff)) {
      oldSnapshotInsert.run(number(row.id));
    }
    result.traffic_facts += db.prepare("delete from traffic_facts where snapshot_id in (select id from old_traffic_fact_snapshots)").run().changes;
    result.normalized_flows += db.prepare("delete from normalized_flows where snapshot_type = 'traffic_facts' and snapshot_id in (select id from old_traffic_fact_snapshots)").run().changes;
    result.flow_sessions += db.prepare("delete from flow_sessions where snapshot_id in (select id from old_traffic_fact_snapshots)").run().changes;
    result.traffic_dns_links += db.prepare("delete from traffic_dns_links where snapshot_id in (select id from old_traffic_fact_snapshots)").run().changes;
    result.traffic_attribution_gaps += db.prepare("delete from traffic_attribution_gaps where snapshot_id in (select id from old_traffic_fact_snapshots)").run().changes;
    result.traffic_clients += db.prepare("delete from traffic_clients where snapshot_id in (select id from old_traffic_fact_snapshots)").run().changes;
    result.superseded_traffic_fact_snapshots += db.prepare("delete from snapshots where type = 'traffic_facts' and id in (select id from old_traffic_fact_snapshots)").run().changes;
    db.exec("drop table if exists temp.old_traffic_fact_snapshots");
  }
  result.normalized_flows += db.prepare("delete from normalized_flows where collected_at < ?").run(rawCutoff).changes;
  result.normalized_devices = db.prepare("delete from normalized_devices where collected_at < ?").run(rawCutoff).changes;
  for (const table of ["normalized_catalog", "normalized_health"]) {
    result[table] = db.prepare(`delete from ${table} where collected_at < ?
      and snapshot_id not in (select max(id) from snapshots group by type)`).run(rawCutoff).changes;
  }
  result.router_traffic_rollups = db.prepare("delete from router_traffic_rollups where collected_at < ?").run(rawCutoff).changes;
  result.decision_candidates = db.prepare("delete from decision_candidates where applied = 0 and status = 'pending' and updated_at_utc < ?").run(rawCutoff).changes;
  const flowTime = compact ? "coalesce(nullif(event_ts_utc, ''), collected_at)" : "collected_at";
  result.normalized_flows += db.prepare(`delete from normalized_flows where traffic_class not in ('client', 'personal_cloud') and ${flowTime} < ?`).run(serviceCutoff).changes;
  result.normalized_dns += db.prepare("delete from normalized_dns where collected_at < ?").run(rawCutoff).changes;
  result.events += db.prepare("delete from events where occurred_at < ?").run(rawCutoff).changes;
  result.route_decisions += db.prepare("delete from route_decisions where occurred_at < ?").run(rawCutoff).changes;
  result.collector_errors += db.prepare("delete from collector_errors where collected_at < ?").run(cutoff(errorDays)).changes;
  result.traffic_facts += db.prepare("delete from traffic_facts where traffic_class in ('client', 'personal_cloud') and coalesce(nullif(event_ts_utc, ''), collected_at) < ?").run(rawCutoff).changes;
  result.traffic_facts += db.prepare("delete from traffic_facts where traffic_class = 'service_background' and coalesce(nullif(event_ts_utc, ''), collected_at) < ?").run(serviceCutoff).changes;
  result.traffic_facts += db.prepare("delete from traffic_facts where traffic_class not in ('client', 'personal_cloud', 'service_background') and coalesce(nullif(event_ts_utc, ''), collected_at) < ?").run(cutoffHours(unclassifiedHours)).changes;
  result.traffic_dns_links += db.prepare("delete from traffic_dns_links where collected_at < ?").run(rawCutoff).changes;
  result.traffic_attribution_gaps += db.prepare("delete from traffic_attribution_gaps where collected_at < ?").run(rawCutoff).changes;
  if (!compact) {
    result.client_traffic_5min += db.prepare("delete from client_traffic_5min where bucket_start_utc < ?").run(cutoff(fineAggregateDays)).changes;
    result.dns_log_5min += db.prepare("delete from dns_log_5min where bucket_start_utc < ?").run(cutoff(dnsFineDays)).changes;
    result.client_traffic_hourly += db.prepare("delete from client_traffic_hourly where hour_start_utc < ?").run(cutoff(aggregateDays)).changes;
    result.client_traffic_daily += db.prepare("delete from client_traffic_daily where day_start_utc < ?").run(cutoff(dailyAggregateDays)).changes;
    result.dns_log_hourly += db.prepare("delete from dns_log_hourly where hour_start_utc < ?").run(cutoff(aggregateDays)).changes;
    result.dns_log_daily += db.prepare("delete from dns_log_daily where day_start_utc < ?").run(cutoff(dnsDailyDays)).changes;
  }
  result.filter_decisions += db.prepare("delete from filter_decisions where observed_at_utc < ?").run(cutoff(filterDays)).changes;
  const history = pruneTrafficHistory(db, now);
  if (compact) {
    result.traffic_history = history;
    for (const [table, count] of Object.entries(history.deleted)) {
      if (table in result) result[table] += count;
    }
  } else result.traffic_history_90d = history;
  result.payloads_stripped += pruneSnapshotPayloads(db, now);
  return result;
}

function writeReadModelState(db, model, sourceVersion, rowCount, startedAt, status = "ok", detail = "") {
  db.prepare(`
    insert into read_model_state(model, source_version, rebuilt_at, row_count, duration_ms, status, detail)
    values (?, ?, ?, ?, ?, ?, ?)
    on conflict(model) do update set
      source_version = excluded.source_version,
      rebuilt_at = excluded.rebuilt_at,
      row_count = excluded.row_count,
      duration_ms = excluded.duration_ms,
      status = excluded.status,
      detail = excluded.detail
  `).run(model, sourceVersion, new Date().toISOString(), rowCount, Math.max(0, Date.now() - startedAt), status, detail);
}

function readModelLimit(name, fallback) {
  const parsed = Number(process.env[name] || fallback);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function latestSnapshotPayloads(db, types) {
  const latest = db.prepare(`select id, type, collected_at, source, payload_json from snapshots
    where type = ? order by collected_at desc, id desc limit 1`);
  const result = {};
  for (const type of types) {
    const row = latest.get(type);
    if (!row) continue;
    result[row.type] = {
      id: row.id,
      type: row.type,
      collected_at: row.collected_at,
      source: row.source,
      payload: parseJson(row.payload_json, {}),
    };
  }
  return result;
}

function preparedStatus(value, fallback = "UNKNOWN") {
  return text(value || fallback, fallback).toUpperCase();
}

function preparedDetail(value, fallback = "not observed") {
  const detail = text(value || "").trim();
  return detail || fallback;
}

function compactPreparedCheck(row) {
  return {
    id: text(row.id || row.name || row.check || row.label || row.probe),
    label: text(row.label || row.name || row.check || row.probe || row.id || "check"),
    probe: text(row.probe || row.check || row.name || row.id || ""),
    component: text(row.component || ""),
    status: preparedStatus(row.status),
    summary: preparedDetail(row.summary || row.message || row.detail || row.evidence, ""),
    message: preparedDetail(row.message || row.detail || row.summary || row.evidence, ""),
    evidence: preparedDetail(row.evidence || row.detail || row.message || "", ""),
    suggested_action: text(row.suggested_action || row.suggestedAction || ""),
    confidence: confidence(row.confidence, "unknown"),
  };
}

export function buildPreparedMobileHomeSummary(db, rebuiltAt, healthSummary = {}) {
  const { startUtc, endUtc } = mskWindowBounds("today", rebuiltAt);
  const flows = db.prepare(`
    select id, snapshot_id, collected_at, first_seen, last_seen, event_ts_utc, observed_at_utc,
           display_ts_utc, time_precision, client, client_ip, device_key, channel, destination,
           destination_ip, destination_port, protocol, route, policy, matched_rule, outbound,
           dns_qname, dns_answer_ip, sni, confidence, traffic_class, via_vps_bytes, direct_bytes,
           unknown_bytes, bytes, connections
      from flow_sessions
     where coalesce(nullif(display_ts_utc, ''), nullif(last_seen, ''), collected_at) >= ?
       and coalesce(nullif(display_ts_utc, ''), nullif(last_seen, ''), collected_at) <= ?
       and (bytes > 0 or connections > 1)
       and lower(coalesce(nullif(client, ''), nullif(client_ip, ''), nullif(device_key, ''), 'unknown')) not in ('unknown', 'not observed')
       and lower(coalesce(nullif(destination, ''), nullif(dns_qname, ''), nullif(sni, ''), nullif(destination_ip, ''), '')) not in ('', 'unknown', 'unknown destination', 'n/a')
       and lower(coalesce(traffic_class, 'client')) in ('client', 'personal_cloud')
       and coalesce(evidence_json, '') not like '%"accounting_bucket":true%'
       and coalesce(evidence_json, '') not like '%"device_counter":true%'
      order by coalesce(nullif(display_ts_utc, ''), nullif(last_seen, ''), collected_at) desc, id desc
     limit 5
   `).all(startUtc, endUtc).map((row) => ({
    id: text(row.id),
    snapshot_id: row.snapshot_id,
    collected_at: text(row.collected_at),
    first_seen: text(row.first_seen),
    last_seen: text(row.last_seen),
    event_ts_utc: text(row.event_ts_utc),
    observed_at_utc: text(row.observed_at_utc),
    display_ts_utc: text(row.display_ts_utc),
    time_precision: text(row.time_precision || "collector_ms"),
    client: text(row.client || row.client_ip || row.device_key || "Unknown client"),
    client_ip: text(row.client_ip),
    device_key: text(row.device_key),
    channel: text(row.channel || "Unknown"),
    destination: text(row.destination),
    destination_ip: text(row.destination_ip),
    destination_port: text(row.destination_port),
    protocol: text(row.protocol),
    route: text(row.route || "Unknown"),
    confidence: confidence(row.confidence),
    bytes: number(row.bytes),
    total_bytes: number(row.bytes),
    connections: number(row.connections),
    dns_qname: text(row.dns_qname),
    dns_answer_ip: text(row.dns_answer_ip),
    sni: text(row.sni),
    outbound: text(row.outbound),
    matched_rule: text(row.matched_rule || row.policy),
    rule_set: text(row.policy),
    traffic_class: text(row.traffic_class || "client"),
    via_vps_bytes: number(row.via_vps_bytes),
    direct_bytes: number(row.direct_bytes),
    unknown_bytes: number(row.unknown_bytes),
  }));

  const dnsRows = db.prepare(`
    select id, snapshot_id, collected_at, event_ts, event_ts_utc, observed_at_utc, display_ts_utc,
           time_precision, client, client_ip, device_key, domain, qtype, answer_ip, route,
           catalog_status, status, count, risk, confidence
      from dns_query_log
     where coalesce(nullif(display_ts_utc, ''), nullif(event_ts_utc, ''), nullif(event_ts, ''), collected_at) >= ?
       and coalesce(nullif(display_ts_utc, ''), nullif(event_ts_utc, ''), nullif(event_ts, ''), collected_at) <= ?
       and lower(coalesce(domain, '')) not in ('', 'unknown', 'n/a')
       and lower(coalesce(nullif(client, ''), nullif(client_ip, ''), nullif(device_key, ''), 'unknown')) not in ('unknown', 'not observed')
     order by count desc, coalesce(nullif(display_ts_utc, ''), nullif(event_ts, ''), collected_at) desc, id desc
     limit 5
   `).all(startUtc, endUtc).map((row) => ({
    id: text(row.id),
    snapshot_id: row.snapshot_id,
    collected_at: text(row.collected_at),
    event_ts: text(row.event_ts),
    event_ts_utc: text(row.event_ts_utc),
    observed_at_utc: text(row.observed_at_utc),
    display_ts_utc: text(row.display_ts_utc),
    time_precision: text(row.time_precision || "collector_ms"),
    client: text(row.client || row.client_ip || row.device_key || "Unknown client"),
    client_ip: text(row.client_ip),
    device_key: text(row.device_key),
    destination: text(row.domain),
    domain: text(row.domain),
    dns_qname: text(row.domain),
    qtype: text(row.qtype),
    answer_ip: text(row.answer_ip),
    dns_answer_ip: text(row.answer_ip),
    route: text(row.route || "Unknown"),
    catalog_status: text(row.catalog_status || "unknown"),
    status: text(row.status || "OK"),
    count: number(row.count),
    risk: text(row.risk || "low"),
    confidence: confidence(row.confidence, "dns-interest"),
  }));

  const preparedClients = parseJson(db.prepare(`
    select payload_json from traffic_window_snapshots
     where kind = 'clients' and window = 'today' and traffic_class = 'all'
       and window_start_utc = ?
  `).get(startUtc)?.payload_json).rows || [];
  const clients = preparedClients.filter((row) => number(row.total_bytes ?? row.bytes) > 0)
    .sort((a, b) => number(b.total_bytes ?? b.bytes) - number(a.total_bytes ?? a.bytes))
    .slice(0, 5).map((row) => ({
      ...row,
      id: text(row.id || row.client_key || row.device_key || row.label),
      total_bytes: number(row.total_bytes ?? row.bytes),
    }));
  const live = [
    ...db.prepare(`
      select 'event' as kind, id, event_type, occurred_at, event_ts_utc, observed_at_utc,
             display_ts_utc, time_precision, client, client_ip, channel, destination,
             dns_qname, destination_ip, route, confidence, summary, source_log
        from events
        where occurred_at >= ? and occurred_at <= ?
       order by occurred_at desc, id desc
       limit 5
    `).all(startUtc, endUtc),
    ...db.prepare(`
      select 'route_decision' as kind, id, 'route.decision' as event_type, occurred_at,
             event_ts_utc, observed_at_utc, display_ts_utc, time_precision, client, client_ip,
             channel, destination, dns_qname, destination_ip, route, confidence, '' as summary,
             source_log
        from route_decisions
        where occurred_at >= ? and occurred_at <= ?
       order by occurred_at desc, id desc
       limit 5
    `).all(startUtc, endUtc),
  ].sort((a, b) => String(b.occurred_at || "").localeCompare(String(a.occurred_at || "")) || number(b.id) - number(a.id))
    .slice(0, 5)
    .map((row) => {
      const client = text(row.client || row.client_ip);
      const source = lower(row.source_log);
      const origin = client && !["unknown", "not observed"].includes(client.toLowerCase())
        ? client
        : source.includes("dnsmasq") ? "Router DNS service"
          : source.includes("sing-box") ? "Router/sing-box"
            : String(row.event_type || "").includes("collector") ? "Collector" : "System";
      return {
        id: `${row.kind}:${row.id}`,
        source_kind: text(row.kind),
        event_type: text(row.event_type || "route.decision"),
        occurred_at: text(row.occurred_at),
        event_ts_utc: text(row.event_ts_utc),
        observed_at_utc: text(row.observed_at_utc),
        display_ts_utc: text(row.display_ts_utc),
        time_precision: text(row.time_precision || "collector_ms"),
        origin,
        client: text(row.client),
        client_ip: text(row.client_ip),
        channel: text(row.channel || "Unknown"),
        destination: text(row.destination || row.dns_qname || row.summary || row.destination_ip),
        dns_qname: text(row.dns_qname),
        destination_ip: text(row.destination_ip),
        route: text(row.route || "Unknown"),
        confidence: confidence(row.confidence),
        summary: text(row.summary),
        source_log: text(row.source_log),
      };
    });

  return {
    rebuiltAt,
    snapshotTimes: healthSummary.snapshotTimes || {},
    statusCards: Array.isArray(healthSummary.statusCards) ? healthSummary.statusCards : [],
    alarmCounts: healthSummary.alarmCounts || {},
    totals: healthSummary.totals || {},
    alarms: Array.isArray(healthSummary.alarms) ? healthSummary.alarms.slice(0, 5) : [],
    flows,
    dnsRows,
    clients,
    live,
  };
}

function buildPreparedHealthSummary(db, rebuiltAt) {
  const snapshots = latestSnapshotPayloads(db, ["traffic_summary", "health", "leaks", "deploy_gate"]);
  const health = snapshots.health?.payload || {};
  const leaks = snapshots.leaks?.payload || {};
  const deployGate = snapshots.deploy_gate?.payload || null;
  const leakSignals = Array.isArray(leaks.leaks) ? leaks.leaks : [];
  const leakEvidence = Array.isArray(leaks.evidence) ? leaks.evidence : [];
  const deployChecks = Array.isArray(deployGate?.checks) ? deployGate.checks.map(compactPreparedCheck).slice(0, 10) : [];
  const healthChecks = [
    ...(Array.isArray(health.checks) ? health.checks : []),
    ...(Array.isArray(leaks.checks) ? leaks.checks : []),
  ].map(compactPreparedCheck).slice(0, 20);
  const alarms = db
    .prepare(
      `select id, collected_at, severity, source, title, status, evidence, suggested_action, confidence, risk, evidence_json
         from alarm_events
        order by case lower(severity)
          when 'critical' then 0
          when 'crit' then 0
          when 'error' then 0
          when 'warning' then 1
          when 'warn' then 1
          when 'review' then 1
          else 2
        end, collected_at desc
        limit 10`
    )
    .all()
    .map((row) => ({
      id: text(row.id),
      collected_at: text(row.collected_at),
      severity: text(row.severity || "warning"),
      source: text(row.source || "snapshot"),
      title: text(row.title || "alarm"),
      status: text(row.status || "open"),
      evidence: text(row.evidence || ""),
      suggested_action: text(row.suggested_action || ""),
      confidence: confidence(row.confidence, "unknown"),
      risk: text(row.risk || "medium"),
    }));
  const alarmStats = db.prepare(`
    select count(*) as total,
           sum(case when lower(status) in ('open','active','warn','warning','critical','review') then 1 else 0 end) as active,
           sum(case when lower(severity) in ('critical','crit','error') then 1 else 0 end) as critical,
           sum(case when lower(severity) in ('warning','warn','review') then 1 else 0 end) as warning,
           sum(case when lower(severity) = 'info' then 1 else 0 end) as info
      from alarm_events
  `).get();
  const statusCards = [
    { label: "Router", status: preparedStatus(health.services?.router || health.overall), detail: preparedDetail(health.router?.product) },
    { label: "Reality", status: preparedStatus(health.services?.reality), detail: "home ingress / reality-out" },
    { label: "DNS", status: preparedStatus(health.services?.dns), detail: "dnscrypt + policy" },
    { label: "IPv6", status: preparedStatus(health.services?.ipv6), detail: "not in routing scope" },
    { label: "Rule-set", status: preparedStatus(health.services?.rule_set_sync), detail: "catalog mirror" },
    { label: "Leaks", status: preparedStatus(leaks.overall), detail: `${leakSignals.length} signals` },
  ];
  const traffic = snapshots.traffic_summary?.payload || {};
  const totals = traffic.totals || {};
  return {
    rebuiltAt,
    snapshotTimes: Object.fromEntries(
      Object.entries(snapshots).map(([type, row]) => [type, row.collected_at || ""])
    ),
    statusCards,
    alarmCounts: {
      total: number(alarmStats?.total),
      active: number(alarmStats?.active),
      critical: number(alarmStats?.critical),
      warning: number(alarmStats?.warning),
      info: number(alarmStats?.info),
    },
    alarms,
    deployGate: deployGate
      ? {
          status: preparedStatus(deployGate.overall_status || deployGate.status),
          mode: text(deployGate.mode || ""),
          estimated_duration: text(deployGate.estimated_duration || ""),
          generated_at: text(deployGate.generated_at || snapshots.deploy_gate?.collected_at || ""),
          checks: deployChecks,
        }
      : null,
    health: {
      overall: preparedStatus(health.overall),
      checks: healthChecks,
    },
    leaks: {
      overall: preparedStatus(leaks.overall),
      confidence: confidence(leaks.confidence, "unknown"),
      leakSignals: leakSignals.length,
      evidenceRows: leakEvidence.length,
      checks: (Array.isArray(leaks.checks) ? leaks.checks : []).map(compactPreparedCheck).slice(0, 10),
      evidence: leakEvidence.map(compactPreparedCheck).slice(0, 10),
    },
    totals: {
      observedBytes: number(totals.client_observed_bytes),
      viaVpsBytes: number(totals.via_vps_bytes),
      directBytes: number(totals.direct_bytes),
      unknownBytes: number(totals.unknown_bytes),
    },
  };
}

function stableId(prefix, row) {
  const raw = parseJson(row.raw_json || row.evidence_json, {});
  return text(row.event_id || raw.event_id || `${prefix}:${row.rowid || row.id || row.snapshot_id || "row"}`);
}

function primaryTime(row) {
  return text(row.display_ts_utc || row.event_ts_utc || row.event_ts || row.occurred_at || row.collected_at || row.created_at || "");
}

function policyForFlow(row) {
  if (text(row.matched_rule)) return text(row.matched_rule);
  if (text(row.rule_set)) return text(row.rule_set);
  if (text(row.outbound) === "reality-out" || text(row.route) === "VPS") return "STEALTH_DOMAINS";
  if (text(row.outbound) === "direct-out" || text(row.route) === "Direct") return "DEFAULT_DIRECT";
  return "not observed";
}

function riskForFlow(row) {
  const raw = `${JSON.stringify(row)} ${text(row.destination)} ${text(row.matched_rule)} ${text(row.rule_set)}`.toLowerCase();
  const route = text(row.route);
  const bytes = aggregateTotalBytes(row);
  if (raw.includes("leak") || raw.includes("suspicious") || raw.includes("blocked")) {
    return { risk: "high", reason: "source evidence marks this flow as suspicious" };
  }
  if (route === "Direct" && (raw.includes("stealth_domains") || raw.includes("managed domain"))) {
    return { risk: "high", reason: "managed-looking destination used direct route" };
  }
  if (!text(row.destination) || text(row.destination).toLowerCase().includes("unknown")) {
    return { risk: bytes > 25 * 1024 * 1024 ? "high" : "medium", reason: "destination attribution is incomplete" };
  }
  if (text(row.confidence) === "dns-interest") {
    return { risk: "medium", reason: "DNS interest is not traffic proof" };
  }
  return { risk: "low", reason: "route matches available evidence" };
}

function durationSeconds(row, raw) {
  const value = number(raw.duration_seconds || raw.duration || row.duration_seconds);
  return Math.max(0, Math.round(value));
}

function queryStatusForDns(match, row) {
  const status = catalogStatus(match);
  if (status === "blocked") return "Blocked";
  if (status === "candidate") return "Review";
  if (lower(row.confidence) === "unknown") return "Review";
  return "OK";
}

function riskForDns(match, row) {
  const status = catalogStatus(match);
  if (status === "blocked") return "high";
  if (status === "candidate") return "medium";
  if (!text(row.answer_ip) && text(row.qtype).toUpperCase() !== "AAAA") return "medium";
  return "low";
}

function severityRisk(severity) {
  const value = lower(severity);
  if (["critical", "crit", "high", "error"].includes(value)) return "high";
  if (["warning", "warn", "medium", "review"].includes(value)) return "medium";
  return "low";
}

function suggestedActionForAlarm(row) {
  const title = lower(row.title || row.evidence);
  if (title.includes("dns leak")) return "Run leak-check and inspect DNS/IPv6 evidence.";
  if (title.includes("managed") && title.includes("direct")) return "Open Flow Explorer and review catalog/rule-set evidence.";
  if (title.includes("stale")) return "Run a fresh Console collection and check collector logs.";
  if (title.includes("collector")) return "Check read-only collector command output and SSH forced-command access.";
  if (title.includes("catalog")) return "Open Catalog review before preparing any apply action.";
  return "Review source evidence before changing runtime state.";
}

function deviceTypeFrom(row) {
  const raw = parseJson(row.raw_json || row.evidence_json, {});
  const textValue = lower(`${raw.device_type || ""} ${raw.role || ""} ${row.label || ""}`);
  if (textValue.includes("iphone") || textValue.includes("mobile")) return "mobile";
  if (textValue.includes("ipad") || textValue.includes("tablet")) return "tablet";
  if (textValue.includes("macbook") || textValue.includes("laptop")) return "laptop";
  if (textValue.includes("apple tv") || textValue.includes("media")) return "media";
  return text(raw.device_type || raw.role || "unknown");
}

function trustStateFrom(row) {
  const raw = parseJson(row.raw_json || row.evidence_json, {});
  if (raw.trusted === true || raw.trust_state === "trusted") return "trusted";
  if (lower(row.label).includes("unknown") || lower(row.device_id).includes("unknown")) return "unknown";
  if (text(row.device_id) || text(raw.profile) || text(raw.client_key)) return "known";
  return "unknown";
}

function dnsLogInsert(db) {
  return db.prepare(`
    insert or replace into dns_query_log(id, snapshot_id, collected_at, event_ts,
      event_ts_utc, observed_at_utc, display_ts_utc, time_precision, client, client_ip,
      device_key, domain, qtype, answer_ip, route, catalog_status, status, count, risk,
      confidence, evidence_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
}

function appendLiveDns(dnsInsert, catalogMatch, liveDnsRows) {
  let dnsCount = 0;
  for (const row of liveDnsRows) {
    const domain = text(row.dns_qname);
    if (!domain) continue;
    const match = catalogMatchFor(domain, catalogMatch);
    const timing = {
      eventTsUtc: text(row.event_ts_utc || row.occurred_at || ""),
      observedAtUtc: text(row.observed_at_utc || row.collected_at),
      displayTsUtc: text(row.display_ts_utc || row.occurred_at || row.collected_at),
      timePrecision: text(row.time_precision || (row.event_ts_utc ? "event_ms" : "collector_ms")),
    };
    dnsInsert.run(
      `dns:e:${row.id}`,
      row.snapshot_id,
      row.collected_at,
      row.occurred_at,
      timing.eventTsUtc,
      timing.observedAtUtc,
      timing.displayTsUtc,
      timing.timePrecision,
      text(row.client),
      text(row.client_ip),
      identityKey(row),
      domain,
      text(parseJson(row.evidence_json, {}).query_type || ""),
      text(row.dns_answer_ip),
      routeForDns(match, row),
      catalogStatus(match),
      queryStatusForDns(match, row),
      1,
      riskForDns(match, row),
      confidence(row.confidence, "dns-interest"),
      json({ ...parseJson(row.evidence_json, {}), catalog_match: match?.domain || "" })
    );
    dnsCount += 1;
  }
  return dnsCount;
}

function fillDeviceInventory(db, flowTopDomains, cutoff = "") {
  const deviceLimit = readModelLimit("GHOSTROUTE_READ_MODEL_DEVICE_LIMIT", 5000);
  const deviceInsert = db.prepare(`
    insert into device_inventory(device_key, label, ip, hostname, mac, aliases_json, profile, trust_state,
      device_type, channel, route, confidence, last_seen, total_bytes, via_vps_bytes, direct_bytes,
      unknown_bytes, top_domains_json, health_status, risk, evidence_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    on conflict(device_key) do update set
      label = excluded.label,
      ip = coalesce(nullif(excluded.ip, ''), device_inventory.ip),
      hostname = coalesce(nullif(excluded.hostname, ''), device_inventory.hostname),
      mac = coalesce(nullif(excluded.mac, ''), device_inventory.mac),
      aliases_json = excluded.aliases_json,
      profile = coalesce(nullif(excluded.profile, ''), device_inventory.profile),
      trust_state = excluded.trust_state,
      device_type = excluded.device_type,
      channel = excluded.channel,
      route = excluded.route,
      confidence = excluded.confidence,
      last_seen = max(device_inventory.last_seen, excluded.last_seen),
      total_bytes = device_inventory.total_bytes + excluded.total_bytes,
      via_vps_bytes = device_inventory.via_vps_bytes + excluded.via_vps_bytes,
      direct_bytes = device_inventory.direct_bytes + excluded.direct_bytes,
      unknown_bytes = device_inventory.unknown_bytes + excluded.unknown_bytes,
      top_domains_json = excluded.top_domains_json,
      health_status = excluded.health_status,
      risk = excluded.risk,
      evidence_json = excluded.evidence_json
  `);
  const deviceRows = db.prepare("select rowid, * from normalized_devices order by collected_at desc, rowid desc limit ?").all(deviceLimit);
  for (const device of deviceRows) {
    if (device.collected_at < cutoff) break;
    const raw = parseJson(device.raw_json, {});
    const row = observedDeviceRow(device, raw);
    const key = identityKey(row);
    const vps = number(row.via_vps_bytes);
    const direct = number(row.direct_bytes);
    const total = number(row.total_bytes);
    const unknown = Math.max(0, total - vps - direct);
    const topMap = flowTopDomains.get(key) || new Map();
    const topDomains = Array.from(topMap.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([domain, bytes]) => ({ domain, bytes }));
    const risk = lower(row.label).includes("unknown") ? "medium" : "low";
    deviceInsert.run(
      key,
      text(row.label || raw.device_label || row.device_id || key),
      text(row.ip || raw.ip || raw.client_ip || ""),
      text(raw.hostname || raw.host || ""),
      text(raw.mac || raw.mac_address || ""),
      json([row.label, row.device_id, raw.profile, raw.client].filter(Boolean)),
      text(raw.profile || row.device_id || ""),
      trustStateFrom(row),
      deviceTypeFrom(row),
      text(row.channel || inferChannel(raw)),
      routeFromSplit(vps, direct, unknown),
      confidence(row.confidence),
      text(row.collected_at),
      total,
      vps,
      direct,
      unknown,
      json(topDomains),
      "unknown",
      risk,
      json({ ...raw, normalized_rowid: row.rowid })
    );
  }
  return number(db.prepare("select count(*) as count from device_inventory").get().count);
}

function writePageSummaries(db, now, sourceVersion) {
  const summarySourceVersion = compactSourceVersion(sourceVersion);
  const healthSummary = buildPreparedHealthSummary(db, now);
  const summaryInsert = db.prepare(`
    insert or replace into console_page_summaries(page, source_version, rebuilt_at, payload_json)
    values (?, ?, ?, ?)
  `);
  summaryInsert.run("health_mobile", summarySourceVersion, now, json(healthSummary));
  summaryInsert.run("health_shell", summarySourceVersion, now, json(healthSummary));
  summaryInsert.run("mobile_home", summarySourceVersion, now, json(buildPreparedMobileHomeSummary(db, now, healthSummary)));
  summaryInsert.run("live_mobile", summarySourceVersion, now, json({
    rebuiltAt: now,
    snapshotTimes: healthSummary.snapshotTimes,
    statusCards: healthSummary.statusCards,
    alarmCounts: healthSummary.alarmCounts,
    totals: healthSummary.totals,
  }));
  return 4;
}

function refreshLiveDns(db, cutoff) {
  const limit = readModelLimit("GHOSTROUTE_READ_MODEL_LIVE_DNS_LIMIT", 10000);
  // Only maintain the live portion of the bounded log. Normalized DNS rows
  // and all accounting aggregates belong to the full pass.
  db.prepare(`delete from dns_query_log where id glob 'dns:e:*'
    and id not in (select 'dns:e:' || id from (${RECENT_LIVE_DNS}))`).run(cutoff, limit);
  const missing = db.prepare(`
    select id, snapshot_id, occurred_at as collected_at, occurred_at, client, client_ip,
           dns_qname, dns_answer_ip, confidence, evidence_json
      from events e where id in (${RECENT_LIVE_DNS})
       and not exists (select 1 from dns_query_log d where d.id = 'dns:e:' || e.id)
  `).all(cutoff, limit);
  const lookup = db.prepare(`select domain, entry_type from normalized_catalog
    where ${CATALOG_DOMAIN} = ? order by collected_at desc, rowid desc limit 1`);
  appendLiveDns(dnsLogInsert(db), matchDomainSuffix(key => lookup.get(key)), missing);
  return db.prepare("select count(*) from dns_query_log").pluck().get();
}

function refreshCompactModels(db, type, id) {
  const started = Date.now();
  const now = new Date(started).toISOString();
  // Source-specific cleanup follows publication. Exclude expired rows from
  // this transaction even on the first successful poll after a long gap.
  const cutoff = new Date(started - trafficRetentionPolicy().rawDays * 86400000).toISOString();
  const source = `${type}:${id}`;
  if (type === "traffic_summary") {
    // Keep detail from the last full pass. Replacing the bounded inventory
    // prevents repeated summary counters from accumulating across refreshes.
    const topDomains = new Map(db.prepare("select device_key, top_domains_json from device_inventory").all()
      .map(row => [row.device_key, new Map(parseJson(row.top_domains_json, []).map(item => [item.domain, item.bytes]))]));
    db.prepare("delete from device_inventory").run();
    writeReadModelState(db, "device_inventory", source, fillDeviceInventory(db, topDomains, cutoff), started);
  } else {
    writeReadModelState(db, "dns_query_log", source, refreshLiveDns(db, cutoff), started);
  }
  writeReadModelState(db, "console_page_summaries", source, writePageSummaries(db, now, source), started);
}

// A writer cannot insert while a better-sqlite3 read cursor is open. The
// source is stable within the transaction. Bound wide JSON rows per page.
function* recentModelRows(db, table, limit) {
  const page = db.prepare(`select rowid, * from ${table} order by collected_at desc, rowid desc limit ? offset ?`);
  for (let offset = 0; offset < limit; offset += 512) {
    const rows = page.all(Math.min(512, limit - offset), offset);
    yield* rows;
    if (rows.length < 512) break;
  }
}

export function rebuildObservabilityReadModels(db) {
  const startedAt = Date.now();
  const sourceVersion = readModelSourceVersion(db);
  const now = new Date().toISOString();
  let flowCount = 0;
  let dnsCount = 0;
  let deviceCount = 0;
  let alarmCount = 0;
  let summaryCount = 0;
  const flowLimit = readModelLimit("GHOSTROUTE_READ_MODEL_FLOW_LIMIT", 5000);
  const dnsLimit = readModelLimit("GHOSTROUTE_READ_MODEL_DNS_LIMIT", 20000);
  const liveDnsLimit = readModelLimit("GHOSTROUTE_READ_MODEL_LIVE_DNS_LIMIT", 10000);
  const alarmLimit = readModelLimit("GHOSTROUTE_READ_MODEL_ALARM_LIMIT", 2000);

  db.transaction(() => {
    db.prepare("delete from flow_sessions").run();
    db.prepare("delete from dns_query_log").run();
    db.prepare("delete from device_inventory").run();
    db.prepare("delete from alarm_events").run();
    db.prepare("delete from console_page_summaries").run();

    const catalogMatch = buildCatalogMatcher(db);
      const flowInsert = db.prepare(`
        insert into flow_sessions(id, snapshot_id, collected_at, first_seen, last_seen,
          event_ts_utc, observed_at_utc, display_ts_utc, time_precision, client, client_ip,
        device_key, channel, destination, destination_ip, destination_port, protocol, route, intended_route, policy,
        matched_rule, outbound, dns_qname, dns_answer_ip, sni, egress_ip, egress_asn, egress_country,
        ts_confidence, traffic_class, via_vps_bytes, direct_bytes, unknown_bytes, route_verification, route_status,
        dns_link_id, dns_link_confidence, dns_status, dns_ts_source, accounting_status, bytes, connections,
        duration_seconds, duration_confidence, risk, risk_reason, confidence, source_kind, evidence_json)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
    const flowRows = recentModelRows(db, "normalized_flows", flowLimit);
    const flowTopDomains = new Map();
    for (const row of flowRows) {
      const raw = parseJson(row.raw_json, {});
      if (raw.accounting_bucket || raw.device_counter) continue;
      const seen = primaryTime(row) || row.collected_at;
      const timing = {
        eventTsUtc: text(row.event_ts_utc || row.event_ts || ""),
        observedAtUtc: text(row.observed_at_utc || row.collected_at),
        displayTsUtc: text(row.display_ts_utc || seen || row.collected_at),
        timePrecision: text(row.time_precision || (row.event_ts_utc ? "event_ms" : "collector_ms")),
      };
      const risk = riskForFlow(row);
      const key = identityKey(row, raw);
      const source = { ...raw, ...row };
      const destination = resolvedTrafficDestination(source);
      const dnsQname = resolvedDnsQname(source);
      const rawSplit = signedByteSplit(source, row.route, number(row.bytes));
      const trafficClass = text(row.traffic_class || flowTrafficClass(source), "client");
      const duration = durationSeconds(row, raw);
      flowInsert.run(
        `flow:${row.rowid}`,
        row.snapshot_id,
        row.collected_at,
        seen,
        seen,
        timing.eventTsUtc,
        timing.observedAtUtc,
        timing.displayTsUtc,
        timing.timePrecision,
        text(row.client),
        text(row.client_ip),
        key,
        text(row.channel || inferChannel(raw)),
        destination,
        text(row.destination_ip),
        text(row.destination_port),
        text(row.protocol),
        text(row.route || routeFromTraffic(raw), "Unknown"),
        intendedRoute(row),
        policyForFlow(row),
        text(row.matched_rule),
        text(row.outbound),
        dnsQname,
        text(row.dns_answer_ip),
        text(row.sni),
        text(row.egress_ip),
        text(row.egress_asn),
        text(row.egress_country),
        text(row.ts_confidence),
        trafficClass,
        rawSplit.viaVpsBytes,
        rawSplit.directBytes,
        rawSplit.unknownBytes,
        text(row.route_verification || ""),
        routeStatus(row),
        text(row.dns_link_id || ""),
        text(row.dns_link_confidence || ""),
        dnsStatus(row),
        dnsTsSource(row),
        text(row.accounting_status || "ok"),
        number(row.bytes),
        number(row.connections),
        duration,
        duration > 0 ? confidence(row.duration_confidence || "exact", "estimated") : "unknown",
        risk.risk,
        risk.reason,
        confidence(row.confidence),
        text(row.snapshot_type || "traffic"),
        json({ ...raw, normalized_rowid: row.rowid, intended_route: intendedRoute(row), route_status: routeStatus(row), dns_status: dnsStatus(row), dns_ts_source: dnsTsSource(row) })
      );
      flowCount += 1;
      if (destination && destination !== "unknown destination") {
        const current = flowTopDomains.get(key) || new Map();
        current.set(destination, number(current.get(destination)) + number(row.bytes || row.connections || 1));
        flowTopDomains.set(key, current);
      }
    }

    const dnsInsert = dnsLogInsert(db);
    const dnsRows = recentModelRows(db, "normalized_dns", dnsLimit);
    for (const row of dnsRows) {
      const raw = parseJson(row.raw_json, {});
      const match = catalogMatchFor(row.domain, catalogMatch);
      const status = queryStatusForDns(match, row);
      const timing = {
        eventTsUtc: text(row.event_ts_utc || row.event_ts || ""),
        observedAtUtc: text(row.observed_at_utc || row.collected_at),
        displayTsUtc: text(row.display_ts_utc || primaryTime(row) || row.collected_at),
        timePrecision: text(row.time_precision || (row.event_ts_utc ? "event_ms" : "collector_ms")),
      };
      dnsInsert.run(
        `dns:n:${row.rowid}`,
        row.snapshot_id,
        row.collected_at,
        primaryTime(row) || row.collected_at,
        timing.eventTsUtc,
        timing.observedAtUtc,
        timing.displayTsUtc,
        timing.timePrecision,
        text(row.client),
        text(row.client_ip || raw.client_ip || raw.ip),
        identityKey(row, raw),
        text(row.domain),
        text(row.qtype),
        text(row.answer_ip),
        routeForDns(match, row),
        catalogStatus(match),
        status,
        number(row.count || 1),
        riskForDns(match, row),
        confidence(row.confidence, "dns-interest"),
        json({ ...raw, catalog_match: match?.domain || "" })
      );
      dnsCount += 1;
    }
    const liveDnsRows = db
      .prepare("select id, snapshot_id, occurred_at as collected_at, occurred_at, client, client_ip, dns_qname, dns_answer_ip, confidence, evidence_json from events where event_type in ('dns.query','dns.answer') order by occurred_at desc, id desc limit ?")
      .all(liveDnsLimit);
    dnsCount += appendLiveDns(dnsInsert, catalogMatch, liveDnsRows);

    deviceCount = fillDeviceInventory(db, flowTopDomains);

    const alarmInsert = db.prepare(`
      insert or replace into alarm_events(id, snapshot_id, collected_at, severity, source, title, status,
        evidence, suggested_action, snoozed_until, confidence, risk, evidence_json)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // The current alarm view is based on the latest observation of each source;
    // older normalized alerts remain available as history, not active alarms.
    const alertRows = db.prepare(`
      select a.rowid, a.* from normalized_alerts a
      where a.snapshot_id in (select max(id) from snapshots group by type)
      order by a.collected_at desc, a.rowid desc limit ?
    `).all(alarmLimit);
    for (const row of alertRows) {
      const raw = parseJson(row.raw_json, {});
      const severity = lower(row.severity || raw.severity || "warning");
      const title = text(row.title || raw.title || raw.label || raw.probe || "alert");
      alarmInsert.run(
        `alarm:${row.rowid}`,
        row.snapshot_id,
        row.collected_at,
        severity,
        text(row.snapshot_type || raw.source || "snapshot"),
        title,
        text(row.status || "open"),
        text(row.evidence || raw.evidence || raw.message || ""),
        suggestedActionForAlarm({ title, evidence: row.evidence }),
        "",
        confidence(row.confidence, "unknown"),
        severityRisk(severity),
        json({ ...raw, normalized_rowid: row.rowid })
      );
      alarmCount += 1;
    }

    db.prepare("insert or ignore into console_settings(key, value_json, updated_at) values (?, ?, ?)").run(
      "redaction.default",
      JSON.stringify("standard"),
      now
    );
    db.prepare("insert or ignore into console_settings(key, value_json, updated_at) values (?, ?, ?)").run(
      "live.refresh_ms",
      JSON.stringify(15000),
      now
    );

    rebuildPreparedWindows(db, now, { catalogMatch, sourceVersion });
    summaryCount = writePageSummaries(db, now, sourceVersion);
  })();

  writeReadModelState(db, "flow_sessions", sourceVersion, flowCount, startedAt);
  writeReadModelState(db, "dns_query_log", sourceVersion, dnsCount, startedAt);
  writeReadModelState(db, "device_inventory", sourceVersion, deviceCount, startedAt);
  writeReadModelState(db, "alarm_events", sourceVersion, alarmCount, startedAt);
  writeReadModelState(db, "console_page_summaries", sourceVersion, summaryCount, startedAt);
  return { flowCount, dnsCount, deviceCount, alarmCount, summaryCount, sourceVersion };
}

export function resetNormalizedForSnapshot(db, snapshotId) {
  for (const table of [
    "normalized_devices",
    "normalized_flows",
    "normalized_dns",
    "normalized_health",
    "normalized_catalog",
    "normalized_alerts",
    "traffic_facts",
    "router_traffic_rollups",
    "traffic_clients",
    "traffic_dns_links",
    "traffic_attribution_gaps",
    "events",
    "route_decisions",
    "decision_candidates",
  ]) {
    db.prepare(`delete from ${table} where snapshot_id = ?`).run(snapshotId);
  }
}

export function insertNormalizedSnapshot(db, { type, collectedAt, command, file, payload }) {
  return db.transaction(() => {
    const result = db.prepare("insert into snapshots(type, collected_at, source, path, payload_json) values (?, ?, ?, ?, ?)")
      .run(type, collectedAt, payload.source?.command || command, file, JSON.stringify(payload));
    const id = Number(result.lastInsertRowid);
    if (result.changes !== 1 || !Number.isSafeInteger(id) || id <= 0) throw new Error("Failed to allocate snapshot ID");
    // AUTOINCREMENT never reuses a committed ID after metadata pruning.
    // A legacy INTEGER PRIMARY KEY can, so it still needs the historical reset.
    const schema = db.prepare("select sql from sqlite_master where type='table' and name='snapshots'").pluck().get();
    if (!/\bid\s+integer\s+primary\s+key\s+autoincrement\b/i.test(schema)) resetNormalizedForSnapshot(db, id);
    writeSnapshotRows(db, id, type, collectedAt, payload);
    if (type === "traffic_summary" || type === "live") refreshCompactModels(db, type, id);
    return id;
  })();
}

export function normalizeSnapshot(db, snapshotId, type, collectedAt, payload) {
  return db.transaction(() => {
    resetNormalizedForSnapshot(db, snapshotId);
    writeSnapshotRows(db, snapshotId, type, collectedAt, payload);
  })();
}

function writeSnapshotRows(db, snapshotId, type, collectedAt, payload) {
  if (type === "router_rollups") normalizeRouterRollups(db, snapshotId, type, collectedAt, payload, {
    text,
    number,
    json,
    loadDeviceAttributions,
    buildInventoryNetworkHints,
    resolveOperatorClient,
  });
  if (type === "traffic_facts") normalizeTrafficFacts(db, snapshotId, type, collectedAt, payload);
  if (type === "traffic" || type === "traffic_summary") normalizeTraffic(db, snapshotId, type, collectedAt, payload);
  if (type === "health") normalizeHealth(db, snapshotId, type, collectedAt, payload);
  if (type === "deploy_gate") normalizeDeployGate(db, snapshotId, type, collectedAt, payload);
  if (type === "leaks") normalizeLeaks(db, snapshotId, type, collectedAt, payload);
  if (type === "domains") normalizeDomains(db, snapshotId, type, collectedAt, payload);
  if (type === "dns") normalizeDns(db, snapshotId, collectedAt, payload);
  if (type === "live") normalizeLive(db, snapshotId, type, collectedAt, payload);
}

function normalizeHealth(db, snapshotId, type, collectedAt, payload) {
  const insert = db.prepare(`
    insert into normalized_health(snapshot_id, collected_at, check_name, status, confidence, detail, raw_json)
    values (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of payload.checks || []) {
    insert.run(
      snapshotId,
      collectedAt,
      text(row.name || row.check || row.label, "health-check"),
      text(row.status || "UNKNOWN").toUpperCase(),
      confidence(row.confidence, payload.confidence || "unknown"),
      text(row.detail || row.message || row.evidence || ""),
      json(row)
    );
  }
  for (const [name, status] of Object.entries(payload.services || {})) {
    insert.run(snapshotId, collectedAt, name, text(status || "UNKNOWN").toUpperCase(), confidence(payload.confidence), "", json({ name, status }));
  }
}

function normalizeDeployGate(db, snapshotId, type, collectedAt, payload) {
  const insert = db.prepare(`
    insert into normalized_health(snapshot_id, collected_at, check_name, status, confidence, detail, raw_json)
    values (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of payload.checks || []) {
    insert.run(
      snapshotId,
      collectedAt,
      text(row.id || row.name || row.check || row.label, "deploy-gate-check"),
      text(row.status || "UNKNOWN").toUpperCase(),
      confidence(row.confidence, payload.overall_status === "OK" ? "exact" : "mixed"),
      text(row.summary || row.message || row.evidence || ""),
      json(row)
    );
  }
}

function normalizeLeaks(db, snapshotId, type, collectedAt, payload) {
  for (const row of payload.leaks || []) {
    insertAlert(db, snapshotId, type, collectedAt, {
      severity: text(row.severity || "warning").toLowerCase(),
      title: text(row.label || row.probe || "leak signal"),
      status: text(row.status || "WARN"),
      confidence: confidence(row.confidence, "exact"),
      evidence: text(row.evidence || row.message || ""),
      raw: row,
    });
  }
  const healthInsert = db.prepare(`
    insert into normalized_health(snapshot_id, collected_at, check_name, status, confidence, detail, raw_json)
    values (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of payload.checks || []) {
    healthInsert.run(
      snapshotId,
      collectedAt,
      text(row.probe || row.name, "leak-check"),
      text(row.status || "UNKNOWN").toUpperCase(),
      confidence(row.confidence, "exact"),
      text(row.message || row.evidence || ""),
      json(row)
    );
  }
}

function normalizeDomains(db, snapshotId, type, collectedAt, payload) {
  const insert = db.prepare(`
    insert into normalized_catalog(snapshot_id, collected_at, domain, entry_type, source, confidence, raw_json)
    values (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const entryType of ["managed", "auto", "candidates", "blocked"]) {
    const rows = Array.isArray(payload[entryType])
      ? payload[entryType]
      : payload[entryType] && typeof payload[entryType] === "object"
        ? Object.values(payload[entryType])
        : [];
    for (const row of rows) {
      const domain = typeof row === "string" ? row : row.domain || row.name || row.value;
      if (!domain) continue;
      const raw = typeof row === "string" ? { domain: row } : row;
      insert.run(
        snapshotId,
        collectedAt,
        text(domain),
        entryType,
        text(raw.source || payload.source?.command || "domain-report"),
        confidence(raw.confidence, entryType === "candidates" ? "dns-interest" : payload.confidence),
        json(raw)
      );
    }
  }
}

function normalizeDns(db, snapshotId, collectedAt, payload) {
  const insert = db.prepare(`
    insert into normalized_dns(snapshot_id, collected_at, client, client_ip, domain, qtype, count, answer_ip, event_ts, event_ts_utc, observed_at_utc, display_ts_utc, time_precision, ts_confidence, confidence, raw_json)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of payload.queries || []) {
    const client = text(row.client || row.client_ip || row.ip || "");
    const clientIp = text(row.client_ip || row.ip || "");
    const domain = text(row.domain || row.qname || row.query || "");
    const rowConfidence = confidence(row.confidence, "dns-interest");
    const eventTs = eventTimestamp(row, collectedAt);
    const timing = timestampContract(row, collectedAt);
    insert.run(
      snapshotId,
      collectedAt,
      client,
      clientIp,
      domain,
      text(row.qtype || row.query_type || row.type || ""),
      number(row.count || row.queries || 1),
      text(row.answer_ip || row.dns_answer_ip || ""),
      eventTs,
      timing.eventTsUtc,
      timing.observedAtUtc,
      timing.displayTsUtc,
      timing.timePrecision,
      text(row.ts_confidence || ""),
      rowConfidence,
      json(row)
    );
    insertEvent(db, snapshotId, "dns.query", eventTs, {
      event_id: text(row.event_id || ""),
      client,
      channel: inferChannel(row),
      destination: domain,
      route: "Unknown",
      confidence: rowConfidence,
      client_ip: text(row.client_ip || row.ip || ""),
      dns_qname: domain,
      dns_answer_ip: text(row.answer_ip || row.dns_answer_ip || ""),
      source_log: text(row.raw_refs?.[0]?.source_log || row.raw_refs?.[0]?.source || ""),
      timing,
      summary: `${client || "client"} queried ${domain || "domain"}`,
      raw: row,
    });
  }
}

function normalizeLive(db, snapshotId, type, collectedAt, payload) {
  const events = Array.isArray(payload.events) ? payload.events : [];
  for (const row of events) {
    const route = text(row.route || row.route_decision || "Unknown");
    const destination = resolvedTrafficDestination(row);
    const dnsQname = resolvedDnsQname(row);
    const occurredAt = eventTimestamp(row, collectedAt);
    const rawRefs = Array.isArray(row.raw_refs) ? row.raw_refs : [];
    insertEvent(db, snapshotId, text(row.event_type || "live.event"), occurredAt, {
      event_id: text(row.event_id || ""),
      client: text(row.client || row.client_ip || ""),
      client_ip: text(row.client_ip || ""),
      channel: inferChannel(row),
      destination,
      destination_ip: destinationIp(row),
      destination_port: text(row.destination_port || ""),
      route,
      confidence: confidence(row.confidence, "unknown"),
      dns_qname: dnsQname,
      dns_answer_ip: text(row.dns_answer_ip || row.answer_ip || ""),
      sni: text(row.sni || ""),
      outbound: text(row.sing_box_outbound || row.outbound || ""),
      matched_rule: text(row.matched_rule || ""),
      rule_set: text(row.rule_set || ""),
      egress_ip: text(row.egress_ip || ""),
      egress_asn: text(row.egress_asn || ""),
      egress_country: text(row.egress_country || ""),
      source_log: text(rawRefs[0]?.source_log || rawRefs[0]?.source || ""),
      summary: text(row.summary || destination || row.event_type || "live event"),
      raw: row,
    });
    if (row.event_type === "route.decision" || row.route_decision || row.sing_box_outbound) {
      insertRouteDecision(db, snapshotId, occurredAt, {
        event_id: text(row.event_id || ""),
        client: text(row.client || row.client_ip || ""),
        client_ip: text(row.client_ip || ""),
        channel: inferChannel(row),
        destination,
        destination_ip: destinationIp(row),
        destination_port: text(row.destination_port || ""),
        route,
        outbound: text(row.sing_box_outbound || row.outbound || ""),
        matched_rule: text(row.matched_rule || ""),
        visible_ip: text(row.egress_ip || ""),
        dns_qname: dnsQname,
        dns_answer_ip: text(row.dns_answer_ip || row.answer_ip || ""),
        sni: text(row.sni || ""),
        rule_set: text(row.rule_set || ""),
        egress_asn: text(row.egress_asn || ""),
        egress_country: text(row.egress_country || ""),
        source_log: text(rawRefs[0]?.source_log || rawRefs[0]?.source || ""),
        confidence: confidence(row.confidence, "unknown"),
        raw: row,
      });
    }
  }
  if (payload.cursor?.next) {
    db.prepare(
      `insert into live_cursors(source, cursor, updated_at) values (?, ?, ?)
       on conflict(source) do update set cursor = excluded.cursor, updated_at = excluded.updated_at`
    ).run("live-events-report", payload.cursor.next, new Date().toISOString());
  }
}
