# GhostRoute Console — Database Schema Reference

This is a navigation reference for the Console's local SQLite store. It groups the
tables by functional area and points at the authoritative definitions; it does
**not** restate every column. For the schema *narrative* (how versions v4–v16
evolved and why), see
[ghostroute-console-architecture.md](../../../docs/ghostroute-console-architecture.md);
for the exact DDL, see the [server initializer](../app/src/lib/server/store.ts),
the [collector initializer](../app/scripts/lib/normalize.mjs) and the
[compact storage helper](../app/scripts/lib/traffic-retention.mjs).

The Console database is **read-derived**: collectors ingest sanitized router/VPS
snapshots, the store normalizes them, and an aggregate "pyramid" prepares the
window/page tables the GUI reads. The Console never mutates routing state.

## Versioning

Migrations are applied forward-only and tracked in `schema_migrations` (one row
per applied `version`). Both `getDb()` and `ensureConsoleSchema()` record
versions through v16. Initialization creates missing tables, columns and
indexes. Upgrades from before v12 drop legacy aggregate tables. There is no
down-migration path. Use a consistent backup for historical recovery because
the raw archive expires before the aggregate history.

The compact full collector separately creates `traffic_maintenance` on its
first maintenance attempt between 04:15 inclusive and 05:30 exclusive,
Moscow time. Its only row has `id = 1` and the timestamp `completed_at`
of the last successful nightly pass. The writer commits this marker together
with page reclamation after a successful checkpoint. A busy checkpoint leaves
the timestamp unchanged. A server-only or legacy database can have the same
schema version without this table.

## Tables by area

Each `name_<period>` family has `5min`, `hourly`, `daily`, `weekly` and
`monthly` tables. The lane tables store their granularity in each row.

| Area | Tables | Purpose |
|---|---|---|
| Migrations & bookkeeping | `schema_migrations`, `read_model_state`, `aggregate_state`, `retention_runs`, `traffic_maintenance`, `collector_runs`, `collector_errors`, `live_cursors`, `ops_runs` | Migration ledger, ingest/aggregate cursors, retention, compact maintenance and collector run accounting. |
| Raw ingest | `snapshots` | Source metadata and payloads. An archived row can retain its ID and source timestamp with an empty `payload_json`. |
| Normalized layer | `normalized_devices`, `normalized_flows`, `normalized_dns`, `normalized_health`, `normalized_catalog`, `normalized_alerts` | Per-snapshot normalized rows the higher layers derive from. |
| Traffic facts & rollups | `traffic_facts`, `router_traffic_rollups`, `traffic_clients`, `traffic_dns_links`, `traffic_attribution_gaps`, `hourly_traffic` | `traffic-facts`-derived byte/flow accounting, client rollups and attribution-gap tracking. |
| Client traffic pyramid | `client_traffic_<period>`, `client_traffic_by_lane`, `client_destination_traffic_<period>`, `client_destination_by_lane` | Per-client totals and per-destination evidence. A content lane is a classification separate from the access channel. |
| DNS pyramid | `dns_query_log`, `dns_log_<period>` | Raw DNS query log plus pre-aggregated DNS activity windows. |
| Prepared window/page tables | `console_page_summaries`, `traffic_window_snapshots`, `top_clients_window`, `top_destinations_window` | Page-scoped prepared summaries and window snapshots the GUI serves directly. |
| Devices & enrichment | `device_inventory`, `destination_enrichment`, `ip_enrichment_cache`, `ip_prefix_catalog` | Device identity and destination/IP enrichment caches. |
| Routing decisions & evidence | `route_decisions`, `decision_candidates`, `client_route_evidence_defects`, `flow_sessions` | Observed routing decisions, candidate evidence and per-flow session state. |
| Filters | `filter_decisions`, `filter_rules` | Filter-rule definitions and the decisions they produced. |
| Events, alerts & notifications | `events`, `alarm_events`, `notifications`, `notification_settings` | Event stream, alarm lifecycle and notification delivery/settings. |
| Operator state | `console_settings`, `audit_log`, `catalog_reviews` | Persistent settings, operator action audit trail and catalog review records. |

## Related

- [data-pyramid.md](data-pyramid.md) — how the aggregate pyramid is built and read.
- [api-contracts.md](api-contracts.md) — endpoints that read these tables.
- [ghostroute-console-architecture.md](../../../docs/ghostroute-console-architecture.md) — data sources, schema evolution and trust model.
