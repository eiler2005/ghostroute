import type { flowAttribution } from "@/lib/flow-attribution.mjs";
import { compactBytes } from "./Widgets";

type Coverage = ReturnType<typeof flowAttribution>;

function share(value: number | null) {
  if (value === null) return "—";
  return value > 0 && value < 0.001 ? "<0.1%" : (value * 100).toFixed(1) + "%";
}

export function FlowAttribution({ coverage, client = false }: { coverage?: Coverage; client?: boolean }) {
  // Old prepared windows have the ranking totals but no measured intersection.
  if (!coverage) return null;
  const c = coverage;
  const metrics = [
    ["With a domain", c.domainShare, c.domainBytes, c.sampledBytes],
    ["Apps among named traffic", c.namedAppShare, c.namedAppBytes, c.domainBytes],
    ["Apps across all samples", c.appShare, c.appBytes, c.sampledBytes],
  ] as const;
  return (
    <section className={client ? "flow-attribution" : "card flow-attribution"} aria-label="Flow coverage">
      {!client && <div className="flow-heading">
        <h2>Flow coverage</h2><span>{compactBytes(c.sampledBytes)} sampled</span>
      </div>}
      <dl>
        {metrics.map(([label, ratio, part, total]) => (
          <div key={label} data-part={part} data-total={total}>
            <dt>{label}</dt>
            <dd>{share(ratio)}
              <span className="flow-track" aria-hidden="true">
                {ratio !== null && <i style={{ width: `${100 * ratio}%` }} />}
              </span>
            </dd>
            <dd>{total ? compactBytes(part) + " of " + compactBytes(total) : "No named traffic"}</dd>
          </div>
        ))}
      </dl>
      <details>
        <summary>{compactBytes(c.unnamedBytes)} without a domain</summary>
        <p>Of that traffic, {compactBytes(c.appOnlyBytes)} matched an app through shared DNS names.
          {" "}{compactBytes(c.neitherBytes)} had neither an app nor a domain.</p>
        <p>Connection hosts supplied {compactBytes(c.hostBytes)} of the named traffic.
          The percentages describe sampled connections. WAN and device totals are measured separately.</p>
      </details>
    </section>
  );
}
