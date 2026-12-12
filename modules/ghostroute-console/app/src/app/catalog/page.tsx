import { filterCatalogRows } from "@/lib/catalog-search";
import { ConsoleShell } from "@/components/ConsoleShell";
import { ConfidenceBadge, EmptyState, Pagination, RawEvidence } from "@/components/Widgets";
import { CatalogReviewPanel } from "@/components/CatalogReviewPanel";
import { buildCatalogModel, listCatalogDecisionPreview } from "@/lib/server/selectors/catalog";
import { filtersFromSearchParams, type SearchParams } from "@/lib/server/page";
import { boundedPageSize, isMobileRequest } from "@/lib/server/mobile";

export default async function CatalogPage({ searchParams }: { searchParams?: SearchParams }) {
  const params = searchParams ? await searchParams : {};
  const mobile = await isMobileRequest();
  const filters = await filtersFromSearchParams(Promise.resolve(params));
  const model = buildCatalogModel(filters);
  const catalog = filterCatalogRows(model.catalog, filters.search);
  const page = Math.max(1, Number.parseInt(Array.isArray(params.page) ? params.page[0] : params.page || "1", 10) || 1);
  const pageSize = boundedPageSize(Array.isArray(params.pageSize) ? params.pageSize[0] : params.pageSize, { desktop: 100, mobile: 25, min: 25, desktopMax: 1000, mobileMax: 25 }, mobile);
  const totalPages = Math.max(1, Math.ceil(catalog.length / pageSize));
  const effectivePage = Math.min(page, totalPages);
  const offset = (effectivePage - 1) * pageSize;
  const catalogRows = catalog.slice(offset, offset + pageSize);
  const counts = catalog.reduce<Record<string, number>>((acc, row) => {
    const key = row.type || row.kind || row.status || "observed";
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});
  const preview = catalog.filter((row) => row.type === "candidates" || row.status === "candidate").slice(0, 8);
  const decisionPreview = mobile ? [] : listCatalogDecisionPreview(filters);
  return (
    <ConsoleShell active="/catalog" model={model} filters={filters}>
      <div className="grid two">
        <section className="card">
          <div className="toolbar">
            <div>
              <h2>Domain inventory</h2>
              <p>Review catalog entries and their recorded matches.</p>
            </div>
            <button className="muted-button disabled-action" disabled>Runtime deploy disabled</button>
          </div>
          {catalog.length === 0 ? (
            <EmptyState title={filters.search ? "No matching catalog entries" : "No factual catalog snapshot"} />
          ) : (
            <>
              <div className="catalog-scroll">
                <table className="table catalog-table">
                  <thead>
                    <tr>
                      <th>Domain/CIDR</th>
                      <th>Source</th>
                      <th>Status</th>
                      <th>Hits</th>
                      <th>Confidence</th>
                    </tr>
                  </thead>
                  <tbody>
                    {catalogRows.map((row, idx) => (
                      <tr key={`${row.domain || row.domain_or_cidr || "catalog"}-${offset + idx}`}>
                        <td>{row.domain || row.domain_or_cidr}</td>
                        <td>{row.source || row.kind || "n/a"}</td>
                        <td>{row.type || row.status || "observed"}</td>
                        <td>{row.hit_count || 0}</td>
                        <td><ConfidenceBadge value={row.confidence} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pagination basePath="/catalog" page={effectivePage} pageSize={pageSize} total={catalog.length} totalPages={totalPages} extraParams={{ search: filters.search, desktop: mobile ? "1" : undefined }} />
            </>
          )}
        </section>
        {mobile ? null : <aside className="card side-panel">
          <h2>Diff preview</h2>
          <div className="detail-list">
            {Object.entries(counts).map(([key, value]) => (
              <div className="detail-row" key={key}><span>{key}</span><strong>{value}</strong></div>
            ))}
          </div>
          <h3 style={{ marginTop: 16 }}>Candidate additions</h3>
          {preview.length === 0 ? (
            <div className="subtle">No candidate rows in latest snapshot.</div>
          ) : (
            <div className="detail-list">
              {preview.map((row, idx) => (
                <div className="detail-row" key={idx}><span>{row.domain}</span><strong>{row.hit_count || 0} hits</strong></div>
              ))}
            </div>
          )}
          <CatalogReviewPanel candidates={preview} />
          <h3 style={{ marginTop: 16 }}>Rules Preview</h3>
          <p className="subtle">Read-only advisory candidates; no apply/deploy actions are available here.</p>
          {decisionPreview.length === 0 ? (
            <div className="subtle">No advisory rule candidates in the current read model.</div>
          ) : (
            <div className="detail-list">
              {decisionPreview.map((row) => (
                <div className="detail-row" key={row.candidate_id}>
                  <span>{row.destination_key}<small className="subtle block-detail">{row.explanation || row.reason_code}</small></span>
                  <strong>{String(row.proposed_action || "monitor").replace(/_/g, " ")}</strong>
                </div>
              ))}
            </div>
          )}
          <h3 style={{ marginTop: 16 }}>Audit / reviews</h3>
          <div className="detail-list">
            {model.catalogReviews.slice(0, 8).map((row) => (
              <div className="detail-row" key={row.id}><span>{row.domain}</span><strong>{row.decision}</strong></div>
            ))}
            {model.catalogReviews.length === 0 ? <div className="subtle">No review actions yet.</div> : null}
          </div>
          <RawEvidence value={{ counts, candidates: preview, catalog: catalog.slice(0, 25) }} />
        </aside>}
      </div>
    </ConsoleShell>
  );
}
