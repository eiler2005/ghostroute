import { Search } from "lucide-react";
import { MobileShell } from "@/components/MobileShell";
import { ClientUsage } from "@/components/ClientUsage";
import { Pagination } from "@/components/Widgets";
import { listClientInventory, selectedClientValue } from "@/lib/server/selectors/clients";
import { buildLightweightShellModel } from "@/lib/server/selectors/shell";
import { filtersFromSearchParams, type SearchParams } from "@/lib/server/page";
import { mobilePageSize, MobileClientList, MobileSection, scalar } from "../mobile-ui";

export default async function MobileClientsPage({ searchParams }: { searchParams?: SearchParams }) {
  const params = searchParams ? await searchParams : {};
  const filters = await filtersFromSearchParams(Promise.resolve(params));
  const showInactive = scalar(params.showInactive) === "1";
  const page = Math.max(1, Number.parseInt(scalar(params.page) || "1", 10) || 1);
  const pageSize = mobilePageSize(scalar(params.pageSize));
  const clientsPage = listClientInventory({ page, pageSize, filters: { ...filters, client: "all" }, showInactive });
  const selected = filters.client && filters.client !== "all"
    ? listClientInventory({ page: 1, pageSize: 1, filters: { period: filters.period, trafficClass: filters.trafficClass, client: filters.client }, showInactive: true }).rows[0]
    : undefined;
  const model = buildLightweightShellModel(filters, { devices: clientsPage.rows });
  const scope = {
    channel: filters.channel !== "all" ? filters.channel : undefined,
    route: filters.route !== "all" ? filters.route : undefined,
    confidence: filters.confidence !== "all" ? filters.confidence : undefined,
    trafficClass: filters.trafficClass !== "all" ? filters.trafficClass : undefined,
  };
  const filterParams = {
    ...scope,
    period: filters.period,
    search: filters.search || undefined,
    showInactive: showInactive ? "1" : undefined,
  };
  const desktop = new URLSearchParams();
  for (const [key, value] of Object.entries(filterParams)) if (value) desktop.set(key, value);
  const selectedKey = selectedClientValue(selected);
  if (selectedKey) desktop.set("client", selectedKey);
  return (
    <MobileShell active="/m/clients" model={model} filters={filters} desktopPath={`/clients?${desktop}`}>
      {selected && <ClientUsage client={selected} filters={filters} params={params} mobile />}
      <MobileSection id="inventory" title="Clients" detail={`${clientsPage.total} devices`}>
        <form className="mobile-filter mobile-filter-grid" action="/m/clients" role="search">
          {selected && <input type="hidden" name="client" value={selectedKey} />}
          {Object.entries(scope).map(([name, value]) => value && <input key={name} type="hidden" name={name} value={value} />)}
          <label className="mobile-search">
            <Search size={17} aria-hidden />
            <input type="search" aria-label="Search" name="search" defaultValue={filters.search || ""} placeholder="Search clients" />
          </label>
          <label className="mobile-check-label" style={{ gridColumn: "1 / -1" }}>
            <input type="checkbox" name="showInactive" value="1" defaultChecked={showInactive} />
            Show inactive registered clients
          </label>
          <select aria-label="Period" name="period" defaultValue={filters.period}>
            <option value="today">Today</option>
            <option value="week">Week</option>
            <option value="month">Month</option>
          </select>
          <button type="submit">Apply</button>
        </form>
        <MobileClientList rows={clientsPage.rows} selected={selectedKey} keep={{ ...filterParams, page: String(clientsPage.page), pageSize: String(clientsPage.pageSize) }} />
        <Pagination basePath="/m/clients" page={clientsPage.page} pageSize={clientsPage.pageSize} total={clientsPage.total} totalPages={clientsPage.totalPages} extraParams={filterParams} />
      </MobileSection>
    </MobileShell>
  );
}
