import { getChannelHealthRows, getConsolePageSummary } from "@/lib/server/selectors/health";
import { mobileDock, mobileMore } from "../mobile-navigation";

export const dynamic = "force-dynamic";

const MOBILE_PAGE_SIZE = 10;
const MOBILE_MAX_PAGE_SIZE = 25;

function scalar(value: string | null) {
  return value || "";
}

function intParam(value: string | null, fallback: number) {
  const parsed = Number.parseInt(value || "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function mobilePageSize(value: string | null) {
  return Math.min(MOBILE_MAX_PAGE_SIZE, Math.max(1, intParam(value, MOBILE_PAGE_SIZE)));
}

function escapeHtml(value: unknown) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function compactJson(value: unknown) {
  if (!value) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function compactText(value: unknown, limit = 260) {
  const text = compactJson(value);
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}...`;
}

function shortDateTime(value?: string | number | Date) {
  if (!value) return "n/a";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Moscow",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value || "00";
  return `${pick("day")}.${pick("month")} ${pick("hour")}:${pick("minute")}:${pick("second")}.${String(date.getMilliseconds()).padStart(3, "0")}`;
}

function minutesSince(value?: string) {
  if (!value) return null;
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return null;
  return Math.max(0, Math.round((Date.now() - time) / 60000));
}

function statusTone(status?: string) {
  const normalized = String(status || "unknown").toLowerCase();
  if (["ok", "healthy", "pass", "passed", "fresh", "n/a"].includes(normalized)) return "ok";
  if (["critical", "crit", "fail", "failed", "down"].includes(normalized)) return "critical";
  if (["warning", "warn", "stale", "degraded", "attention", "review"].includes(normalized)) return "warning";
  return "unknown";
}

function alarmTone(row: Record<string, any>) {
  return statusTone(row.severity || row.status || row.risk);
}

function alarmMatchesStatus(row: Record<string, any>, status: string) {
  const normalized = String(status || "active").toLowerCase();
  const rowStatus = String(row.status || "open").toLowerCase();
  if (normalized === "all") return true;
  if (normalized === "active") return ["open", "active", "warn", "warning", "critical", "review"].includes(rowStatus);
  return rowStatus === normalized;
}

function isControlMachineOnlyGate(row: Record<string, any>) {
  return String(row.id || "").startsWith("vps_edge_") && String(row.evidence || "").includes("ansible_or_vault=missing");
}

function displayDeployGateCheck(row: Record<string, any>) {
  if (!isControlMachineOnlyGate(row)) return row;
  return {
    ...row,
    status: "N/A",
    summary: String(row.summary || "").replace(/^Deploy gate failed:\s*/i, "") || "Control-machine-only check not available inside Console collector",
    suggested_action: "Run the deploy gate from the GhostRoute control machine with Vault access.",
  };
}

function deployGateStatus(rows: Array<Record<string, any>>, fallback?: string) {
  const visibleRows = rows.map(displayDeployGateCheck);
  if (visibleRows.some((row) => row.status === "CRIT")) return "CRIT";
  if (visibleRows.some((row) => row.status === "WARN")) return "WARN";
  if (visibleRows.some((row) => row.status === "OK")) return "OK";
  return fallback || "UNKNOWN";
}

function makeHref(path: string, params: Record<string, string | number | undefined>) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") query.set(key, String(value));
  }
  const suffix = query.toString();
  return suffix ? `${path}?${suffix}` : path;
}

function rowCard(row: Record<string, any>, tone: string, title: string, meta: string, body: string, extra = "") {
  return `<article class="row tone-${escapeHtml(tone)}">
    <div class="row-head"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(meta)}</span></div>
    <p>${escapeHtml(body)}</p>
    ${extra ? `<small>${escapeHtml(extra)}</small>` : ""}
  </article>`;
}

function styles() {
  return `<style>
    :root { color-scheme: dark; --bg:#101214; --panel:#181b1f; --raised:#22262b; --line:#30353b; --text:#f2f4f5; --muted:#a1a9b2; --green:#62e6bc; --yellow:#f5bb62; --red:#ff737e; }
    * { box-sizing: border-box; }
    body.health { margin:0; background:var(--bg); color:var(--text); font:16px/1.45 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; font-variant-numeric:tabular-nums; overflow-wrap:anywhere; }
    .shell { max-width:720px; margin:auto; padding:12px clamp(14px,4vw,24px) calc(96px + env(safe-area-inset-bottom)); }
    a { color:inherit; text-decoration:none; }
    :focus-visible { outline:2px solid var(--green); outline-offset:3px; }
    .top, .status-strip, .hero, .card-title, .row-head, .health .pagination { display:flex; align-items:center; justify-content:space-between; gap:10px; }
    .brand, summary, .status-strip a, .desktop { display:inline-flex; align-items:center; gap:6px; min-height:44px; font-size:14px; font-weight:550; }
    .brand { font-size:20px; gap:9px; font-weight:700; letter-spacing:-.035em; }
    .brand span { color:var(--muted); font-weight:450; }
    details { position:relative; }
    summary { font-size:16px; cursor:pointer; padding-left:8px; list-style:none; }
    summary::-webkit-details-marker { display:none; }
    details[open] svg { transform:rotate(180deg); }
    .more { position:absolute; z-index:5; right:0; top:100%; min-width:182px; padding:4px 14px; background:var(--raised); border:1px solid var(--line); border-radius:16px; box-shadow:0 12px 40px #0007; }
    .more a { display:flex; justify-content:space-between; align-items:center; min-height:50px; }
    .more a+a { border-top:1px solid var(--line); }
    .dock { position:fixed; z-index:4; bottom:0; inset-inline:0; margin:auto; max-width:720px; display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); padding:0 4px env(safe-area-inset-bottom); background:var(--panel); border-top:1px solid var(--line); }
    .dock a { position:relative; display:grid; justify-items:center; align-content:center; min-height:68px; gap:5px; font-size:13px; font-weight:550; color:var(--muted); }
    .dock [aria-current] { color:var(--green); }
    .dock [aria-current]::before { content:""; position:absolute; top:-1px; width:32px; height:2px; border-radius:2px; background:currentColor; }
    .status-strip, .muted, small, .desktop { color:var(--muted); font-size:14px; }
    .status-strip>span::before { content:""; display:inline-block; width:7px; height:7px; background:currentColor; border-radius:50%; margin:0 9px 1px 0; }
    .status-strip>span { background:none; }
    .status-strip>.status-ok { color:var(--muted); }
    .status-strip>.status-ok::before { background:var(--green); box-shadow:0 0 0 4px #62e6bc12; }
    .hero { margin:8px 0 16px; }
    h1, h2 { margin:0; line-height:1.2; letter-spacing:-.025em; font-weight:650; }
    h1 { font-size:28px; }
    h2 { font-size:20px; }
    p { margin:8px 0 0; color:var(--muted); font-size:14px; line-height:1.5; }
    .card, .summary { border:1px solid var(--line); border-radius:18px; background:var(--panel); padding:18px 16px; margin:0 0 16px; }
    .summary, .cards, .meta { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; }
    .summary { grid-template-columns:repeat(3,minmax(0,1fr)); padding:18px 8px; text-align:center; gap:0; }
    .summary span, .meta span { color:var(--muted); font-size:14px; }
    .summary span+span { border-left:1px solid var(--line); }
    .summary b, .meta b { display:block; margin-top:5px; color:var(--text); font-weight:600; font-size:16px; }
    .summary b { font-size:26px; }
    .cards { margin-bottom:16px; }
    .cards .card { margin:0; padding:15px; border-radius:14px; }
    .cards h2 { margin-top:5px; font-size:18px; }
    .card-title { flex-wrap:wrap; margin-bottom:10px; }
    .health .badge { background:var(--raised); border:none; border-radius:7px; padding:5px 8px; color:var(--muted); font-weight:600; font-size:13px; }
    .health .tone-ok .badge, .tone-ok .row-head span, .tone-ok h2, .status-ok { color:var(--green); }
    .health .tone-warning .badge, .tone-warning .row-head span, .tone-warning h2, .status-warning, .summary .status-warning { color:var(--yellow); }
    .health .tone-critical .badge, .tone-critical .row-head span, .tone-critical h2, .status-critical, .summary .status-critical { color:var(--red); }
    .tone-unknown .row-head span, .status-unknown { color:var(--muted); }
    .filter { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:10px; margin-bottom:16px; }
    input, select, button { min-width:0; min-height:44px; border:1px solid var(--line); border-radius:11px; padding:0 12px; color:var(--text); background:var(--raised); font:inherit; font-size:16px; }
    input { grid-column:1/-1; }
    select { appearance:none; -webkit-appearance:none; height:44px; padding-right:28px; background-image:linear-gradient(45deg,transparent 50%,var(--muted) 50%),linear-gradient(135deg,var(--muted) 50%,transparent 50%); background-position:right 15px center,right 10px center; background-size:5px 5px; background-repeat:no-repeat; }
    input::placeholder { color:var(--muted); }
    button { background:var(--green); color:var(--bg); font-size:16px; font-weight:600; cursor:pointer; }
    .row { border-top:1px solid var(--line); margin-top:16px; padding-top:16px; }
    .row-head { align-items:start; }
    .row-head strong { font-weight:600; }
    .row-head span { font-size:14px; font-weight:600; text-align:right; }
    .row small { display:block; margin-top:8px; }
    .health .pagination { margin-top:18px; flex-wrap:wrap; color:var(--muted); font-size:14px; }
    .health .pagination a, .health .pagination span.nav-disabled { display:inline-flex; align-items:center; min-height:44px; padding:0 14px; background:var(--raised); color:var(--text); border-radius:11px; }
    .health .pagination span.nav-disabled { opacity:.5; }
    .empty { color:var(--muted); }
    .desktop { display:flex; justify-content:center; }
    @media(max-width:365px) {
      .brand { font-size:18px; }
      summary { padding-left:0; }
      .card, .cards .card { padding-inline:12px; }
      .summary span { font-size:13px; }
    }
    @media(min-width:500px) { .filter { grid-template-columns:minmax(0,1fr) auto auto; } input { grid-column:auto; } }
  </style>`;
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const status = scalar(url.searchParams.get("status")) || "active";
  const search = scalar(url.searchParams.get("search")).toLowerCase();
  const page = intParam(url.searchParams.get("page"), 1);
  const pageSize = mobilePageSize(url.searchParams.get("pageSize"));
  const summaryRecord = getConsolePageSummary("health_mobile");
  const summary = summaryRecord?.payload || null;
  const statusCards = Array.isArray(summary?.statusCards) ? summary.statusCards : [];
  const allAlarms = Array.isArray(summary?.alarms) ? summary.alarms : [];
  const searchedAlarms = search
    ? allAlarms.filter((row: Record<string, any>) => compactJson(row).toLowerCase().includes(search))
    : allAlarms;
  const filteredAlarms = searchedAlarms.filter((row: Record<string, any>) => alarmMatchesStatus(row, status));
  const alarmStart = (page - 1) * pageSize;
  const alarmRows = filteredAlarms.slice(alarmStart, alarmStart + pageSize);
  const totalPages = Math.max(1, Math.ceil(filteredAlarms.length / pageSize));
  const critical = Number(summary?.alarmCounts?.critical || allAlarms.filter((row: Record<string, any>) => row.severity === "critical").length);
  const warning = Number(summary?.alarmCounts?.warning || allAlarms.filter((row: Record<string, any>) => row.severity === "warning").length);
  const active = Number(summary?.alarmCounts?.active ?? allAlarms.length);
  const checks = Array.isArray(summary?.health?.checks) ? summary.health.checks : [];
  const deployGateSnapshot = summary?.deployGate || null;
  const deployGateChecks = Array.isArray(deployGateSnapshot?.checks) ? deployGateSnapshot.checks.map(displayDeployGateCheck) : [];
  const deployStatus = deployGateStatus(deployGateChecks, deployGateSnapshot?.status || "UNKNOWN");
  const leakSnapshot = summary?.leaks || null;
  const newest = Object.values(summary?.snapshotTimes || {}).filter(Boolean).sort().pop() as string | undefined;
  const freshnessMinutes = minutesSince(newest);
  const freshnessStatus = freshnessMinutes === null ? "empty" : freshnessMinutes > 75 ? "stale" : "fresh";
  const overall = statusCards.some((row: Record<string, any>) => statusTone(row.status) === "critical")
    ? "Attention"
    : allAlarms.length > 0
      ? "Review"
      : "OK";
  const pageInfo = `Showing ${filteredAlarms.length === 0 ? 0 : alarmStart + 1}-${Math.min(filteredAlarms.length, alarmStart + pageSize)} of ${filteredAlarms.length}`;
  const prevHref = makeHref("/m/health", { status, search, page: Math.max(1, page - 1), pageSize });
  const nextHref = makeHref("/m/health", { status, search, page: Math.min(totalPages, page + 1), pageSize });

  const html = `<!doctype html>
  <html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex,nofollow">
    <title>Health Center - GhostRoute Console</title>
    ${styles()}
  </head>
  <body class="health">
    <main class="shell">
      <header class="top">
        <a href="/m" class="brand">
          <svg width="28" height="28" viewBox="0 0 36 36" fill="none" aria-hidden="true">
            <path fill="#62E6BC" d="M3 32V16a15 15 0 0 1 30 0v16a1.5 1.5 0 0 1-2.4 1.2L26 30l-4 3-4-3-4 3-4-3-4.6 3.2A1.5 1.5 0 0 1 3 32Z"/>
            <path d="M12 14v2a4 4 0 0 0 4 4h3a5 5 0 0 0 5-5v-1M18 20v5" stroke="#101214" stroke-width="2.5" stroke-linecap="round"/>
            <g fill="#101214"><circle cx="12" cy="13" r="2.7"/><circle cx="24" cy="13" r="2.7"/></g>
          </svg>
          <strong>GhostRoute <span>Mobile</span></strong>
        </a>
        <details>
          <summary>More <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary>
          <nav class="more" aria-label="More sections">
            ${mobileMore.map(([label, href]) => `<a href="${href}">${label}<span aria-hidden="true">›</span></a>`).join("")}
          </nav>
        </details>
      </header>
      <nav class="dock" aria-label="Mobile Console navigation">
        ${mobileDock.map(([label, href, path]) => `<a href="${href}"${href === "/m/health" ? ' aria-current="page"' : ""}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>
          ${label}</a>`).join("")}
      </nav>
      <section class="status-strip">
        <span class="status-${statusTone(freshnessStatus)}">${freshnessMinutes === null ? "No snapshot" : freshnessMinutes === 0 ? "Updated now" : `${freshnessStatus === "stale" ? "Stale" : "Updated"} ${freshnessMinutes}m ago`}</span>
        <a class="${active ? "status-warning" : ""}" href="#alarms">Alarm Center ↓</a>
      </section>
      <section class="hero tone-${summary ? statusTone(overall) : "unknown"}">
        <h1>Health Center</h1>
        <span class="badge">${summary ? escapeHtml(overall) : "Unknown"}</span>
      </section>
      <section class="summary">
        <span>Critical <b class="${critical ? "status-critical" : ""}">${summary ? critical : "—"}</b></span>
        <span>Warnings <b class="${warning ? "status-warning" : ""}">${summary ? warning : "—"}</b></span>
        <span>Open signals <b>${summary ? active : "—"}</b></span>
      </section>
      ${!summary ? `<section class="card"><div class="empty">No prepared health summary yet.</div></section>` : ""}
      <section class="cards" aria-label="Health status summary">
        ${statusCards.map((card: Record<string, any>) => `<article class="card tone-${statusTone(card.status)}"><span class="muted">${escapeHtml(card.label || "Status")}</span><h2>${escapeHtml(card.status || "UNKNOWN")}</h2><p>${escapeHtml(card.detail || "not observed")}</p></article>`).join("")}
      </section>
      <section class="card" aria-label="Channel health">
        <h2>Channel health</h2>
        <p>Runtime observations; application checks and traffic coverage are separate.</p>
        ${getChannelHealthRows().map((row: any) => `<article class="row tone-${statusTone(row.status)}" data-channel="${escapeHtml(row.channel)}"><div class="row-head"><strong>${escapeHtml(row.label)}</strong><span>${escapeHtml(row.status)}</span></div><p>${escapeHtml(row.protocol)} · ${escapeHtml(row.lifecycle)} · ${row.profiles} configured profiles</p><p>${escapeHtml(row.runtime)}</p><p>${escapeHtml(row.application)}</p><p>${escapeHtml(row.coverage)}</p><small>Observed: ${escapeHtml(row.generated_at ? shortDateTime(row.generated_at) : "not observed")}</small></article>`).join("")}
      </section>
      <section class="card" id="alarms">
        <div class="card-title"><h2>Alarm Center</h2><span class="muted">${filteredAlarms.length} ${escapeHtml(status)} alarms</span></div>
        <form class="filter" action="/m/health#alarms" method="get">
          <input type="search" aria-label="Search alarms" name="search" value="${escapeHtml(scalar(url.searchParams.get("search")))}" placeholder="Search alarms">
          <select aria-label="Alarm status" name="status">
            ${["active", "open", "acknowledged", "snoozed", "all"].map((item) => `<option value="${item}"${item === status ? " selected" : ""}>${item === "acknowledged" ? "Acked" : item[0].toUpperCase() + item.slice(1)}</option>`).join("")}
          </select>
          <button type="submit">Apply</button>
        </form>
        ${alarmRows.length === 0 ? `<div class="empty">No alarm rows.</div>` : alarmRows.map((row: Record<string, any>) => rowCard(row, alarmTone(row), row.title || "Alarm", row.severity || row.status || "info", row.evidence || "no evidence attached", row.suggested_action ? compactText(row.suggested_action, 220) : "")).join("")}
        <div class="pagination"><span>${pageInfo}</span><div>${page > 1 ? `<a href="${escapeHtml(prevHref)}#alarms">Prev</a>` : `<span class="nav-disabled">Prev</span>`}<strong> ${page} / ${totalPages} </strong>${page < totalPages ? `<a href="${escapeHtml(nextHref)}#alarms">Next</a>` : `<span class="nav-disabled">Next</span>`}</div></div>
      </section>
      <section class="card">
        <div class="card-title"><h2>Deploy Gate</h2><span class="badge status-${statusTone(deployStatus)}">${escapeHtml(deployStatus)}</span></div>
        ${!deployGateSnapshot ? `<div class="empty">No deploy-gate snapshot.</div>` : `<div class="meta"><span>mode <b>${escapeHtml(deployGateSnapshot.mode || "unknown")}</b></span><span>duration <b>${escapeHtml(deployGateSnapshot.estimated_duration || "n/a")}</b></span><span>generated <b>${escapeHtml(deployGateSnapshot.generated_at ? shortDateTime(deployGateSnapshot.generated_at) : "n/a")}</b></span></div>${deployGateChecks.map((row: Record<string, any>) => rowCard(row, statusTone(row.status), row.component ? `${row.component} / ${row.id}` : row.id || "deploy check", row.status || "UNKNOWN", compactText(row.summary || "no summary", 220), row.suggested_action ? compactText(row.suggested_action, 220) : "")).join("")}`}
      </section>
      <section class="card">
        <div class="card-title"><h2>Health Center</h2><span class="muted">${checks.length} probes</span></div>
        ${checks.length === 0 ? `<div class="empty">No factual health checks.</div>` : checks.map((row: Record<string, any>) => rowCard(row, statusTone(row.status), row.label || row.probe || "probe", row.status || "UNKNOWN", compactText(row.message || row.evidence_json || row.evidence || "not observed", 220), row.suggested_action ? compactText(row.suggested_action, 220) : "")).join("")}
      </section>
      <section class="card">
        <div class="card-title"><h2>Leak-check evidence</h2><span class="badge status-${statusTone(leakSnapshot?.overall)}">${escapeHtml(leakSnapshot?.overall || "UNKNOWN")}</span></div>
        ${!leakSnapshot ? `<div class="empty">No leak-check snapshot.</div>` : `<div class="meta"><span>signals <b>${Number(leakSnapshot.leakSignals || 0)}</b></span><span>evidence <b>${Number(leakSnapshot.evidenceRows || (leakSnapshot.evidence || []).length)}</b></span><span>confidence <b>${escapeHtml(leakSnapshot.confidence || "unknown")}</b></span></div>${(leakSnapshot.evidence || []).map((row: Record<string, any>) => rowCard(row, "unknown", row.probe || "evidence", "observed", compactText(row.evidence || row.message || "not observed", 240))).join("")}`}
      </section>
      <section class="card">
        <div class="card-title"><h2>Freshness</h2><span class="status-${statusTone(freshnessStatus)}">${escapeHtml(freshnessStatus)}</span></div>
        <div class="meta"><span>Latest <b>${freshnessMinutes === null ? "n/a" : `${freshnessMinutes}m ago`}</b></span><span>Summary <b>${escapeHtml(summaryRecord?.rebuilt_at ? shortDateTime(summaryRecord.rebuilt_at) : "n/a")}</b></span><span>Threshold <b>75m</b></span><span>Traffic <b>${escapeHtml(summary?.snapshotTimes?.traffic_summary ? shortDateTime(summary.snapshotTimes.traffic_summary) : "n/a")}</b></span></div>
      </section>
      <a class="desktop" href="/health?desktop=1">Desktop version</a>
    </main>
  </body>
  </html>`;

  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}
