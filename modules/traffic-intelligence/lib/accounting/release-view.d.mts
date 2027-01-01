type QualityStatus = "pass" | "below_minimum" | "insufficient" | "invalid" | "unavailable";
type Coverage = { domains: number | null; applications: number | null };
type Rates = { appTotal?: number | null; unknownShare?: number | null; infrastructureShare?: number | null;
  applicationScopePct?: number | null };
type NamedTraffic = Record<"apps" | "shared" | "background" | "other", { bytes: number; share: number }>;
type Activity = { completeness: number | null; collectorShare: number | null; processingMs: number | null;
  errors: number; regressions: number };
type Component = "collector" | "nameEvidence" | "applicationCatalog" | "classifier" | "qualityPolicy";
export type ReleaseQualityModel = {
  generatedAt: string;
  nativeHour?: { revision: string; first: number; checkedAt: number; verified: number;
    dnsPartial: number; tlsPartial: number;
    phase: "scheduled" | "observing" | "pending" | "finished" | "interrupted" };
  events: { time: number; kind: "activation" | "catalog" | "invalid" | "snapshot" | "timeout" | "worker" | "io" |
    "normal" | "provisional" | "confirmed" | "recovering" | "recovered" | "insufficient";
    release?: string; field?: keyof Coverage; activatedAt?: number; changed?: Component[]; rollback?: string;
    status?: QualityStatus; confidence?: "insufficient" | "unavailable" | "observed" }[];
  freshness: "fresh" | "delayed" | "stale" | "failed";
  failure: "snapshot" | "timeout" | "worker" | "io" | null;
  versions: Record<"release" | "collector" | "nameEvidence" | "applicationCatalog" | "classifier" | "qualityPolicy", string>;
  quality: Record<"integrity" | "overall" | keyof Coverage, QualityStatus>;
  reasons: string[];
  appTotalStatus: QualityStatus;
  current: Coverage & Rates & { appTotal: number | null; udpShare: number | null; typedShare?: number | null };
  activity: Activity | null;
  alerts: { field: "processing" | "integrity" | "collector" | "freshness";
    severity: "warning" | "critical"; firstSeen: number; lastSeen: number }[];
  polls: number;
  trend: Record<keyof Coverage, {
    state: "normal" | "provisional" | "confirmed" | "recovering" | "recovered" | "insufficient";
    severity: "warning" | "critical" | null;
    baseline: number | null;
    drop: number | null;
    shifted: boolean;
    direction?: "improving" | "stable" | "declining" | "regression" | "unknown";
    firstSeen?: number | null;
    lastSeen?: number | null;
  }>;
  periods: (Coverage & Rates & { days: number; polls: number; expected?: number; completeness?: number | null;
    namedBytes?: number; namedTraffic: NamedTraffic | null;
    points: (Coverage & Rates & { at: string; release: string })[]; activity: (Activity & { at: string })[] })[];
  releases: (Coverage & Rates & { release: string; polls: number; flowBytes?: number })[];
  comparison: (Coverage & { before: string; after: string }) | null;
};

export function namedTraffic(row: unknown, partition?: unknown): NamedTraffic | null;
export function loadReleaseQuality(dataDir: string, now?: number): ReleaseQualityModel | null;
export function readReleaseQuality(base: string, now?: number): ReleaseQualityModel | null;
