import { ArrowUpRight } from "lucide-react";
import { compactBytes } from "@/components/Widgets";
import { trafficLeaders } from "@/lib/server/selectors/dashboard";
import type { ConsoleFilters } from "@/lib/server/types";

type Item = { label: string; value: number };

function Leaders({ title, rows, links = false, denominator, mobile, byCount = false }: {
  title: string; rows: Item[]; links?: boolean; denominator?: number; mobile?: boolean; byCount?: boolean;
}) {
  return (
    <div>
      <h3>{title}</h3>
      {rows.length ? <ol>{rows.map(({ label, value }) => (
        <li key={label} data-value={value}>
          <div className="leader-name">
            {links ? <a href={`${mobile ? "/m" : ""}/traffic?search=${encodeURIComponent(label)}`} title={label}>{label}</a>
              : <span title={label}>{label}</span>}
            <i aria-hidden="true" style={{ width: `${100 * value / Math.max(1, rows[0].value)}%` }} />
          </div>
          <b>{byCount ? value.toLocaleString("en-US") : compactBytes(value)}</b>
          {!byCount && !!denominator && <small>{value * 1000 < denominator ? "<0.1" : (100 * value / denominator).toFixed(1)}%</small>}
        </li>
      ))}</ol> : <p>{byCount ? "No linked connections" : "No matched bytes"}</p>}
    </div>
  );
}

export function TrafficLeaders({ filters, mobile = false }: { filters: ConsoleFilters; mobile?: boolean }) {
  const { apps, destinations, connections, detailBytes } = trafficLeaders(filters);
  const period = filters.period === "week" ? "This week" : filters.period === "month" ? "This month" : "Today";
  return (
    <section className="leaders" aria-labelledby="traffic-leaders">
      <div className="leaders-head">
        <h2 id="traffic-leaders">Where traffic goes</h2>
        <a href="#explore">By client <ArrowUpRight size={15} aria-hidden="true" /></a>
      </div>
      <div className="leaders-grid">
        <Leaders title="Top apps" denominator={detailBytes}
          rows={apps.map((app: {app_family: string; bytes: number}) => ({ label: app.app_family, value: app.bytes }))} />
        <Leaders title="By destination" denominator={detailBytes} links={!filters.period || filters.period === "today"} mobile={mobile}
          rows={destinations.map((row: {label: string; bytes: number}) => ({ label: row.label, value: row.bytes }))} />
        <Leaders title="Profile connections" byCount
          rows={connections.map((row: {label: string; connections: number}) => ({ label: row.label, value: row.connections }))} />
      </div>
      <p>{period} · {detailBytes ? `Shares of ${compactBytes(detailBytes)} sampled. Apps and destinations overlap.` : "Sample shares unavailable."} Profile activity counts connections only.</p>
    </section>
  );
}
