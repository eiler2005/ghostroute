import { ArrowUpRight, History } from "lucide-react";
import { MobileShell } from "@/components/MobileShell";
import { bytes } from "@/components/Widgets";
import { channelColors } from "@/lib/channel-colors";
import { buildLightweightShellModel, getConsolePageSummary } from "@/lib/server/selectors/shell";
import { channelTrafficForPeriod } from "@/lib/server/selectors/dashboard";
import { todayOnlyFiltersFromSearchParams, type SearchParams } from "@/lib/server/page";
import { MobileAlarmList, MobileClientList, MobileDnsList, MobileFlowList, MobileLiveList, MobileSection } from "./mobile-ui";

function DailyTraffic({ rows }: { rows: Array<{ channel: string; bytes: number }> }) {
  const total = rows.reduce((sum, row) => sum + Number(row.bytes || 0), 0);
  const [amount, unit] = rows.length ? bytes(total).split(" ") : ["—", ""];
  const parts = rows.map((row, i) => ({
    ...row,
    color: channelColors[i % channelColors.length],
    share: total ? 100 * row.bytes / total : 0,
  }));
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
            {parts.map(({channel, color, share}, i) => (
              <circle key={channel} cx="21" cy="21" r={50 / Math.PI} stroke={color} transform="rotate(-90 21 21)"
                strokeDasharray={`${share} 100`} strokeDashoffset={-parts.slice(0, i).reduce((sum, item) => sum + item.share, 0)} />
            ))}
          </svg>
          <strong>{parts.length}</strong>Channels
        </div>
      </div>
      <div className="mobile-card-title">
        <h2>Traffic by channel</h2>
        <a href="/m/channels">Details <ArrowUpRight size={15} aria-hidden /></a>
      </div>
      {parts.length ? parts.map(({channel, bytes: volume, color, share}) => (
        <div className="detail-row" key={channel}>
          <span><i style={{ backgroundColor: color }} />{channel}</span>
          <small>{!total ? "—" : share > 0 && share < 0.1 ? "<0.1%" : `${Number(share.toFixed(1))}%`}</small>
          <strong>{bytes(volume)}</strong>
        </div>
      )) : <p>No channel traffic observed</p>}
      <p>Client evidence may be incomplete or estimated. VPS traffic is measured separately.</p>
      <a className="mobile-history-link" href="/m/channels?period=last30&view=history"><History size={16} aria-hidden />30-day history</a>
    </section>
  );
}

export default async function MobileHomePage({ searchParams }: { searchParams?: SearchParams }) {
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
  const channelTraffic = channelTrafficForPeriod("today");
  return (
    <MobileShell active="/m" model={model} filters={filters} desktopPath="/">
      <DailyTraffic rows={channelTraffic} />
      <MobileSection title="Top clients" detail="Today · measured client traffic" href="/m/clients"><MobileClientList rows={clients} /></MobileSection>
      <MobileSection title="Recent flows" href="/m/traffic"><MobileFlowList rows={flows} /></MobileSection>
      <MobileSection title="DNS interest" href="/m/dns"><MobileDnsList rows={dnsRows} /></MobileSection>
      <MobileSection title="Health Center" href="/m/health"><MobileAlarmList rows={alarms} /></MobileSection>
      <MobileSection title="Live events" href="/m/live"><MobileLiveList rows={live} /></MobileSection>
    </MobileShell>
  );
}
