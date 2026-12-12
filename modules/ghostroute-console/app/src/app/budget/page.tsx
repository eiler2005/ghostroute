import { ConsoleShell } from "@/components/ConsoleShell";
import { bytes, EmptyState, MetricCard, ProgressBar } from "@/components/Widgets";
import { buildBudgetModel } from "@/lib/server/selectors/budget";
import { filtersFromSearchParams, type SearchParams } from "@/lib/server/page";

function quotaBytes(bytesEnv: string, gbEnv: string) {
  const rawBytes = Number(process.env[bytesEnv] || 0);
  if (Number.isFinite(rawBytes) && rawBytes > 0) return rawBytes;
  const gb = Number(process.env[gbEnv] || 0);
  return Number.isFinite(gb) && gb > 0 ? gb * 1024 ** 3 : 0;
}

function pct(used: number, quota: number) {
  return quota > 0 ? Math.round((used / quota) * 100) : 0;
}

function tone(value: number) {
  if (value >= 100) return "crit";
  if (value >= 80) return "warn";
  return "ok";
}

function Allowance({ title, used, limit }: { title: string; used: number; limit: number }) {
  const share = pct(used, limit);
  const fraction = limit > 0 ? Math.min(100, used * 100 / limit) : 0;
  return (
    <section className={`card allowance allowance-${tone(share)}`}>
      <div>
        <h2>{title}</h2>
        <strong>{bytes(used)}</strong>
        <p>{limit ? `of ${bytes(limit)}` : "Quota not configured"}</p>
      </div>
      <div className="allowance-dial">
        <svg viewBox="0 0 80 80" aria-hidden="true">
          <circle cx="40" cy="40" r="36" />
          <circle cx="40" cy="40" r="36" pathLength="100" strokeDasharray={`${fraction} 100`} />
        </svg>
        <b>{limit ? `${share}%` : "—"}</b>
      </div>
    </section>
  );
}

export default async function BudgetPage({ searchParams }: { searchParams?: SearchParams }) {
  const filters = await filtersFromSearchParams(searchParams);
  const model = buildBudgetModel(filters);
  const vpsQuota = quotaBytes("GHOSTROUTE_CONSOLE_VPS_QUOTA_BYTES", "GHOSTROUTE_CONSOLE_VPS_QUOTA_GB");
  const lteQuota = quotaBytes("GHOSTROUTE_CONSOLE_LTE_QUOTA_BYTES", "GHOSTROUTE_CONSOLE_LTE_QUOTA_GB");
  const vpsUsed = model.totals.viaVpsBytes;
  const directUsed = model.totals.directBytes;
  const vpsPct = pct(vpsUsed, vpsQuota);
  const ltePct = pct(directUsed, lteQuota);
  const top = [...model.devices].sort((a, b) => (b.total_bytes || 0) - (a.total_bytes || 0))[0];
  const { forecast, resetDay, daily: history, cycle } = model.budget;

  return (
    <ConsoleShell active="/budget" model={model} filters={filters}>
      <div className="budget-overview">
        <Allowance title="VPS traffic" used={vpsUsed} limit={vpsQuota} />
        <Allowance title="LTE / direct reserve" used={directUsed} limit={lteQuota} />
        <MetricCard label="VPS cycle forecast" value={forecast === null ? "n/a" : bytes(forecast)} detail={`Next reset ${cycle.end} MSK`} />
        <MetricCard label="Largest consumer" value={top?.label || "n/a"} detail={top ? bytes(top.total_bytes || 0) : "no factual devices"} />
      </div>

      <div className="grid two budget-columns">
        <section className="card">
          <h2>Device usage</h2>
          {model.devices.length === 0 ? (
            <EmptyState title="No factual traffic snapshots" />
          ) : (
            <table className="table budget-usage">
              <thead>
                <tr><th>Device</th><th>VPS</th><th>Direct</th><th>Total</th><th>Share</th></tr>
              </thead>
              <tbody>
                {model.devices.map((row) => {
                  const share = model.totals.observedBytes > 0 ? Math.round(((row.total_bytes || 0) / model.totals.observedBytes) * 100) : 0;
                  return (
                    <tr key={row.id || row.label}>
                      <td>{row.label || row.id}</td>
                      <td>{bytes(row.via_vps_bytes || 0)}</td>
                      <td>{bytes(row.direct_bytes || 0)}</td>
                      <td>{bytes(row.total_bytes || 0)}</td>
                      <td><span className="budget-share"><i aria-hidden="true" style={{ width: `${Math.min(share, 100)}%` }} />{share}%</span></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>

        <aside className="card side-panel">
          <h2>Thresholds and forecast</h2>
          <div className="detail-list">
            <div className="detail-row"><span>VPS quota</span><strong>{vpsQuota ? bytes(vpsQuota) : "not set"}</strong></div>
            {vpsQuota ? <ProgressBar value={vpsPct} tone={tone(vpsPct)} /> : null}
            <div className="detail-row"><span>LTE/direct quota</span><strong>{lteQuota ? bytes(lteQuota) : "not set"}</strong></div>
            {lteQuota ? <ProgressBar value={ltePct} tone={tone(ltePct)} /> : null}
            <div className="detail-row"><span>Billing cycle starts</span><strong>{cycle.start} MSK</strong></div>
            <div className="detail-row"><span>Reset day</span><strong>{resetDay}</strong></div>
            <p className="subtle">{forecast === null ? "Waiting for complete daily history." : "Estimate from completed days of this billing cycle."}</p>
            <div className="detail-row"><span>Provider billing API</span><strong>{process.env.GHOSTROUTE_PROVIDER_BILLING_ENABLED === "1" ? "enabled" : "disabled"}</strong></div>
            <div className="detail-row"><span>Notification actions</span><strong>post-MVP</strong></div>
          </div>
        </aside>
      </div>
      <section className="card" style={{ marginTop: 14 }}>
        <h2>Daily history</h2>
        <div className="detail-list">
          {history.length === 0 ? (
            <div className="subtle">No hourly aggregates yet.</div>
          ) : (
            history.map(({ day, routes: row }) => (
              <div className="detail-row" key={day}>
                <span>{day}</span>
                <strong>VPS {bytes(row.VPS || 0)} / Direct {bytes(row.Direct || 0)} / Mixed {bytes(row.Mixed || 0)} / Unknown {bytes(row.Unknown || 0)}</strong>
              </div>
            ))
          )}
        </div>
      </section>
    </ConsoleShell>
  );
}
