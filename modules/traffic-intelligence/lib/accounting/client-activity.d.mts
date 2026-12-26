export interface ClientActivityRow {
  collected_at: string; channel: string; route: string; confidence: string;
  total_bytes: number; via_vps_bytes: number; direct_bytes: number;
}
export interface ClientActivityHour {
  hour_key: string; bytes: number; via_vps_bytes: number; direct_bytes: number;
  samples: number; mode: "snapshot" | "delta"; channel: string; route: string;
  confidence: string; latest_collected_at: string;
}
export function clientActivityByHour(rows: readonly ClientActivityRow[]): ClientActivityHour[];
