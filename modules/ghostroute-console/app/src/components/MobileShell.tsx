import { Bell, ChevronDown, ChevronRight, Monitor, Search } from "lucide-react";
import { mobileDock, mobileMore } from "@/app/m/mobile-navigation";
import { RouteMark } from "@/components/RouteMark";
import { shortDateTime } from "@/components/Widgets";
import type { ConsoleFilters, ConsoleModel } from "@/lib/server/types";

function withDesktopBypass(path: string) {
  const [base, query = ""] = path.split("?");
  const params = new URLSearchParams(query);
  params.set("desktop", "1");
  const suffix = params.toString();
  return suffix ? `${base}?${suffix}` : base;
}

export function mobileDesktopHref(path: string) {
  if (path === "/m") return withDesktopBypass("/");
  if (path.startsWith("/m/")) return withDesktopBypass(path.slice(2) || "/");
  return withDesktopBypass(path);
}

export function MobileShell({
  active,
  model,
  filters,
  desktopPath,
  keep,
  children,
}: {
  active: string;
  model: ConsoleModel;
  filters: ConsoleFilters;
  desktopPath: string;
  keep?: Record<string, string>;
  children: React.ReactNode;
}) {
  const freshnessLabel =
    model.freshnessMinutes === null
      ? "No snapshot"
      : model.freshnessMinutes === 0
        ? "Updated now"
        : `${model.freshnessStatus === "stale" ? "Stale" : "Updated"} ${model.freshnessMinutes}m ago`;
  const trafficTimestamp = model.runtime.latestSnapshots.traffic_facts || model.runtime.latestSnapshots.traffic_summary || model.runtime.latestSnapshots.traffic;
  const showSearch = active === "/m/apps" || active === "/m/catalog";
  const inMore = mobileMore.some(([, href]) => href === active);
  const search = (
    <form className="mobile-filter" action={active === "/m" ? "/m/traffic" : active} role="search">
      {active === "/m/apps" && Object.entries(keep || {}).map(([key, value]) => (
        key !== "search" && value ? <input key={key} type="hidden" name={key} value={value} /> : null
      ))}
      <label className="mobile-search">
        <Search size={17} aria-hidden />
        <input type="search" aria-label="Search" name="search" defaultValue={filters.search || ""} placeholder={active === "/m" ? "Search flows" : active === "/m/apps" ? "Search devices" : "Search"} />
      </label>
      <button type="submit">Go</button>
    </form>
  );
  return (
    <main className="mobile-shell">
      <header className="mobile-header">
        <a className="mobile-brand" href="/m" aria-label="GhostRoute Mobile"><RouteMark size={28} /><strong>GhostRoute <span>Mobile</span></strong></a>
        <details className="mobile-more">
          <summary className={inMore ? "active" : undefined}>More <ChevronDown size={16} aria-hidden /></summary>
          <nav className="mobile-nav" aria-label="More sections">
            {mobileMore.map(([label, href]) => (
              <a aria-current={active === href ? "page" : undefined} href={href} key={href}>{label}<ChevronRight size={15} aria-hidden /></a>
            ))}
          </nav>
        </details>
      </header>

      <nav className="mobile-dock" aria-label="Mobile Console navigation">
        {mobileDock.map(([label, href, path]) => (
          <a aria-current={active === href ? "page" : undefined} href={href} key={href}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={path} /></svg>
            {label}
          </a>
        ))}
      </nav>

      <div className="mobile-status">
        <span className={`mobile-freshness mobile-freshness-${model.freshnessStatus}`}>{freshnessLabel}</span>
        <a className={model.alerts.length ? "mobile-alerts" : undefined} href="/m/health#alarms">
          <Bell size={15} aria-hidden />{model.alerts.length} {model.alerts.length === 1 ? "alert" : "alerts"}
        </a>
      </div>

      {showSearch && search}
      {children}
      <footer className="mobile-footer">
        {active === "/m" && search}
        <a href={mobileDesktopHref(desktopPath)}><Monitor size={16} aria-hidden /> Desktop version</a>
        <span>Traffic {trafficTimestamp ? shortDateTime(trafficTimestamp).split(" ").pop()?.slice(0, 8) : "n/a"} · Build {model.runtime.buildCommit}</span>
      </footer>
    </main>
  );
}
