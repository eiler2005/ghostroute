type QualityStatus = "pass" | "below_minimum" | "insufficient" | "invalid" | "unavailable";
type Coverage = { domains: number | null; applications: number | null };
export type ReleaseQualityModel = {
  generatedAt: string;
  events: { time: number; kind: "activation" | "invalid" | "snapshot" | "timeout" | "worker" | "io" |
    "normal" | "provisional" | "confirmed" | "recovering" | "recovered" | "insufficient";
    release?: string; field?: keyof Coverage }[];
  freshness: "fresh" | "delayed" | "stale" | "failed";
  failure: "snapshot" | "timeout" | "worker" | "io" | null;
  versions: Record<"release" | "collector" | "nameEvidence" | "applicationCatalog" | "classifier" | "qualityPolicy", string>;
  quality: Record<"integrity" | "overall" | keyof Coverage, QualityStatus>;
  reasons: string[];
  current: Coverage & { appTotal: number | null; udpShare: number | null };
  polls: number;
  trend: Record<keyof Coverage, {
    state: "normal" | "provisional" | "confirmed" | "recovering" | "recovered" | "insufficient";
    severity: "warning" | "critical" | null;
    baseline: number | null;
    drop: number | null;
    shifted: boolean;
  }>;
  periods: (Coverage & { days: number; polls: number; points: (Coverage & { at: string; release: string })[] })[];
  comparison: (Coverage & { before: string; after: string }) | null;
};

export function loadReleaseQuality(dataDir: string, now?: number): ReleaseQualityModel | null;
export function readReleaseQuality(base: string, now?: number): ReleaseQualityModel | null;
