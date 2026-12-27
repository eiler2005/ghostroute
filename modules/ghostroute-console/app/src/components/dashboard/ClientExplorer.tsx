import { ArrowUpRight, ChevronRight, MonitorSmartphone } from "lucide-react";
import { bytes, shortDateTime } from "@/components/Widgets";
import { listClientInventory, selectedClientValue, clientUsageForDevice } from "@/lib/server/selectors/clients";
import type { ConsoleFilters } from "@/lib/server/types";
import type { SearchParams } from "@/lib/server/page";

type Row = Record<string, any>;
const label = (r: Row) => r.label || r.client_label || r.device_label || r.id;
const n = (value: number) => value.toLocaleString("en-US");
const time = (stamp: string) =>
  stamp ? shortDateTime(stamp).replace(/:\d{2}\.\d{3}$/, "") + " MSK" : "Time unavailable";

export function ClientExplorer({
  params,
  filters,
  mobile = false,
}: {
  params: NonNullable<Awaited<SearchParams>>;
  filters: ConsoleFilters;
  mobile?: boolean;
}) {
  const read = (k: string) => (typeof params[k] === "string" ? params[k] : "");
  const period = filters.period || "today";
  const recent = read("order") === "recent";
  const scope = { period, trafficClass: filters.trafficClass || "all" };
  const inventory = listClientInventory({ page: 1, pageSize: 100, filters: scope });
  const clients: Row[] = inventory.rows.filter((r: Row) => selectedClientValue(r));
  const options = { family: "", query: "", recent, view: "apps", page: read("ap") || "1" };
  const get = (r: Row) => clientUsageForDevice(r, scope, options);
  const selected = read("device");
  // Only the first visit may suggest a client. Never substitute another device for an explicit selection.
  const client = selected
    ? clients.find((r) => selectedClientValue(r) === selected)
    : clients.slice(0, 5).find((row) => {
        const usage = get(row);
        return usage.appCount || (usage.profileOnly && usage.activity?.appCount);
      }) || clients[0];
  const base = new URLSearchParams({ period });
  const dashboard = mobile ? "/m" : "/";
  const desktop = !mobile && read("desktop") === "1";
  if (desktop) base.set("desktop", "1");
  if (scope.trafficClass !== "all") base.set("trafficClass", scope.trafficClass);
  if (recent) base.set("order", "recent");
  const path = mobile ? "/m/clients" : "/clients";
  if (!client)
    return (
      <section className="explore" id="explore">
        <h2>Apps & domains</h2>
        <p>
          No matching client in this period. <a href={dashboard + "?" + base + "#explore"}>Reset selection</a> ·{" "}
          <a href={desktop ? path + "?desktop=1" : path}>Clients ↗</a>
        </p>
      </section>
    );
  const key = selectedClientValue(client);
  const stats = get(client);
  const events = stats.profileOnly || (!!stats.activity && read("measure") === "connections");
  const apps = events ? stats.activity : stats;
  const family = read("family");
  const data = clientUsageForDevice(client, scope, { ...options, view: "domains", family, page: read("dp") || "1" });
  const domains = events ? data.activity : data;
  const state = new URLSearchParams(base);
  state.set("device", key);
  if (events) state.set("measure", "connections");
  if (family) state.set("family", family);
  if (read("ap")) state.set("ap", read("ap"));
  function href(change: Record<string, string>, target = "explore") {
    const q = new URLSearchParams(state);
    for (const [k, v] of Object.entries(change)) v ? q.set(k, v) : q.delete(k);
    return dashboard + "?" + q + "#" + target;
  }
  function full(view: string, query = "") {
    const q = new URLSearchParams({ ...scope, client: key, usageView: view });
    if (desktop) q.set("desktop", "1");
    if (recent) q.set("usageSort", "recent");
    if (events) q.set("usageMode", "connections");
    if (query) q.set("usageQuery", query);
    if (family && view === "domains") q.set("usageApp", family);
    return path + "?" + q + "#client-usage";
  }
  const amount = (r: Row) => (events ? n(r.connections) + " conn." : bytes(r.bytes));
  const summary = events
    ? stats.activity
      ? n(stats.activity.connections) + " recorded connections"
      : "No connection detail"
    : stats.sampledBytes
      ? bytes(stats.sampledBytes) + " sampled · " + bytes(stats.unnamedBytes) + " without a domain"
      : "No measured flows";
  const denominator = events ? (stats.activity?.connections ?? 0) : stats.sampledBytes;
  const coverage = [
    ["App identified", events ? (stats.activity?.appConnections ?? 0) : stats.appBytes],
    ["Domain identified", events ? (stats.activity?.namedConnections ?? 0) : stats.domainBytes],
  ] as const;
  function pages(group: any, field: string) {
    if (!group || group.pages < 2) return null;
    const link = (i: number) => href({ [field]: String(i) }, field === "ap" ? "app-list" : "domain-list");
    return (
      <div className="xp-pages">
        {group.page > 1 && <a href={link(group.page - 1)}>← Previous</a>} {group.page} / {group.pages}{" "}
        {group.page < group.pages && <a href={link(group.page + 1)}>Next →</a>}
      </div>
    );
  }
  return (
    <section className="explore" id="explore" aria-label="Client activity">
      <div className="xp-title">
        <h2>
          <MonitorSmartphone size={19} /> Apps & domains
        </h2>
        <a href={full("apps")}>
          Full client report <ArrowUpRight size={14} />
        </a>
      </div>
      <div className="xp-tools">
        <form method="get" action={dashboard + "#explore"}>
          {Array.from(base).map(([k, v]) => (
            <input key={k} type="hidden" name={k} value={v} />
          ))}
          <select name="device" aria-label="Choose client" defaultValue={key}>
            {clients.map((r) => (
              <option key={selectedClientValue(r)} value={selectedClientValue(r)}>
                {label(r)}
              </option>
            ))}
          </select>
          <button>Show</button>
        </form>
        <nav aria-label="Activity order">
          {[
            ["", "Top"],
            ["recent", "Latest"],
          ].map(([value, title]) => (
            <a key={title} aria-current={recent === !!value ? "page" : undefined} href={href({ order: value, ap: "" })}>
              {title}
            </a>
          ))}
        </nav>
      </div>
      <div className="xp-note">
        <strong>{period === "week" ? "This week" : period === "month" ? "This month" : "Today"}</strong> · {summary}
        {stats.activity && !stats.profileOnly && (
          <>
            {" "}
            ·{" "}
            <a href={href({ measure: events ? "" : "connections", family: "", ap: "" })}>
              {events ? "Show measured flows" : "Show connections"}
            </a>
          </>
        )}
        {inventory.total > 100 && (
          <>
            {" "}
            · First 100 clients · <a href={desktop ? path + "?desktop=1" : path}>Full inventory</a>
          </>
        )}
      </div>
      {!events && stats.conflict && <p role="status">Samples exceed the device counter. Measurements may overlap.</p>}
      <div className="xp-grid">
        <div id="app-list">
          <div className="xp-caption">
            Apps · {apps?.total || 0}
            <a href={href({ family: "" })} aria-current={!family ? "page" : undefined}>
              All destinations
            </a>
          </div>
          {apps?.rows.map((r: Row) => (
            <a
              key={r.label}
              className="xp-row"
              href={href({ family: r.label }, "domain-list")}
              aria-current={family === r.label ? "page" : undefined}
            >
              <div>
                <strong>{r.label}</strong>
                <small>
                  {events ? "Profile activity" : r.sample || "No unique domain"} · {time(r.latest)}
                </small>
              </div>
              <b>{amount(r)}</b>
              <ChevronRight size={15} />
            </a>
          ))}
          {!apps?.rows.length && <p>No recognised apps for this client in this period.</p>}
          {pages(apps, "ap")}
          {denominator > 0 && (
            <div className="xp-coverage">
              <strong>{events ? "Recorded connections" : "Flow sample"} · All apps</strong>
              {coverage.map(([name, value]) => (
                <div key={name}>
                  <div>
                    {name}
                    <b>
                      {events ? n(value) : bytes(value)} · {Number(((value * 100) / denominator).toFixed(1))}%
                    </b>
                  </div>
                  <progress aria-label={name} value={value} max={denominator} />
                </div>
              ))}
              <small>These shares overlap. Do not add them.</small>
            </div>
          )}
        </div>
        <div id="domain-list">
          <div className="xp-caption">
            Domains · {domains?.total || 0}
            {family && <a href={href({ family: "" })}>{family} ×</a>}
          </div>
          {domains?.rows.map((r: Row) => (
            <a key={r.label} className="xp-row" href={full("domains", r.label)}>
              <div>
                <strong>{r.label}</strong>
                <small>
                  {events
                    ? "Recorded connection"
                    : [r.background ? "Background" : r.family || "No app match", r.route]
                        .filter(Boolean)
                        .join(" · ")}{" "}
                  · {time(r.latest)}
                </small>
              </div>
              <b>{amount(r)}</b>
              <ArrowUpRight size={14} />
            </a>
          ))}
          {!domains?.rows.length && <p>No linked domains in this selection.</p>}
          {!events && data.appOnlyBytes > 0 && (
            <p>{bytes(data.appOnlyBytes)} matched the app without a unique domain.</p>
          )}
          {pages(domains, "dp")}
        </div>
      </div>
      <div className="xp-note">
        Latest observed interval · Background connections are possible. DNS queries alone are excluded. Apps and domains
        overlap.
      </div>
    </section>
  );
}
