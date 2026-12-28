import { ArrowUpRight } from "lucide-react";
import { compactBytes } from "@/components/Widgets";
import { trafficLeaders } from "@/lib/server/selectors/dashboard";
import { getTrafficIntelligenceModel } from "@/lib/server/selectors/traffic-intelligence";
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

function RecentVideo({ mobile }: { mobile: boolean }) {
  const { recentVideo: video } = getTrafficIntelligenceModel();
  const share = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });
  const end = video?.windowEnd && new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit",
  }).format(new Date(video.windowEnd));
  return (
    <section aria-label="Possible P2P video" style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--line)" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: "6px 14px" }}>
        <a style={{ color: "var(--mint)", fontWeight: 600 }} href={mobile ? "/m/traffic" : "/traffic"}>
          Possible P2P video ↗
        </a>
        {video && <>
          <strong>{compactBytes(video.bytes)}{video.share != null && ` · ${share.format(video.share)}`}</strong>
          <span>Download {compactBytes(video.downBytes)}</span>
          <span>Upload {compactBytes(video.upBytes)}</span>
        </>}
      </div>
      <p>Whole network · Last 45 min{end && ` to ${end} MSK`} · {video
        ? "Low confidence. Included in sampled traffic. The streaming service is unconfirmed."
        : "No fresh, complete estimate available."}</p>
    </section>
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
      <RecentVideo mobile={mobile} />
    </section>
  );
}
