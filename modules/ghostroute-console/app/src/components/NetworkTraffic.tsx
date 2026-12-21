import { ArrowDown, ArrowUp, Globe, Network } from "lucide-react";
import type { networkBoundaryForPeriod } from "@/lib/server/selectors/dashboard";
import { bytes, shortDateTime } from "./Widgets";

type Boundary = ReturnType<typeof networkBoundaryForPeriod>;
type Reading = Boundary["local"];

type FlowCoverage = {
  denominator: string;
  observed_bytes: number;
  attributed_bytes: number;
  coverage_pct: number | null;
};

export function FlowSample({ coverage, preparedAt }: { coverage?: FlowCoverage | null; preparedAt?: string }) {
  if (coverage?.denominator !== "flow_detail" || coverage.coverage_pct === null) {
    return <p className="subtle">Flow sample unavailable for this period.</p>;
  }
  return (
    <p className="subtle rank-coverage" data-flow-coverage={coverage.observed_bytes} data-labelled-bytes={coverage.attributed_bytes}>
      Flow sample · <strong>{bytes(coverage.attributed_bytes)} of {bytes(coverage.observed_bytes)}</strong> with a destination label ({coverage.coverage_pct}%)
      {preparedAt && <> · Prepared <time dateTime={preparedAt}>{shortDateTime(preparedAt).slice(0, 11)} MSK</time></>}
    </p>
  );
}

function volume(reading: Reading, amount: number | null) {
  return reading.status === "unavailable" || amount === null ? "—" : bytes(amount);
}

function Observation({ reading, today }: { reading: Reading; today: boolean }) {
  const { status, from, to } = reading;
  const stamp = (value: string) => shortDateTime(value).slice(today ? 6 : 0, 11);
  return (
    <div className="network-observation">
      <span data-status={status}>{status === "partial" ? "Partial" : status === "observed" ? "Observed" : "Unavailable"}</span>
      {status !== "unavailable" && from && to && (
        <span><time dateTime={from}>{stamp(from)}</time>–<time dateTime={to}>{stamp(to)}</time> MSK</span>
      )}
    </div>
  );
}

export function NetworkTraffic({ boundary }: { boundary: Boundary }) {
  const { internet, local, period } = boundary;
  const today = period === "today";
  const { rx_bytes: down, tx_bytes: up, total_bytes: total } = internet;
  const showSplit = internet.status !== "unavailable" && total !== null && total > 0 &&
    down !== null && up !== null && down + up === total;
  return (
    <section className="card network-traffic" aria-label="Network traffic">
      <div className="network-columns">
        <section aria-labelledby="wan-title">
          <div className="network-heading">
            <h2 id="wan-title"><Globe size={18} aria-hidden />Internet (WAN)</h2>
            <Observation reading={internet} today={today} />
          </div>
          <dl className="network-transfers">
            <div><dt>Total</dt><dd>{volume(internet, total)}</dd></div>
            <div><dt><ArrowDown size={16} aria-hidden />Download</dt><dd>{volume(internet, down)}</dd></div>
            <div><dt><ArrowUp size={16} aria-hidden />Upload</dt><dd>{volume(internet, up)}</dd></div>
          </dl>
          {showSplit && <div className="network-split" aria-hidden><i style={{ width: `${100 * down / total}%` }} /></div>}
        </section>
        <section aria-labelledby="lan-title">
          <div className="network-heading">
            <h2 id="lan-title"><Network size={18} aria-hidden />Local network (LAN)</h2>
            <Observation reading={local} today={today} />
          </div>
          <div className="network-local">
            <dl><dt>Observed total</dt><dd>{volume(local, local.total_bytes)}</dd></dl>
            <p>Only transfers seen by the router. Switched Wi-Fi or Ethernet traffic can be missing.</p>
          </div>
        </section>
      </div>
      <footer>
        <strong>{today ? "Today" : period === "week" ? "This week" : "This month"} · Whole network</strong>
        {boundary.unprofiledIngressBytes !== null && boundary.unprofiledIngressBytes > 0 && (
          <span>Remote traffic without a confirmed profile · <strong>{bytes(boundary.unprofiledIngressBytes)}</strong> excluded from client totals</span>
        )}
        <span>Only the period filter applies. WAN counts every crossing, including router and tunnel traffic. Accelerated flows can bypass device counters.</span>
      </footer>
    </section>
  );
}
