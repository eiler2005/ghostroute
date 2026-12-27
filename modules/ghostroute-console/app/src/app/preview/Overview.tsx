import { ArrowUpRight, Globe, Network, Monitor, Search, TriangleAlert, CircleCheck, Clock3 } from "lucide-react";
import { bytes } from "@/components/Widgets";
import { NetworkTraffic } from "@/components/NetworkTraffic";
import type { networkBoundaryForPeriod } from "@/lib/server/selectors/dashboard";
import type { ConsoleModel } from "@/lib/server/types";

export function Signals({
  model,
  children,
  mobile = false,
}: {
  model: ConsoleModel;
  children: React.ReactNode;
  mobile?: boolean;
}) {
  const rank: Record<string, number> = { critical: 0, warning: 1, review: 2, info: 3 };
  const alerts = [...model.alerts].sort(
    (a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9),
  );
  const top = alerts[0],
    late = model.freshnessStatus !== "fresh";
  const Icon = late ? Clock3 : top ? TriangleAlert : CircleCheck;
  return (
    <details className={"signal " + (late ? "late" : top?.severity || "quiet")}>
      <summary>
        <Icon size={18} />
        <b>{late ? "Snapshot not current" : top?.title || "No active warnings"}</b>
        <span>{late && top ? "Last report · " + top.title : top ? top.severity : "Snapshot"}</span>
      </summary>
      <div>
        {children}
        <a className="jump" href={(mobile ? "/m" : "") + "/health#alarms"}>
          Open Health Center <ArrowUpRight size={15} />
        </a>
      </div>
    </details>
  );
}

export function Overview({
  boundary,
  total,
  coverage,
  mobile = false,
}: {
  boundary: ReturnType<typeof networkBoundaryForPeriod>;
  total: number | null;
  coverage?: {
    denominator: string;
    coverage_pct: number | null;
    observed_bytes: number;
    attributed_bytes: number;
  } | null;
  mobile?: boolean;
}) {
  const { internet, local } = boundary;
  const labelled = coverage?.denominator === "flow_detail" && coverage.coverage_pct != null ? coverage : null;
  const volume = (n: number | null) => (n == null ? "—" : bytes(n));
  const wan = internet.status !== "unavailable";
  const period = boundary.period === "today" ? "Today" : boundary.period === "week" ? "This week" : "This month";
  return (
    <section className="readings">
      <div className="meters">
        <div>
          <h2>
            <Globe />
            Internet (WAN)
          </h2>
          <b>{wan ? volume(internet.total_bytes) : "—"}</b>
          <small>{wan ? "↓ " + volume(internet.rx_bytes) + "  ↑ " + volume(internet.tx_bytes) : "Unavailable"}</small>
        </div>
        <div>
          <h2>
            <Network />
            Local (LAN)
          </h2>
          <b>{local.status !== "unavailable" ? volume(local.total_bytes) : "—"}</b>
          <small>Router observations only</small>
        </div>
        <div>
          <h2>
            <Monitor />
            Client traffic
          </h2>
          <b className={mobile ? "mobile-total" : undefined}>{volume(total)}</b>
          <small>Device & profile counters</small>
        </div>
        <div>
          <h2>
            <Search />
            Labelled flow bytes
          </h2>
          <b>{labelled ? labelled.coverage_pct + "%" : "—"}</b>
          <small>
            {labelled
              ? volume(labelled.attributed_bytes) + " of " + volume(labelled.observed_bytes) + " sampled"
              : "Flow sample unavailable"}
          </small>
        </div>
      </div>
      <details className="sources">
        <summary>
          {period} · WAN {internet.status} · LAN {local.status} <span>Details</span>
        </summary>
        <NetworkTraffic boundary={boundary} />
        <p>Network, client and flow measurements can overlap.</p>
      </details>
      {Number(boundary.unprofiledIngressBytes) > 0 && (
        <p>Excluded from client totals · {volume(boundary.unprofiledIngressBytes)} without a confirmed profile</p>
      )}
    </section>
  );
}

export function PreviewGroup({
  enabled,
  title,
  subtitle,
  children,
  open,
  id,
}: {
  enabled: boolean;
  title: string;
  subtitle: string;
  children: React.ReactNode;
  open?: boolean;
  id?: string;
}) {
  if (!enabled) return <>{children}</>;
  return (
    <details className="fold" id={id} open={open}>
      <summary>
        <b>{title}</b>
        <span>{subtitle}</span>
      </summary>
      <div className="inside">{children}</div>
    </details>
  );
}
