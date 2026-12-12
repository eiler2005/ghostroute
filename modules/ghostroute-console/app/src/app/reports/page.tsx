import { FileJson, FileText, ShieldCheck, Eye } from "lucide-react";
import { ConsoleShell } from "@/components/ConsoleShell";
import { EmptyState, StatusBadge } from "@/components/Widgets";
import { buildLightweightShellModel } from "@/lib/server/selectors/shell";
import { listReportPreviewFlows } from "@/lib/server/selectors/traffic";
import { filtersFromSearchParams, type SearchParams } from "@/lib/server/page";
import { llmSafePayload, redactJson } from "@/lib/server/redaction";

export default async function ReportsPage({ searchParams }: { searchParams?: SearchParams }) {
  const filters = await filtersFromSearchParams(searchParams);
  const flows = listReportPreviewFlows(filters);
  const model = buildLightweightShellModel(filters, { flows });
  const snapshotCount = Object.values(model.runtime.latestSnapshots).filter(Boolean).length;
  const payload = redactJson(llmSafePayload({ flows: flows.map((row) => ({
    client: row.client,
    destination: row.destination,
    client_ip: row.client_ip,
    matched_rule: row.policy || row.matched_rule || "STEALTH_DOMAINS",
  })) }));
  const sections = Object.keys(payload);
  const sampleFlow = model.flows[0] || {};
  const redactedFlow = payload.flows?.[0] || {};
  return (
    <ConsoleShell active="/reports" model={model} filters={filters}>
      <section className="card">
        <div className="toolbar">
          <div>
            <h2>Privacy / Redaction Mode</h2>
            <p>Compare one sample flow with its sanitized export before sharing.</p>
          </div>
          <StatusBadge value="OK" />
        </div>
        {snapshotCount === 0 || flows.length === 0 ? (
          <EmptyState title="No prepared example for this report" />
        ) : (
          <div className="redaction-grid">
            <section>
              <h3><Eye size={16} />Real view</h3>
              <div className="detail-list">
                <div className="detail-row"><span>Client</span><strong>{sampleFlow.client || "Device"}</strong></div>
                <div className="detail-row"><span>Domain</span><strong>{sampleFlow.destination || "example.invalid"}</strong></div>
                <div className="detail-row"><span>IP</span><strong>{sampleFlow.client_ip || "192.0.2.x"}</strong></div>
                <div className="detail-row"><span>Rule</span><strong>{sampleFlow.policy || sampleFlow.matched_rule || "STEALTH_DOMAINS"}</strong></div>
              </div>
            </section>
            <section>
              <h3><ShieldCheck size={16} />Redacted view</h3>
              <div className="detail-list">
                <div className="detail-row"><span>Client</span><strong>{redactedFlow.client || "Device A"}</strong></div>
                <div className="detail-row"><span>Domain</span><strong>{redactedFlow.destination || "managed-service.example"}</strong></div>
                <div className="detail-row"><span>IP</span><strong>{redactedFlow.client_ip || "192.0.2.x"}</strong></div>
                <div className="detail-row"><span>Rule</span><strong>{redactedFlow.matched_rule || "policy-redacted"}</strong></div>
              </div>
            </section>
          </div>
        )}
      </section>
      <div className="grid report-sections" style={{ marginTop: 14 }}>
        <section className="card">
          <h2>LLM-safe snapshot</h2>
          <div className="detail-list">
            <div className="detail-row"><span>Snapshots</span><strong>{snapshotCount}</strong></div>
            <div className="detail-row"><span>Sections</span><strong>{sections.join(", ")}</strong></div>
            <div className="detail-row"><span>Raw evidence</span><strong>export gated</strong></div>
          </div>
        </section>
        <section className="card">
          <h2>What is hidden</h2>
          <div className="detail-list">
            <div className="detail-row"><span>Device names</span><strong>pseudonyms</strong></div>
            <div className="detail-row"><span>IP addresses</span><strong>masked</strong></div>
            <div className="detail-row"><span>Secrets / URIs</span><strong>removed</strong></div>
          </div>
        </section>
        <section className="card">
          <h2>Exports</h2>
          <div className="operator-actions">
            <a className="muted-button" href="/api/reports/llm-safe?format=json"><FileJson size={16} aria-hidden />JSON</a>
            <a className="muted-button" href="/api/reports/llm-safe?format=markdown"><FileText size={16} aria-hidden />Markdown</a>
          </div>
        </section>
      </div>
    </ConsoleShell>
  );
}
