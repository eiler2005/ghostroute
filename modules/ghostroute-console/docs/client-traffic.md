# Client traffic in GhostRoute Console

Open **Clients**, select a device, then choose **Apps** or **Domains**.
The desktop and mobile pages use the same server-rendered panel. A client
on the mobile dashboard also opens that client's panel. Change the period
in the device inventory on mobile or in the desktop page filters.

## Desktop and phone examples

The seeded test device deliberately includes more flow samples than its
device counter. The warning below makes the differing scopes visible.

![Desktop app usage for the test client](images/client-apps.png)

<details>
<summary>Mobile domain breakdown</summary>

![Mobile domain usage for the same test client](images/client-domains.png)

</details>

## Reading the numbers

- **Device counter** shows the inventory total for the period. It may
  include estimates. Device hooks can miss locally intercepted traffic or
  traffic on an accelerated forwarding path.
- **Sampled flows** sums measured destination rows for the selected client
  and filters. It includes transfers with only an IP address. **Without a
  domain** is the part of this sum with no unique name, including app-only
  matches. A dash means no eligible measurement. If the measured sample
  exists and every byte has a name, the unnamed part is zero.
- For an unfiltered client, the panel warns when sampled bytes exceed a
  positive device total. The two sources can overlap. Adding them or
  scaling app bytes to the inventory total would distort usage. For
  example, a device counter of 1 MiB and 70 MiB of IP-only flow samples
  show 70 MiB without a domain and no measured apps. Neither the client
  total nor the traffic chart is silently raised to 71 MiB.
- **Apps** ranks observed bytes mapped to client-facing app families. Select a
  family to see its domains. A shared address can support a likely app when
  all eligible names agree. The panel marks these bytes separately and keeps
  them out of the domain list. An app with no known domains has no drilldown.
- **Domains** shows named traffic, including background services and names
  without an app match. The route and last observation time in Moscow are
  shown for each destination. A host-derived portion is labeled **by host**.
- A transfer may appear in both views. Adding the two totals would count it
  twice. Bars compare each row with the full selected view, including rows on
  other pages. Searching, sorting and paging leave those totals unchanged.
- A connection can originate from a background task. These observations do
  not establish that someone opened a page or watched a video. DNS lookups
  alone receive no bytes. The separate **Apps** and **DNS Query Log** pages
  still expose query evidence.

For example, a device can have 100 MB assigned to one app with 75 MB linked
to a single domain and 25 MB linked only to the family. The app row shows
100 MB, the domain row shows 75 MB, and the detail identifies 25 MB without
a unique domain.

## Data path and isolation

`traffic-facts` v3 feeds Console ingestion and the SQLite pyramid. The client
panel is read-only and uses the existing `client_destination_by_lane` table.
The UI performs no additional network or router calls.

On replay the importer replaces a flow sample’s previous DNS link using its
fact ID, client, destination address and stored link ID. A refreshed answer
can replace an older link. Explicit rejection or a conflicting name clears
that proof. If the journal simply rotates, one verified link may survive
with the original timestamp. Other samples keep their own evidence.

1. `listClientInventory` resolves the selected inventory row. Its
   `client_key` owns the observations, even if a different device has the
   same display label. A selection with only an ID uses that ID as the key.
2. `clientUsageForDevice` calls `measuredClientDestinations` once for the
   selected key. It reads disjoint segments through `clientDestinationLaneRows`
   and applies route, channel, confidence and traffic class filters before
   computing totals. Only positive observed or exact addresses and domains
   count. The panel omits estimates, raw ingress counters, synthetic
   residuals and DNS-only activity. It needs no DNS history lookup. Search,
   app selection and paging operate on the measured result.
3. `src/lib/client-usage.mjs` accepts positive factual bytes only. Residuals,
   inferred amounts and provider/category guesses cannot create an app.
   App-only evidence retains the family and volume without inventing a domain.
   DNS and host portions for the same name merge after app filtering. The
   newest transfer timestamp wins. Conflicting routes become **Mixed**.
4. `src/components/ClientUsage.tsx` renders the same result on `/clients`
   and `/m/clients`. The app and domain tabs, app selection, independent
   usage search, ordering and eight-row pages use GET parameters.
   The inventory search stays separate. Shared styles are part of
   `public/mobile-components.css` to support the inline mobile delivery path.

## Verification

Run the following groups from `modules/ghostroute-console/app` using the
repository Node version and local test data.

| Group | Command | Contract |
| --- | --- | --- |
| Accounting and identity | `node --test tests/client-usage.test.mjs` | Same-label devices remain separate in SQLite, route filters hold, host and DNS portions reconcile, unknown bytes remain unknown, and totals survive pagination. |
| Application recognition | `node --test tests/application-coverage.test.mjs` | Consensus, continuation, host evidence and service exclusions. |
| Desktop and mobile | `npm run test:e2e:gui` | Seeded browser tests cover selection, app-to-domain navigation, matching volumes, search and period retention, overflow and DNS-only negatives. |

See the [data pyramid](data-pyramid.md) and [coverage criteria](../../../docs/traffic-quality.md).
