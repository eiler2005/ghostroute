import { mskWindowBounds, rollingMskDayStart, toMskKey } from "./time/window.mjs";
import { dailyVolumeSource } from "./daily-counter-volume.mjs";

function billingWindow(today, day) {
  const [year, month] = today.split("-").map(Number);
  function boundary(offset) {
    const index = month - 1 + offset;
    const last = new Date(Date.UTC(year, index + 1, 0)).getUTCDate();
    return new Date(Date.UTC(year, index, Math.min(day, last))).toISOString().slice(0, 10);
  }
  const offset = today < boundary(0) ? -1 : 0;
  return { start: boundary(offset), end: boundary(offset + 1) };
}

export function budgetHistory(db, period, trafficClass, reset, now = new Date()) {
  const day = Number(reset);
  const resetDay = Number.isInteger(day) && day >= 1 && day <= 31 ? day : 1;
  const { startUtc, endUtc, endMskKey: today } = mskWindowBounds(period, now);
  const start = period === "last7" || period === "last30"
    ? rollingMskDayStart(now, period === "last7" ? 7 : 30) : startUtc;
  const hourly = db.prepare(`
    select hour_start_utc as hour_key, route, sum(bytes) as bytes, sum(flows) as flows,
           count(distinct client_key) as clients, max(updated_at_utc) as updated_at
      from client_traffic_hourly
     where hour_msk_key between ? and ? and (? = 'all' or traffic_class = ?)
     group by hour_start_utc, route order by hour_start_utc desc, route
  `).all(toMskKey(start, "hour"), toMskKey(endUtc, "hour"), trafficClass, trafficClass);
  const byDay = new Map();
  for (const row of hourly) {
    const key = toMskKey(row.hour_key, "day");
    const routes = byDay.get(key) || { VPS: 0, Direct: 0, Mixed: 0, Unknown: 0 };
    routes[row.route] = (routes[row.route] || 0) + row.bytes;
    byDay.set(key, routes);
  }

  // Quota periods are independent of the selected history window. Only use
  // completed Moscow days, and never extrapolate across a missing day.
  const cycle = billingWindow(today, resetDay);
  const elapsed = (Date.parse(today) - Date.parse(cycle.start)) / 86400000;
  const length = (Date.parse(cycle.end) - Date.parse(cycle.start)) / 86400000;
  const usage = db.prepare(`
    select count(distinct day_msk_key) as days, sum(via_vps_bytes) as used
      from ${dailyVolumeSource(db, trafficClass)}
     where day_msk_key >= ? and day_msk_key < ? and (? = 'all' or traffic_class = ?)
  `).get(cycle.start, today, trafficClass, trafficClass);
  const forecast = elapsed > 0 && usage.days === elapsed ? Math.round(usage.used * length / elapsed) : null;
  const daily = Array.from(byDay, ([day, routes]) => ({ day, routes })).reverse();
  return { hourly, daily, resetDay, cycle, forecast };
}
