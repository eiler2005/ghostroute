import { Activity, ArrowLeftRight, Bell, Boxes, Brain, ChartNoAxesColumn, ChevronDown, Database,
  FileChartColumn, Gauge, LayoutDashboard, Network, Radio, Search, Settings, ShieldCheck,
  SlidersHorizontal, Users, Wifi } from "lucide-react";
import { RouteMark } from "@/components/RouteMark";
import { shortDateTime } from "@/components/Widgets";
import { filterOptions } from "@/lib/server/selectors/shell";
import { isMobileRequest } from "@/lib/server/mobile";
import type { ConsoleFilters, ConsoleModel } from "@/lib/server/types";

const groups = [
  ["Overview", [
    ["Dashboard", "/", LayoutDashboard],
    ["Live", "/live", Radio],
    ["Health Center", "/health", ShieldCheck],
  ]],
  ["Traffic", [
    ["Flow Explorer", "/traffic", ArrowLeftRight],
    ["DNS Query Log", "/dns", Wifi],
    ["Clients", "/clients", Users],
    ["Channels", "/channels", Network],
    ["Apps", "/apps", ChartNoAxesColumn],
  ]],
  ["Analysis", [
    ["Intelligence", "/intelligence", Brain],
    ["Catalog", "/catalog", Boxes],
    ["Budget", "/budget", Gauge],
    ["Reports", "/reports", FileChartColumn],
  ]],
  ["System", [["Settings", "/settings", Settings]]],
] as const;

export async function ConsoleShell({
  active,
  model,
  filters,
  keep,
  preview = false,
  children,
}: {
  active: string;
  model: ConsoleModel;
  filters: ConsoleFilters;
  preview?: boolean;
  keep?: Record<string, string | undefined>;
  children: React.ReactNode;
}) {
  const options = filterOptions(model);
  const freshnessLabel =
    model.freshnessMinutes === null
      ? "snapshots: n/a"
      : model.freshnessMinutes === 0
        ? "just now"
        : `${model.freshnessMinutes}m ago`;
  const freshnessTitle = [
    model.freshnessLabel ? `last ${shortDateTime(model.freshnessLabel)}` : "",
    model.nextExpectedCollection ? `next ${shortDateTime(model.nextExpectedCollection)}` : "",
    model.staleThresholdMinutes ? `stale>${model.staleThresholdMinutes}m` : "",
  ].filter(Boolean).join(" · ");
  const latestTrafficSnapshot = model.runtime.latestSnapshots.traffic_facts || model.runtime.latestSnapshots.traffic;
  const latestTraffic = latestTrafficSnapshot ? shortDateTime(latestTrafficSnapshot) : "n/a";
  const latestSummary = model.runtime.latestSnapshots.traffic_summary ? shortDateTime(model.runtime.latestSnapshots.traffic_summary) : "n/a";
  const buildLabel = model.runtime.buildAt ? `${model.runtime.buildCommit} · ${shortDateTime(model.runtime.buildAt)}` : model.runtime.buildCommit;
  const sourceLabel = model.runtime.dataDirLabel.endsWith("/data/gui-test") ? "Local test data" : model.runtime.sourceLabel;
  const sourceTitle = [
    `data: ${model.runtime.dataDirLabel}`,
    `repo: ${model.runtime.repoRootLabel}`,
    `env: ${model.runtime.nodeEnv}`,
    model.runtime.buildAt ? `build: ${model.runtime.buildAt}` : "",
  ].filter(Boolean).join(" · ");
  const section = groups.find(([, items]) => items.some(([, href]) => href === active));
  const title = section?.[1].find(([, href]) => href === active)?.[0];
  const alertCount = model.alerts.length;
  const desktop = await isMobileRequest();
  const desktopPath = (href: string) => desktop ? `${href}?desktop=1` : href;
  const todayOnly = ["/traffic", "/dns", "/live"].includes(active);
  const allowEvidence = ["/traffic", "/dns", "/live", "/reports", "/clients", "/apps"].includes(active);
  const allowSearch = !["/", "/budget"].includes(active);
  const channels = new Set(options.channels);
  if (active === "/dns") {
    for (const row of model.dnsQueries) if (row.channel) channels.add(row.channel);
  }
  if (filters.channel && filters.channel !== "all") channels.add(filters.channel);
  const hasFilters = Boolean(filters.trafficClass && filters.trafficClass !== "all");
  const filterForm = (
    <form action={preview ? "/preview" : active} key={JSON.stringify(filters)} className="filters page-filters" aria-label="Filters">
      {desktop && <input type="hidden" name="desktop" value="1" />}
      {Object.entries(keep || {}).map(([key, value]) => value && <input type="hidden" name={key} value={value} key={key} />)}
      {active === "/" ? <input type="hidden" name="period" value={filters.period || "today"} /> : active !== "/catalog" && (
        <select aria-label="Period" name="period" defaultValue={filters.period || "today"} disabled={todayOnly}>
          <option value="today">Today</option>
          {!todayOnly && <option value="week">Week</option>}
          {!todayOnly && <option value="month">Month</option>}
        </select>
      )}
      {allowEvidence && <>
        <select aria-label="Route" name="route" defaultValue={filters.route || "all"}>
          <option value="all">All routes</option>
          {["VPS", "Direct", "Mixed", "Unknown"].map(route => <option key={route}>{route}</option>)}
        </select>
        {channels.size > 0 && <select aria-label="Channel" name="channel" defaultValue={filters.channel || "all"}>
          <option value="all">All channels</option>
          {Array.from(channels).sort().map(channel => <option key={channel}>{channel}</option>)}
        </select>}
        <select aria-label="Confidence" name="confidence" defaultValue={filters.confidence || "all"}>
          <option value="all">Any confidence</option>
          {options.confidences.map(confidence => <option key={confidence}>{confidence}</option>)}
        </select>
      </>}
      {!["/dns", "/health", "/catalog"].includes(active) && (
        <select aria-label="Traffic class" name="trafficClass" defaultValue={filters.trafficClass || "all"}>
          {options.trafficClasses.map(item => <option value={item.value} key={item.value}>{item.label}</option>)}
        </select>
      )}
      {allowSearch && <label className="search-field">
        <Search size={15} aria-hidden="true" />
        <input aria-label="Search" name="search" defaultValue={filters.search || ""} placeholder={active === "/health" ? "Search alarms…" : active === "/apps" ? "Search devices…" : "Search…"} />
      </label>}
      <button type="submit">Apply filters</button>
    </form>
  );

  return (
    <div className="shell" data-page={active}>
      <aside className="sidebar">
        <a href={desktopPath("/")} className="brand" aria-label="GhostRoute Console">
          <RouteMark />
          <span><strong>GhostRoute</strong> Console</span>
        </a>
        <nav aria-label="Console">
          {groups.map(([group, items]) => (
            <div className="nav-section" key={group}>
              <span className="nav-label">{group}</span>
              {items.map(([label, href, Icon]) => (
                <a className={active === href ? "nav active" : "nav"} href={desktopPath(href)} key={href}
                  aria-label={label} aria-current={active === href ? "page" : undefined} title={label}>
                  <Icon size={17} strokeWidth={1.75} aria-hidden="true" />
                  <span>{label}</span>
                </a>
              ))}
            </div>
          ))}
        </nav>
        <div className="workspace-source" title={sourceTitle}>
          <Database size={16} aria-hidden="true" />
          <span>{sourceLabel}</span>
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <h1>{active === "/intelligence" ? "Traffic Intelligence" : title}</h1>
          <div className="system-status">
            {preview && <a className="compare" href={desktopPath("/")}>Original ↗</a>}
            <details className="snapshot-info">
              <summary className={`freshness freshness-${model.freshnessStatus}`} title={freshnessTitle}>
                <Activity size={16} aria-hidden="true" />
                <span>{model.freshnessStatus}</span>
                <small>{freshnessLabel}</small>
                <ChevronDown size={14} aria-hidden="true" />
              </summary>
              <div className="source-strip">
                <strong>Snapshot details</strong>
                <span>{freshnessTitle}</span>
                <dl>
                  <dt>Traffic</dt><dd>{latestTraffic}</dd>
                  <dt>Summary</dt><dd>{latestSummary}</dd>
                  <dt>Source</dt><dd>{sourceLabel}</dd>
                  <dt>Build</dt><dd>{buildLabel}</dd>
                </dl>
              </div>
            </details>
            <a href={desktopPath("/health") + "#alarms"} className={alertCount ? "alerts-link has-alerts" : "alerts-link"}>
              <Bell size={15} aria-hidden="true" />
              {alertCount ? `${alertCount} ${alertCount === 1 ? "alert" : "alerts"}` :
                model.freshnessStatus === "fresh" ? "No active warnings" : "Status not current"}
            </a>
          </div>
        </header>
        {active === "/" ? (
          <div className="overview-tools">
            <nav className="period-tabs" aria-label="Traffic period">
              {["today", "week", "month"].map(period => {
                const params = new URLSearchParams({ period });
                if (preview && keep?.device) params.set("device", keep.device);
                if (filters.trafficClass && filters.trafficClass !== "all") params.set("trafficClass", filters.trafficClass);
                if (desktop) params.set("desktop", "1");
                return <a key={period} href={`${preview ? "/preview" : "/"}?${params}`} aria-current={(filters.period || "today") === period ? "page" : undefined}>{period}</a>;
              })}
            </nav>
            {preview && <nav className="jump-nav" aria-label="Dashboard sections">
              <a className="xp-direct" href="#explore">Apps & domains</a>
              <a href="#channels">Channels</a>
              <a href="#rankings">Rankings</a>
              <a href="#system">Health</a>
            </nav>}
            <details className="overview-filters" open={hasFilters}>
              <summary><SlidersHorizontal size={15} />Filters<ChevronDown size={14} /></summary>
              {filterForm}
            </details>
          </div>
        ) : active !== "/channels" && active !== "/settings" && filterForm}
        {children}
      </main>
    </div>
  );
}
