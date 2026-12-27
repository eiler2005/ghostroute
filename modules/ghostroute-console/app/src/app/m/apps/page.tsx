import { AppCoverage } from "@/components/AppCoverage";
import { ClientUsage } from "@/components/ClientUsage";
import { MobileShell } from "@/components/MobileShell";
import { bytes, ChannelBadge, Pagination, RouteBadge } from "@/components/Widgets";
import { selectedClientValue } from "@/lib/server/selectors/clients";
import { appDeviceLabel, appEvidence, appFilterParams } from "@/lib/server/selectors/apps";
import { buildLightweightShellModel } from "@/lib/server/selectors/shell";
import { filtersFromSearchParams, type SearchParams } from "@/lib/server/page";
import { dnsInterestTrafficClass } from "@/lib/traffic-window.mjs";
import { ndpiDiagnosticForApp } from "@/lib/ndpi-diagnostics.mjs";
import { clientDetail, mobilePageSize, MobileSection, scalar } from "../mobile-ui";

function appHref(row: Record<string, any>, params: Record<string, string>) {
  const next = new URLSearchParams({ ...params, client: selectedClientValue(row) });
  return `/m/apps?${next.toString()}`;
}

export default async function MobileAppsPage({ searchParams }: { searchParams?: SearchParams }) {
  const params = searchParams ? await searchParams : {};
  const filters = await filtersFromSearchParams(Promise.resolve(params));
  const includeServiceDns = scalar(params.showServiceDns) === "1";
  const page = Math.max(1, Number.parseInt(scalar(params.page) || "1", 10) || 1);
  const pageSize = mobilePageSize(scalar(params.pageSize));
  const evidence = appEvidence(filters, page, pageSize, includeServiceDns);
  const { apps, selected, selectedClientId, selectedTitle, exceedsMeasured } = evidence;
  const appDeviceRows = evidence.appDeviceRows;
  const dnsRows = evidence.dnsRows.slice(0, 12);
  const model = buildLightweightShellModel(filters, { devices: evidence.devices });
  const keep = appFilterParams(filters, includeServiceDns);
  const extraParams = appFilterParams(filters, includeServiceDns, selectedClientId);
  if (scalar(params.pageSize)) keep.pageSize = extraParams.pageSize = String(pageSize);
  const dnsModeParams = new URLSearchParams(extraParams);
  if (includeServiceDns) dnsModeParams.delete("showServiceDns");
  else dnsModeParams.set("showServiceDns", "1");

  return (
    <MobileShell active="/m/apps" model={model} filters={filters} keep={keep} desktopPath={`/apps?${new URLSearchParams(extraParams)}`}>
      <MobileSection title="Device Inventory" detail={`${appDeviceRows.length} with traffic or profile activity`}>
        <div className="mobile-list">
          {appDeviceRows.map((row: Record<string, any>) => (
            <a className="mobile-row" href={appHref(row, extraParams)} key={row.id || row.label} aria-current={selectedClientId && selectedClientValue(row) === selectedClientId ? "true" : undefined}>
              <span>
                <strong>{appDeviceLabel(row)}</strong>
                <small>{clientDetail(row, appDeviceLabel(row))}</small>
              </span>
              <span className="mobile-row-meta">
                <ChannelBadge value={row.channel} />
                <b>{row.total_bytes == null ? "Not measured" : bytes(row.total_bytes)}</b>
              </span>
            </a>
          ))}
        </div>
      </MobileSection>

      {selected?.profile_connections > 0 && (
        <ClientUsage client={selected} filters={filters} params={params} inApps mobile />
      )}
      {(!selected?.profile_connections || evidence.namedBytes > 0) && <MobileSection title="App families" detail={selectedTitle}>
        {selected ? <AppCoverage evidence={evidence} /> : null}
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
                <div className="mobile-row" key={`${row.rank}-${row.app_family}`}>
                  <span>
                    <strong>{row.rank}. {row.app_family}</strong>
                    <small>{row.residual_bytes ? "Device total without app evidence" : (row.sample_domains || []).slice(0, 2).join(", ") || row.app_category} · nDPI {ndpi.status}</small>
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
          extraParams={extraParams} />
      </MobileSection>}

      <MobileSection title="Latest DNS domains" detail={selectedTitle}>
        <a className={`mobile-action ${includeServiceDns ? "active" : ""}`} href={`/m/apps?${dnsModeParams.toString()}`}>
          {includeServiceDns ? "Hide service DNS" : "Include service DNS"}
        </a>
        {dnsRows.length === 0 ? (
          <div className="mobile-empty">
            No DNS queries matched this device, period and DNS mode.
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
