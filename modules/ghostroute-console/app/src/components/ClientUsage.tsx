import { ArrowUpRight, ChevronLeft, ChevronRight, Search, X } from "lucide-react";
import { bytes, shortDateTime } from "./Widgets";
import { clientUsageForDevice, selectedClientValue } from "@/lib/server/selectors/clients";
import { getClientTrafficIntelligenceModel } from "@/lib/server/selectors/traffic-intelligence";
import type { ConsoleFilters } from "@/lib/server/types";
import type { SearchParams } from "@/lib/server/page";
import { TrafficIntelligenceBreakdown, TrafficIntelligenceEvidence, UtcTime } from "./TrafficIntelligenceBreakdown";
import intelligenceStyles from "./TrafficIntelligenceCard.module.css";

type Props = {
  client: Record<string, any>;
  params: NonNullable<Awaited<SearchParams>>;
  filters: ConsoleFilters;
  mobile?: boolean;
};

export function ClientUsage({ client, params, filters, mobile }: Props) {
  function param(key: string) {
    const value = params[key];
    return (Array.isArray(value) ? value[0] : value) || "";
  }
  const family = param("usageApp");
  const query = param("usageQuery");
  const recent = param("usageSort") === "recent";
  const view = param("usageView");
  const usage = clientUsageForDevice(client, filters, {
    family, query, recent, view, page: param("usagePage"), fallbackDomains: mobile,
  });
  const intelligence = getClientTrafficIntelligenceModel(client);
  const path = mobile ? "/m/clients" : "/clients";
  const base = new URLSearchParams();
  for (const key of ["period", "search", "route", "channel", "trafficClass", "confidence",
    "showInactive", "page", "pageSize", "desktop", "lane"]) {
    if (param(key)) base.set(key, param(key));
  }
  const close = path + (base.size ? "?" + base : "") + "#inventory";
  base.set("client", selectedClientValue(client));
  if (usage.showDomains) base.set("usageView", "domains");
  else if (view === "apps") base.set("usageView", "apps");
  if (family) base.set("usageApp", family);
  function href(change: Record<string, string>) {
    const next = new URLSearchParams(base);
    if (query) next.set("usageQuery", query);
    if (recent) next.set("usageSort", "recent");
    for (const [key, value] of Object.entries(change)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    return path + "?" + next + "#client-usage";
  }
  const period = filters.period === "week" ? "Week" : filters.period === "month" ? "Month" : "Today";
  const scope = [filters.channel, filters.route, filters.trafficClass, filters.confidence]
    .filter(value => value && value !== "all");
  const viewBytes = usage.showDomains ? usage.domainBytes : usage.appBytes;
  return (
    <section className="card client-usage" id="client-usage" aria-label="Client usage">
      <header>
        <div>
          <h2>Traffic for {client.label || client.client_label || client.id}</h2>
          <small>{period}{scope.length ? " · Samples filtered by " + scope.join(" · ") : ""}</small>
        </div>
        <a href={close} aria-label="Close client usage"><X size={18} aria-hidden /></a>
      </header>
      <div className="usage-measurements" role="group" aria-label="Traffic measurements">
        <div><small>Device counter</small><strong>{client.total_bytes == null ? "—" : bytes(client.total_bytes)}</strong></div>
        <div><small>Sampled flows</small><strong>{usage.sampledBytes ? bytes(usage.sampledBytes) : "—"}</strong></div>
        <div><small>Without a domain</small><strong>{usage.sampledBytes ? bytes(usage.unnamedBytes) : "—"}</strong></div>
      </div>
      {usage.conflict && <p role="status">Samples exceed the device counter. The two measurements can overlap.</p>}
      <nav className="usage-tabs" aria-label="Usage breakdown">
        <a href={href({ usageView: "apps", usageApp: "" })} aria-current={!usage.showDomains ? "page" : undefined}>
          Apps ({usage.appCount}) <strong>{bytes(usage.appBytes)}</strong>
        </a>
        <a href={href({ usageView: "domains", usageApp: "" })} aria-current={usage.showDomains ? "page" : undefined}>
          Domains ({usage.domainCount}) <strong>{bytes(usage.domainBytes)}</strong>
        </a>
      </nav>
      <p>Apps and domains can include the same bytes.</p>
      {family && (
        <div className="usage-family">
          <a href={href({ usageApp: "" })}>{family} <X size={16} aria-label="Clear app filter" /></a>
          {usage.appOnlyBytes > 0 && <small>{bytes(usage.appOnlyBytes)} matched the app without a unique domain.</small>}
        </div>
      )}
      <form action={path + "#client-usage"}>
        {Array.from(base).map(([name, value]) => <input type="hidden" name={name} value={value} key={name} />)}
        <label>
          <Search size={16} aria-hidden />
          <input type="text" name="usageQuery" aria-label="Find an app or domain" defaultValue={query} placeholder="Find an app or domain" />
        </label>
        <select name="usageSort" aria-label="Sort usage" defaultValue={recent ? "recent" : "bytes"}>
          <option value="bytes">Most traffic</option>
          <option value="recent">Latest interval</option>
        </select>
        <button type="submit">Filter</button>
        {query && <a href={href({ usageQuery: "" })}>Clear</a>}
      </form>
      {usage.rows.length ? (
        <ul aria-label={usage.showDomains ? "Domains" : "Applications"}>
          {usage.rows.map((row: Record<string, any>) => (
            <li key={row.label}>
              <div>
                {usage.showDomains || !row.domains.length
                  ? <strong>{row.label}</strong>
                  : <a href={href({ usageApp: row.label, usageView: "domains", usageQuery: "" })}><strong>{row.label}</strong> <ArrowUpRight size={14} aria-hidden /></a>}
                <small>
                  {usage.showDomains
                    ? [row.background ? "Background" : row.family || "No app match", row.hostBytes && bytes(row.hostBytes) + " by host", row.route].filter(Boolean).join(" · ")
                    : [row.sample, row.ambiguousBytes && bytes(row.ambiguousBytes) + " likely · shared host"].filter(Boolean).join(" · ")}
                </small>
              </div>
              <time dateTime={row.latest || undefined}>{row.latest ? "Latest interval " + shortDateTime(row.latest).replace(/:\d{2}\.\d{3}$/, "") + " MSK" : "Time unavailable"}</time>
              <div className="usage-volume">
                <strong>{bytes(row.bytes)}</strong>
                <progress aria-label={"Share of " + (usage.showDomains ? "domain" : "app") + " traffic"} max={viewBytes} value={row.bytes} />
              </div>
            </li>
          ))}
        </ul>
      ) : <p>{query || family ? "No matching traffic." : "No " + (usage.showDomains ? "domains" : "apps") + " linked to measured traffic in this window."}</p>}
      {usage.pages > 1 && (
        <nav className="usage-pages" aria-label="Usage pages">
          {usage.page > 1 && <a href={href({ usagePage: String(usage.page - 1) })}><ChevronLeft size={16} aria-hidden /> Previous</a>}
          <small>{usage.page} / {usage.pages} · {usage.total} results</small>
          {usage.page < usage.pages && <a href={href({ usagePage: String(usage.page + 1) })}>Next <ChevronRight size={16} aria-hidden /></a>}
        </nav>
      )}
      <p className="usage-note">Connections can include background activity. DNS queries alone add no traffic.</p>
      {intelligence && (
        <section className={intelligenceStyles.client} aria-labelledby="client-intelligence-title">
          <h3 id="client-intelligence-title">Latest sampled traffic</h3>
          <p>
            <UtcTime value={intelligence.windowStart} /> to <UtcTime value={intelligence.windowEnd} /> UTC
            {" · "}{bytes(intelligence.flowBytes)} sampled. Independent of the selected period and filters.
          </p>
          <TrafficIntelligenceBreakdown title="Traffic types" rows={intelligence.types} />
          <TrafficIntelligenceEvidence intelligence={intelligence} />
        </section>
      )}
    </section>
  );
}
