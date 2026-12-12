import { MobileShell } from "@/components/MobileShell";
import { bytes, ChannelBadge, Pagination, RouteBadge } from "@/components/Widgets";
import { selectedClientValue } from "@/lib/server/selectors/clients";
import { appDeviceLabel, appEvidence } from "@/lib/server/selectors/apps";
import { buildLightweightShellModel } from "@/lib/server/selectors/shell";
import { filtersFromSearchParams, type SearchParams } from "@/lib/server/page";
import { dnsInterestTrafficClass } from "@/lib/traffic-window.mjs";
import { ndpiDiagnosticForApp } from "@/lib/ndpi-diagnostics.mjs";
import { clientDetail, mobilePageSize, MobileSection, scalar } from "../mobile-ui";

function appHref(row: Record<string, any>, includeServiceDns: boolean, search?: string) {
  const next = new URLSearchParams();
  next.set("client", String(selectedClientValue(row)));
  if (search) next.set("search", search);
  if (includeServiceDns) next.set("showServiceDns", "1");
  return `/m/apps?${next.toString()}`;
}

export default async function MobileAppsPage({ searchParams }: { searchParams?: SearchParams }) {
  const params = searchParams ? await searchParams : {};
  const filters = await filtersFromSearchParams(Promise.resolve(params));
  const includeServiceDns = scalar(params.showServiceDns) === "1";
  const page = Math.max(1, Number.parseInt(scalar(params.page) || "1", 10) || 1);
  const pageSize = mobilePageSize(scalar(params.pageSize));
  const evidence = appEvidence(filters, page, pageSize, includeServiceDns);
  const { apps, selected, selectedClientId, selectedTitle, totalBytes, exceedsMeasured } = evidence;
  const appDeviceRows = evidence.appDeviceRows.slice(0, 25);
  const dnsRows = evidence.dnsRows.slice(0, 12);
  const model = buildLightweightShellModel(filters, { devices: evidence.devices });
  const dnsModeParams = new URLSearchParams();
  if (filters.search) dnsModeParams.set("search", filters.search);
  if (selected) dnsModeParams.set("client", String(selectedClientId));
  if (!includeServiceDns) dnsModeParams.set("showServiceDns", "1");

  return (
    <MobileShell active="/m/apps" model={model} filters={filters} desktopPath={`/apps${selectedClientId ? `?client=${encodeURIComponent(String(selectedClientId))}` : ""}`}>
      <MobileSection title="Device Inventory" detail={`${appDeviceRows.length} active >= 1 MiB`}>
        <div className="mobile-list">
          {appDeviceRows.map((row: Record<string, any>) => (
            <a className="mobile-row" href={appHref(row, includeServiceDns, filters.search)} key={row.id || row.label} aria-current={selectedClientId && selectedClientValue(row) === selectedClientId ? "true" : undefined}>
              <span>
                <strong>{appDeviceLabel(row)}</strong>
                <small>{clientDetail(row, appDeviceLabel(row))}</small>
              </span>
              <span className="mobile-row-meta">
                <ChannelBadge value={row.channel} />
                <b>{bytes(row.total_bytes || 0)}</b>
              </span>
            </a>
          ))}
        </div>
      </MobileSection>

      <MobileSection title="App families" detail={selectedTitle}>
        {exceedsMeasured ? (
          <p role="status">Evidence exceeds measured window traffic ({bytes(selected!.total_bytes)}). Application samples may overlap or cover a different observation interval.</p>
        ) : null}
        {apps.rows.length === 0 ? (
          <div className="mobile-empty">No app-family rows for this device.</div>
        ) : (
          <div className="mobile-list">
            {apps.rows.map((row: Record<string, any>) => {
              const ndpi = ndpiDiagnosticForApp(row);
              return (
                <div className="mobile-row" key={row.app_family}>
                  <span>
                    <strong>{row.rank}. {row.app_family}</strong>
                    <small>{(row.sample_domains || []).slice(0, 2).join(", ") || row.app_category} · nDPI {ndpi.status}</small>
                  </span>
                  <span className="mobile-row-meta">
                    <RouteBadge value={row.route} />
                    <b>{bytes(row.bytes || row.total_bytes || 0)}</b>
                  </span>
                </div>
              );
            })}
          </div>
        )}
        <Pagination basePath="/m/apps" page={apps.page} pageSize={apps.pageSize} total={apps.total} totalPages={apps.totalPages}
          extraParams={{ client: selectedClientId, search: filters.search, showServiceDns: includeServiceDns ? "1" : undefined }} />
      </MobileSection>

      <MobileSection title="Latest DNS domains" detail={selectedTitle}>
        <a className={`mobile-action ${includeServiceDns ? "active" : ""}`} href={`/m/apps?${dnsModeParams.toString()}`}>
          {includeServiceDns ? "Hide service DNS" : "Include service DNS"}
        </a>
        {dnsRows.length === 0 ? (
          <div className="mobile-empty">
            {totalBytes > 0 ? "Byte counters are shown above as aggregate residual; no DNS domains were tied to this device." : "No DNS domains for this device."}
          </div>
        ) : (
          <div className="mobile-list">
            {dnsRows.map((row: Record<string, any>) => (
              <div className="mobile-row" key={row.domain}>
                <span>
                  <strong>{row.domain}</strong>
                  <small>{dnsInterestTrafficClass(row) === "service_background" ? "service/system DNS queries" : "client-facing DNS queries"}</small>
                </span>
                <span className="mobile-row-meta"><b>{row.count} queries</b></span>
              </div>
            ))}
          </div>
        )}
      </MobileSection>
    </MobileShell>
  );
}
