export function filterCatalogRows(rows: Array<Record<string, any>>, search?: string) {
  const needle = search?.trim().toLowerCase();
  if (!needle) return rows;
  return rows.filter(row =>
    [row.domain, row.domain_or_cidr, row.source, row.kind, row.type, row.status, row.confidence]
      .some(value => String(value ?? "").toLowerCase().includes(needle))
  );
}
