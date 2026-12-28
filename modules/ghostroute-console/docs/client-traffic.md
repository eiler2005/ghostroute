# Client traffic in GhostRoute Console

[По-русски](client-traffic-ru.md)

Open **Clients**, select a device, then choose **Apps** or **Domains**.
The desktop and mobile pages use the same server-rendered panel. A client
on the mobile dashboard also opens that client's panel. Change the period
in the device inventory on mobile or in the desktop page filters.

On the phone, tap **Apps & domains** on the client row. If only domains
have measured bytes, the panel opens on Domains. You can still select
Apps to check the empty result. The inventory search only narrows the list.
The open panel keeps its client and applies the selected traffic filters
to its measurements, including a single route on a mixed-route device.

## Where traffic goes

The desktop and mobile home pages show three leaders in each of three lists.
Desktop follows the selected period and traffic class. Mobile uses today.
The lists cover the network even when a client is selected below.

- **Top apps** and **By destination** use Traffic Intelligence's prepared
  rankings. Percentages use all sampled flow bytes in that window, including
  unmatched bytes. Bars compare rows with the leader of the same list. A flow
  can appear in both lists. Adding the lists would count it twice.
- **Profile connections** ranks app families by authenticated connection events.
  Frequent background connections can lead this list with very little traffic.
  Profile byte counters, individual DNS lookups and unknown targets cannot
  create a measured app. A missing list stays empty.

Select **By client** to inspect one device, or select a destination in today's
view to search for it in flows. The cards use the cached dashboard and profile
windows. Opening them starts no router collection.

### Possible P2P video

On both home pages this estimate covers the entire network over the latest
45 minutes, regardless of the period or selected device. Traffic Intelligence
checks the nine polls and reconciles upload and download with the low-confidence
type total. The share uses all sampled flow bytes. These bytes are already
included in traffic. The pattern cannot identify a streaming service or prove
viewing. A complete window with no matches shows zero. Missing evidence, a
failed source or data over ten minutes old leaves the estimate unavailable.

## Desktop and phone examples

The seeded test device deliberately includes more flow samples than its
device counter. The warning below makes the differing scopes visible.

![Desktop app usage for the test client](images/client-apps.png)

<details>
<summary>Mobile domain breakdown</summary>

![Mobile domain usage for the same test client](images/client-domains.png)

</details>

Flow Explorer keeps the selected route and channel when a search has no
matches. Use **Reset filters** to start over. On the release quality chart,
each event marker includes the event type and UTC time in the initial page.

## Profiles and connections

Choose a profile in **Apps** or **Clients**. The Apps inventory includes
profiles with recorded connections even before a counter arrives. In Apps,
select a family to filter the domain list, or select **Domains** to see
unclassified destinations too. Switching profiles clears the app filter.
The selected channel, period and route still constrain the list. If no
verified events match a profile, its counter cannot supply an app ranking.

**Profile counter** is the volume for the
selected period. **Observed connections** counts authenticated events tied
to that exact profile. Select an app to see its domains. A connection to an
IP without a confirmed name contributes only to the connection count.
Search and sorting by connection count or latest observation work on both
desktop and phone.

For example, a profile with 1 GiB and 12 recorded connections to one app
shows two independent numbers. Any of those connections could carry most
of the traffic. Dividing the GiB among the 12 connections would create a
false app ranking. Connection detail covers at most the last 48 hours
within the selected period. Check the displayed timestamps for the last
completed full import. Background connections and gaps in the journal
limit what can be inferred about use.

A shared relay without a profile identity cannot supply individual detail.
A profile with only a counter shows the reason for the missing breakdown.
A profile with only events shows **Not measured** for bytes. When both
measured destination bytes and connection events exist, switch between
the views with **Show profile connections**. Desktop route diagnostics
remain available from the side panel.

## Reading the numbers

- **Device counter** shows the inventory total for the period. It may
  include estimates. Device hooks can miss locally intercepted traffic or
  traffic on an accelerated forwarding path.
- **Hourly activity** uses the selected device’s cumulative snapshots. Traffic
  Intelligence keeps the largest total per timestamp, assigns the first reading
  to its Moscow hour and then counts positive increases in each counter. A
  reset becomes the baseline for the next reading. The first hour can include
  earlier traffic. Do not add these counters to sampled flows.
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
  without an app match. Each destination shows its route and **Latest
  interval** in Moscow time. The stored time can be the start of a five-minute,
  hourly or daily bucket. It does not establish a visit time. A host-derived portion is labeled **by host**.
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

## Latest sampled traffic

When Traffic Intelligence has a recent observation for the selected client,
**Latest sampled traffic** appears below Apps and Domains. Use its UTC
timestamps for this observation window. The Apps and Domains tabs keep the
selected period and filters.

- **Traffic types** shows the inferred purpose of flows and the confidence
  for each type. A tentative video signal alone gives no app identity.
- **Unnamed destinations by network** groups unnamed samples where the
  network or infrastructure can be identified. The reported network share
  is relative to all sampled flows in the same window. Download and upload
  are shown where the source measured each direction.
- **Unknown app** counts sampled bytes where app evidence was insufficient.
  **Without a domain** and **Unresolved network** track separate evidence
  gaps. The same bytes can appear in more than one of these figures.
- **Selected full VPS traffic** describes observed full-VPS flows, including
  UDP and its unnamed portion. The all-LAN **Traffic Intelligence** card on
  **Traffic** shows this breakdown in aggregate and includes collector
  diagnostics when available. It keeps client identities out of the card.

An older report or a client without a recent matching observation still has
the usual Apps and Domains tabs.

## Data path and isolation

`traffic-facts` v3 feeds Console ingestion and the SQLite pyramid. The client
Apps and Domains tabs read the existing `client_destination_by_lane` table.
The latest observation comes from Traffic Intelligence's bounded report for the
selected client. The UI performs no additional network or router calls. The client and
application views use the same time range on each level of the pyramid.
The query first selects the indexed Moscow bucket keys, including the
bucket containing the end time. The exact UTC bounds include the start
and exclude the end. `tests/catalog-live-queries.test.mjs` checks the
SQLite query plan against the existing primary key.

On replay the importer replaces a flow sample’s previous DNS link using its
fact ID, client, destination address and stored link ID. A refreshed answer
can replace an older link. Explicit rejection or a conflicting name clears
that proof. If the journal simply rotates, one verified link may survive
with the original timestamp. Other samples keep their own evidence.

Both schema initializers create `idx_traffic_dns_links_client_dest_id`
after migrating the link ID. This lets SQLite find the exact client,
destination and link ID in timestamp order during replay. The older
client and destination index still serves time-range lookups.
`tests/read-model-source-indexes.test.mjs` checks the migration and
query plan, including the absence of a temporary sort.

1. `listClientInventory` resolves the selected inventory row. Its
   `client_key` owns the observations, even if a different device has the
   same display label or device ID. Links use the client key. An older
   device ID or alias must resolve to one row. An ambiguous legacy link
   opens no detail. Select the intended profile from the inventory.
2. The writer publishes `profile_activity` alongside the inventory. Console
   reads it by window and exact key. No request scans the raw event journal,
   calls the router or starts a collection. The last successful import stays
   visible until the next publication within the same calendar window.
   For measured destinations `clientUsageForDevice` calls `measuredClientDestinations` once for the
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
   most recent available interval wins. Conflicting routes become **Mixed**.
4. `src/components/ClientUsage.tsx` renders the same result on `/clients`
   and `/m/clients`. The app and domain tabs, app selection, independent
   usage search, ordering and eight-row pages use GET parameters.
   The inventory search stays separate. Shared styles are part of
   `public/mobile-components.css` to support the inline mobile delivery path.
   The buffer proxy includes that sheet once in the initial HTML. Verify the
   list and the detail in the same mobile session with external CSS blocked.

## Identifying a LAN source

A redacted summary sorts the observed addresses and assigns labels such as
`lan-host-02` for that report. A newly active neighbour can change the
number. For an address-keyed source, Console ignores this position when
matching profiles or learning network aliases. An explicit network binding
can still identify a registered client. Without one, the inventory can show
a masked address suffix to distinguish local sources. The suffix is a display
hint. Address reuse or several subnets can make it ambiguous.

Console compares consecutive cumulative readings on the same source and
measured channel before grouping the increments by client. The first
reading contributes once. Changing the display label or profile cannot
restart that baseline. For example, a reading of 100 followed by 130 adds
30 on the second observation. Another source starts its own sequence.
Replaying an address-keyed LAN observation uses the original source fields
instead of trusting an old derived label. Keep legacy profile imports that
have their own identity.

When an observation identifies a device only by its address, an old display
label or an inferred profile cannot establish ownership. Import, inventory
rebuilds and fallback reads use the original network identifiers. Explicit
IP and MAC bindings still apply. An unconfirmed source keeps its own traffic.

The normal collector rebuilds retained intervals inside its refresh window.
For older summaries, verify that the original measurements still cover each
interval before considering a repair. A historical label alone cannot
establish who used an address at the time.

## Reconciling counters

Within a completed interval, match flow facts by ID and compare upload,
download and total bytes per canonical client. For one bucket level, group
by time, client key and channel. Compare `client_traffic_by_lane` **all**
to the device totals in `client_traffic_*`. Compare the remaining lanes
to `client_destination_by_lane` and `client_destination_traffic_*`.
Check that the direct, proxy and unknown route amounts sum to bytes in
each group. Repeat snapshots, nested time levels and these two measurement
families cannot be added together. Passing these checks confirms consistency
of the recorded data. Accelerated or short-lived connections may be absent.

## Comparing a client with Dashboard and Traffic Intelligence

See [Dashboard measurements](../../../docs/traffic-types.md#dashboard-measurements)
for the distinction between WAN, the client route split and sampled flows.

Dashboard reads the whole network for the selected period, even when a
client filter is active. **Internet (WAN)** adds receive and transmit
increments at the provider interface. **Local network (LAN)** counts
IPv4 packets forwarded back to the LAN once at their source. A switch
or access point may deliver a local transfer without involving that path.
These measurements overlap device counters. Keep the totals separate.

A dash means there is no usable pair of readings. **0 B** means the
counter did not advance between valid readings. **Partial** limits the
claim to the displayed interval and the available sources. After an
upgrade, check the `network_boundary` fields of the next
`traffic-summary --json today` and the corresponding rows in
`network_boundary_daily`. A fresh dashboard timestamp alone says
nothing about either reading.

Traffic Intelligence measures a rolling window of nine polls. Compare
only matching time ranges. Divide confirmed destination bytes by sampled
flow bytes to check the 45% minimum. The application criterion uses
confirmed destination bytes as its denominator and requires 80%.
Also report application bytes as a share of all sampled bytes. Type
estimates and DNS queries alone never increase confirmed coverage.

On **Traffic** and **Mobile → Traffic**, the **Traffic with a verified name**
bar divides these named bytes into catalog apps, shared infrastructure and
CDNs, background and system services, and other named traffic. Each byte
appears once. A large shared segment can explain a low application share
even when domain coverage is high. The mobile bar and legend use the
proxy's inline styles and remain readable without JavaScript or external CSS.

When a connection start is available, the router can retain an answer
for that client and stream. The VPS checks the timestamp, address and
stream identity before accepting the name. Old samples may lack this
evidence. Compare the number of witnessed starts and their byte share
separately. A short burst of named transfers can move the ratio sharply.

## Comparing a client with Live

Clients can show a day, a week or a month. Live shows just the current
Moscow day. Both its event list and its background totals use the same
half-open interval, from midnight up to the following midnight. Counts and
pages refresh at the date change even before a new collection. Event counts
describe activity and cannot be added to byte totals.

## Verification

From `modules/ghostroute-console/app`, run the focused client checks on
the seeded database before reviewing the public mobile URL.

```sh
node --test ../../traffic-intelligence/tests/profile-activity.test.mjs tests/client-usage.test.mjs
npm run test:e2e:gui -- --grep 'prepared profile apps|profile activity|client usage'
```

The mobile proxy test uses a 320 px viewport with JavaScript disabled
and external CSS blocked. Expect 1,235 observed connections, including
one to an IP without a hostname. The app and its single domain each
show 1,234 connections. Both views must fit without horizontal scrolling.
The desktop project runs the selection and isolation tests and skips
the mobile proxy case.

After a release, open an active profile on the public mobile URL. Time
the **Clients** list, the card and the app-to-domain navigation separately
from **Flows**. The first HTML response for each view should include its
data. Check the displayed import window before treating missing recent
connections as a collection gap.

Run the following groups from `modules/ghostroute-console/app` using the
repository Node version and local test data.

| Group | Command | Contract |
| --- | --- | --- |
| Accounting and identity | `node --test tests/client-usage.test.mjs` | Same-label devices remain separate in SQLite, route filters hold, host and DNS portions reconcile, unknown bytes remain unknown, and totals survive pagination. |
| Sorted LAN sources | `node --test tests/device-counter-source.test.mjs tests/dashboard-volume-contract.test.mjs` | Changing sort position, explicit address mapping, replay and distinct source baselines. |
| Live day boundary | `node --test tests/list-pagination.test.mjs` | Both event sources, repeated background events and midnight rollover without a new snapshot. |
| Application recognition | `node --test ../../traffic-intelligence/tests/application-coverage.test.mjs` | Consensus, continuation, host evidence and service exclusions. |
| Desktop and mobile | `npm run test:e2e:gui` | Seeded browser tests cover selection, app-to-domain navigation, matching volumes, search and period retention, overflow and DNS-only negatives. |

See the [data pyramid](data-pyramid.md) and [coverage criteria](../../../docs/traffic-quality.md).
