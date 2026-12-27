import { ClientExplorer } from "@/app/preview/ClientExplorer";
import { Signals, Overview, PreviewGroup } from "@/app/preview/Overview";
import { ArrowUpRight, History } from "lucide-react";
import { MobileShell } from "@/components/MobileShell";
import { FlowSample, NetworkTraffic } from "@/components/NetworkTraffic";
import { bytes, compactBytes } from "@/components/Widgets";
import { dashboardChannels } from "@/lib/dashboard-view.mjs";
import { channelColors } from "@/lib/channel-colors";
import { buildLightweightShellModel, getConsolePageSummary } from "@/lib/server/selectors/shell";
import { channelTrafficForPeriod, networkBoundaryForPeriod, preparedDashboard } from "@/lib/server/selectors/dashboard";
import { mobileDestinations } from "@/lib/server/selectors/mobile-destinations";
import { todayOnlyFiltersFromSearchParams, type SearchParams } from "@/lib/server/page";
import { MobileAlarmList, MobileClientList, MobileDnsList, MobileFlowList, MobileLiveList, MobileSection } from "./mobile-ui";

function DailyTraffic({ rows }: { rows: Array<{ channel: string; bytes: number }> }) {
  const prepared = preparedDashboard("today", "all");
  const { parts } = dashboardChannels(rows);
  const total = prepared?.totals?.observedBytes ?? null;
  const [amount, unit] = total === null ? ["—", ""] : bytes(total).split(" ");
  return (
    <section className="mobile-card mobile-daily">
      <div className="mobile-kpis">
        <div>
          <h1>Client traffic</h1>
          <div className="mobile-total">{amount} <span>{unit}</span></div>
          <p>Today · Device and profile counters</p>
        </div>
        <div className="mobile-ring">
          <svg viewBox="0 0 42 42" aria-hidden fill="none" strokeWidth="4">
            <circle cx="21" cy="21" r={50 / Math.PI} stroke="#30353B" />
            {parts.map(({channel, offset, share}, i) => (
              <circle key={channel} cx="21" cy="21" r={50 / Math.PI} stroke={channelColors[i % channelColors.length]} transform="rotate(-90 21 21)"
                strokeDasharray={`${share} 100`} strokeDashoffset={-offset} />
            ))}
          </svg>
          <strong>{parts.length}</strong>Channels
        </div>
      </div>
      <div className="mobile-card-title">
        <h2>Traffic by channel</h2>
        <a href="/m/channels">Details <ArrowUpRight size={15} aria-hidden /></a>
      </div>
      {parts.length ? parts.map(({channel, bytes: volume, share}, i) => (
        <div className="detail-row" key={channel}>
          <span><i style={{ backgroundColor: channelColors[i % channelColors.length] }} />{channel}</span>
          <small>{!total ? "—" : share > 0 && share < 0.1 ? "<0.1%" : `${Number(share.toFixed(1))}%`}</small>
          <strong>{bytes(volume)}</strong>
        </div>
      )) : <p>No channel traffic observed</p>}
      <FlowSample coverage={prepared?.destinationAttributionCoverage} preparedAt={prepared?.generatedAt} />
      <p>Client evidence may be incomplete. Device counters and flow samples overlap.</p>
      <a className="mobile-history-link" href="/m/channels?period=last30&view=history"><History size={16} aria-hidden />30-day history</a>
    </section>
  );
}

function TopDestinations() {
  const rows = mobileDestinations();
  return (
    <MobileSection title="Top destinations" detail="Today · Only traffic with a known destination" href="/m/traffic">
      {rows.length ? (
        <div className="mobile-list mobile-destinations">
          {rows.map(row => (
            <a className="mobile-row" key={row.key || row.label} href={`/m/traffic?search=${encodeURIComponent(row.label)}`}>
              <strong>{row.label}</strong>
              <b>{compactBytes(row.bytes)}</b>
              <small>
                <span>VPS {compactBytes(row.viaVpsBytes)}</span>
                <span>Direct {compactBytes(row.directBytes)}</span>
                <span>Unknown {compactBytes(row.unknownBytes)}</span>
              </small>
            </a>
          ))}
        </div>
      ) : <div className="mobile-empty">No attributed destinations in collected detail</div>}
    </MobileSection>
  );
}

export default async function MobileHomePage({ searchParams, preview = false }: { searchParams?: SearchParams; preview?: boolean }) {
  const params = searchParams ? await searchParams : {};
  const filters = await todayOnlyFiltersFromSearchParams(Promise.resolve(params));
  const mobileHome = getConsolePageSummary("mobile_home")?.payload || {};
  const healthSummary = getConsolePageSummary("health_mobile")?.payload || {};
  const summaryAlarms = Array.isArray(mobileHome.alarms)
    ? mobileHome.alarms
    : Array.isArray(healthSummary.alarms) ? healthSummary.alarms : [];
  const model = buildLightweightShellModel(filters, {
    alerts: summaryAlarms,
    statusCards: Array.isArray(mobileHome.statusCards)
      ? mobileHome.statusCards
      : Array.isArray(healthSummary.statusCards) ? healthSummary.statusCards : undefined,
  });
  const flows = Array.isArray(mobileHome.flows) ? mobileHome.flows : [];
  const dnsRows = Array.isArray(mobileHome.dnsRows) ? mobileHome.dnsRows : [];
  const clients = Array.isArray(mobileHome.clients) ? mobileHome.clients : [];
  const live = Array.isArray(mobileHome.live) ? mobileHome.live : [];
  const alarms = summaryAlarms.slice(0, 5);
  const health = (<MobileSection title="Health Center" href="/m/health"><MobileAlarmList rows={alarms} /></MobileSection>);
  const snapshot = preview ? preparedDashboard("today", "all") : null;
  const boundary = networkBoundaryForPeriod("today");
  const channelTraffic = channelTrafficForPeriod("today");
  return (
    <MobileShell active="/m" model={model} filters={filters} desktopPath={preview ? "/preview" : "/"}>
      {preview ? <>
        <Signals model={model} mobile>{health}</Signals>
        <Overview boundary={boundary} total={snapshot?.totals?.observedBytes ?? null} coverage={snapshot?.destinationAttributionCoverage} mobile />
        <a className="xp-shortcut" href="#explore">Explore apps & destinations ↓</a>
      </> : <NetworkTraffic boundary={boundary} />}
      <DailyTraffic rows={channelTraffic} />
      {preview && <ClientExplorer params={params} filters={filters} mobile />}
      <MobileSection title="Top clients" detail="Today · measured client traffic" href="/m/clients"><MobileClientList rows={clients} /></MobileSection>
      <PreviewGroup enabled={preview} title="Top destinations" subtitle="View details" >
      <TopDestinations />
        </PreviewGroup>
      <PreviewGroup enabled={preview} title="Recent flows" subtitle="View details" >
      <MobileSection title="Recent flows" href="/m/traffic"><MobileFlowList rows={flows} /></MobileSection>
        </PreviewGroup>
      <PreviewGroup enabled={preview} title="DNS interest" subtitle="View details" >
      <MobileSection title="DNS interest" href="/m/dns"><MobileDnsList rows={dnsRows} /></MobileSection>
        </PreviewGroup>
      {!preview && health}
      <PreviewGroup enabled={preview} title="Live events" subtitle="View details" >
      <MobileSection title="Live events" href="/m/live"><MobileLiveList rows={live} /></MobileSection>
        </PreviewGroup>
    </MobileShell>
  );
}
