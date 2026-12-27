// The command's deploy decision remains strict. Console reports what its
// read-only collector could verify and keeps the original response on disk.
const controlOnly = new Set(["vps_edge_tcp443_listener", "vps_edge_public_dns53_closed"]);

export function consoleGateCheck(row) {
  if (!controlOnly.has(row.id) || row.evidence !== "ansible_or_vault=missing" ||
      !["CRIT", "N/A"].includes(row.status)) return row;
  return { ...row, status: "N/A", summary: "Requires a control-machine check",
    suggested_action: "Verify the VPS edge from the control machine before deployment." };
}

export function consoleGateReport(report) {
  const rows = Array.isArray(report.checks) ? report.checks : [];
  const checks = rows.map(consoleGateCheck);
  // A limited view cannot turn an omitted failure into a pass.
  const raw = report.overall_status || report.status || "UNKNOWN";
  const missing = checks.some((row, i) => row !== rows[i]);
  const has = status => checks.some(row => row.status === status);
  const status = has("CRIT") || (raw === "CRIT" && !missing) ? "CRIT"
    : has("WARN") || raw === "WARN" ? "WARN"
    : missing ? "N/A" : raw;
  // Keep the summary bounded without pushing an actionable result off screen.
  const priority = row => row.status === "CRIT" ? 0 : row.status === "WARN" ? 1
    : row.status === "N/A" && controlOnly.has(row.id) ? 2 : 3;
  return { status, checks: checks.sort((a, b) => priority(a) - priority(b)).slice(0, 10) };
}
