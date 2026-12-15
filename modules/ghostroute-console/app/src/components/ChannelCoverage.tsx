import { AlertCircle, CheckCircle2 } from "lucide-react";
import { channelCoverageForPeriod } from "@/lib/server/selectors/dashboard";
import { bytes } from "@/components/Widgets";

const labels: Record<string, string> = {
  available: "Sampler online", observed: "Bytes observed", baseline: "First reading",
  sampled: "TCP samples", unavailable: "Read failed", inactive: "Inactive",
  stale: "Reading overdue", missing: "No measurement", listening: "No repeated socket",
};

export function ChannelCoverage({ period = "today" }: { period?: string }) {
  const rows = channelCoverageForPeriod(period);
  if (!rows.length) return <p>Channel coverage unavailable. Shares reflect measured traffic only.</p>;
  const measured = rows.filter(row => row.bytes !== null && row.bytes > 0).length;
  const partial = rows.some(row => row.gaps > 0 || !["observed", "available", "inactive"].includes(row.status));
  const color = partial ? "#efc482" : "#62e4be";
  const Icon = partial ? AlertCircle : CheckCircle2;
  return (
    <details className="channel-coverage" style={{ marginTop: 12, fontSize: 13, lineHeight: 1.5 }}>
      <summary style={{ cursor: "pointer", color, paddingBlock: 8 }}>
        <Icon size={15} aria-hidden style={{ verticalAlign: "middle", marginRight: 6 }} />
        {partial ? "Partial coverage" : "Channel coverage"} · {measured} of {rows.length} with client bytes
      </summary>
      <p>Shares use measured client bytes. A dash means no client volume was observed.</p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 290px), 1fr))", columnGap: 28 }}>
      {rows.map(row => (
        <div key={row.channel} data-channel-status={row.status}
          style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: "2px 8px",
            paddingBlock: 10, borderBottom: "1px solid #30353b", fontVariantNumeric: "tabular-nums" }}>
          <strong>{row.channel}</strong>
          <strong style={{ textAlign: "right" }}>{row.bytes === null ? "—" : bytes(row.bytes)}</strong>
          <span style={{ color: "#a9b2be" }}>{labels[row.status] || "No measurement"}{row.gaps ? " · Gaps" : ""}</span>
          {row.last && <time style={{ textAlign: "right", color: "#a9b2be" }} dateTime={row.last}>
            {new Date(row.last).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Moscow" })} MSK
          </time>}
          {row.transportBytes !== null && <span style={{ gridColumn: "1 / -1", color: "#9bcaff" }}>
            Sampled TCP · {bytes(row.transportBytes)}
          </span>}
        </div>
      ))}
      </div>
      <p>TCP samples count only connections seen twice. They include protocol overhead and stay outside client totals.</p>
    </details>
  );
}
