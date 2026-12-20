import { bytes } from "@/components/Widgets";
import type { TrafficIntelligenceModel } from "@/lib/server/selectors/traffic-intelligence";
import styles from "./TrafficIntelligenceCard.module.css";

const utc = new Intl.DateTimeFormat("en-GB", {
  day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
  hourCycle: "h23", timeZone: "UTC",
});
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });
const share = (part: number, total: number) => total ? percent.format(part / total) : "—";
const confidence = [["high", "High"], ["medium", "Medium"], ["low", "Low"], ["unknown", "Unknown"]] as const;
const statusLabels = {
  current: "Current", waiting: "Waiting for samples", stale: "Stale", "source-problem": "Source problem",
};

function UtcTime({ value }: { value: string }) {
  return <time dateTime={value}>{utc.format(new Date(value))}</time>;
}

export function TrafficIntelligenceCard({ model }: { model: TrafficIntelligenceModel }) {
  const { status, problem, stale, observationDelayed, report } = model;
  return (
    <section className={`card ${styles.card}`} aria-labelledby="traffic-intelligence-title">
      <header className={styles.header}>
        <div>
          <h2 id="traffic-intelligence-title">Traffic Intelligence</h2>
          <p>All LAN observations in the latest window. Independent of these page filters.</p>
        </div>
        <span className={styles.status} data-status={status}>{statusLabels[status]}</span>
      </header>
      {problem && <p>{problem}{report ? " Showing the last available report." : ""}</p>}
      {stale && <p>The latest available observations are more than 45 minutes old.</p>}
      {!stale && observationDelayed && <p>No observations in the last 10 minutes.</p>}
      {!report ? (
        <p>{status === "waiting" ? "Traffic types will appear after the first complete snapshot pair." : "Traffic types are unavailable."}</p>
      ) : (
        <>
          <p className={styles.window}>
            {report.windowStart && report.windowEnd ? (
              <>Observed <UtcTime value={report.windowStart} /> to <UtcTime value={report.windowEnd} /> UTC. </>
            ) : "No flow observations in this report. "}
            Updated <UtcTime value={report.processedAt} /> UTC.
          </p>
          {(report.polls !== null || report.notes.length > 0) && (
            <p className={styles.window}>
              {report.polls !== null && <>{report.polls} of 9 polls. </>}
              {report.notes.join(" ")}
            </p>
          )}
          <dl className={styles.metrics}>
            <div><dt>Verified names (H/F)</dt><dd>{share(report.namedBytes, report.flowBytes)}</dd></div>
            <div><dt>Catalog apps among named (A/H)</dt><dd>{share(report.appBytes, report.namedBytes)}</dd></div>
            <div><dt>Typed (high + medium)</dt><dd>{share(report.typedBytes, report.flowBytes)}</dd></div>
            <div><dt>Possible P2P video (low)</dt><dd>{share(report.p2pBytes, report.flowBytes)}</dd></div>
            <div><dt>Unknown type</dt><dd>{share(report.unknownBytes, report.flowBytes)}</dd></div>
          </dl>
          {report.rows.length > 0 && (
            <details className={styles.details}>
              <summary>Type breakdown</summary>
              <ul className={styles.rows}>
                {report.rows.map(row => (
                  <li key={row.key}>
                    <div className={styles.rowTitle}><strong>{row.label}</strong><span>{bytes(row.bytes)} · {share(row.bytes, report.flowBytes)}</span></div>
                    <span className={styles.breakdown}>
                      {confidence.filter(([level]) => row.counts[level] > 0)
                        .map(([level, label]) => `${label} ${bytes(row.counts[level])}`).join(" · ")}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <p className={styles.window}>Diagnostic estimate. Possible P2P video is a low-confidence signal.</p>
        </>
      )}
    </section>
  );
}
