# GhostRoute Console — API Contracts

Reference for the Console's internal HTTP API (Next.js route handlers under
[app/src/app/api/](../app/src/app/api/)). Every handler returns JSON via
`NextResponse.json(...)`. The API is split into two kinds of endpoint:

- **Read endpoints (`GET`)** serve already-prepared, sanitized data from the
  local SQLite store (see [database-schema.md](database-schema.md)). They do not
  touch routing state.
- **Action endpoints (`POST`)** perform operator-initiated catalog/ops/alarm
  actions and are audited (`audit_log`). They are guarded per the
  [operator-runbook.md](operator-runbook.md); they remain within the Console's
  documented authority and never mutate router/VPS runtime directly.

Parameters listed are the query-string keys each handler reads via
`searchParams.get(...)`; handlers without listed params take none. Dynamic path
segments use `[id]`. This table is the contract surface; per-field response
shapes live next to each `route.ts`.

## Read endpoints (GET)

| Path | Params | Purpose |
|---|---|---|
| `/api/dashboard` | `period`, `channel`, `client`, `route`, `trafficClass`, `confidence`, `search`, `fresh` | Primary dashboard payload: filtered traffic/client/route view for the selected window. |
| `/api/clients` | — | Client inventory and per-client summary. |
| `/api/catalog` | — | First 250 rows and up to 100 reviews from the latest catalog. The catalog view and its reported total cover at most 500 entries. |
| `/api/dns` | — | DNS activity view. |
| `/api/flows` | `page`, `pageSize`, `limit`, `channel`, `client`, `route`, `trafficClass`, `confidence`, `search`, `diagnostics`, `fresh` | Today's flow sessions in Moscow time. |
| `/api/health` | — | Router/VPS health snapshot. |
| `/api/system` | — | System/runtime status summary. |
| `/api/budget` | `period`, `trafficClass` | Usage and history for the selected window. Daily rows use Moscow dates. `history.cycle` gives the inclusive start and exclusive reset date. `history.forecast_vps_bytes` is null until all elapsed days of the cycle have data. |
| `/api/audit` | — | Operator action audit log. |
| `/api/alarms` | — | Current alarms list. |
| `/api/notifications` | — | Notifications list. |
| `/api/notifications/settings` | — | Current notification settings. |
| `/api/filters/rules` | `limit`, `offset` | Paginated filter-rule definitions. |
| `/api/filters/decisions` | `limit`, `offset` | Paginated filter decision records. |
| `/api/settings` | — | Console settings. |
| `/api/live` | `page`, `pageSize`, `channel`, `client`, `route`, `trafficClass`, `confidence`, `search`, `fresh`, `view` | Paged live events, flow and DNS previews, clients, alerts and freshness. Set `fresh=1` to clear the derived cache. Use `view=service` for the separate background event page. |
| `/api/live/stream` | — | Streaming live updates (server-sent stream). |
| `/api/reports/llm-safe` | `format` | Sanitized, LLM-safe report export. |
| `/api/routes/[id]/export` | `format` | Export a single route's evidence. |

### Traffic, Catalog and Live query boundaries

`/traffic`, `/api/flows` and the Live flow preview use the newest prepared
snapshot per traffic source for the current Moscow day. Publishing new raw
metadata leaves that day's previous sessions visible until their replacement
is ready. The session timestamp must also fall within the day. The cache
expires on the SQLite update or at Moscow midnight. Legacy databases with
no prepared sessions keep their normalized flow fallback.

The desktop catalog uses the same filtered candidate set as Intelligence for
its eight-row advisory preview. With catalog data in SQLite, a missing leak
report does not trigger a scan of the disk archive.

The catalog groups warnings using cached operator status, falling back to the
recorded event status. Otherwise identical warnings count separately when one
is acknowledged and the other is open. The count can lag the alarm controls
until the local status cache and catalog view refresh. Reading the catalog
never waits on the router. Alarm controls keep their normal read/write path.

Live pagination applies to events. The response includes at most eight flow
rows and six DNS rows. Unfiltered flow previews use the database byte, time
and ID order. Filtering retains the full candidate window for identity and
traffic-class checks. The prepared DNS preview stops after enough matching
rows, while the DNS log still computes full pagination totals. The
`Server-Timing` header reports `flows`, `model` and `events` independently.
Run `node --test tests/catalog-live-queries.test.mjs` from the app directory
to check the query plans and cold response against the seeded SQLite fixture.

The authenticated `GET /api/live?view=service` request fixes the class to
`service_background` and uses the same day, filters and pagination as the
desktop table. It returns only display fields and exact pagination data.
It skips the flow preview and model. Its timing header covers `events` only.
The response is private and must not be stored.
The default desktop preview renders on the server without an API round trip.
Its row order matches this endpoint. A bounded preview may omit the total.
Both the endpoint and the explicit full list always return the exact total.

Запрос `GET /api/live?view=service` требует обычной авторизации Console.
Он возвращает текущую страницу фоновых событий за сегодня и точные итоги
с учётом фильтров. Класс фиксирован. Запрос не загружает модель Live,
предпросмотр потоков или исходные свидетельства. Время подготовки указано
в поле `events` заголовка `Server-Timing`. Сохранять ответ в кеше нельзя.
По умолчанию сервер сразу отдаёт краткий список в HTML. Порядок строк
совпадает с ответом API. В кратком списке итог может быть неизвестен.
По запросу полного списка и через API всегда передаётся точный итог.

## Action endpoints (POST)

| Path | Purpose |
|---|---|
| `/api/actions/catalog/dry-run` | Preview a catalog change without applying it. |
| `/api/actions/catalog/review` | Record a catalog review decision. |
| `/api/actions/catalog/apply` | Apply a reviewed catalog change. |
| `/api/actions/catalog/rollback` | Roll back a previously applied catalog change. |
| `/api/actions/ops` | Run a guarded operational action. |
| `/api/alarms/[id]/open` | Open/raise an alarm. |
| `/api/alarms/[id]/ack` | Acknowledge an alarm. |
| `/api/alarms/[id]/snooze` | Snooze an alarm. |
| `/api/notifications/[id]/ack` | Acknowledge a notification. |
| `/api/notifications/[id]/snooze` | Snooze a notification. |
| `/api/notifications/settings` | Update notification settings (also serves `GET`). |
| `/api/notifications/test` | Send a test notification. |

## Related

`GET /api/health` includes additive `channels` rows for D, anyT and Snell. Each
row separates runtime status, lifecycle, profile inventory, observation time,
application-probe availability and traffic coverage. `ok: true` means the Console
API answered; consult individual channel statuses for runtime observations.

- [database-schema.md](database-schema.md) — tables these endpoints read.
- [operator-runbook.md](operator-runbook.md) — operator action guardrails.
- [ghostroute-console-architecture.md](../../../docs/ghostroute-console-architecture.md) — Console trust model and data flow.
