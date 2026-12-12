import { bytes } from "./Widgets";

type Coverage = { namedBytes: number; unassignedBytes: number; totalBytes: number; filtered: boolean };

export function AppCoverage({ evidence }: { evidence: Coverage }) {
  const { namedBytes, unassignedBytes, totalBytes, filtered } = evidence;
  if (!totalBytes && !filtered) return null;
  return (
    <div className="app-coverage">
      {totalBytes > 0 && <>
        <div><span>Named apps <strong>{bytes(namedBytes)}</strong></span>
          <span>Unassigned <strong>{bytes(unassignedBytes)}</strong></span></div>
        <progress value={namedBytes} max={totalBytes} aria-label="Traffic matched to named apps" />
      </>}
      <p>{filtered
        ? "Filtered flow details only. Device totals and DNS activity are shown separately."
        : "Unassigned bytes have no reliable app match. DNS lookups alone cannot measure traffic."}</p>
    </div>
  );
}
