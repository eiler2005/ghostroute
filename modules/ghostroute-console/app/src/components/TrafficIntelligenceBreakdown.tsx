import { bytes } from "@/components/Widgets";
import type { TrafficIntelligenceModel } from "@/lib/server/selectors/traffic-intelligence";
import styles from "./TrafficIntelligenceCard.module.css";

type IntelligenceRow = {
  key: string;
  label?: string;
  bytes: number;
  downloadBytes?: number | null;
  uploadBytes?: number | null;
  confidence?: string;
  share?: number | null;
};

const utc = new Intl.DateTimeFormat("en-GB", {
  day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
  hourCycle: "h23", timeZone: "UTC",
});
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });
export const share = (ratio?: number | null) => ratio == null ? "—" : percent.format(ratio);

export function UtcTime({ value }: { value: string }) {
  return <time dateTime={value}>{utc.format(new Date(value))}</time>;
}

function TrafficDirections({ downloadBytes, uploadBytes }: Pick<IntelligenceRow, "downloadBytes" | "uploadBytes">) {
  if (downloadBytes == null && uploadBytes == null) return null;
  return (
    <span className={styles.breakdown} data-intelligence-directions>
      Download {downloadBytes == null ? "—" : bytes(downloadBytes)}
      {" · "}
      Upload {uploadBytes == null ? "—" : bytes(uploadBytes)}
    </span>
  );
}

export function TrafficIntelligenceBreakdown({ title, rows }: { title: string; rows?: IntelligenceRow[] }) {
  if (!rows?.length) return null;
  return (
    <details className={styles.details} data-intelligence-breakdown>
      <summary>{title}</summary>
      <ul className={styles.rows} aria-label={title} role="list">
        {rows.map(row => (
          <li key={row.key}>
            <div className={styles.rowTitle}>
              <strong>{row.label ?? "Unlabeled group"}</strong>
              <span>{bytes(row.bytes)}{row.share != null && <> · {share(row.share)}</>}</span>
            </div>
            {row.confidence && <span className={styles.breakdown}>{row.confidence} confidence</span>}
            <TrafficDirections downloadBytes={row.downloadBytes} uploadBytes={row.uploadBytes} />
          </li>
        ))}
      </ul>
    </details>
  );
}

type Intelligence = NonNullable<NonNullable<TrafficIntelligenceModel["report"]>["intelligence"]>;

export function NamedTraffic({ intelligence }: { intelligence: Intelligence }) {
  const groups = intelligence.namedTraffic;
  if (!groups) return null;
  const rows = [
    ["apps", "Catalog apps"], ["shared", "Shared infrastructure / CDN"],
    ["background", "Background and system"], ["other", "Other named traffic"],
  ] as const;
  return (
    <section className={styles.named} data-intelligence-breakdown aria-labelledby="named-traffic-title">
      <h3 id="named-traffic-title">Traffic with a verified name · {bytes(intelligence.namedBytes)}</h3>
      <div className={styles.bar} aria-hidden="true">
        {rows.map(([key]) => <span key={key} data-group={key} style={{ flexGrow: groups[key].bytes }} />)}
      </div>
      <dl>
        {rows.map(([key, label]) => (
          <div key={key}>
            <dt><span data-group={key} aria-hidden="true" />{label}</dt>
            <dd>{bytes(groups[key].bytes)} · {share(groups[key].share)}</dd>
          </div>
        ))}
      </dl>
      <p className={styles.window}>Shares use only bytes with a verified name. Shared hosting, storage and CDN names can serve many apps, so they receive no app credit.</p>
    </section>
  );
}

export function TrafficIntelligenceEvidence({ intelligence }: { intelligence: Intelligence }) {
  const { fullVps } = intelligence;
  return (
    <>
      <div className={styles.evidence} data-intelligence-breakdown>
        <dl>
          <div><dt>Unknown app</dt><dd>{bytes(intelligence.unknownAppBytes)}</dd></div>
          <div><dt>Without a domain</dt><dd>{bytes(intelligence.unnamedBytes)}</dd></div>
          {intelligence.catalogAvailable && (
            <>
              <div><dt>Grouped by network</dt><dd>{bytes(intelligence.networkBytes)}{intelligence.shares.network != null && <> · {share(intelligence.shares.network)}</>}</dd></div>
              <div><dt>Unresolved network</dt><dd>{bytes(intelligence.unresolvedBytes)}</dd></div>
            </>
          )}
        </dl>
        {!intelligence.catalogAvailable && <p>Network catalog unavailable.</p>}
        <TrafficDirections downloadBytes={intelligence.downloadBytes} uploadBytes={intelligence.uploadBytes} />
        {intelligence.udpHttpsBytes > 0 && (
          <p>{bytes(intelligence.udpHttpsBytes)} of unnamed UDP used the HTTPS port, a possible QUIC signal.</p>
        )}
      </div>
      {intelligence.catalogAvailable && <TrafficIntelligenceBreakdown title="Unnamed destinations by network" rows={intelligence.networks} />}
      {fullVps && (
        <details className={styles.details} data-intelligence-breakdown>
          <summary>Selected full VPS traffic</summary>
          <div className={styles.evidence}>
            <dl>
              <div><dt>Sampled flows</dt><dd>{bytes(fullVps.flowBytes)}</dd></div>
              <div><dt>Verified domain</dt><dd>{bytes(fullVps.identifiedBytes)}</dd></div>
              <div><dt>UDP</dt><dd>{bytes(fullVps.udpBytes)}</dd></div>
              <div><dt>Unnamed UDP</dt><dd>{bytes(fullVps.unidentifiedUdpBytes)}</dd></div>
            </dl>
          </div>
        </details>
      )}
    </>
  );
}

export function NameReaderStatus({ collector }: { collector: NonNullable<Intelligence["collector"]> }) {
  return (
    <details className={styles.details} data-intelligence-breakdown>
      <summary>Collector diagnostics</summary>
      <p>{collector.complete} of {collector.slots} name-reader slots completed · {collector.skipped} skipped · {collector.missing} missing</p>
      {collector.reasons.length > 0 && (
        <div className={styles.evidence}>
          <dl>{collector.reasons.map(reason => (
            <div key={reason.label}><dt>{reason.label}</dt><dd>{reason.count}</dd></div>
          ))}</dl>
        </div>
      )}
    </details>
  );
}
