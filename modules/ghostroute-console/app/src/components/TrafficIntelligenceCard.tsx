import { bytes } from "@/components/Widgets";
import { UdpServiceEstimate } from "./UdpServiceEstimate";
import type { TrafficIntelligenceModel } from "@/lib/server/selectors/traffic-intelligence";
import { NamedTraffic, NameReaderStatus, TrafficIntelligenceEvidence, UtcTime } from "./TrafficIntelligenceBreakdown";
import { share } from "@/lib/intelligence/share.mjs";
import styles from "./TrafficIntelligenceCard.module.css";

const confidence = [["high", "High"], ["medium", "Medium"], ["low", "Low"], ["unknown", "Unknown"]] as const;
const statusLabels = {
  current: "Current", waiting: "Waiting for samples", stale: "Stale", "source-problem": "Source problem",
};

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
            <div><dt>Verified names (H/F)</dt><dd>{share(report.shares.named)}</dd></div>
            <div><dt>Catalog apps among named (A/H)</dt><dd>{share(report.shares.app)}</dd></div>
            <div><dt>Catalog apps (all traffic)</dt><dd>{share(report.shares.appTotal)}</dd></div>
            <div><dt>Typed (high + medium)</dt><dd>{share(report.shares.typed)}</dd></div>
            <div><dt>P2P / Torrents (medium)</dt><dd>{share(report.shares.transfers)}</dd></div>
            <div><dt>All estimates (low)</dt><dd>{share(report.shares.tentative)}</dd></div>
            <div><dt>Possible P2P video (low)</dt><dd>{share(report.shares.p2p)}</dd></div>
            <div><dt>Unknown type</dt><dd>{share(report.shares.unknown)}</dd></div>
          </dl>
          {(report.transferBytes > 0 || report.possiblePeerBytes > 0) && (
            <p className={styles.window}>
              Peer transfers · {bytes(report.transferBytes)} medium confidence · {bytes(report.possiblePeerBytes)} low confidence.
              Only the medium estimate counts toward typed traffic.
            </p>
          )}
          {report.intelligence?.namedTraffic && <NamedTraffic intelligence={report.intelligence} />}
          {report.rows.length > 0 && (
            <details className={styles.details}>
              <summary>Type breakdown</summary>
              <ul className={styles.rows}>
                {report.rows.map(row => (
                  <li key={row.key}>
                    <div className={styles.rowTitle}><strong>{row.label}</strong><span>{bytes(row.bytes)} · {share(row.share)}</span></div>
                    <span className={styles.breakdown}>
                      {confidence.filter(([level]) => row.counts[level] > 0)
                        .map(([level, label]) => `${label} ${bytes(row.counts[level])}`).join(" · ")}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {report.intelligence && <TrafficIntelligenceEvidence intelligence={report.intelligence} />}
          {report.intelligence?.udpServices && (
            <UdpServiceEstimate
              zoom={report.intelligence.udpServices.byService.zoom.bytes}
              teams={report.intelligence.udpServices.byService.teams.bytes}
            />
          )}
          {report.collector && <NameReaderStatus collector={report.collector} />}
          <p className={styles.window}>Peer activity does not identify an app or file.
            Possible P2P video is included in low-confidence estimates.</p>
        </>
      )}
    </section>
  );
}
