/** A single route forks into two terminals inside the GhostRoute silhouette. */
export function RouteMark({ size = 34 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" fill="none" aria-hidden="true">
      <path fill="#62E6BC" d="M3 32V16a15 15 0 0 1 30 0v16a1.5 1.5 0 0 1-2.4 1.2L26 30l-4 3-4-3-4 3-4-3-4.6 3.2A1.5 1.5 0 0 1 3 32Z" />
      <g stroke="#101214" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 14v2a4 4 0 0 0 4 4h3a5 5 0 0 0 5-5v-1M18 20v5" />
      </g>
      <g fill="#101214"><circle cx="12" cy="13" r="2.7" /><circle cx="24" cy="13" r="2.7" /></g>
    </svg>
  );
}
